//! Native Tier 1 control & messaging local subcommands:
//! `stop`, `exit`, `kill`, `restart`, `msgs`, `key`, `submit`, `send`.
//!
//! Executes local invocations directly in Rust (zero Bun startup) while cleanly
//! returning [`CliOutcome::HandBack`] whenever a remote flag/alias, interactive
//! TTY picker, Windows named-pipe IPC write, or complex delivery/composer flow
//! (such as live `send` delivery verification / draft-queueing, live `submit`
//! composer-box inspection, or self-scheduled `restart`) is needed.

use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{self, IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use chrono::{Local, TimeZone};
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::cli_read::{
    callers, configured_remote_aliases, global_dir, is_remote_keyword, lexical_resolve, now_ms,
    resolve_one, shorten_path, truncate_chars, write_note, write_stderr, write_stdout, CliOutcome,
    ListOpts, Native, OnlyJs, ResolveError,
};
use crate::config_loader;
#[cfg(unix)]
use crate::fifo::fifo_path;
use crate::git_look;
use crate::own_env::own_env;
use crate::pid_store::{is_process_alive, PidRecord, PidStore, Undisturbed};
use crate::reaper::ReapEntry;

// ---------------------------------------------------------------------------
// Constants (aligned with ts/subcommands.ts, ts/ipcLock.ts, ts/messageLog.ts)
// ---------------------------------------------------------------------------

pub(crate) const KEY_PACE_MS: u64 = 40;
#[cfg(unix)]
const IPC_WRITE_TIMEOUT_MS: u64 = 10_000;
const IPC_LOCK_ACQUIRE_BUDGET_MS: u64 = 12_000;
const IPC_LOCK_STALE_MS: u64 = 30_000;
const IPC_LOCK_RETRY_MS: u64 = 15;
const UNREACHABLE_CONFIRM_SEND_MS: u64 = 2_000;
const UNREACHABLE_POLL_MS: u64 = 100;
const READ_WINDOW_MS: i64 = 60_000;
const MAILBOX_MAX_LINES: usize = 2000;
const PID_REUSE_TOLERANCE_SECS: f64 = 60.0;

static HELD_IPC_LOCKS: Lazy<Mutex<HashSet<u32>>> = Lazy::new(|| Mutex::new(HashSet::new()));

// ---------------------------------------------------------------------------
// Dispatch entry point
// ---------------------------------------------------------------------------

/// Dispatch a Tier 1 control/messaging subcommand (`argv` starts with the
/// subcommand name). Returns `None` if `argv[0]` is not handled here.
pub fn dispatch(argv: &[String]) -> Option<CliOutcome> {
    let sub = argv.first()?.as_str();
    let rest = &argv[1..];
    match sub {
        "stop" => Some(run_stop(rest)),
        "exit" => Some(run_exit(rest)),
        "kill" => Some(run_kill(rest)),
        "restart" => Some(run_restart(rest)),
        "msgs" => Some(run_msgs(rest)),
        "key" => Some(run_key(rest)),
        "submit" => Some(run_submit(rest)),
        "send" => Some(run_send(rest)),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Shared tables & key mapping
// ---------------------------------------------------------------------------

/// Reliable graceful-exit command per CLI (mirrors `GRACEFUL_EXIT_COMMANDS` in
/// `ts/subcommands.ts`). CLIs absent here fall back to double Ctrl+C.
pub fn graceful_exit_command(cli: &str) -> Option<&'static str> {
    match cli {
        "claude" | "codex" | "codex-cloud" => Some("/exit"),
        "bash" | "cmd" | "powershell" => Some("exit"),
        _ => None,
    }
}

/// Map a named keystroke or `raw:0xNN` to its raw terminal byte sequence
/// (mirrors `controlCodeFromName` in `ts/subcommands.ts`).
pub fn control_code_from_name(name: &str) -> Result<String, String> {
    match name {
        "enter" | "cr" | "return" => Ok("\r".to_string()),
        "alt-m" | "alt+m" => Ok("\x1bm".to_string()),
        "ctrl-x-ctrl-s" | "ctrl+x+ctrl+s" | "ctrl-x ctrl-s" | "ctrl+x ctrl+s" => {
            Ok("\x18\x13".to_string())
        }
        "ctrl-x" | "ctrl+x" | "ctrlx" => Ok("\x18".to_string()),
        "ctrl-s" | "ctrl+s" | "ctrls" => Ok("\x13".to_string()),
        "esc" | "escape" => Ok("\x1b".to_string()),
        "ctrl-c" | "ctrlc" => Ok("\x03".to_string()),
        "ctrl-y" | "ctrly" => Ok("\x19".to_string()),
        "ctrl-d" | "ctrld" => Ok("\x04".to_string()),
        "ctrl-\\" | "ctrl\\" | "ctrl-backslash" => Ok("\x1c".to_string()),
        "tab" => Ok("\t".to_string()),
        "up" => Ok("\x1b[A".to_string()),
        "down" => Ok("\x1b[B".to_string()),
        "right" => Ok("\x1b[C".to_string()),
        "left" => Ok("\x1b[D".to_string()),
        "home" => Ok("\x1b[H".to_string()),
        "end" => Ok("\x1b[F".to_string()),
        "pageup" | "pgup" => Ok("\x1b[5~".to_string()),
        "pagedown" | "pgdn" => Ok("\x1b[6~".to_string()),
        "space" => Ok(" ".to_string()),
        "backspace" | "bs" => Ok("\x7f".to_string()),
        "delete" | "del" => Ok("\x1b[3~".to_string()),
        "none" | "" => Ok(String::new()),
        other => {
            if let Some(hex_part) = other
                .strip_prefix("raw:0x")
                .or_else(|| other.strip_prefix("raw:0X"))
            {
                if !hex_part.is_empty() && hex_part.bytes().all(|b| b.is_ascii_hexdigit()) {
                    if let Ok(code) = u32::from_str_radix(hex_part, 16) {
                        if let Some(ch) = char::from_u32(code) {
                            return Ok(ch.to_string());
                        }
                    }
                }
            }
            Err(format!("unknown key/code: {other}"))
        }
    }
}

// ---------------------------------------------------------------------------
// IPC lock & FIFO write / reachability probe
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StdinReachability {
    Ok,
    Unreachable,
    Unknown,
}

#[cfg(unix)]
fn default_fifo_path(pid: u32) -> PathBuf {
    fifo_path(pid).unwrap_or_else(|| global_dir().join("fifo").join(format!("{pid}.stdin")))
}

/// Probe whether any reader currently has the agent's stdin FIFO open
/// (mirrors `probeStdinReachable` in `ts/subcommands.ts`).
pub fn probe_stdin_reachable(pid: u32, fifo_file: Option<&str>) -> StdinReachability {
    #[cfg(not(unix))]
    {
        let _ = (pid, fifo_file);
        StdinReachability::Unknown
    }
    #[cfg(unix)]
    {
        use std::ffi::CString;
        let path = fifo_file
            .map(PathBuf::from)
            .unwrap_or_else(|| default_fifo_path(pid));
        let Ok(cpath) = CString::new(path.as_os_str().as_encoded_bytes()) else {
            return StdinReachability::Unknown;
        };
        // SAFETY: `cpath` is a valid NUL-terminated path; O_NONBLOCK prevents
        // blocking when no reader holds the read end.
        let fd = unsafe { libc::open(cpath.as_ptr(), libc::O_WRONLY | libc::O_NONBLOCK) };
        if fd >= 0 {
            // SAFETY: `fd` was just opened above.
            unsafe { libc::close(fd) };
            return StdinReachability::Ok;
        }
        match std::io::Error::last_os_error().raw_os_error() {
            Some(libc::ENXIO) | Some(libc::ENOENT) => StdinReachability::Unreachable,
            _ => StdinReachability::Unknown,
        }
    }
}

/// Sustained reachability confirmation (mirrors `confirmStdinUnreachable` in
/// `ts/subcommands.ts`). Returns `true` only if the FIFO stays unreachable for
/// the entire window.
pub fn confirm_stdin_unreachable(pid: u32, fifo_file: Option<&str>, window_ms: u64) -> bool {
    !stay_unreachable(vec![(pid, fifo_file)], window_ms).is_empty()
}

/// The same for several agents (pid and FIFO) in one window: those it is true of.
pub fn stay_unreachable(
    mut suspects: Vec<(u32, Option<&str>)>,
    window_ms: u64,
) -> Vec<(u32, Option<&str>)> {
    let deadline = Instant::now() + Duration::from_millis(window_ms);
    loop {
        suspects.retain(|(pid, fifo)| {
            probe_stdin_reachable(*pid, *fifo) == StdinReachability::Unreachable
        });
        if suspects.is_empty() || Instant::now() >= deadline {
            return suspects;
        }
        thread::sleep(Duration::from_millis(UNREACHABLE_POLL_MS));
    }
}

fn ipc_lock_dir(pid: u32) -> PathBuf {
    global_dir().join("locks").join(format!("ipc-{pid}.lock"))
}

fn lock_dir_is_stale(dir: &Path, stale_ms: u64) -> bool {
    let Ok(meta) = fs::metadata(dir) else {
        return false;
    };
    let Ok(mtime) = meta.modified() else {
        return false;
    };
    matches!(
        SystemTime::now().duration_since(mtime),
        Ok(age) if age > Duration::from_millis(stale_ms)
    )
}

/// Acquire the cross-process per-pid IPC lock (`$AGENT_YES_HOME/locks/ipc-<pid>.lock`,
/// interoperable with `proper-lockfile` in `ts/ipcLock.ts`). Fails open with
/// `on_fallback` if the lock cannot be acquired within the budget.
pub fn with_ipc_lock<T, E>(
    pid: u32,
    f: impl FnOnce() -> Result<T, E>,
    on_fallback: impl FnOnce(&str),
) -> Result<T, E> {
    {
        let held = HELD_IPC_LOCKS.lock().unwrap_or_else(|e| e.into_inner());
        if held.contains(&pid) {
            drop(held);
            return f();
        }
    }

    let lock_dir = ipc_lock_dir(pid);
    if let Some(parent) = lock_dir.parent() {
        let _ = fs::create_dir_all(parent);
    }

    let deadline = Instant::now() + Duration::from_millis(IPC_LOCK_ACQUIRE_BUDGET_MS);
    let mut acquired = false;
    let mut last_err = String::new();

    loop {
        match fs::create_dir(&lock_dir) {
            Ok(()) => {
                acquired = true;
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if lock_dir_is_stale(&lock_dir, IPC_LOCK_STALE_MS) {
                    let _ = fs::remove_dir(&lock_dir);
                    continue;
                }
                if Instant::now() >= deadline {
                    last_err = "Lock file is already being held".to_string();
                    break;
                }
                thread::sleep(Duration::from_millis(IPC_LOCK_RETRY_MS));
            }
            Err(e) => {
                last_err = e.to_string();
                break;
            }
        }
    }

    if !acquired {
        on_fallback(&last_err);
        return f();
    }

    {
        let mut held = HELD_IPC_LOCKS.lock().unwrap_or_else(|e| e.into_inner());
        held.insert(pid);
    }

    struct LockGuard {
        pid: u32,
        dir: PathBuf,
    }
    impl Drop for LockGuard {
        fn drop(&mut self) {
            if let Ok(mut held) = HELD_IPC_LOCKS.lock() {
                held.remove(&self.pid);
            }
            let _ = fs::remove_dir(&self.dir);
        }
    }
    // Dropped after the guard: what has waited ends the program then.
    let _undisturbed = Undisturbed::now();
    let _guard = LockGuard { pid, dir: lock_dir };
    f()
}

/// The per-pid IPC lock taken by [`try_ipc_lock`]; released on drop.
pub struct IpcLock(Option<PathBuf>);

impl IpcLock {
    /// A lock on nothing: what failing open looks like.
    pub fn none() -> Self {
        Self(None)
    }
}

impl Drop for IpcLock {
    fn drop(&mut self) {
        if let Some(dir) = self.0.take() {
            let _ = fs::remove_dir(dir);
        }
    }
}

/// Take the per-pid IPC lock if it is free right now. Never waits, so the
/// wrapper's own event loop can use it. `None` means another writer is in the
/// middle of a transaction or the lock could not be created.
pub fn try_ipc_lock(pid: u32) -> Option<IpcLock> {
    try_lock_dir(ipc_lock_dir(pid))
}

fn try_lock_dir(dir: PathBuf) -> Option<IpcLock> {
    if let Some(parent) = dir.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if lock_dir_is_stale(&dir, IPC_LOCK_STALE_MS) {
        let _ = fs::remove_dir(&dir);
    }
    match fs::create_dir(&dir) {
        Ok(()) => Some(IpcLock(Some(dir))),
        Err(_) => None,
    }
}

/// Whether `ay send` has messages parked for `pid`: one JSON file each under
/// `$AGENT_YES_HOME/pending/<pid>/` (`listPending` in ts/composerGuard.ts).
pub fn has_parked_messages(pid: u32) -> bool {
    fs::read_dir(global_dir().join("pending").join(pid.to_string())).is_ok_and(|entries| {
        entries
            .flatten()
            .any(|e| e.path().extension().is_some_and(|ext| ext == "json"))
    })
}

/// Write `payload` bytes to a Unix stdin FIFO with O_NONBLOCK open and EAGAIN
/// retry loop up to `IPC_WRITE_TIMEOUT_MS` (mirrors `writeToIpc` in
/// `ts/subcommands.ts`).
#[cfg(unix)]
pub fn write_to_ipc(ipc_path: &str, payload: &str) -> Result<(), String> {
    use std::ffi::CString;
    let cpath = CString::new(ipc_path.as_bytes())
        .map_err(|e| format!("invalid fifo path {ipc_path}: {e}"))?;
    // SAFETY: `cpath` is a valid NUL-terminated path; O_NONBLOCK avoids hanging
    // on a reader-less FIFO.
    let fd = unsafe { libc::open(cpath.as_ptr(), libc::O_WRONLY | libc::O_NONBLOCK) };
    if fd < 0 {
        return Err(format!(
            "open {ipc_path}: {}",
            std::io::Error::last_os_error()
        ));
    }

    struct FdGuard(libc::c_int);
    impl Drop for FdGuard {
        fn drop(&mut self) {
            // SAFETY: `self.0` is an open fd owned by this guard.
            unsafe { libc::close(self.0) };
        }
    }
    let _fd_guard = FdGuard(fd);

    let bytes = payload.as_bytes();
    let deadline = Instant::now() + Duration::from_millis(IPC_WRITE_TIMEOUT_MS);
    let mut off = 0usize;
    while off < bytes.len() {
        // SAFETY: `fd` is open and `bytes[off..]` is a valid slice.
        let n = unsafe {
            libc::write(
                fd,
                bytes[off..].as_ptr() as *const libc::c_void,
                bytes.len() - off,
            )
        };
        if n > 0 {
            off += n as usize;
            if off < bytes.len() {
                if Instant::now() >= deadline || Undisturbed::is_overdue() {
                    return Err(format!(
                        "writeToIpc: {ipc_path} reader not draining — wrote {off}/{} bytes in {IPC_WRITE_TIMEOUT_MS}ms",
                        bytes.len()
                    ));
                }
                thread::sleep(Duration::from_millis(1));
            }
        } else if n < 0 {
            let err = std::io::Error::last_os_error();
            match err.raw_os_error() {
                Some(libc::EAGAIN) | Some(libc::EINTR) => {
                    if Instant::now() >= deadline || Undisturbed::is_overdue() {
                        return Err(format!(
                            "writeToIpc: {ipc_path} reader not draining — wrote {off}/{} bytes in {IPC_WRITE_TIMEOUT_MS}ms",
                            bytes.len()
                        ));
                    }
                    thread::sleep(Duration::from_millis(15));
                }
                _ => return Err(format!("write {ipc_path}: {err}")),
            }
        } else {
            break;
        }
    }
    Ok(())
}

#[cfg(not(unix))]
pub fn write_to_ipc(_ipc_path: &str, _payload: &str) -> Result<(), String> {
    Err("FIFO IPC write is not implemented natively on this platform".to_string())
}

pub(crate) fn write_keys_paced(
    fifo_path: &str,
    seqs: &[String],
    pace_ms: u64,
) -> Result<(), String> {
    for (i, seq) in seqs.iter().enumerate() {
        if seq.is_empty() {
            continue;
        }
        write_to_ipc(fifo_path, seq)?;
        let next = Instant::now() + Duration::from_millis(pace_ms);
        while i + 1 < seqs.len() && Instant::now() < next {
            if Undisturbed::is_overdue() {
                return Err("stopped".to_string());
            }
            let left = next.saturating_duration_since(Instant::now());
            thread::sleep(left.min(Duration::from_millis(50)));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Process table, ancestry & PID ownership (mirrors ts/senderAncestry.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProcRow {
    pub ppid: u32,
    pub age_secs: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PidOwnership {
    Ours,
    Reused,
    Unknown,
}

/// Parse POSIX `etime` (`[[DD-]hh:]mm:ss`) into seconds.
pub fn parse_etime(etime: &str) -> Option<u64> {
    let s = etime.trim();
    if s.is_empty() {
        return None;
    }
    let (days, rest) = match s.split_once('-') {
        Some((d, r)) => (d.parse::<u64>().ok()?, r),
        None => (0, s),
    };
    let parts: Vec<&str> = rest.split(':').collect();
    match parts.as_slice() {
        [mm, ss] => {
            let m = mm.parse::<u64>().ok()?;
            let sec = ss.parse::<u64>().ok()?;
            Some(days * 86_400 + m * 60 + sec)
        }
        [hh, mm, ss] => {
            let h = hh.parse::<u64>().ok()?;
            let m = mm.parse::<u64>().ok()?;
            let sec = ss.parse::<u64>().ok()?;
            Some(days * 86_400 + h * 3_600 + m * 60 + sec)
        }
        _ => None,
    }
}

/// Parse `ps -A -o pid=,ppid=,etime=` output.
pub fn parse_process_table(stdout: &str) -> HashMap<u32, ProcRow> {
    let mut table = HashMap::new();
    for line in stdout.lines() {
        let mut parts = line.split_whitespace();
        let (Some(pid_s), Some(ppid_s), Some(etime_s)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        if parts.next().is_some() {
            continue;
        }
        let (Ok(pid), Ok(ppid), Some(age_secs)) = (
            pid_s.parse::<u32>(),
            ppid_s.parse::<u32>(),
            parse_etime(etime_s),
        ) else {
            continue;
        };
        table.insert(pid, ProcRow { ppid, age_secs });
    }
    table
}

/// Read the OS process table once via `ps -A -o pid=,ppid=,etime=`.
pub fn read_ancestry_table() -> Option<HashMap<u32, ProcRow>> {
    if cfg!(windows) {
        return None;
    }
    let out = own_env(&mut Command::new("ps"))
        .args(["-A", "-o", "pid=,ppid=,etime="])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    Some(parse_process_table(&stdout))
}

/// Walk up parent pids from `pid` in `table` (nearest first, cycle-guarded).
pub fn ancestor_pids_from_table(
    pid: u32,
    table: &HashMap<u32, ProcRow>,
    max_hops: usize,
) -> Vec<u32> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    seen.insert(pid);
    let mut cur = pid;
    for _ in 0..max_hops {
        let Some(row) = table.get(&cur) else {
            break;
        };
        if row.ppid <= 1 || !seen.insert(row.ppid) {
            break;
        }
        out.push(row.ppid);
        cur = row.ppid;
    }
    out
}

/// Three-way PID reuse check (mirrors `pidOwnershipVerdict` in `ts/senderAncestry.ts`).
pub fn pid_ownership_verdict(
    age_secs: Option<u64>,
    started_at_ms: i64,
    now_ms_val: i64,
) -> PidOwnership {
    let Some(age) = age_secs else {
        return PidOwnership::Unknown;
    };
    let registered_ago_secs = (now_ms_val - started_at_ms) as f64 / 1000.0;
    if (age as f64) >= registered_ago_secs - PID_REUSE_TOLERANCE_SECS {
        PidOwnership::Ours
    } else {
        PidOwnership::Reused
    }
}

#[cfg(unix)]
fn own_pgid() -> Option<i32> {
    // SAFETY: getpgid(0) reads the calling process's process group ID.
    let g = unsafe { libc::getpgid(0) };
    if g > 1 {
        Some(g)
    } else {
        None
    }
}

#[cfg(not(unix))]
fn own_pgid() -> Option<i32> {
    None
}

/// Look up the recorded process group ID for `wrapper_pid` in
/// `$AGENT_YES_HOME/reaper.jsonl` (mirrors `pgidForWrapper` in `ts/reaper.ts`).
pub fn pgid_for_wrapper(wrapper_pid: u32) -> Option<i32> {
    if wrapper_pid <= 1 {
        return None;
    }
    let path = global_dir().join("reaper.jsonl");
    let raw = fs::read_to_string(path).ok()?;
    let mut last = None;
    for line in raw.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        if let Ok(entry) = serde_json::from_str::<ReapEntry>(t) {
            if entry.wpid == wrapper_pid as i32 && entry.pgid > 1 {
                last = Some(entry.pgid);
            }
        }
    }
    last
}

// ---------------------------------------------------------------------------
// Sender context & read-recency guards (mirrors ts/subcommands.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub(crate) struct SenderContext {
    key: String,
    agent: Option<PidRecord>,
    via: &'static str,
}

/// `computeSenderVia`
fn resolve_sender_context() -> Native<SenderContext> {
    let (declared, above) = callers()?;
    let inherited = above();
    let (agent, via) = if let Some(decl) = declared {
        let real = |path: &Path| fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let here = real(&std::env::current_dir().unwrap_or_default());
        // Everything is inside of `/`, which says nothing.
        let claimed = Some(decl.cwd.trim_end_matches('/')).filter(|cwd| !cwd.is_empty());
        let claimed = claimed.map(Path::new);
        let is_there =
            |claimed: PathBuf| here.starts_with(&claimed) || share_a_repository(&here, &claimed);
        let via = if inherited.is_some_and(|agent| agent.pid == decl.pid) {
            "env"
        } else if claimed.map(real).is_some_and(is_there) {
            "env-unverified"
        } else {
            "env-uncorroborated"
        };
        (Some(decl), via)
    } else if let Some(inh) = inherited {
        (Some(inh), "ancestry")
    } else if has_terminal() {
        (None, "observed")
    } else {
        (None, "unattended")
    };

    let key = match &agent {
        Some(a) => format!("agent:{}", a.pid),
        None => "human".to_string(),
    };
    Ok(SenderContext { key, agent, via })
}

/// `hasTerminal` in ts/senderTerminal.ts: whether somebody can be typing this.
fn has_terminal() -> bool {
    if io::stdin().is_terminal() || io::stdout().is_terminal() || io::stderr().is_terminal() {
        return true;
    }
    #[cfg(windows)]
    {
        std::env::var_os("SSH_CONNECTION").is_none_or(|it| it.is_empty())
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut look = OpenOptions::new();
        look.read(true).custom_flags(libc::O_NONBLOCK);
        look.open("/dev/tty").is_ok()
    }
}

/// An agent often works in a linked work tree beside its own, or in one of a
/// submodule, whose git directory is inside of the other.
fn share_a_repository(a: &Path, b: &Path) -> bool {
    let git_dir = |dir: &Path| {
        let args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
        let printed = git_look::git(&args, dir, Some(Duration::from_secs(5)))?;
        Some(PathBuf::from(printed.trim())).filter(|dir| dir.is_absolute())
    };
    let (Some(a), Some(b)) = (git_dir(a), git_dir(b)) else {
        return false;
    };
    a.starts_with(&b) || b.starts_with(&a)
}

fn last_read_at(sender_key: &str, target_pid: u32) -> Option<i64> {
    let p = global_dir().join("reads.jsonl");
    let raw = fs::read_to_string(p).ok()?;
    let mut latest: Option<i64> = None;
    for line in raw.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(t) else {
            continue;
        };
        let by = v.get("by").and_then(|x| x.as_str());
        let target = v.get("target").and_then(|x| x.as_u64());
        let at = v.get("at").and_then(|x| x.as_i64());
        if by == Some(sender_key) && target == Some(target_pid as u64) {
            if let Some(ts) = at {
                latest = Some(latest.map_or(ts, |prev| prev.max(ts)));
            }
        }
    }
    latest
}

pub(crate) fn enforce_send_guards(
    record: &PidRecord,
    force: bool,
) -> Native<Result<SenderContext, String>> {
    let sender = resolve_sender_context()?;
    if let Some(ref agent) = sender.agent {
        if agent.pid == record.pid && !force {
            return Ok(Err(format!(
                "refusing to send to yourself (pid {}) — pass --force if you really mean it.",
                record.pid
            )));
        }
    }

    let last = last_read_at(&sender.key, record.pid);
    let now = now_ms();
    let fresh = last.is_some_and(|t| now - t <= READ_WINDOW_MS);
    if !fresh && !force {
        let ago = match last {
            None => "never read".to_string(),
            Some(t) => format!(
                "last read {}s ago",
                ((now - t) as f64 / 1000.0).round() as i64
            ),
        };
        let what = format!(
            "pid {} ({}, {}) — {}, not within {}s",
            record.pid,
            record.cli,
            shorten_path(&record.cwd),
            ago,
            READ_WINDOW_MS / 1000
        );
        if sender.agent.is_some() {
            return Ok(Err(format!(
                "{what}.\n  Confirm it's the right agent first:  ay tail {}\n  then resend, or pass --force to override.",
                record.pid
            )));
        }
        write_stderr(&format!(
            "warning: {what} — make sure this is the agent you meant (ay tail {}).\n",
            record.pid
        ));
    }
    Ok(Ok(sender))
}

// ---------------------------------------------------------------------------
// Message log & mailboxes (mirrors ts/messageLog.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MailParty {
    pub pid: u32,
    pub cli: String,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ObservedSender {
    pub user: String,
    pub host: String,
    pub cwd: String,
    pub pid: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MessageRecord {
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nonce: Option<String>,
    pub from: Option<MailParty>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_via: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_observed: Option<ObservedSender>,
    pub to: MailParty,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submission: Option<String>,
    #[serde(default)]
    pub wrapped: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
}

fn mailbox_path(cwd: &str, box_name: &str) -> PathBuf {
    Path::new(cwd)
        .join(".agent-yes")
        .join(format!("{box_name}.jsonl"))
}

pub fn party_matches(party: Option<&MailParty>, agent_id: Option<&str>, pid: Option<u32>) -> bool {
    let Some(p) = party else {
        return false;
    };
    if let (Some(aid), Some(paid)) = (
        agent_id.filter(|s| !s.is_empty()),
        p.agent_id.as_deref().filter(|s| !s.is_empty()),
    ) {
        return aid == paid;
    }
    if let Some(target_pid) = pid {
        if p.pid == target_pid {
            return true;
        }
    }
    false
}

/// Human-readable sender label for `ay msgs` (mirrors `senderLabel` in
/// `ts/messageLog.ts`).
pub fn sender_label(rec: &MessageRecord) -> String {
    if let Some(ref from) = rec.from {
        let name = format!("{} #{}", from.cli, from.pid);
        return match rec.from_via.as_deref() {
            Some("ancestry") => format!("{name} (via process tree)"),
            Some("env-uncorroborated") => format!("{name} (UNCORROBORATED)"),
            Some("env-unverified") => format!("{name} (unverified)"),
            _ => name,
        };
    }
    if let Some(ref o) = rec.sender_observed {
        return format!("unattributed ({}@{}:{}#{})", o.user, o.host, o.cwd, o.pid);
    }
    match rec.origin.as_deref() {
        Some("shell") => "human".to_string(),
        Some("wire") => "wire".to_string(),
        Some("visitor") => "visitor".to_string(),
        Some("wrapper") => "agent-yes".to_string(),
        _ => {
            if rec.kind.as_deref() == Some("auto-retry") {
                "agent-yes".to_string()
            } else {
                "unattributed".to_string()
            }
        }
    }
}

pub fn read_mailbox(cwd: &str, box_name: &str) -> Vec<MessageRecord> {
    let Ok(raw) = fs::read_to_string(mailbox_path(cwd, box_name)) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for line in raw.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        if let Ok(rec) = serde_json::from_str::<MessageRecord>(t) {
            out.push(rec);
        }
    }
    out
}

fn append_capped(path: &Path, rec: &MessageRecord) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let Ok(line) = serde_json::to_string(rec) else {
        return;
    };
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{line}");
    }
    if let Ok(raw) = fs::read_to_string(path) {
        let lines: Vec<&str> = raw.lines().filter(|l| !l.trim().is_empty()).collect();
        if lines.len() > MAILBOX_MAX_LINES {
            let kept = lines[lines.len() - MAILBOX_MAX_LINES..].join("\n");
            let _ = fs::write(path, format!("{kept}\n"));
        }
    }
}

fn observed_sender() -> ObservedSender {
    let user = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_else(|_| "unknown".to_string());
    let host = current_hostname();
    let cwd = std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    ObservedSender {
        user,
        host,
        cwd,
        pid: std::process::id(),
    }
}

fn current_hostname() -> String {
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        // SAFETY: gethostname writes into `buf` up to `buf.len()` bytes.
        if unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) } == 0 {
            let len = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
            if let Ok(s) = std::str::from_utf8(&buf[..len]) {
                if !s.is_empty() {
                    return s.to_string();
                }
            }
        }
    }
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .unwrap_or_else(|_| "localhost".to_string())
}

