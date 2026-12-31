//! `ay ls` on a machine that knows others: who of them is asked again, and that
//! nobody waits for it. What it prints is compared in `rs/parity`.
#![cfg(unix)]

mod stand_in;

use stand_in::Agent;
use std::os::fd::AsRawFd;
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

fn now() -> u64 {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    now.as_millis() as u64
}

/// Saves a remote that answered at `fetched_at`.
fn knows(agent: &Agent, fetched_at: u64) {
    let state = agent.path("home/.agent-yes");
    std::fs::create_dir_all(state.join("remotes")).unwrap();
    let saved = "remotes:\n  a/b:\n    url: http://127.0.0.1:1\n    token: made-up\n";
    std::fs::write(state.join("remotes.yaml"), saved).unwrap();
    let answer = format!(r#"{{"version":1,"fetchedAt":{fetched_at},"records":[]}}"#);
    std::fs::write(state.join("remotes/a%2Fb.cache.json"), answer).unwrap();
}

fn wait_for(agent: &Agent, file: &str) -> Vec<String> {
    let start = Instant::now();
    loop {
        match std::fs::read_to_string(agent.path(file)) {
            Ok(text) if text.ends_with('\n') => return text.lines().map(String::from).collect(),
            _ => assert!(start.elapsed() < Duration::from_secs(30), "no {file}"),
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn a_remote_whose_answer_is_old_is_asked_in_the_background() {
    let agent = Agent::showing("Done.\r\n");
    let pid = agent.pid();
    // The JavaScript, which says what it was asked and then waits for the test.
    let script = "#!/bin/sh\n\
        (: >&9) 2>/dev/null && held=' and holds it' || held=\n\
        echo \"$$ $*$held\" >> ../asked\n\
        until [ -e ../go ]; do sleep 0.1; done\n\
        echo done > ../done\n";
    let entry = agent.path("agent-yes/dist/agent-yes.js");
    std::fs::write(
        &entry,
        script.replace("../", &format!("{}/", agent.path("").display())),
    )
    .unwrap();

    knows(&agent, now());
    let ended = agent.ay("ls", &["--all"]).end();
    assert_eq!(ended.code, Some(0));
    assert!(
        ended.lines[0].starts_with("a/b  cached "),
        "{:?}",
        ended.lines
    );
    assert!(!ended.lines[0].contains("refreshing"), "{:?}", ended.lines);

    // A script that holds something open, such as its lock.
    knows(&agent, now() - 90 * 60_000);
    let held = std::fs::File::create(agent.path("held")).unwrap();
    let held = held.as_raw_fd();
    let holds = |ay: &mut Command| {
        // SAFETY: dup2 is async-signal-safe.
        unsafe {
            ay.pre_exec(move || match libc::dup2(held, 9) {
                -1 => Err(std::io::Error::last_os_error()),
                _ => Ok(()),
            })
        };
    };
    let args = ["ls", &pid.to_string(), "--all"];
    let ended = agent.run_with(Stdio::piped(), &args, holds).end();
    assert_eq!(ended.code, Some(0));
    assert_eq!(ended.lines[0], "a/b  cached 1h ago, refreshing…");
    assert!(ended.lines[3].starts_with(&format!("local  {pid}  claude")));

    // It goes on although the command is long gone, where no terminal ends it.
    let asked = wait_for(&agent, "asked");
    let (asking, args) = asked[0].split_once(' ').unwrap();
    assert_eq!(args, format!("ls-refresh a/b --all --keyword {pid}"));
    assert_eq!(asked.len(), 1);
    let asking: i32 = asking.parse().unwrap();
    // SAFETY: getsid only reads.
    assert_eq!(unsafe { libc::getsid(asking) }, asking);

    // Whoever lists them meanwhile does not ask as well.
    let lock = agent.path("home/.agent-yes/remotes/a%2Fb.refresh.lock");
    std::fs::write(&lock, asking.to_string()).unwrap();
    let ended = agent.ay("ls", &["--all"]).end();
    assert_eq!(ended.lines[0], "a/b  cached 1h ago, refreshing…");
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(wait_for(&agent, "asked").len(), 1);
    std::fs::write(agent.path("go"), "").unwrap();
    assert_eq!(wait_for(&agent, "done"), ["done"]);
}

/// What another `ay` writes there meanwhile must not be lost.
#[test]
fn what_failed_is_written_only_when_that_changes_it() {
    let agent = Agent::showing("Done.\r\n");
    knows(&agent, now());
    let file = agent.path("home/.agent-yes/remote-health.json");
    let right = "{\n  \"a/b\": {\n    \"streak\": 1,\n    \"lastFailedAt\": 5\n  }\n}";
    let gone = right.replace("a/b", "gone");
    for (text, after, is_written) in [(right, right, false), (gone.as_str(), "{}", true)] {
        std::fs::write(&file, text).unwrap();
        let long_ago = SystemTime::now() - Duration::from_secs(3600);
        let open = std::fs::OpenOptions::new().write(true).open(&file).unwrap();
        open.set_modified(long_ago).unwrap();
        assert_eq!(agent.ay("ls", &[]).end().code, Some(0));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), after);
        let at = std::fs::metadata(&file).unwrap().modified().unwrap();
        assert_eq!(at > long_ago + Duration::from_secs(1), is_written);
    }
}

/// Saves a remote with cached records at `fetched_at`.
fn knows_records(agent: &Agent, fetched_at: u64, records: serde_json::Value) {
    let state = agent.path("home/.agent-yes");
    std::fs::create_dir_all(state.join("remotes")).unwrap();
    let saved = "remotes:\n  a/b:\n    url: http://127.0.0.1:1\n    token: made-up\n";
    std::fs::write(state.join("remotes.yaml"), saved).unwrap();
    let answer = serde_json::json!({
        "version": 1,
        "fetchedAt": fetched_at,
        "records": records,
    });
    std::fs::write(state.join("remotes/a%2Fb.cache.json"), answer.to_string()).unwrap();
}

/// `ay ls --cwd <dir>` stays local and applies `--cwd` even when remotes are
/// configured, without showing remote headers or spawning `ls-refresh`.
#[test]
fn cwd_scope_stays_local_and_filters_when_remotes_are_configured() {
    let agent = Agent::showing("Done.\r\n");
    let alpha_pid = agent.pid();
    let mut beta_child = Command::new("sleep").arg("600").spawn().unwrap();
    let beta_pid = beta_child.id();

    let registry = agent.path("home/.agent-yes/pids.jsonl");
    let mut existing = std::fs::read_to_string(&registry).unwrap();
    let beta_record = serde_json::json!({
        "pid": beta_pid,
        "cli": "codex",
        "cwd": "/repo/beta",
        "status": "active",
        "started_at": 1_700_000_000_001_u64,
        "agent_id": "fedcba987654",
    });
    existing.push_str(&format!("{beta_record}\n"));
    std::fs::write(&registry, existing).unwrap();

    // A stale remote with records both inside and outside `/repo/alpha`.
    let script = "#!/bin/sh\necho \"$*\" >> ../asked\n";
    std::fs::write(
        agent.path("agent-yes/dist/agent-yes.js"),
        script.replace("../", &format!("{}/", agent.path("").display())),
    )
    .unwrap();
    knows_records(
        &agent,
        now() - 90 * 60_000,
        serde_json::json!([
            {
                "pid": 2222,
                "cli": "claude",
                "cwd": "/repo/alpha",
                "status": "idle",
                "started_at": 1_700_000_000_000_u64
            },
            {
                "pid": 3333,
                "cli": "codex",
                "cwd": "/repo/gamma",
                "status": "idle",
                "started_at": 1_700_000_000_000_u64
            }
        ]),
    );

    let scoped = agent
        .run(Stdio::piped(), &["ls", "--cwd", "/repo/alpha"])
        .end();
    assert_eq!(scoped.code, Some(0));
    assert!(
        scoped.lines[0].starts_with("PID"),
        "expected local table header, got {:?}",
        scoped.lines
    );
    let body = scoped.lines.join("\n");
    assert!(body.contains(&alpha_pid.to_string()), "{body}");
    assert!(!body.contains(&beta_pid.to_string()), "{body}");
    assert!(!body.contains("2222"), "{body}");
    assert!(!body.contains("3333"), "{body}");
    assert!(!body.contains("a/b"), "{body}");
    assert!(
        !scoped.stderr.contains("--waitFor=all"),
        "{}",
        scoped.stderr
    );
    assert!(
        !agent.path("asked").exists(),
        "plain `ay ls --cwd` must not kick background ls-refresh"
    );

    let missing = agent
        .run(Stdio::piped(), &["ls", "--cwd", "/repo/missing"])
        .end();
    assert_eq!(missing.code, Some(0));
    assert!(missing.lines.is_empty(), "{:?}", missing.lines);
    assert!(
        missing.stderr.contains("no running agents"),
        "{}",
        missing.stderr
    );

    let _ = beta_child.kill();
    let _ = beta_child.wait();
}

/// `ay ls --all-remotes --cwd <dir>` (and with `--json`) filters BOTH local
/// and cached remote rows by `--cwd` (matching `cwd` or `workdir`).
#[test]
fn all_remotes_with_cwd_filters_both_local_and_remote_rows() {
    let agent = Agent::showing("Done.\r\n");
    let alpha_pid = agent.pid();
    let mut beta_child = Command::new("sleep").arg("600").spawn().unwrap();
    let beta_pid = beta_child.id();

    let registry = agent.path("home/.agent-yes/pids.jsonl");
    let mut existing = std::fs::read_to_string(&registry).unwrap();
    let beta_record = serde_json::json!({
        "pid": beta_pid,
        "cli": "codex",
        "cwd": "/repo/beta",
        "status": "active",
        "started_at": 1_700_000_000_001_u64,
        "agent_id": "fedcba987654",
    });
    existing.push_str(&format!("{beta_record}\n"));
    std::fs::write(&registry, existing).unwrap();

    knows_records(
        &agent,
        now(),
        serde_json::json!([
            {
                "pid": 2222,
                "cli": "claude",
                "cwd": "/repo/alpha/sub",
                "status": "idle",
                "started_at": 1_700_000_000_000_u64
            },
            {
                "pid": 3333,
                "cli": "codex",
                "cwd": "/repo/gamma",
                "status": "idle",
                "started_at": 1_700_000_000_000_u64
            },
            {
                "pid": 4444,
                "cli": "opencode",
                "cwd": "/repo/delta",
                "workdir": "/repo/alpha/worktree",
                "workdir_source": "observed",
                "status": "idle",
                "started_at": 1_700_000_000_000_u64
            }
        ]),
    );

    let table = agent
        .run(
            Stdio::piped(),
            &["ls", "--all-remotes", "--cwd", "/repo/alpha"],
        )
        .end();
    assert_eq!(table.code, Some(0));
    assert!(
        table.lines[0].starts_with("a/b  cached "),
        "{:?}",
        table.lines
    );
    let body = table.lines.join("\n");
    assert!(body.contains(&format!("local  {alpha_pid}")), "{body}");
    assert!(!body.contains(&beta_pid.to_string()), "{body}");
    assert!(body.contains("a/b    2222"), "{body}");
    assert!(body.contains("a/b    4444"), "{body}");
    assert!(!body.contains("3333"), "{body}");

    let json = agent
        .run(
            Stdio::piped(),
            &["ls", "--json", "--all-remotes", "--cwd", "/repo/alpha"],
        )
        .end();
    assert_eq!(json.code, Some(0));
    let parsed: serde_json::Value = serde_json::from_str(&json.lines.join("\n")).unwrap();
    let local_pids: Vec<u64> = parsed["local"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["pid"].as_u64().unwrap())
        .collect();
    assert_eq!(local_pids, vec![u64::from(alpha_pid)]);
    let remote_pids: Vec<u64> = parsed["remotes"]["a/b"]["records"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["pid"].as_u64().unwrap())
        .collect();
    assert_eq!(remote_pids, vec![2222, 4444]);

    let _ = beta_child.kill();
    let _ = beta_child.wait();
}
