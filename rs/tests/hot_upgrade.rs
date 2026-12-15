//! Unix integration tests for zero-downtime PTY hot-upgrade via `SIGUSR2` + `execve()`.

#![cfg(unix)]

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

fn extract_child_pid(log: &str, marker: &str) -> Option<u32> {
    for line in log.lines().rev() {
        if let Some(pos) = line.find(marker) {
            let rest = &line[pos + marker.len()..];
            let digits: String = rest
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            if let Ok(pid) = digits.parse::<u32>() {
                if pid > 0 {
                    return Some(pid);
                }
            }
        }
    }
    None
}

fn read_pid_records(home: &Path, pid: u32) -> Vec<serde_json::Value> {
    let path = home.join("pids.jsonl");
    let Ok(raw) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    raw.lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .filter(|v| v.get("pid").and_then(|p| p.as_u64()) == Some(pid as u64))
        .collect()
}

fn wait_until<T>(timeout: Duration, mut f: impl FnMut() -> Option<T>) -> Option<T> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Some(v) = f() {
            return Some(v);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    None
}

#[test]
fn sigusr2_hot_upgrade_preserves_pty_child_fifo_and_identity() {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_agent-yes"));
    let uniq = format!(
        "ay-hot-upgrade-it-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    );
    let root = std::env::temp_dir().join(uniq);
    let home = root.join("home");
    let workdir = root.join("work");
    fs::create_dir_all(&home).expect("create temp AGENT_YES_HOME");
    fs::create_dir_all(&workdir).expect("create temp workdir");

    let parent_pid_env = 424242u32;

    let mut child = Command::new(&bin)
        .current_dir(&workdir)
        .env("AGENT_YES_HOME", &home)
        .env("AGENT_YES_PID", parent_pid_env.to_string())
        .env("AY_HOT_UPGRADE_BIN", &bin)
        .args([
            "--cli",
            "bash",
            "--no-tty",
            "--robust",
            "false",
            "--",
            "echo INIT_MARKER_ONCE PRE_CHILD_PID=$$",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn agent-yes");

    let wrapper_pid = child.id();

    // Wait for active record in pids.jsonl.
    let initial_rec = wait_until(Duration::from_secs(10), || {
        let recs = read_pid_records(&home, wrapper_pid);
        recs.into_iter()
            .rev()
            .find(|r| r.get("status").and_then(|s| s.as_str()) == Some("active"))
    })
    .expect("wrapper should register active record in pids.jsonl");

    let agent_id = initial_rec
        .get("agent_id")
        .and_then(|v| v.as_str())
        .expect("agent_id")
        .to_string();
    let started_at = initial_rec
        .get("started_at")
        .and_then(|v| v.as_i64())
        .expect("started_at");
    let parent_pid = initial_rec
        .get("parent_pid")
        .and_then(|v| v.as_u64())
        .expect("parent_pid");
    assert_eq!(parent_pid, parent_pid_env as u64);

    let log_file = PathBuf::from(
        initial_rec
            .get("log_file")
            .and_then(|v| v.as_str())
            .expect("log_file"),
    );
    let fifo_file = PathBuf::from(
        initial_rec
            .get("fifo_file")
            .and_then(|v| v.as_str())
            .expect("fifo_file"),
    );

    // Wait for initial typed prompt to execute and appear in raw log.
    let child_pid_before = wait_until(Duration::from_secs(10), || {
        let content = fs::read_to_string(&log_file).ok()?;
        extract_child_pid(&content, "PRE_CHILD_PID=")
    })
    .expect("initial prompt output with child PID should appear in raw log");

    let init_count_before = fs::read_to_string(&log_file)
        .unwrap_or_default()
        .matches("INIT_MARKER_ONCE")
        .count();

    // Trigger in-place hot-upgrade via SIGUSR2.
    assert_eq!(
        unsafe { libc::kill(wrapper_pid as i32, libc::SIGUSR2) },
        0,
        "SIGUSR2 should succeed"
    );

    // Give execve() + adopt mode a moment to complete and consume the handoff file.
    let handoff_path = home.join("handoff").join(format!("{wrapper_pid}.json"));
    std::thread::sleep(Duration::from_millis(500));
    wait_until(Duration::from_secs(5), || {
        (!handoff_path.exists()).then_some(())
    })
    .expect("handoff state file should be removed after adopt");

    // Wrapper PID must still be alive.
    assert!(
        child.try_wait().expect("try_wait").is_none(),
        "wrapper should still be running after SIGUSR2"
    );

    // Send input through the existing FIFO after SIGUSR2 and verify it reaches
    // the exact same live bash child process.
    {
        let mut f = OpenOptions::new()
            .write(true)
            .open(&fifo_file)
            .expect("open FIFO for write after hot-upgrade");
        f.write_all(b"echo POST_UPGRADE_FIFO_OK POST_CHILD_PID=$$\n")
            .expect("write to FIFO");
        f.flush().expect("flush FIFO");
    }

    let child_pid_after = wait_until(Duration::from_secs(10), || {
        let content = fs::read_to_string(&log_file).ok()?;
        if !content.contains("POST_UPGRADE_FIFO_OK") {
            return None;
        }
        extract_child_pid(&content, "POST_CHILD_PID=")
    })
    .expect("FIFO input after SIGUSR2 should reach child and append to log");

    assert_eq!(
        child_pid_before, child_pid_after,
        "child PID must not change across hot-upgrade"
    );

    // Verify initial prompt was NOT re-sent after hot-upgrade.
    let init_count_after = fs::read_to_string(&log_file)
        .unwrap_or_default()
        .matches("INIT_MARKER_ONCE")
        .count();
    assert_eq!(
        init_count_before, init_count_after,
        "initial prompt must not be re-sent after hot-upgrade"
    );

    // Verify pids.jsonl preserved identity and never transitioned to exited.
    let recs_after = read_pid_records(&home, wrapper_pid);
    assert!(!recs_after.is_empty());
    assert!(
        recs_after
            .iter()
            .all(|r| r.get("status").and_then(|s| s.as_str()) != Some("exited")),
        "agent must never transition to exited during hot-upgrade: {recs_after:?}"
    );
    let latest = recs_after.last().unwrap();
    assert_eq!(
        latest.get("agent_id").and_then(|v| v.as_str()),
        Some(agent_id.as_str())
    );
    assert_eq!(
        latest.get("started_at").and_then(|v| v.as_i64()),
        Some(started_at)
    );
    assert_eq!(
        latest.get("parent_pid").and_then(|v| v.as_u64()),
        Some(parent_pid_env as u64)
    );

    // Cleanly exit the shell via FIFO and wait for wrapper to finish.
    if let Ok(mut f) = OpenOptions::new().write(true).open(&fifo_file) {
        let _ = f.write_all(b"exit\n");
        let _ = f.flush();
    }
    let exited = wait_until(Duration::from_secs(10), || child.try_wait().ok().flatten());
    if exited.is_none() {
        let _ = child.kill();
        let _ = child.wait();
    }
    let _ = fs::remove_dir_all(&root);
}
