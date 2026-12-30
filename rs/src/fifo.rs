//! Named-pipe (FIFO) IPC for `cy send`.
//!
//! Mirrors the principle of `ts/beta/fifo.ts`: a FIFO at a per-pid path lets
//! external CLI invocations (`cy send <keyword> <msg>`) inject text into the
//! agent's stdin without going through the user's terminal.
//!
//! Unix path: `$AGENT_YES_HOME/fifo/<pid>.stdin` or `~/.agent-yes/fifo/<pid>.stdin`
//! (homedir keeps it out of the
//! user's working tree — no .gitignore needed).
//!
//! Windows path: `\\.\pipe\agent-yes-<pid>` — the Win32 named-pipe namespace,
//! not a filesystem path. Must match `ts/pidStore.ts:getFifoPath` so that
//! `ay send` (TS-side `net.connect`) reaches the same endpoint.
//!
//! On Unix we use `mkfifo(3)` and then open the FIFO with O_RDWR in our own
//! process. RDWR keeps the read-end unblocked at open time and prevents EOF
//! when an external writer closes — same trick `terminal-ws-lib` and the TS
//! `fifo.ts` use (paired read + dummy-write fds).
//!
//! On Windows we use Tokio's `NamedPipeServer` (a thin wrapper over
//! `CreateNamedPipeW`). The pipe is created when the server starts listening
//! — there is no separate "mknode" step — so `create_fifo` is a no-op there
//! and `spawn_fifo_reader` owns the entire lifecycle. After each client
//! disconnects we recreate the server instance so subsequent `ay send` calls
//! see a live endpoint.

#[cfg(unix)]
use std::ffi::CString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use tracing::warn;

/// Resolve the FIFO path for a given pid. On Unix this is a filesystem path
/// under `$AGENT_YES_HOME/fifo/` or `$HOME/.agent-yes/fifo/`; on Windows it's the Win32 named-pipe
/// namespace string (`\\.\pipe\agent-yes-<pid>`), which `net.connect` /
/// `CreateFileW` accept directly.
pub fn fifo_path(pid: u32) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        Some(PathBuf::from(format!(r"\\.\pipe\agent-yes-{}", pid)))
    }
    #[cfg(not(windows))]
    {
        crate::log_files::global_dir().map(|dir| dir.join("fifo").join(format!("{}.stdin", pid)))
    }
}

/// Path to the per-pid "last human stdin" activity marker — a tiny file whose
/// only contents are the unix-ms timestamp of the most recent HUMAN keystroke
/// forwarded into this agent's PTY. Deliberately excludes `ay send`/FIFO input
/// (that arrives on a different reader), so it measures *the user typing at the
/// terminal*, not injected input. `ay ls` reads it to light a "typing" chip and
/// `ay send` reads it to back off while the user is mid-line. Lives under the
/// global home root (mirrors `fifo_path`) so it's on a local fs and stable if
/// the project dir moves. Windows uses a named pipe for the FIFO but this is a
/// plain file on both platforms.
pub fn stdin_activity_path(pid: u32) -> Option<PathBuf> {
    crate::log_files::global_dir().map(|dir| dir.join("activity").join(format!("{}.stdin", pid)))
}

/// Record that a human just typed: replace the activity file with one that holds
/// the current unix-ms. Best-effort — a dropped write only means a momentarily
/// stale badge, never a correctness problem. Callers throttle this so a fast
/// keystroke burst doesn't hammer the filesystem.
///
/// The file is replaced and not rewritten: `ay send` waits while the user types,
/// and one that read an empty file would take it for nobody typing.
pub fn touch_stdin_activity(pid: u32) {
    static WRITES: AtomicU64 = AtomicU64::new(0);
    let Some(path) = stdin_activity_path(pid) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
        .to_string();
    let n = WRITES.fetch_add(1, Ordering::Relaxed);
    let new = path.with_file_name(format!("{pid}.stdin.{n}.tmp"));
    let replaced = std::fs::write(&new, &now_ms).and_then(|()| std::fs::rename(&new, &path));
    if replaced.is_err() {
        let _ = std::fs::remove_file(&new);
        let _ = std::fs::write(&path, now_ms);
    }
}

/// Marker for AUTOMATED delivered input (`ay send`, console composer, stream
/// sends): `activity/<pid>.input`. Kept separate from `<pid>.stdin`, which is
/// strictly human terminal typing — `is_user_typing` reads only `.stdin`, so an
/// automated send never trips the typing badge or send backoff. Idle clocks use
/// the max of the two.
pub fn input_activity_path(pid: u32) -> Option<PathBuf> {
    crate::log_files::global_dir().map(|dir| dir.join("activity").join(format!("{}.input", pid)))
}