pub(crate) fn record_key_event(sender: &SenderContext, record: &PidRecord, kind: &str, body: &str) {
    let rec = MessageRecord {
        at: now_ms(),
        nonce: None,
        origin: if sender.agent.is_some() {
            None
        } else {
            Some("shell".to_string())
        },
        from_via: Some(sender.via.to_string()),
        sender_observed: Some(observed_sender()),
        from: sender.agent.as_ref().map(|a| MailParty {
            pid: a.pid,
            cli: a.cli.clone(),
            cwd: a.cwd.clone(),
            agent_id: a.agent_id.clone(),
        }),
        to: MailParty {
            pid: record.pid,
            cli: record.cli.clone(),
            cwd: record.cwd.clone(),
            agent_id: record.agent_id.clone(),
        },
        kind: Some(kind.to_string()),
        body: body.to_string(),
        code: None,
        confirmed: Some(true),
        submission: None,
        wrapped: false,
        remote: None,
    };
    let out_cwd = rec.from.as_ref().map(|f| f.cwd.clone()).unwrap_or_else(|| {
        std::env::current_dir()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default()
    });
    if !out_cwd.is_empty() {
        append_capped(&mailbox_path(&out_cwd, "outbox"), &rec);
    }
    if !rec.to.cwd.is_empty() {
        append_capped(&mailbox_path(&rec.to.cwd, "inbox"), &rec);
    }
}

// ---------------------------------------------------------------------------
// Shared helpers for graceful exit & option parsing
// ---------------------------------------------------------------------------

fn resolve_cwd_scope(val: &str) -> String {
    let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
    lexical_resolve(&base, Path::new(val))
        .to_string_lossy()
        .to_string()
}

fn is_help_flag(args: &[String]) -> bool {
    args.iter().any(|a| a == "-h" || a == "--help")
}

fn has_remote_flag(args: &[String]) -> bool {
    args.iter()
        .any(|a| a == "--remote" || a.starts_with("--remote="))
}

fn graceful_exit_agent(record: &PidRecord, reason: &str) -> Result<String, String> {
    let Some(ref fifo_path) = record.fifo_file else {
        return Err(format!(
            "pid {}: no fifo_file — cannot send shutdown command",
            record.pid
        ));
    };
    let _ = write_note(record.pid, &format!("↩ exit — {reason}"));
    let graceful = graceful_exit_command(&record.cli);
    with_ipc_lock(
        record.pid,
        || {
            if let Some(cmd) = graceful {
                write_to_ipc(fifo_path, cmd)?;
                thread::sleep(Duration::from_millis(200));
                write_to_ipc(fifo_path, "\r")?;
                Ok(format!("'{cmd}' + Enter"))
            } else {
                write_to_ipc(fifo_path, "\x03")?;
                thread::sleep(Duration::from_millis(200));
                write_to_ipc(fifo_path, "\x03")?;
                Ok(format!(
                    "double Ctrl+C (no known /exit for cli \"{}\")",
                    record.cli
                ))
            }
        },
        |why| {
            write_stderr(&format!(
                "warning: ay exit writing pid {} without the input lock ({why})\n",
                record.pid
            ));
        },
    )
}

// ---------------------------------------------------------------------------
// ay stop
// ---------------------------------------------------------------------------

const STOP_HELP: &str = "\
Usage: ay stop <keyword> [--method=graceful|double-ctrl-c|auto]

Options:
      --method  Shutdown strategy: auto (per-CLI), graceful (/exit-style), double-ctrl-c (force)  [default: \"auto\"]
      --all     Include exited agents
      --latest  Use most recent match
      --cwd     Restrict to agents under this dir
  -h, --help    Show help
";

fn run_stop(args: &[String]) -> CliOutcome {
    if is_help_flag(args) {
        write_stdout(STOP_HELP);
        return CliOutcome::Exit(0);
    }
    if has_remote_flag(args) {
        return CliOutcome::HandBack;
    }

    let mut method = "auto".to_string();
    let mut opts = ListOpts::default();
    let mut positionals: Vec<String> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == "--" {
            positionals.extend(args[i + 1..].iter().cloned());
            break;
        } else if a == "--all" {
            opts.all = true;
        } else if a == "--latest" {
            opts.latest = true;
        } else if a == "--method" {
            if let Some(v) = args.get(i + 1) {
                method = v.clone();
                i += 1;
            }
        } else if let Some(v) = a.strip_prefix("--method=") {
            method = v.to_string();
        } else if a == "--cwd" {
            if let Some(v) = args.get(i + 1) {
                opts.cwd_scope = Some(resolve_cwd_scope(v));
                i += 1;
            }
        } else if let Some(v) = a.strip_prefix("--cwd=") {
            opts.cwd_scope = Some(resolve_cwd_scope(v));
        } else if !a.starts_with('-') {
            positionals.push(a.clone());
        }
        i += 1;
    }

    let Some(keyword) = positionals.first().map(String::as_str) else {
        write_stderr("ay stop: usage: ay stop <keyword> [--method=auto|graceful|double-ctrl-c]\n");
        return CliOutcome::Exit(1);
    };

    let aliases = configured_remote_aliases();
    if is_remote_keyword(keyword, &aliases) {
        return CliOutcome::HandBack;
    }

    let enriched = match resolve_one(Some(keyword), &opts) {
        Ok(r) => r,
        Err(ResolveError::HandBack) => return CliOutcome::HandBack,
        Err(ResolveError::Message(msg)) => {
            write_stderr(&format!("ay stop: {msg}\n"));
            return CliOutcome::Exit(1);
        }
    };
    let record = enriched.record;

    if !is_process_alive(record.pid) {
        PidStore::new().update_status(record.pid, "exited", None, Some("already-stopped"), None);
        write_stdout(&format!(
            "pid {} ({}) already stopped — marked exited\n",
            record.pid, record.cli
        ));
        return CliOutcome::Exit(0);
    }

    if cfg!(windows) {
        return CliOutcome::HandBack;
    }

    if confirm_stdin_unreachable(
        record.pid,
        record.fifo_file.as_deref(),
        UNREACHABLE_CONFIRM_SEND_MS,
    ) {
        PidStore::new().update_status(record.pid, "exited", None, Some("unreachable"), None);
        write_stdout(&format!(
            "pid {} ({}) is unreachable — nothing reads its stdin, so no shutdown command was sent. Marked exited; it will stop appearing in `ay ls`.\n",
            record.pid, record.cli
        ));
        write_stderr(&format!(
            "  the process at pid {} may not be this agent any more — check with: ps -p {} -o comm=\n",
            record.pid, record.pid
        ));
        return CliOutcome::Exit(0);
    }

    let Some(ref fifo_path) = record.fifo_file else {
        write_stderr(&format!(
            "ay stop: pid {}: no fifo_file — cannot send shutdown command\n",
            record.pid
        ));
        return CliOutcome::Exit(1);
    };

    let method_lc = method.to_ascii_lowercase();
    let graceful = graceful_exit_command(&record.cli);
    let (payload, strategy) = match method_lc.as_str() {
        "double-ctrl-c" => ("double-ctrl-c", "double Ctrl+C (forced)".to_string()),
        "graceful" => match graceful {
            Some(cmd) => (cmd, format!("'{cmd}' + Enter")),
            None => {
                write_stderr(&format!(
                    "ay stop: --method=graceful: no known graceful-exit command for cli \"{}\"\n",
                    record.cli
                ));
                return CliOutcome::Exit(1);
            }
        },
        "auto" => match graceful {
            Some(cmd) => (cmd, format!("'{cmd}' + Enter")),
            None => (
                "double-ctrl-c",
                format!("double Ctrl+C (no known /exit for cli \"{}\")", record.cli),
            ),
        },
        other => {
            write_stderr(&format!("ay stop: unknown --method={other}\n"));
            return CliOutcome::Exit(1);
        }
    };

    let write_res = with_ipc_lock(
        record.pid,
        || {
            if payload == "double-ctrl-c" {
                write_to_ipc(fifo_path, "\x03")?;
                thread::sleep(Duration::from_millis(200));
                write_to_ipc(fifo_path, "\x03")
            } else {
                write_to_ipc(fifo_path, payload)?;
                thread::sleep(Duration::from_millis(200));
                write_to_ipc(fifo_path, "\r")
            }
        },
        |why| {
            write_stderr(&format!(
                "warning: ay stop writing pid {} without the input lock ({why})\n",
                record.pid
            ));
        },
    );

    if let Err(e) = write_res {
        write_stderr(&format!("ay stop: {e}\n"));
        return CliOutcome::Exit(1);
    }

    write_stdout(&format!(
        "stopping pid {} ({}) via {strategy}\n",
        record.pid, record.cli
    ));
    write_stderr(&format!(
        "\n  ay status {}                # confirm it exited\n  ay ls --all                            # see exit codes\n",
        record.pid
    ));
    CliOutcome::Exit(0)
}

// ---------------------------------------------------------------------------
// ay exit
// ---------------------------------------------------------------------------

const EXIT_HELP: &str = "\
Usage: ay exit <keyword> [reason]

Options:
      --all     Include exited agents
      --latest  Use most recent match
      --cwd     Restrict to agents under this dir
  -h, --help    Show help
";

fn run_exit(args: &[String]) -> CliOutcome {
    if is_help_flag(args) {
        write_stdout(EXIT_HELP);
        return CliOutcome::Exit(0);
    }
    if has_remote_flag(args) {
        return CliOutcome::HandBack;
    }

    let mut opts = ListOpts::default();
    let mut positionals: Vec<String> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == "--" {
            positionals.extend(args[i + 1..].iter().cloned());
            break;
        } else if a == "--all" {
            opts.all = true;
        } else if a == "--latest" {
            opts.latest = true;
        } else if a == "--cwd" {
            if let Some(v) = args.get(i + 1) {
                opts.cwd_scope = Some(resolve_cwd_scope(v));
                i += 1;
            }
        } else if let Some(v) = a.strip_prefix("--cwd=") {
            opts.cwd_scope = Some(resolve_cwd_scope(v));
        } else if !a.starts_with('-') {
            positionals.push(a.clone());
        }
        i += 1;
    }

    let Some(keyword) = positionals.first().map(String::as_str) else {
        write_stderr("ay exit: usage: ay exit <keyword> [reason]\n");
        return CliOutcome::Exit(1);
    };
    let reason_arg = positionals[1..].join(" ").trim().to_string();

    let aliases = configured_remote_aliases();
    if is_remote_keyword(keyword, &aliases) {
        return CliOutcome::HandBack;
    }

    let enriched = match resolve_one(Some(keyword), &opts) {
        Ok(r) => r,
        Err(ResolveError::HandBack) => return CliOutcome::HandBack,
        Err(ResolveError::Message(msg)) => {
            write_stderr(&format!("ay exit: {msg}\n"));
            return CliOutcome::Exit(1);
        }
    };
    let record = enriched.record;

    if !is_process_alive(record.pid) {
        PidStore::new().update_status(record.pid, "exited", None, Some("already-stopped"), None);
        write_stdout(&format!(
            "pid {} ({}) already stopped — marked exited\n",
            record.pid, record.cli
        ));
        return CliOutcome::Exit(0);
    }

    if cfg!(windows) {
        return CliOutcome::HandBack;
    }

    let Ok(sender) = resolve_sender_context() else {
        return CliOutcome::HandBack;
    };
    let reason = if !reason_arg.is_empty() {
        reason_arg
    } else if let Some(ref agent) = sender.agent {
        format!(
            "requested by {} #{} @ {}",
            agent.cli,
            agent.pid,
            shorten_path(&agent.cwd)
        )
    } else {
        "manual".to_string()
    };

    match graceful_exit_agent(&record, &reason) {
        Ok(strategy) => {
            write_stdout(&format!(
                "exiting pid {} ({}) via {strategy} — {reason}\n",
                record.pid, record.cli
            ));
            write_stderr(&format!(
                "\n  ay status {}                # confirm it exited\n",
                record.pid
            ));
            CliOutcome::Exit(0)
        }
        Err(e) => {
            write_stderr(&format!("ay exit: {e}\n"));
            CliOutcome::Exit(1)
        }
    }
}

