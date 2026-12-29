//! PTY process spawner module

use crate::config::CliConfig;
use anyhow::{anyhow, Result};
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use std::thread;
use tokio::sync::mpsc;
use tracing::{debug, info};

/// Env vars that pin a process to a PARENT Claude Code session — stripped from
/// every spawned CLI so the agent is a clean top-level session (its own saved
/// transcript; no attach to a parent's stale SSE port/session id). Deliberately
/// NARROW: other CLAUDE_CODE_* settings (provider/auth/limits) pass through.
/// MIRRORS `CLAUDE_SESSION_PIN_ENV` in ts/sessionEnv.ts — keep the two in sync.
/// `AGENT_YES_PID` is NOT here: it is re-stamped with our own pid to build the
/// subagent tree, not dropped.
pub const CLAUDE_SESSION_PIN_ENV: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_CODE_SSE_PORT",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_ENTRYPOINT",
];

/// Resolve a bare program name to an absolute path using POSIX PATH semantics.
///
/// `portable-pty`'s `CommandBuilder` resolves a RELATIVE program name against the
/// cwd FIRST and accepts the result if it merely `exists()` — with no regular-file
/// or executable check (portable-pty 0.8.1, `cmdbuilder.rs::search_path`). So a cwd
/// that happens to hold an entry named like the agent CLI — a `claude/` directory,
/// a symlink to one, or a non-executable `claude` file — shadows the real binary.
/// exec then fails inside the forked child, and portable-pty's `close_random_fds()`
/// `pre_exec` hook has already closed every fd >= 3, including std's CLOEXEC
/// error-report pipe. The child therefore can't hand the errno back to the parent
/// and dies on std's `rtassert!(output.write(&bytes).is_ok())` with
/// `fatal runtime error: assertion failed: output.write(&bytes).is_ok(), aborting`
/// instead of surfacing a normal "not found / not executable" spawn error.
/// See issue #138.
///
/// POSIX is unambiguous that a command name containing no slash is looked up in
/// PATH *only*, never in the cwd, so pre-resolving here is both the fix and the
/// correct semantics. Names that already contain a separator are passed through
/// untouched, so `./claude` still means "the one in this directory".
///
/// Empty PATH entries are skipped rather than treated as the cwd (a legacy POSIX
/// allowance) — honouring them would reintroduce exactly the shadowing above.
///
/// Mirrors `resolveProgram` in ts/resolveBinary.ts — keep the two in sync.
#[cfg(unix)]
fn resolve_program(binary: &str, path_env: Option<&str>) -> Result<String> {
    use std::os::unix::fs::PermissionsExt;

    if binary.contains('/') {
        return Ok(binary.to_string());
    }

    let path = match path_env {
        Some(p) => p.to_string(),
        None => std::env::var("PATH").unwrap_or_default(),
    };

    for dir in std::env::split_paths(&path) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(binary);
        // `metadata` FOLLOWS symlinks, so a symlink pointing at a directory is
        // correctly rejected by the `is_file()` check.
        let Ok(meta) = std::fs::metadata(&candidate) else {
            continue;
        };
        if meta.is_file() && meta.permissions().mode() & 0o111 != 0 {
            return Ok(candidate.to_string_lossy().into_owned());
        }
    }

    Err(anyhow!(
        "{binary}: command not found in PATH (install it, or point `binary:` at a full path)"
    ))
}

/// Windows: resolve a bare name through PATH + PATHEXT ourselves, so the spawn
/// below can tell a native `.exe` from a `.cmd`/`.bat` shim.
///
/// The spawn used to route EVERY program through `cmd.exe /c` (which does the
/// PATHEXT lookup for free), but cmd.exe re-parses the command line as a shell
/// command and a newline ends it: `cmd /c agy -i "line one<LF>line two"` hands agy
/// only `line one`. Every multi-line prompt was silently cut to its first line —
/// including the `<ay-init-msg …>` envelope around a sub-agent's task, whose
/// first line is the header, so a Windows sub-agent got its provenance tag and
/// no task. A native exe launched directly gets the whole argument (the Win32
/// command line is not shell-parsed, and CommandLineToArgv keeps a quoted
/// newline), so this resolves the name and `spawn_agent` only falls back to
/// cmd.exe for the `.cmd`/`.bat` shims that genuinely need a shell.
///
/// An unresolvable name is returned untouched rather than rejected: the spawn
/// then goes through cmd.exe exactly as before, so a name only cmd.exe can run
/// keeps working and the installer pre-flight stays the place a missing CLI is
/// reported.
#[cfg(not(unix))]
fn resolve_program(binary: &str, path_env: Option<&str>) -> Result<String> {
    Ok(
        resolve_on_windows_path(binary, path_env, std::env::var("PATHEXT").ok().as_deref())
            .unwrap_or_else(|| binary.to_string()),
    )
}

/// PATH + PATHEXT lookup, split out from `resolve_program` so the PATH and
/// PATHEXT inputs are injectable for tests. A name that already carries a
/// separator is a path, not a lookup, and passes through. Within each PATH dir
/// the exact name is tried first (for a name spelled with its extension), then
/// name + each PATHEXT extension, in PATHEXT order — cmd.exe's own precedence.
#[cfg(not(unix))]
fn resolve_on_windows_path(
    binary: &str,
    path_env: Option<&str>,
    pathext: Option<&str>,
) -> Option<String> {
    if binary.contains('/') || binary.contains('\\') {
        return Some(binary.to_string());
    }
    let path = match path_env {
        Some(p) => p.to_string(),
        None => std::env::var("PATH").unwrap_or_default(),
    };
    let exts: Vec<&str> = pathext
        .unwrap_or(".COM;.EXE;.BAT;.CMD")
        .split(';')
        .filter(|e| !e.is_empty())
        .collect();
    let has_ext = std::path::Path::new(binary).extension().is_some();
    for dir in std::env::split_paths(&path) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let mut candidates = Vec::with_capacity(exts.len() + 1);
        if has_ext {
            candidates.push(dir.join(binary));
        }
        // PATHEXT is conventionally upper-case; the file system is case-insensitive,
        // so spell the extension lower-case for a tidier resolved path.
        candidates.extend(
            exts.iter()
                .map(|ext| dir.join(format!("{binary}{}", ext.to_ascii_lowercase()))),
        );
        for candidate in candidates {
            if std::fs::metadata(&candidate)
                .map(|m| m.is_file())
                .unwrap_or(false)
            {
                return Some(candidate.to_string_lossy().into_owned());
            }
        }
    }
    None
}

/// Whether a resolved Windows program is a native executable that can be
/// launched directly — as opposed to a `.cmd`/`.bat` shim (or an unresolved
/// name) that needs `cmd.exe /c`. See `resolve_program` for why it matters.
#[cfg(not(unix))]
fn is_native_windows_exe(program: &str) -> bool {
    std::path::Path::new(program)
        .extension()
        .map(|e| {
            let e = e.to_string_lossy().to_ascii_lowercase();
            e == "exe" || e == "com"
        })
        .unwrap_or(false)
}