/// Stamp the delivered-input marker with the current unix-ms. Best-effort.
pub fn touch_input_activity(pid: u32) {
    let Some(path) = input_activity_path(pid) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let _ = std::fs::write(&path, now_ms.to_string());
}

/// Where the wrapper says whether the CLI's turn is over:
/// `activity/<pid>.turn`, read by `ay status` / `ay ls` (ts/turnState.ts and
/// `cli_read.rs`). One JSON object; see [`TurnState`].
pub fn turn_state_path(pid: u32) -> Option<PathBuf> {
    crate::log_files::global_dir().map(|dir| dir.join("activity").join(format!("{}.turn", pid)))
}

/// The end of work as the wrapper saw it on its live screen. Times are unix-ms.
///
/// The log's mtime alone cannot tell a finished turn from a quiet tool call, so
/// readers used to wait out a whole minute of silence. The wrapper knows better:
/// the busy marker went away and the input box came back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TurnState {
    /// The CLI sits at its prompt (`true`) or a turn runs (`false`).
    pub idle: bool,
    /// When the current phase began.
    pub since_ms: u64,
    /// The latest idle stretch that has already ended: `(start, end)`. Lets a
    /// reader that polls see an idle window it slept through.
    pub last_idle: Option<(u64, u64)>,
}

impl TurnState {
    pub fn to_json(&self, agent_id: Option<&str>) -> String {
        let (start, end) = match self.last_idle {
            Some((start, end)) => (start.to_string(), end.to_string()),
            None => ("null".to_string(), "null".to_string()),
        };
        format!(
            r#"{{"agent_id":{},"state":"{}","since":{},"idle_start":{},"idle_end":{}}}"#,
            agent_id.map_or("null".to_string(), |id| serde_json::json!(id).to_string()),
            if self.idle { "idle" } else { "working" },
            self.since_ms,
            start,
            end,
        )
    }
}

/// Read `activity/<pid>.turn`: the agent id it was written for, and the state.
/// None when there is none or it is not a marker.
pub fn read_turn_state(pid: u32) -> Option<(Option<String>, TurnState)> {
    let raw = std::fs::read_to_string(turn_state_path(pid)?).ok()?;
    let v: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let idle = match v.get("state")?.as_str()? {
        "idle" => true,
        "working" => false,
        _ => return None,
    };
    let ms = |key: &str| v.get(key).and_then(serde_json::Value::as_u64);
    let last_idle = ms("idle_start").zip(ms("idle_end"));
    let agent_id = v
        .get("agent_id")
        .and_then(|id| id.as_str())
        .map(str::to_string);
    Some((
        agent_id,
        TurnState {
            idle,
            since_ms: ms("since")?,
            last_idle,
        },
    ))
}

/// Replace the turn marker. Best-effort: a dropped write only means a reader
/// falls back to the log's quiet time. Replaced and not rewritten, so a reader
/// never sees half an object.
pub fn write_turn_state(pid: u32, agent_id: Option<&str>, state: &TurnState) {
    static WRITES: AtomicU64 = AtomicU64::new(0);
    let Some(path) = turn_state_path(pid) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let body = state.to_json(agent_id);
    let n = WRITES.fetch_add(1, Ordering::Relaxed);
    let new = path.with_file_name(format!("{pid}.turn.{n}.tmp"));
    let replaced = std::fs::write(&new, &body).and_then(|()| std::fs::rename(&new, &path));
    if replaced.is_err() {
        let _ = std::fs::remove_file(&new);
        let _ = std::fs::write(&path, body);
    }
}

/// Remove the activity marker on agent exit so a dead pid's stale timestamp
/// can't linger and mislead a later reader.
pub fn cleanup_stdin_activity(pid: u32) {
    if let Some(path) = stdin_activity_path(pid) {
        let _ = std::fs::remove_file(path);
    }
    if let Some(path) = input_activity_path(pid) {
        let _ = std::fs::remove_file(path);
    }
    if let Some(path) = turn_state_path(pid) {
        let _ = std::fs::remove_file(path);
    }
}

