// Agent lifecycle routes: /api/kill, /api/restart, /api/spawn, /api/spawn-config.
// Ports the corresponding handlers in ts/serve.ts.
//
// Scope note: /api/spawn covers plain-cwd spawns AND provisioned ones. `from`
// (clone) and `fork` (worktree) are served natively by rs/src/serve/ws.rs —
// unlike the TS daemon's codehost/provision package no repo setup script runs
// after the git operation, but the same admission gates apply (koho provision
// hook when configured, else the provisionAllowlist).

use serde_json::{json, Value};

/// CLIs `/api/spawn` accepts — the same list the runtime validates against, so
/// the console's picker can't offer something the spawn will reject.
pub use crate::supported_clis::SUPPORTED_CLIS;

/// CLIs with native structured `--stream` support (NDJSON / JSON-RPC).
pub const STREAM_CLIS: &[&str] = &[
    "claude",
    "glm",
    "codex",
    "codex-ds",
    "codex-ds-direct",
    "agy",
    "pi",
    "opencode",
    "cursor",
];

fn is_executable_file(path: &std::path::Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .map(|m| m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Detect which CLIs from `SUPPORTED_CLIS` have their backing binary installed
/// on this host's recovered login-shell PATH (or the daemon's own PATH).
pub fn detect_available_clis() -> Vec<&'static str> {
    let shell = super::shell_env::login_shell_env();
    let pathext = cfg!(windows).then(|| {
        shell
            .as_ref()
            .and_then(|env| env.get("PATHEXT").cloned())
            .or_else(|| std::env::var("PATHEXT").ok())
            .unwrap_or_else(|| DEFAULT_PATHEXT.to_string())
    });
    let mut dirs: Vec<std::path::PathBuf> = Vec::new();
    if let Some(p) = shell.as_ref().and_then(|env| env.get("PATH")) {
        dirs.extend(std::env::split_paths(p));
    }
    if let Some(p) = std::env::var_os("PATH") {
        for d in std::env::split_paths(&p) {
            if !dirs.contains(&d) {
                dirs.push(d);
            }
        }
    }
    detect_available_clis_in_dirs(&dirs, pathext.as_deref(), is_executable_file)
}

fn detect_available_clis_in_dirs(
    dirs: &[std::path::PathBuf],
    pathext: Option<&str>,
    is_exec: impl Fn(&std::path::Path) -> bool,
) -> Vec<&'static str> {
    use crate::config_loader::{load_cascading_config, ConfigFile};
    use once_cell::sync::Lazy;
    static BUILTIN: Lazy<ConfigFile> = Lazy::new(|| {
        serde_yaml::from_str(include_str!("../../default.config.yaml")).unwrap_or_default()
    });
    let mut cfg = BUILTIN.clone();
    cfg.merge(load_cascading_config());

    SUPPORTED_CLIS
        .iter()
        .copied()
        .filter(|cli| {
            let binary = cfg
                .clis
                .get(*cli)
                .and_then(|c| c.binary.as_deref())
                .filter(|b| !b.is_empty())
                .unwrap_or(*cli);
            let bin_path = std::path::Path::new(binary);
            if bin_path.is_absolute() {
                return is_exec(bin_path);
            }
            find_on_path(binary, dirs.iter().cloned(), pathext, &is_exec).is_some()
        })
        .collect()
}

/// Absolute path to an `ay`-equivalent executable.
///
/// A detached daemon (launchd/systemd) has a PATH WITHOUT ~/.bun/bin and
/// ~/.cargo/bin, so a bare "ay" fails with "Executable not found" — the exact
/// error the console used to surface on restart. In order:
///
/// 1. this very binary, when it is the `ay` command itself (a file whose stem
///    is `ay` or `agent-yes`). The daemon ships as `ayrs` today, beside a
///    runner named `agent-yes-native` (see NATIVE_RUNNER in ts/rustBinary.ts),
///    so this holds only for a binary that is the command;
/// 2. the sibling `agent-yes` that `cargo install` puts beside `ayrs`;
/// 3. `ay`, then `agent-yes`, on the recovered login-shell PATH, then on the
///    daemon's own PATH. On Windows with the extensions of PATHEXT that a
///    program can be started from, so that npm's and pnpm's `ay.cmd` shims
///    are found as well as bun's `ay.exe` (see `find_on_path`).
///
/// Cache installs may contain only `ayrs`, so the sibling is not guaranteed
/// to exist.
fn ay_bin() -> Option<std::path::PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        if is_ay_command(&exe) {
            return Some(exe);
        }
        // `ayrs` and `agent-yes` are installed side by side by `cargo install`.
        if let Some(dir) = exe.parent() {
            let sibling = dir.join(if cfg!(windows) {
                "agent-yes.exe"
            } else {
                "agent-yes"
            });
            if sibling.exists() {
                return Some(sibling);
            }
        }
    }
    let shell = super::shell_env::login_shell_env();
    let pathext = cfg!(windows).then(|| {
        shell
            .as_ref()
            .and_then(|env| env.get("PATHEXT").cloned())
            .or_else(|| std::env::var("PATHEXT").ok())
            .unwrap_or_else(|| DEFAULT_PATHEXT.to_string())
    });
    let is_file = |p: &std::path::Path| p.is_file();
    shell
        .as_ref()
        .and_then(|env| env.get("PATH"))
        .and_then(|path| ay_on_path(std::ffi::OsStr::new(path), pathext.as_deref(), is_file))
        .or_else(|| {
            std::env::var_os("PATH").and_then(|path| ay_on_path(&path, pathext.as_deref(), is_file))
        })
}

/// Whether `exe` is the `ay` command itself: its file name, without an
/// `.exe` on Windows, is `ay` or `agent-yes`.
fn is_ay_command(exe: &std::path::Path) -> bool {
    let is_exe = exe
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("exe"));
    let name = if cfg!(windows) && is_exe {
        exe.file_stem()
    } else {
        exe.file_name()
    };
    let Some(stem) = name.and_then(|n| n.to_str()) else {
        return false;
    };
    if cfg!(windows) {
        stem.eq_ignore_ascii_case("ay") || stem.eq_ignore_ascii_case("agent-yes")
    } else {
        stem == "ay" || stem == "agent-yes"
    }
}

/// What Windows takes for PATHEXT when it is not set.
#[cfg_attr(not(windows), allow(dead_code))]
const DEFAULT_PATHEXT: &str = ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC";

