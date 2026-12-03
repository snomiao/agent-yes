//! At startup the wrapper asks the terminal where its cursor is. Keys typed
//! while it waits for the reply, or when no reply ever comes, must still
//! reach the child.
#![cfg(unix)]

use std::fs::File;
use std::io::{Read, Write};
use std::os::fd::{FromRawFd, OwnedFd};
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// A new 24x100 pseudo-terminal: (the terminal's side, the program's side).
fn pty() -> (File, OwnedFd) {
    let (mut master, mut slave) = (0, 0);
    let mut size = libc::winsize {
        ws_row: 24,
        ws_col: 100,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: out-params only; a null name and termios are allowed.
    let r = unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut size,
        )
    };
    assert_eq!(r, 0, "openpty failed");
    // SAFETY: openpty just returned these two fds, owned by nobody else.
    unsafe { (File::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) }
}

fn wait_for(out: &Mutex<Vec<u8>>, needle: &[u8], timeout: Duration) -> bool {
    let end = Instant::now() + timeout;
    while Instant::now() < end {
        if out
            .lock()
            .unwrap()
            .windows(needle.len())
            .any(|w| w == needle)
        {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

/// Start the wrapper around bash, type a command while it waits for the
/// cursor reply (answering it or not), press Enter, and return whether the
/// command ran, with everything the terminal showed.
fn type_during_query(reply: bool) -> (bool, String) {
    let home = tempfile::tempdir().unwrap();
    let (mut term, slave) = pty();
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_agent-yes"));
    cmd.args(["--cli=bash", "--auto=no"])
        .current_dir(home.path())
        .env_clear()
        .env("HOME", home.path())
        .env("PATH", std::env::var("PATH").unwrap_or_default())
        .env("TERM", "xterm-256color")
        .env("RUST_LOG", "error")
        .stdin(Stdio::from(slave.try_clone().unwrap()))
        .stdout(Stdio::from(slave.try_clone().unwrap()))
        .stderr(Stdio::from(slave));
    // Own session, so nothing the wrapper signals reaches the test runner.
    // SAFETY: setsid is async-signal-safe.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let mut child = cmd.spawn().unwrap();

    let out = Arc::new(Mutex::new(Vec::new()));
    let mut reader = term.try_clone().unwrap();
    let sink = out.clone();
    // Not joined: it ends by itself once the last program-side fd closes.
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            sink.lock().unwrap().extend_from_slice(&buf[..n]);
        }
    });

    let asked = wait_for(&out, b"\x1b[6n", Duration::from_secs(10));
    term.write_all(b"echo KEPT-$((6*7))").unwrap();
    if asked && reply {
        std::thread::sleep(Duration::from_millis(100));
        term.write_all(b"\x1b[4;1R").unwrap();
    }
    // Past the wrapper's wait whether or not it was answered.
    std::thread::sleep(Duration::from_millis(2500));
    term.write_all(b"\r").unwrap();
    let ran = asked && wait_for(&out, b"KEPT-42", Duration::from_secs(10));
    let _ = term.write_all(b"exit\r");
    std::thread::sleep(Duration::from_millis(300));
    let _ = child.kill();
    let _ = child.wait();
    let shown = String::from_utf8_lossy(&out.lock().unwrap()).into_owned();
    (ran, shown)
}

#[test]
fn keys_typed_before_the_cursor_reply_reach_the_child() {
    let (ran, shown) = type_during_query(true);
    assert!(ran, "typed command never ran; terminal showed: {shown:?}");
}

#[test]
fn keys_typed_when_the_terminal_never_replies_reach_the_child() {
    let (ran, shown) = type_during_query(false);
    assert!(ran, "typed command never ran; terminal showed: {shown:?}");
}