// ---------------------------------------------------------------------------
// ay kill (mirrors ts/cmdKill.ts & ts/forceKill.ts)
// ---------------------------------------------------------------------------

const KILL_HELP: &str = "\
usage: ay kill <pid> [--dry-run]   (the exact pid shown by ay ls)

Options:
  -n, --dry-run  Print what would be killed, send nothing
  -h, --help     Show help
";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForceKillTargets {
    pub pgid: Option<i32>,
    pub pids: Vec<u32>,
}

/// Pure refusal check (mirrors `killRefusal` in `ts/cmdKill.ts`).
pub fn kill_refusal(
    pid: u32,
    wrapper_pid: Option<u32>,
    target_pgid: Option<i32>,
    self_chain: &[u32],
    self_pgid: Option<i32>,
) -> Option<String> {
    if self_chain.contains(&pid) {
        return Some(format!(
            "pid {pid} is this shell or one of its ancestors — killing it would kill the caller too. To end your own agent, use: ay exit {pid}"
        ));
    }
    if let Some(wpid) = wrapper_pid {
        if wpid > 0 && self_chain.contains(&wpid) {
            return Some(format!(
                "wrapper pid {wpid} is this shell or one of its ancestors — killing it would kill the caller too. To end your own agent, use: ay exit {pid}"
            ));
        }
    }
    if let (Some(tg), Some(sg)) = (target_pgid, self_pgid) {
        if tg > 0 && tg == sg {
            return Some(format!(
                "process group {tg} is the caller's own group — refusing to kill it"
            ));
        }
    }
    None
}

#[cfg(unix)]
fn force_kill(targets: &ForceKillTargets) -> (Vec<String>, Vec<String>) {
    let mut killed = Vec::new();
    let mut failed = Vec::new();

    let mut send_sig = |target: libc::pid_t, label: String| {
        // SAFETY: plain SIGKILL to a validated pid or negative pgid.
        if unsafe { libc::kill(target, libc::SIGKILL) } == 0 {
            killed.push(label);
        } else {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() != Some(libc::ESRCH) {
                failed.push(format!("{label} ({err})"));
            }
        }
    };

    if let Some(pgid) = targets.pgid {
        if pgid > 1 {
            send_sig(-(pgid as libc::pid_t), format!("group {pgid}"));
        }
    }
    for (idx, &pid) in targets.pids.iter().enumerate() {
        if pid <= 1 {
            continue;
        }
        if let Ok(t) = libc::pid_t::try_from(pid) {
            let label = if idx == 0 {
                format!("pid {pid}")
            } else {
                format!("wrapper {pid}")
            };
            send_sig(t, label);
        }
    }
    (killed, failed)
}

#[cfg(not(unix))]
fn force_kill(_targets: &ForceKillTargets) -> (Vec<String>, Vec<String>) {
    (Vec::new(), vec!["unsupported platform".to_string()])
}

fn format_unknown_args(unknowns: &[String]) -> String {
    let mut expanded = Vec::new();
    for u in unknowns {
        expanded.push(u.clone());
        let camel = kebab_to_camel(u);
        if camel != *u {
            expanded.push(camel);
        }
    }
    if expanded.len() == 1 {
        format!("Unknown argument: {}", expanded[0])
    } else {
        format!("Unknown arguments: {}", expanded.join(", "))
    }
}

fn kebab_to_camel(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut upper_next = false;
    for c in s.chars() {
        if c == '-' {
            upper_next = true;
        } else if upper_next {
            out.push(c.to_ascii_uppercase());
            upper_next = false;
        } else {
            out.push(c);
        }
    }
    out
}

fn run_kill(args: &[String]) -> CliOutcome {
    if is_help_flag(args) {
        write_stdout(KILL_HELP);
        return CliOutcome::Exit(0);
    }

    let mut dry_run = false;
    let mut positionals: Vec<String> = Vec::new();
    let mut unknowns: Vec<String> = Vec::new();
    let mut after_dd = false;

    for a in args {
        if !after_dd && a == "--" {
            after_dd = true;
            continue;
        }
        if !after_dd && a.starts_with('-') && a.len() > 1 {
            match a.as_str() {
                "--dry-run" | "-n" => dry_run = true,
                _ => {
                    let name = a
                        .trim_start_matches('-')
                        .split('=')
                        .next()
                        .unwrap_or("")
                        .to_string();
                    if !name.is_empty() {
                        unknowns.push(name);
                    }
                }
            }
        } else {
            positionals.push(a.clone());
        }
    }

    if !unknowns.is_empty() {
        // yargs prints its usage with this error; nothing was signalled yet.
        return CliOutcome::HandBack;
    }

    let sel = if positionals.len() == 1 {
        positionals[0].as_str()
    } else {
        ""
    };
    let valid_pid = !sel.is_empty()
        && !sel.starts_with('0')
        && sel.bytes().all(|b| b.is_ascii_digit())
        && sel.parse::<u32>().is_ok();
    if !valid_pid {
        let got = if sel.is_empty() {
            String::new()
        } else {
            format!(" (got '{sel}')")
        };
        write_stderr(&format!(
            "ay kill: expected exactly one pid as printed by `ay ls`{got}.\n  No keyword, agent-id or remote matching — for a graceful stop use: ay stop <keyword>\n"
        ));
        return CliOutcome::Exit(1);
    }

    if cfg!(windows) {
        write_stderr("ay kill: not supported on Windows (as with the console's Kill)\n");
        return CliOutcome::Exit(1);
    }

    let pid: u32 = sel.parse().unwrap();
    let store = PidStore::new();
    let all_records = store.read_all().unwrap_or_default();
    // Deduplicate last-per-pid (matching readGlobalPids)
    let mut by_pid: HashMap<u32, PidRecord> = HashMap::new();
    for r in all_records {
        by_pid.insert(r.pid, r);
    }
    let Some(record) = by_pid.remove(&pid) else {
        write_stderr(&format!(
            "ay kill: no registered agent has pid {pid} (see: ay ls --all)\n"
        ));
        return CliOutcome::Exit(1);
    };

    if record.status == "exited" {
        write_stderr(&format!(
            "ay kill: pid {pid} is registered as exited — refusing: the number may belong to another process by now\n"
        ));
        return CliOutcome::Exit(1);
    }

    let table = read_ancestry_table();
    let self_pgid = own_pgid();
    let (Some(table), Some(self_pgid)) = (table, self_pgid) else {
        write_stderr(&format!(
            "ay kill: could not read the process table (ps) — refusing, since it is unknown whether pid {pid} is still this agent or an ancestor of this shell\n"
        ));
        return CliOutcome::Exit(1);
    };

    let now = now_ms();
    if pid_ownership_verdict(table.get(&pid).map(|r| r.age_secs), record.started_at, now)
        == PidOwnership::Reused
    {
        write_stderr(&format!(
            "ay kill: pid {pid} is alive but is NOT the agent that registered it (the number was reused) — refusing. Retire the stale row with: ay stop {pid}\n"
        ));
        return CliOutcome::Exit(1);
    }

    let mut pids = vec![record.pid];
    if let Some(w) = record.wrapper_pid {
        if w > 1 && w != record.pid {
            if pid_ownership_verdict(table.get(&w).map(|r| r.age_secs), record.started_at, now)
                == PidOwnership::Reused
            {
                write_stderr(&format!(
                    "ay kill: warning: wrapper pid {w} was reused — not signalling it\n"
                ));
            } else {
                pids.push(w);
            }
        }
    }
    pids.retain(|&p| p > 1);
    let pgid = record.wrapper_pid.and_then(pgid_for_wrapper);
    let targets = ForceKillTargets { pgid, pids };

    let me = std::process::id();
    let mut self_chain = vec![me];
    if let Some(row) = table.get(&me) {
        self_chain.push(row.ppid);
    }
    self_chain.extend(ancestor_pids_from_table(me, &table, 32));

    if let Some(refusal) = kill_refusal(
        record.pid,
        record.wrapper_pid,
        targets.pgid,
        &self_chain,
        Some(self_pgid),
    ) {
        write_stderr(&format!("ay kill: {refusal}\n"));
        return CliOutcome::Exit(1);
    }

    let what = format!("pid {pid} ({}, {})", record.cli, record.cwd);
    if dry_run {
        let mut list: Vec<String> = Vec::new();
        if let Some(g) = targets.pgid {
            list.push(format!("group {g}"));
        }
        for p in &targets.pids {
            list.push(p.to_string());
        }
        write_stdout(&format!("would SIGKILL {} — {what}\n", list.join(", ")));
        return CliOutcome::Exit(0);
    }

    let (killed, failed) = force_kill(&targets);
    if !failed.is_empty() {
        write_stderr(&format!(
            "ay kill: could not signal {} — {what} not marked exited\n",
            failed.join(", ")
        ));
        return CliOutcome::Exit(1);
    }

    store.update_status(pid, "exited", None, Some("force-killed via ay kill"), None);
    let detail = if killed.is_empty() {
        "nothing left to signal (already gone)".to_string()
    } else {
        killed.join(", ")
    };
    write_stdout(&format!("killed {what}: {detail}\n"));
    CliOutcome::Exit(0)
}

// ---------------------------------------------------------------------------
// ay msgs (mirrors cmdMsgs in ts/subcommands.ts)
// ---------------------------------------------------------------------------

const MSGS_HELP: &str = "\
Usage: ay msgs [keyword] [--in|--out] [-n N] [--json]

Options:
      --in      Only received messages
      --out     Only sent messages
  -n            Show the last N messages (default 50)
      --json    Emit raw JSONL records
      --all     Include exited agents
      --latest  Use most recent match when multiple match
      --cwd     Restrict to agents under this dir
  -h, --help    Show help
";

fn format_local_time(epoch_ms: i64) -> String {
    match Local.timestamp_millis_opt(epoch_ms).single() {
        Some(dt) => dt.format("%H:%M:%S").to_string(),
        None => epoch_ms.to_string(),
    }
}

fn run_msgs(args: &[String]) -> CliOutcome {
    if is_help_flag(args) {
        write_stdout(MSGS_HELP);
        return CliOutcome::Exit(0);
    }
    if has_remote_flag(args) {
        return CliOutcome::HandBack;
    }

    let mut only_in = false;
    let mut only_out = false;
    let mut limit: usize = 50;
    let mut as_json = false;
    let mut opts = ListOpts::default();
    let mut positionals: Vec<String> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == "--" {
            positionals.extend(args[i + 1..].iter().cloned());
            break;
        } else if a == "--in" {
            only_in = true;
        } else if a == "--out" {
            only_out = true;
        } else if a == "--json" {
            as_json = true;
        } else if a == "--all" {
            opts.all = true;
        } else if a == "--latest" {
            opts.latest = true;
        } else if a == "-n" || a == "--n" {
            if let Some(v) = args.get(i + 1) {
                if let Ok(n) = v.parse::<usize>() {
                    if n > 0 {
                        limit = n;
                    }
                }
                i += 1;
            }
        } else if let Some(v) = a.strip_prefix("-n=").or_else(|| a.strip_prefix("--n=")) {
            if let Ok(n) = v.parse::<usize>() {
                if n > 0 {
                    limit = n;
                }
            }
        } else if a == "--cwd" {
            if let Some(v) = args.get(i + 1) {
                opts.cwd_scope = Some(resolve_cwd_scope(v));
                i += 1;
            }
        } else if let Some(v) = a.strip_prefix("--cwd=") {
            opts.cwd_scope = Some(resolve_cwd_scope(v));
        } else if !a.starts_with('-') {
            positionals.push(a.clone());
        }
        i += 1;
    }

    let keyword = positionals.first().map(String::as_str);
    if let Some(kw) = keyword {
        let aliases = configured_remote_aliases();
        if is_remote_keyword(kw, &aliases) {
            return CliOutcome::HandBack;
        }
    }

    let (owner_cwd, owner_agent_id, owner_pid, owner_label) = if let Some(kw) = keyword {
        let enriched = match resolve_one(Some(kw), &opts) {
            Ok(r) => r,
            Err(ResolveError::HandBack) => return CliOutcome::HandBack,
            Err(ResolveError::Message(msg)) => {
                write_stderr(&format!("ay msgs: {msg}\n"));
                return CliOutcome::Exit(1);
            }
        };
        let r = enriched.record;
        let label = format!("pid {} ({})", r.pid, r.cli);
        (r.cwd, r.agent_id, Some(r.pid), label)
    } else {
        let Ok(sender) = resolve_sender_context() else {
            return CliOutcome::HandBack;
        };
        if let Some(agent) = sender.agent {
            let label = format!("pid {} ({})", agent.pid, agent.cli);
            (agent.cwd, agent.agent_id, Some(agent.pid), label)
        } else {
            let cwd = std::env::current_dir()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default();
            (cwd, None, None, "this shell".to_string())
        }
    };

    let is_owner = |party: Option<&MailParty>| -> bool {
        if owner_agent_id.is_some() || owner_pid.is_some() {
            party_matches(party, owner_agent_id.as_deref(), owner_pid)
        } else {
            party.is_none()
        }
    };

    let mut messages: Vec<(&'static str, MessageRecord)> = Vec::new();
    if !only_in {
        for rec in read_mailbox(&owner_cwd, "outbox") {
            if is_owner(rec.from.as_ref()) {
                messages.push(("out", rec));
            }
        }
    }
    if !only_out {
        for rec in read_mailbox(&owner_cwd, "inbox") {
            if is_owner(Some(&rec.to)) {
                messages.push(("in", rec));
            }
        }
    }
    messages.sort_by_key(|(_, r)| r.at);

    let start = messages.len().saturating_sub(limit);
    let shown = &messages[start..];

    if as_json {
        for (dir, rec) in shown {
            if let Ok(mut val) = serde_json::to_value(rec) {
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("dir".to_string(), json!(dir));
                }
                write_stdout(&format!("{val}\n"));
            }
        }
        return CliOutcome::Exit(0);
    }

    if shown.is_empty() {
        write_stderr(&format!("no messages for {owner_label}.\n"));
        return CliOutcome::Exit(0);
    }

    for (dir, rec) in shown {
        let when = format_local_time(rec.at);
        let peer = if *dir == "out" {
            format!("→ {} #{}", rec.to.cli, rec.to.pid)
        } else {
            format!("← {}", sender_label(rec))
        };
        let via = rec
            .remote
            .as_deref()
            .map(|r| format!(" (via {r})"))
            .unwrap_or_default();
        let flag = if rec.submission.as_deref() == Some("queued") {
            " (QUEUED)"
        } else if rec.confirmed == Some(false) {
            " (unconfirmed)"
        } else {
            ""
        };
        let tag = rec
            .kind
            .as_deref()
            .map(|k| format!("[{k}] "))
            .unwrap_or_default();
        let collapsed: String = rec.body.split_whitespace().collect::<Vec<_>>().join(" ");
        let body_trunc = truncate_chars(&collapsed, 100);
        let padded_peer = format!("{peer:<20}");
        write_stdout(&format!(
            "{when}  {padded_peer}{via}{flag}  {tag}{body_trunc}\n"
        ));
    }
    CliOutcome::Exit(0)
}

// ---------------------------------------------------------------------------
// ay key (mirrors cmdKey in ts/subcommands.ts)
// ---------------------------------------------------------------------------

const KEY_HELP: &str = "\
Usage: ay key <keyword> <key...> [options]

Send raw named keystrokes to a live agent's TUI — no message framing, no
auto-Enter. Drives selection menus and other interactive prompts that a
plain `ay send` (text + Enter) can't. Keys are paced so the CLI registers
each as a discrete event, not a paste.

Keys: up down left right enter esc tab space backspace delete home end
      pageup pagedown ctrl-c ctrl-d ctrl-y  raw:0xNN

Examples:
  ay key 1234 down down enter    # move the menu cursor down twice, confirm
  ay key 1234 esc                # dismiss a menu
  ay key 1234 raw:0x1b           # a literal ESC byte

Options:
      --pace    ms between keystrokes  [default: 40]
      --all     Include exited agents
      --latest  Use most recent match
      --cwd     Restrict to agents under this dir
      --force   Skip the recency/self-send guard (also: AGENT_YES_FORCE_SEND=1)
  -h, --help    Show help
";

fn run_key(args: &[String]) -> CliOutcome {
    if is_help_flag(args) {
        write_stdout(KEY_HELP);
        return CliOutcome::Exit(0);
    }
    if has_remote_flag(args) {
        return CliOutcome::HandBack;
    }

    let mut pace_ms: u64 = KEY_PACE_MS;
    let mut opts = ListOpts::default();
    let mut force = false;
    let mut positionals: Vec<String> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == "--" {
            positionals.extend(args[i + 1..].iter().cloned());
            break;
        } else if a == "--all" {
            opts.all = true;
        } else if a == "--latest" {
            opts.latest = true;
        } else if a == "--force" {
            force = true;
        } else if a == "--pace" {
            if let Some(v) = args.get(i + 1) {
                if let Ok(n) = v.parse::<u64>() {
                    pace_ms = n;
                }
                i += 1;
            }
        } else if let Some(v) = a.strip_prefix("--pace=") {
            if let Ok(n) = v.parse::<u64>() {
                pace_ms = n;
            }
        } else if a == "--cwd" {
            if let Some(v) = args.get(i + 1) {
                opts.cwd_scope = Some(resolve_cwd_scope(v));
                i += 1;
            }
        } else if let Some(v) = a.strip_prefix("--cwd=") {
            opts.cwd_scope = Some(resolve_cwd_scope(v));
        } else if !a.starts_with('-') {
            positionals.push(a.clone());
        }
        i += 1;
    }

    let keyword = positionals.first().map(String::as_str);
    let key_names: Vec<String> = if positionals.len() > 1 {
        positionals[1..].to_vec()
    } else {
        Vec::new()
    };
    let Some(keyword) = keyword else {
        write_stderr(
            "ay key: usage: ay key <keyword> <key...>   (e.g. ay key 1234 down down enter)\n",
        );
        return CliOutcome::Exit(1);
    };
    if key_names.is_empty() {
        write_stderr(
            "ay key: usage: ay key <keyword> <key...>   (e.g. ay key 1234 down down enter)\n",
        );
        return CliOutcome::Exit(1);
    }

    let aliases = configured_remote_aliases();
    if is_remote_keyword(keyword, &aliases) {
        return CliOutcome::HandBack;
    }

    // Validate and map all keys up front before touching any FIFO.
    let mut byte_seqs = Vec::with_capacity(key_names.len());
    for name in &key_names {
        match control_code_from_name(&name.to_ascii_lowercase()) {
            Ok(seq) => byte_seqs.push(seq),
            Err(e) => {
                write_stderr(&format!("ay key: {e}\n"));
                return CliOutcome::Exit(1);
            }
        }
    }

    let enriched = match resolve_one(Some(keyword), &opts) {
        Ok(r) => r,
        Err(ResolveError::HandBack) => return CliOutcome::HandBack,
        Err(ResolveError::Message(msg)) => {
            write_stderr(&format!("ay key: {msg}\n"));
            return CliOutcome::Exit(1);
        }
    };
    let record = enriched.record;

    let Some(ref fifo_path) = record.fifo_file else {
        write_stderr(&format!(
            "ay key: pid {}: no fifo_file recorded — this agent didn't register a stdin FIFO (an older agent, or one not started with --stdpush). Restarting it (ay restart {}) re-registers one.\n",
            record.pid, record.pid
        ));
        return CliOutcome::Exit(1);
    };

    if cfg!(windows) {
        return CliOutcome::HandBack;
    }

    let force = force || std::env::var("AGENT_YES_FORCE_SEND").as_deref() == Ok("1");
    let sender = match enforce_send_guards(&record, force) {
        Ok(Ok(s)) => s,
        Ok(Err(msg)) => {
            write_stderr(&format!("ay key: {msg}\n"));
            return CliOutcome::Exit(1);
        }
        Err(OnlyJs) => return CliOutcome::HandBack,
    };

    let write_res = with_ipc_lock(
        record.pid,
        || write_keys_paced(fifo_path, &byte_seqs, pace_ms),
        |why| {
            write_stderr(&format!(
                "warning: ay key/select writing pid {} without the input lock ({why})\n",
                record.pid
            ));
        },
    );
    if let Err(e) = write_res {
        write_stderr(&format!("ay key: {e}\n"));
        return CliOutcome::Exit(1);
    }

    let joined = key_names.join(" ");
    write_stdout(&format!(
        "sent to pid {} ({}): {joined}\n",
        record.pid, record.cli
    ));
    record_key_event(&sender, &record, "key", &joined);
    CliOutcome::Exit(0)
}