/// `ay`, else `agent-yes`, in the directories of `path` (see `find_on_path`).
fn ay_on_path(
    path: &std::ffi::OsStr,
    pathext: Option<&str>,
    is_file: impl Fn(&std::path::Path) -> bool,
) -> Option<std::path::PathBuf> {
    ["ay", "agent-yes"]
        .into_iter()
        .find_map(|name| find_on_path(name, std::env::split_paths(path), pathext, &is_file))
}

/// The first `<dir>/<name>` that is a file. With `pathext` (Windows), the
/// first `<dir>\<name><ext>` instead, for the directories in order and, in
/// each, the extensions of PATHEXT in order, as a command prompt looks a
/// command up. Only the extensions a program can be started from count:
/// `.com`, `.exe`, and the `.bat` and `.cmd` files that Rust starts through
/// cmd.exe with their arguments quoted for it (see `spawn_detached_windows`).
/// They are tried in small letters, as the files are named (`ay.cmd`, not
/// PATHEXT's `ay.CMD`). Empty entries of PATH are skipped.
fn find_on_path(
    name: &str,
    dirs: impl IntoIterator<Item = std::path::PathBuf>,
    pathext: Option<&str>,
    is_file: impl Fn(&std::path::Path) -> bool,
) -> Option<std::path::PathBuf> {
    const STARTABLE: [&str; 4] = [".com", ".exe", ".bat", ".cmd"];
    let extensions: Vec<String> = match pathext {
        None => vec![String::new()],
        Some(pathext) => pathext
            .split(';')
            .map(str::trim)
            .filter(|ext| {
                STARTABLE
                    .iter()
                    .any(|known| ext.eq_ignore_ascii_case(known))
            })
            .map(str::to_ascii_lowercase)
            .collect(),
    };
    dirs.into_iter()
        .filter(|dir| !dir.as_os_str().is_empty())
        .find_map(|dir| {
            extensions
                .iter()
                .map(|ext| dir.join(format!("{name}{ext}")))
                .find(|file| is_file(file))
        })
}

/// Whether Rust starts `program` through cmd.exe, as it does a `.bat` or a
/// `.cmd` file (npm's and pnpm's `ay.cmd`).
#[cfg_attr(not(windows), allow(dead_code))]
fn is_batch_file(program: &std::path::Path) -> bool {
    program
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("bat") || e.eq_ignore_ascii_case("cmd"))
}

/// Launch a detached, fully orphaned child that outlives this request AND is
/// not in the daemon's process group — a restart must survive the agent it
/// restarts, and a spawned agent must not die with the daemon.
///
/// Unix uses the classic double-fork daemonize (PERFORMANCE-EVENT 2026-08-13):
/// the intermediate child `setsid()`s, forks once more, and exits immediately —
/// so the grandchild (the actual agent) is reparented to PID 1 and this daemon
/// is NEVER its parent. No zombie can accrue here when the agent later exits.
/// The grandchild reports its pid back over a pipe (the intermediate's pid is
/// useless — it is gone by the time we return), and the intermediate itself is
/// `wait()`ed synchronously.
///
/// Windows has its own version below.
#[cfg(not(windows))]
fn spawn_detached(
    bin: &std::path::Path,
    args: &[String],
    cwd: &str,
    agent_id: Option<&str>,
) -> std::io::Result<u32> {
    spawn_detached_with_env(bin, args, cwd, agent_id, &[])
}

#[cfg(not(windows))]
fn spawn_detached_with_env(
    bin: &std::path::Path,
    args: &[String],
    cwd: &str,
    agent_id: Option<&str>,
    extra_env: &[(&str, &str)],
) -> std::io::Result<u32> {
    let mut cmd = agent_command(bin, cwd, agent_id, extra_env);
    cmd.args(args);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // pid-report pipe: the grandchild writes its pid back to the daemon.
        // Owned so every early return closes both ends; close-on-exec so a
        // concurrent spawn on another runtime thread can't inherit `wr` and
        // keep the read below from ever seeing EOF.
        use std::os::fd::AsRawFd;
        let (rd_fd, wr_fd) = cloexec_pipe()?;
        let (rd, wr) = (rd_fd.as_raw_fd(), wr_fd.as_raw_fd());
        // SAFETY: the hook runs in the forked child before exec and only makes
        // async-signal-safe calls (setsid, fork, getpid, write, close, _exit);
        // `rd`/`wr` stay open in the parent until spawn() has returned.
        unsafe {
            cmd.pre_exec(move || {
                // Intermediate: a new session + process group, so a later
                // group-kill of the daemon can't take the agent with it.
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                match libc::fork() {
                    -1 => Err(std::io::Error::last_os_error()),
                    // Grandchild: leave the intermediate's session too (that
                    // leader is about to exit), report the real pid, then exec.
                    0 => {
                        libc::setsid();
                        let pid = libc::getpid();
                        let _ = libc::write(
                            wr,
                            &pid as *const _ as *const libc::c_void,
                            std::mem::size_of::<libc::pid_t>(),
                        );
                        libc::close(wr);
                        libc::close(rd);
                        Ok(())
                    }
                    // Intermediate: exit NOW — the grandchild is reparented to
                    // PID 1 and this daemon never owns it.
                    _ => {
                        libc::close(wr);
                        libc::close(rd);
                        libc::_exit(0);
                    }
                }
            });
        }
        let mut child = cmd.spawn()?;
        drop(wr_fd);
        // The grandchild writes its pid before it execs, so this returns in
        // microseconds — or EOFs if the fork chain died, which surfaces as a
        // spawn error below.
        let mut pid_buf = [0u8; std::mem::size_of::<libc::pid_t>()];
        let mut got = 0usize;
        while got < pid_buf.len() {
            // SAFETY: `rd` is open (owned by `rd_fd`) and the pointer/length
            // name the unfilled tail of `pid_buf`.
            let n = unsafe {
                libc::read(
                    rd,
                    pid_buf[got..].as_mut_ptr() as *mut libc::c_void,
                    pid_buf.len() - got,
                )
            };
            if n > 0 {
                got += n as usize;
            } else if n < 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                continue; // interrupted — retry
            } else {
                break; // EOF (0) or a real error
            }
        }
        drop(rd_fd);
        // Reap the intermediate (it exited the moment it forked).
        let _ = child.wait();
        if got != pid_buf.len() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "detached child did not report its pid",
            ));
        }
        return Ok(i32::from_ne_bytes(pid_buf) as u32);
    }
    #[cfg(not(unix))]
    {
        return Ok(cmd.spawn()?.id());
    }
}