/// Expand `${VAR}` references in `raw` against the current process environment.
/// Sets `*unresolved = true` if any referenced variable is unset or empty, so
/// callers can choose to skip the assignment rather than emit a blank value.
/// `${VAR:-default}` falls back to `default` when VAR is unset/empty (and never
/// marks the entry unresolved) — used for overridable defaults like the model.
pub(crate) fn expand_env_vars(raw: &str, unresolved: &mut bool) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find("${") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        if let Some(end) = after.find('}') {
            let expr = &after[..end];
            let (name, fallback) = match expr.split_once(":-") {
                Some((n, d)) => (n, Some(d)),
                None => (expr, None),
            };
            match std::env::var(name) {
                Ok(v) if !v.is_empty() => out.push_str(&v),
                _ => match fallback {
                    Some(d) => out.push_str(d),
                    None => *unresolved = true,
                },
            }
            rest = &after[end + 1..];
        } else {
            // No closing brace — emit the literal "${" and continue past it.
            out.push_str("${");
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

/// Read terminal size via ioctl(TIOCGWINSZ). Returns None if stdout is not a TTY.
#[cfg(unix)]
fn ioctl_terminal_size() -> Option<(u16, u16)> {
    use std::os::unix::io::AsRawFd;
    let mut size = libc::winsize {
        ws_row: 0,
        ws_col: 0,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: stdout fd is passed with a properly initialized winsize out-pointer.
    if unsafe { libc::ioctl(std::io::stdout().as_raw_fd(), libc::TIOCGWINSZ, &mut size) } == 0
        && size.ws_col > 0
        && size.ws_row > 0
    {
        Some((size.ws_col.max(20), size.ws_row))
    } else {
        None
    }
}

/// Live console size if stdout is a real console/tty, else None. No env var,
/// no default — callers choose the fallback. Crucial for the resize watchers:
/// "no console" (piped / MSYS pty) must mean "don't change the size", not
/// "assume 80x24" (which would clobber an env- or attach-derived size).
pub fn console_size() -> Option<(u16, u16)> {
    #[cfg(unix)]
    {
        ioctl_terminal_size()
    }
    // Windows has no ioctl; read the console screen buffer. Err when stdout
    // isn't a console (piped/redirected/MSYS pty) -> None.
    #[cfg(windows)]
    {
        match crossterm::terminal::size() {
            Ok((cols, rows)) if cols > 0 && rows > 0 => Some((cols.max(20), rows)),
            _ => None,
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        None
    }
}

/// Turn on `ENABLE_VIRTUAL_TERMINAL_INPUT` on the console's input handle and
/// return the previous mode so the caller can restore it on exit.
///
/// crossterm's `enable_raw_mode()` only clears LINE/ECHO/PROCESSED on the
/// input handle — it leaves VT input off, so the console delivers Backspace as
/// 0x08 (and special keys as key events rather than CSI sequences). ConPTY
/// then re-interprets a forwarded 0x08 as Ctrl+Backspace for the child, which
/// is how "Backspace deletes a whole word" (#349) happens. With VT input on,
/// Backspace arrives as 0x7f — the byte every VT terminal sends — matching
/// what Node's `setRawMode(true)` (the TS runtime) already does.
///
/// Returns `None` (and changes nothing) when stdin isn't a console — piped or
/// redirected input has no console mode to speak of.
#[cfg(windows)]
pub fn enable_vt_input() -> Option<u32> {
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::System::Console::{
        GetConsoleMode, GetStdHandle, SetConsoleMode, ENABLE_VIRTUAL_TERMINAL_INPUT,
        STD_INPUT_HANDLE,
    };
    // SAFETY: Win32 console queries on STD_INPUT_HANDLE with a local u32 out-param.
    unsafe {
        let h = GetStdHandle(STD_INPUT_HANDLE);
        if h == INVALID_HANDLE_VALUE || h.is_null() {
            return None;
        }
        let mut mode: u32 = 0;
        if GetConsoleMode(h, &mut mode) == 0 {
            return None; // not a console (piped/redirected stdin)
        }
        if SetConsoleMode(h, mode | ENABLE_VIRTUAL_TERMINAL_INPUT) == 0 {
            return None;
        }
        Some(mode)
    }
}

/// Restore the console input mode saved by [`enable_vt_input`]. Called after
/// crossterm's `disable_raw_mode()` (which only ORs its own three bits back and
/// would otherwise leave VT input stuck on for the parent shell).
#[cfg(windows)]
pub fn restore_console_input_mode(mode: u32) {
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::System::Console::{GetStdHandle, SetConsoleMode, STD_INPUT_HANDLE};
    // SAFETY: Win32 console restore on STD_INPUT_HANDLE using previously saved flags.
    unsafe {
        let h = GetStdHandle(STD_INPUT_HANDLE);
        if h != INVALID_HANDLE_VALUE && !h.is_null() {
            let _ = SetConsoleMode(h, mode);
        }
    }
}

/// Max age of an externally-supplied winsize before we ignore it. After this,
/// a stale attach client that died holding the lock would otherwise pin our
/// PTY at the wrong size forever.
const WINSIZE_STALE_MS: u128 = 30_000;

/// Read `$AGENT_YES_HOME/winsize/<pid>` or `~/.agent-yes/winsize/<pid>` if a
/// recent `ay attach` wrote one.
/// Format: `<cols> <rows> <timestamp_ms>\n`. Returns None when the file is
/// missing, malformed, or older than [`WINSIZE_STALE_MS`].
///
/// Used by the SIGWINCH handler so attach clients can override the agent's
/// PTY size even though the agent has no TTY of its own.
pub fn read_external_winsize(pid: u32) -> Option<(u16, u16)> {
    let dir = crate::log_files::global_dir()?;
    read_external_winsize_from(&dir, pid)
}

/// `read_external_winsize` with the base dir injected — exposed so tests
/// can hit a tempdir without mutating `$HOME` (which races with concurrent
/// PTY tests that snapshot the env via posix_spawn).
pub fn read_external_winsize_from(base_dir: &std::path::Path, pid: u32) -> Option<(u16, u16)> {
    let path = base_dir.join("winsize").join(pid.to_string());
    let content = std::fs::read_to_string(&path).ok()?;
    parse_winsize_line(content.lines().next()?)
}

/// Record the agent's CURRENT applied PTY size to `$AGENT_YES_HOME/ptysize/<pid>`
/// (format: `<cols> <rows>\n`) so `ay serve` / the web console can render the
/// existing buffer at the agent's real width before adapting to the viewport.
/// Best-effort; never panics.
pub fn write_current_ptysize(pid: u32, cols: u16, rows: u16) {
    if let Some(dir) = crate::log_files::global_dir() {
        let d = dir.join("ptysize");
        let _ = std::fs::create_dir_all(&d);
        let _ = std::fs::write(d.join(pid.to_string()), format!("{} {}\n", cols, rows));
    }
}

/// Publish this agent's REAL controlling-terminal size as the `local` size cap in
/// the shared cap store (`$AGENT_YES_HOME/caps/<pid>/local`, format
/// `<cols> <rows> <ts_ms> local`). `ay serve`'s size negotiation reads every cap
/// (all viewers + this one) and drives the agent's PTY to the elementwise minimum
/// — so a remote web viewer can no longer GROW the PTY past the operator's own
/// terminal (a smaller viewer still shrinks it, tmux-style). Heartbeated (see
/// context.rs) so it expires by TTL when the operator's terminal goes away.
/// Best-effort; never panics.
pub fn write_local_cap(pid: u32, cols: u16, rows: u16) {
    if cols == 0 || rows == 0 {
        return;
    }
    if let Some(dir) = crate::log_files::global_dir() {
        let d = dir.join("caps").join(pid.to_string());
        let _ = std::fs::create_dir_all(&d);
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|x| x.as_millis())
            .unwrap_or(0);
        let _ = std::fs::write(d.join("local"), format!("{} {} {} local\n", cols, rows, ts));
    }
}

/// Remove this agent's `local` size cap (operator terminal gone / agent exiting),
/// so negotiation stops counting it immediately instead of waiting for the TTL.
/// Only the unix SIGWINCH/heartbeat path in context.rs calls it; the Windows
/// poller never removes a cap, so without the cfg `-D warnings` flags it dead
/// code on a Windows `cargo check`.
#[cfg(unix)]
pub fn remove_local_cap(pid: u32) {
    if let Some(dir) = crate::log_files::global_dir() {
        let _ = std::fs::remove_file(dir.join("caps").join(pid.to_string()).join("local"));
    }
}

/// Parse a single `"cols rows timestamp_ms"` line. Extracted for unit tests.
pub fn parse_winsize_line(line: &str) -> Option<(u16, u16)> {
    let mut parts = line.split_ascii_whitespace();
    let cols: u16 = parts.next()?.parse().ok()?;
    let rows: u16 = parts.next()?.parse().ok()?;
    let ts: u128 = parts.next()?.parse().ok()?;
    if cols == 0 || rows == 0 {
        return None;
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis();
    if now.saturating_sub(ts) > WINSIZE_STALE_MS {
        return None;
    }
    Some((cols.max(20), rows))
}

/// Parse AGENT_YES_AGENT_NICE → a clamped positive nice (0..19, default 5, 0 =
/// off). Mirrors ts/agentNice.ts — keep the two in sync. Parsed as f64 then
/// truncated toward zero (`as i32`) so a fractional value like "3.9" → 3 matches
/// ts/agentNice.ts's Number()+Math.trunc(), rather than failing i32 parsing and
/// silently falling back to the default. Only compiled where a deprioritization
/// syscall exists (unix setpriority / windows SetPriorityClass).
#[cfg(any(unix, windows))]
fn agent_nice_value() -> i32 {
    std::env::var("AGENT_YES_AGENT_NICE")
        .ok()
        .and_then(|v| v.trim().parse::<f64>().ok())
        .map(|f| f as i32)
        .unwrap_or(5)
        .clamp(0, 19)
}

/// The nice(1) programs that can give the agent its nice from inside its own
/// process, before it execs. Absolute paths: the agent's PATH may be overridden.
#[cfg(unix)]
const NICE_PROGRAMS: [&str; 2] = ["/usr/bin/nice", "/bin/nice"];

/// This process's own nice, `None` when getpriority fails (its -1 is a valid
/// nice, so errno is cleared first and read after).
#[cfg(unix)]
fn own_nice() -> Option<i32> {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    unsafe fn errno_ptr() -> *mut libc::c_int {
        // SAFETY: __error returns this thread's errno pointer on Darwin.
        unsafe { libc::__error() }
    }
    #[cfg(any(target_os = "linux", target_os = "android"))]
    unsafe fn errno_ptr() -> *mut libc::c_int {
        // SAFETY: __errno_location returns this thread's errno pointer on Linux/Android.
        unsafe { libc::__errno_location() }
    }
    #[cfg(not(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "linux",
        target_os = "android"
    )))]
    unsafe fn errno_ptr() -> *mut libc::c_int {
        std::ptr::null_mut()
    }
    // SAFETY: errno_ptr() is non-null checked before dereferencing; getpriority is plain libc.
    unsafe {
        let errno = errno_ptr();
        if errno.is_null() {
            return None;
        }
        *errno = 0;
        let nice = libc::getpriority(libc::PRIO_PROCESS, 0);
        if nice == -1 && *errno != 0 {
            return None;
        }
        Some(nice)
    }
}