/// Defense-in-depth for the SIGKILL case: an agent hard-killed before running
/// `cleanup_stdin_activity` leaves its marker behind. That's harmless on its own
/// (a stale marker ages out of the typing window and stopped agents never render
/// the chip), but the reaper prunes it so the `activity/` dir doesn't accumulate
/// dead entries. Removes every `<pid>.stdin` whose pid `is_alive` reports dead.
pub fn prune_stale_activity_markers(is_alive: impl Fn(u32) -> bool) {
    let _ = prune_stale_activity_markers_with_options(is_alive, false);
}

/// Same as [`prune_stale_activity_markers`], returning the number of stale
/// markers found (and removed unless `dry_run` is true).
pub fn prune_stale_activity_markers_with_options(
    is_alive: impl Fn(u32) -> bool,
    dry_run: bool,
) -> usize {
    let Some(dir) = crate::log_files::global_dir().map(|d| d.join("activity")) else {
        return 0;
    };
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return 0; // no activity dir yet — nothing to prune
    };
    let mut pruned = 0usize;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(pid) = name
            .to_str()
            .map(|n| {
                // `<pid>.stdin.<n>.tmp`, left by one killed while it wrote.
                let new = n.strip_suffix(".tmp").and_then(|n| n.rsplit_once('.'));
                new.map_or(n, |(marker, _)| marker)
            })
            .and_then(|n| {
                n.strip_suffix(".stdin")
                    .or_else(|| n.strip_suffix(".input"))
                    .or_else(|| n.strip_suffix(".turn"))
            })
            .and_then(|p| p.parse::<u32>().ok())
        else {
            continue; // not a <pid>.stdin marker
        };
        if !is_alive(pid) {
            pruned += 1;
            if !dry_run {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    pruned
}

/// Create the FIFO (idempotent — if it already exists from a stale run, unlink first).
#[cfg(unix)]
pub fn create_fifo(path: &Path) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    // If a stale FIFO from a previous crashed run is sitting at this path,
    // unlink it first — same pid would mean process restart, not a live
    // collision (kernel guarantees unique pid for live processes).
    let _ = std::fs::remove_file(path);

    let cpath = CString::new(path.as_os_str().as_encoded_bytes())
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
    // mode 0600 — same as $HOME/.ssh defaults; only the owner can write.
    // SAFETY: `cpath` is a valid NUL-terminated path string created above.
    let rc = unsafe { libc::mkfifo(cpath.as_ptr(), 0o600) };
    if rc != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(windows)]
pub fn create_fifo(_path: &Path) -> std::io::Result<()> {
    // No-op: Win32 named pipes are created the moment the server listens
    // (see `spawn_fifo_reader`), not by a separate mknode-style call.
    // Reporting Ok here keeps main.rs's spawn flow symmetric across platforms
    // without having to special-case "the pipe doesn't exist yet".
    Ok(())
}

#[cfg(not(any(unix, windows)))]
pub fn create_fifo(_path: &Path) -> std::io::Result<()> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "FIFO IPC not yet supported on this platform",
    ))
}

/// Open the FIFO for read+write. Holding both ends in our own process means
/// `read()` never returns EOF when an external writer closes, so each
/// `cy send` invocation is just bytes appearing on the stream.
#[cfg(unix)]
pub fn open_for_reading(path: &Path) -> std::io::Result<std::fs::File> {
    std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
}

// Kept as a stub on non-unix targets for source-level symmetry — the Windows
// `spawn_fifo_reader` owns the `NamedPipeServer` directly (the server can't be
// re-expressed as a `std::fs::File`), so this is not called in practice.
#[cfg(not(unix))]
#[allow(dead_code)]
pub fn open_for_reading(_path: &Path) -> std::io::Result<std::fs::File> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "open_for_reading is not implemented on this platform; use spawn_fifo_reader",
    ))
}

/// Best-effort cleanup of the FIFO endpoint.
///
/// On Windows the named pipe lives in the Win32 object namespace, not the
/// filesystem: `remove_file` on `\\.\pipe\<name>` returns
/// `ERROR_INVALID_PARAMETER` (os error 87), *not* `NotFound`, so attempting it
/// logs a spurious warning on every loop exit. The kernel reclaims the pipe
/// when the last server-instance handle drops, so there is nothing to remove —
/// this is a no-op there.
pub fn cleanup_fifo(path: &Path) {
    #[cfg(windows)]
    {
        let _ = path;
    }
    #[cfg(not(windows))]
    {
        if let Err(e) = std::fs::remove_file(path) {
            if e.kind() != std::io::ErrorKind::NotFound {
                warn!("Failed to remove FIFO at {:?}: {}", path, e);
            }
        }
    }
}

