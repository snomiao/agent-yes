//! `ay notify watch`, where the time matters: the daemon it starts, and how it
//! ends. What it prints is compared in `rs/parity`.
#![cfg(unix)]

mod stand_in;

use serde_json::{json, Value};
use stand_in::{Agent, Running};
use std::fs::File;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const SOON: Duration = Duration::from_secs(30);

/// Its JavaScript is a daemon that runs from now on, and says how it was started.
fn agent() -> Agent {
    let agent = Agent::showing("Done.\r\n");
    let script = "#!/bin/sh\n\
        cd \"${AY_BOX_CWD:-.}\"\n\
        echo \"$* in $(pwd -P)\" >> ../asked\n\
        lock=${AGENT_YES_HOME:-$HOME/.agent-yes}/notify/notifyd.lock\n\
        sleep 0.3\n\
        mkdir -p $lock\n\
        echo \"{\\\"pid\\\":$$,\\\"started_at\\\":1,\\\"ts\\\":99999999999999}\" > $lock/new\n\
        mv $lock/new $lock/owner.json\n\
        until [ -e ../over ]; do sleep 0.1; done\n";
    let script = script.replace("../", &format!("{}/", agent.path("").display()));
    std::fs::write(agent.path("agent-yes/dist/agent-yes.js"), script).unwrap();
    agent
}

fn watch(agent: &Agent, options: &[&str]) -> Running {
    let pid = agent.pid().to_string();
    let args = ["notify", "watch", "--parent", &pid, "--interval", "0.5"];
    agent.run(Stdio::piped(), &[&args, options].concat())
}

fn state(agent: &Agent, name: &str) -> PathBuf {
    agent.path("home/.agent-yes/notify").join(name)
}

/// How each daemon was started, from the first on.
fn asked(agent: &Agent) -> Vec<String> {
    let asked = std::fs::read_to_string(agent.path("asked")).unwrap_or_default();
    asked.lines().map(String::from).collect()
}