// ---------------------------------------------------------------------------
// ay restart (mirrors cmdRestart in ts/subcommands.ts)
// ---------------------------------------------------------------------------

const RESTART_HELP: &str = "\
Usage: ay restart <keyword> [--fresh] [--foreground]

Options:
      --latest                  Use most recent match
      --cwd                     Restrict to agents under this dir
      --fresh                   Replay the original prompt instead of resuming the session
      --foreground, --in-place  Restart in place: respawn the CLI inside the same wrapper, keeping the pid, FIFO, agent id and terminal
  -h, --help                    Show help
";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResumePlan {
    pub args: Vec<String>,
    pub strategy: String,
    pub kind: &'static str,
}

/// Pure resume-argument planner (mirrors `resolveResumeArgs` in `ts/subcommands.ts`).
pub fn resolve_resume_args(
    restore_args: Option<&[String]>,
    fresh: bool,
    prompt: Option<&str>,
) -> ResumePlan {
    if fresh {
        return match prompt.filter(|p| !p.is_empty()) {
            Some(p) => ResumePlan {
                args: vec![p.to_string()],
                strategy: "fresh (replay original prompt)".to_string(),
                kind: "fresh",
            },
            None => ResumePlan {
                args: Vec::new(),
                strategy: "fresh (no prompt)".to_string(),
                kind: "fresh",
            },
        };
    }
    if let Some(restore) = restore_args {
        if !restore.is_empty() {
            return ResumePlan {
                args: restore.to_vec(),
                strategy: format!("restoreArgs ({})", restore.join(" ")),
                kind: "restore",
            };
        }
    }
    ResumePlan {
        args: vec!["--continue".to_string()],
        strategy: "--continue (fallback)".to_string(),
        kind: "restore",
    }
}

fn wait_for_exit(pid: u32, timeout_ms: u64) -> bool {
    if !is_process_alive(pid) {
        return true;
    }
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut delay_ms: u64 = 1000;
    while Instant::now() < deadline {
        thread::sleep(Duration::from_millis(delay_ms));
        if !is_process_alive(pid) {
            return true;
        }
        delay_ms = ((delay_ms as f64) * 1.618).round().min(8000.0) as u64;
    }
    !is_process_alive(pid)
}

fn restart_hint_lines(
    cli: &str,
    cwd: &str,
    strategy: &str,
    stable_pid: Option<u32>,
) -> (String, String) {
    if let Some(pid) = stable_pid {
        (
            format!(
                "restarted {cli} in place in {} via {strategy} (pid {pid} unchanged)\n",
                shorten_path(cwd)
            ),
            format!(
                "\nsame pid, FIFO, agent id and terminal:\n  ay tail -f {pid}   # follow the resumed agent\n  ay ls                 # list all agents\n"
            ),
        )
    } else {
        (
            format!(
                "restarted {cli} in {} via {strategy}\n",
                shorten_path(cwd)
            ),
            format!(
                "\nthe resumed agent re-registers under a new pid a moment later — reach it by cwd:\n  ay tail -f {cwd}   # follow the resumed agent\n  ay ls                 # list all agents\n"
            ),
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchFlags {
    pub wrapper: Vec<String>,
    /// Native flags written after the positional CLI name.
    pub native: Vec<String>,
    pub passthrough: Vec<String>,
}

const PARENT_LINK_ENV: &[&str] = &[
    "AGENT_YES_PID",
    "AGENT_YES_PARENT_PID",
    "AGENT_YES_CWD",
    "AGENT_YES_CLI",
];

fn is_wrapper_bool_flag(name: &str) -> bool {
    const BOOLS: &[&str] = &[
        "-y",
        "-c",
        "-v",
        "-h",
        "--yes",
        "--continue",
        "--verbose",
        "--stream",
        "--attach",
        "--foreground",
        "--detach",
        "--queue",
        "--install",
        "--use-skills",
        "--swarm-hint",
        "--stdpush",
        "--ipc",
        "--fifo",
        "--tray",
        "--rust",
        "--force-tty",
        "--no-tty",
        "--experimental-swarm",
        "--version",
        "--help",
    ];
    if BOOLS.contains(&name) {
        return true;
    }
    if let Some(rest) = name.strip_prefix("--no-") {
        let pos = format!("--{rest}");
        return BOOLS.contains(&pos.as_str()) || pos == "--robust";
    }
    false
}

fn is_wrapper_value_flag(name: &str) -> bool {
    matches!(
        name,
        "-t" | "-e"
            | "-i"
            | "-a"
            | "--worktree"
            | "--logFile"
            | "--log-file"
            | "--timeout"
            | "--idle-timeout"
            | "--exit-on-idle"
            | "--idle"
            | "--idle-action"
            | "--ia"
            | "--append-prompt"
            | "--auto"
            | "--swarm"
            | "--swarm-topic"
            | "--swarm-listen"
            | "--swarm-bootstrap"
    )
}

fn is_internal_drop_value_flag(name: &str) -> bool {
    matches!(name, "--adopt-pty-fd" | "--child-pid" | "--handoff-state")
}

fn is_interpreter_bin(bin: &str) -> bool {
    let base = bin.rsplit(['/', '\\']).next().unwrap_or(bin);
    let lower = base.to_ascii_lowercase();
    matches!(lower.as_str(), "bun" | "bun.exe" | "node" | "node.exe")
}

fn is_cli_bound_script(script: &str) -> bool {
    let base = script.rsplit(['/', '\\']).next().unwrap_or(script);
    let trimmed = base
        .strip_suffix(".js")
        .or_else(|| base.strip_suffix(".ts"))
        .or_else(|| base.strip_suffix(".mjs"))
        .or_else(|| base.strip_suffix(".cjs"))
        .or_else(|| base.strip_suffix(".exe"))
        .unwrap_or(base);
    !matches!(
        trimmed,
        "" | "agent-yes" | "agent" | "cli" | "cli-yes" | "ay"
    )
}

/// Recover the launch flags from a live agent's argv (mirrors
/// `launchFlagsFromArgv` in `ts/subcommands.ts`).
/// Boolean native flags of the Claude stream launch parser (`split_claude_args`
/// in `stream/detect.rs`): a bare word after one is the prompt, not its value.
const STREAM_BOOLEAN_FLAGS: &[&str] = &[
    "-p",
    "--print",
    "--verbose",
    "--replay-user-messages",
    "--continue",
    "-c",
    "--dangerously-skip-permissions",
    "--allow-dangerously-skip-permissions",
    "--no-session-persistence",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--include-partial-messages",
    "--include-hook-events",
    "-x",
    "--stream-json",
    "--stream-json-input",
    "--stream-partial-output",
];

/// Codex's boolean flags: a bare word after one is the prompt (or a subcommand
/// argument), never its value. Mirrors `CODEX_BOOLEAN_FLAGS` in `ts/subcommands.ts`.
pub const CODEX_BOOLEAN_FLAGS: &[&str] = &[
    "--cloud",
    "--json",
    "--experimental-json",
    "--full-auto",
    "--oss",
    "--skip-git-repo-check",
    "--search",
    "--yolo",
    "--dangerously-bypass-approvals-and-sandbox",
    "--ephemeral",
    "--last",
    "--all",
    "--no-alt-screen",
    "--no-daemon",
    // `codex exec review`: review the working tree's uncommitted changes.
    "--uncommitted",
];

/// Index of the `exec` / `resume` subcommand in Codex's own args, past any global options in
/// front of it (`["--model", "m", "exec", "--json"]` -> 2), or `None` when the first bare word
/// is not one of them (or `--` comes first). A flag takes the next bare word as its value unless
/// it is `--flag=value` or a Codex boolean. Mirrors `codexSubcommandIndex` in `ts/codexFlags.ts`.
pub fn codex_subcommand_index(args: &[String]) -> Option<usize> {
    let mut i = 0usize;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--" {
            return None;
        }
        if !arg.starts_with('-') || arg == "-" {
            return (arg == "exec" || arg == "resume").then_some(i);
        }
        if !arg.contains('=') && !CODEX_BOOLEAN_FLAGS.contains(&arg.as_str()) {
            if args.get(i + 1).is_some_and(|next| !next.starts_with('-')) {
                i += 1;
            }
        }
        i += 1;
    }
    None
}

/// Index of the nested `resume` / `review` word among exec's carried args, past exec's own
/// options and their values, or `None`. Mirrors `codexNestedWordIndex` in `ts/subcommands.ts`.
pub fn nested_word_index(native: &[String]) -> Option<usize> {
    let mut i = 0usize;
    while i < native.len() {
        let arg = &native[i];
        if arg == "--" {
            return None;
        }
        if !arg.starts_with('-') || arg == "-" {
            return (arg == "resume" || arg == "review").then_some(i);
        }
        if !arg.contains('=')
            && !CODEX_BOOLEAN_FLAGS.contains(&arg.as_str())
            && native.get(i + 1).is_some_and(|next| !next.starts_with('-'))
        {
            i += 1;
        }
        i += 1;
    }
    None
}

/// Index of the `exec` / `app-server` word among carried Codex args, past the top-level options
/// in front of it, or `None`. Mirrors `codexLeadIndex` in `ts/subcommands.ts`.
pub fn codex_lead_index(args: &[String]) -> Option<usize> {
    let mut i = 0usize;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--" {
            return None;
        }
        if !arg.starts_with('-') || arg == "-" {
            return (arg == "exec" || arg == "app-server").then_some(i);
        }
        if !arg.contains('=')
            && !CODEX_BOOLEAN_FLAGS.contains(&arg.as_str())
            && args.get(i + 1).is_some_and(|next| !next.starts_with('-'))
        {
            i += 1;
        }
        i += 1;
    }
    None
}

/// Like [`codex_subcommand_index`] but also finds `app-server` (the options-aware lookup the
/// launch parser needs); `main.rs` prompt placement only cares about `exec` / `resume`.
pub fn codex_native_subcommand_index(args: &[String]) -> Option<usize> {
    let mut i = 0usize;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--" {
            return None;
        }
        if !arg.starts_with('-') || arg == "-" {
            return (arg == "exec" || arg == "resume" || arg == "app-server").then_some(i);
        }
        if !arg.contains('=')
            && !CODEX_BOOLEAN_FLAGS.contains(&arg.as_str())
            && args.get(i + 1).is_some_and(|next| !next.starts_with('-'))
        {
            i += 1;
        }
        i += 1;
    }
    None
}

pub fn launch_flags_from_argv(argv: &[String], cli: &str, prompt: Option<&str>) -> LaunchFlags {
    launch_flags_from_argv_opts(argv, cli, prompt, false)
}

/// Same as [`launch_flags_from_argv`]; `stream` marks a recorded stream session.
pub fn launch_flags_from_argv_opts(
    argv: &[String],
    cli: &str,
    _prompt: Option<&str>,
    stream: bool,
) -> LaunchFlags {
    let mut i = 1usize;
    let mut script = argv.first().map(String::as_str).unwrap_or("");
    if is_interpreter_bin(script)
        && argv
            .get(1)
            .is_some_and(|next| !next.is_empty() && !next.starts_with('-'))
    {
        script = argv[1].as_str();
        i = 2;
    }
    let rest = argv.get(i..).unwrap_or(&[]);
    let mut wrapper = Vec::new();
    let mut native = Vec::new();
    let passthrough = Vec::new();
    let mut cli_selected = is_cli_bound_script(script);
    let mut after_positional_cli = false;
    let mut exec_seen = false;
    let mut review_seen = false;
    let mut saw_bare = false;
    // `--stream` launches treat the first `--` as the wrapper separator and
    // parse what follows as native stream flags.
    let dash_at = rest.iter().position(|t| t == "--").unwrap_or(rest.len());
    // Also stream when recorded as a stream session or when the native stream
    // flags (`--output-format stream-json`) make the launch an implicit stream.
    // The Rust handoff `--cli=<cli> … -- <native>` ends wrapper flags at `--`. With a
    // positional CLI (`ay --stream claude -- explain --model x`) everything after `--`
    // is literal prompt text: it neither promotes flags nor implies a stream.
    let cli_flag_launch = rest[..dash_at]
        .iter()
        .any(|t| t == "--cli" || t.starts_with("--cli="));
    let mut via_cli_flag = false;
    // True once a native flag followed `--cli=<cli>`: the ambiguous short flags are native.
    let mut native_started = false;
    let implicit_scan: &[String] = if cli_flag_launch {
        rest
    } else {
        &rest[..dash_at]
    };
    let implicit_stream = implicit_scan.iter().enumerate().any(|(idx, t)| {
        ((t == "--output-format" || t == "--input-format")
            && implicit_scan
                .get(idx + 1)
                .is_some_and(|v| v == "stream-json"))
            || t == "--output-format=stream-json"
            || t == "--input-format=stream-json"
    });
    let stream_launch = stream
        || implicit_stream
        || rest[..dash_at]
            .iter()
            .any(|t| t == "--stream" || t == "--stream=true");
    let mut stream_sep_seen = false;

    let mut k = 0usize;
    while k < rest.len() {
        let a = &rest[k];
        if a == "--" && stream_launch && !stream_sep_seen && cli_flag_launch {
            stream_sep_seen = true;
            after_positional_cli = true;
            cli_selected = true;
            k += 1;
            continue;
        }
        if a == "--" {
            // Everything after `--` is prompt text to the launch parsers (the
            // stored prompt replays it), never native flags: drop it all.
            break;
        }

        if a.starts_with('-') && a != "-" {
            let (name, has_eq) = match a.find('=') {
                Some(eq) if eq > 0 => (&a[..eq], true),
                _ => (a.as_str(), false),
            };

            if !after_positional_cli {
                if name == "--cli" {
                    if !has_eq && k + 1 < rest.len() {
                        k += 1;
                    }
                    cli_selected = true;
                    via_cli_flag = true;
                    k += 1;
                    continue;
                }
                // Past the first native flag, clap's trailing args are the wrapped CLI's
                // own: every later option (`--verbose`, `-c key=val`, `-p profile`, the
                // attached `-p=x` forms) is native, never pulled back into the wrapper.
                // `--prompt` stays the wrapper's: the prompt is replayed separately, so keeping it
                // native would duplicate it on relaunch.
                let ambiguous_short = native_started && name != "--prompt";
                if !ambiguous_short && (name == "--prompt" || name == "-p") {
                    if !has_eq && k + 1 < rest.len() {
                        k += 1;
                    }
                    k += 1;
                    continue;
                }
                if !ambiguous_short && (name == "-c" || name == "--continue") {
                    k += 1;
                    continue;
                }
                if is_internal_drop_value_flag(name) {
                    if !has_eq && k + 1 < rest.len() {
                        k += 1;
                    }
                    k += 1;
                    continue;
                }
                if !ambiguous_short && is_wrapper_bool_flag(name) {
                    wrapper.push(a.clone());
                    // Keep an explicit `--yes false` / `--yes true` value paired with its flag.
                    if !has_eq && rest.get(k + 1).is_some_and(|v| v == "true" || v == "false") {
                        k += 1;
                        wrapper.push(rest[k].clone());
                    }
                    k += 1;
                    continue;
                }
                // Past the first native flag after `--cli=<cli>`, `-r` is the wrapped CLI's
                // own (Claude's resume shorthand), not the wrapper's `--robust`.
                if !ambiguous_short && (name == "-r" || name == "--robust") {
                    wrapper.push(a.clone());
                    if !has_eq
                        && rest
                            .get(k + 1)
                            .is_some_and(|next| next == "true" || next == "false")
                    {
                        k += 1;
                        wrapper.push(rest[k].clone());
                    }
                    k += 1;
                    continue;
                }
                if !ambiguous_short && is_wrapper_value_flag(name) {
                    wrapper.push(a.clone());
                    if !has_eq && k + 1 < rest.len() {
                        k += 1;
                        wrapper.push(rest[k].clone());
                    }
                    k += 1;
                    continue;
                }
            }

            // Native flags replay after the positional CLI name, never after
            // `--` (the launch parsers treat everything after `--` as prompt).
            // Every other flag reaches the wrapped CLI: it must replay after the
            // CLI selector, never among wrapper flags (`--cli=claude --model m`
            // misparses).
            if cli == "claude" && a == "-c" {
                k += 1;
                continue;
            }
            // The `--last` of an `exec resume --last` relaunch is re-supplied by restart.
            if exec_seen && a == "--last" && k > 0 && rest[k - 1] == "resume" {
                k += 1;
                continue;
            }
            let target = &mut native;
            target.push(a.clone());
            // Clap's trailing args start at the first non-wrapper flag after
            // `--cli=<cli>`: from here on `-c` / `-p` are the wrapped CLI's own flags.
            if via_cli_flag {
                native_started = true;
            }
            // Claude's stream booleans only: `-c` / `-p` take values for Codex.
            let stream_bool = stream_launch
                && after_positional_cli
                && cli == "claude"
                && STREAM_BOOLEAN_FLAGS.contains(&a.as_str());
            // Claude's boolean flags never take a value, interactive launches included.
            let claude_bool = cli == "claude" && STREAM_BOOLEAN_FLAGS.contains(&a.as_str());
            let codex_bool = cli.starts_with("codex") && CODEX_BOOLEAN_FLAGS.contains(&a.as_str());
            if !has_eq
                && !stream_bool
                && !claude_bool
                && !codex_bool
                && rest.get(k + 1).is_some_and(|next| !next.starts_with('-'))
            {
                k += 1;
                target.push(rest[k].clone());
            }
            k += 1;
            continue;
        }

        if !cli_selected && (a == cli || a.strip_suffix("-yes") == Some(cli)) {
            cli_selected = true;
            after_positional_cli = true;
        } else if cli_selected && !after_positional_cli && a == "resume" {
            // Restart relaunches as `--cli=<cli> resume ... <native flags>`: the
            // positional resume subcommand is the native boundary next time.
            after_positional_cli = true;
        } else if cli.starts_with("codex")
            && cli_selected
            && !saw_bare
            && (if a == "exec" || a == "app-server" {
                !exec_seen
            } else {
                a == "resume" && exec_seen && !review_seen
            })
        {
            // Codex `exec` defines the protocol (non-interactive / `--json`): keep
            // it as the native head; the `resume` of an `exec resume` relaunch is
            // re-supplied by restart itself.
            if a == "exec" || a == "app-server" {
                // Global flags that came first (`codex --search exec --json`) stay in front of
                // it: they are Codex's top-level options, which `exec` itself does not accept.
                // `app-server` is likewise protocol-defining (never resumed).
                native.push(a.clone());
                exec_seen = true;
            }
            after_positional_cli = true;
        } else if cli.starts_with("codex")
            && cli_selected
            && !saw_bare
            && exec_seen
            && !review_seen
            && a == "review"
        {
            // `exec review` is the nested native review subcommand (a bare `review` here is
            // never a flag's value: flags consume their values above), not prompt text.
            // exec's own options that came first stay in front of it; its own flags follow.
            native.push(a.clone());
            review_seen = true;
            after_positional_cli = true;
        } else {
            // Any other bare word is prompt text; a later `exec` belongs to it.
            saw_bare = true;
        }
        k += 1;
    }

    LaunchFlags {
        wrapper,
        native,
        passthrough,
    }
}

/// Claude's short resume flag `-r <session-id>` (or `-r=<id>`) and `--session-id <uuid>`
/// (or `--session-id=<uuid>`), dropped from the NATIVE
/// flags only (the wrapper's `-r` is `--robust`). Mirrors `withoutClaudeShortResume`.
pub fn without_claude_short_resume(flags: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < flags.len() {
        let a = &flags[i];
        if a == "-r" || a == "--session-id" {
            if flags.get(i + 1).is_some_and(|n| !n.starts_with('-')) {
                i += 1;
            }
        } else if !a.starts_with("-r=") && !a.starts_with("--session-id=") {
            out.push(a.clone());
        }
        i += 1;
    }
    out
}

