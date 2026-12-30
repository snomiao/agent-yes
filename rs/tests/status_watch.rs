//! `ay status --watch` and `--wait` while an agent's screen changes: what is
//! printed, how a watch ends, and what the JavaScript gets when only it can
//! answer.
#![cfg(unix)]

use serde_json::Value;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant, SystemTime};

const SOON: Duration = Duration::from_secs(30);

/// An agent that is only a registry line, a log and a `sleep`, in a HOME of its
/// own, and a package whose JavaScript prints what it was given.
struct Agent {
    dir: tempfile::TempDir,
    sleep: Child,
}

impl Agent {
    fn start() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let sleep = Command::new("sleep").arg("600").spawn().unwrap();
        let agent = Self { dir, sleep };
        let state = agent.path("home/.agent-yes");
        std::fs::create_dir_all(&state).unwrap();
        let record = serde_json::json!({
            "pid": agent.sleep.id(), "cli": "claude", "cwd": "/repo/alpha", "status": "active",
            "started_at": 1_700_000_000_000_u64, "agent_id": "0123456789ab",
            "log_file": agent.path("alpha.raw.log"),
        });
        std::fs::write(state.join("pids.jsonl"), format!("{record}\n")).unwrap();
        agent.shows("✻ Baking… (12s · esc to interrupt)\r\n");

        let entry = agent.path("agent-yes/dist/agent-yes.js");
        std::fs::create_dir_all(entry.parent().unwrap()).unwrap();
        std::fs::write(&entry, "#!/bin/sh\necho \"$AGENT_YES_WAITED\"\n").unwrap();
        std::fs::set_permissions(&entry, std::fs::Permissions::from_mode(0o755)).unwrap();
        let package = serde_json::json!({
            "name": "agent-yes", "version": env!("CARGO_PKG_VERSION"),
            "rustify": { "bins": { "ay": "agent-yes-native" } },
        });
        std::fs::write(agent.path("agent-yes/package.json"), package.to_string()).unwrap();
        let native = agent.path("agent-yes-native");
        std::fs::copy(env!("CARGO_BIN_EXE_agent-yes"), native).unwrap();
        std::os::unix::fs::symlink("agent-yes-native", agent.path("ay")).unwrap();
        agent
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    /// Goes on in the log, which stays "written a moment ago" for an hour.
    fn shows(&self, text: &str) {
        let mut open = std::fs::OpenOptions::new();
        let path = self.path("alpha.raw.log");
        let mut log = open.create(true).append(true).open(path).unwrap();
        log.write_all(text.as_bytes()).unwrap();
        let later = SystemTime::now() + Duration::from_secs(3600);
        log.set_modified(later).unwrap();
    }

    /// A turn runs, and the last time between two of them was this one.
    fn was_idle(&self, start: u64, end: u64) {
        let activity = self.path("home/.agent-yes/activity");
        std::fs::create_dir_all(&activity).unwrap();
        let turn = serde_json::json!({
            "agent_id": "0123456789ab", "state": "working", "since": end,
            "idle_start": start, "idle_end": end,
        });
        let file = activity.join(format!("{}.turn", self.sleep.id()));
        std::fs::write(file, turn.to_string()).unwrap();
    }

    /// A note that is no text: only the JavaScript prints those.
    fn gets_an_odd_note(&self) {
        let note = format!("{{\"pid\":{},\"note\":5}}\n", self.sleep.id());
        std::fs::write(self.path("home/.agent-yes/notes.jsonl"), note).unwrap();
    }

    fn status(&self, options: &[&str]) -> Status {
        self.status_after("", options)
    }

    /// Another `ay` has begun it, and `waited` is what that one left.
    fn status_after(&self, waited: &str, options: &[&str]) -> Status {
        let mut command = Command::new(self.path("ay"));
        command
            .args(["status", &self.sleep.id().to_string(), "--interval", "0.5"])
            .args(options)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", self.path("home"))
            .env("AGENT_YES_NO_UPDATE", "1")
            .env("AGENT_YES_WAITED", waited)
            .env("AGENT_YES_PACKAGE_ROOT", self.path("agent-yes"))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // Another test's fork can still have the copy open for writing.
        let mut child = loop {
            match command.spawn() {
                Err(e) if e.kind() == std::io::ErrorKind::ExecutableFileBusy => {
                    std::thread::sleep(Duration::from_millis(20));
                }
                other => break other.unwrap(),
            }
        };
        let stdout = child.stdout.take().unwrap();
        let (send, lines) = channel();
        let reader = std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                if send.send(line.unwrap()).is_err() {
                    return; // and closes the pipe
                }
            }
        });
        Status {
            child,
            lines: Some(lines),
            reader: Some(reader),
        }
    }
}

impl Drop for Agent {
    fn drop(&mut self) {
        let _ = self.sleep.kill();
        let _ = self.sleep.wait();
    }
}

struct Status {
    child: Child,
    lines: Option<Receiver<String>>,
    reader: Option<std::thread::JoinHandle<()>>,
}

impl Status {
    fn next(&self) -> Value {
        let line = self.lines.as_ref().unwrap().recv_timeout(SOON).unwrap();
        serde_json::from_str(&line).unwrap()
    }

    /// Nobody reads its output any more.
    fn stop_reading(&mut self) {
        self.lines = None;
    }