/// A pipe whose two ends are owned (closed on drop) and close-on-exec.
#[cfg(unix)]
fn cloexec_pipe() -> std::io::Result<(std::os::fd::OwnedFd, std::os::fd::OwnedFd)> {
    use std::os::fd::{FromRawFd, OwnedFd};
    let mut fds = [0 as libc::c_int; 2];
    #[cfg(any(target_os = "linux", target_os = "android"))]
    let rc = unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) };
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    let rc = unsafe { libc::pipe(fds.as_mut_ptr()) };
    if rc != 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: the call above just created these two descriptors.
    let ends = unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) };
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    {
        use std::os::fd::AsRawFd;
        for fd in [&ends.0, &ends.1] {
            if unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } == -1 {
                return Err(std::io::Error::last_os_error());
            }
        }
    }
    Ok(ends)
}

/// Launch a detached agent that outlives this daemon: through
/// `ay-spawn-hidden --detach` when it ships beside this binary, see
/// `spawn_detached_windows`.
#[cfg(windows)]
fn spawn_detached(
    bin: &std::path::Path,
    args: &[String],
    cwd: &str,
    agent_id: Option<&str>,
) -> std::io::Result<u32> {
    spawn_detached_with_env(bin, args, cwd, agent_id, &[])
}

#[cfg(windows)]
fn spawn_detached_with_env(
    bin: &std::path::Path,
    args: &[String],
    cwd: &str,
    agent_id: Option<&str>,
    extra_env: &[(&str, &str)],
) -> std::io::Result<u32> {
    spawn_detached_windows_with_env(
        super::service::spawn_hidden().as_deref(),
        bin,
        args,
        cwd,
        agent_id,
        extra_env,
    )
}

/// A `Command` for one detached agent: its cwd, no stdio, the user's env, and
/// the agent id the spawn response returns (AGENT_YES_AGENT_ID), so the caller
/// can match the agent when it registers.
fn agent_command(
    program: &std::path::Path,
    cwd: &str,
    agent_id: Option<&str>,
    extra_env: &[(&str, &str)],
) -> std::process::Command {
    let mut cmd = std::process::Command::new(program);
    cmd.current_dir(cwd)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    // A launchd/systemd daemon carries the bare service env (PATH without
    // ~/.bun/bin, ~/.cargo/bin, Homebrew, …) and would pass it verbatim to
    // every agent — inside which bun/user CLIs are then "command not found".
    // Overlay the recovered login-shell env instead: recovered values win,
    // daemon-only vars pass through, and on recovery failure the daemon env is
    // inherited unchanged. Mirrors freshAgentEnv in ts/serve.ts.
    if let Some(env) = super::shell_env::login_shell_env() {
        for (k, v) in env {
            cmd.env(k, v);
        }
    }
    if let Some(id) = agent_id {
        cmd.env("AGENT_YES_AGENT_ID", id);
    }
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    cmd
}

/// The Windows counterpart of the double fork.
///
/// The daemon would otherwise take its agents down in two ways: the launcher
/// that runs the daemon closes its kill-on-close Job Object when the daemon
/// exits, and oxmgr stops the daemon with `taskkill /T`, which walks the
/// parent-pid tree. `ay-spawn-hidden --detach` leaves both (see that binary's
/// docs): it starts the agent with `CREATE_BREAKAWAY_FROM_JOB`, prints its pid
/// and exits, so the agent's parent is gone.
///
/// Without a launcher (an install that predates it, or one that doesn't
/// understand `--detach`), start the agent directly with the same breakaway
/// flag. That leaves the jobs, but the agent stays this daemon's child, so a
/// `taskkill /T` of the daemon still reaches it. If the job forbids
/// breakaway too, start it inside the job, as before. A spawn never fails over
/// any of this.
#[cfg(windows)]
#[cfg_attr(not(test), allow(dead_code))]
fn spawn_detached_windows(
    launcher: Option<&std::path::Path>,
    bin: &std::path::Path,
    args: &[String],
    cwd: &str,
    agent_id: Option<&str>,
) -> std::io::Result<u32> {
    spawn_detached_windows_with_env(launcher, bin, args, cwd, agent_id, &[])
}

#[cfg(windows)]
fn spawn_detached_windows_with_env(
    launcher: Option<&std::path::Path>,
    bin: &std::path::Path,
    args: &[String],
    cwd: &str,
    agent_id: Option<&str>,
    extra_env: &[(&str, &str)],
) -> std::io::Result<u32> {
    use std::os::windows::process::CommandExt;
    use windows_sys::Win32::Foundation::ERROR_ACCESS_DENIED;
    use windows_sys::Win32::System::Threading::{CREATE_BREAKAWAY_FROM_JOB, CREATE_NO_WINDOW};

    // A batch file (npm's and pnpm's `ay.cmd`) is run by cmd.exe, which reads
    // `&`, `|` or `%` in a prompt as its own. `--batch` makes the launcher
    // start it through cmd.exe with every argument quoted for cmd.exe, and
    // refuse one it cannot hand over unchanged (a line break). Without a
    // launcher, or with one that predates `--batch` (it exits 3), Rust's own
    // Command below does the same quoting, but the agent stays our child.
    let batch = is_batch_file(bin);
    if let Some(launcher) = launcher {
        let mut cmd = agent_command(launcher, cwd, agent_id, extra_env);
        cmd.arg("--detach");
        if batch {
            cmd.arg("--batch");
        }
        cmd.arg(bin).args(args);
        match detach_via_launcher(cmd) {
            Ok(pid) => return Ok(pid),
            Err(e) => {
                // eprintln, not tracing: ayrs installs no tracing subscriber,
                // and its stderr is the daemon log.
                eprintln!("[ayrs serve] ay-spawn-hidden --detach failed ({e}); starting the agent directly")
            }
        }
    }
    let mut cmd = agent_command(bin, cwd, agent_id, extra_env);
    cmd.args(args)
        .creation_flags(CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB);
    match cmd.spawn() {
        Ok(child) => Ok(child.id()),
        Err(e) if e.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32) => {
            cmd.creation_flags(CREATE_NO_WINDOW);
            let pid = cmd.spawn()?.id();
            warn_in_job();
            Ok(pid)
        }
        Err(e) if e.kind() == std::io::ErrorKind::InvalidInput && batch => {
            Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!(
                    "{} is a batch file, and Windows cannot hand it an argument with a line break \
                     unchanged ({e}); an ay.exe ahead of it on PATH (bun's) takes such arguments",
                    bin.display()
                ),
            ))
        }
        Err(e) => Err(e),
    }
}