/// Split resume args into wrapper flags (`--continue`, ...) and the wrapped CLI's own
/// (`--resume <id>` / `--resume=<id>`). Mirrors `splitResumeArgs` in `ts/subcommands.ts`.
pub fn split_resume_args(resume_args: &[String]) -> (Vec<String>, Vec<String>) {
    let mut wrapper = Vec::new();
    let mut native = Vec::new();
    let mut i = 0;
    while i < resume_args.len() {
        let a = &resume_args[i];
        if a == "--resume" || a.starts_with("--resume=") {
            native.push(a.clone());
            if a == "--resume" && resume_args.get(i + 1).is_some_and(|n| !n.starts_with('-')) {
                i += 1;
                native.push(resume_args[i].clone());
            }
        } else {
            wrapper.push(a.clone());
        }
        i += 1;
    }
    (wrapper, native)
}

/// Drop session-resume flags from carried launch flags (mirrors
/// `withoutResumeFlags` in `ts/subcommands.ts`).
pub fn without_resume_flags(
    flags: &[String],
    resume_args: &[String],
    restore_args: &[String],
) -> Vec<String> {
    let mut valued: HashSet<String> = HashSet::from(["--resume".to_string()]);
    let mut bare: HashSet<String> = HashSet::from(["--continue".to_string()]);
    for list in [resume_args, restore_args] {
        for (i, a) in list.iter().enumerate() {
            if !a.starts_with('-') {
                continue;
            }
            if list.get(i + 1).is_some_and(|next| !next.starts_with('-')) {
                valued.insert(a.clone());
            } else {
                bare.insert(a.clone());
            }
        }
    }
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < flags.len() {
        let a = &flags[i];
        let eq = if a.starts_with("--") {
            a.find('=')
        } else {
            None
        };
        let name = match eq {
            Some(pos) if pos > 0 => &a[..pos],
            _ => a.as_str(),
        };
        if valued.contains(name) {
            if eq.is_none() && flags.get(i + 1).is_some_and(|next| !next.starts_with('-')) {
                i += 1;
            }
            i += 1;
            continue;
        }
        if bare.contains(a.as_str()) {
            i += 1;
            continue;
        }
        out.push(a.clone());
        i += 1;
    }
    out
}

/// `-p x` / `-p=x` -> `--profile x` / `--profile=x`, `-c k=v` / `-c=k=v` -> `--config ...`.
/// Mirrors `normalizeCodexShortFlags` in `ts/subcommands.ts`.
pub fn normalize_codex_short_flags(flags: &[String]) -> Vec<String> {
    flags
        .iter()
        .map(|flag| match flag.as_str() {
            "-p" => "--profile".to_string(),
            "-c" => "--config".to_string(),
            f if f.starts_with("-p=") => format!("--profile={}", &f[3..]),
            f if f.starts_with("-c=") => format!("--config={}", &f[3..]),
            _ => flag.clone(),
        })
        .collect()
}

/// Build the argv (after the `agent-yes` executable) for `ay restart` (mirrors
/// `buildRestartArgv` in `ts/subcommands.ts`).
pub fn build_restart_argv(
    cli: &str,
    live_argv: Option<&[String]>,
    prompt: Option<&str>,
    resume_args: &[String],
    restore_args: &[String],
    fresh: bool,
) -> Vec<String> {
    build_restart_argv_opts(
        cli,
        live_argv,
        prompt,
        resume_args,
        restore_args,
        fresh,
        false,
    )
}

/// Same as [`build_restart_argv`]; `stream` marks a recorded stream session.
pub fn build_restart_argv_opts(
    cli: &str,
    live_argv: Option<&[String]>,
    prompt: Option<&str>,
    resume_args: &[String],
    restore_args: &[String],
    fresh: bool,
    stream: bool,
) -> Vec<String> {
    let launch = match live_argv {
        Some(argv) => launch_flags_from_argv_opts(argv, cli, prompt, stream),
        None => LaunchFlags {
            wrapper: Vec::new(),
            native: Vec::new(),
            passthrough: Vec::new(),
        },
    };
    // On --fresh, `resume_args` is the replayed prompt, not resume flags.
    let resume_flag_args: &[String] = if fresh { &[] } else { resume_args };
    let wrapper = without_resume_flags(&launch.wrapper, resume_flag_args, restore_args);
    let native_no_resume = without_resume_flags(&launch.native, resume_flag_args, restore_args);
    let all_native = if cli == "claude" {
        without_claude_short_resume(&native_no_resume)
    } else {
        native_no_resume
    };
    let passthrough = without_resume_flags(&launch.passthrough, resume_flag_args, restore_args);
    // Codex `exec` defines the protocol: it leads the relaunch, before any
    // `resume` subcommand (`exec resume --last --json`), never as prompt text.
    let lead_at = if cli.starts_with("codex") {
        codex_lead_index(&all_native)
    } else {
        None
    };
    let proto_lead: Option<String> = lead_at.map(|i| all_native[i].clone());
    let exec_lead = proto_lead.is_some();
    // Top-level Codex options that preceded `exec` / `app-server` stay in front of it.
    // `-p` / `-c` are spelled out: behind `--cli=<cli>` they would read as the wrapper's own
    // `--prompt` / `--continue`.
    let globals: Vec<String> =
        lead_at.map_or_else(Vec::new, |i| normalize_codex_short_flags(&all_native[..i]));
    let native: Vec<String> = match lead_at {
        Some(i) => all_native[i + 1..].to_vec(),
        None => all_native,
    };
    // `exec review` is one-shot and never resumed: relaunch it as it was, parent options in
    // front of `review`, with no `resume` in its place. A fresh restart keeps the explicit
    // instructions it was given; any other restart carries none.
    if proto_lead.as_deref() == Some("exec") {
        if let Some(at) = nested_word_index(&native) {
            if native[at] == "review" {
                let mut out = vec![format!("--cli={cli}")];
                out.extend(wrapper);
                out.extend(globals);
                out.push("exec".to_string());
                out.extend(native);
                let text = if fresh {
                    resume_args.join(" ")
                } else {
                    String::new()
                };
                if !text.is_empty() {
                    if text.starts_with('-') {
                        out.push("--".to_string());
                    }
                    out.push(text);
                }
                if !passthrough.is_empty() {
                    out.push("--".to_string());
                    out.extend(passthrough);
                }
                return out;
            }
        }
    }
    // Only treat `resume_args` as a replayed prompt when explicitly `fresh`
    // (never guess from `!starts_with('-')`, because CLIs like Codex resume
    // with positional subcommands such as `["resume", "--last"]`).
    let is_fresh_prompt = fresh && !resume_args.is_empty();
    let tail: Vec<String> = if passthrough.is_empty() {
        Vec::new()
    } else {
        std::iter::once("--".to_string())
            .chain(passthrough.iter().cloned())
            .collect()
    };
    let cli_flag = format!("--cli={cli}");

    // `app-server` is a protocol server: no resume, no prompt, just the subcommand and flags.
    if proto_lead.as_deref() == Some("app-server") {
        let mut out = vec![cli_flag];
        out.extend(wrapper);
        out.extend(globals);
        out.push("app-server".to_string());
        out.extend(native);
        out.extend(tail);
        return out;
    }

    if exec_lead {
        let mut out = vec![cli_flag];
        if is_fresh_prompt {
            let text = resume_args.join(" ");
            if text.starts_with('-') {
                out.push(format!("--prompt={text}"));
            } else {
                out.push("--prompt".to_string());
                out.push(text);
            }
            out.extend(wrapper);
            out.extend(globals);
            out.push("exec".to_string());
        } else {
            out.extend(wrapper);
            out.extend(globals);
            out.push("exec".to_string());
            // `exec`'s own options stay in front of `resume`: Codex's `exec resume` parser
            // rejects parent `exec` options written after the subcommand.
            out.extend(native);
            out.extend(resume_args.iter().cloned());
            out.extend(tail);
            return out;
        }
        out.extend(native);
        out.extend(tail);
        return out;
    }

    if is_fresh_prompt {
        // Always an explicit --prompt, never a bare positional or a `--` delimiter: the
        // launch parsers would otherwise swallow the first word as the CLI selector or
        // read a dash-leading / `resume` / `exec` prompt as a flag or subcommand.
        let text = resume_args.join(" ");
        // With native flags the CLI name is positional, so a prompt that equals a supported
        // CLI name must be one `--prompt=<text>` token, never a separate word.
        let mut head = if text.starts_with('-') || !native.is_empty() {
            vec![format!("--prompt={text}")]
        } else {
            vec!["--prompt".to_string(), text]
        };
        head.extend(wrapper);
        // Native flags need the positional CLI name to reach the wrapped CLI. Past that name
        // the launch parsers still read Codex's `-p` / `-c` as the wrapper's `--prompt` /
        // `--continue` aliases, so spell them `--profile` / `--config` here.
        let mut out = Vec::new();
        if native.is_empty() {
            out.push(cli_flag);
            out.extend(head);
        } else {
            out.extend(head);
            out.push(cli.to_string());
            if cli.starts_with("codex") {
                out.extend(normalize_codex_short_flags(&native));
            } else {
                out.extend(native);
            }
        }
        out.extend(tail);
        return out;
    }
    // Native flags replay after the positional CLI name (flags after `--` are
    // prompt text to the launch parsers). A positional resume subcommand (e.g.
    // Codex `resume --last`) already selects the native side, so they follow it.
    if !native.is_empty() && !resume_args.is_empty() && !resume_args[0].starts_with('-') {
        let mut out = vec![cli_flag];
        out.extend(wrapper);
        out.extend(resume_args.iter().cloned());
        out.extend(native);
        out.extend(tail);
        return out;
    }
    if !native.is_empty() {
        // Wrapper resume flags (`--continue`) lead; the CLI's own (`--resume <id>`) must
        // follow the positional selector, or the launch parser reads the CLI as prompt text.
        let (wrapper_resume, native_resume) = split_resume_args(&resume_args);
        let mut out = wrapper;
        out.extend(wrapper_resume);
        out.push(cli.to_string());
        out.extend(native_resume);
        out.extend(native);
        out.extend(tail);
        return out;
    }
    let mut out = vec![cli_flag];
    out.extend(wrapper);
    out.extend(resume_args.iter().cloned());
    out.extend(tail);
    out
}

/// Parse a NUL-separated `/proc/<pid>/environ` blob (mirrors `parseEnviron` in
/// `ts/subcommands.ts`).
pub fn parse_environ(raw: &str) -> HashMap<String, String> {
    let mut env = HashMap::new();
    for kv in raw.split('\0') {
        if let Some((k, v)) = kv.split_once('=') {
            if !k.is_empty() {
                env.insert(k.to_string(), v.to_string());
            }
        }
    }
    env
}

/// Build the relaunch environment for `ay restart`: start from the agent's own
/// launch env when readable (else the caller's), strip parent self-links,
/// restore a still-live original parent, and carry `AGENT_YES_AGENT_ID`
/// (mirrors `restartLaunchEnv(live.env ?? process.env, record, isPidAlive)`).
pub fn restart_launch_env(
    live_env: Option<&HashMap<String, String>>,
    caller_env: &HashMap<String, String>,
    record: &PidRecord,
    is_alive: impl Fn(u32) -> bool,
) -> HashMap<String, String> {
    let mut env = live_env.unwrap_or(caller_env).clone();
    for &key in PARENT_LINK_ENV {
        env.remove(key);
    }
    if let Some(parent) = record.parent_pid {
        if parent > 1
            && parent != record.pid
            && Some(parent) != record.wrapper_pid
            && is_alive(parent)
        {
            env.insert("AGENT_YES_PID".to_string(), parent.to_string());
        }
    }
    if let Some(ref aid) = record.agent_id {
        if !aid.is_empty() {
            env.insert("AGENT_YES_AGENT_ID".to_string(), aid.clone());
        }
    }
    env
}

/// Linux-only best effort: read `/proc/<pid>/cmdline` and `/proc/<pid>/environ`
/// before stopping the target agent.
fn read_live_launch(
    pid: u32,
    fallback_pid: Option<u32>,
) -> (Option<Vec<String>>, Option<HashMap<String, String>>) {
    let read_one = |p: u32| -> (Option<Vec<String>>, Option<HashMap<String, String>>) {
        let argv = fs::read_to_string(format!("/proc/{p}/cmdline"))
            .ok()
            .and_then(|raw| {
                let mut parts: Vec<String> = raw.split('\0').map(String::from).collect();
                if parts.last().is_some_and(String::is_empty) {
                    parts.pop();
                }
                if parts.is_empty() {
                    None
                } else {
                    Some(parts)
                }
            });
        let env = fs::read_to_string(format!("/proc/{p}/environ"))
            .ok()
            .map(|raw| parse_environ(&raw))
            .filter(|m| !m.is_empty());
        (argv, env)
    };
    let primary = read_one(pid);
    if primary.0.is_some() || primary.1.is_some() {
        return primary;
    }
    if let Some(fb) = fallback_pid.filter(|&fb| fb != pid) {
        return read_one(fb);
    }
    primary
}

fn run_restart(args: &[String]) -> CliOutcome {
    if is_help_flag(args) {
        write_stdout(RESTART_HELP);
        return CliOutcome::Exit(0);
    }
    if has_remote_flag(args) {
        return CliOutcome::HandBack;
    }

    let mut opts = ListOpts {
        all: true,
        ..ListOpts::default()
    };
    let mut fresh = false;
    let mut foreground = false;
    let mut scheduled = false;
    let mut positionals: Vec<String> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == "--" {
            positionals.extend(args[i + 1..].iter().cloned());
            break;
        } else if a == "--latest" {
            opts.latest = true;
        } else if a == "--fresh" {
            fresh = true;
        } else if a == "--foreground" || a == "--in-place" {
            foreground = true;
        } else if a == "--scheduled" {
            scheduled = true;
        } else if a == "--cwd" {
            if let Some(v) = args.get(i + 1) {
                opts.cwd_scope = Some(resolve_cwd_scope(v));
                i += 1;
            }
        } else if let Some(v) = a.strip_prefix("--cwd=") {
            opts.cwd_scope = Some(resolve_cwd_scope(v));
        } else if !a.starts_with('-') {
            positionals.push(a.clone());
        }
        i += 1;
    }

    if scheduled || cfg!(windows) {
        return CliOutcome::HandBack;
    }

    let keyword = positionals.first().map(String::as_str);
    if let Some(kw) = keyword {
        let aliases = configured_remote_aliases();
        if is_remote_keyword(kw, &aliases) {
            return CliOutcome::HandBack;
        }
    }

    let enriched = match resolve_one(keyword, &opts) {
        Ok(r) => r,
        Err(ResolveError::HandBack) => return CliOutcome::HandBack,
        Err(ResolveError::Message(msg)) => {
            write_stderr(&format!("ay restart: {msg}\n"));
            return CliOutcome::Exit(1);
        }
    };
    let record = enriched.record;
    if record.cli == "codex-cloud" || record.codex_profile.is_some() {
        eprintln!("Use the same Codex account and resume with the explicit thread ID. No session was stopped.");
        return CliOutcome::Exit(1);
    }
    // The JavaScript has to say how an agent of `ay box` is started again.
    let runner = record.wrapper_pid.unwrap_or(record.pid);
    if crate::git_look::is_boxed(runner, Path::new(&record.cwd)) {
        return CliOutcome::HandBack;
    }
    let alive = is_process_alive(record.pid);

    // Self-restart (caller runs inside the target agent's process tree): hand
    // back to JS so the detached `--scheduled` idle-waiter flow runs.
    if alive {
        if let Some(table) = read_ancestry_table() {
            let ancestors = ancestor_pids_from_table(std::process::id(), &table, 32);
            let is_descendant = ancestors.contains(&record.pid)
                || record.wrapper_pid.is_some_and(|w| ancestors.contains(&w));
            if is_descendant {
                return CliOutcome::HandBack;
            }
        }
    }

    // Read the launch flags and environment BEFORE stopping the agent (or
    // attempting an in-place restart that may fall back after the wrapper
    // exits) — /proc/<pid> vanishes on exit.
    let (live_argv, live_env) = if alive {
        read_live_launch(record.wrapper_pid.unwrap_or(record.pid), Some(record.pid))
    } else {
        (None, None)
    };

    // In-place `--foreground` restart uses the wrapper's restart marker file.
    if foreground && alive && record.mode.as_deref() != Some("stream") {
        let wpid = record.wrapper_pid.unwrap_or(record.pid);
        let req_path = global_dir().join("restart").join(format!("{wpid}.json"));
        let now = now_ms();
        let req = json!({
            "state": "requested",
            "requested_at": now,
            "expires_at": now + 5 * 60_000,
            "fresh": fresh,
            "args": Value::Null,
            "requested_by": std::process::id(),
        });
        if let Some(parent) = req_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let tmp = req_path.with_extension(format!("json.tmp-{}", std::process::id()));
        if let Ok(bytes) = serde_json::to_vec(&req) {
            if fs::write(&tmp, bytes).is_ok() && fs::rename(&tmp, &req_path).is_ok() {
                if let Err(e) = graceful_exit_agent(&record, "restart --foreground") {
                    let _ = fs::remove_file(&req_path);
                    write_stderr(&format!("ay restart: {e}\n"));
                    return CliOutcome::Exit(1);
                }
                write_stdout(&format!(
                    "restarting pid {} ({}) in place…\n",
                    record.pid, record.cli
                ));

                // Poll for respawning -> ready (30s consume + 5s force grace + 60s ready)
                let start = Instant::now();
                let mut forced = false;
                let mut saw_respawning = false;
                let mut ready_deadline: Option<Instant> = None;
                let outcome = loop {
                    if !is_process_alive(wpid) {
                        break "wrapper-exited";
                    }
                    let state = fs::read_to_string(&req_path)
                        .ok()
                        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
                        .and_then(|v| v.get("state").and_then(|s| s.as_str()).map(String::from));
                    match state.as_deref() {
                        Some("ready") => break "ready",
                        Some("respawning") => {
                            if !saw_respawning {
                                saw_respawning = true;
                                ready_deadline = Some(Instant::now() + Duration::from_secs(60));
                            }
                            if ready_deadline.is_some_and(|d| Instant::now() >= d) {
                                break "not-ready";
                            }
                        }
                        _ => {
                            if !forced && start.elapsed() >= Duration::from_secs(30) {
                                forced = true;
                                #[cfg(unix)]
                                if let Some(pgid) = pgid_for_wrapper(wpid) {
                                    if pgid != wpid as i32 && pgid > 1 {
                                        write_stderr(&format!(
                                            "pid {}: {} did not exit within 30s — killing its process group {pgid}\n",
                                            record.pid, record.cli
                                        ));
                                        // SAFETY: killing the CLI child process group (not wrapper).
                                        unsafe {
                                            libc::kill(-(pgid as libc::pid_t), libc::SIGKILL)
                                        };
                                    }
                                }
                            } else if forced && start.elapsed() >= Duration::from_secs(35) {
                                break "not-consumed";
                            }
                        }
                    }
                    thread::sleep(Duration::from_millis(250));
                };
                let _ = fs::remove_file(&req_path);
                match outcome {
                    "ready" => {
                        let how = if fresh {
                            "fresh (replay original prompt)"
                        } else {
                            "the wrapper's resume args"
                        };
                        let (out, err) =
                            restart_hint_lines(&record.cli, &record.cwd, how, Some(record.pid));
                        write_stdout(&out);
                        write_stderr(&err);
                        return CliOutcome::Exit(0);
                    }
                    "not-ready" => {
                        write_stderr(&format!(
                            "pid {}: {} was respawned in place but showed no ready prompt within 60s.\n  check it with: ay tail {}\n",
                            record.pid, record.cli, record.pid
                        ));
                        return CliOutcome::Exit(1);
                    }
                    "not-consumed" => {
                        write_stderr(&format!(
                            "pid {}: {} did not exit, so it was not restarted in place.\n  try: ay restart {}   (stops the whole agent and relaunches it detached)\n",
                            record.pid, record.cli, record.pid
                        ));
                        return CliOutcome::Exit(1);
                    }
                    _ => {
                        write_stderr(&format!(
                            "warning: pid {}'s wrapper exited instead of restarting in place (an agent-yes binary without --foreground support?) — relaunching detached instead\n",
                            record.pid
                        ));
                    }
                }
            }
        }
    } else if foreground && !alive {
        write_stderr(&format!(
            "pid {} is not running — nothing to restart in place; relaunching it detached\n",
            record.pid
        ));
    }

    // Detached restart path: stop live agent first.
    if is_process_alive(record.pid) {
        if let Err(e) = graceful_exit_agent(&record, "restart") {
            write_stderr(&format!("ay restart: {e}\n"));
            return CliOutcome::Exit(1);
        }
        write_stdout(&format!(
            "stopping pid {} ({}) before restart…\n",
            record.pid, record.cli
        ));
        let mut exited = wait_for_exit(record.pid, 30_000);
        if !exited {
            let table = read_ancestry_table();
            let owns = pid_ownership_verdict(
                table
                    .as_ref()
                    .and_then(|t| t.get(&record.pid))
                    .map(|r| r.age_secs),
                record.started_at,
                now_ms(),
            );
            if owns == PidOwnership::Reused {
                write_stderr(&format!(
                    "pid {} is alive but is NOT the agent that registered it — its process is younger than the registration, so the number was reused. Refusing to kill it.\n  check with: ps -p {} -o pid=,user=,comm=\n  retire the stale row instead: ay stop {}\n",
                    record.pid, record.pid, record.pid
                ));
                return CliOutcome::Exit(1);
            }
            #[cfg(unix)]
            if let Ok(t) = libc::pid_t::try_from(record.pid) {
                if t > 1 {
                    // SAFETY: force-killing confirmed-owned target pid after graceful timeout.
                    unsafe { libc::kill(t, libc::SIGKILL) };
                }
            }
            exited = wait_for_exit(record.pid, 5_000);
        }
        if !exited {
            write_stderr(&format!(
                "pid {} did not exit — aborting restart (try: ay stop {} --method=double-ctrl-c)\n",
                record.pid, record.pid
            ));
            return CliOutcome::Exit(1);
        }
    }

    let restore_args = config_loader::load_cascading_config()
        .clis
        .get(&record.cli)
        .and_then(|c| c.restore_args.clone());
    let plan = resolve_resume_args(restore_args.as_deref(), fresh, record.prompt.as_deref());

    let relaunch_args = build_restart_argv_opts(
        &record.cli,
        live_argv.as_deref(),
        record.prompt.as_deref(),
        &plan.args,
        restore_args.as_deref().unwrap_or(&[]),
        plan.kind == "fresh",
        record.mode.as_deref() == Some("stream"),
    );
    let caller_env: HashMap<String, String> = std::env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .collect();
    let relaunch_env =
        restart_launch_env(live_env.as_ref(), &caller_env, &record, is_process_alive);

    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("agent-yes"));
    let mut cmd = Command::new(&exe);
    cmd.args(&relaunch_args)
        .current_dir(&record.cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .env_clear()
        .envs(&relaunch_env);

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: setsid is async-signal-safe and detaches the relaunched agent.
        unsafe {
            cmd.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
    }

    if let Err(e) = cmd.spawn() {
        write_stderr(&format!(
            "ay restart: failed to spawn {}: {e}\n",
            exe.display()
        ));
        return CliOutcome::Exit(1);
    }

    let (out, err) = restart_hint_lines(&record.cli, &record.cwd, &plan.strategy, None);
    write_stdout(&out);
    write_stderr(&err);
    CliOutcome::Exit(0)
}

