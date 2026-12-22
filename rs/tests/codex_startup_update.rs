#![cfg(unix)]

use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;
use std::sync::mpsc;
use std::time::{Duration, Instant};

const FAKE_CODEX: &str = r#"#!/bin/sh
set -eu
if [ ! -f first-argv ]; then
  printf '%s\0' "$@" > first-argv
elif [ ! -f second-argv ]; then
  printf '%s\0' "$@" > second-argv
else
  printf 'unexpected extra start\n' > third-start
  exit 90
fi
if [ "$AY_TEST_UPDATE" = normal ]; then
  printf 'Normal exit\n'
  exit 0
fi
if [ "$AY_TEST_UPDATE" = plain_text ]; then
  printf 'Update available\n1. Update now\n2. Skip\nUpdating Codex via `test package manager`...\n\360\237\216\211 Update ran successfully! Please restart Codex.\n'
  exit 0
fi
if [ "$AY_TEST_UPDATE" = inline ]; then
  printf '\033[1mUpdate available\033[0m\r\n1. Update now\r\n2. Skip\r\n\033[2K\r\nUpdating Codex via `test package manager`...\r\n\360\237\216\211 Update ran successfully! Please restart Codex.\r\n'
  exit 0
fi
if [ "$AY_TEST_UPDATE" = single_write ]; then
  printf '\033[?1049h\033[1mUpdate available\033[0m\r\n1. Update now\r\n2. Skip\r\n\033[?1049l\r\nUpdating Codex via `test package manager`...\r\n\360\237\216\211 Update ran successfully! Please restart Codex.\r\n'
  exit 0
fi
if [ "$AY_TEST_UPDATE" != explicit ]; then
  printf '\033[?1049h\033[1mUpdate available\033[0m\r\n1. Update now\r\n2. Skip\r\n'
  if [ "$AY_TEST_UPDATE" = interactive ]; then
    IFS= read -r key
  else
    /bin/sleep 0.05
  fi
  printf '\033[?1049l\r\n'
fi
if [ "$AY_TEST_UPDATE" = already_started ] || [ "$AY_TEST_UPDATE" = already_started_verbose ]; then
  printf 'To continue this session, run codex resume example-session\r\n'
fi
printf 'Updating Codex via `test package manager`...\r\n'
if [ "$AY_TEST_UPDATE" = already_started_verbose ]; then
  i=0
  line='updater progress 0123456789abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz0123456789'
  while [ "$i" -lt 1200 ]; do
    printf '%s\r\n' "$line"
    i=$((i + 1))
  done
fi
if [ "$AY_TEST_UPDATE" = failure ]; then
  exit 42
fi
if [ "$AY_TEST_UPDATE" = interactive ]; then
  /bin/mv codex-next codex
fi
printf '\360\237\216\211 Update ran successfully! Please restart Codex.\r\n'
"#;

const UPDATED_CODEX: &str = r#"#!/bin/sh
set -eu
printf '%s\0' "$@" > second-argv
printf 'Resumed Codex fixture\n'
IFS= read -r key
printf '%s' "$key" > resumed-input
"#;

fn fixture(directory: &Path) -> std::ffi::OsString {
    for (name, source) in [("codex", FAKE_CODEX), ("codex-next", UPDATED_CODEX)] {
        let path = directory.join(name);
        fs::write(&path, source).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
    }
    std::env::join_paths([directory, Path::new("/usr/bin"), Path::new("/bin")]).unwrap()
}

