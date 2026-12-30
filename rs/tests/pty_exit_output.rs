//! Exercise the complete wrapper. The PTY reader can still have data queued
//! when the child exits, including on a failed command.
#![cfg(unix)]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::time::Duration;

#[test]
fn immediate_exit_preserves_the_last_burst_and_exit_code() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path();
    let command = dir.join("codex");
    fs::write(
        &command,
        r#"#!/bin/sh
case "$1" in --version|-V) echo 'fixture 0.0.1'; exit 0 ;; esac
printf 'BEGIN-OUTPUT:'
/bin/cat payload
printf ':END-OUTPUT\n'
exit "$TEST_EXIT"
"#,
    )
    .unwrap();
    fs::set_permissions(&command, fs::Permissions::from_mode(0o700)).unwrap();
    let path = std::env::join_paths([dir, Path::new("/usr/bin"), Path::new("/bin")]).unwrap();
    let payload = "0123456789abcdef".repeat(16 * 1024);
    fs::write(dir.join("payload"), &payload).unwrap();
    let expected = format!("BEGIN-OUTPUT:{payload}:END-OUTPUT");

    for code in [0, 7] {
        let output = assert_cmd::Command::new(env!("CARGO_BIN_EXE_agent-yes"))
            .env_clear()
            .env("HOME", dir)
            .env("AGENT_YES_HOME", dir.join("state"))
            .env("PATH", &path)
            .env("SHELL", "/bin/sh")
            .env("TERM", "xterm-256color")
            .env("TEST_EXIT", code.to_string())
            .current_dir(dir)
            .args([
                "--cli",
                "codex",
                "--force-tty",
                "--robust=false",
                "--",
                "fixture",
            ])
            .timeout(Duration::from_secs(30))
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(code));
        let raw = String::from_utf8_lossy(&output.stdout);
        assert!(
            raw.contains(&expected),
            "incomplete PTY output on exit {code} (received {} bytes)",
            raw.len()
        );
    }
}