// ---------------------------------------------------------------------------
// ay submit
// ---------------------------------------------------------------------------

const SUBMIT_HELP: &str = "\
Usage: ay submit <keyword> [options]

Press Enter on the text left in a live agent's input box, e.g. an `ay send`
whose Enter was swallowed and that is now holding later messages in the
queue. Leaves an empty box and any menu or dialog alone.

Options:
      --all     Include exited agents
      --latest  Use most recent match
      --cwd     Restrict to agents under this dir
      --force   Skip the recency/self-send guard (also: AGENT_YES_FORCE_SEND=1)
  -h, --help    Show help
";

fn run_submit(args: &[String]) -> CliOutcome {
    if is_help_flag(args) {
        write_stdout(SUBMIT_HELP);
        return CliOutcome::Exit(0);
    }
    // Check whether a keyword positional is present; if missing, fail fast
    // without starting Bun. Live composer-box inspection & send-drain hand back
    // to JS for full CLI-specific composer classification.
    let mut has_keyword = false;
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == "--" {
            if args.get(i + 1).is_some() {
                has_keyword = true;
            }
            break;
        } else if a == "--cwd" {
            i += 1;
        } else if !a.starts_with('-') {
            has_keyword = true;
            break;
        }
        i += 1;
    }
    if !has_keyword {
        write_stderr("ay submit: usage: ay submit <keyword>\n");
        return CliOutcome::Exit(1);
    }
    CliOutcome::HandBack
}

// ---------------------------------------------------------------------------
// ay send (to a live stream session natively; everything else HandBack)
// ---------------------------------------------------------------------------

const SEND_VALUE_FLAGS: &[&str] = &["code", "remark", "source", "cwd", "allow", "deny", "answer"];
const SEND_BOOL_FLAGS: &[&str] = &[
    "interrupt",
    "i",
    "help",
    "h",
    "stdin",
    "lines",
    "all",
    "latest",
    "force",
    "no-wait",
    "noWait",
    "async",
    "raw-keys",
    "rawKeys",
    "raw",
    "no-wrap",
    "noWrap",
];

/// Validate `ay send` flags strictly (mirrors yargs `.strictOptions()` in
/// `cmdSend`, guarding against unknown flags like `--body-file` being silently
/// swallowed as documented in `AGENTS.md`).
pub fn validate_send_args(args: &[String]) -> Result<bool, String> {
    let mut help = false;
    let mut has_stdin = false;
    let mut has_lines = false;
    let mut has_remark = false;
    let mut has_source = false;
    let mut source_empty = false;
    let mut has_raw = false;
    let mut positionals: Vec<String> = Vec::new();
    let mut unknowns: Vec<String> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == "--" {
            positionals.extend(args[i + 1..].iter().cloned());
            break;
        }
        if a == "-" || !a.starts_with('-') {
            positionals.push(a.clone());
            i += 1;
            continue;
        }
        if let Some(long) = a.strip_prefix("--") {
            let (name, has_eq) = match long.split_once('=') {
                Some((n, _)) => (n, true),
                None => (long, false),
            };
            if SEND_VALUE_FLAGS.contains(&name) {
                if name == "remark" {
                    has_remark = true;
                } else if name == "source" {
                    has_source = true;
                    let val = if has_eq {
                        long.split_once('=').map(|(_, v)| v)
                    } else {
                        args.get(i + 1).map(String::as_str)
                    };
                    if val.is_none_or(|v| v.trim().is_empty()) {
                        source_empty = true;
                    }
                }
                if !has_eq {
                    i += 1;
                }
            } else if SEND_BOOL_FLAGS.contains(&name) {
                match name {
                    "help" => help = true,
                    "stdin" => has_stdin = true,
                    "lines" => has_lines = true,
                    "raw" | "no-wrap" | "noWrap" => has_raw = true,
                    _ => {}
                }
            } else if !name.is_empty() {
                unknowns.push(name.to_string());
                // Consume a non-flag following token just as yargs does so it
                // isn't misread as a positional, while still failing strictly.
                if !has_eq && args.get(i + 1).is_some_and(|next| !next.starts_with('-')) {
                    i += 1;
                }
            }
        } else {
            // Short flags like -h, -i
            for ch in a[1..].chars() {
                match ch {
                    'h' => help = true,
                    'i' => {}
                    other => unknowns.push(other.to_string()),
                }
            }
        }
        i += 1;
    }

    if !unknowns.is_empty() {
        return Err(format_unknown_args(&unknowns));
    }
    if help {
        return Ok(true);
    }

    let positional_msg = if positionals.len() > 1 {
        positionals[1..].join(" ")
    } else {
        String::new()
    };
    if has_stdin && !positional_msg.is_empty() && positional_msg != "-" {
        return Err("ay send: --stdin cannot be combined with a message argument".to_string());
    }
    if has_lines && !has_stdin && positional_msg != "-" {
        return Err("ay send: --lines requires --stdin or positional -".to_string());
    }
    if source_empty {
        return Err("ay send: --source needs a label, e.g. --source stdin".to_string());
    }
    if (has_remark || has_source)
        && (has_raw || std::env::var("AGENT_YES_SEND_RAW").as_deref() == Ok("1"))
    {
        return Err(
            "ay send: --remark requires an XML envelope and cannot be combined with --raw"
                .to_string(),
        );
    }
    Ok(false)
}

fn run_send(args: &[String]) -> CliOutcome {
    if let Ok(false) = validate_send_args(args) {
        // Try native Rust stream send first when target is a live local stream session.
        if let Some(outcome) = try_native_stream_send(args) {
            return outcome;
        }
    }
    // Hand back valid PTY/remote sends to JS `cmdSend` so delivery verification,
    // composer draft-queueing, `send-drain`, `--lines` streaming,
    // `--interrupt`, and reply envelopes stay 100% consistent. The help and the
    // usage errors are the JavaScript's too: yargs lays them out.
    CliOutcome::HandBack
}