    fn end(mut self) -> (Option<i32>, String) {
        let start = Instant::now();
        let status = loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                break status;
            }
            assert!(start.elapsed() < SOON, "it does not end");
            std::thread::sleep(Duration::from_millis(20));
        };
        self.reader.take().unwrap().join().unwrap();
        let mut stderr = self.child.stderr.take().unwrap();
        let mut text = String::new();
        std::io::Read::read_to_string(&mut stderr, &mut text).unwrap();
        (status.code(), text)
    }
}

impl Drop for Status {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// On a screen of its own, as the "esc to interrupt" goes when an agent asks.
const QUESTION: &str = "\x1b[2J\x1b[HDo you want to proceed?\r\n❯ 1. Yes\r\n  2. No\r\n";

#[test]
fn a_watch_prints_what_changes_until_ctrl_c() {
    let agent = Agent::start();
    let watch = agent.status(&["--watch"]);
    let first = watch.next();
    assert_eq!(first["state"], "active");
    assert_eq!(first["activity"], "✳ Baking…");
    assert!(first["ts"].as_u64().unwrap() > 1_700_000_000_000);
    // Nothing for a log that only grew.
    agent.shows("\r");
    std::thread::sleep(Duration::from_millis(1500));
    agent.shows(QUESTION);
    let second = watch.next();
    assert_eq!(second["state"], "needs_input");
    assert!(second["question"].as_str().unwrap().contains("1. Yes"));

    // SAFETY: a signal to the child this test started and still holds.
    unsafe { libc::kill(watch.child.id() as i32, libc::SIGINT) };
    let (code, stderr) = watch.end();
    assert_eq!(code, Some(0), "{stderr}");
    let pid = agent.sleep.id();
    assert_eq!(
        stderr,
        format!("watching pid {pid} every 0.5s… (Ctrl-C to stop)\n")
    );
}

#[test]
fn a_wait_ends_with_a_turn_that_ended_between_two_looks() {
    let agent = Agent::start();
    let epoch = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH);
    let now = epoch.unwrap().as_millis() as u64;
    let before = (now - 60_000, now - 50_000);
    for (start, end) in [before, (now + 60_000, now + 61_499)] {
        agent.was_idle(start, end);
        let wait = agent.status(&["--wait-idle", "--timeout", "1s"]);
        assert_eq!(wait.end().0, Some(2), "{start} to {end}");
    }

    let waits = [agent.status(&["--wait-idle"]), agent.status(&["--wait"])];
    std::thread::sleep(Duration::from_millis(700));
    agent.was_idle(now + 60_000, now + 61_500);
    for wait in waits {
        assert_eq!(wait.next()["state"], "active");
        assert_eq!(wait.end().0, Some(0));
    }

    // The part of the wait that another `ay` did counts.
    agent.was_idle(before.0, before.1);
    let waited = serde_json::json!({ "pid": agent.sleep.id(), "ms": 3_600_000 });
    let wait = agent.status_after(&waited.to_string(), &["--wait"]);
    assert_eq!(wait.next()["state"], "active");
    assert_eq!(wait.end().0, Some(0));
}

#[test]
fn a_watch_that_nobody_reads_ends() {
    let agent = Agent::start();
    let mut watch = agent.status(&["-w"]);
    watch.next();
    watch.stop_reading();
    // The reader notices with the next line, and the watch with the one after.
    agent.shows(QUESTION);
    std::thread::sleep(Duration::from_millis(1500));
    agent.shows("\x1b[2J\x1b[HDone.\r\n");
    assert_eq!(watch.end().0, Some(1));
}

#[test]
fn the_javascript_gets_the_rest_of_a_wait_and_not_a_new_one() {
    let agent = Agent::start();
    let pid = agent.sleep.id();
    let start = Instant::now();
    let wait = agent.status(&["--wait", "--timeout", "1h"]);
    let watch = agent.status(&["--watch"]);
    assert_eq!(watch.next()["state"], "active");
    std::thread::sleep(Duration::from_millis(1200));
    agent.gets_an_odd_note();

    let waited = wait.next();
    assert_eq!(waited["pid"], pid);
    let ms = waited["ms"].as_f64().unwrap();
    assert!(
        ms > 500.0 && ms < start.elapsed().as_secs_f64() * 1000.0,
        "{ms}"
    );
    assert_eq!(waited.get("printed"), None);

    let watched = watch.next();
    assert_eq!(watched["pid"], pid);
    let printed = serde_json::json!({
        "state": "active", "activity": "✳ Baking…", "question": null,
    });
    assert_eq!(watched["printed"], printed);
}

#[test]
fn a_watch_goes_on_where_another_ay_left_it() {
    let agent = Agent::start();
    let mut waited = serde_json::json!({
        "pid": agent.sleep.id(), "ms": 3_600_000,
        "printed": { "state": "active", "activity": "✳ Baking…", "question": null },
    });
    let watch = agent.status_after(&waited.to_string(), &["--watch"]);
    std::thread::sleep(Duration::from_millis(1200));
    agent.shows(QUESTION);
    // That it works was printed already.
    let line = watch.next();
    assert_eq!(line["state"], "needs_input");
    agent.gets_an_odd_note();
    let left = watch.next();
    assert!(left["ms"].as_f64().unwrap() > 3_601_000.0, "{left}");
    waited["printed"] = serde_json::json!({
        "state": "needs_input", "activity": line["activity"], "question": line["question"],
    });
    waited["ms"] = left["ms"].clone();
    assert_eq!(left, waited);
    let (_, stderr) = watch.end();
    assert_eq!(stderr, "");
}
