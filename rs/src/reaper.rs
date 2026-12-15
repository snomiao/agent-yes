//! Defense-in-depth orphan reaper — complements `pty_spawner::reap_group`.
//!
//! reap_group kills the agent's process group when the *wrapper* exits cleanly.
//! But if the wrapper is killed WITHOUT running that cleanup — SIGKILL by an OOM
//! killer or an `oxmgr`/launchd force-restart, a panic — its leaked descendants
//! (a `yes | cmd`, a runaway build) survive, reparented to PID 1, pinning cores.
//!
//! So we persist each running agent's `(wrapper pid, agent pgid)`. A sweep (run
//! at every agent startup, plus the `ay reap` command) kills the recorded pgid of
//! any agent whose wrapper is now GONE, then forgets it. Because it targets a
//! RECORDED pgid of a CONFIRMED-DEAD wrapper — never `ppid==1` — it is
//! container-safe (where PID 1 is the init with many legitimate children) and
//! never touches a process outside a dead agent's own group.

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::PathBuf;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReapEntry {
    pub wpid: i32, // the agent-yes wrapper process
    pub pgid: i32, // the agent CLI's process group (it leads its own session)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SweepSummary {
    pub dry_run: bool,
    pub reaped: Vec<ReapEntry>,
    pub kept: usize,
    pub pruned_activity_markers: usize,
}

const HELP_TEXT: &str = "\
Usage: ay reap [--dry-run] [--json]
Reap orphaned agent process groups and prune stale activity markers.

Options:
      --dry-run   Inspect without killing process groups or modifying files
      --json      Output machine-readable JSON summary
  -h, --help      Show help
";

fn registry_path() -> PathBuf {
    crate::log_files::global_dir()
        .unwrap_or_else(|| PathBuf::from(".agent-yes"))
        .join("reaper.jsonl")
}

#[cfg(unix)]
fn is_alive(pid: i32) -> bool {
    if pid <= 1 {
        return false;
    }
    // kill(pid, 0) probes existence: 0 == alive & signalable; EPERM == alive but
    // owned by another user; ESRCH == gone.
    // SAFETY: signal 0 delivers nothing; `pid > 1` names one process.
    let rc = unsafe { libc::kill(pid, 0) };
    rc == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}
#[cfg(not(unix))]
fn is_alive(_pid: i32) -> bool {
    true
}

/// Record this wrapper + its agent's process group so a later sweep can reap the
/// group if the wrapper dies without cleaning up. Best-effort.
pub fn register(wrapper_pid: u32, pgid: i32) {
    if pgid <= 1 {
        return; // never persist a group we'd refuse to signal anyway
    }
    let path = registry_path();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let Ok(line) = serde_json::to_string(&ReapEntry {
        wpid: wrapper_pid as i32,
        pgid,
    }) else {
        return;
    };
    // O_APPEND keeps concurrent agents' small writes from interleaving.
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "{line}");
    }
}

/// SIGKILL the recorded process group of every agent whose wrapper has exited,
/// and rewrite the registry keeping only still-running agents. Best-effort.
pub fn sweep() {
    let _ = sweep_with_options(false);
}