/// Run `ay-spawn-hidden --detach …` and return the agent pid it prints.
///
/// The launcher prints the pid and exits right after starting the agent. A
/// launcher that predates `--detach` exits 3 without printing one, which is
/// an error here so the caller can fall back. A launcher that exits 0 did
/// start the agent even if its pid line is missing, so that is not an error:
/// falling back would start a second agent. `<pid> in-job` means the
/// daemon's job refused breakaway, which is worth a warning. The pid is read on a helper
/// thread with a deadline. On timeout the reader is abandoned, never joined:
/// it ends by itself once the pipe's last writer is gone.
#[cfg(windows)]
fn detach_via_launcher(mut cmd: std::process::Command) -> std::io::Result<u32> {
    use std::io::{BufRead, Error, ErrorKind};
    cmd.stdout(std::process::Stdio::piped());
    let mut child = cmd.spawn()?;
    let stdout = child.stdout.take().expect("stdout is piped");
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let res = std::io::BufReader::new(stdout)
            .read_line(&mut line)
            .map(|_| line);
        let _ = tx.send(res);
    });
    let line = match rx.recv_timeout(std::time::Duration::from_secs(10)) {
        Ok(res) => res,
        Err(_) => Err(Error::new(
            ErrorKind::TimedOut,
            "ay-spawn-hidden did not report a pid",
        )),
    };
    let line = match line {
        Ok(line) => line,
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(e);
        }
    };
    let status = child.wait()?;
    let mut words = line.split_whitespace();
    match words.next().map(str::parse::<u32>) {
        Some(Ok(pid)) if pid > 0 => {
            if words.next() == Some("in-job") {
                warn_in_job();
            }
            Ok(pid)
        }
        _ if status.success() => {
            eprintln!("[ayrs serve] ay-spawn-hidden started the agent but reported no pid");
            Ok(child.id())
        }
        _ => Err(Error::new(
            ErrorKind::Other,
            format!("ay-spawn-hidden printed no pid ({status})"),
        )),
    }
}

/// The daemon's job forbids breakaway, so the agent just started will die
/// with the daemon after all.
#[cfg(windows)]
fn warn_in_job() {
    eprintln!(
        "[ayrs serve] this daemon's Job Object forbids breakaway: the agent will die with the \
         daemon. The ay-spawn-hidden that runs the daemon predates agent \
         breakaway; replace it (or re-run `ay serve install`) and restart the daemon"
    );
}

#[cfg(all(test, unix))]
mod spawn_detached_tests {
    use super::*;

