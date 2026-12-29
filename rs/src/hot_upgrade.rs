//! Zero-downtime PTY hot-upgrade via in-place `execve()`.
//!
//! When a running `agent-yes` wrapper receives `SIGUSR2` (Unix), it:
//! 1. Flushes its raw log writer.
//! 2. Persists a versioned [`HandoffState`] JSON file under
//!    `$AGENT_YES_HOME/handoff/<pid>.json`.
//! 3. Clears `FD_CLOEXEC` on the PTY master fd (and optional FIFO keepalive fd).
//! 4. Replaces itself in-place via `execve()` with
//!    `--adopt-pty-fd <fd> --child-pid <pid> --handoff-state <path>`.
//!
//! The new binary image inherits the same PID, the live PTY master fd, the live
//! child process, and the open FIFO fd without ever killing the child, unlinking
//! the FIFO, or marking the agent `exited` in `pids.jsonl`.

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// Current on-disk schema version for [`HandoffState`].
pub const HANDOFF_STATE_VERSION: u32 = 1;

/// Full agent identity and runtime state serialized across an in-place
/// `execve()` hot-upgrade.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct HandoffState {
    pub version: u32,

    // Full agent identity
    pub agent_id: Option<String>,
    pub pid: u32,
    pub wrapper_pid: u32,
    pub child_pid: u32,
    pub spawner_id: Option<String>,
    pub spawner_pid: Option<u32>,
    pub parent_pid: Option<u32>,
    pub parent_agent_id: Option<String>,
    pub cli: String,
    pub cwd: String,
    pub prompt: Option<String>,
    pub started_at: i64,
    pub log_file: Option<String>,
    pub fifo_file: Option<String>,
    pub cols: u16,
    pub rows: u16,

    // Runtime state
    pub init_msg_sent: bool,
    pub is_ready: bool,
    pub last_approval_card: Option<String>,
    pub quota_wait_until_ms: Option<i64>,
    pub auto_yes: bool,
    pub idle_exit: Option<u64>,
    pub verbose: bool,
    pub non_tty: bool,
    pub fifo_keepalive_fd: Option<i32>,
}

/// Resolve the handoff state path `$AGENT_YES_HOME/handoff/<pid>.json`.
pub fn handoff_state_path(pid: u32) -> Result<PathBuf> {
    let base = crate::log_files::global_dir()
        .ok_or_else(|| anyhow!("Could not resolve AGENT_YES_HOME / ~/.agent-yes directory"))?;
    Ok(base.join("handoff").join(format!("{pid}.json")))
}

/// Persist [`HandoffState`] to `$AGENT_YES_HOME/handoff/<pid>.json` atomically.
pub fn write_handoff_state(state: &HandoffState) -> Result<PathBuf> {
    let path = handoff_state_path(state.pid)?;
    write_handoff_state_to(&path, state)?;
    Ok(path)
}

/// Persist [`HandoffState`] to an explicit path atomically (write temp + rename).
pub fn write_handoff_state_to(path: &Path, state: &HandoffState) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("Failed to create handoff dir {:?}", parent))?;
    }
    let tmp = path.with_extension("json.tmp");
    let json = serde_json::to_vec_pretty(state).context("Failed to serialize HandoffState")?;
    std::fs::write(&tmp, &json)
        .with_context(|| format!("Failed to write temp handoff state {:?}", tmp))?;
    std::fs::rename(&tmp, path)
        .with_context(|| format!("Failed to rename {:?} -> {:?}", tmp, path))?;
    Ok(())
}

/// Read [`HandoffState`] from `path`, validate its version, and delete the file.
pub fn read_and_remove_handoff_state(path: &Path) -> Result<HandoffState> {
    let raw = std::fs::read_to_string(path)
        .with_context(|| format!("Failed to read handoff state {:?}", path))?;
    let state: HandoffState = serde_json::from_str(&raw)
        .with_context(|| format!("Failed to parse handoff state {:?}", path))?;
    if state.version != HANDOFF_STATE_VERSION {
        return Err(anyhow!(
            "Unsupported handoff state version {} (expected {})",
            state.version,
            HANDOFF_STATE_VERSION
        ));
    }
    let _ = std::fs::remove_file(path);
    Ok(state)
}

/// Clear `FD_CLOEXEC` on `fd` so it survives `execve()`.
#[cfg(unix)]
pub fn clear_cloexec(fd: i32) -> std::io::Result<()> {
    // SAFETY: fcntl(F_GETFD / F_SETFD) with integer flags is safe for any fd;
    // invalid fds return -1 with EBADF which we surface as io::Error.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    if flags < 0 {
        return Err(std::io::Error::last_os_error());
    }
    let new_flags = flags & !libc::FD_CLOEXEC;
    if unsafe { libc::fcntl(fd, libc::F_SETFD, new_flags) } < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// Re-set `FD_CLOEXEC` on `fd` (used after adopt or on `execve()` rollback).
#[cfg(unix)]
pub fn set_cloexec(fd: i32) -> std::io::Result<()> {
    // SAFETY: fcntl(F_GETFD / F_SETFD) with integer flags is safe for any fd;
    // invalid fds return -1 with EBADF which we surface as io::Error.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    if flags < 0 {
        return Err(std::io::Error::last_os_error());
    }
    let new_flags = flags | libc::FD_CLOEXEC;
    if unsafe { libc::fcntl(fd, libc::F_SETFD, new_flags) } < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(unix))]
pub fn clear_cloexec(_fd: i32) -> std::io::Result<()> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "FD_CLOEXEC manipulation is only supported on Unix",
    ))
}