/// Sweep with optional `dry_run`, returning a structured summary of what was
/// (or would be) reaped and pruned.
pub fn sweep_with_options(dry_run: bool) -> SweepSummary {
    // Independent of the registry below (an agent may leak an activity marker
    // without being registered), so prune first — before the no-registry return.
    let pruned_activity_markers =
        crate::fifo::prune_stale_activity_markers_with_options(|pid| is_alive(pid as i32), dry_run);
    let path = registry_path();
    let Ok(content) = fs::read_to_string(&path) else {
        return SweepSummary {
            dry_run,
            reaped: Vec::new(),
            kept: 0,
            pruned_activity_markers,
        };
    };
    let mut keep: Vec<String> = Vec::new();
    let mut reaped: Vec<ReapEntry> = Vec::new();
    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<ReapEntry>(line) else {
            continue; // drop malformed lines
        };
        if is_alive(entry.wpid) {
            keep.push(format!("{line}\n")); // agent still running — keep watching it
            continue;
        }
        // Wrapper gone — reap any survivors in its recorded group. The pgid
        // outlives the group leader, so this catches descendants already
        // reparented to PID 1. The `> 1` guard is critical: kill(-1) would
        // signal every process the user owns.
        #[cfg(unix)]
        if !dry_run && entry.pgid > 1 {
            // SAFETY: plain syscall; the guard above keeps the target a group.
            unsafe {
                libc::kill(-entry.pgid, libc::SIGKILL);
            }
        }
        reaped.push(entry);
    }
    if !dry_run {
        let tmp = path.with_extension("jsonl.tmp");
        if fs::write(&tmp, keep.concat()).is_ok() {
            let _ = fs::rename(&tmp, &path);
        }
    }
    SweepSummary {
        dry_run,
        reaped,
        kept: keep.len(),
        pruned_activity_markers,
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
struct ReapCliArgs {
    help: bool,
    dry_run: bool,
    json: bool,
}

fn parse_reap_args(args: &[String]) -> Result<ReapCliArgs, String> {
    let mut parsed = ReapCliArgs::default();
    for arg in args {
        match arg.as_str() {
            "-h" | "--help" => parsed.help = true,
            "--dry-run" => parsed.dry_run = true,
            "--json" => parsed.json = true,
            _ if arg.starts_with('-') => return Err(format!("Unknown argument: {arg}")),
            _ => return Err(format!("Unexpected argument: {arg}")),
        }
    }
    Ok(parsed)
}

/// Execute `ay reap [--dry-run] [--json]` writing output to the supplied writers.
pub fn run_reap_with_writers(
    args: &[String],
    out: &mut dyn Write,
    err: &mut dyn Write,
) -> i32 {
    let parsed = match parse_reap_args(args) {
        Ok(p) => p,
        Err(msg) => {
            let _ = writeln!(err, "ay reap: {msg}");
            return 1;
        }
    };
    if parsed.help {
        let _ = write!(out, "{HELP_TEXT}");
        return 0;
    }
    let summary = sweep_with_options(parsed.dry_run);
    if parsed.json {
        if let Ok(text) = serde_json::to_string_pretty(&summary) {
            let _ = writeln!(out, "{text}");
        }
        return 0;
    }
    if parsed.dry_run {
        if summary.reaped.is_empty() && summary.pruned_activity_markers == 0 {
            let _ = writeln!(out, "dry-run: nothing to reap ({} live)", summary.kept);
        } else {
            let _ = writeln!(
                out,
                "dry-run: would reap {} orphaned group(s) and prune {} stale activity marker(s) ({} live)",
                summary.reaped.len(),
                summary.pruned_activity_markers,
                summary.kept
            );
            for entry in &summary.reaped {
                let _ = writeln!(out, "  wpid={} pgid={}", entry.wpid, entry.pgid);
            }
        }
    }
    0
}

/// Native `ay reap` CLI entry point.
pub fn run_reap(args: &[String]) -> i32 {
    let mut stdout = std::io::stdout().lock();
    let mut stderr = std::io::stderr().lock();
    run_reap_with_writers(args, &mut stdout, &mut stderr)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_alive_self_and_dead() {
        assert!(is_alive(std::process::id() as i32));
        assert!(!is_alive(999_999)); // almost certainly nonexistent
        assert!(!is_alive(1)); // PID 1 guarded out (never treated as a reapable wrapper)
        assert!(!is_alive(0));
    }

    #[test]
    fn test_register_and_sweep_keeps_live_drops_dead() {
        // Isolate the registry under a temp HOME so we don't touch the real file.
        let _guard = crate::log_files::ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let prev = std::env::var_os("AGENT_YES_HOME");
        std::env::set_var("AGENT_YES_HOME", dir.path());

        // A live wrapper (us) is kept; a dead wrapper (999999) is dropped. The
        // live entry's pgid is never signalled (wrapper alive); the dead entry's
        // pgid points at a nonexistent group so its kill is a harmless ESRCH
        // no-op — we only exercise the bookkeeping here, not real signalling.
        register(std::process::id() as u32, 222_222);
        register(999_999, 999_998);
        sweep();

        let left = fs::read_to_string(registry_path()).unwrap();
        let lines: Vec<&str> = left.lines().filter(|l| !l.trim().is_empty()).collect();
        assert_eq!(lines.len(), 1, "only the live wrapper should remain");
        assert!(lines[0].contains(&std::process::id().to_string()));

        match prev {
            Some(v) => std::env::set_var("AGENT_YES_HOME", v),
            None => std::env::remove_var("AGENT_YES_HOME"),
        }
    }

    #[test]
    fn test_reap_cli_help_and_unknown_flag() {
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run_reap_with_writers(&["--help".to_string()], &mut out, &mut err);
        assert_eq!(code, 0);
        assert!(String::from_utf8_lossy(&out).contains("Usage: ay reap"));
        assert!(err.is_empty());

        let mut out2 = Vec::new();
        let mut err2 = Vec::new();
        let code2 = run_reap_with_writers(&["--bogus".to_string()], &mut out2, &mut err2);
        assert_eq!(code2, 1);
        assert!(out2.is_empty());
        assert!(String::from_utf8_lossy(&err2).contains("Unknown argument: --bogus"));
    }

    #[test]
    fn test_reap_cli_dry_run_preserves_files_and_outputs_json() {
        let _guard = crate::log_files::ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let prev = std::env::var_os("AGENT_YES_HOME");
        std::env::set_var("AGENT_YES_HOME", dir.path());

        let act_dir = dir.path().join("activity");
        fs::create_dir_all(&act_dir).unwrap();
        let stale_marker = act_dir.join("999999.stdin");
        fs::write(&stale_marker, "12345").unwrap();

        register(std::process::id(), 222_222);
        register(999_999, 999_998);

        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run_reap_with_writers(
            &["--dry-run".to_string(), "--json".to_string()],
            &mut out,
            &mut err,
        );
        assert_eq!(code, 0);
        assert!(err.is_empty());
        let summary: SweepSummary = serde_json::from_slice(&out).unwrap();
        assert!(summary.dry_run);
        assert_eq!(summary.kept, 1);
        assert_eq!(summary.reaped.len(), 1);
        assert_eq!(summary.reaped[0].wpid, 999_999);
        assert_eq!(summary.pruned_activity_markers, 1);

        // Dry run must NOT delete the stale marker or rewrite the registry.
        assert!(stale_marker.exists());
        let reg = fs::read_to_string(registry_path()).unwrap();
        assert_eq!(reg.lines().filter(|l| !l.trim().is_empty()).count(), 2);

        // Now run actual sweep (no flags) — silent, exits 0, cleans up.
        let mut out2 = Vec::new();
        let mut err2 = Vec::new();
        let code2 = run_reap_with_writers(&[], &mut out2, &mut err2);
        assert_eq!(code2, 0);
        assert!(out2.is_empty());
        assert!(err2.is_empty());
        assert!(!stale_marker.exists());
        let reg2 = fs::read_to_string(registry_path()).unwrap();
        assert_eq!(reg2.lines().filter(|l| !l.trim().is_empty()).count(), 1);

        match prev {
            Some(v) => std::env::set_var("AGENT_YES_HOME", v),
            None => std::env::remove_var("AGENT_YES_HOME"),
        }
    }
}