/// The command prefix that starts the agent already at `nice`:
/// `[nice(1), "-n", <nice - our nice>]`, so the agent's process lowers its own
/// priority before it execs the agent, and every later exec (a `#!/usr/bin/env
/// node` script's env → node) copies the value from the process itself.
///
/// Renicing the agent from outside after the spawn is not enough on macOS: XNU's
/// exec clones a new proc (copying `p_nice`) before it loads the image and
/// switches the pid over to the clone only afterwards, so a `setpriority` from
/// the parent that lands in between changes the old proc and is lost — the agent
/// keeps the runner's nice. nice(1) only takes a relative increment; ours is
/// fixed, so the increment gives the absolute value. `None` (renice from outside,
/// the old way) when there is nothing to lower (`nice` is 0 or not above ours —
/// raising priority back needs privilege, and nice(1) would print its failure
/// into the agent's terminal) or no nice(1) exists. Mirrors ts/agentNice.ts's
/// `niceCommand`.
#[cfg(unix)]
fn nice_prefix(nice: i32) -> Option<[String; 3]> {
    if nice <= 0 {
        return None;
    }
    let increment = nice - own_nice()?;
    if increment <= 0 {
        return None;
    }
    let program = NICE_PROGRAMS
        .iter()
        .find(|p| std::path::Path::new(p).is_file())?;
    Some([program.to_string(), "-n".into(), increment.to_string()])
}

/// Best-effort: lower a freshly-spawned agent process's scheduling priority to
/// `nice` so it yields CPU to the interactive `ay serve` daemon under load. The
/// child's threads/descendants inherit it. Never errors — a scheduling hint must
/// not break a spawn, and where the syscall is unavailable it no-ops. Mirrors
/// ts/agentNice.ts's `applyAgentNice` (which calls `os.setPriority`).
///
/// - Unix: `setpriority(PRIO_PROCESS, pid, nice)`.
/// - Windows: `SetPriorityClass` — a mild nice (1..9) → BELOW_NORMAL, a strong
///   one (>=10) → IDLE, the same collapse Node's `os.setPriority` performs. Needs
///   a handle opened with `PROCESS_SET_INFORMATION`.
#[cfg(any(unix, windows))]
fn deprioritize_pid(pid: u32, nice: i32) {
    if nice <= 0 {
        return;
    }
    #[cfg(unix)]
    // SAFETY: best-effort scheduling hint on a spawned child pid.
    unsafe {
        libc::setpriority(libc::PRIO_PROCESS, pid, nice);
    }
    #[cfg(windows)]
    // SAFETY: opens the process with PROCESS_SET_INFORMATION, updates priority, and closes the handle.
    unsafe {
        use windows_sys::Win32::Foundation::{CloseHandle, FALSE};
        use windows_sys::Win32::System::Threading::{
            OpenProcess, SetPriorityClass, BELOW_NORMAL_PRIORITY_CLASS, IDLE_PRIORITY_CLASS,
            PROCESS_SET_INFORMATION,
        };
        let class = if nice >= 10 {
            IDLE_PRIORITY_CLASS
        } else {
            BELOW_NORMAL_PRIORITY_CLASS
        };
        let handle = OpenProcess(PROCESS_SET_INFORMATION, FALSE, pid);
        if !handle.is_null() {
            SetPriorityClass(handle, class);
            CloseHandle(handle);
        }
    }
}

/// Terminal size for initial PTY spawn: COLUMNS/LINES env vars first (useful in
/// non-TTY/pipe/CI contexts), then the OS console size (ioctl on Unix, the
/// console screen buffer on Windows), then (80, 24).
pub fn get_terminal_size() -> (u16, u16) {
    if let (Ok(cols), Ok(rows)) = (std::env::var("COLUMNS"), std::env::var("LINES")) {
        if let (Ok(cols), Ok(rows)) = (cols.parse::<u16>(), rows.parse::<u16>()) {
            return (cols.max(20), rows.max(4));
        }
    }
    // OS console size (ioctl on Unix, screen buffer on Windows). None when
    // stdout isn't a console (piped/redirected) -> fall through to 80x24.
    // A console whose winsize was never set (a pty created by `script`/a daemon)
    // reports 0x0, so clamp both axes — a zero-sized PTY is rejected outright by
    // the spawn layer. Mirrors getTerminalDimensions() in ts/index.ts.
    console_size()
        .map(|(cols, rows)| (cols.max(20), rows.max(4)))
        .unwrap_or((80, 24))
}

// On exit a descendant may still hold the slave. Stop accepting more
// output at the deadline, even if that descendant keeps writing. Closing
// the receiver leaves the buffered chunks available in their original order.
async fn final_chunk(
    rx: &mut mpsc::UnboundedReceiver<String>,
    deadline: tokio::time::Instant,
) -> Option<String> {
    if !rx.is_closed() {
        if tokio::time::Instant::now() < deadline {
            if let Ok(next) = tokio::time::timeout_at(deadline, rx.recv()).await {
                return next;
            }
        }
        rx.close();
    }
    rx.recv().await
}

/// PTY process context
pub struct PtyContext {
    pub master: Box<dyn MasterPty + Send>,
    pub child: Box<dyn portable_pty::Child + Send + Sync>,
    output_rx: mpsc::UnboundedReceiver<String>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
}

// Library-style PTY wrapper. `write` / `wait` / `kill` are stable helpers
// kept on the type so embedders / tests can drive the PTY directly even
// though the agent main loop only uses `get_writer`/`try_wait` today.
#[allow(dead_code)]
impl PtyContext {
    /// Write data to the PTY
    pub fn write(&self, data: &str) -> Result<()> {
        let mut writer = self
            .writer
            .lock()
            .map_err(|e| anyhow!("Lock error: {}", e))?;
        writer.write_all(data.as_bytes())?;
        writer.flush()?;
        Ok(())
    }

    /// Read available data from the PTY (non-blocking via channel)
    pub fn try_recv(&mut self) -> Option<String> {
        self.output_rx.try_recv().ok()
    }

    /// Wait for the next PTY output chunk without a polling floor.
    pub async fn recv_output(&mut self) -> Option<String> {
        self.output_rx.recv().await
    }

    /// After child exit, apply the deadline only to incoming PTY data.
    pub(crate) async fn recv_final_output(
        &mut self,
        deadline: tokio::time::Instant,
    ) -> Option<String> {
        final_chunk(&mut self.output_rx, deadline).await
    }

    /// Get a cloned writer for async writing
    pub fn get_writer(&self) -> Arc<Mutex<Box<dyn Write + Send>>> {
        self.writer.clone()
    }

    /// Check if child process has exited
    pub fn try_wait(&mut self) -> Result<Option<portable_pty::ExitStatus>> {
        Ok(self.child.try_wait()?)
    }

    /// Wait for child process to exit
    pub fn wait(&mut self) -> Result<portable_pty::ExitStatus> {
        Ok(self.child.wait()?)
    }

    /// Ask the child to stop (SIGTERM, to its own pid); false when there is none.
    pub fn terminate(&self) -> bool {
        #[cfg(unix)]
        if let Some(pid) = self.child.process_id().and_then(signalable_pid) {
            return unsafe { libc::kill(pid, libc::SIGTERM) } == 0;
        }
        false
    }

    /// Kill the child process (and its whole process group).
    pub fn kill(&mut self) -> Result<()> {
        self.reap_group(); // take leaked descendants (a `yes | cmd`, etc.) with it
        self.child.kill()?;
        Ok(())
    }

    /// SIGKILL the child's entire process group. The PTY child is its own
    /// session/group leader (portable_pty calls setsid), so descendants it
    /// spawned share its pgid — even after the child exits and they reparent to
    /// PID 1, because reparenting changes ppid but not pgid. Without this a
    /// leaked `yes | cmd` (and the like) spins at ~100% CPU forever. Targets the
    /// recorded pgid, never ppid==1, so it's container-safe and never touches
    /// processes outside this agent's session.
    pub fn reap_group(&self) {
        #[cfg(unix)]
        if let Some(pid) = self.child.process_id().and_then(signalable_pid) {
            // Resolve the child's group; fall back to its pid (== pgid for a
            // session leader) if it has already exited and getpgid fails.
            let pgid = unsafe { libc::getpgid(pid) };
            let target = if pgid > 0 { pgid } else { pid };
            // Negative target == "every process in group `target`", and
            // `kill(-1, ..)` would hit every process this user owns, so a
            // group of 0 or 1 is never signalled.
            if target > 1 {
                unsafe {
                    libc::kill(-target, libc::SIGKILL);
                }
            }
        }
    }

    /// Resize the PTY
    pub fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        // Guard against zero dimensions, which can corrupt PTY state on some platforms
        let cols = cols.max(1);
        let rows = rows.max(1);
        self.master.resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })?;
        Ok(())
    }

    /// Raw file descriptor of the PTY master (Unix only), used for hot-upgrade
    /// `execve()` handoff.
    pub fn master_raw_fd(&self) -> Option<i32> {
        #[cfg(unix)]
        {
            self.master.as_raw_fd()
        }
        #[cfg(not(unix))]
        {
            None
        }
    }
}

#[cfg(unix)]
struct AdoptedMasterPty {
    file: std::fs::File,
}