#[cfg(not(unix))]
pub fn set_cloexec(_fd: i32) -> std::io::Result<()> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "FD_CLOEXEC manipulation is only supported on Unix",
    ))
}

/// Resolve the target executable for hot-upgrade:
/// 1. `AY_HOT_UPGRADE_BIN` env override, when it is an absolute path.
/// 2. `std::env::current_exe()`.
pub fn resolve_upgrade_exe() -> Result<PathBuf> {
    if let Some(exe) = override_exe(std::env::var_os("AY_HOT_UPGRADE_BIN")) {
        return Ok(exe);
    }
    std::env::current_exe().context("Failed to resolve current executable for hot-upgrade")
}

/// The program the override names. A relative path is none: it would be a file
/// of whatever directory the agent works in. (One that a `.env` file there
/// sets never gets here: ts/ownEnv.ts drops it before the runner starts.)
fn override_exe(value: Option<std::ffi::OsString>) -> Option<PathBuf> {
    let exe = PathBuf::from(value?.to_str()?.trim());
    exe.is_absolute().then_some(exe)
}

/// Replace the current process image in-place via `execve()` into adopt mode.
///
/// On success, this function never returns. On failure, it returns the OS error
/// so the caller can restore `FD_CLOEXEC`, remove the temporary handoff file,
/// and keep running normally.
#[cfg(unix)]
pub fn exec_self_handoff(
    exe: &Path,
    master_fd: i32,
    child_pid: u32,
    state_path: &Path,
) -> std::io::Error {
    use std::os::unix::process::CommandExt;
    std::process::Command::new(exe)
        .arg("--adopt-pty-fd")
        .arg(master_fd.to_string())
        .arg("--child-pid")
        .arg(child_pid.to_string())
        .arg("--handoff-state")
        .arg(state_path)
        .exec()
}

#[cfg(not(unix))]
pub fn exec_self_handoff(
    _exe: &Path,
    _master_fd: i32,
    _child_pid: u32,
    _state_path: &Path,
) -> std::io::Error {
    std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "In-place execve hot-upgrade is only supported on Unix",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_state() -> HandoffState {
        HandoffState {
            version: HANDOFF_STATE_VERSION,
            agent_id: Some("a1b2c3d4e5f6".to_string()),
            pid: 4242,
            wrapper_pid: 4242,
            child_pid: 4243,
            spawner_id: Some("112233445566".to_string()),
            spawner_pid: Some(1000),
            parent_pid: Some(1000),
            parent_agent_id: Some("112233445566".to_string()),
            cli: "bash".to_string(),
            cwd: "/tmp/workspace".to_string(),
            prompt: Some("echo hello".to_string()),
            started_at: 1_700_000_000_000,
            log_file: Some("/tmp/workspace/.agent-yes/20260101.raw.log".to_string()),
            fifo_file: Some("/tmp/home/fifo/4242.stdin".to_string()),
            cols: 120,
            rows: 40,
            init_msg_sent: true,
            is_ready: true,
            last_approval_card: Some("worker needs approval for Bash".to_string()),
            quota_wait_until_ms: Some(1_700_003_600_000),
            auto_yes: true,
            idle_exit: Some(60_000),
            verbose: false,
            non_tty: true,
            fifo_keepalive_fd: Some(7),
        }
    }

    #[test]
    fn override_must_be_an_absolute_path() {
        let exe = |v: &str| override_exe(Some(v.into()));
        let abs = std::env::temp_dir().join("ay-new");
        assert_eq!(exe(&format!(" {} ", abs.display())), Some(abs));
        for relative in ["", "  ", "ay-new", "./ay-new", "../ay-new"] {
            assert_eq!(exe(relative), None, "{relative:?}");
        }
        assert_eq!(override_exe(None), None);
    }

    #[test]
    fn handoff_state_roundtrip_and_delete() {
        let dir = std::env::temp_dir().join(format!(
            "ay-hot-upgrade-test-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let path = dir.join("handoff").join("4242.json");
        let original = sample_state();

        write_handoff_state_to(&path, &original).expect("write handoff state");
        assert!(path.exists(), "handoff state file should exist after write");

        let restored = read_and_remove_handoff_state(&path).expect("read handoff state");
        assert_eq!(restored, original);
        assert!(
            !path.exists(),
            "handoff state file should be deleted on adopt"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn handoff_state_rejects_unknown_version() {
        let dir = std::env::temp_dir().join(format!(
            "ay-hot-upgrade-ver-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let path = dir.join("bad.json");
        let mut state = sample_state();
        state.version = 999;
        write_handoff_state_to(&path, &state).expect("write");

        let err = read_and_remove_handoff_state(&path).unwrap_err();
        assert!(err
            .to_string()
            .contains("Unsupported handoff state version"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn cloexec_clear_and_set_roundtrip() {
        let mut fds = [0i32; 2];
        assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
        let fd = fds[0];

        set_cloexec(fd).expect("set_cloexec");
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
        assert_ne!(flags & libc::FD_CLOEXEC, 0, "FD_CLOEXEC should be set");

        clear_cloexec(fd).expect("clear_cloexec");
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
        assert_eq!(flags & libc::FD_CLOEXEC, 0, "FD_CLOEXEC should be cleared");

        set_cloexec(fd).expect("re-set_cloexec");
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
        assert_ne!(flags & libc::FD_CLOEXEC, 0, "FD_CLOEXEC should be re-set");

        unsafe {
            libc::close(fds[0]);
            libc::close(fds[1]);
        }
    }
}