#[test]
fn restarts_the_same_resume_command_and_forwards_the_first_key() {
    let home = tempfile::tempdir().unwrap();
    let pair = native_pty_system()
        .openpty(PtySize {
            rows: 24,
            cols: 100,
            pixel_width: 0,
            pixel_height: 0,
        })
        .unwrap();
    let mut cmd = CommandBuilder::new(env!("CARGO_BIN_EXE_agent-yes"));
    cmd.env_clear();
    cmd.env("HOME", home.path());
    cmd.env("PATH", fixture(home.path()));
    cmd.env("TERM", "xterm-256color");
    cmd.env("AY_TEST_UPDATE", "interactive");
    cmd.cwd(home.path());
    cmd.args([
        "--auto=no",
        "--robust=false",
        "codex",
        "resume",
        "22222222-3333-4444-5555-666666666666",
        "--",
        "Keep the prompt's spacing: two  spaces",
    ]);

    let mut child = pair.slave.spawn_command(cmd).unwrap();
    drop(pair.slave);
    let mut writer = pair.master.take_writer().unwrap();
    let mut reader = pair.master.try_clone_reader().unwrap();
    let (sender, received) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = [0; 4096];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 || sender.send(buf[..n].to_vec()).is_err() {
                break;
            }
        }
    });

    let mut transcript = Vec::new();
    let mut wait_for = |needle: &str| {
        let deadline = Instant::now() + Duration::from_secs(6);
        while Instant::now() < deadline {
            if let Ok(chunk) = received.recv_timeout(Duration::from_millis(50)) {
                transcript.extend(chunk);
                if String::from_utf8_lossy(&transcript).contains(needle) {
                    return true;
                }
            }
        }
        false
    };
    // Respond to the wrapper's cursor seed query as a real terminal would.
    let resumed = wait_for("\x1b[6n")
        && writer.write_all(b"\x1b[1;1R").is_ok()
        && wait_for("Update now")
        && writer.write_all(b"\r").is_ok()
        && wait_for("Resumed Codex fixture")
        && writer.write_all(b"first key\r").is_ok();
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut status = child.try_wait().unwrap();
    while resumed && status.is_none() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
        status = child.try_wait().unwrap();
    }
    if status.is_none() {
        let _ = child.kill();
        child.wait().unwrap();
    }
    assert!(resumed, "{}", String::from_utf8_lossy(&transcript));
    assert!(
        status.is_some_and(|s| s.success()),
        "{}",
        String::from_utf8_lossy(&transcript)
    );
    assert_eq!(
        fs::read(home.path().join("resumed-input")).unwrap(),
        b"first key"
    );
    let first = fs::read(home.path().join("first-argv")).unwrap();
    let second = fs::read(home.path().join("second-argv")).unwrap();
    assert_eq!(first, second);
    assert!(first.split(|b| *b == 0).any(|arg| arg == b"resume"));
    assert!(first
        .split(|b| *b == 0)
        .any(|arg| arg == b"22222222-3333-4444-5555-666666666666"));
    assert!(first
        .split(|b| *b == 0)
        .any(|arg| arg == b"Keep the prompt's spacing: two  spaces"));
    assert!(!home.path().join("third-start").exists());
}

#[test]
fn retries_only_once_and_only_for_a_successful_startup_update() {
    for (scenario, expected_status, expected_retry) in [
        ("normal", 0, false),
        ("failure", 42, false),
        ("explicit", 0, false),
        ("already_started", 0, false),
        ("already_started_verbose", 0, false),
        ("plain_text", 0, false),
        ("plain_text_exec", 0, false),
        ("single_write_exec", 0, false),
        ("single_write", 0, true),
        ("inline", 0, true),
        ("repeat", 0, true),
    ] {
        let home = tempfile::tempdir().unwrap();
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_agent-yes"));
        let codex_arg = if scenario == "explicit" {
            "update"
        } else if scenario == "plain_text_exec" || scenario == "single_write_exec" {
            "exec"
        } else {
            "resume"
        };
        let output = cmd
            .env_clear()
            .env("HOME", home.path())
            .env("PATH", fixture(home.path()))
            .env("TERM", "xterm-256color")
            .env(
                "AY_TEST_UPDATE",
                if scenario == "plain_text_exec" {
                    "plain_text"
                } else if scenario == "single_write_exec" {
                    "single_write"
                } else {
                    scenario
                },
            )
            .current_dir(home.path())
            .args(["--auto=no", "--robust=false", "codex", codex_arg])
            .output()
            .unwrap();
        assert_eq!(
            output.status.code(),
            Some(expected_status),
            "{scenario}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(
            home.path().join("second-argv").exists(),
            expected_retry,
            "{scenario}"
        );
        if expected_retry {
            let first = fs::read(home.path().join("first-argv")).unwrap();
            let second = fs::read(home.path().join("second-argv")).unwrap();
            assert_eq!(first, second);
            assert!(first.split(|b| *b == 0).any(|arg| arg == b"resume"));
        }
        assert!(!home.path().join("third-start").exists(), "{scenario}");
    }
}