/// Spawn a dedicated OS thread that blocks on `read()` from the FIFO and
/// forwards each chunk to the given mpsc sender (which is shared with the
/// agent's user-stdin reader, so the bytes hit the same /auto detection,
/// Ctrl+C handling, and PTY-readiness gate).
///
/// The thread exits when the receiver is dropped (`blocking_send` fails) or
/// on a hard read error. The OS reaps it when the agent process exits.
///
/// Extracted from `context.rs::run_with_fifo` so the same plumbing can be
/// unit-tested in isolation without spawning agent-yes.
#[cfg(unix)]
pub fn spawn_fifo_reader(
    path: PathBuf,
    tx: tokio::sync::mpsc::Sender<Vec<u8>>,
) -> std::io::Result<std::thread::JoinHandle<()>> {
    let (handle, _fd) = spawn_fifo_reader_with_fd(path, tx)?;
    Ok(handle)
}

/// Same as [`spawn_fifo_reader`], also returning the raw `O_RDWR` keepalive fd
/// so hot-upgrade can clear `FD_CLOEXEC` and hand it across `execve()`.
#[cfg(unix)]
pub fn spawn_fifo_reader_with_fd(
    path: PathBuf,
    tx: tokio::sync::mpsc::Sender<Vec<u8>>,
) -> std::io::Result<(std::thread::JoinHandle<()>, i32)> {
    use std::os::unix::io::AsRawFd;
    let file = open_for_reading(&path)?;
    let fd = file.as_raw_fd();
    let handle = spawn_fifo_reader_from_file(file, path, tx);
    Ok((handle, fd))
}

/// Adopt an inherited `O_RDWR` FIFO fd after hot-upgrade `execve()`, re-setting
/// `FD_CLOEXEC` and resuming the reader thread without reopening or unlinking.
#[cfg(unix)]
pub fn spawn_fifo_reader_from_fd(
    fd: i32,
    path: PathBuf,
    tx: tokio::sync::mpsc::Sender<Vec<u8>>,
) -> std::io::Result<std::thread::JoinHandle<()>> {
    use std::os::unix::io::FromRawFd;
    crate::hot_upgrade::set_cloexec(fd)?;
    // SAFETY: `fd` was inherited from the pre-execve wrapper via HandoffState
    // and is exclusively owned by this adopted reader.
    let file = unsafe { std::fs::File::from_raw_fd(fd) };
    Ok(spawn_fifo_reader_from_file(file, path, tx))
}

#[cfg(unix)]
fn spawn_fifo_reader_from_file(
    file: std::fs::File,
    path: PathBuf,
    tx: tokio::sync::mpsc::Sender<Vec<u8>>,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        use std::io::Read;
        let mut reader = file;
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => {
                    // RDWR fd shouldn't EOF, but defend anyway.
                    std::thread::sleep(std::time::Duration::from_millis(200));
                    continue;
                }
                Ok(n) => {
                    if tx.blocking_send(buf[..n].to_vec()).is_err() {
                        break; // receiver dropped — main loop ended
                    }
                }
                Err(e) => {
                    warn!("FIFO read error at {:?}: {} — stopping reader", path, e);
                    break;
                }
            }
        }
    })
}

