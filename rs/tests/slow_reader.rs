//! A native command waits for its reader or its writer, also at the end of a pipe
//! that does not wait: a program that has it too, such as bun, can leave it so.
#![cfg(unix)]

use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::process::{Command, Stdio};
use std::sync::{Mutex, MutexGuard, PoisonError};

type Installed = (tempfile::TempDir, MutexGuard<'static, ()>);

/// A directory with an installed `ay`, and how to start that there. For one test at a
/// time: a program written while another test forks is "busy" (ETXTBSY).
fn installed() -> (Installed, impl Fn(&[&str]) -> Command) {
    static ALONE: Mutex<()> = Mutex::new(());
    let alone = ALONE.lock().unwrap_or_else(PoisonError::into_inner);
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let at = move |name: &str| root.join(name);
    std::fs::create_dir_all(at("agent-yes/dist")).unwrap();
    std::fs::create_dir_all(at("home")).unwrap();
    std::fs::write(at("agent-yes/dist/agent-yes.js"), "").unwrap();
    let package = serde_json::json!({
        "name": "agent-yes", "version": env!("CARGO_PKG_VERSION"),
        "rustify": { "bins": { "ay": "agent-yes-native" } },
    });
    std::fs::write(at("agent-yes/package.json"), package.to_string()).unwrap();
    std::fs::copy(env!("CARGO_BIN_EXE_agent-yes"), at("agent-yes-native")).unwrap();
    std::os::unix::fs::symlink("agent-yes-native", at("ay")).unwrap();
    let ay = move |args: &[&str]| {
        let mut ay = Command::new(at("ay"));
        ay.args(args)
            .current_dir(at("home"))
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", at("home"))
            .env("AGENT_YES_NO_UPDATE", "1")
            .env("AGENT_YES_PACKAGE_ROOT", at("agent-yes"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        ay
    };
    ((dir, alone), ay)
}

fn never_waits(pipe: &impl AsRawFd) {
    // SAFETY: the flags of a descriptor that `pipe` holds open.
    unsafe { libc::fcntl(pipe.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) };
}

#[test]
fn everything_arrives_through_a_full_pipe_that_does_not_wait() {
    let (_installed, ay) = installed();
    // What it prints, or what it complains about.
    let printed = |args: &[&str], is_full: bool, complains: bool| {
        let (mut reader, mut writer) = std::io::pipe().unwrap();
        if is_full {
            never_waits(&writer);
            while writer.write(&[b'.'; 4096]).is_ok() {}
        }
        let mut ay = ay(args);
        if complains {
            ay.stderr(writer);
        } else {
            ay.stdout(writer);
        }
        let mut running = ay.spawn().unwrap();
        drop(ay); // which has the pipe, too
        if is_full {
            std::thread::sleep(std::time::Duration::from_millis(300));
        }
        let mut text = String::new();
        reader.read_to_string(&mut text).unwrap();
        let code = running.wait().unwrap().code();
        (code, text.trim_start_matches('.').to_string())
    };
    for (args, code) in [
        (&["--version"][..], 0),
        (&["ls", "--json"], 0),
        (&["reap", "--help"], 0),
        (&["usage", "pace"], 0),
        (&["whoami", "--help"], 0),
        (&["reap", "--never"], 1),
        (&["usage", "never"], 1),
        (&["whoami"], 1),
    ] {
        let complains = code != 0;
        let usual = printed(args, false, complains);
        assert_eq!(usual.0, Some(code), "{args:?}");
        assert!(!usual.1.is_empty(), "{args:?}");
        assert_eq!(printed(args, true, complains), usual, "{args:?}");
    }
}

#[test]
fn a_result_is_read_from_a_pipe_that_does_not_wait() {
    let ((dir, _alone), ay) = installed();
    let (reader, mut writer) = std::io::pipe().unwrap();
    never_waits(&reader);
    let mut running = ay(&["result", "set", "--pid", "1111"])
        .stdin(reader)
        .spawn()
        .unwrap();
    for part in ["{\"ok\":", "true}"] {
        std::thread::sleep(std::time::Duration::from_millis(200));
        writer.write_all(part.as_bytes()).unwrap();
    }
    drop(writer);
    assert_eq!(running.wait().unwrap().code(), Some(0));
    let stored = dir.path().join("home/.agent-yes/results/1111.json");
    let stored = std::fs::read_to_string(stored).unwrap();
    assert!(stored.ends_with("\"result\":{\"ok\":true}}\n"), "{stored}");
}

#[test]
fn usage_ends_in_good_order_when_nobody_takes_what_it_prints() {
    let ((dir, _alone), ay) = installed();
    let (reader, writer) = std::io::pipe().unwrap();
    drop(reader);
    let ended = ay(&["usage", "--help"])
        .stdout(writer)
        .stderr(Stdio::piped())
        .output();
    let ended = ended.unwrap();
    assert_eq!((ended.status.code(), ended.stderr), (Some(0), vec![]));

    // Also when it cannot say what is wrong.
    let read_only = std::fs::File::open(dir.path().join("agent-yes/package.json")).unwrap();
    let ended = ay(&["usage", "never"]).stderr(read_only).status().unwrap();
    assert_eq!(ended.code(), Some(1));
}