#[cfg(unix)]
impl MasterPty for AdoptedMasterPty {
    fn resize(&self, size: PtySize) -> Result<()> {
        use std::os::unix::io::AsRawFd;
        let ws = libc::winsize {
            ws_row: size.rows,
            ws_col: size.cols,
            ws_xpixel: size.pixel_width,
            ws_ypixel: size.pixel_height,
        };
        // SAFETY: valid winsize pointer passed to TIOCSWINSZ on the PTY master fd.
        if unsafe { libc::ioctl(self.file.as_raw_fd(), libc::TIOCSWINSZ, &ws) } != 0 {
            return Err(anyhow!(
                "TIOCSWINSZ failed on adopted PTY: {}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(())
    }

    fn get_size(&self) -> Result<PtySize> {
        use std::os::unix::io::AsRawFd;
        let mut ws = libc::winsize {
            ws_row: 0,
            ws_col: 0,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        // SAFETY: valid winsize out-pointer passed to TIOCGWINSZ on the PTY master fd.
        if unsafe { libc::ioctl(self.file.as_raw_fd(), libc::TIOCGWINSZ, &mut ws) } != 0 {
            return Err(anyhow!(
                "TIOCGWINSZ failed on adopted PTY: {}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(PtySize {
            rows: ws.ws_row,
            cols: ws.ws_col,
            pixel_width: ws.ws_xpixel,
            pixel_height: ws.ws_ypixel,
        })
    }

    fn try_clone_reader(&self) -> Result<Box<dyn Read + Send>> {
        Ok(Box::new(self.file.try_clone()?))
    }

    fn take_writer(&self) -> Result<Box<dyn Write + Send>> {
        Ok(Box::new(self.file.try_clone()?))
    }

    fn process_group_leader(&self) -> Option<libc::pid_t> {
        use std::os::unix::io::AsRawFd;
        let pgrp = unsafe { libc::tcgetpgrp(self.file.as_raw_fd()) };
        if pgrp > 0 {
            Some(pgrp)
        } else {
            None
        }
    }

    fn as_raw_fd(&self) -> Option<std::os::unix::io::RawFd> {
        use std::os::unix::io::AsRawFd;
        Some(self.file.as_raw_fd())
    }
}

#[cfg(unix)]
#[derive(Debug)]
struct AdoptedChild {
    pid: u32,
    exited: Option<portable_pty::ExitStatus>,
}

#[cfg(unix)]
impl AdoptedChild {
    fn decode_wait_status(status: libc::c_int) -> portable_pty::ExitStatus {
        if libc::WIFEXITED(status) {
            portable_pty::ExitStatus::with_exit_code(libc::WEXITSTATUS(status) as u32)
        } else if libc::WIFSIGNALED(status) {
            portable_pty::ExitStatus::with_signal(&format!("signal {}", libc::WTERMSIG(status)))
        } else {
            portable_pty::ExitStatus::with_exit_code(1)
        }
    }
}

#[cfg(unix)]
impl portable_pty::ChildKiller for AdoptedChild {
    fn kill(&mut self) -> std::io::Result<()> {
        if let Some(pid) = signalable_pid(self.pid) {
            let rc = unsafe { libc::kill(pid, libc::SIGKILL) };
            if rc != 0 {
                let err = std::io::Error::last_os_error();
                if err.raw_os_error() != Some(libc::ESRCH) {
                    return Err(err);
                }
            }
        }
        Ok(())
    }

    fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
        Box::new(AdoptedChild {
            pid: self.pid,
            exited: self.exited.clone(),
        })
    }
}

#[cfg(unix)]
impl portable_pty::Child for AdoptedChild {
    fn try_wait(&mut self) -> std::io::Result<Option<portable_pty::ExitStatus>> {
        if let Some(ref st) = self.exited {
            return Ok(Some(st.clone()));
        }
        let mut status: libc::c_int = 0;
        let rc = unsafe { libc::waitpid(self.pid as libc::pid_t, &mut status, libc::WNOHANG) };
        if rc == 0 {
            Ok(None)
        } else if rc == self.pid as libc::pid_t {
            let st = Self::decode_wait_status(status);
            self.exited = Some(st.clone());
            Ok(Some(st))
        } else {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::ECHILD) {
                let st = portable_pty::ExitStatus::with_exit_code(0);
                self.exited = Some(st.clone());
                Ok(Some(st))
            } else {
                Err(err)
            }
        }
    }

    fn wait(&mut self) -> std::io::Result<portable_pty::ExitStatus> {
        if let Some(ref st) = self.exited {
            return Ok(st.clone());
        }
        let mut status: libc::c_int = 0;
        let rc = unsafe { libc::waitpid(self.pid as libc::pid_t, &mut status, 0) };
        if rc == self.pid as libc::pid_t {
            let st = Self::decode_wait_status(status);
            self.exited = Some(st.clone());
            Ok(st)
        } else {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::ECHILD) {
                let st = portable_pty::ExitStatus::with_exit_code(0);
                self.exited = Some(st.clone());
                Ok(st)
            } else {
                Err(err)
            }
        }
    }

    fn process_id(&self) -> Option<u32> {
        Some(self.pid)
    }
}

/// Adopt an inherited PTY master fd and live child PID after an in-place
/// `execve()` hot-upgrade (Unix only).
#[cfg(unix)]
pub fn adopt_pty(master_fd: i32, child_pid: u32) -> Result<PtyContext> {
    use std::os::unix::io::FromRawFd;

    agent_yes::hot_upgrade::set_cloexec(master_fd)
        .map_err(|e| anyhow!("Failed to re-set FD_CLOEXEC on adopted PTY fd {master_fd}: {e}"))?;

    // SAFETY: `master_fd` was inherited from the pre-execve wrapper and is now
    // exclusively owned by this AdoptedMasterPty.
    let file = unsafe { std::fs::File::from_raw_fd(master_fd) };
    let master: Box<dyn MasterPty + Send> = Box::new(AdoptedMasterPty { file });
    let mut reader = master.try_clone_reader()?;
    let writer = master.take_writer()?;
    let child: Box<dyn portable_pty::Child + Send + Sync> = Box::new(AdoptedChild {
        pid: child_pid,
        exited: None,
    });

    let (output_tx, output_rx) = mpsc::unbounded_channel::<String>();
    thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let mut partial = Vec::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let combined;
                    let bytes: &[u8] = if partial.is_empty() {
                        &buf[..n]
                    } else {
                        partial.extend_from_slice(&buf[..n]);
                        combined = std::mem::take(&mut partial);
                        &combined
                    };
                    let (valid, leftover) = extract_valid_utf8(bytes);
                    if !valid.is_empty() && output_tx.send(valid.to_string()).is_err() {
                        break;
                    }
                    partial = leftover.to_vec();
                }
                Err(e) => {
                    debug!("Adopted PTY read error: {}", e);
                    break;
                }
            }
        }
    });

    Ok(PtyContext {
        master,
        child,
        output_rx,
        writer: Arc::new(Mutex::new(writer)),
    })
}

#[cfg(not(unix))]
pub fn adopt_pty(_master_fd: i32, _child_pid: u32) -> Result<PtyContext> {
    Err(anyhow!(
        "PTY hot-upgrade adopt mode is only supported on Unix"
    ))
}