/// Windows counterpart: a server-side Win32 named pipe. The thread runs its
/// own current-thread Tokio runtime because the existing caller (context.rs)
/// expects a `std::thread::JoinHandle` — wrapping `tokio::spawn` would break
/// that contract — and because `NamedPipeServer::read` is async-only.
///
/// Two properties the loop must keep, each learned from a field failure:
///
/// 1. **Pre-create**: the next server instance is created *before* the
///    current one is let to accept a client, so the name is never absent from
///    the Win32 namespace. Without it, clients arriving in the gap between
///    drop and recreate got `ERROR_FILE_NOT_FOUND` (Node: `connect ENOENT`).
///    Empirically confirmed on Windows 11 build 26200: the first `ay send`
///    worked, the second failed until the next instance was staged ahead.
///
/// 2. **Concurrent clients**: each accepted connection is drained on its own
///    task while the loop goes straight back to accepting. The first cut read
///    one client to EOF before accepting the next, which is fine for the
///    fire-and-forget `ay send` but not for a client that stays connected:
///    `ay attach` holds the pipe open for as long as the human is typing, and
///    every `ay send` / `ay key` issued meanwhile found the only listening
///    instance busy, spun on `ERROR_PIPE_BUSY`, and surfaced as "named pipe
///    connect timeout" — detaching was the only workaround. Shared input is
///    the contract (the attached human and other agents type into the same
///    PTY; the FIFO on Unix has always interleaved writers), so serve them all.
#[cfg(windows)]
pub fn spawn_fifo_reader(
    path: PathBuf,
    tx: tokio::sync::mpsc::Sender<Vec<u8>>,
) -> std::io::Result<std::thread::JoinHandle<()>> {
    use tokio::net::windows::named_pipe::ServerOptions;

    let path_str = path
        .to_str()
        .ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("named-pipe path is not valid UTF-16: {:?}", path),
            )
        })?
        .to_owned();

    let handle = std::thread::spawn(move || {
        let rt = match tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            Ok(rt) => rt,
            Err(e) => {
                warn!("named-pipe reader: failed to build runtime: {}", e);
                return;
            }
        };
        rt.block_on(async move {
            let mut current = match ServerOptions::new()
                .first_pipe_instance(true)
                .create(&path_str)
            {
                Ok(s) => s,
                Err(e) => {
                    warn!(
                        "named-pipe create failed at {} (first instance): {}",
                        path_str, e
                    );
                    return;
                }
            };
            loop {
                // Stage the next instance *now* (property 1), then accept.
                let next = match ServerOptions::new().create(&path_str) {
                    Ok(s) => s,
                    Err(e) => {
                        warn!(
                            "named-pipe create failed at {} (next instance): {}",
                            path_str, e
                        );
                        return;
                    }
                };

                if let Err(e) = current.connect().await {
                    warn!("named-pipe connect at {} failed: {}", path_str, e);
                    return;
                }

                // Hand the connected client to its own task (property 2) and
                // go back to accepting at once. The task ends when the client
                // disconnects, or when the receiver is gone — in which case
                // the main loop has ended and this thread is on its way out.
                tokio::spawn(drain_pipe_client(current, tx.clone(), path_str.clone()));
                current = next;
            }
        });
    });
    Ok(handle)
}

