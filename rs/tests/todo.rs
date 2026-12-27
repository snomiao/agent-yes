//! `ay todo` by many at once. What it prints is compared in `rs/parity`.
#![cfg(unix)]

mod stand_in;

use serde_json::json;
use stand_in::{Agent, Running};
use std::fs;
use std::os::unix::{fs::OpenOptionsExt, process::CommandExt};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime};

const LIST: &str = "repo/.agent-yes/todos.jsonl";

fn todo(agent: &Agent, args: &[&str]) -> Running {
    let root = agent.path("repo");
    let args = [&["todo"], args, &["--root", root.to_str().unwrap()]].concat();
    agent.run_with(Stdio::piped(), &args, |ay| {
        // `nohup` hands on that this signal is ignored.
        let ends_at_it = || {
            // SAFETY: it is async-signal-safe.
            unsafe { libc::signal(libc::SIGHUP, libc::SIG_DFL) };
            Ok(())
        };
        // SAFETY: that is the only call.
        unsafe { ay.pre_exec(ends_at_it) };
    })
}

/// Somebody else is writing, or was when they were stopped.
fn lock(agent: &Agent, name: &str, since: Duration) -> PathBuf {
    let lock = agent.path(&format!("{LIST}{name}"));
    fs::create_dir_all(&lock).unwrap();
    let opened = fs::File::open(&lock).unwrap();
    opened.set_modified(SystemTime::now() - since).unwrap();
    lock
}

fn has_task(agent: &Agent, owner: &str) {
    let task = json!({
        "_id": "T1", "kind": "code", "state": "doing", "summary": "fix it", "description": "",
        "owner": owner, "blockedBy": [], "tags": [], "satisfiedGates": [], "verifyEvidence": [],
        "createdAt": "2026-01-02T03:04:05.000Z", "updatedAt": "2026-01-02T03:04:05.000Z",
    });
    let list = agent.path(LIST);
    fs::create_dir_all(list.parent().unwrap()).unwrap();
    fs::write(list, format!("{task}\n")).unwrap();
}

fn until<T>(what: &str, look: impl Fn() -> Option<T>) -> T {
    let start = Instant::now();
    loop {
        if let Some(found) = look() {
            return found;
        }
        assert!(start.elapsed() < Duration::from_secs(30), "{what}");
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn everybody_who_adds_a_task_gets_one() {
    let agent = Agent::showing("Done.\r\n");
    lock(&agent, ".writelock", Duration::from_secs(3600));
    let add = |n: usize| todo(&agent, &["new", &format!("number {n}"), "--kind", "code"]);
    let at_once: Vec<_> = (0..12).map(add).collect();
    let mut told: Vec<String> = Vec::new();
    for one in at_once {
        let ended = one.end();
        assert_eq!(ended.code, Some(0), "{}", ended.stderr);
        told.push(ended.lines[0].clone());
    }
    told.sort_by_key(|line| (line.len(), line.clone()));
    let expected: Vec<String> = (1..=12).map(|n| format!("created T{n}")).collect();
    assert_eq!(told, expected);

    let list = fs::read_to_string(agent.path(LIST)).unwrap();
    assert_eq!(list.lines().count(), 12);
    // And no lock is left.
    let left = fs::read_dir(agent.path("repo/.agent-yes")).unwrap();
    assert_eq!(left.count(), 1);
}

#[test]
fn a_claim_that_comes_too_late_takes_nothing() {
    let agent = Agent::showing("Done.\r\n");
    has_task(&agent, "alice");
    // It looks up whether the owner is an agent after it has read the list.
    let registry = agent.path("home/.agent-yes/pids.jsonl");
    fs::remove_file(&registry).unwrap();
    let made = Command::new("mkfifo").arg(&registry).status().unwrap();
    assert!(made.success());

    let claim = todo(&agent, &["claim", "T1", "--owner", "carol"]);
    let reader = until("it reads the registry", || {
        let mut open = fs::OpenOptions::new();
        open.write(true).custom_flags(libc::O_NONBLOCK);
        open.open(&registry).ok()
    });
    has_task(&agent, "bob");
    drop(reader);
    let ended = claim.end();
    assert_eq!((ended.code, ended.lines), (Some(1), Vec::new()));
    assert_eq!(
        ended.stderr,
        "ay todo: task T1: owner changed to bob while claiming (expected alice) — \
         re-read it and try again\n"
    );
    let list = fs::read_to_string(agent.path(LIST)).unwrap();
    assert!(!list.contains("carol"), "{list}");
}

#[test]
fn a_signal_does_not_leave_a_lock_behind() {
    for signal in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP] {
        let agent = Agent::showing("Done.\r\n");
        has_task(&agent, "alice");
        // It has the first of its two locks, and waits for the second.
        let second = lock(&agent, ".lock", Duration::ZERO);
        let claim = todo(&agent, &["claim", "T1", "--owner", "carol"]);
        let first = agent.path(&format!("{LIST}.writelock"));
        until("it has the lock", || first.exists().then_some(()));
        claim.signal(signal);
        std::thread::sleep(Duration::from_millis(50));
        fs::remove_dir(second).unwrap();
        assert_eq!(
            claim.end().code,
            None,
            "it was not the signal that ended it"
        );
        assert!(!first.exists(), "signal {signal}");
        let list = fs::read_to_string(agent.path(LIST)).unwrap();
        assert!(list.contains("carol"), "{list}");
    }
}
