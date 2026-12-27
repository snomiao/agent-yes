//! Keys that are sent to an agent, when the command is ended between two of them.
#![cfg(unix)]

mod stand_in;

use stand_in::Agent;
use std::io::{Read, Write};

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