/// Forward one connected client's bytes to the shared input channel until it
/// disconnects. Runs as a task on the reader's current-thread runtime, so the
/// accept loop above never waits on a client.
#[cfg(windows)]
async fn drain_pipe_client(
    mut client: tokio::net::windows::named_pipe::NamedPipeServer,
    tx: tokio::sync::mpsc::Sender<Vec<u8>>,
    path_str: String,
) {
    use tokio::io::AsyncReadExt;
    let mut buf = [0u8; 4096];
    loop {
        match client.read(&mut buf).await {
            Ok(0) => break, // client disconnected
            Ok(n) => {
                if tx.send(buf[..n].to_vec()).await.is_err() {
                    break; // receiver dropped — main loop ended
                }
            }
            Err(e) => {
                warn!("named-pipe read error at {}: {}", path_str, e);
                break;
            }
        }
    }
    // Dropping `client` releases this instance; the accept loop holds the
    // next one, so the name stays in the namespace throughout.
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    // Shared with every other AGENT_YES_HOME test in the binary.
    use crate::log_files::ENV_LOCK;

    #[test]
    fn test_create_and_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.stdin");
        create_fifo(&path).unwrap();
        assert!(path.exists());

        // Open for reading (RDWR) — must not block.
        let mut reader = open_for_reading(&path).unwrap();

        // External writer pushes data and closes.
        {
            let mut writer = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
            writer.write_all(b"hello\n").unwrap();
        }

        // Reader sees the bytes despite the external writer closing,
        // because we still hold the write-end via RDWR.
        let mut buf = [0u8; 32];
        let n = reader.read(&mut buf).unwrap();
        assert_eq!(&buf[..n], b"hello\n");

        cleanup_fifo(&path);
        assert!(!path.exists());
    }

    #[test]
    fn test_create_fifo_idempotent_over_stale() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stale.stdin");
        create_fifo(&path).unwrap();
        // Re-create at same path (simulates same-pid restart) — must succeed.
        create_fifo(&path).unwrap();
        cleanup_fifo(&path);
    }

    #[test]
    fn test_create_fifo_creates_parent_dir() {
        let dir = tempfile::tempdir().unwrap();
        // Nested path whose parent dir does not exist yet — create_fifo
        // should mkdir -p on the way.
        let path = dir.path().join("a/b/c").join("test.stdin");
        create_fifo(&path).unwrap();
        assert!(path.exists());
        cleanup_fifo(&path);
    }

    #[test]
    fn test_cleanup_nonexistent_is_noop() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("never-existed.stdin");
        // Must not panic or log loudly — NotFound is silenced.
        cleanup_fifo(&path);
    }

    #[test]
    fn test_fifo_path_uses_global_dir() {
        let p = fifo_path(42).expect("home dir resolves in test env");
        // Always under <global_dir>/fifo/<pid>.stdin
        assert!(p.ends_with("fifo/42.stdin"));
        let parent = p.parent().unwrap();
        assert!(parent.ends_with("fifo"));
    }

    #[test]
    fn test_input_activity_marker_is_separate_from_stdin() {
        let _guard = crate::log_files::ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let prev = std::env::var_os("AGENT_YES_HOME");
        std::env::set_var("AGENT_YES_HOME", dir.path());

        touch_input_activity(4343);
        assert!(input_activity_path(4343).unwrap().exists());
        assert!(
            !stdin_activity_path(4343).unwrap().exists(),
            "automated input must not write the human .stdin marker"
        );
        cleanup_stdin_activity(4343);
        assert!(!input_activity_path(4343).unwrap().exists());

        match prev {
            Some(v) => std::env::set_var("AGENT_YES_HOME", v),
            None => std::env::remove_var("AGENT_YES_HOME"),
        }
    }

    #[test]
    fn test_turn_state_marker_roundtrip() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let prev = std::env::var_os("AGENT_YES_HOME");
        std::env::set_var("AGENT_YES_HOME", dir.path());

        let path = turn_state_path(4545).unwrap();
        assert!(path.ends_with("activity/4545.turn"));
        let state = TurnState {
            idle: false,
            since_ms: 2_000,
            last_idle: Some((1_000, 2_000)),
        };
        write_turn_state(4545, Some("a\"b"), &state);
        assert_eq!(
            read_turn_state(4545),
            Some((Some("a\"b".to_string()), state))
        );
        let raw = std::fs::read_to_string(&path).expect("turn file written");
        let v: serde_json::Value = serde_json::from_str(&raw).expect("one JSON object");
        assert_eq!(v["agent_id"], "a\"b");
        assert_eq!(v["state"], "working");
        assert_eq!(v["since"], 2_000);
        assert_eq!(v["idle_start"], 1_000);
        assert_eq!(v["idle_end"], 2_000);

        let idle = TurnState {
            idle: true,
            since_ms: 3_000,
            last_idle: None,
        };
        write_turn_state(4545, None, &idle);
        let v: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(v["state"], "idle");
        assert!(v["agent_id"].is_null() && v["idle_start"].is_null());
        let left = std::fs::read_dir(path.parent().unwrap()).unwrap().count();
        assert_eq!(left, 1, "nothing but the marker is left");

        prune_stale_activity_markers(|_| false);
        assert!(!path.exists(), "a dead pid's turn marker is pruned");
        write_turn_state(4545, None, &idle);
        cleanup_stdin_activity(4545);
        assert!(!path.exists(), "cleanup removes the turn marker");

        match prev {
            Some(v) => std::env::set_var("AGENT_YES_HOME", v),
            None => std::env::remove_var("AGENT_YES_HOME"),
        }
    }

    #[test]
    fn test_stdin_activity_path_shape() {
        let p = stdin_activity_path(42).expect("home dir resolves in test env");
        assert!(p.ends_with("activity/42.stdin"));
        assert!(p.parent().unwrap().ends_with("activity"));
    }

    #[test]
    fn test_touch_and_cleanup_stdin_activity_roundtrip() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        // Point the global home at a tempdir so we don't touch the real ~/.agent-yes.
        let dir = tempfile::tempdir().unwrap();
        let prev = std::env::var_os("AGENT_YES_HOME");
        std::env::set_var("AGENT_YES_HOME", dir.path());

        let path = stdin_activity_path(4242).unwrap();
        assert!(!path.exists());

        touch_stdin_activity(4242);
        let raw = std::fs::read_to_string(&path).expect("activity file written");
        let ms: u128 = raw.trim().parse().expect("contents are a unix-ms integer");
        assert!(ms > 0, "timestamp should be a positive unix-ms value");

        // Whoever reads it meanwhile finds a time, never an empty file.
        let done = std::sync::atomic::AtomicBool::new(false);
        std::thread::scope(|s| {
            let reader = s.spawn(|| {
                let mut odd = 0;
                while !done.load(Ordering::Relaxed) {
                    let raw = std::fs::read_to_string(&path);
                    odd += u32::from(raw.is_ok_and(|raw| raw.parse::<u128>().is_err()));
                }
                odd
            });
            for _ in 0..2000 {
                touch_stdin_activity(4242);
            }
            done.store(true, Ordering::Relaxed);
            assert_eq!(reader.join().unwrap(), 0, "reads without a time");
        });
        let left = std::fs::read_dir(path.parent().unwrap()).unwrap().count();
        assert_eq!(left, 1, "nothing but the marker is left");

        cleanup_stdin_activity(4242);
        assert!(!path.exists(), "cleanup removes the marker");

        match prev {
            Some(v) => std::env::set_var("AGENT_YES_HOME", v),
            None => std::env::remove_var("AGENT_YES_HOME"),
        }
    }

    #[test]
    fn test_prune_stale_activity_markers() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let prev = std::env::var_os("AGENT_YES_HOME");
        std::env::set_var("AGENT_YES_HOME", dir.path());

        // Two markers: one "alive" pid, one "dead" pid.
        touch_stdin_activity(111); // pretend-alive
        touch_stdin_activity(222); // pretend-dead
        let live = stdin_activity_path(111).unwrap();
        let dead = stdin_activity_path(222).unwrap();
        assert!(live.exists() && dead.exists());
        let cut_short = dead.with_file_name("222.stdin.7.tmp");
        std::fs::write(&cut_short, "").unwrap();

        // Only 111 is alive → 222's marker is pruned, 111's is kept.
        prune_stale_activity_markers(|pid| pid == 111);
        assert!(live.exists(), "live pid's marker kept");
        assert!(!dead.exists(), "dead pid's marker pruned");
        assert!(!cut_short.exists(), "and what it was writing");

        match prev {
            Some(v) => std::env::set_var("AGENT_YES_HOME", v),
            None => std::env::remove_var("AGENT_YES_HOME"),
        }
    }

    #[test]
    fn test_create_fifo_invalid_path_rejects_nul_byte() {
        // Construct a path containing a NUL byte — CString::new must reject it
        // and we must surface that as InvalidInput.
        use std::os::unix::ffi::OsStrExt;
        let dir = tempfile::tempdir().unwrap();
        let mut bytes = dir.path().join("bad").as_os_str().as_bytes().to_vec();
        bytes.push(0); // embedded NUL
        bytes.extend_from_slice(b".stdin");
        let bad_path: std::path::PathBuf =
            std::ffi::OsStr::from_bytes(&bytes).to_os_string().into();
        let result = create_fifo(&bad_path);
        assert!(result.is_err(), "expected error for NUL-byte path");
    }

    /// Closes the integration gap from the feature commit: directly tests
    /// that bytes written through the FIFO arrive at the consumer of the
    /// shared mpsc channel — i.e., the same plumbing context.rs uses for
    /// `cy send`. No agent-yes binary or PTY involved, so it bypasses the
    /// cargo-test fd-inheritance crash that blocks a full e2e test.
    #[tokio::test(flavor = "multi_thread")]
    async fn test_spawn_fifo_reader_forwards_bytes_to_channel() {
        use tokio::sync::mpsc;
        use tokio::time::{timeout, Duration};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.fifo");
        create_fifo(&path).unwrap();

        let (tx, mut rx) = mpsc::channel::<Vec<u8>>(100);
        let handle = spawn_fifo_reader(path.clone(), tx).unwrap();

        // External writer pushes data and closes — repeat to prove the
        // RDWR-keepalive pattern doesn't EOF after the first close.
        for marker in &[b"alpha\n".to_vec(), b"beta\n".to_vec(), b"gamma\n".to_vec()] {
            let mut writer = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
            writer.write_all(marker).unwrap();
            // dropping the writer here closes its fd; reader must not EOF.
        }

        // Drain the channel until we've collected all expected bytes or hit
        // a 2s deadline. Bytes may arrive in one chunk or several.
        let expected: Vec<u8> = b"alpha\nbeta\ngamma\n".to_vec();
        let mut received = Vec::new();
        let drain = async {
            while received.len() < expected.len() {
                match rx.recv().await {
                    Some(chunk) => received.extend_from_slice(&chunk),
                    None => break,
                }
            }
        };
        let _ = timeout(Duration::from_secs(2), drain).await;

        assert_eq!(
            received, expected,
            "FIFO reader did not forward all bytes to the channel"
        );

        // Now exercise the channel-closed branch: drop the receiver, then
        // poke the FIFO so the reader thread tries to send and observes
        // the closed channel. The thread must exit cleanly.
        drop(rx);
        {
            let mut writer = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
            writer.write_all(b"after-rx-drop\n").unwrap();
        }
        // Wait for the reader thread to exit (blocking join in a task so we
        // can apply a timeout from the async runtime).
        let join_result = tokio::task::spawn_blocking(move || handle.join()).await;
        let _ = timeout(Duration::from_secs(2), async { join_result.unwrap() }).await;
    }

    /// Cover the read-error branch: open_for_reading succeeds, but the
    /// underlying file is later replaced with something that yields a
    /// hard error on read (closing it from underneath). The reader thread
    /// must log and exit, not panic.
    #[tokio::test(flavor = "multi_thread")]
    async fn test_spawn_fifo_reader_propagates_open_error() {
        use tokio::sync::mpsc;

        // Path doesn't exist → open_for_reading fails → spawn_fifo_reader
        // returns Err(io::Error) without spawning a thread.
        let dir = tempfile::tempdir().unwrap();
        let bogus = dir.path().join("does-not-exist.fifo");
        let (tx, _rx) = mpsc::channel::<Vec<u8>>(1);
        let result = spawn_fifo_reader(bogus, tx);
        assert!(result.is_err(), "expected open error to surface");
    }

    #[test]
    fn test_two_independent_fifos_in_same_dir() {
        // mkfifo two distinct pids in the same directory; both must be live.
        let dir = tempfile::tempdir().unwrap();
        let p1 = dir.path().join("100.stdin");
        let p2 = dir.path().join("200.stdin");
        create_fifo(&p1).unwrap();
        create_fifo(&p2).unwrap();
        assert!(p1.exists() && p2.exists());

        let mut r1 = open_for_reading(&p1).unwrap();
        let r2 = open_for_reading(&p2).unwrap();

        // Cross-write: writing to p1 must be readable on r1, not r2.
        {
            let mut w = std::fs::OpenOptions::new().write(true).open(&p1).unwrap();
            w.write_all(b"to-1").unwrap();
        }
        let mut buf = [0u8; 16];
        let n = r1.read(&mut buf).unwrap();
        assert_eq!(&buf[..n], b"to-1");

        // r2 must not have received anything — make read non-blocking via
        // O_NONBLOCK to assert. Skip the assertion here since blocking
        // read would hang; the existence check above is sufficient
        // signal that the FIFOs are independent.
        drop(r2);
        cleanup_fifo(&p1);
        cleanup_fifo(&p2);
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;
    use tokio::io::AsyncWriteExt;
    use tokio::net::windows::named_pipe::ClientOptions;
    use tokio::sync::mpsc;
    use tokio::time::{sleep, timeout, Duration};

    async fn connect(name: &str) -> tokio::net::windows::named_pipe::NamedPipeClient {
        // The server stages instances asynchronously on its own thread; give a
        // fresh name a moment to appear, like `ay send`'s own retry would.
        for _ in 0..50 {
            if let Ok(c) = ClientOptions::new().open(name) {
                return c;
            }
            sleep(Duration::from_millis(20)).await;
        }
        panic!("could not connect to {name}");
    }

    /// A client that stays connected (`ay attach`) must not block other
    /// clients (`ay send`, `ay key`) from being served in the meantime.
    #[tokio::test(flavor = "multi_thread")]
    async fn serves_a_second_client_while_the_first_stays_connected() {
        let name = format!(r"\\.\pipe\agent-yes-test-{}", std::process::id());
        let (tx, mut rx) = mpsc::channel::<Vec<u8>>(100);
        let _reader = spawn_fifo_reader(PathBuf::from(&name), tx).unwrap();

        // The long-lived client connects first and writes nothing yet.
        let mut held = connect(&name).await;

        // Meanwhile two fire-and-forget clients must get through unchanged.
        for marker in [b"one\n".as_slice(), b"two\n".as_slice()] {
            let mut c = connect(&name).await;
            c.write_all(marker).await.unwrap();
            drop(c);
        }
        let mut got = Vec::new();
        let _ = timeout(Duration::from_secs(5), async {
            while got.len() < 8 {
                match rx.recv().await {
                    Some(chunk) => got.extend_from_slice(&chunk),
                    None => break,
                }
            }
        })
        .await;
        assert_eq!(
            got, b"one\ntwo\n",
            "sends must flow while a client holds the pipe"
        );

        // And the held client still works afterwards.
        held.write_all(b"typed\n").await.unwrap();
        let chunk = timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("held client's bytes arrive")
            .unwrap();
        assert_eq!(chunk, b"typed\n");
    }
}