    /// A spawned agent must outlive the daemon that spawned it.
    ///
    /// The daemon is restarted for ordinary reasons — an upgrade, a launchd
    /// KeepAlive bounce, `ayrs serve install` — and every one of those would
    /// take the whole local fleet down with it if agents shared the daemon's
    /// session or process group. The double-fork in `spawn_detached` above
    /// (intermediate setsids + forks, exits; grandchild setsids again) is the
    /// only thing preventing that, and nothing else in the tree would fail if
    /// it were dropped: agents would keep spawning and working, and the damage
    /// would only appear on the next restart.
    ///
    /// So assert the observable property rather than the call: the child must
    /// land in its OWN session, not ours.
    ///
    /// Session id comes from `libc::getsid`, NOT from `ps -o sess=` — on macOS
    /// that column prints 0 for every process, which silently turns the
    /// comparison below into 0 != 0 and fails a correct implementation.
    #[test]
    fn a_spawned_child_gets_its_own_session() {
        let sh = std::path::PathBuf::from("/bin/sh");
        let our_sid = unsafe { libc::getsid(0) };
        assert!(our_sid > 0, "could not read our own session id");

        let dir = tempfile::tempdir().unwrap();
        let ready = dir.path().join("ready");
        // Keep the child alive long enough to inspect it. `ps -o ppid=` would
        // not do as the signal: an orphan is reparented to pid 1
        // asynchronously, so reading it races. The session id is set by setsid
        // at exec time and never changes — and we read it with getsid from
        // here, where libc is already linked, rather than asking the child to
        // report it (no portable shell or perl equivalent exists).
        let pid = spawn_detached(
            &sh,
            &[
                "-c".into(),
                r#"test "$AGENT_YES_AGENT_ID" = aaaa1111aaaa && touch "$1" && sleep 5"#.into(),
                "sh".into(),
                ready.to_string_lossy().into_owned(),
            ],
            dir.path().to_str().unwrap(),
            Some("aaaa1111aaaa"),
        )
        .expect("spawn_detached succeeds");
        assert!(pid > 0, "spawn_detached returned a pid");

        for _ in 0..100 {
            if ready.exists() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert!(ready.exists(), "detached child never started");

        let child_sid = unsafe { libc::getsid(pid as libc::pid_t) };
        assert!(
            child_sid > 0,
            "could not read the child's session id (already exited?)"
        );
        assert_ne!(
            child_sid, our_sid,
            "spawn_detached put the agent in the spawner's session — a daemon \
             restart would kill every agent it ever spawned (setsid lost?)"
        );
        // setsid makes the child a session LEADER: its sid equals its own pid.
        assert_eq!(
            child_sid, pid as libc::pid_t,
            "the child is not a session leader — setsid did not take effect"
        );
    }
}

#[cfg(all(test, windows))]
mod spawn_detached_windows_tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};

    fn ping() -> PathBuf {
        PathBuf::from(std::env::var("SystemRoot").unwrap()).join("System32\\PING.EXE")
    }

    fn ping_args() -> Vec<String> {
        ["-n", "30", "127.0.0.1"].map(String::from).to_vec()
    }

    /// The launcher cargo built into this profile's output dir, which is an
    /// ancestor of this test binary (`<profile>/deps/…`, or
    /// `<profile>/build/<pkg>/<hash>/out/…` with newer cargo layouts).
    fn built_launcher() -> PathBuf {
        let exe = std::env::current_exe().unwrap();
        exe.ancestors()
            .skip(1)
            .map(|d| d.join("ay-spawn-hidden.exe"))
            .find(|p| p.is_file())
            .unwrap_or_else(|| exe.with_file_name("ay-spawn-hidden.exe"))
    }

    /// Kills the agent on drop, so a failed assertion doesn't leave it running.
    struct Agent(u32);
    impl Drop for Agent {
        fn drop(&mut self) {
            unsafe {
                let h = OpenProcess(PROCESS_TERMINATE, 0, self.0);
                if !h.is_null() {
                    TerminateProcess(h, 1);
                    CloseHandle(h);
                }
            }
        }
    }

    fn parent_pid(pid: u32) -> Option<u32> {
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap as isize == -1 {
                return None;
            }
            let mut e: PROCESSENTRY32W = std::mem::zeroed();
            e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut found = None;
            let mut ok = Process32FirstW(snap, &mut e);
            while ok != 0 {
                if e.th32ProcessID == pid {
                    found = Some(e.th32ParentProcessID);
                    break;
                }
                ok = Process32NextW(snap, &mut e);
            }
            CloseHandle(snap);
            found
        }
    }

    fn spawn(launcher: Option<&std::path::Path>) -> Agent {
        let dir = tempfile::tempdir().unwrap();
        let pid = spawn_detached_windows(
            launcher,
            &ping(),
            &ping_args(),
            dir.path().to_str().unwrap(),
            None,
        )
        .expect("spawn_detached_windows succeeds");
        let agent = Agent(pid);
        assert!(
            crate::pid_store::is_process_alive(pid),
            "agent {pid} is not running"
        );
        agent
    }

    /// The unix test above checks the agent leaves our session; here the
    /// counterpart is that the daemon is not the agent's parent, so a
    /// `taskkill /T` of the daemon can't reach it. (Leaving the daemon's Job
    /// Objects is covered by rs/tests/spawn_hidden_detach.rs.)
    #[test]
    fn through_the_launcher_the_agent_is_not_our_child() {
        let launcher = built_launcher();
        assert!(
            launcher.is_file(),
            "{} is missing: build the binaries first (cargo build)",
            launcher.display()
        );
        let agent = spawn(Some(&launcher));
        let ppid = parent_pid(agent.0).expect("agent is listed");
        assert_ne!(ppid, std::process::id(), "the daemon is the agent's parent");
        let t0 = Instant::now();
        while crate::pid_store::is_process_alive(ppid) {
            assert!(
                t0.elapsed() < Duration::from_secs(10),
                "the launcher {ppid} did not exit"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// npm's and pnpm's `ay.cmd`: a stand-in shim that writes what it would
    /// hand on (`%*`) beside itself, then stays up for a while.
    fn batch_shim(dir: &std::path::Path) -> PathBuf {
        let shim = dir.join("ay.cmd");
        std::fs::write(
            &shim,
            "@echo off\r\n>\"%~dp0args.txt\" echo(%*\r\n\"%SystemRoot%\\System32\\PING.EXE\" -n 15 127.0.0.1 >nul\r\n",
        )
        .unwrap();
        shim
    }

    fn shim_args(dir: &std::path::Path) -> String {
        let file = dir.join("args.txt");
        let t0 = Instant::now();
        loop {
            if let Ok(text) = std::fs::read_to_string(&file) {
                if text.ends_with('\n') {
                    return text.trim_end().to_string();
                }
            }
            assert!(
                t0.elapsed() < Duration::from_secs(10),
                "the shim did not write its arguments"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// The shim path end to end: through the launcher the shim is not our
    /// child, and a prompt with cmd.exe's own characters reaches `%*` quoted
    /// as one argument, with `%PATH%` not expanded.
    #[test]
    fn an_npm_shim_is_started_through_the_launcher_with_its_prompt_intact() {
        let launcher = built_launcher();
        assert!(
            launcher.is_file(),
            "{} is missing: build the binaries first (cargo build)",
            launcher.display()
        );
        let dir = tempfile::tempdir().unwrap();
        let shim = batch_shim(dir.path());
        let args: Vec<String> = [
            "--yes",
            "claude",
            "--",
            r#"fix "this" & that | more %PATH% ^x"#,
        ]
        .map(String::from)
        .to_vec();
        let pid = spawn_detached_windows(
            Some(&launcher),
            &shim,
            &args,
            dir.path().to_str().unwrap(),
            None,
        )
        .expect("the shim starts");
        let agent = Agent(pid);
        let ppid = parent_pid(agent.0).expect("the shim's cmd.exe is listed");
        assert_ne!(ppid, std::process::id(), "the daemon is the shim's parent");
        assert_eq!(
            shim_args(dir.path()),
            r#"--yes claude -- "fix ""this"" & that | more %PATH% ^x""#
        );
    }

    /// cmd.exe cannot be handed a line break: the spawn fails, and nothing runs.
    #[test]
    fn an_npm_shim_is_not_started_with_a_line_break() {
        let dir = tempfile::tempdir().unwrap();
        let shim = batch_shim(dir.path());
        let args = vec!["claude".to_string(), "one\ntwo".to_string()];
        for launcher in [Some(built_launcher()), None] {
            let err = spawn_detached_windows(
                launcher.as_deref(),
                &shim,
                &args,
                dir.path().to_str().unwrap(),
                None,
            )
            .expect_err("a line break is refused");
            assert_eq!(err.kind(), std::io::ErrorKind::InvalidInput, "{err}");
        }
        std::thread::sleep(Duration::from_millis(500));
        assert!(!dir.path().join("args.txt").exists(), "the shim ran");
    }

    /// PING.EXE stands in for a launcher that predates `--detach`: it rejects
    /// the flag and prints no pid. The agent is then started directly.
    #[test]
    fn a_launcher_without_detach_falls_back_to_a_direct_spawn() {
        let agent = spawn(Some(&ping()));
        assert_eq!(parent_pid(agent.0), Some(std::process::id()));
    }

    #[test]
    fn without_a_launcher_the_agent_is_spawned_directly() {
        let agent = spawn(None);
        assert_eq!(parent_pid(agent.0), Some(std::process::id()));
    }
}

fn bad(status: u16, msg: impl Into<String>) -> super::api::ApiResponse {
    super::api::ApiResponse {
        status,
        content_type: "text/plain".into(),
        body: super::api::Body::Full(msg.into().into_bytes()),
    }
}

fn ok_json(v: Value) -> super::api::ApiResponse {
    super::api::ApiResponse {
        status: 200,
        content_type: "application/json".into(),
        body: super::api::Body::Full(serde_json::to_vec(&v).unwrap_or_default()),
    }
}

pub fn spawn_config() -> super::api::ApiResponse {
    ok_json(json!({
        // The Rust daemon runs no spawn hook; provisioning (and its koho hook)
        // is supported natively — see rs/src/serve/ws.rs.
        "hasSpawnHook": false,
        "hasProvisionHook": crate::serve::ws::has_provision_hook(),
        "clis": SUPPORTED_CLIS,
        "availableClis": detect_available_clis(),
        "streamClis": STREAM_CLIS,
        "spawnOptions": ["model", "advisor", "effort"],
    }))
}

/// POST /api/kill {keyword} — force-kill an agent and its children.
pub fn kill(body: &str) -> super::api::ApiResponse {
    let Ok(b) = serde_json::from_str::<Value>(body) else {
        return bad(400, "invalid JSON body");
    };
    let Some(keyword) = b
        .get("keyword")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    else {
        return bad(400, "missing keyword");
    };
    if cfg!(windows) {
        return bad(501, "force-kill unsupported on a Windows serve");
    }
    let rec = match super::api::resolve_one_all(keyword) {
        Ok(r) => r,
        Err(e) => return bad(404, e),
    };
    // Only the unix block below pushes into it (Windows 501s above).
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut killed: Vec<String> = Vec::new();
    #[cfg(unix)]
    {
        // Whole process group first (takes the children with it), then the pids
        // directly in case they aren't group leaders.
        let pgid = rec
            .wrapper_pid
            .filter(|p| *p > 1)
            .and_then(|p| libc::pid_t::try_from(p).ok())
            // SAFETY: getpgid only reads the process table.
            .map(|p| unsafe { libc::getpgid(p) });
        if let Some(g) = pgid.filter(|g| *g > 1) {
            // SAFETY: plain syscall; `g > 1` keeps it to that one group.
            if unsafe { libc::kill(-g, libc::SIGKILL) } == 0 {
                killed.push(format!("group {g}"));
            }
        }
        let mut sig = |target: u32, label: String| {
            // A u32 above i32::MAX would wrap to a negative pid_t, which names
            // a group (or, as -1, every process this user owns).
            let Some(target) = libc::pid_t::try_from(target).ok().filter(|t| *t > 1) else {
                return;
            };
            // SAFETY: plain syscall to one positive pid.
            if unsafe { libc::kill(target, libc::SIGKILL) } == 0 {
                killed.push(label);
            }
        };
        sig(rec.pid, format!("pid {}", rec.pid));
        if let Some(w) = rec.wrapper_pid.filter(|w| *w != rec.pid) {
            sig(w, format!("wrapper {w}"));
        }
    }
    super::api::mark_exited(rec.pid, "force-killed via console");
    ok_json(json!({ "ok": true, "pid": rec.pid, "killed": killed }))
}

/// POST /api/restart {keyword, fresh?} — stop the agent then relaunch it,
/// resuming its session (or `--fresh` to start clean).
///
/// Restart is a multi-second flow (graceful /exit → wait → relaunch) that must
/// OUTLIVE this request and must NOT be a child of the agent it restarts, so it
/// runs as a detached `agent-yes restart` and returns immediately; the console
/// sees the old→new pid swap over /api/ls/subscribe.
pub fn restart(body: &str) -> super::api::ApiResponse {
    let Ok(b) = serde_json::from_str::<Value>(body) else {
        return bad(400, "invalid JSON body");
    };
    let Some(keyword) = b
        .get("keyword")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    else {
        return bad(400, "missing keyword");
    };
    let rec = match super::api::resolve_one_all(keyword) {
        Ok(r) => r,
        Err(e) => return bad(404, e),
    };
    let Some(bin) = ay_bin() else {
        return bad(
            500,
            "cannot locate the agent-yes executable to run the restart",
        );
    };
    let mut args = vec!["restart".to_string(), rec.pid.to_string()];
    if b.get("fresh").and_then(|v| v.as_bool()).unwrap_or(false) {
        args.push("--fresh".into());
    }
    match spawn_detached(&bin, &args, &rec.cwd, None) {
        Ok(_) => ok_json(json!({ "ok": true, "pid": rec.pid })),
        Err(e) => bad(500, format!("failed to launch restart: {e}")),
    }
}

fn spawn_option_args(cli: &str, body: &Value) -> Result<Vec<String>, String> {
    if body.get("args").is_some() {
        return Err("Remote spawn does not accept args".into());
    }
    let mut argv = Vec::new();
    for key in ["model", "advisor", "effort"] {
        let Some(value) = body.get(key) else { continue };
        let value = value
            .as_str()
            .filter(|s| {
                !s.is_empty()
                    && s.len() <= 80
                    && !s.starts_with('-')
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._:@/-".contains(&b))
            })
            .ok_or_else(|| format!("Invalid {key} for spawn"))?;
        if key == "advisor" && cli != "claude" {
            return Err("advisor requires claude".into());
        }
        if key == "effort"
            && (!matches!(value, "low" | "medium" | "high" | "xhigh")
                || !matches!(cli, "claude" | "agy"))
        {
            return Err("Invalid effort for this CLI".into());
        }
        argv.extend([format!("--{key}"), value.to_owned()]);
    }
    Ok(argv)
}

/// POST /api/spawn {cli, cwd?, prompt?, yes?, from?, branch?, create?, fork?} —
/// launch a new agent, provisioning its workspace first when asked.
///
/// `from` (owner/repo[@branch], a github URL, or any other git URL) clones into
/// the standard layout via rs/src/serve/ws.rs — native `git clone`, gated by
/// the koho provision hook / provisionAllowlist like the TS daemon. `fork`
/// makes a sibling `git worktree` off the source checkout's HEAD.
pub fn spawn(body: &str) -> super::api::ApiResponse {
    let Ok(b) = serde_json::from_str::<Value>(body) else {
        return bad(400, "invalid JSON body");
    };
    if !b.is_object() {
        return bad(400, "Expected a spawn object");
    }
    let cli = b
        .get("cli")
        .and_then(|v| v.as_str())
        .unwrap_or("claude")
        .to_string();
    if !SUPPORTED_CLIS.contains(&cli.as_str()) {
        return bad(400, format!("unsupported cli: {cli}"));
    }
    let vendor_args = match spawn_option_args(&cli, &b) {
        Ok(args) => args,
        Err(e) => return bad(400, e),
    };
    let prompt = b
        .get("prompt")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let from = b
        .get("from")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let create = b.get("create").and_then(|v| v.as_bool()).unwrap_or(false);

    // Resolve the working directory: fork > from > plain cwd. A fork/from
    // request that can't be honoured must fail LOUDLY, never fall through to a
    // plain-cwd spawn in the wrong directory.
    let mut provisioned: Option<crate::serve::ws::Provisioned> = None;
    let cwd: String;
    if let Some(fork) = b.get("fork").filter(|v| !v.is_null()) {
        let from_cwd = fork
            .get("fromCwd")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let branch = fork
            .get("branch")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if from_cwd.is_empty() || branch.is_empty() {
            return bad(400, "fork requires a non-empty fromCwd and branch");
        }
        let src = std::path::PathBuf::from(&from_cwd);
        let origin = crate::serve::ws::origin_owner_repo(&src);
        match crate::serve::ws::run_provision_hook(
            &src,
            &[
                ("KOHO_ACTION", "fork"),
                ("KOHO_FROM_CWD", &from_cwd),
                ("KOHO_BRANCH", &branch),
                (
                    "KOHO_OWNER",
                    origin.as_ref().map(|o| o.0.as_str()).unwrap_or(""),
                ),
                (
                    "KOHO_REPO",
                    origin.as_ref().map(|o| o.1.as_str()).unwrap_or(""),
                ),
            ],
        ) {
            crate::serve::ws::HookResult::Denied(detail) => {
                return bad(403, format!("provision hook denied this fork:\n{detail}"));
            }
            crate::serve::ws::HookResult::NotConfigured => {
                if let Some((owner, repo)) = &origin {
                    if !crate::serve::ws::is_provision_allowed(owner, repo) {
                        return bad(
                            403,
                            format!(
                                "forking '{owner}/{repo}' is not allowed — add the owner to \
                                 provisionAllowlist in ~/.agent-yes/config.json (or \"*\"), \
                                 or set a provisionHook to gate it yourself"
                            ),
                        );
                    }
                }
            }
            crate::serve::ws::HookResult::Allowed => {}
        }
        match crate::serve::ws::fork_worktree(&src, &branch) {
            Ok(p) => {
                cwd = p.folder.to_string_lossy().to_string();
                provisioned = Some(p);
            }
            Err((code, msg)) => return bad(code, msg),
        }
    } else if !from.is_empty() {
        let Some(src) = crate::serve::ws::parse_source(&from) else {
            return bad(400, format!("unrecognized spawn source: {from}"));
        };
        // github specs carry the branch inside `from`; the raw-clone path gets
        // it as a separate `branch` field. The explicit field wins.
        let branch = {
            let explicit = b
                .get("branch")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if explicit.is_empty() {
                src.branch.clone()
            } else {
                explicit.to_string()
            }
        };
        let root = crate::serve::ws::ws_root();
        match crate::serve::ws::run_provision_hook(
            &root,
            &[
                ("KOHO_ACTION", "from"),
                ("KOHO_SOURCE", &from),
                ("KOHO_OWNER", &src.owner),
                ("KOHO_REPO", &src.repo),
                ("KOHO_BRANCH", &branch),
            ],
        ) {
            crate::serve::ws::HookResult::Denied(detail) => {
                return bad(
                    403,
                    format!(
                        "provision hook denied '{}/{}':\n{detail}",
                        src.owner, src.repo
                    ),
                );
            }
            crate::serve::ws::HookResult::NotConfigured => {
                if !crate::serve::ws::is_provision_allowed(&src.owner, &src.repo) {
                    return bad(
                        403,
                        format!(
                            "provisioning '{}/{}' is not allowed — add the owner to \
                             provisionAllowlist in ~/.agent-yes/config.json (or \"*\"), \
                             or set a provisionHook to gate it yourself",
                            src.owner, src.repo
                        ),
                    );
                }
            }
            crate::serve::ws::HookResult::Allowed => {}
        }
        match crate::serve::ws::provision_clone(&src, &branch, create) {
            Ok(p) => {
                cwd = p.folder.to_string_lossy().to_string();
                provisioned = Some(p);
            }
            Err((code, msg)) => return bad(code, msg),
        }
    } else {
        let requested = b.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
        let plain = super::ws::resolve_spawn_cwd(requested)
            .to_string_lossy()
            .into_owned();
        // mkdir -p so a not-yet-created workspace folder doesn't ENOENT the spawn.
        if let Err(e) = std::fs::create_dir_all(&plain) {
            return bad(400, format!("cannot create cwd {plain}: {e}"));
        }
        cwd = plain;
    }
    let Some(bin) = ay_bin() else {
        return bad(
            500,
            "cannot locate the agent-yes executable to spawn an agent",
        );
    };
    let stream = b.get("stream").and_then(|v| v.as_bool()).unwrap_or(false);
    let mut args = Vec::new();
    if b.get("yes").and_then(|v| v.as_bool()).unwrap_or(false) {
        args.push("--yes".into());
    }
    if stream {
        args.push("--stream".into());
    }
    args.push(cli.clone());
    args.extend(vendor_args);
    if !prompt.is_empty() {
        // `--` so a prompt starting with a dash isn't parsed as a flag.
        args.push("--".into());
        args.push(prompt);
    }
    let extra_env: &[(&str, &str)] = if stream {
        &[
            ("AGENT_YES_STREAM_KEEP_OPEN", "1"),
            ("AGENT_YES_ATTACH", "1"),
        ]
    } else {
        &[]
    };
    let agent_id = uuid::Uuid::new_v4().simple().to_string()[..12].to_string();
    match spawn_detached_with_env(&bin, &args, &cwd, Some(&agent_id), extra_env) {
        Ok(pid) => {
            let mut res = json!({
                "ok": true,
                "pid": pid,
                "agentId": agent_id,
                "cli": cli,
                "cwd": cwd,
                "mode": if stream { "stream" } else { "pty" },
            });
            if let Some(p) = provisioned {
                res["provisioned"] =
                    json!({ "action": p.action, "folder": p.folder.to_string_lossy() });
            }
            ok_json(res)
        }
        Err(e) => bad(500, format!("failed to spawn: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn the_pid_report_pipe_is_close_on_exec() {
        use std::os::fd::AsRawFd;
        let (rd, wr) = cloexec_pipe().unwrap();
        for fd in [rd.as_raw_fd(), wr.as_raw_fd()] {
            let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
            assert!(flags != -1 && flags & libc::FD_CLOEXEC != 0);
        }
    }

    #[test]
    fn the_ay_command_is_its_own_agent_launcher() {
        use std::path::Path;
        assert!(is_ay_command(Path::new("/x/agent-yes")));
        assert!(is_ay_command(Path::new("/x/commands-ab12/ay")));
        assert!(!is_ay_command(Path::new("/x/ayrs")));
        assert!(!is_ay_command(Path::new("/x/agent-yes-native")));
        assert!(!is_ay_command(Path::new("/x/agent-yes-win32-x64.exe")));
        if cfg!(windows) {
            assert!(is_ay_command(Path::new(r"C:\x\commands-ab12\AY.EXE")));
            assert!(is_ay_command(Path::new(r"C:\x\agent-yes.exe")));
            assert!(!is_ay_command(Path::new(r"C:\x\ayrs.exe")));
        }
    }

    #[test]
    fn ay_is_found_through_pathext_as_npm_and_bun_install_it() {
        use std::path::PathBuf;
        let files = [
            "/w/npm/ay.cmd",
            "/w/npm/ay.ps1",
            "/w/npm/ay",
            "/w/bun/ay.exe",
            "/w/pnpm/agent-yes.cmd",
            "/w/bat/ay.bat",
        ];
        let is_file =
            |p: &std::path::Path| files.contains(&p.to_string_lossy().replace('\\', "/").as_str());
        let dirs = |ds: &[&str]| ds.iter().map(PathBuf::from).collect::<Vec<_>>();
        let find = |name: &str, ds: &[&str], pathext: Option<&str>| {
            find_on_path(name, dirs(ds), pathext, is_file)
                .map(|p| p.to_string_lossy().replace('\\', "/"))
        };
        // npm's and pnpm's shim: the .cmd, never the sh script or the .ps1.
        assert_eq!(
            find("ay", &["/w/npm"], Some(DEFAULT_PATHEXT)).as_deref(),
            Some("/w/npm/ay.cmd")
        );
        // PATH order first, then PATHEXT order within one directory.
        assert_eq!(
            find("ay", &["/w/bun", "/w/npm"], Some(DEFAULT_PATHEXT)).as_deref(),
            Some("/w/bun/ay.exe")
        );
        assert_eq!(
            find("ay", &["/w/npm", "/w/bun"], Some(DEFAULT_PATHEXT)).as_deref(),
            Some("/w/npm/ay.cmd")
        );
        assert_eq!(
            find("ay", &["/w/bat"], Some(".exe;.bat")).as_deref(),
            Some("/w/bat/ay.bat")
        );
        // Extensions a program cannot be started from are not taken.
        assert_eq!(find("ay", &["/w/npm"], Some(".PS1;.JS")), None);
        // An empty PATH entry is skipped, not taken for the working directory.
        assert_eq!(
            find("ay", &["", "/w/bun"], Some(DEFAULT_PATHEXT)).as_deref(),
            Some("/w/bun/ay.exe")
        );
        // Without PATHEXT (Linux, macOS) the name is taken as it is.
        assert_eq!(
            find("ay", &["/w/bun", "/w/npm"], None).as_deref(),
            Some("/w/npm/ay")
        );
        // `ay` before `agent-yes`, in every directory.
        let path = std::env::join_paths(["/w/pnpm", "/w/npm"]).unwrap();
        assert_eq!(
            ay_on_path(&path, Some(DEFAULT_PATHEXT), is_file)
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .as_deref(),
            Some("/w/npm/ay.cmd")
        );
        let path = std::env::join_paths(["/w/pnpm"]).unwrap();
        assert_eq!(
            ay_on_path(&path, Some(DEFAULT_PATHEXT), is_file)
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .as_deref(),
            Some("/w/pnpm/agent-yes.cmd")
        );
        assert!(is_batch_file(std::path::Path::new("/w/npm/ay.CMD")));
        assert!(is_batch_file(std::path::Path::new("/w/bat/ay.bat")));
        assert!(!is_batch_file(std::path::Path::new("/w/bun/ay.exe")));
    }

    #[test]
    fn kill_rejects_a_bad_body() {
        assert_eq!(kill("not json").status, 400);
        assert_eq!(kill("{}").status, 400);
        assert_eq!(kill(r#"{"keyword":""}"#).status, 400);
    }

    #[test]
    fn restart_rejects_a_bad_body() {
        assert_eq!(restart("{").status, 400);
        assert_eq!(restart("{}").status, 400);
    }

    #[test]
    fn spawn_rejects_unknown_cli() {
        assert_eq!(spawn(r#"{"cli":"nope","cwd":"/tmp"}"#).status, 400);
    }

    #[test]
    fn spawn_rejects_bad_provision_requests_before_any_side_effect() {
        // unparseable source → 400 (never falls through to a plain-cwd spawn)
        assert_eq!(
            spawn(r#"{"cli":"claude","cwd":"/tmp","from":"../evil"}"#).status,
            400
        );
        // an empty/garbled fork object is a client bug — 400, not a downgrade
        assert_eq!(
            spawn(r#"{"cli":"claude","cwd":"/tmp","fork":{"fromCwd":"","branch":"b"}}"#).status,
            400
        );
        assert_eq!(
            spawn(r#"{"cli":"claude","cwd":"/tmp","fork":{"fromCwd":"/a"}}"#).status,
            400
        );
    }

    #[test]
    fn spawn_options_produce_only_typed_vendor_arguments() {
        let options = json!({"model":"vendor/model:v1", "advisor":"model@v2", "effort":"xhigh"});
        assert_eq!(
            spawn_option_args("claude", &options).unwrap(),
            [
                "--model",
                "vendor/model:v1",
                "--advisor",
                "model@v2",
                "--effort",
                "xhigh"
            ]
        );
        for body in [
            json!({"cli":"codex","advisor":"v1"}),
            json!({"cli":"codex","effort":"low"}),
            json!({"effort":"urgent"}),
            json!({"model":"--yes"}),
            json!({"model":"a".repeat(81)}),
            json!({"advisor":"a\nb"}),
            json!({"model":null}),
            json!({"args":["--yes"]}),
        ] {
            assert_eq!(spawn(&body.to_string()).status, 400);
        }
    }

    #[test]
    fn spawn_config_lists_the_supported_clis() {
        let super::super::api::Body::Full(b) = spawn_config().body else {
            panic!("not full")
        };
        let v: Value = serde_json::from_slice(&b).unwrap();
        assert_eq!(v["spawnOptions"], json!(["model", "advisor", "effort"]));
        assert!(v["clis"].as_array().unwrap().iter().any(|c| c == "claude"));
        assert!(v["availableClis"].is_array());
        assert!(v["streamClis"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c == "agy"));
    }

    #[test]
    fn detect_available_clis_filters_to_installed_binaries() {
        let tmp = tempfile::tempdir().unwrap();
        let bin_dir = tmp.path().to_path_buf();
        let installed: std::collections::HashSet<std::path::PathBuf> =
            ["claude", "cursor-agent", "agy"]
                .into_iter()
                .map(|b| bin_dir.join(b))
                .collect();
        let found = detect_available_clis_in_dirs(&[bin_dir], None, |p| installed.contains(p));
        assert!(found.contains(&"claude"));
        assert!(found.contains(&"glm")); // uses `claude` binary
        assert!(found.contains(&"cursor")); // uses `cursor-agent` binary
        assert!(found.contains(&"agy"));
        assert!(!found.contains(&"codex"));
        assert!(!found.contains(&"qwen"));
        assert!(!found.contains(&"opencode"));
    }
}