/// Spawn an agent process in a PTY
pub async fn spawn_agent(
    cli: &str,
    args: &[String],
    config: &CliConfig,
    cwd: &str,
    verbose: bool,
    resume_scope: Option<&(std::path::PathBuf, std::path::PathBuf)>,
) -> Result<PtyContext> {
    let pty_system = native_pty_system();

    // Get terminal size from parent or use defaults
    let (cols, rows) = get_terminal_size();
    debug!("Using terminal size: {}x{}", cols, rows);

    // Create PTY with actual terminal size
    let pair = pty_system.openpty(PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    })?;

    // Destructure to get separate ownership of master and slave
    let master = pair.master;
    let slave = pair.slave;

    // Determine the binary to run
    let binary = config.binary.as_ref().map(|s| s.as_str()).unwrap_or(cli);

    // Resolve it to an absolute path BEFORE handing it to portable-pty, so an
    // entry in the cwd that happens to share the CLI's name can never shadow the
    // real binary and abort the forked child (issue #138 — see resolve_program).
    // Honour a per-CLI PATH override from `config.env`: that's the PATH the child
    // would actually see, so it must be the one we search.
    let path_override = config.env.get("PATH").and_then(|raw| {
        let mut unresolved = false;
        let value = expand_env_vars(raw, &mut unresolved);
        if unresolved {
            None
        } else {
            Some(value)
        }
    });
    let binary = resolve_program(binary, path_override.as_deref())?;
    let binary = binary.as_str();

    // Build command - inherits parent environment by default
    // On Windows a native exe is launched directly so multi-line arguments
    // survive; only a .cmd/.bat shim (or a name PATH+PATHEXT couldn't resolve)
    // goes through cmd.exe /c, which needs the shell but cuts the command line
    // at the first newline — see resolve_program.
    #[cfg(target_os = "windows")]
    let mut cmd = if is_native_windows_exe(binary) {
        CommandBuilder::new(binary)
    } else {
        let mut c = CommandBuilder::new("cmd.exe");
        c.arg("/c");
        c.arg(binary);
        c
    };
    // Unix: the agent starts under nice(1) at its nice already (see nice_prefix);
    // where that is not possible it is reniced from outside after the spawn.
    #[cfg(unix)]
    let nice = agent_nice_value();
    #[cfg(unix)]
    let niced_by = nice_prefix(nice);
    #[cfg(unix)]
    let mut cmd = match &niced_by {
        Some([program, flag, increment]) => {
            let mut c = CommandBuilder::new(program);
            c.arg(flag);
            c.arg(increment);
            c.arg(binary);
            c
        }
        None => CommandBuilder::new(binary),
    };
    #[cfg(not(any(unix, target_os = "windows")))]
    let mut cmd = CommandBuilder::new(binary);
    for arg in args {
        cmd.arg(arg);
    }

    // Set working directory (passed from main to ensure consistency)
    cmd.cwd(cwd);

    // Tag the agent's env with our pid so a nested `ay` launched from inside this
    // agent inherits it as its parent_pid — this is what builds the agent>subagent
    // tree in `ay ls` and the console. Mirrors ts/index.ts.
    cmd.env("AGENT_YES_PID", std::process::id().to_string());

    // A caller-injected AGENT_YES_AGENT_ID (from `ay serve`'s /api/spawn) is for
    // THIS agent's record only (pid_store::new_agent_id reads it from our env).
    // Strip it from the wrapped CLI's env so the agent's subagents (a nested `ay`)
    // don't inherit it and register under the same id — which would make that id
    // ambiguous. Our own process env still carries it for new_agent_id().
    cmd.env_remove("AGENT_YES_AGENT_ID");

    // Strip the parent Claude Code session markers so the wrapped CLI is a CLEAN
    // top-level session. Without this, an `ay claude` launched from inside another
    // Claude Code session inherits CLAUDE_CODE_CHILD_SESSION — the child claude then
    // disables transcript saving ("⚠ Transcript saving is off …") — and
    // CLAUDE_CODE_SSE_PORT/SESSION_ID make it attach to the parent's stale session.
    // AGENT_YES_PID is re-stamped above (not stripped here). Mirrors
    // CLAUDE_SESSION_PIN_ENV in ts/sessionEnv.ts (and freshAgentEnv in ts/serve.ts).
    for key in CLAUDE_SESSION_PIN_ENV {
        cmd.env_remove(key);
    }

    // The agent runs in a PTY (a real terminal), so advertise terminal
    // capabilities. A console/daemon-spawned agent inherits an env with no TERM/
    // COLORTERM: neither the daemon (no controlling terminal) nor the recovered
    // login-shell env (captured without a tty) carries them — those vars are set
    // by the terminal emulator, not by the shell. Without them the wrapped CLI
    // renders colorless in the web console. An agent's shell tool passes
    // TERM=dumb instead, and codex then stops at a "Continue anyway? [y/N]"
    // prompt. Replace only an unusable TERM so a terminal-launched agent keeps
    // its real values (e.g. xterm-256color, tmux).
    for (key, value) in pty_terminal_env(
        std::env::var_os("TERM").as_deref(),
        std::env::var_os("COLORTERM").as_deref(),
    ) {
        cmd.env(key, value);
    }

    // Inject per-CLI env (e.g. glm → Z.AI endpoint). Expand ${VAR} against the
    // launching env; skip entries whose vars are unset/empty so we never blank
    // out an inherited value (e.g. ANTHROPIC_AUTH_TOKEN when ZAI_API_KEY isn't
    // exported). Mirrors ts/index.ts.
    for (key, raw) in &config.env {
        let mut unresolved = false;
        let value = expand_env_vars(raw, &mut unresolved);
        if unresolved {
            continue;
        }
        cmd.env(key, value);
    }

    if verbose {
        debug!("Spawning {} ({} arguments)", cli, args.len());
    }

    info!("Starting {} agent in {}...", cli, cwd);

    // Check again at spawn. Passing the resolved path keeps a later change
    // to the original symlink from redirecting the resumed child.
    if let Some((home, original)) = resume_scope {
        anyhow::ensure!(home.canonicalize()? == *original, "Codex home changed");
        cmd.env("CODEX_HOME", original);
    }
    // Spawn the child
    let child = slave.spawn_command(cmd)?;

    // Scheduler policy: deprioritize the agent CLI so it yields CPU to the
    // interactive `ay serve` daemon (nice 0) under host load. RAISING serve's
    // priority (negative nice) needs CAP_SYS_NICE — dropped in many containers —
    // so we LOWER the agent's instead (always permitted for your own process).
    // The child's threads/descendants inherit it. Configurable via
    // AGENT_YES_AGENT_NICE (0..19, default 5, 0 = off). Mirrors ts/agentNice.ts.
    //
    // Unix: nice(1) in front of the agent (nice_prefix), else setpriority(
    // PRIO_PROCESS, nice) from here. Windows: SetPriorityClass — a mild nice
    // (1..9) maps to BELOW_NORMAL, a strong one (>=10) to IDLE, matching how the
    // TS runtime's os.setPriority collapses nice → a Windows priority class.
    #[cfg(unix)]
    if niced_by.is_none() {
        if let Some(child_pid) = child.process_id() {
            deprioritize_pid(child_pid, nice);
        }
    }
    #[cfg(windows)]
    if let Some(child_pid) = child.process_id() {
        deprioritize_pid(child_pid, agent_nice_value());
    }

    // CRITICAL: Drop the slave after spawning!
    // On Unix, keeping the slave open in the parent can cause writes to fail
    // in the child because the parent still holds references to the slave PTY.
    // This is the classic PTY programming pattern: fork, then close slave in parent.
    drop(slave);

    // Get reader and writer from master
    let mut reader = master.try_clone_reader()?;
    let writer = master.take_writer()?;

    // Create unbounded channel for PTY output.
    // IMPORTANT: Must be unbounded so the reader thread never blocks —
    // if stdout isn't being read, backpressure must NOT propagate to the
    // agent CLI. The agent must keep running regardless.
    // Memory is bounded by the 100KB output_buffer cap in context.rs.
    let (output_tx, output_rx) = mpsc::unbounded_channel::<String>();

    // Spawn reader thread
    thread::spawn(move || {
        let mut buf = [0u8; 8192]; // 8KB buffer like bun-pty
        let mut partial = Vec::new(); // Buffer for incomplete UTF-8 sequences
        #[cfg(windows)]
        let mut mode_filter = crate::conpty_mode_filter::ConptyModeFilter::default();
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break, // EOF
                Ok(n) => {
                    // Prepend any leftover partial bytes from previous read
                    let combined;
                    let bytes: &[u8] = if partial.is_empty() {
                        &buf[..n]
                    } else {
                        partial.extend_from_slice(&buf[..n]);
                        combined = std::mem::take(&mut partial);
                        &combined
                    };

                    let (valid, leftover) = extract_valid_utf8(bytes);

                    if !valid.is_empty() {
                        #[cfg(windows)]
                        let output = mode_filter.feed(valid);
                        #[cfg(not(windows))]
                        let output = valid.to_string();
                        if !output.is_empty() && output_tx.send(output).is_err() {
                            break; // Channel closed
                        }
                    }

                    // Save any trailing incomplete bytes for next read
                    partial = leftover.to_vec();
                }
                Err(e) => {
                    debug!("PTY read error: {}", e);
                    break;
                }
            }
        }
        #[cfg(windows)]
        {
            let tail = mode_filter.finish();
            if !tail.is_empty() {
                let _ = output_tx.send(tail);
            }
        }
    });

    Ok(PtyContext {
        master,
        child,
        output_rx,
        writer: Arc::new(Mutex::new(writer)),
    })
}

/// True when a TERM value names a real terminal. Unset, blank and `dumb` do
/// not: an agent's shell tool or cron often hands ay `TERM=dumb`, and a TUI
/// child then refuses to start (codex stops at `TERM is set to "dumb" ...
/// Continue anyway? [y/N]`) or draws without colour.
pub(crate) fn is_usable_term(term: Option<&std::ffi::OsStr>) -> bool {
    match term.and_then(|t| t.to_str()) {
        Some(t) => {
            let t = t.trim();
            !t.is_empty() && t != "dumb"
        }
        // Non-UTF-8 TERM: not ours to judge, keep it.
        None => term.is_some(),
    }
}

/// The TERM/COLORTERM overrides a PTY child needs. The child runs in a real
/// (xterm-emulated) terminal even when ay itself was launched without one, so
/// an unusable TERM becomes xterm-256color and a missing or blank COLORTERM
/// becomes truecolor. A real TERM the user set (tmux, screen, ...) is kept.
/// Mirrors `fillPtyTerminalEnv` in ts/sessionEnv.ts.
pub(crate) fn pty_terminal_env(
    term: Option<&std::ffi::OsStr>,
    colorterm: Option<&std::ffi::OsStr>,
) -> Vec<(&'static str, &'static str)> {
    let mut out = Vec::new();
    if !is_usable_term(term) {
        out.push(("TERM", "xterm-256color"));
    }
    let colorterm_blank = colorterm.is_none_or(|c| c.to_str().is_some_and(|c| c.trim().is_empty()));
    if colorterm_blank {
        out.push(("COLORTERM", "truecolor"));
    }
    out
}

/// Check if error is "command not found".
///
/// Used by the auto-install path; called only when `--install` triggers a
/// recovery flow, so under typical runs this is unused. Kept here rather
/// than inline to make the failure-string heuristics greppable.
#[allow(dead_code)]
pub fn is_command_not_found_error(error: &str) -> bool {
    error.contains("command not found")
        || error.contains("not recognized")
        || error.contains("No such file")
        || error.contains("not found")
}

/// Extract valid UTF-8 from a byte slice, returning (valid_string, leftover_bytes).
/// Incomplete multi-byte sequences at the end are returned as leftover.
/// Invalid bytes in the middle are skipped.
pub fn extract_valid_utf8(bytes: &[u8]) -> (&str, &[u8]) {
    match std::str::from_utf8(bytes) {
        Ok(s) => (s, &[]),
        Err(e) => {
            let valid_up_to = e.valid_up_to();
            let valid_str = std::str::from_utf8(&bytes[..valid_up_to])
                .expect("valid_up_to guarantees valid UTF-8");
            match e.error_len() {
                // Incomplete sequence at end — return as leftover for next read
                None => (valid_str, &bytes[valid_up_to..]),
                // Invalid byte in the middle — skip it, no leftover
                Some(len) => {
                    // We return just the valid prefix; the caller will discard the bad byte
                    // on next iteration via the partial buffer logic
                    (valid_str, &bytes[valid_up_to + len..])
                }
            }
        }
    }
}

