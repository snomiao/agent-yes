//! Keys that are sent to an agent, when the command is ended between two of them.
#![cfg(unix)]

mod stand_in;

use stand_in::Agent;
use std::fs::File;
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::process::CommandExt;
use std::process::Stdio;

#[test]
fn a_signal_between_two_keys_leaves_no_lock_behind() {
    a_signal_between_two_keys(&Agent::showing("ready"));
}

#[test]
fn nor_does_one_to_the_runner_alone() {
    let mut agent = Agent::showing("ready");
    agent.program = env!("CARGO_BIN_EXE_agent-yes").into();
    a_signal_between_two_keys(&agent);
}

fn a_signal_between_two_keys(agent: &Agent) {
    let mut input = agent.reads();
    let sending = agent.ay("key", &["down", "enter", "--pace", "20000"]);
    let mut key = [0; 3];
    input.read_exact(&mut key).unwrap();
    assert_eq!(&key, b"\x1b[B");
    let lock = agent.path(&format!("home/.agent-yes/locks/ipc-{}.lock", agent.pid()));
    assert!(lock.is_dir());
    sending.signal(libc::SIGTERM);
    assert_eq!(sending.end().code, None);
    assert!(!lock.exists());
    // It has not sent the other one first, after those 20 s.
    input.write_all(b"!").unwrap();
    input.read_exact(&mut key[..1]).unwrap();
    assert_eq!(key[0], b'!');
}

/// A key from a script counts as nobody's. A person's does not, though nothing but
/// the shell they type in has the terminal.
#[test]
fn the_message_log_says_whether_somebody_can_have_typed_a_key() {
    // SAFETY (of all four): they are called with a descriptor that is open.
    let has: [(&str, fn(i32) -> i32, &str); 5] = [
        ("nothing", |_| 0, "unattended"),
        (
            "the shell",
            |it| unsafe { libc::ioctl(it, libc::TIOCSCTTY as _, 0) },
            "observed",
        ),
        ("stdin", |it| unsafe { libc::dup2(it, 0) }, "observed"),
        ("stdout", |it| unsafe { libc::dup2(it, 1) }, "observed"),
        ("stderr", |it| unsafe { libc::dup2(it, 2) }, "observed"),
    ];
    for (what, takes, via) in has {
        // A new one each time: a Mac takes it from everybody when its session ends.
        let mut fds = [-1; 2];
        let [this, theirs] = &mut fds;
        let none = std::ptr::null_mut();
        // SAFETY: it writes two descriptors to where they point, and reads nothing else.
        let made = unsafe { libc::openpty(this, theirs, none, none.cast(), none.cast()) };
        assert_eq!(made, 0);
        // SAFETY: they are open, and nothing else closes them.
        let [_this, theirs] = fds.map(|fd| unsafe { File::from_raw_fd(fd) });
        let terminal = theirs.as_raw_fd();
        let agent = Agent::showing("ready");
        let _input = agent.reads();
        let key = ["key", &agent.pid().to_string(), "down"];
        let sent = agent.run_with(Stdio::piped(), &key, |command| {
            // SAFETY: what it calls is safe between fork and exec.
            unsafe {
                command.pre_exec(move || match (libc::setsid(), takes(terminal)) {
                    (-1, _) | (_, -1) => Err(std::io::Error::last_os_error()),
                    _ => Ok(()),
                })
            };
        });
        let sent = sent.end();
        assert_eq!(sent.code, Some(0), "{what}: {}", sent.stderr);
        let log = std::fs::read_to_string(agent.path("cwd/.agent-yes/outbox.jsonl")).unwrap();
        let entry: serde_json::Value = serde_json::from_str(log.trim()).unwrap();
        assert_eq!(entry["from_via"], via, "{what}");
    }
}