fn wait_until(what: impl Fn() -> bool) {
    let start = Instant::now();
    while !what() {
        assert!(start.elapsed() < SOON);
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn tell(agent: &Agent, seq: u32) {
    tell_of(agent, seq, "/repo/beta");
}

fn tell_of(agent: &Agent, seq: u32, cwd: &str) {
    let host = agent_yes::identity::raw_hostname();
    let plain = |c: char| c.is_ascii_alphanumeric() || "._-".contains(c);
    let host = host.replace(|c| !plain(c), "_");
    let inbox = state(agent, "inbox").join(host);
    std::fs::create_dir_all(&inbox).unwrap();
    let mut open = std::fs::OpenOptions::new();
    let file = inbox.join(format!("{}.ndjson", agent.pid()));
    let mut file = open.create(true).append(true).open(file).unwrap();
    let event = json!({
        "seq": seq, "ts": 1, "host": "box", "edge": "idle", "state": "idle", "question": null,
        "parent_pid": agent.pid(), "parent_started_at": 1_700_000_000_000_u64,
        "child_pid": 1111, "cli": "codex", "cwd": cwd,
    });
    writeln!(file, "{event}").unwrap();
}

fn line(seq: u32) -> String {
    format!("[{seq}] [idle] pid 1111 (codex) /repo/beta")
}

#[test]
fn a_watch_has_a_daemon_and_says_that_it_is_there() {
    let agent = agent();
    tell(&agent, 1);
    let first = watch(&agent, &["--since", "0"]);
    // It waits for the daemon, and then nobody starts another.
    assert_eq!(first.next(), line(1));
    assert!(state(&agent, "notifyd.lock/owner.json").exists());
    let second = watch(&agent, &["--consumer", "x", "--unread"]);
    assert_eq!(second.next(), line(1));
    tell(&agent, 2);
    assert_eq!([first.next(), second.next()], [line(2), line(2)]);
    // It runs for all agents, and does not hold on to the directory of this one.
    let dir = state(&agent, "").canonicalize().unwrap();
    assert_eq!(asked(&agent), [format!("notifyd run in {}", dir.display())]);
    drop(second);

    let watcher = state(&agent, &format!("watchers/{}.json", agent.pid()));
    let said = || -> Value { serde_json::from_slice(&std::fs::read(&watcher).unwrap()).unwrap() };
    wait_until(|| said()["watch_pid"] == first.id());
    let before = said();
    assert_eq!(before["pid"], agent.pid());
    assert_eq!(before["started_at"], 1_700_000_000_000_u64);
    wait_until(|| said()["ts"] != before["ts"]);

    first.signal(libc::SIGTERM);
    let ended = first.end();
    assert_eq!((ended.code, ended.stderr.as_str()), (Some(0), ""));
    assert!(!watcher.exists());
    std::fs::write(agent.path("over"), "").unwrap();
}

#[test]
fn its_daemon_has_the_same_state_directory() {
    for settings in [
        &[("AGENT_YES_HOME", ".agent-yes")][..],
        &[("AGENT_YES_HOME", "../home/.agent-yes")],
        &[("AY_BOX_RUN", "1")],
        &[("AGENT_YES_HOME", ".agent-yes"), ("AY_BOX_RUN", "1")],
    ] {
        let agent = agent();
        tell(&agent, 1);
        let own_pid = agent.pid().to_string();
        let args = ["notify", "watch", "--parent", &own_pid, "--since", "0"];
        let watch = agent.run_with(Stdio::piped(), &args, |ay| {
            ay.current_dir(agent.path("home"))
                .envs(settings.iter().copied());
        });
        assert_eq!(watch.next(), line(1));
        let owner = state(&agent, "notifyd.lock/owner.json");
        assert!(owner.exists(), "{settings:?}");
        let dir = state(&agent, "").canonicalize().unwrap();
        let once = [format!("notifyd run in {}", dir.display())];
        assert_eq!(asked(&agent), once, "{settings:?}");
        drop(watch);
        std::fs::write(agent.path("over"), "").unwrap();
    }
}

#[test]
fn a_watch_that_nobody_reads_ends() {
    let agent = agent();
    let mut watch = watch(&agent, &["--no-ensure-daemon", "--since", "0"]);
    tell(&agent, 1);
    assert_eq!(watch.next(), line(1));
    watch.stop_reading();
    // The reader closes the pipe at the first line it is not asked for.
    tell(&agent, 2);
    std::thread::sleep(Duration::from_millis(700));
    tell(&agent, 3);
    assert_eq!(watch.end().code, Some(0));
    let watchers = std::fs::read_dir(state(&agent, "watchers")).unwrap();
    assert_eq!(watchers.count(), 0);
    assert!(!agent.path("asked").exists());
}

/// The daemon that says it is there, once it is.
fn daemon(agent: &Agent) -> i32 {
    let pid = || -> Option<i32> {
        let owner = std::fs::read(state(agent, "notifyd.lock/owner.json")).ok()?;
        let owner: Value = serde_json::from_slice(&owner).ok()?;
        i32::try_from(owner["pid"].as_i64()?).ok()
    };
    // SAFETY: signal 0 only asks.
    let there = || pid().filter(|pid| unsafe { libc::kill(*pid, 0) } == 0);
    wait_until(|| there().is_some());
    there().unwrap()
}

/// Ends the daemon, and waits for the next one to be started.
fn next_daemon(agent: &Agent) {
    let (pid, before) = (daemon(agent), asked(agent).len());
    // SAFETY: a signal to what this test had started, which nobody else ends.
    assert_eq!(unsafe { libc::kill(pid, libc::SIGKILL) }, 0);
    wait_until(|| asked(agent).len() > before);
}

#[test]
fn a_daemon_that_ended_is_followed_by_another() {
    let agent = agent();
    let watch = watch(&agent, &["--since", "0"]);
    tell(&agent, 1);
    assert_eq!(watch.next(), line(1));
    next_daemon(&agent);

    // An update has put another program in its place.
    let program = agent.path("agent-yes-native");
    let new = agent.path("new");
    std::fs::copy(&program, &new).unwrap();
    std::fs::rename(&new, &program).unwrap();
    next_daemon(&agent);

    drop(watch);
    std::fs::write(agent.path("over"), "").unwrap();
}

#[test]
fn it_finds_the_ay_on_path_when_its_own_is_gone() {
    let agent = agent();
    let elsewhere = agent.path("elsewhere");
    let own_pid = agent.pid().to_string();
    let args = ["notify", "watch", "--parent", &own_pid, "--interval", "0.5"];
    let path = format!("{}:/usr/bin:/bin", elsewhere.display());
    let watch = agent.run_with(Stdio::piped(), &args, |ay| {
        ay.env("PATH", &path);
    });
    daemon(&agent);

    // Now an update has put it elsewhere.
    std::fs::remove_file(agent.path("agent-yes-native")).unwrap();
    std::fs::create_dir(&elsewhere).unwrap();
    let javascript = agent.path("agent-yes/dist/agent-yes.js");
    let script = format!("#!/bin/sh\nexec '{}' \"$@\"\n", javascript.display());
    let ay = elsewhere.join("ay");
    std::fs::write(&ay, script).unwrap();
    std::fs::set_permissions(&ay, std::fs::Permissions::from_mode(0o755)).unwrap();
    next_daemon(&agent);
    drop(watch);
    std::fs::write(agent.path("over"), "").unwrap();
}

#[test]
fn a_watch_ends_when_its_reader_does() {
    let agent = agent();
    let (reader, writer) = std::io::pipe().unwrap();
    let own_pid = agent.pid().to_string();
    let args = [
        "notify",
        "watch",
        "--parent",
        &own_pid,
        "--no-ensure-daemon",
    ];
    let watch = agent.run(writer.into(), &args);
    let watcher = state(&agent, &format!("watchers/{own_pid}.json"));
    wait_until(|| watcher.exists());
    drop(reader);
    assert_eq!(watch.end().code, Some(0));
    assert!(!watcher.exists());
}

#[test]
fn a_pipe_with_a_name_can_get_another_reader() {
    let agent = agent();
    let pipe = agent.path("pipe");
    assert!(Command::new("mkfifo")
        .arg(&pipe)
        .status()
        .unwrap()
        .success());
    let read = |from: File| {
        let mut line = String::new();
        BufReader::new(from).read_line(&mut line).unwrap();
        line
    };
    // Each end is opened only once there is the other one.
    let both = File::options().read(true).write(true).open(&pipe).unwrap();
    let own_pid = agent.pid().to_string();
    let args = ["notify", "watch", "--parent", &own_pid, "--interval", "0.5"];
    let into = File::options().write(true).open(&pipe).unwrap();
    let watch = agent.run(into.into(), &[&args[..], &["--no-ensure-daemon"]].concat());
    let watcher = state(&agent, &format!("watchers/{own_pid}.json"));
    wait_until(|| watcher.exists());
    drop(both);
    // It looks a few times while there is none.
    std::thread::sleep(Duration::from_secs(2));
    assert!(watcher.exists());

    let reader = File::open(&pipe).unwrap();
    tell(&agent, 1);
    assert_eq!(read(reader), format!("{}\n", line(1)));
    tell(&agent, 2);
    assert_eq!(watch.end().code, Some(0));
    assert!(!watcher.exists());
}

#[test]
fn a_signal_while_it_waits_for_the_daemon_ends_it_as_well() {
    let agent = agent();
    std::fs::write(agent.path("agent-yes/dist/agent-yes.js"), "#!/bin/sh\n").unwrap();
    let watch = watch(&agent, &[]);
    let watcher = state(&agent, &format!("watchers/{}.json", agent.pid()));
    wait_until(|| watcher.exists());
    watch.signal(libc::SIGTERM);
    assert_eq!(watch.end().code, Some(0));
    assert!(!watcher.exists());
}

#[test]
fn a_signal_is_not_lost_when_the_javascript_would_go_on() {
    let agent = agent();
    // The JavaScript that would take over, and no daemon.
    let script = format!(
        "#!/bin/sh\n[ $1 = notifyd ] || echo $1 >> '{}'\n",
        agent.path("asked").display()
    );
    std::fs::write(agent.path("agent-yes/dist/agent-yes.js"), script).unwrap();
    // Half an emoji, which only the JavaScript prints.
    tell_of(&agent, 1, "HALF");
    let host = std::fs::read_dir(state(&agent, "inbox")).unwrap().next();
    let inbox = host
        .unwrap()
        .unwrap()
        .path()
        .join(format!("{}.ndjson", agent.pid()));
    let event = std::fs::read_to_string(&inbox).unwrap();
    std::fs::write(&inbox, event.replace("HALF", "\\ud83d")).unwrap();

    let watch = watch(&agent, &["--since", "0"]);
    let watcher = state(&agent, &format!("watchers/{}.json", agent.pid()));
    wait_until(|| watcher.exists());
    watch.signal(libc::SIGTERM);
    assert_eq!(watch.end().code, Some(0));
    assert!(!watcher.exists());
    assert_eq!(asked(&agent), [""; 0]);
}

#[test]
fn a_watch_stays_registered_while_its_reader_takes_nothing() {
    let agent = agent();
    let (reader, writer) = std::io::pipe().unwrap();
    let own_pid = agent.pid().to_string();
    let args = [
        "notify",
        "watch",
        "--parent",
        &own_pid,
        "--no-ensure-daemon",
    ];
    let options = ["--interval", "0.5", "--since", "0"];
    for seq in 1..20 {
        tell_of(&agent, seq, &"x".repeat(9000));
    }
    let watch = agent.run(writer.into(), &[&args[..], &options].concat());
    let watcher = state(&agent, &format!("watchers/{own_pid}.json"));
    let said = || -> Option<Value> { serde_json::from_slice(&std::fs::read(&watcher).ok()?).ok() };
    // Longer than it takes to fill the pipe.
    std::thread::sleep(Duration::from_secs(2));
    let before = said().unwrap();
    wait_until(|| said().is_some_and(|now| now["ts"] != before["ts"]));
    watch.signal(libc::SIGTERM);
    assert_eq!(watch.end().code, Some(0));
    assert!(!watcher.exists());
    drop(reader);
}

#[test]
fn what_could_not_be_printed_is_not_read() {
    let Ok(full) = std::fs::File::options().write(true).open("/dev/full") else {
        return;
    };
    let agent = agent();
    tell(&agent, 1);
    let own_pid = agent.pid().to_string();
    let args = ["notify", "read", "--parent", &own_pid, "--unread", "--ack"];
    let ended = agent.run(full.into(), &args).end();
    assert_eq!(ended.code, Some(1));
    assert!(
        ended.stderr.starts_with("ay: cannot write: "),
        "{}",
        ended.stderr
    );
    let again = agent.run(Stdio::piped(), &args).end();
    assert_eq!(again.lines, [line(1)]);
    assert_eq!(agent.run(Stdio::piped(), &args).end().lines, [""; 0]);
}