/// `pid` as a `pid_t` that names exactly one ordinary process: not 0 (our own
/// group), not 1 (init), and not a `u32` that wraps negative (a group, or -1
/// for every process we may signal).
#[cfg(unix)]
fn signalable_pid(pid: u32) -> Option<libc::pid_t> {
    libc::pid_t::try_from(pid).ok().filter(|p| *p > 1)
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    #[test]
    fn only_a_single_ordinary_pid_is_signalled() {
        assert_eq!(super::signalable_pid(0), None);
        assert_eq!(super::signalable_pid(1), None);
        assert_eq!(super::signalable_pid(u32::MAX), None);
        assert_eq!(super::signalable_pid(1 << 31), None);
        assert_eq!(super::signalable_pid(1111), Some(1111));
    }

    use super::*;
    use std::sync::Mutex;

    #[tokio::test]
    async fn final_chunk_preserves_backlog_and_stops_new_writes() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        for i in 0..512 {
            tx.send(i.to_string()).unwrap();
        }
        let deadline = tokio::time::Instant::now();
        for i in 0..512 {
            assert_eq!(final_chunk(&mut rx, deadline).await, Some(i.to_string()));
            assert!(tx.is_closed());
        }
        assert!(tx.send("late".into()).is_err());
        assert_eq!(final_chunk(&mut rx, deadline).await, None);
    }

    #[tokio::test]
    async fn final_chunk_accepts_the_readers_last_bytes_before_eof() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            tokio::task::yield_now().await;
            tx.send("last".into()).unwrap();
        });
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        assert_eq!(
            final_chunk(&mut rx, deadline).await.as_deref(),
            Some("last")
        );
        assert_eq!(final_chunk(&mut rx, deadline).await, None);
    }

    #[tokio::test]
    async fn final_chunk_does_not_wait_for_an_inherited_writer() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(5);
        let next = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            final_chunk(&mut rx, deadline),
        )
        .await
        .expect("held writer stalled the final drain");
        assert_eq!(next, None);
        assert!(tx.is_closed());
    }

    // Serialize tests that mutate env vars — std::env::set_var is not thread-safe
    static ENV_MUTEX: Mutex<()> = Mutex::new(());

    // Issue #138: a cwd entry named like the agent CLI used to shadow the real
    // binary inside portable-pty, killing the forked child with
    // "fatal runtime error: assertion failed: output.write(&bytes).is_ok()".
    // resolve_program must consult PATH only, and only accept executable files.
    #[cfg(unix)]
    #[test]
    fn test_resolve_program_ignores_cwd_and_non_executables() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = std::env::temp_dir().join(format!("ay-resolve-{}", std::process::id()));
        let bin_dir = tmp.join("bin");
        let cwd_dir = tmp.join("cwd");
        std::fs::create_dir_all(&bin_dir).unwrap();
        std::fs::create_dir_all(&cwd_dir).unwrap();

        // The real, executable binary — only reachable via PATH.
        let real = bin_dir.join("ayfake");
        std::fs::write(&real, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o755)).unwrap();

        // The decoys the old code would have picked: a directory, a symlink to a
        // directory, and a non-executable file — all named like the CLI.
        std::fs::create_dir_all(cwd_dir.join("ayfake")).unwrap();
        let path = bin_dir.to_string_lossy().into_owned();

        // PATH wins over anything sitting in the cwd.
        let resolved = resolve_program("ayfake", Some(&path)).unwrap();
        assert_eq!(resolved, real.to_string_lossy());

        // A non-executable file on PATH is skipped, not returned.
        let dud_dir = tmp.join("dud");
        std::fs::create_dir_all(&dud_dir).unwrap();
        let dud = dud_dir.join("aydud");
        std::fs::write(&dud, "not executable").unwrap();
        std::fs::set_permissions(&dud, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(resolve_program("aydud", Some(&dud_dir.to_string_lossy())).is_err());

        // A directory on PATH named like the CLI is skipped too.
        assert!(resolve_program("ayfake", Some(&cwd_dir.to_string_lossy())).is_err());

        // Empty PATH entries must NOT be treated as the cwd.
        let with_empty = format!(":{path}");
        assert_eq!(
            resolve_program("ayfake", Some(&with_empty)).unwrap(),
            real.to_string_lossy()
        );

        // A name containing a separator is passed through verbatim.
        assert_eq!(
            resolve_program("./ayfake", Some(&path)).unwrap(),
            "./ayfake"
        );

        // Missing binaries produce a real error instead of a doomed spawn.
        let err = resolve_program("ay-does-not-exist", Some(&path)).unwrap_err();
        assert!(err.to_string().contains("command not found"));

        std::fs::remove_dir_all(&tmp).ok();
    }

    // Windows: a native exe must resolve to its full path (so spawn_agent can
    // launch it WITHOUT cmd.exe and a multi-line prompt survives), a .cmd shim
    // must still be recognised as one, and PATHEXT order must decide a tie.
    #[cfg(windows)]
    #[test]
    fn test_resolve_program_windows_pathext() {
        let tmp = std::env::temp_dir().join(format!("ay-resolve-{}", std::process::id()));
        let bin_dir = tmp.join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let exe = bin_dir.join("ayfake.exe");
        let cmd = bin_dir.join("ayshim.cmd");
        let both_exe = bin_dir.join("ayboth.exe");
        let both_cmd = bin_dir.join("ayboth.cmd");
        for f in [&exe, &cmd, &both_exe, &both_cmd] {
            std::fs::write(f, "").unwrap();
        }
        // A directory named like the CLI must not be mistaken for the program.
        std::fs::create_dir_all(bin_dir.join("aydir.exe")).unwrap();
        let path = bin_dir.to_string_lossy().into_owned();
        let pathext = Some(".COM;.EXE;.BAT;.CMD");

        let r = resolve_on_windows_path("ayfake", Some(&path), pathext).unwrap();
        assert_eq!(r, exe.to_string_lossy());
        assert!(is_native_windows_exe(&r));

        let r = resolve_on_windows_path("ayshim", Some(&path), pathext).unwrap();
        assert_eq!(r, cmd.to_string_lossy());
        assert!(!is_native_windows_exe(&r));

        // PATHEXT order: .EXE before .CMD.
        let r = resolve_on_windows_path("ayboth", Some(&path), pathext).unwrap();
        assert_eq!(r, both_exe.to_string_lossy());
        // A name spelled with its extension is taken as-is.
        let r = resolve_on_windows_path("ayboth.cmd", Some(&path), pathext).unwrap();
        assert_eq!(r, both_cmd.to_string_lossy());

        assert!(resolve_on_windows_path("aydir", Some(&path), pathext).is_none());
        // Unresolvable: resolve_program passes the name through so the spawn
        // falls back to cmd.exe (which does NOT count as a native exe).
        assert_eq!(
            resolve_program("ay-does-not-exist", Some(&path)).unwrap(),
            "ay-does-not-exist"
        );
        assert!(!is_native_windows_exe("ay-does-not-exist"));
        // A name with a separator is a path, not a lookup.
        assert_eq!(
            resolve_on_windows_path(r"C:\x\ayfake.exe", Some(&path), pathext).unwrap(),
            r"C:\x\ayfake.exe"
        );

        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn test_expand_env_vars() {
        let _guard = ENV_MUTEX.lock().unwrap();
        std::env::set_var("AY_TEST_KEY", "secret");
        std::env::remove_var("AY_TEST_MISSING");

        // Static text passes through, no expansion needed.
        let mut unresolved = false;
        assert_eq!(
            expand_env_vars("https://api.z.ai/api/anthropic", &mut unresolved),
            "https://api.z.ai/api/anthropic"
        );
        assert!(!unresolved);

        // ${VAR} expands against the environment.
        let mut unresolved = false;
        assert_eq!(
            expand_env_vars("Bearer ${AY_TEST_KEY}", &mut unresolved),
            "Bearer secret"
        );
        assert!(!unresolved);

        // Unset var flags unresolved so the caller can skip the assignment.
        let mut unresolved = false;
        let _ = expand_env_vars("${AY_TEST_MISSING}", &mut unresolved);
        assert!(unresolved);

        // Unterminated ${ is emitted literally and doesn't flag unresolved.
        let mut unresolved = false;
        assert_eq!(expand_env_vars("${oops", &mut unresolved), "${oops");
        assert!(!unresolved);

        // ${VAR:-default}: set var wins, unset var falls back, never unresolved.
        let mut unresolved = false;
        assert_eq!(
            expand_env_vars("${AY_TEST_KEY:-fallback}", &mut unresolved),
            "secret"
        );
        assert!(!unresolved);
        let mut unresolved = false;
        assert_eq!(
            expand_env_vars("${AY_TEST_MISSING:-z-ai/glm-5.2}", &mut unresolved),
            "z-ai/glm-5.2"
        );
        assert!(!unresolved);

        std::env::remove_var("AY_TEST_KEY");
    }

    #[test]
    fn test_claude_session_pin_env_stripped() {
        use std::ffi::OsStr;
        // The claude marker that turns transcript saving off must be in the set.
        assert!(CLAUDE_SESSION_PIN_ENV.contains(&"CLAUDE_CODE_CHILD_SESSION"));

        let mut cmd = CommandBuilder::new("true");
        // Simulate the env inherited from a parent Claude Code session…
        for key in CLAUDE_SESSION_PIN_ENV {
            cmd.env(key, "inherited");
        }
        // …alongside config that MUST survive (a non-pin CLAUDE_CODE_* var, and
        // AGENT_YES_PID which is re-stamped, not stripped).
        cmd.env("CLAUDE_CODE_MAX_OUTPUT_TOKENS", "8000");
        cmd.env("AGENT_YES_PID", "999");

        // Same removal loop the spawn path runs.
        for key in CLAUDE_SESSION_PIN_ENV {
            cmd.env_remove(key);
        }

        for key in CLAUDE_SESSION_PIN_ENV {
            assert!(cmd.get_env(key).is_none(), "{key} should be stripped");
        }
        assert_eq!(
            cmd.get_env("CLAUDE_CODE_MAX_OUTPUT_TOKENS"),
            Some(OsStr::new("8000")),
            "non-pin CLAUDE_CODE_* config must pass through"
        );
        assert_eq!(
            cmd.get_env("AGENT_YES_PID"),
            Some(OsStr::new("999")),
            "AGENT_YES_PID is re-stamped, not stripped"
        );
    }

    #[test]
    fn test_pty_terminal_env_replaces_dumb_and_missing_term() {
        use std::ffi::OsStr;
        let both = vec![("TERM", "xterm-256color"), ("COLORTERM", "truecolor")];
        // A tool shell's TERM=dumb, an unset TERM, and a blank one all get a real terminal.
        assert_eq!(pty_terminal_env(Some(OsStr::new("dumb")), None), both);
        assert_eq!(pty_terminal_env(None, None), both);
        assert_eq!(
            pty_terminal_env(Some(OsStr::new(" ")), Some(OsStr::new(""))),
            both
        );
        // COLORTERM the caller set survives even when TERM is replaced.
        assert_eq!(
            pty_terminal_env(Some(OsStr::new("dumb")), Some(OsStr::new("truecolor"))),
            vec![("TERM", "xterm-256color")]
        );
    }

    #[test]
    fn test_pty_terminal_env_keeps_a_real_term() {
        use std::ffi::OsStr;
        assert!(
            pty_terminal_env(Some(OsStr::new("tmux-256color")), Some(OsStr::new("24bit")))
                .is_empty()
        );
        assert_eq!(
            pty_terminal_env(Some(OsStr::new("screen")), None),
            vec![("COLORTERM", "truecolor")]
        );
        assert!(is_usable_term(Some(OsStr::new("xterm-256color"))));
        assert!(!is_usable_term(Some(OsStr::new("dumb"))));
        assert!(!is_usable_term(None));
    }

    #[test]
    fn test_is_command_not_found() {
        assert!(is_command_not_found_error("bash: foo: command not found"));
        assert!(is_command_not_found_error("'foo' is not recognized"));
        assert!(is_command_not_found_error("No such file or directory"));
        assert!(!is_command_not_found_error("Some other error"));
    }

    #[test]
    fn test_extract_valid_utf8_ascii() {
        let bytes = b"hello world";
        let (valid, leftover) = extract_valid_utf8(bytes);
        assert_eq!(valid, "hello world");
        assert!(leftover.is_empty());
    }

    #[test]
    fn test_extract_valid_utf8_complete_multibyte() {
        // 门 = E9 97 A8 (3 bytes)
        let bytes = "hello门world".as_bytes();
        let (valid, leftover) = extract_valid_utf8(bytes);
        assert_eq!(valid, "hello门world");
        assert!(leftover.is_empty());
    }

    #[test]
    fn test_extract_valid_utf8_split_at_first_byte() {
        // 门 = E9 97 A8 — only first byte present
        let bytes = &[b'h', b'i', 0xE9];
        let (valid, leftover) = extract_valid_utf8(bytes);
        assert_eq!(valid, "hi");
        assert_eq!(leftover, &[0xE9]);
    }

    #[test]
    fn test_extract_valid_utf8_split_at_second_byte() {
        // 门 = E9 97 A8 — first two bytes present
        let bytes = &[b'h', b'i', 0xE9, 0x97];
        let (valid, leftover) = extract_valid_utf8(bytes);
        assert_eq!(valid, "hi");
        assert_eq!(leftover, &[0xE9, 0x97]);
    }

    #[test]
    fn test_extract_valid_utf8_reassemble() {
        // Simulate split read: first chunk has partial 门, second has the rest
        let full = "hi门bye";
        let full_bytes = full.as_bytes();

        // Split at byte 3 (middle of 门: bytes 2,3,4 = E9,97,A8)
        let chunk1 = &full_bytes[..3]; // b"hi" + 0xE9
        let chunk2 = &full_bytes[3..]; // 0x97, 0xA8, b"bye"

        // First read
        let (valid1, leftover1) = extract_valid_utf8(chunk1);
        assert_eq!(valid1, "hi");
        assert_eq!(leftover1, &[0xE9]);

        // Second read: prepend leftover
        let mut combined = leftover1.to_vec();
        combined.extend_from_slice(chunk2);
        let (valid2, leftover2) = extract_valid_utf8(&combined);
        assert_eq!(valid2, "门bye");
        assert!(leftover2.is_empty());
    }

    #[test]
    fn test_extract_valid_utf8_emoji_split() {
        // 🦀 = F0 9F A6 80 (4 bytes)
        let full = "a🦀b";
        let full_bytes = full.as_bytes();

        // Split after 2 bytes of the emoji
        let chunk1 = &full_bytes[..3]; // b"a" + F0 9F
        let chunk2 = &full_bytes[3..]; // A6 80 b"b"

        let (valid1, leftover1) = extract_valid_utf8(chunk1);
        assert_eq!(valid1, "a");
        assert_eq!(leftover1, &[0xF0, 0x9F]);

        let mut combined = leftover1.to_vec();
        combined.extend_from_slice(chunk2);
        let (valid2, leftover2) = extract_valid_utf8(&combined);
        assert_eq!(valid2, "🦀b");
        assert!(leftover2.is_empty());
    }

    #[test]
    fn test_extract_valid_utf8_multiple_chinese_chars() {
        // Simulate the album 门 scenario with mixed CJK
        let text = "The album 门 loaded with 1 photo";
        let bytes = text.as_bytes();
        let (valid, leftover) = extract_valid_utf8(bytes);
        assert_eq!(valid, text);
        assert!(leftover.is_empty());
    }

    #[test]
    fn test_extract_valid_utf8_empty() {
        let (valid, leftover) = extract_valid_utf8(&[]);
        assert_eq!(valid, "");
        assert!(leftover.is_empty());
    }

    /// Verify that the unbounded channel never blocks the sender,
    /// even when the receiver isn't consuming messages.
    /// This simulates the scenario where stdout isn't being read
    /// but the agent CLI must keep running.
    #[test]
    fn test_unbounded_channel_no_backpressure() {
        let (tx, _rx) = mpsc::unbounded_channel::<String>();

        // Send many messages without reading — should never block
        for i in 0..5000 {
            tx.send(format!("output line {}\n", i))
                .expect("unbounded send should never fail while receiver exists");
        }

        // Sender completes instantly — no blocking occurred
        // (a bounded channel with blocking_send would stall here)
    }

    /// Spawn a real PTY, resize it, then verify the child shell sees the new dimensions via `stty size`.
    #[cfg(unix)]
    #[test]
    #[cfg_attr(tarpaulin, ignore)] // PTY child signals crash tarpaulin's ptrace
    fn test_pty_resize_reflected_in_child() {
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        use std::io::Read;
        use std::time::{Duration, Instant};

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .expect("openpty failed");

        let mut cmd = CommandBuilder::new("sh");
        cmd.args(["-c", "stty size"]);
        let _child = pair.slave.spawn_command(cmd).expect("spawn failed");
        drop(pair.slave);

        // Resize before the child reads its terminal attributes
        pair.master
            .resize(PtySize {
                rows: 40,
                cols: 120,
                pixel_width: 0,
                pixel_height: 0,
            })
            .expect("resize failed");

        // Read all output with a 2-second deadline
        let mut reader = pair.master.try_clone_reader().expect("clone reader failed");
        let mut output = String::new();
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut buf = [0u8; 256];
        loop {
            // Use a short timeout by setting the read to non-blocking after deadline
            if Instant::now() >= deadline {
                break;
            }
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => output.push_str(&String::from_utf8_lossy(&buf[..n])),
            }
            if output.contains('\n') {
                break;
            }
        }

        // `stty size` prints "rows cols\n"
        let trimmed = output.trim();
        assert!(
            trimmed.contains("40 120") || trimmed.ends_with("40 120"),
            "expected '40 120' in stty output, got: {:?}",
            trimmed
        );
    }

    #[test]
    #[cfg_attr(tarpaulin, ignore)] // PTY child signals crash tarpaulin's ptrace
    fn test_pty_resize_zero_guard() {
        use portable_pty::{native_pty_system, PtySize};

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .expect("openpty failed");

        // Build a PtyContext directly to test the zero-guard in resize().
        // The child just has to be *some* command that exits quickly; the test
        // only exercises the resize clamp, never reads the PTY output. `true`
        // is a Unix shell builtin and does not exist as a binary on Windows
        // (`CreateProcessW` fails with `file not found`), so branch on platform:
        // `cmd /c exit` is the Windows equivalent that exits 0 immediately.
        #[cfg(unix)]
        let child_cmd = CommandBuilder::new("true");
        #[cfg(windows)]
        let child_cmd = {
            let mut b = CommandBuilder::new("cmd");
            b.args(["/c", "exit"]);
            b
        };

        let (_, output_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let writer = pair.master.take_writer().expect("take_writer");
        let ctx = PtyContext {
            master: pair.master,
            child: pair.slave.spawn_command(child_cmd).expect("spawn"),
            output_rx,
            writer: std::sync::Arc::new(std::sync::Mutex::new(writer)),
        };
        drop(pair.slave);

        // resize(0, 0) must not panic or return an error — guard clamps to 1x1
        ctx.resize(0, 0)
            .expect("resize(0,0) should succeed via clamp");
        ctx.resize(0, 24)
            .expect("resize(0,24) should succeed via clamp");
        ctx.resize(80, 0)
            .expect("resize(80,0) should succeed via clamp");
    }

    #[test]
    fn test_parse_winsize_fresh() {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis();
        let line = format!("120 40 {}", now);
        assert_eq!(parse_winsize_line(&line), Some((120, 40)));
    }

    #[test]
    fn test_parse_winsize_clamps_below_min_cols() {
        // get_terminal_size enforces a 20-col minimum; the winsize parser
        // applies the same floor for consistency.
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis();
        let line = format!("5 24 {}", now);
        assert_eq!(parse_winsize_line(&line), Some((20, 24)));
    }

    #[test]
    fn test_parse_winsize_stale() {
        // 60s old → must be rejected.
        let stale = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis()
            .saturating_sub(60_000);
        let line = format!("120 40 {}", stale);
        assert_eq!(parse_winsize_line(&line), None);
    }

    #[test]
    fn test_parse_winsize_rejects_zero_dims() {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis();
        assert_eq!(parse_winsize_line(&format!("0 40 {}", now)), None);
        assert_eq!(parse_winsize_line(&format!("80 0 {}", now)), None);
    }

    #[test]
    fn test_parse_winsize_rejects_malformed() {
        assert_eq!(parse_winsize_line(""), None);
        assert_eq!(parse_winsize_line("not numbers here"), None);
        assert_eq!(parse_winsize_line("80 24"), None); // missing timestamp
        assert_eq!(parse_winsize_line("80 24 abc"), None);
    }

    #[test]
    fn test_read_external_winsize_missing_returns_none() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(read_external_winsize_from(dir.path(), 99_999), None);
    }

    #[test]
    fn test_read_external_winsize_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let winsize_dir = dir.path().join("winsize");
        std::fs::create_dir_all(&winsize_dir).unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis();
        std::fs::write(winsize_dir.join("12345"), format!("132 50 {}\n", now)).unwrap();
        assert_eq!(
            read_external_winsize_from(dir.path(), 12345),
            Some((132, 50))
        );
    }

    #[test]
    fn test_read_external_winsize_ignores_stale_file_on_disk() {
        // End-to-end: a file on disk older than 30s is rejected by the
        // freshness gate even though its content is otherwise valid.
        let dir = tempfile::tempdir().unwrap();
        let winsize_dir = dir.path().join("winsize");
        std::fs::create_dir_all(&winsize_dir).unwrap();
        let stale = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis()
            .saturating_sub(60_000);
        std::fs::write(winsize_dir.join("42"), format!("100 30 {}\n", stale)).unwrap();
        assert_eq!(read_external_winsize_from(dir.path(), 42), None);
    }

    #[test]
    fn test_get_terminal_size_returns_valid_dimensions() {
        let (cols, rows) = get_terminal_size();
        // Must always return at least 1x1 to be a valid terminal size
        assert!(cols >= 1, "cols must be >= 1, got {}", cols);
        assert!(rows >= 1, "rows must be >= 1, got {}", rows);
        // Should return at least the enforced minimum cols
        assert!(
            cols >= 20,
            "cols must be >= 20 (enforced minimum), got {}",
            cols
        );
    }

    #[test]
    fn test_get_terminal_size_env_override() {
        // COLUMNS/LINES env vars should take precedence
        // Hold ENV_MUTEX for the entire test to prevent races with other env-var tests
        let _guard = ENV_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
        std::env::set_var("COLUMNS", "132");
        std::env::set_var("LINES", "50");
        let (cols, rows) = get_terminal_size();
        std::env::remove_var("COLUMNS");
        std::env::remove_var("LINES");
        assert_eq!(cols, 132);
        assert_eq!(rows, 50);
    }

    #[test]
    fn test_get_terminal_size_env_override_enforces_min_cols() {
        // COLUMNS below 20 should be clamped to 20
        let _guard = ENV_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
        std::env::set_var("COLUMNS", "5");
        std::env::set_var("LINES", "24");
        let (cols, _rows) = get_terminal_size();
        std::env::remove_var("COLUMNS");
        std::env::remove_var("LINES");
        assert_eq!(cols, 20, "cols below minimum should be clamped to 20");
    }

    #[test]
    fn agent_nice_value_parses_and_clamps() {
        // Mirrors ts/agentNice.spec.ts: default 5, fractional truncates, clamps 0..19.
        let cases = [
            (None, 5),
            (Some(""), 5),
            (Some("0"), 0),
            (Some("5"), 5),
            (Some("3.9"), 3),
            (Some("19"), 19),
            (Some("25"), 19),
            (Some("-4"), 0),
            (Some("garbage"), 5),
        ];
        for (raw, want) in cases {
            match raw {
                Some(v) => std::env::set_var("AGENT_YES_AGENT_NICE", v),
                None => std::env::remove_var("AGENT_YES_AGENT_NICE"),
            }
            assert_eq!(agent_nice_value(), want, "AGENT_YES_AGENT_NICE={raw:?}");
        }
        std::env::remove_var("AGENT_YES_AGENT_NICE");
    }

    /// The agent runs at its nice from its first instruction on, through an exec
    /// chain like a `#!/usr/bin/env node` script's: no renice from outside is
    /// involved, so no exec can lose it (the macOS race nice_prefix exists for).
    #[cfg(unix)]
    #[test]
    fn nice_prefix_starts_the_agent_at_its_nice() {
        let ours = own_nice().expect("getpriority");
        assert!(nice_prefix(0).is_none(), "nice 0 turns the renice off");
        assert!(nice_prefix(ours).is_none(), "nothing to lower");
        if ours >= 19 {
            return;
        }
        // A configured nice is 1..19; the macOS runners run at -10.
        let want = (ours.max(0) + 3).min(19);
        let prefix = nice_prefix(want).expect("a nice(1) on this system");
        assert_eq!(prefix[1], "-n");
        assert_eq!(prefix[2], (want - ours).to_string());
        for _ in 0..20 {
            let out = std::process::Command::new(&prefix[0])
                .args(&prefix[1..])
                .args(["/bin/sh", "-c", "exec /bin/sh -c 'ps -o nice= -p $$'"])
                .output()
                .expect("run the agent under nice(1)");
            assert!(out.status.success(), "{out:?}");
            assert_eq!(
                String::from_utf8_lossy(&out.stdout).trim(),
                want.to_string()
            );
        }
    }

    // Runtime proof the Windows FFI actually works on this box (not just compiles):
    // spawn a benign long-lived child through the same PTY machinery the real
    // spawner uses, deprioritize it, and read the priority class back with
    // GetPriorityClass. Ignored by default because it spawns a real process and is
    // OS-specific; run with `cargo test -- --ignored deprioritize_pid`.
    #[cfg(windows)]
    #[test]
    #[ignore = "spawns a real child; run explicitly to verify the SetPriorityClass FFI"]
    fn deprioritize_pid_sets_below_normal_priority_class() {
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        use windows_sys::Win32::Foundation::{CloseHandle, FALSE};
        use windows_sys::Win32::System::Threading::{
            GetPriorityClass, OpenProcess, BELOW_NORMAL_PRIORITY_CLASS,
            PROCESS_QUERY_LIMITED_INFORMATION,
        };

        let pair = native_pty_system()
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .expect("openpty");
        // Spawn ping.exe by ABSOLUTE path: under an msys/git-bash PATH a bare
        // "cmd"/"ping" resolves to a msys shim that CreateProcessW rejects
        // ("not a valid Win32 application"). `ping -n 30` idles ~29s — long
        // enough to spawn, renice, and read the priority class back.
        let sysroot = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
        let mut cmd = CommandBuilder::new(format!("{sysroot}\\System32\\ping.exe"));
        cmd.args(["-n", "30", "127.0.0.1"]);
        let mut child = pair.slave.spawn_command(cmd).expect("spawn child");
        let pid = child.process_id().expect("child pid");

        deprioritize_pid(pid, 5); // default nice → BELOW_NORMAL

        let got = unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
            assert!(!h.is_null(), "OpenProcess (readback) failed");
            let class = GetPriorityClass(h);
            CloseHandle(h);
            class
        };

        let _ = child.kill();
        let _ = child.wait();

        assert_eq!(
            got, BELOW_NORMAL_PRIORITY_CLASS,
            "child priority class should be BELOW_NORMAL after deprioritize_pid(pid, 5)"
        );
    }
}