/// Handle `ay send` natively in Rust for local `mode: "stream"` sessions,
/// supporting normal messages, `--interrupt`, `--allow <reqId>`, `--deny <reqId>`,
/// and `--answer <reqId=choice>`. Returns `None` to fall back for PTY/remote/stdin sends.
fn try_native_stream_send(args: &[String]) -> Option<CliOutcome> {
    let mut interrupt = false;
    let mut no_wait = false;
    let mut code: Option<String> = None;
    let mut allow_id: Option<String> = None;
    let mut deny_id: Option<String> = None;
    let mut answer_spec: Option<String> = None;
    let mut cwd_scope: Option<String> = None;
    let mut latest = false;
    let mut positionals: Vec<String> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "--" {
            positionals.extend(args[i + 1..].iter().cloned());
            break;
        }
        match a {
            "--stdin" | "--lines" | "--remark" | "--source" => return None,
            "-i" | "--interrupt" => interrupt = true,
            "--no-wait" | "--noWait" | "--async" => no_wait = true,
            "--latest" => latest = true,
            "--code" => {
                code = args.get(i + 1).cloned();
                i += 1;
            }
            "--allow" => {
                allow_id = args.get(i + 1).cloned();
                i += 1;
            }
            "--deny" => {
                deny_id = args.get(i + 1).cloned();
                i += 1;
            }
            "--answer" => {
                answer_spec = args.get(i + 1).cloned();
                i += 1;
            }
            "--cwd" => {
                cwd_scope = args.get(i + 1).cloned();
                i += 1;
            }
            _ if a.starts_with("--code=") => code = Some(a["--code=".len()..].to_string()),
            _ if a.starts_with("--allow=") => allow_id = Some(a["--allow=".len()..].to_string()),
            _ if a.starts_with("--deny=") => deny_id = Some(a["--deny=".len()..].to_string()),
            _ if a.starts_with("--answer=") => {
                answer_spec = Some(a["--answer=".len()..].to_string())
            }
            _ if a.starts_with("--cwd=") => cwd_scope = Some(a["--cwd=".len()..].to_string()),
            _ if a.starts_with("--remark=") || a.starts_with("--source=") => return None,
            _ if a.starts_with('-') && a != "-" => {}
            _ => positionals.push(a.to_string()),
        }
        i += 1;
    }

    let keyword = positionals.first()?.clone();
    if positionals.get(1).map(|s| s.as_str()) == Some("-") {
        return None;
    }
    if keyword.contains('@')
        || keyword.starts_with("http://")
        || keyword.starts_with("https://")
        || keyword.starts_with("webrtc://")
    {
        return None;
    }

    let rec = match crate::cli_read::resolve_one(
        Some(&keyword),
        &crate::cli_read::ListOpts {
            all: false,
            active: false,
            latest,
            cwd_scope,
        },
    ) {
        Ok(r) => r.record,
        Err(_) => return None,
    };

    if !crate::stream::state::is_stream_record(&rec) {
        return None;
    }

    if no_wait {
        write_stderr(
            "ay send: --no-wait is not supported for stream sessions (receipts are required)\n",
        );
        return Some(CliOutcome::Exit(1));
    }
    if let Some(ref c) = code {
        if !c.eq_ignore_ascii_case("enter") && !c.eq_ignore_ascii_case("none") {
            write_stderr(&format!(
                "ay send: --code {c} is not supported for stream sessions\n"
            ));
            return Some(CliOutcome::Exit(1));
        }
    }

    let answer = if let Some(id) = allow_id {
        Some((id, "allow".to_string()))
    } else if let Some(id) = deny_id {
        Some((id, "deny".to_string()))
    } else if let Some(spec) = answer_spec {
        if let Some((id, choice)) = spec.split_once('=') {
            Some((id.to_string(), choice.to_string()))
        } else {
            // Match active pending request automatically when only choice is passed.
            let snap = crate::stream::state::read_stream_snapshot(&rec);
            snap.pending_req.map(|pr| (pr.req_id, spec))
        }
    } else {
        None
    };

    let msg_text = if positionals.len() > 1 {
        Some(positionals[1..].join(" "))
    } else {
        None
    };

    let req = crate::stream::send::StreamSendRequest {
        text: msg_text,
        interrupt,
        answer,
        timeout_ms: 30_000,
        wait_receipt: true,
    };

    match crate::stream::send::send_stream_blocking(&rec, &req) {
        Ok(Some(id)) => {
            write_stdout(&format!("Sent to stream pid {} (receipt {id})\n", rec.pid));
            Some(CliOutcome::Exit(0))
        }
        Ok(None) => {
            write_stdout(&format!("Sent control event to stream pid {}\n", rec.pid));
            Some(CliOutcome::Exit(0))
        }
        Err(err) => {
            write_stderr(&format!("{err}\n"));
            Some(CliOutcome::Exit(1))
        }
    }
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use crate::log_files::ENV_LOCK;

    fn sv(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[cfg(unix)]
    #[test]
    fn many_agents_are_found_unreachable_in_one_wait() {
        let dir = tempfile::tempdir().unwrap();
        let fifos: Vec<String> = (0..40)
            .map(|i| {
                dir.path()
                    .join(i.to_string())
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        for fifo in &fifos {
            let path = std::ffi::CString::new(fifo.as_str()).unwrap();
            // SAFETY: plain syscall on a NUL-terminated path.
            assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
        }
        let listen = |fifo: &str| {
            let mut both = fs::OpenOptions::new();
            both.read(true).write(true).open(fifo).unwrap()
        };
        let _first = listen(&fifos[0]);
        let start = Instant::now();
        let suspects = (0..).zip(fifos.iter().map(|f| Some(f.as_str())));
        let found = stay_unreachable(suspects.collect(), 200);
        let pids: Vec<u32> = found.into_iter().map(|(pid, _)| pid).collect();
        assert_eq!(pids, (1..40).collect::<Vec<u32>>());
        // One after the other they would take 8 s.
        assert!(start.elapsed() < Duration::from_secs(5));

        // Somebody listens after a while: well before the end of this window.
        thread::scope(|s| {
            let late = s.spawn(|| {
                thread::sleep(Duration::from_millis(50));
                listen(&fifos[1])
            });
            assert!(!confirm_stdin_unreachable(1, Some(&fifos[1]), 60_000));
            late.join().unwrap();
        });
    }

    #[test]
    fn fresh_prompt_restart_is_always_an_explicit_prompt_flag() {
        for prompt in ["fix the bug", "--model", "resume"] {
            let argv =
                build_restart_argv_opts("claude", None, None, &sv(&[prompt]), &[], true, false);
            let want = if prompt.starts_with('-') {
                format!("--prompt={prompt}")
            } else {
                "--prompt".to_string()
            };
            assert_eq!(argv[0], "--cli=claude");
            assert_eq!(argv[1], want, "{argv:?}");
            if !prompt.starts_with('-') {
                assert_eq!(argv[2], prompt);
            }
        }
    }

    #[test]
    fn codex_exec_after_global_flags_still_leads_the_restart() {
        let live = sv(&[
            "agent-yes",
            "--stream",
            "codex",
            "--model",
            "example",
            "exec",
            "--json",
        ]);
        let argv = build_restart_argv_opts(
            "codex",
            Some(&live),
            None,
            &sv(&["resume", "--last"]),
            &sv(&["resume", "--last"]),
            false,
            true,
        );
        assert_eq!(
            argv,
            sv(&[
                "--cli=codex",
                "--stream",
                "--model",
                "example",
                "exec",
                "--json",
                "resume",
                "--last"
            ])
        );
        // A prompt word before `exec` makes it prompt text, not the subcommand.
        let prompted = sv(&["agent-yes", "codex", "fix", "exec"]);
        let flags = launch_flags_from_argv_opts(&prompted, "codex", None, false);
        assert!(flags.native.is_empty());
    }

    #[test]
    fn codex_value_flags_keep_their_values_and_app_server_is_never_resumed() {
        // `-c` / `-p` are Claude stream booleans, but take values for Codex.
        let live = sv(&[
            "agent-yes",
            "--cli=codex",
            "--stream",
            "--",
            "exec",
            "--json",
            "-c",
            "model=x",
            "-p",
            "profile",
        ]);
        let flags = launch_flags_from_argv_opts(&live, "codex", None, true);
        assert_eq!(
            flags.native,
            sv(&["exec", "--json", "-c", "model=x", "-p", "profile"])
        );

        let live = sv(&["agent-yes", "codex", "app-server", "--listen", "stdio://"]);
        let argv = build_restart_argv_opts(
            "codex",
            Some(&live),
            None,
            &sv(&["resume", "--last"]),
            &sv(&["resume", "--last"]),
            false,
            false,
        );
        assert_eq!(
            argv,
            sv(&["--cli=codex", "app-server", "--listen", "stdio://"])
        );
    }

    #[test]
    fn codex_exec_review_restarts_as_itself_never_resumed() {
        let live = sv(&["agent-yes", "codex", "exec", "review", "--uncommitted"]);
        assert_eq!(
            launch_flags_from_argv(&live, "codex", None).native,
            sv(&["exec", "review", "--uncommitted"])
        );
        // Global flags that led `exec` follow the `exec review` pair.
        let led = sv(&["agent-yes", "codex", "--model", "m", "exec", "review"]);
        assert_eq!(
            launch_flags_from_argv(&led, "codex", None).native,
            sv(&["--model", "m", "exec", "review"])
        );
        let expected = sv(&["--cli=codex", "exec", "review", "--uncommitted"]);
        let argv = build_restart_argv_opts(
            "codex",
            Some(&live),
            None,
            &sv(&["resume", "--last"]),
            &[],
            false,
            false,
        );
        assert_eq!(argv, expected);
        // A fresh restart keeps the explicit instructions it was given.
        let fresh = build_restart_argv_opts(
            "codex",
            Some(&live),
            Some("hi"),
            &sv(&["hi"]),
            &[],
            true,
            false,
        );
        assert_eq!(
            fresh,
            sv(&["--cli=codex", "exec", "review", "--uncommitted", "hi"])
        );
        // A literal `review` after `exec --` is prompt text, not the subcommand.
        let escaped = sv(&["agent-yes", "codex", "exec", "--", "review"]);
        assert_eq!(
            launch_flags_from_argv(&escaped, "codex", None).native,
            sv(&["exec"])
        );
    }

    #[test]
    fn exec_review_keeps_parent_options_in_front_and_fresh_instructions() {
        let with_opts = sv(&[
            "agent-yes",
            "codex",
            "exec",
            "--json",
            "review",
            "--uncommitted",
        ]);
        assert_eq!(
            launch_flags_from_argv(&with_opts, "codex", None).native,
            sv(&["exec", "--json", "review", "--uncommitted"])
        );
        let argv = build_restart_argv_opts(
            "codex",
            Some(&with_opts),
            None,
            &sv(&["resume", "--last"]),
            &sv(&["resume", "--last"]),
            false,
            false,
        );
        assert_eq!(
            argv,
            sv(&["--cli=codex", "exec", "--json", "review", "--uncommitted"])
        );
        // A flag VALUE `review` is not the subcommand; instructions repeating the word are prompt.
        assert_eq!(
            launch_flags_from_argv(
                &sv(&["agent-yes", "codex", "exec", "--model", "review"]),
                "codex",
                None
            )
            .native,
            sv(&["exec", "--model", "review"])
        );
        assert_eq!(
            launch_flags_from_argv(
                &sv(&["agent-yes", "codex", "exec", "review", "review", "it"]),
                "codex",
                None
            )
            .native,
            sv(&["exec", "review"])
        );
        // Fresh keeps the instructions (escaped when dash-leading); a plain restart carries none.
        let live = sv(&[
            "agent-yes",
            "codex",
            "exec",
            "--json",
            "review",
            "--uncommitted",
            "be strict",
        ]);
        let fresh = build_restart_argv_opts(
            "codex",
            Some(&live),
            Some("be strict"),
            &sv(&["be strict"]),
            &[],
            true,
            false,
        );
        assert_eq!(
            fresh,
            sv(&[
                "--cli=codex",
                "exec",
                "--json",
                "review",
                "--uncommitted",
                "be strict"
            ])
        );
        let dashed = build_restart_argv_opts(
            "codex",
            Some(&live),
            Some("-x"),
            &sv(&["-x"]),
            &[],
            true,
            false,
        );
        assert_eq!(dashed[dashed.len() - 2..], ["--", "-x"]);
        let plain = build_restart_argv_opts(
            "codex",
            Some(&live),
            Some("be strict"),
            &sv(&["resume", "--last"]),
            &sv(&["resume", "--last"]),
            false,
            false,
        );
        assert_eq!(
            plain,
            sv(&["--cli=codex", "exec", "--json", "review", "--uncommitted"])
        );
    }

    #[test]
    fn top_level_options_stay_in_front_of_exec_and_app_server_on_restart() {
        let resume = sv(&["resume", "--last"]);
        let exec_live = sv(&["agent-yes", "codex", "--search", "exec", "--json"]);
        assert_eq!(
            build_restart_argv_opts(
                "codex",
                Some(&exec_live),
                None,
                &resume,
                &resume,
                false,
                true
            ),
            sv(&[
                "--cli=codex",
                "--search",
                "exec",
                "--json",
                "resume",
                "--last"
            ])
        );
        let server_live = sv(&[
            "agent-yes",
            "codex",
            "--search",
            "app-server",
            "--listen",
            "stdio://",
        ]);
        assert_eq!(
            build_restart_argv_opts(
                "codex",
                Some(&server_live),
                None,
                &resume,
                &[],
                false,
                false
            ),
            sv(&[
                "--cli=codex",
                "--search",
                "app-server",
                "--listen",
                "stdio://"
            ])
        );
        // `exec`'s own options (after it) stay behind it, ahead of `resume`.
        let both = sv(&[
            "agent-yes",
            "codex",
            "--search",
            "exec",
            "--sandbox",
            "read-only",
        ]);
        assert_eq!(
            build_restart_argv_opts("codex", Some(&both), None, &resume, &resume, false, true),
            sv(&[
                "--cli=codex",
                "--search",
                "exec",
                "--sandbox",
                "read-only",
                "resume",
                "--last"
            ])
        );
        assert_eq!(
            codex_lead_index(&sv(&["--search", "app-server", "--listen", "x"])),
            Some(1)
        );
        assert_eq!(codex_lead_index(&sv(&["--model", "exec"])), None);
    }

    #[test]
    fn short_flags_among_top_level_options_are_spelled_out_on_restart() {
        let resume = sv(&["resume", "--last"]);
        let live = sv(&[
            "agent-yes",
            "codex",
            "-p",
            "prof",
            "-c",
            "k=v",
            "exec",
            "--json",
        ]);
        assert_eq!(
            build_restart_argv_opts("codex", Some(&live), None, &resume, &resume, false, true),
            sv(&[
                "--cli=codex",
                "--profile",
                "prof",
                "--config",
                "k=v",
                "exec",
                "--json",
                "resume",
                "--last"
            ])
        );
        let server = sv(&["agent-yes", "codex", "-p", "prof", "app-server"]);
        assert_eq!(
            build_restart_argv_opts("codex", Some(&server), None, &resume, &[], false, false),
            sv(&["--cli=codex", "--profile", "prof", "app-server"])
        );
        let review = sv(&[
            "agent-yes",
            "codex",
            "-c",
            "k=v",
            "exec",
            "review",
            "--uncommitted",
        ]);
        assert_eq!(
            build_restart_argv_opts("codex", Some(&review), None, &resume, &[], false, false),
            sv(&[
                "--cli=codex",
                "--config",
                "k=v",
                "exec",
                "review",
                "--uncommitted"
            ])
        );
    }

    #[test]
    fn codex_subcommand_index_skips_global_options() {
        assert_eq!(
            codex_subcommand_index(&sv(&["--model", "m", "exec", "--json"])),
            Some(2)
        );
        assert_eq!(codex_subcommand_index(&sv(&["--json", "resume"])), Some(1));
        assert_eq!(codex_subcommand_index(&sv(&["-c=k=v", "exec"])), Some(1));
        assert_eq!(codex_subcommand_index(&sv(&["exec"])), Some(0));
        // `exec` as a flag's value, a prompt word first, or an escaped `--` is not a subcommand.
        assert_eq!(codex_subcommand_index(&sv(&["--model", "exec"])), None);
        assert_eq!(codex_subcommand_index(&sv(&["fix", "exec"])), None);
        assert_eq!(codex_subcommand_index(&sv(&["--", "exec"])), None);
    }

    #[test]
    fn fresh_codex_restart_spells_out_profile_and_config() {
        let live = sv(&[
            "/x/ay",
            "codex",
            "-p",
            "profile-a",
            "-c=k=v",
            "hello",
            "world",
        ]);
        let argv = build_restart_argv(
            "codex",
            Some(&live),
            Some("hello world"),
            &sv(&["hello world"]),
            &[],
            true,
        );
        assert_eq!(
            argv,
            sv(&[
                "--prompt=hello world",
                "codex",
                "--profile",
                "profile-a",
                "--config=k=v"
            ])
        );
    }

    #[test]
    fn codex_exec_restart_keeps_exec_before_resume() {
        let live = sv(&["agent-yes", "codex", "exec", "--json", "--model", "m"]);
        let argv = build_restart_argv_opts(
            "codex",
            Some(&live),
            None,
            &sv(&["resume", "--last"]),
            &sv(&["resume", "--last"]),
            false,
            true,
        );
        assert_eq!(
            argv,
            sv(&[
                "--cli=codex",
                "exec",
                "--json",
                "--model",
                "m",
                "resume",
                "--last"
            ])
        );
        // The relaunch argv itself scans back to the same shape (second restart).
        let mut again = vec!["agent-yes".to_string()];
        again.extend(argv);
        let flags = launch_flags_from_argv_opts(&again, "codex", None, true);
        assert_eq!(flags.native, sv(&["exec", "--json", "--model", "m"]));
    }

    #[test]
    fn claude_short_resume_flag_is_stripped_but_wrapper_robust_is_kept() {
        let live = sv(&[
            "agent-yes",
            "claude",
            "-r",
            "old-session-id",
            "--model",
            "m",
        ]);
        let normal = build_restart_argv_opts(
            "claude",
            Some(&live),
            None,
            &sv(&["--continue"]),
            &[],
            false,
            false,
        );
        assert!(
            !normal.contains(&"old-session-id".to_string()),
            "{normal:?}"
        );
        assert!(!normal.contains(&"-r".to_string()), "{normal:?}");
        assert!(normal.contains(&"--model".to_string()), "{normal:?}");
        let fresh = build_restart_argv_opts(
            "claude",
            Some(&live),
            Some("p"),
            &sv(&["do it"]),
            &[],
            true,
            false,
        );
        assert!(!fresh.contains(&"old-session-id".to_string()), "{fresh:?}");
        assert!(!fresh.contains(&"-r".to_string()), "{fresh:?}");
        let eq = sv(&["agent-yes", "claude", "-r=old-id"]);
        let argv = build_restart_argv_opts(
            "claude",
            Some(&eq),
            None,
            &sv(&["--continue"]),
            &[],
            false,
            false,
        );
        assert!(!argv.contains(&"-r=old-id".to_string()), "{argv:?}");
        let robust = sv(&["agent-yes", "-r", "claude", "-r", "old-session-id"]);
        let argv = build_restart_argv_opts(
            "claude",
            Some(&robust),
            None,
            &sv(&["--continue"]),
            &[],
            false,
            false,
        );
        assert!(argv.contains(&"-r".to_string()), "{argv:?}");
        assert!(!argv.contains(&"old-session-id".to_string()), "{argv:?}");
    }

    #[test]
    fn native_mode_starts_at_the_first_native_flag_after_cli_flag() {
        let live = sv(&[
            "agent-yes",
            "--cli=codex",
            "--model",
            "example",
            "-c",
            "model_reasoning_effort=high",
        ]);
        let flags = launch_flags_from_argv_opts(&live, "codex", None, false);
        assert_eq!(
            flags.native,
            sv(&["--model", "example", "-c", "model_reasoning_effort=high"])
        );
        assert!(flags.wrapper.is_empty(), "{:?}", flags.wrapper);
    }

    #[test]
    fn escaped_stream_prompt_text_never_becomes_a_native_flag() {
        let live = sv(&[
            "agent-yes",
            "--stream",
            "claude",
            "--",
            "explain",
            "--model",
            "example",
        ]);
        let flags = launch_flags_from_argv_opts(&live, "claude", None, false);
        assert!(flags.native.is_empty(), "{:?}", flags.native);
        // Prompt-only `--output-format stream-json` text does not imply a stream either.
        let text = sv(&[
            "agent-yes",
            "claude",
            "--",
            "--output-format",
            "stream-json",
        ]);
        let flags = launch_flags_from_argv_opts(&text, "claude", None, false);
        assert!(flags.native.is_empty(), "{:?}", flags.native);
        // The Rust handoff form still carries native flags after `--`.
        let handoff = sv(&[
            "agent-yes",
            "--cli=claude",
            "--stream",
            "--",
            "--model",
            "m",
        ]);
        let flags = launch_flags_from_argv_opts(&handoff, "claude", None, false);
        assert_eq!(flags.native, sv(&["--model", "m"]));
    }

    #[test]
    fn claude_session_id_flag_is_stripped_in_both_spellings() {
        for live in [
            sv(&[
                "agent-yes",
                "claude",
                "--session-id",
                "0000-old",
                "--model",
                "m",
            ]),
            sv(&[
                "agent-yes",
                "claude",
                "--session-id=0000-old",
                "--model",
                "m",
            ]),
        ] {
            let normal = build_restart_argv_opts(
                "claude",
                Some(&live),
                None,
                &sv(&["--continue"]),
                &[],
                false,
                false,
            );
            assert!(!normal.iter().any(|a| a.contains("0000-old")), "{normal:?}");
            assert!(!normal.contains(&"--session-id".to_string()), "{normal:?}");
            assert!(normal.contains(&"--model".to_string()), "{normal:?}");
            let fresh = build_restart_argv_opts(
                "claude",
                Some(&live),
                Some("p"),
                &sv(&["do it"]),
                &[],
                true,
                false,
            );
            assert!(!fresh.iter().any(|a| a.contains("0000-old")), "{fresh:?}");
            assert!(!fresh.contains(&"--session-id".to_string()), "{fresh:?}");
        }
    }

    #[test]
    fn claude_boolean_flag_does_not_swallow_the_prompt_outside_stream_mode() {
        let live = sv(&[
            "agent-yes",
            "claude",
            "--dangerously-skip-permissions",
            "implement the change",
        ]);
        let argv = build_restart_argv_opts(
            "claude",
            Some(&live),
            Some("implement the change"),
            &sv(&["--continue"]),
            &[],
            false,
            false,
        );
        assert!(
            argv.contains(&"--dangerously-skip-permissions".to_string()),
            "{argv:?}"
        );
        assert!(
            !argv.contains(&"implement the change".to_string()),
            "{argv:?}"
        );
    }

    #[test]
    fn exec_options_stay_in_front_of_resume_on_restart() {
        let live = sv(&[
            "agent-yes",
            "codex",
            "exec",
            "--sandbox",
            "workspace-write",
            "--json",
        ]);
        let argv = build_restart_argv_opts(
            "codex",
            Some(&live),
            None,
            &sv(&["resume", "--last"]),
            &sv(&["resume", "--last"]),
            false,
            true,
        );
        assert_eq!(
            argv,
            sv(&[
                "--cli=codex",
                "exec",
                "--sandbox",
                "workspace-write",
                "--json",
                "resume",
                "--last"
            ])
        );
    }

    #[test]
    fn codex_boolean_flag_does_not_swallow_the_prompt() {
        let live = sv(&["agent-yes", "codex", "exec", "--json", "review the changes"]);
        let argv = build_restart_argv_opts(
            "codex",
            Some(&live),
            Some("review the changes"),
            &sv(&["resume", "--last"]),
            &sv(&["resume", "--last"]),
            false,
            true,
        );
        assert_eq!(
            argv,
            sv(&["--cli=codex", "exec", "--json", "resume", "--last"])
        );
    }

    #[test]
    fn fresh_codex_restart_keeps_resume_and_exec_as_literal_prompt() {
        for word in ["resume", "exec"] {
            let live = sv(&["agent-yes", "--cli=codex", "--", word]);
            let argv = build_restart_argv_opts(
                "codex",
                Some(&live),
                Some(word),
                &sv(&[word]),
                &[],
                true,
                false,
            );
            assert_eq!(argv, sv(&["--cli=codex", "--prompt", word]), "{word}");
        }
    }

    #[test]
    fn control_code_maps_named_and_raw_keys() {
        assert_eq!(control_code_from_name("enter").unwrap(), "\r");
        assert_eq!(control_code_from_name("cr").unwrap(), "\r");
        assert_eq!(control_code_from_name("alt-m").unwrap(), "\x1bm");
        assert_eq!(control_code_from_name("ctrl-x-ctrl-s").unwrap(), "\x18\x13");
        assert_eq!(control_code_from_name("ctrl+x+ctrl+s").unwrap(), "\x18\x13");
        assert_eq!(control_code_from_name("ctrl-x ctrl-s").unwrap(), "\x18\x13");
        assert_eq!(control_code_from_name("ctrl+x ctrl+s").unwrap(), "\x18\x13");
        assert_eq!(control_code_from_name("ctrl-x").unwrap(), "\x18");
        assert_eq!(control_code_from_name("ctrl-s").unwrap(), "\x13");
        assert_eq!(control_code_from_name("esc").unwrap(), "\x1b");
        assert_eq!(control_code_from_name("ctrl-c").unwrap(), "\x03");
        assert_eq!(control_code_from_name("up").unwrap(), "\x1b[A");
        assert_eq!(control_code_from_name("down").unwrap(), "\x1b[B");
        assert_eq!(control_code_from_name("right").unwrap(), "\x1b[C");
        assert_eq!(control_code_from_name("left").unwrap(), "\x1b[D");
        assert_eq!(control_code_from_name("tab").unwrap(), "\t");
        assert_eq!(control_code_from_name("space").unwrap(), " ");
        assert_eq!(control_code_from_name("backspace").unwrap(), "\x7f");
        assert_eq!(control_code_from_name("delete").unwrap(), "\x1b[3~");
        assert_eq!(control_code_from_name("raw:0x1b").unwrap(), "\x1b");
        assert_eq!(control_code_from_name("none").unwrap(), "");
        assert!(control_code_from_name("bogus-key").is_err());
    }

    #[test]
    fn parse_etime_handles_posix_formats() {
        assert_eq!(parse_etime("00:42"), Some(42));
        assert_eq!(parse_etime("05:10"), Some(310));
        assert_eq!(parse_etime("02:03:04"), Some(2 * 3600 + 3 * 60 + 4));
        assert_eq!(parse_etime("3-01:02:03"), Some(3 * 86400 + 3600 + 120 + 3));
        assert_eq!(parse_etime("bad"), None);
    }

    #[test]
    fn pid_ownership_detects_reused_vs_ours() {
        let now = 1_000_000_000;
        let started_10_min_ago = now - 600_000;
        assert_eq!(
            pid_ownership_verdict(Some(605), started_10_min_ago, now),
            PidOwnership::Ours
        );
        // Process only 5 seconds old while record is 10 minutes old => reused.
        assert_eq!(
            pid_ownership_verdict(Some(5), started_10_min_ago, now),
            PidOwnership::Reused
        );
        assert_eq!(
            pid_ownership_verdict(None, started_10_min_ago, now),
            PidOwnership::Unknown
        );
    }

    #[test]
    fn kill_refusal_protects_caller_and_pgid() {
        assert!(kill_refusal(100, Some(99), Some(50), &[100, 90], Some(20)).is_some());
        assert!(kill_refusal(101, Some(90), Some(50), &[100, 90], Some(20)).is_some());
        assert!(kill_refusal(101, Some(99), Some(20), &[100, 90], Some(20)).is_some());
        assert!(kill_refusal(101, Some(99), Some(50), &[100, 90], Some(20)).is_none());
    }

    #[test]
    fn send_unknown_flag_guard_matches_agents_md() {
        let err = validate_send_args(&sv(&["99999", "--body-file", "/tmp/x"])).unwrap_err();
        assert_eq!(err, "Unknown arguments: body-file, bodyFile");

        let err2 = validate_send_args(&sv(&["99999", "--bogus"])).unwrap_err();
        assert_eq!(err2, "Unknown argument: bogus");

        assert_eq!(validate_send_args(&sv(&["--help"])), Ok(true));
        assert_eq!(
            validate_send_args(&sv(&["1234", "hello", "--force"])),
            Ok(false)
        );
        assert_eq!(
            validate_send_args(&sv(&["1234", "hello", "--no-wait", "--raw"])),
            Ok(false)
        );
        assert!(validate_send_args(&sv(&["1234", "msg", "--stdin"])).is_err());
        assert!(validate_send_args(&sv(&["1234", "msg", "--lines"])).is_err());
        assert!(validate_send_args(&sv(&["1234", "msg", "--remark", "x", "--raw"])).is_err());
        assert_eq!(
            validate_send_args(&sv(&["1234", "--stdin", "--lines", "--source", "stdin"])),
            Ok(false)
        );
        assert!(validate_send_args(&sv(&["1234", "msg", "--source", ""])).is_err());
        assert!(validate_send_args(&sv(&["1234", "msg", "--source", "stdin", "--raw"])).is_err());
    }

    #[test]
    fn resolve_resume_args_precedence() {
        let restore = sv(&["--continue"]);
        let p1 = resolve_resume_args(Some(&restore), false, Some("hello"));
        assert_eq!(p1.args, sv(&["--continue"]));
        assert_eq!(p1.kind, "restore");

        let p2 = resolve_resume_args(Some(&restore), true, Some("hello"));
        assert_eq!(p2.args, sv(&["hello"]));
        assert_eq!(p2.kind, "fresh");

        let p3 = resolve_resume_args(None, false, None);
        assert_eq!(p3.args, sv(&["--continue"]));
    }

    #[test]
    fn sender_label_and_party_matches() {
        let party = MailParty {
            pid: 42,
            cli: "claude".into(),
            cwd: "/tmp/demo".into(),
            agent_id: Some("abcdef123456".into()),
        };
        let legacy = MailParty {
            pid: 42,
            cli: "claude".into(),
            cwd: "/tmp/demo".into(),
            agent_id: None,
        };
        assert!(party_matches(Some(&party), Some("abcdef123456"), None));
        assert!(party_matches(Some(&party), None, Some(42)));
        assert!(!party_matches(Some(&party), Some("other"), Some(42)));
        assert!(party_matches(Some(&legacy), Some("other"), Some(42)));
        assert!(!party_matches(Some(&party), Some("other"), Some(99)));
        assert!(!party_matches(None, Some("abcdef123456"), Some(42)));

        let rec = MessageRecord {
            at: 1000,
            nonce: None,
            from: Some(party.clone()),
            origin: None,
            from_via: Some("env-uncorroborated".into()),
            sender_observed: None,
            to: party,
            kind: None,
            body: "hi".into(),
            code: None,
            confirmed: Some(true),
            submission: None,
            wrapped: false,
            remote: None,
        };
        assert_eq!(sender_label(&rec), "claude #42 (UNCORROBORATED)");
    }

    #[test]
    fn help_and_dispatch_exit_codes() {
        assert_eq!(
            dispatch(&sv(&["stop", "--help"])),
            Some(CliOutcome::Exit(0))
        );
        assert_eq!(
            dispatch(&sv(&["exit", "--help"])),
            Some(CliOutcome::Exit(0))
        );
        assert_eq!(
            dispatch(&sv(&["kill", "--help"])),
            Some(CliOutcome::Exit(0))
        );
        assert_eq!(
            dispatch(&sv(&["restart", "--help"])),
            Some(CliOutcome::Exit(0))
        );
        assert_eq!(
            dispatch(&sv(&["msgs", "--help"])),
            Some(CliOutcome::Exit(0))
        );
        assert_eq!(dispatch(&sv(&["key", "--help"])), Some(CliOutcome::Exit(0)));
        assert_eq!(
            dispatch(&sv(&["submit", "--help"])),
            Some(CliOutcome::Exit(0))
        );
        assert_eq!(
            dispatch(&sv(&["send", "--help"])),
            Some(CliOutcome::HandBack)
        );
        assert_eq!(
            dispatch(&sv(&["send", "99999", "--body-file", "/tmp/x"])),
            Some(CliOutcome::HandBack)
        );
        assert_eq!(
            dispatch(&sv(&["send", "99999", "hello"])),
            Some(CliOutcome::HandBack)
        );
        assert_eq!(dispatch(&sv(&["submit"])), Some(CliOutcome::Exit(1)));
        assert_eq!(
            dispatch(&sv(&["submit", "1234"])),
            Some(CliOutcome::HandBack)
        );
        assert_eq!(
            dispatch(&sv(&["kill", "not-a-pid"])),
            Some(CliOutcome::Exit(1))
        );
        assert_eq!(
            dispatch(&sv(&["kill", "1234", "--bogus"])),
            Some(CliOutcome::HandBack)
        );
        assert_eq!(dispatch(&sv(&["unknown-cmd"])), None);
    }

    #[test]
    fn a_free_lock_is_taken_once_and_released_on_drop() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("locks").join("ipc-1111.lock");
        let held = try_lock_dir(path.clone()).expect("free");
        assert!(path.is_dir());
        assert!(try_lock_dir(path.clone()).is_none(), "already held");
        drop(held);
        assert!(!path.exists());
        assert!(try_lock_dir(path.clone()).is_some());
        fs::write(&path, "blocked").unwrap();
        assert!(try_lock_dir(path.join("lock")).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn stop_and_key_write_to_live_fifo_and_stop_retires_dead_pid() {
        use std::io::Read;

        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let prev = std::env::var_os("AGENT_YES_HOME");
        std::env::set_var("AGENT_YES_HOME", dir.path());

        // 1. Dead pid: `ay stop` marks it exited without touching a FIFO.
        let dead_pid = 999_991u32;
        let store = PidStore::new();
        store.register_with_fifo(
            dead_pid,
            "claude",
            Some("demo"),
            dir.path().to_str().unwrap(),
            None,
            None,
        );
        assert_eq!(
            dispatch(&sv(&["stop", "999991"])),
            Some(CliOutcome::Exit(0))
        );
        let recs = store.read_all().unwrap();
        let dead_rec = recs.iter().rev().find(|r| r.pid == dead_pid).unwrap();
        assert_eq!(dead_rec.status, "exited");
        assert_eq!(dead_rec.exit_reason.as_deref(), Some("already-stopped"));

        // 2. Live pid (use our own pid) with a real FIFO: `ay key --force` writes bytes.
        let live_pid = std::process::id();
        let fifo = dir.path().join("fifo").join(format!("{live_pid}.stdin"));
        crate::fifo::create_fifo(&fifo).unwrap();
        let mut reader = crate::fifo::open_for_reading(&fifo).unwrap();
        store.register_with_fifo(
            live_pid,
            "claude",
            Some("live-demo"),
            dir.path().to_str().unwrap(),
            None,
            Some(fifo.to_str().unwrap()),
        );
        assert_eq!(
            dispatch(&sv(&[
                "key",
                &live_pid.to_string(),
                "down",
                "enter",
                "--pace",
                "0",
                "--force"
            ])),
            Some(CliOutcome::Exit(0))
        );
        let mut buf = [0u8; 32];
        let n = reader.read(&mut buf).unwrap();
        assert_eq!(&buf[..n], b"\x1b[B\r");

        // 3. `ay msgs` reads the recorded key event cleanly.
        assert_eq!(
            dispatch(&sv(&["msgs", &live_pid.to_string(), "--json"])),
            Some(CliOutcome::Exit(0))
        );

        // 4. `ay exit` writes graceful `/exit` + `\r` and records a note.
        assert_eq!(
            dispatch(&sv(&["exit", &live_pid.to_string(), "done testing"])),
            Some(CliOutcome::Exit(0))
        );
        let mut buf2 = [0u8; 32];
        let n2 = reader.read(&mut buf2).unwrap();
        assert_eq!(&buf2[..n2], b"/exit\r");

        match prev {
            Some(v) => std::env::set_var("AGENT_YES_HOME", v),
            None => std::env::remove_var("AGENT_YES_HOME"),
        }
    }

    #[test]
    fn restart_launch_flags_and_prompt_stripping_parity() {
        // Explicit, inline, and short prompt flags
        for argv in [
            sv(&["/x/agent-yes", "--cli=claude", "--prompt", "hello"]),
            sv(&["/x/agent-yes", "--cli=claude", "-p", "hello"]),
            sv(&["/x/agent-yes", "--cli=claude", "--prompt=hello"]),
            sv(&["/x/agent-yes", "--cli=claude", "-p=hello"]),
        ] {
            assert_eq!(
                build_restart_argv(
                    "claude",
                    Some(&argv),
                    Some("hello"),
                    &sv(&["--continue"]),
                    &sv(&["--continue"]),
                    false,
                ),
                sv(&["--cli=claude", "--continue"])
            );
        }

        // Multiword positional prompts before and after `--`, and boolean wrapper flags
        assert_eq!(
            build_restart_argv(
                "claude",
                Some(&sv(&["/x/agent-yes", "--cli=claude", "hello", "world"])),
                Some("hello world"),
                &sv(&["--continue"]),
                &sv(&["--continue"]),
                false,
            ),
            sv(&["--cli=claude", "--continue"])
        );
        assert_eq!(
            build_restart_argv(
                "claude",
                Some(&sv(&[
                    "/x/agent-yes",
                    "--cli=claude",
                    "-y",
                    "hello",
                    "world"
                ])),
                Some("hello world"),
                &sv(&["--continue"]),
                &sv(&["--continue"]),
                false,
            ),
            sv(&["--cli=claude", "-y", "--continue"])
        );
        assert_eq!(
            build_restart_argv(
                "claude",
                Some(&sv(&[
                    "/x/agent-yes",
                    "--cli=claude",
                    "--",
                    "hello",
                    "world"
                ])),
                Some("hello world"),
                &sv(&["--continue"]),
                &sv(&["--continue"]),
                false,
            ),
            sv(&["--cli=claude", "--continue"])
        );

        // Preserve genuine flag values even when equal to prompt
        assert_eq!(
            build_restart_argv(
                "claude",
                Some(&sv(&[
                    "/x/agent-yes",
                    "--cli=claude",
                    "--model",
                    "hello",
                    "--prompt",
                    "hello"
                ])),
                Some("hello"),
                &sv(&["--continue"]),
                &sv(&["--continue"]),
                false,
            ),
            sv(&["--continue", "claude", "--model", "hello"])
        );
        assert_eq!(
            build_restart_argv(
                "claude",
                Some(&sv(&[
                    "/x/agent-yes",
                    "--cli=claude",
                    "--model",
                    "hello",
                    "hello"
                ])),
                Some("hello"),
                &sv(&["--continue"]),
                &sv(&["--continue"]),
                false,
            ),
            sv(&["--continue", "claude", "--model", "hello"])
        );

        // Passthrough flags + printed resume replacement + --fresh replay
        assert_eq!(
            build_restart_argv(
                "alpha",
                Some(&sv(&[
                    "/x/agent-yes",
                    "--cli=alpha",
                    "--",
                    "--settings",
                    "{}",
                    "--resume",
                    "old"
                ])),
                None,
                &sv(&["--resume", "new"]),
                &[],
                false,
            ),
            sv(&["--cli=alpha", "--resume", "new"])
        );
        assert_eq!(
            build_restart_argv(
                "claude",
                Some(&sv(&[
                    "/x/agent-yes",
                    "--cli=claude",
                    "--",
                    "--settings",
                    "{}",
                    "hello",
                    "world"
                ])),
                Some("hello world"),
                &sv(&["hello world"]),
                &sv(&["--continue"]),
                true,
            ),
            sv(&["--cli=claude", "--prompt", "hello world"])
        );
        assert_eq!(
            build_restart_argv(
                "claude",
                Some(&sv(&[
                    "/x/agent-yes",
                    "--cli=claude",
                    "--model",
                    "m-low",
                    "--prompt",
                    "hello world"
                ])),
                Some("hello world"),
                &sv(&["hello world"]),
                &sv(&["--continue"]),
                true,
            ),
            sv(&["--prompt=hello world", "claude", "--model", "m-low"])
        );

        // Wrapper `-c` alias is stripped on both normal and --fresh restarts
        assert_eq!(
            build_restart_argv(
                "claude",
                Some(&sv(&["/x/ay", "-c", "claude"])),
                None,
                &sv(&["--continue"]),
                &sv(&["--continue"]),
                false,
            ),
            sv(&["--cli=claude", "--continue"])
        );
        assert_eq!(
            build_restart_argv(
                "claude",
                Some(&sv(&["/x/ay", "-c", "claude"])),
                Some("hello"),
                &sv(&["hello"]),
                &sv(&["--continue"]),
                true,
            ),
            sv(&["--cli=claude", "--prompt", "hello"])
        );

        // Every option after the first native flag is native (not pulled back into the wrapper).
        assert_eq!(
            launch_flags_from_argv(
                &sv(&[
                    "/x/agent-yes",
                    "--cli=claude",
                    "--model",
                    "opus",
                    "--verbose"
                ]),
                "claude",
                None,
            ),
            LaunchFlags {
                wrapper: vec![],
                native: sv(&["--model", "opus", "--verbose"]),
                passthrough: vec![],
            }
        );
        assert_eq!(
            launch_flags_from_argv(
                &sv(&[
                    "/x/agent-yes",
                    "--cli=codex",
                    "--model",
                    "x",
                    "-p=profile-a",
                    "-c=model=example"
                ]),
                "codex",
                None,
            ),
            LaunchFlags {
                wrapper: vec![],
                native: sv(&["--model", "x", "-p=profile-a", "-c=model=example"]),
                passthrough: vec![],
            }
        );
        // Native CLI flags after positional CLI stay in passthrough, and Codex
        // `resume --last` is NOT mistaken for a fresh prompt
        assert_eq!(
            launch_flags_from_argv(
                &sv(&["/x/ay", "codex", "-p", "profile-a", "hello", "world"]),
                "codex",
                Some("hello world"),
            ),
            LaunchFlags {
                wrapper: vec![],
                native: sv(&["-p", "profile-a"]),
                passthrough: vec![],
            }
        );
        assert_eq!(
            build_restart_argv(
                "codex",
                Some(&sv(&[
                    "/x/ay",
                    "codex",
                    "-p",
                    "profile-a",
                    "hello",
                    "world"
                ])),
                Some("hello world"),
                &sv(&["resume", "--last"]),
                &sv(&["resume", "--last"]),
                false,
            ),
            sv(&["--cli=codex", "resume", "--last", "-p", "profile-a"])
        );
        assert_eq!(
            build_restart_argv(
                "codex",
                Some(&sv(&[
                    "/x/ay",
                    "-y",
                    "codex",
                    "-p",
                    "profile-a",
                    "hello",
                    "world"
                ])),
                Some("hello world"),
                &sv(&["resume", "--last"]),
                &sv(&["resume", "--last"]),
                false,
            ),
            sv(&["--cli=codex", "-y", "resume", "--last", "-p", "profile-a"])
        );
        assert_eq!(
            build_restart_argv(
                "codex",
                Some(&sv(&[
                    "/x/ay",
                    "-y",
                    "codex",
                    "-p",
                    "profile-a",
                    "hello",
                    "world"
                ])),
                Some("hello world"),
                &sv(&["hello world"]),
                &sv(&["resume", "--last"]),
                true,
            ),
            sv(&[
                "--prompt=hello world",
                "-y",
                "codex",
                "--profile",
                "profile-a"
            ])
        );

        // Two successive restarts keep native flags (`resume` is the native boundary)
        let resume = sv(&["resume", "--last"]);
        let first = build_restart_argv(
            "codex",
            Some(&sv(&["/x/ay", "-y", "codex", "-p", "profile-a", "hi"])),
            Some("hi"),
            &resume,
            &resume,
            false,
        );
        assert_eq!(
            first,
            sv(&["--cli=codex", "-y", "resume", "--last", "-p", "profile-a"])
        );
        let mut live = vec!["/x/agent-yes".to_string()];
        live.extend(first.clone());
        assert_eq!(
            build_restart_argv("codex", Some(&live), Some("hi"), &resume, &resume, false),
            first
        );

        // Fresh prompt text is not resume flags, and a dash prompt from several
        // sources (--prompt plus after `--`) is replayed once, never as native flags
        assert_eq!(
            build_restart_argv(
                "claude",
                Some(&sv(&[
                    "/x/ay", "claude", "--model", "example", "--", "--model"
                ])),
                Some("--model"),
                &sv(&["--model"]),
                &sv(&["--continue"]),
                true,
            ),
            sv(&["--prompt=--model", "claude", "--model", "example"])
        );
        assert_eq!(
            build_restart_argv(
                "claude",
                Some(&sv(&[
                    "/x/ay", "--prompt", "explain", "claude", "--", "--model", "example"
                ])),
                Some("explain --model example"),
                &sv(&["--continue"]),
                &sv(&["--continue"]),
                false,
            ),
            sv(&["--cli=claude", "--continue"])
        );

        // --stream: flags after the wrapper `--` are native; booleans don't eat the prompt
        assert_eq!(
            build_restart_argv(
                "claude",
                Some(&sv(&[
                    "/x/ay",
                    "--cli=claude",
                    "--stream",
                    "--",
                    "--model",
                    "model-a"
                ])),
                None,
                &sv(&["--continue"]),
                &sv(&["--continue"]),
                false,
            ),
            sv(&["--stream", "--continue", "claude", "--model", "model-a"])
        );
        let stream_verbose = sv(&["/x/ay", "--stream", "claude", "--verbose", "run the task"]);
        assert_eq!(
            build_restart_argv(
                "claude",
                Some(&stream_verbose),
                Some("run the task"),
                &sv(&["--continue"]),
                &sv(&["--continue"]),
                false,
            ),
            sv(&["--stream", "--continue", "claude", "--verbose"])
        );
        assert_eq!(
            build_restart_argv(
                "claude",
                Some(&stream_verbose),
                Some("run the task"),
                &sv(&["run the task"]),
                &sv(&["--continue"]),
                true,
            ),
            sv(&["--prompt=run the task", "--stream", "claude", "--verbose"])
        );

        // Implicit stream-json and recorded stream launches keep native args after `--`
        assert_eq!(
            build_restart_argv(
                "claude",
                Some(&sv(&[
                    "/x/agent-yes",
                    "--cli=claude",
                    "--",
                    "--output-format",
                    "stream-json",
                    "--verbose"
                ])),
                None,
                &sv(&["--continue"]),
                &sv(&["--continue"]),
                false,
            ),
            sv(&[
                "--continue",
                "claude",
                "--output-format",
                "stream-json",
                "--verbose"
            ])
        );
        assert_eq!(
            build_restart_argv_opts(
                "claude",
                Some(&sv(&[
                    "/x/agent-yes",
                    "--cli=claude",
                    "--",
                    "--model",
                    "model-a"
                ])),
                None,
                &sv(&["--continue"]),
                &sv(&["--continue"]),
                false,
                true,
            ),
            sv(&["--continue", "claude", "--model", "model-a"])
        );

        // Codex `-c key=val` stays native; Claude native `-c` is stripped;
        // CLI-bound launcher flags become native
        assert_eq!(
            build_restart_argv(
                "codex",
                Some(&sv(&["/x/ay", "codex", "-p", "profile-a", "-c", "foo=bar"])),
                None,
                &resume,
                &resume,
                false,
            ),
            sv(&[
                "--cli=codex",
                "resume",
                "--last",
                "-p",
                "profile-a",
                "-c",
                "foo=bar"
            ])
        );
        assert_eq!(
            build_restart_argv(
                "claude",
                Some(&sv(&["/x/ay", "claude", "-c", "--model", "m"])),
                None,
                &sv(&["--continue"]),
                &sv(&["--continue"]),
                false,
            ),
            sv(&["--continue", "claude", "--model", "m"])
        );
        assert_eq!(
            build_restart_argv(
                "claude",
                Some(&sv(&["/x/cy", "--model", "m", "--", "hello"])),
                Some("hello"),
                &sv(&["--continue"]),
                &sv(&["--continue"]),
                false,
            ),
            sv(&["--continue", "claude", "--model", "m"])
        );

        // Explicit boolean values stay paired with their wrapper flag
        assert_eq!(
            build_restart_argv(
                "claude",
                Some(&sv(&["/x/ay", "--yes", "false", "claude"])),
                None,
                &sv(&["--continue"]),
                &sv(&["--continue"]),
                false,
            ),
            sv(&["--cli=claude", "--yes", "false", "--continue"])
        );
        // Recovered model flags replay after the CLI selector, not among wrapper flags
        assert_eq!(
            build_restart_argv(
                "claude",
                Some(&sv(&["agent-yes", "--cli=claude", "--model", "m"])),
                None,
                &sv(&["--continue"]),
                &sv(&["--continue"]),
                false,
            ),
            sv(&["--continue", "claude", "--model", "m"])
        );

        // parse_environ and restart_launch_env
        let parsed = parse_environ("A=1\0B=x=y\0\0NOEQ\0");
        assert_eq!(parsed.get("A").map(String::as_str), Some("1"));
        assert_eq!(parsed.get("B").map(String::as_str), Some("x=y"));
        assert_eq!(parsed.len(), 2);

        let rec = PidRecord {
            mode: None,
            pid: 1111,
            cli: "claude".to_string(),
            prompt: None,
            cwd: "/repo/alpha".to_string(),
            log_file: None,
            fifo_file: None,
            status: "active".to_string(),
            unresponsive: false,
            exit_code: None,
            exit_reason: None,
            started_at: 1000,
            wrapper_pid: Some(1111),
            parent_pid: Some(2222),
            agent_id: Some("id-1".to_string()),
            title: None,
            permissions: None,
            codex_profile: None,
            quota_wait: None,
        };
        let live_env = HashMap::from([
            ("PATH".to_string(), "/shim:/usr/bin".to_string()),
            (
                "MODEL_BASE_URL".to_string(),
                "http://127.0.0.1:1111".to_string(),
            ),
            ("AGENT_YES_PID".to_string(), "1111".to_string()),
        ]);
        let caller_env = HashMap::from([
            ("PATH".to_string(), "/usr/bin".to_string()),
            ("CALLER_SESSION_ID".to_string(), "s-1".to_string()),
        ]);
        let out = restart_launch_env(Some(&live_env), &caller_env, &rec, |p| p == 2222);
        assert_eq!(out.get("PATH").map(String::as_str), Some("/shim:/usr/bin"));
        assert_eq!(
            out.get("MODEL_BASE_URL").map(String::as_str),
            Some("http://127.0.0.1:1111")
        );
        assert_eq!(out.get("AGENT_YES_PID").map(String::as_str), Some("2222"));
        assert_eq!(
            out.get("AGENT_YES_AGENT_ID").map(String::as_str),
            Some("id-1")
        );
        assert!(!out.contains_key("CALLER_SESSION_ID"));
    }

    #[test]
    fn native_resume_follows_the_positional_cli_selector() {
        // Wrapper flag first, then the selector, then the CLI's own resume + flags.
        assert_eq!(
            build_restart_argv(
                "claude",
                Some(&sv(&["/x/ay", "claude", "--model", "m"])),
                None,
                &sv(&["--continue", "--resume", "abc"]),
                &[],
                false,
            ),
            sv(&["--continue", "claude", "--resume", "abc", "--model", "m"])
        );
        let (wrapper, native) = split_resume_args(&sv(&["--continue", "--resume=abc"]));
        assert_eq!(
            (wrapper, native),
            (sv(&["--continue"]), sv(&["--resume=abc"]))
        );
    }

    #[test]
    fn short_r_after_the_first_native_flag_is_claudes_resume_not_robust() {
        let live = sv(&["/x/ay", "--cli=claude", "--model", "m", "-r", "session-id"]);
        let flags = launch_flags_from_argv(&live, "claude", None);
        assert!(flags.wrapper.is_empty(), "{:?}", flags.wrapper);
        assert_eq!(flags.native, sv(&["--model", "m", "-r", "session-id"]));
        assert_eq!(
            build_restart_argv(
                "claude",
                Some(&live),
                None,
                &sv(&["--continue"]),
                &[],
                false
            ),
            sv(&["--continue", "claude", "--model", "m"])
        );
        // Before any native flag it is still the wrapper's --robust.
        let early = launch_flags_from_argv(&sv(&["/x/ay", "--cli=claude", "-r"]), "claude", None);
        assert_eq!(early.wrapper, sv(&["-r"]));
    }
}
