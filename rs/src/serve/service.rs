// Native OS-level service install for `ayrs serve`.
//
// Prefers the platform's own supervisor so the *ayrs* daemon tree stays pure
// Rust (no Node/Bun), the whole point of the Rust daemon:
//
//   macOS   -> launchd user agent  ~/Library/LaunchAgents/<LABEL>.plist
//   Linux   -> systemd user unit   ~/.config/systemd/user/<LABEL>.service
//   Windows -> Task Scheduler task <LABEL>, defined by ~/.agent-yes/<LABEL>.xml
//
// Fallback: on Linux WITHOUT a usable systemd `--user` bus (e.g. a container),
// register with oxmgr instead of failing (see the oxmgr block below). oxmgr is a
// separate supervisor process — the ayrs process it runs is still pure Rust — so
// the "no Node/Bun in ayrs" invariant holds. This mirrors how the TS `ay serve`
// is managed on such hosts.
//
// The systemd/launchd label is distinct from the oxmgr name the TS daemon
// registers (`agent-yes`), so both can be installed at once during migration.
//
// Windows shape, and why it isn't an `sc.exe` service: a real Windows service
// needs admin rights, runs in session 0, and must answer the SCM control
// dispatcher — none of which fits a per-user daemon that spawns agents in the
// user's own session. A Task Scheduler logon task is the user-level equivalent
// of a launchd agent / `systemd --user` unit. Two Windows-only wrinkles:
//
//   * Task Scheduler gives a console program a visible console window, so the
//     task launches `ay-spawn-hidden` (GUI subsystem, spawns its child with
//     CREATE_NO_WINDOW under a kill-on-close job) when that sibling binary is
//     present — the same shim `ay serve install` interposes for oxmgr.
//   * Task Scheduler cannot redirect stdout/stderr the way launchd's
//     StandardOutPath does, so the action runs a generated `.cmd` shim that
//     does the `>>` redirect into the same log files the other platforms use.

use crate::own_env::{self, in_home, own_path, own_var};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::process::Command;

pub const LABEL: &str = "com.snomiao.ayrs-serve";

/// Soft open-files limit the daemon wants. Every browser peer costs one ICE UDP
/// socket per local interface plus one for STUN, and supervisors hand out small
/// defaults (launchd: 256) that a few dozen busy — or leaked — peers exhaust.
/// Past that point `socket()` fails, and with it `getaddrinfo`, so the
/// signaling reconnect itself dies ("failed to lookup address information"
/// with DNS otherwise fine). The generated units request this figure and
/// [`raise_fd_limit`] asks for it again at startup, which also covers the oxmgr
/// fallback, a hand-copied unit, and a foreground run.
pub const WANTED_NOFILE: u64 = 65_536;

/// Raise the soft `RLIMIT_NOFILE` toward [`WANTED_NOFILE`], never above the
/// hard limit. macOS additionally rejects anything above its per-process
/// ceiling with EINVAL, so fall back to the classic OPEN_MAX before giving up.
/// Returns `(before, after)`; a failure leaves the limit alone and returns
/// `None` — it must never stop the daemon from starting.
#[cfg(unix)]
pub fn raise_fd_limit() -> Option<(u64, u64)> {
    let mut lim = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: plain libc call with a valid out-pointer.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut lim) } != 0 {
        return None;
    }
    let before = lim.rlim_cur as u64;
    for want in [WANTED_NOFILE, 10_240] {
        let want = want.min(lim.rlim_max as u64);
        if want <= before {
            return Some((before, before));
        }
        let new = libc::rlimit {
            rlim_cur: want as libc::rlim_t,
            rlim_max: lim.rlim_max,
        };
        // SAFETY: plain libc call with a valid in-pointer.
        if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &new) } == 0 {
            return Some((before, want));
        }
    }
    None
}

#[cfg(not(unix))]
pub fn raise_fd_limit() -> Option<(u64, u64)> {
    None
}

fn home() -> Result<PathBuf> {
    dirs::home_dir().context("cannot resolve home directory")
}

/// Logical command name for service registration: `"ayrs"` when invoked as
/// `ayrs`, otherwise `"ay"` (covering `ay`, `agent-yes`, `agent-yes-native`).
fn logical_command_name(argv0: Option<&str>, current_exe: &std::path::Path) -> &'static str {
    let stem = argv0
        .filter(|s| !s.is_empty())
        .and_then(|s| std::path::Path::new(s).file_stem())
        .or_else(|| current_exe.file_stem())
        .and_then(|s| s.to_str());
    if stem.is_some_and(|s| s.eq_ignore_ascii_case("ayrs")) {
        "ayrs"
    } else {
        "ay"
    }
}

/// True when `path` points into a versioned or package-internal location
/// (rustify cache, pnpm store, `node_modules`, or `agent-yes-native`) that can
/// disappear or go stale across upgrades.
fn is_ephemeral_exe_path(path: &std::path::Path) -> bool {
    let norm = path.to_string_lossy().replace('\\', "/");
    if norm.contains("/cache/bin/") || norm.starts_with("cache/bin/") {
        return true;
    }
    for comp in path.components() {
        if let std::path::Component::Normal(os) = comp {
            let s = os.to_string_lossy();
            if s.eq_ignore_ascii_case("node_modules")
                || s.eq_ignore_ascii_case(".pnpm")
                || s.starts_with("commands-")
            {
                return true;
            }
        }
    }
    if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
        if stem.eq_ignore_ascii_case("agent-yes-native") {
            return true;
        }
    }
    false
}

fn is_executable_file(path: &std::path::Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn find_stable_on_path(cmd: &str, path_env: &std::ffi::OsStr) -> Option<PathBuf> {
    #[cfg(windows)]
    let candidates = [format!("{cmd}.exe"), format!("{cmd}.cmd"), cmd.to_string()];
    #[cfg(not(windows))]
    let candidates = [cmd.to_string()];

    for dir in std::env::split_paths(path_env) {
        if !dir.is_absolute() {
            continue;
        }
        for name in &candidates {
            let candidate = dir.join(name);
            if !is_ephemeral_exe_path(&candidate) && is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

fn resolve_service_exe(
    current_exe: &std::path::Path,
    argv0: Option<&str>,
    path_env: Option<&std::ffi::OsStr>,
) -> String {
    if is_ephemeral_exe_path(current_exe) {
        let cmd = logical_command_name(argv0, current_exe);
        if let Some(path_env) = path_env {
            if let Some(stable) = find_stable_on_path(cmd, path_env) {
                return strip_verbatim(&stable.to_string_lossy());
            }
        }
    }
    strip_verbatim(&current_exe.to_string_lossy())
}

/// Absolute path to the executable the OS supervisor should launch.
///
/// Prefers a stable un-canonicalized `PATH` shim (e.g. `~/.bun/bin/ay` or
/// `/usr/local/bin/ay`) when `current_exe()` resolves inside a versioned
/// rustify cache or package-manager store, so upgrades do not leave the
/// installed daemon pinned to a stale or pruned version.
fn exe() -> Result<String> {
    let p = std::env::current_exe().context("cannot resolve current executable")?;
    let argv0 = std::env::args().next();
    let path_env = std::env::var_os("PATH").map(|path| own_path(&path));
    Ok(resolve_service_exe(
        &p,
        argv0.as_deref(),
        path_env.as_deref(),
    ))
}

/// Windows `canonicalize` returns a `\\?\C:\…` verbatim path. CreateProcess
/// accepts it, but `cmd.exe` and the Task Scheduler UI do not, so drop the
/// prefix before it gets baked into the generated files.
fn strip_verbatim(p: &str) -> String {
    p.strip_prefix(r"\\?\").unwrap_or(p).to_string()
}

fn log_dir() -> Result<PathBuf> {
    let dir = match std::env::var("AGENT_YES_HOME") {
        Ok(v) if !v.is_empty() => PathBuf::from(v),
        _ => home()?.join(".agent-yes"),
    };
    std::fs::create_dir_all(&dir).ok();
    Ok(dir)
}

/// The env name `ayrs serve --webrtc` takes its room link from (the TS side
/// uses the same name, ts/webrtcLink.ts ROOM_LINK_ENV). A command line is
/// public: `ps` shows it to every local user. A process's environment is not.
pub const ROOM_LINK_ENV: &str = "AY_WEBRTC_URL";

/// The `--webrtc` value to run with: a bare flag (`Some("")`) takes the link
/// from the env when one was given; an explicit value or no flag wins.
pub fn resolve_webrtc(flag: Option<String>, env_room: Option<String>) -> Option<String> {
    match (flag, env_room) {
        (Some(v), Some(e)) if v.is_empty() => Some(e),
        (flag, _) => flag,
    }
}

/// Args the service should run, after the executable path. Never the room
/// link: that goes into the service's env ([`service_env`]).
pub fn service_args(sighost: &str) -> Vec<String> {
    vec![
        "serve".to_string(),
        "--webrtc".to_string(),
        "--sighost".to_string(),
        sighost.to_string(),
    ]
}

/// The env the service needs: the room link for an explicit room, nothing
/// for the persisted one.
pub fn service_env(webrtc: &Option<String>) -> Vec<(String, String)> {
    match webrtc {
        Some(v) if !v.is_empty() => vec![(ROOM_LINK_ENV.to_string(), v.clone())],
        _ => Vec::new(),
    }
}

/// Build the `PATH` written into Unix service units (launchd / systemd).
///
/// Preserves the installer's `PATH` (deduplicated, and without what a project
/// can put there: the daemon serves every directory) and ensures the resolved
/// executable's parent directory (e.g. `~/.bun/bin`) is included so a
/// package-upgrade `launcher.cjs` (`#!/usr/bin/env bun`) can run and
/// auto-relink cleanly under launchd/systemd's bare default environment.
#[cfg(unix)]
fn build_service_path(exe: &str, path_env: Option<&std::ffi::OsStr>) -> Option<String> {
    let mut dirs: Vec<String> = Vec::new();
    let push_unique = |dirs: &mut Vec<String>, dir: &str| {
        if !dir.is_empty() && !dirs.iter().any(|d| d == dir) {
            dirs.push(dir.to_string());
        }
    };

    if let Some(raw) = path_env {
        for p in std::env::split_paths(&own_path(raw)) {
            push_unique(&mut dirs, &p.to_string_lossy());
        }
    }
    if dirs.is_empty() {
        for fallback in ["/usr/local/bin", "/usr/bin", "/bin"] {
            push_unique(&mut dirs, fallback);
        }
    }
    if let Some(parent) = std::path::Path::new(exe).parent() {
        let parent_str = parent.to_string_lossy();
        if !parent_str.is_empty() && !dirs.iter().any(|d| d == parent_str.as_ref()) {
            dirs.insert(0, parent_str.into_owned());
        }
    }

    if dirs.is_empty() {
        None
    } else {
        Some(dirs.join(":"))
    }
}

/// Full environment written into the installed service unit: [`service_env`]
/// plus preserved `PATH` on Unix.
fn service_unit_env(
    webrtc: &Option<String>,
    exe: &str,
    path_env: Option<&std::ffi::OsStr>,
) -> Vec<(String, String)> {
    let env = service_env(webrtc);
    #[cfg(unix)]
    let mut env = env;
    #[cfg(unix)]
    if let Some(path) = build_service_path(exe, path_env) {
        env.push(("PATH".to_string(), path));
    }
    #[cfg(not(unix))]
    let _ = (exe, path_env);
    env
}

/// A one-way fingerprint of the room link, so the receipt can tell two rooms
/// apart without holding the secret.
fn room_fingerprint(webrtc: &Option<String>) -> Option<String> {
    use sha2::{Digest, Sha256};
    let v = webrtc.as_deref().filter(|v| !v.is_empty())?;
    let d = Sha256::digest(v.as_bytes());
    Some(d.iter().take(8).map(|b| format!("{b:02x}")).collect())
}

// --- run receipt ----------------------------------------------------------
// The default installed daemon runs `ayrs serve --webrtc …` with NO local HTTP
// port, so `install` can't probe a `/api/version` endpoint the way the TS
// `ay serve install` does to decide "already running the latest version". So
// instead the running daemon drops a small receipt at startup recording its
// version + pid + the service args it was launched with. `install` reads it to
// answer the same question — same intent, file instead of HTTP.

/// What the currently-running ayrs daemon recorded about itself at startup.
#[derive(Serialize, Deserialize)]
struct RunReceipt {
    /// `CARGO_PKG_VERSION` of the binary that is actually running.
    version: String,
    /// The daemon's pid, so a stale receipt (daemon crashed/stopped) is ignored.
    pid: u32,
    /// The `service_args` the daemon was launched with, to compare config.
    args: Vec<String>,
    /// [`room_fingerprint`] of its explicit room link: the link itself is not
    /// in `args`. Absent in older receipts, which then never match.
    #[serde(default)]
    room: Option<String>,
    /// The error log the service launcher gave this daemon. Absent when it was
    /// not started by the Windows launcher, or by one from before this field.
    #[serde(default)]
    err_log: Option<String>,
}

/// Set by the Windows launcher: the logs it picked for this run.
const OUT_LOG_ENV: &str = "AYRS_OUT_LOG";
const ERR_LOG_ENV: &str = "AYRS_ERR_LOG";

fn receipt_path() -> Result<PathBuf> {
    Ok(log_dir()?.join(".ayrs-serve.receipt"))
}

/// Record what this process is running so a later `ayrs serve install` can skip
/// a redundant teardown+reinstall when we're already the current version+config.
/// Best-effort: a missing/unwritable receipt just means `install` won't no-op.
pub fn write_run_receipt(args: &[String], webrtc: &Option<String>) {
    let receipt = RunReceipt {
        version: env!("CARGO_PKG_VERSION").to_string(),
        pid: std::process::id(),
        args: args.to_vec(),
        room: room_fingerprint(webrtc),
        err_log: std::env::var(ERR_LOG_ENV).ok().filter(|p| !p.is_empty()),
    };
    // Owner-only: the args hold the --webrtc room link and its secret.
    if let (Ok(path), Ok(body)) = (receipt_path(), serde_json::to_string(&receipt)) {
        let _ = crate::serve::write_private(&path, &body);
    }
}

fn read_run_receipt() -> Option<RunReceipt> {
    let txt = std::fs::read_to_string(receipt_path().ok()?).ok()?;
    serde_json::from_str(&txt).ok()
}

/// Pure decision: does `r` describe a live daemon on THIS binary's version with
/// THESE exact service args? Split out from [`already_current`] (which reads the
/// file) so the version/args/liveness logic is unit-testable without touching
/// the real receipt path. Mirrors the TS `runningVer === current && sameConfig`.
fn receipt_is_current(
    r: &RunReceipt,
    desired_args: &[String],
    desired_room: &Option<String>,
) -> bool {
    r.version == env!("CARGO_PKG_VERSION")
        && r.args == desired_args
        && r.room == room_fingerprint(desired_room)
        && crate::pid_store::is_process_alive(r.pid)
}

/// True when a daemon is already running THIS binary's version with THESE exact
/// service args and room — the condition under which `install` is a no-op. Minus the TS
/// boot-autostart re-assert, which native launchd/systemd units already guarantee.
fn already_current(desired_args: &[String], desired_room: &Option<String>) -> bool {
    // A daemon run by hand has no unit; installing over it is as before.
    #[cfg(target_os = "macos")]
    if let Some(unit) = unit_path()
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
    {
        if !unit_is_current(&unit) {
            return false;
        }
    }
    read_run_receipt().is_some_and(|r| receipt_is_current(&r, desired_args, desired_room))
}

#[cfg(target_os = "macos")]
fn unit_path() -> Result<PathBuf> {
    Ok(home()?
        .join("Library/LaunchAgents")
        .join(format!("{LABEL}.plist")))
}

#[cfg(target_os = "linux")]
fn unit_path() -> Result<PathBuf> {
    Ok(home()?
        .join(".config/systemd/user")
        .join(format!("{LABEL}.service")))
}

#[cfg(windows)]
fn unit_path() -> Result<PathBuf> {
    // Kept beside the logs rather than in a system location: the task XML is a
    // user-owned artifact, and `log_dir()` already honours AGENT_YES_HOME.
    Ok(log_dir()?.join(format!("{LABEL}.xml")))
}

/// The `.cmd` shim the task actually launches — it exists solely to give the
/// daemon the stdout/stderr redirect Task Scheduler can't do itself.
#[cfg(windows)]
fn script_path() -> Result<PathBuf> {
    Ok(log_dir()?.join(format!("{LABEL}.cmd")))
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
fn unit_path() -> Result<PathBuf> {
    bail!(
        "`ayrs serve` service management is only supported on macOS (launchd), \
         Linux (systemd --user) and Windows (Task Scheduler)"
    )
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// `Background` makes macOS throttle the daemon's CPU and I/O, and what it starts.
/// On a busy host a viewer's handshake then runs out of time: the room is hosted,
/// but the console never connects. A person waits for this daemon, so it runs like
/// an app.
#[cfg(target_os = "macos")]
const PROCESS_TYPE: &str = "  <key>ProcessType</key><string>Interactive</string>";

/// Whether the installed unit can stay as it is when nothing else changed: a unit
/// from before [`PROCESS_TYPE`] cannot, or `install` would call it up to date.
#[cfg(target_os = "macos")]
fn unit_is_current(unit: &str) -> bool {
    unit.contains(PROCESS_TYPE.trim_start())
}

#[cfg(target_os = "macos")]
fn render_unit(
    exe: &str,
    args: &[String],
    env: &[(String, String)],
    out_log: &str,
    err_log: &str,
) -> String {
    let mut prog = String::new();
    for a in std::iter::once(&exe.to_string()).chain(args.iter()) {
        prog.push_str(&format!("    <string>{}</string>\n", xml_escape(a)));
    }
    let mut vars = String::new();
    if !env.is_empty() {
        vars.push_str("  <key>EnvironmentVariables</key>\n  <dict>\n");
        for (k, v) in env {
            vars.push_str(&format!(
                "    <key>{}</key><string>{}</string>\n",
                xml_escape(k),
                xml_escape(v)
            ));
        }
        vars.push_str("  </dict>\n");
    }
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{LABEL}</string>
  <key>ProgramArguments</key>
  <array>
{prog}  </array>
{vars}  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
{PROCESS_TYPE}
  <key>SoftResourceLimits</key>
  <dict><key>NumberOfFiles</key><integer>{nofile}</integer></dict>
  <key>StandardOutPath</key><string>{out}</string>
  <key>StandardErrorPath</key><string>{err}</string>
</dict>
</plist>
"#,
        prog = prog,
        vars = vars,
        nofile = WANTED_NOFILE,
        out = xml_escape(out_log),
        err = xml_escape(err_log),
    )
}

#[cfg(target_os = "linux")]
fn render_unit(
    exe: &str,
    args: &[String],
    env: &[(String, String)],
    _out: &str,
    _err: &str,
) -> String {
    let quoted: Vec<String> = args
        .iter()
        .map(|a| format!("'{}'", a.replace('\'', "'\\''")))
        .collect();
    // `Environment="K=V"`: backslash and quote are escaped inside the quotes,
    // and `%` is doubled so systemd does not read it as a specifier.
    let vars: String = env
        .iter()
        .map(|(k, v)| {
            let kv = format!("{k}={v}")
                .replace('\\', "\\\\")
                .replace('"', "\\\"")
                .replace('%', "%%");
            format!("Environment=\"{kv}\"\n")
        })
        .collect();
    format!(
        "[Unit]\n\
         Description=agent-yes Rust serve daemon (ayrs)\n\
         After=network-online.target\n\n\
         [Service]\n\
         Type=simple\n\
         {vars}\
         ExecStart='{exe}' {args}\n\
         Restart=always\n\
         RestartSec=5\n\
         LimitNOFILE={nofile}\n\n\
         [Install]\n\
         WantedBy=default.target\n",
        exe = exe,
        args = quoted.join(" "),
        nofile = WANTED_NOFILE,
    )
}

/// `DOMAIN\user` for the task's principal and logon trigger. Task Scheduler
/// accepts a bare username too, but the qualified form is what its own exports
/// use and it stays unambiguous on a domain-joined box.
///
/// Asked of `whoami`, by full path because MSYS puts another one on PATH. In an
/// SSH session USERDOMAIN is `WORKGROUP`, which names no account, and `schtasks`
/// rejects the task after the old one is already gone. The variables are the
/// fallback, also for a name `whoami` prints in a code page we cannot read.
#[cfg(windows)]
fn current_user() -> String {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
    let whoami = std::path::Path::new(&root).join("System32\\whoami.exe");
    if let Ok(out) = in_home(&mut Command::new(whoami)).output() {
        if let Ok(name) = String::from_utf8(out.stdout) {
            if out.status.success() && name.contains('\\') {
                return name.trim().to_string();
            }
        }
    }
    let user = std::env::var("USERNAME").unwrap_or_default();
    match std::env::var("USERDOMAIN") {
        Ok(d) if !d.is_empty() && !user.is_empty() => format!("{d}\\{user}"),
        _ => user,
    }
}

/// `ay-spawn-hidden.exe` next to this binary, if it shipped with this install.
#[cfg(windows)]
pub(crate) fn spawn_hidden() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let p = exe.parent()?.join("ay-spawn-hidden.exe");
    p.is_file().then_some(p)
}

/// (Command, Arguments) for the task's `<Exec>` action.
///
/// `cmd.exe /d /c call "<script>"` rather than `/c "<script>"`: when the string
/// after `/c` starts with a quote, cmd strips the outer pair, which would break
/// a home directory containing a space. `call` puts a bare token first, so the
/// quoting survives. `/d` skips AutoRun registry commands.
#[cfg(windows)]
fn task_action(script: &std::path::Path) -> (String, String) {
    let inner = format!("/d /c call \"{}\"", script.display());
    match spawn_hidden() {
        // The shim is GUI-subsystem, so Task Scheduler allocates it no console
        // at all, and it starts cmd with CREATE_NO_WINDOW — nothing flashes.
        Some(l) => (
            strip_verbatim(&l.to_string_lossy()),
            format!("cmd.exe {inner}"),
        ),
        None => ("cmd.exe".to_string(), inner),
    }
}

/// How many log pairs the launcher tries before giving up.
#[cfg(windows)]
const LOG_PAIRS: usize = 5;

/// The (stdout, stderr) logs the launcher may use, in order of preference:
/// `ayrs-serve.log`, then `ayrs-serve.2.log` and so on.
#[cfg(windows)]
fn log_pairs(dir: &std::path::Path) -> Vec<(PathBuf, PathBuf)> {
    (1..=LOG_PAIRS)
        .map(|n| {
            let n = if n == 1 {
                String::new()
            } else {
                format!(".{n}")
            };
            (
                dir.join(format!("ayrs-serve{n}.log")),
                dir.join(format!("ayrs-serve{n}.err.log")),
            )
        })
        .collect()
}

/// The `.cmd` the task runs: the daemon with its output appended to the first
/// of `logs` that can be opened.
///
/// `>>` opens a file deny-write, so it fails while anything else has the file
/// open for writing, and then cmd does not start the daemon at all. Agents
/// started by a daemon from before [`keep_logs_from_children`] inherited its
/// log handles and hold them until they exit, which can be days. The choice is
/// made here rather than at install time so that a restart after a crash and a
/// start at logon get past them too.
#[cfg(windows)]
fn render_launcher_cmd(
    exe: &str,
    args: &[String],
    env: &[(String, String)],
    logs: &[(PathBuf, PathBuf)],
) -> String {
    // `%` is the one character batch re-interprets inside a quoted token.
    let q = |s: &str| format!("\"{}\"", s.replace('%', "%%"));
    let set = |k: &str, v: &str| format!("set {}\r\n", q(&format!("{k}={v}")));
    let argv: Vec<String> = args.iter().map(|a| q(a)).collect();
    let vars: String = env.iter().map(|(k, v)| set(k, v)).collect();
    let redirect = format!(">> \"%{OUT_LOG_ENV}%\" 2>> \"%{ERR_LOG_ENV}%\"");
    let pick: String = logs
        .iter()
        .map(|(out, err)| {
            format!(
                "{}{}( type nul {redirect} ) 2>nul && goto run\r\n",
                set(OUT_LOG_ENV, &out.to_string_lossy()),
                set(ERR_LOG_ENV, &err.to_string_lossy()),
            )
        })
        .collect();
    format!(
        "@echo off\r\n\
         rem Generated by `ayrs serve install` — regenerated on every install.\r\n\
         rem Task Scheduler cannot redirect stdio, so the redirect lives here.\r\n\
         {vars}\
         rem A log another program still holds cannot be opened: use the next one.\r\n\
         {pick}\
         :run\r\n\
         {exe} {args} {redirect}\r\n",
        exe = q(exe),
        args = argv.join(" "),
    )
}

/// Task Scheduler 1.2 XML. Element order follows the schema sequence that the
/// Task Scheduler UI itself exports — the parser rejects a reordered `Settings`.
#[cfg(windows)]
fn render_task_xml(user: &str, command: &str, arguments: &str) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>agent-yes Rust serve daemon (ayrs)</Description>
    <URI>\{label}</URI>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>{user}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>{user}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>{command}</Command>
      <Arguments>{arguments}</Arguments>
    </Exec>
  </Actions>
</Task>
"#,
        label = LABEL,
        user = xml_escape(user),
        command = xml_escape(command),
        arguments = xml_escape(arguments),
    )
}

#[cfg(windows)]
fn render_unit(
    exe: &str,
    args: &[String],
    env: &[(String, String)],
    out_log: &str,
    err_log: &str,
) -> String {
    // The XML names the shim; the shim's script is written separately by
    // install() from the same exe/args/env, so both stay in sync.
    let script = script_path().unwrap_or_else(|_| PathBuf::from(format!("{LABEL}.cmd")));
    let _ = (exe, args, env, out_log, err_log);
    let (command, arguments) = task_action(&script);
    render_task_xml(&current_user(), &command, &arguments)
}

/// Stop the task's running instance, and return once its daemon is gone.
///
/// `schtasks /end` returns as soon as the stop is *requested*, and it ends only
/// the program the task started. With `ay-spawn-hidden.exe` that takes the
/// daemon down through its job object. Without it the program is cmd.exe, and
/// the daemon lives on: it keeps its room, so a replacement would wait for it
/// forever while the install looks successful. Such a daemon is ended here.
#[cfg(windows)]
fn stop_task() {
    let _ = in_home(&mut Command::new("schtasks"))
        .args(["/end", "/tn", LABEL])
        .output();
    let Ok(path) = receipt_path() else { return };
    let Some(receipt) = read_run_receipt() else {
        return;
    };
    let grace = std::time::Duration::from_secs(3);
    let Some(daemon) = RunningProcess::open_writer_of(&path, receipt.pid) else {
        return;
    };
    if daemon.wait(grace) {
        return;
    }
    // Someone may also run `ayrs serve --webrtc` by hand, which writes the same
    // receipt. That one is left alone: only the launcher names an error log.
    // Receipts from before that field tell by the logs only a service writes.
    let managed = receipt.err_log.is_some()
        || log_dir().is_ok_and(|dir| log_pairs(&dir).iter().any(|(_, err)| is_held(err)));
    if managed {
        daemon.end();
        daemon.wait(grace);
    }
}

/// Whether another process has `path` open.
#[cfg(windows)]
fn is_held(path: &std::path::Path) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    path.exists()
        && std::fs::OpenOptions::new()
            .append(true)
            .share_mode(0)
            .open(path)
            .is_err()
}

/// An open handle to a process, so its pid cannot be reused under us.
#[cfg(windows)]
struct RunningProcess(std::os::windows::io::OwnedHandle);

#[cfg(windows)]
impl RunningProcess {
    /// Process `pid`, if it is the one that wrote `receipt`. A process that
    /// started after the file was written only inherited the number.
    fn open_writer_of(receipt: &std::path::Path, pid: u32) -> Option<Self> {
        use std::os::windows::{fs::MetadataExt, io::FromRawHandle};
        use windows_sys::Win32::Foundation::FILETIME;
        use windows_sys::Win32::System::Threading::{
            GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
            PROCESS_TERMINATE,
        };
        let written = std::fs::metadata(receipt).ok()?.last_write_time();
        let access = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE | PROCESS_TERMINATE;
        // SAFETY: plain Win32 calls; the handle is owned as soon as it is valid.
        let handle = unsafe { OpenProcess(access, 0, pid) };
        if handle.is_null() {
            return None;
        }
        let process = Self(unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(handle) });
        let zero = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
        let ok =
            unsafe { GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) };
        let created = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
        (ok != 0 && created <= written).then_some(process)
    }

    /// True once the process has exited, false if it still runs at `timeout`.
    fn wait(&self, timeout: std::time::Duration) -> bool {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
        use windows_sys::Win32::System::Threading::WaitForSingleObject;
        // SAFETY: the handle is open for as long as `self`.
        unsafe {
            WaitForSingleObject(self.0.as_raw_handle(), timeout.as_millis() as u32) == WAIT_OBJECT_0
        }
    }

    /// End this process only. The agents it started are left running.
    fn end(&self) {
        use std::os::windows::io::AsRawHandle;
        // SAFETY: as in `wait`.
        unsafe {
            windows_sys::Win32::System::Threading::TerminateProcess(self.0.as_raw_handle(), 1);
        }
    }
}

/// Stop the daemon's children from inheriting its log handles.
///
/// The launcher's redirect hands us inheritable handles, and Windows gives a
/// child every inheritable handle, whatever its own stdio is set to. An agent
/// then keeps the logs open after the daemon is gone, and the next daemon's
/// launcher cannot open them. A child whose stdio is explicitly inherited still
/// gets it: std duplicates the handle for that.
#[cfg(windows)]
pub fn keep_logs_from_children() {
    use windows_sys::Win32::System::Console::{
        GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    };
    for id in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        // SAFETY: GetStdHandle has no preconditions.
        make_private(unsafe { GetStdHandle(id) });
    }
}

#[cfg(windows)]
fn make_private(handle: windows_sys::Win32::Foundation::HANDLE) {
    use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
    // SAFETY: a missing or invalid handle only makes the call fail.
    unsafe {
        SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0);
    }
}

/// Start the registered task and wait until its daemon has written something.
/// Returns the logs it writes to.
///
/// `schtasks /run` reports only that the *launch* was accepted, and the task's
/// exit code surfaces as a locale-dependent "Last Result" line. Watching the
/// error logs grow instead is locale-independent and proves the daemon actually
/// reached its startup banner.
#[cfg(windows)]
fn start_task(logs: &[(PathBuf, PathBuf)]) -> Result<(PathBuf, PathBuf)> {
    let size = |p: &PathBuf| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
    let sizes: Vec<u64> = logs.iter().map(|(_, err)| size(err)).collect();
    run("schtasks", &["/run", "/tn", LABEL])
        .with_context(|| format!("{LABEL} is not registered — run `ayrs serve install`"))?;
    for _ in 0..100 {
        for (pair, before) in logs.iter().zip(&sizes) {
            if size(&pair.1) > *before {
                return Ok(pair.clone());
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    bail!(
        "task {LABEL} was started, but the daemon produced no output within 10s — run \
         `ayrs serve install` to renew its launcher, or inspect {} and \
         `schtasks /query /tn {LABEL} /fo LIST /v`",
        logs[0].1.display()
    )
}

/// `schtasks /xml` only reads UTF-16 — a UTF-8 file fails with a bare
/// "The task XML is malformed", so encode explicitly rather than `fs::write`.
#[cfg(windows)]
fn write_utf16(path: &std::path::Path, body: &str) -> Result<()> {
    let mut bytes = vec![0xFF, 0xFE]; // UTF-16LE BOM
    for u in body.encode_utf16() {
        bytes.extend_from_slice(&u.to_le_bytes());
    }
    std::fs::write(path, bytes)?;
    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
fn render_unit(_e: &str, _a: &[String], _v: &[(String, String)], _o: &str, _r: &str) -> String {
    String::new()
}

fn run(cmd: &str, args: &[&str]) -> Result<String> {
    let out = in_home(&mut Command::new(cmd))
        .args(args)
        .output()
        .with_context(|| format!("failed to run `{cmd}`"))?;
    let mut s = String::from_utf8_lossy(&out.stdout).into_owned();
    s.push_str(&String::from_utf8_lossy(&out.stderr));
    if !out.status.success() {
        bail!("`{cmd} {}` failed: {}", args.join(" "), s.trim());
    }
    Ok(s)
}

// --- oxmgr fallback -------------------------------------------------------
// On Linux WITHOUT a systemd `--user` bus (e.g. a container: `systemctl --user`
// fails with "Failed to connect to bus … $DBUS_SESSION_BUS_ADDRESS and
// $XDG_RUNTIME_DIR not defined"), there is no native user supervisor to talk to.
// Rather than fail, fall back to oxmgr — the same supervisor the TS `ay serve`
// uses. This does NOT reintroduce a Node/Bun process into the *ayrs* daemon tree
// (oxmgr is a separate supervisor; the process it runs is still pure-Rust ayrs).

/// The oxmgr-managed process name. Matches the TS daemon's convention and stays
/// distinct from it (`agent-yes`), so both can be registered during migration.
const OXMGR_NAME: &str = "ayrs-serve";

/// `which`-style PATH lookup for an executable (Linux fallback only).
fn which(bin: &str) -> Option<String> {
    let path = own_path(&own_var("PATH")?);
    for dir in std::env::split_paths(&path) {
        let candidate = dir.join(bin);
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().into_owned());
        }
    }
    None
}

/// The oxmgr binary to exec. `bun add -g oxmgr` puts a `#!/usr/bin/env node`
/// JS launcher on PATH that only spawns the native binary it vendors at
/// `<pkg>/vendor/oxmgr`; on a bun-only host (no node) that launcher dies with
/// "env: 'node': No such file or directory". Exec the vendored binary directly
/// when the PATH entry resolves to such a launcher. Mirrors the TS
/// `resolveOxmgrBin` (ts/nodeRuntime.ts).
fn oxmgr_bin() -> Option<String> {
    let bin = which("oxmgr")?;
    Some(vendored_oxmgr(std::path::Path::new(&bin)).unwrap_or(bin))
}

fn vendored_oxmgr(bin: &std::path::Path) -> Option<String> {
    let real = std::fs::canonicalize(bin).ok()?;
    let ext = real.extension()?.to_str()?;
    if !matches!(ext, "js" | "cjs" | "mjs") {
        return None;
    }
    let exe = if cfg!(windows) { "oxmgr.exe" } else { "oxmgr" };
    let vendored = real.parent()?.parent()?.join("vendor").join(exe);
    vendored
        .is_file()
        .then(|| vendored.to_string_lossy().into_owned())
}

/// `--env K=V` pairs forwarding ay's own settings (AGENT_YES_* / AY_*) to the
/// oxmgr-managed process: oxmgr runs it with its long-lived daemon's env, not
/// the env of the shell that ran install. The CF_TURN_* relay credentials the
/// share host reads are forwarded too; per-session names and room join secrets
/// are left out. Keep in sync with the TS `isDaemonEnvName`.
fn daemon_env_flags(env: impl Iterator<Item = (String, String)>) -> Vec<String> {
    const EXCLUDE: &[&str] = &[
        "AGENT_YES_PID",
        "AGENT_YES_AGENT_ID",
        "AGENT_YES_CWD",
        "AGENT_YES_CLI",
        "AGENT_YES_ATTACH",
        "AGENT_YES_UPDATED",
        // The package directory rustify's launcher names to the native `ay`
        // it starts: it describes one start of one command, not the host.
        "AGENT_YES_PACKAGE_ROOT",
        "AGENT_YES_PORTLESS_CHILD",
        "AGENT_YES_REPORT_PARENT",
        "AGENT_YES_DAEMON_MANAGER",
        "AGENT_YES_NO_PM_BOOTSTRAP",
        "AGENT_YES_FORCE_SEND",
        "AGENT_YES_SEND_RAW",
        "AGENT_YES_SEND_NO_WAIT",
        "AY_TERM_TOKEN",
        "AY_CH_NAME",
        "AY_CH_LINK",
        "AY_ROOM",
        "AY_ROOM_URL",
        "AY_JOIN_SECRET",
    ];
    let mut pairs: Vec<(String, String)> = env
        .filter(|(k, v)| {
            !v.is_empty()
                && (k == "CF_TURN_KEY_ID"
                    || k == "CF_TURN_API_TOKEN"
                    || k.starts_with("AGENT_YES_")
                    || k.starts_with("AY_"))
                && k.bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
                && !EXCLUDE.contains(&k.as_str())
        })
        .collect();
    pairs.sort();
    pairs
        .into_iter()
        .flat_map(|(k, v)| ["--env".to_string(), format!("{k}={v}")])
        .collect()
}

/// Is a usable systemd user bus present? Probe with a cheap read-only call — if
/// the bus is unreachable this fails with the same connection error `install`
/// would hit, so a `false` here reliably means "don't use systemd --user".
#[cfg(target_os = "linux")]
fn systemd_user_available() -> bool {
    in_home(&mut Command::new("systemctl"))
        .args(["--user", "show-environment"])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// POSIX single-quote a token so oxmgr's shell-style word splitting keeps it
/// intact (verified: oxmgr parses `'a b'` as one arg). Safe-charset tokens pass
/// through unquoted for readability. Guards against spaces in the exe path
/// (e.g. an unusual install dir) or a future arg.
fn sh_quote(s: &str) -> String {
    let safe = !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/._-+@:=".contains(&b));
    if safe {
        s.to_string()
    } else {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

/// The single command string oxmgr's `start <COMMAND>` positional expects; oxmgr
/// splits it (shell-style) into program + args (verified: stores command=`…/ayrs`,
/// args=[…]). Each token is shell-quoted so spaces/specials survive the split.
fn oxmgr_command(exe: &str, args: &[String]) -> String {
    std::iter::once(sh_quote(exe))
        .chain(args.iter().map(|a| sh_quote(a)))
        .collect::<Vec<_>>()
        .join(" ")
}

/// Register (or re-register) `ayrs serve` under oxmgr with restart-on-crash.
/// No `--health-cmd` here: unlike the Bun daemon (which could freeze its JS
/// loop while alive) ayrs has no "alive-but-wedged" failure mode, so
/// restart-always is sufficient supervision. ayrs does stamp the shared
/// `.serve-heartbeat` (serve/heartbeat.rs) so a daemon installed by the
/// TypeScript `ay serve install` — which registers `ay serve healthcheck` and
/// then delegates to this binary — is seen as alive rather than wedged.
fn oxmgr_install(oxmgr: &str, exe: &str, args: &[String], env: &[(String, String)]) -> Result<()> {
    // oxmgr's first command starts its daemon, which hands its own env to all it runs.
    let _ = in_home(&mut Command::new(oxmgr))
        .args(["delete", OXMGR_NAME])
        .output(); // idempotent
    let cmd = oxmgr_command(exe, args);
    // Where systemd would start it, not the directory of this shell.
    let cwd = own_env::home().to_string_lossy().into_owned();
    let mut env_flags = daemon_env_flags(std::env::vars());
    env_flags.extend(
        env.iter()
            .flat_map(|(k, v)| ["--env".to_string(), format!("{k}={v}")]),
    );
    let mut argv: Vec<&str> = vec![
        "start",
        &cmd,
        "--name",
        OXMGR_NAME,
        "--cwd",
        &cwd,
        "--restart",
        "always",
        "--max-restarts",
        "20",
    ];
    argv.extend(env_flags.iter().map(String::as_str));
    run(oxmgr, &argv)?;
    Ok(())
}

/// Redact the room secret from a browser share URL (`#room:e1.<secret>` or
/// `#room:e1.<secret>@host` -> `#room:***` or `#room:***@host`), preserving
/// the origin, path, room id, and custom signaling host while keeping the
/// secret out of terminal and log output.
fn redact_browser_url(url: &str) -> String {
    let Some((base, frag)) = url.split_once('#') else {
        return url.to_string();
    };
    let Some((room, rest)) = frag.split_once(':') else {
        return format!("{base}#***");
    };
    match rest.rsplit_once('@') {
        Some((_, host)) => format!("{base}#{room}:***@{host}"),
        None => format!("{base}#{room}:***"),
    }
}

/// The room link a rendered native unit was installed with (`AY_WEBRTC_URL` in a
/// launchd plist, a systemd `Environment=` line or the Windows `.cmd` shim), or
/// `None` for the persisted-room install that carries none.
pub fn parse_unit_room_link(unit: &str) -> Option<String> {
    let plist_key = format!("<key>{ROOM_LINK_ENV}</key><string>");
    if let Some(i) = unit.find(&plist_key) {
        let rest = &unit[i + plist_key.len()..];
        let end = rest.find("</string>")?;
        return Some(
            rest[..end]
                .replace("&lt;", "<")
                .replace("&gt;", ">")
                .replace("&amp;", "&"),
        );
    }
    let prefix = format!("{ROOM_LINK_ENV}=");
    for line in unit.lines() {
        let line = line.trim();
        if let Some(kv) = line
            .strip_prefix("Environment=\"")
            .and_then(|l| l.strip_suffix('"'))
        {
            if let Some(v) = kv.strip_prefix(&prefix) {
                // Undo render_unit's escaping: `\\`, `\"` and `%%`.
                let mut out = String::new();
                let mut chars = v.chars().peekable();
                while let Some(c) = chars.next() {
                    match (c, chars.peek()) {
                        ('\\', Some(&n)) if n == '\\' || n == '"' => {
                            out.push(n);
                            chars.next();
                        }
                        ('%', Some('%')) => {
                            out.push('%');
                            chars.next();
                        }
                        _ => out.push(c),
                    }
                }
                return Some(out);
            }
        }
        if let Some(v) = line
            .strip_prefix(&format!("set \"{prefix}"))
            .and_then(|l| l.strip_suffix('"'))
        {
            return Some(v.to_string());
        }
    }
    None
}

/// The browser console URL (secret included) of the installed native service, for
/// `ay serve status --show`. `Ok(None)` when no native unit exists or it runs the
/// persisted room, so the caller can fall back to the existing behaviour.
pub fn reveal_installed_console() -> Result<Option<String>> {
    #[cfg(windows)]
    let path = script_path()?;
    #[cfg(not(windows))]
    let path = unit_path()?;
    let unit = std::fs::read_to_string(&path).ok();
    // An oxmgr install keeps no native unit; its room link lives in a private file.
    let saved = oxmgr_room_path()
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok());
    reveal_console_from(unit.as_deref(), saved.as_deref(), oxmgr_registered)
}

/// Whether oxmgr still lists the `ayrs serve` registration. False when oxmgr is
/// missing or the entry was removed outside `ay serve uninstall`.
fn oxmgr_registered() -> bool {
    let Some(oxmgr) = oxmgr_bin() else {
        return false;
    };
    in_home(&mut Command::new(oxmgr))
        .arg("list")
        .output()
        .map(|o| {
            o.status.success()
                && String::from_utf8_lossy(&o.stdout)
                    .lines()
                    .any(|l| line_names_service(l, OXMGR_NAME))
        })
        .unwrap_or(false)
}

/// Whether `line` of `oxmgr list` names exactly `name`: the token must be
/// bounded by whitespace, table borders, quotes, commas or colons, so a longer
/// registration such as `ayrs-serve-backup` does not count.
fn line_names_service(line: &str, name: &str) -> bool {
    let is_delim = |c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '|' | '"' | '\'' | ',' | ':' | '│' | '┃' | '{' | '}' | '[' | ']'
            )
    };
    line.match_indices(name).any(|(i, m)| {
        line[..i].chars().next_back().is_none_or(is_delim)
            && line[i + m.len()..].chars().next().is_none_or(is_delim)
    })
}

/// The reveal rule, over the already-read sources: the native unit's room link
/// wins, then the one an oxmgr install saved, but only while `oxmgr_registered`
/// says the oxmgr service is still there (the file outlives a registration removed
/// outside `ay serve uninstall`).
fn reveal_console_from(
    unit: Option<&str>,
    saved_room: Option<&str>,
    oxmgr_registered: impl FnOnce() -> bool,
) -> Result<Option<String>> {
    let room = unit.and_then(parse_unit_room_link).or_else(|| {
        saved_room
            .map(|r| r.trim().to_string())
            .filter(|r| !r.is_empty())
            .filter(|_| oxmgr_registered())
    });
    let Some(room) = room else {
        return Ok(None);
    };
    let (_webrtc_url, browser_url) =
        super::share::resolve_share_urls(Some(&room), super::share::DEFAULT_SIGHOST)?;
    Ok(Some(browser_url))
}

/// Where an oxmgr install saves its explicit room link (owner-only), because an
/// oxmgr registration carries it only as a process env var that nothing can
/// read back. Removed with the service and by any native (re)install.
fn oxmgr_room_path() -> Result<PathBuf> {
    Ok(log_dir()?.join(".serve-room-link"))
}

fn format_install_console_line(browser_url: &str, show_secrets: bool) -> String {
    if show_secrets {
        format!("console: {browser_url}")
    } else {
        format!(
            "console: {} (secret hidden; run `ay serve status --show` to reveal)",
            redact_browser_url(browser_url)
        )
    }
}

pub fn install(webrtc: &Option<String>, sighost: &str) -> Result<()> {
    let path = unit_path()?;
    let exe = exe()?;
    let args = service_args(sighost);
    let env = service_unit_env(webrtc, &exe, std::env::var_os("PATH").as_deref());

    // Idempotent re-run: if the daemon is already up on THIS binary's version
    // with THESE exact args, skip the teardown+reinstall entirely — restarting
    // it would drop every connected browser to re-assert what's already true.
    // (Mirrors `ay serve install`'s up-to-date no-op.) An upgraded binary or a
    // config change fails this check and falls through to the roll-forward below.
    if already_current(&args, webrtc) {
        println!(
            "{LABEL} already running v{} (up to date)",
            env!("CARGO_PKG_VERSION")
        );
        return Ok(());
    }

    let (_webrtc_url, browser_url) = super::share::resolve_share_urls(webrtc.as_deref(), sighost)?;
    let dir = log_dir()?;
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut out_log = dir.join("ayrs-serve.log");
    let err_log = dir.join("ayrs-serve.err.log");

    let body = render_unit(
        &exe,
        &args,
        &env,
        &out_log.to_string_lossy(),
        &err_log.to_string_lossy(),
    );

    // Write the native unit + load it. Factored into a closure so the Linux
    // branch can choose it OR the oxmgr fallback without writing a stray unit
    // file when systemd isn't usable.
    let write_native_unit = || -> Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        // Reinstalling over a loaded unit: unload first so the new definition
        // actually takes effect instead of silently keeping the old one running.
        let _ = uninstall_quiet();
        // Windows needs two files, not one: Task Scheduler can't do launchd's
        // StandardOutPath redirect, so the task action runs a generated `.cmd`
        // shim that appends to the same logs; and `schtasks /xml` only accepts
        // UTF-16, so the task definition goes through write_utf16.
        #[cfg(windows)]
        {
            let script = script_path()?;
            std::fs::write(
                &script,
                render_launcher_cmd(&exe, &args, &env, &log_pairs(&dir)),
            )?;
            println!("wrote {}", script.display());
            write_utf16(&path, &body)?;
        }
        // Owner-only: the args hold the --webrtc room link and its secret.
        #[cfg(not(windows))]
        crate::serve::write_private(&path, &body)?;
        println!("wrote {}", path.display());
        Ok(())
    };

    #[cfg(target_os = "macos")]
    {
        write_native_unit()?;
        let uid = crate::serve::current_uid();
        run(
            "launchctl",
            &["bootstrap", &format!("gui/{uid}"), &path.to_string_lossy()],
        )?;
        run(
            "launchctl",
            &["kickstart", "-k", &format!("gui/{uid}/{LABEL}")],
        )?;
        println!("installed {LABEL} ({exe} {})", args.join(" "));
    }
    #[cfg(target_os = "linux")]
    {
        if systemd_user_available() {
            write_native_unit()?;
            run("systemctl", &["--user", "daemon-reload"])?;
            run("systemctl", &["--user", "enable", "--now", LABEL])?;
            println!("installed {LABEL} ({exe} {})", args.join(" "));
        } else if let Some(oxmgr) = oxmgr_bin() {
            // No systemd --user bus (typically a container). Supervise via oxmgr
            // instead of writing an inert unit that never loads. Also clear any
            // stray unit a prior systemd attempt may have left behind.
            let _ = std::fs::remove_file(&path);
            oxmgr_install(&oxmgr, &exe, &args, &env)?;
            if let Ok(room_file) = oxmgr_room_path() {
                match env.iter().find(|(k, _)| k == ROOM_LINK_ENV) {
                    Some((_, room)) => crate::serve::write_private(&room_file, room)?,
                    None => {
                        let _ = std::fs::remove_file(&room_file);
                    }
                }
            }
            println!("no systemd --user bus — registered with oxmgr as '{OXMGR_NAME}'");
            println!("installed {OXMGR_NAME} ({exe} {})", args.join(" "));
        } else {
            bail!(
                "no systemd --user bus and no oxmgr on PATH.\n  \
                 Install oxmgr (bun add -g oxmgr) or run this yourself under a supervisor:\n    \
                 {exe} {}",
                args.join(" ")
            );
        }
    }
    #[cfg(windows)]
    {
        write_native_unit()?;
        run(
            "schtasks",
            &[
                "/create",
                "/tn",
                LABEL,
                "/xml",
                &path.to_string_lossy(),
                "/f",
            ],
        )?;
        // /create only registers it; the logon trigger won't fire until the next
        // sign-in, so start it now the way launchctl kickstart / systemd --now do.
        out_log = start_task(&log_pairs(&dir))?.0;
        if spawn_hidden().is_none() {
            eprintln!(
                "note: ay-spawn-hidden.exe was not found next to ayrs.exe, so the task \
                 launches cmd.exe directly and a console window will appear at logon."
            );
        }
    }

    let show_secrets = std::env::var("AY_SHOW_SECRETS").ok().as_deref() == Some("1")
        && super::stdout_is_terminal();
    println!(
        "{}",
        format_install_console_line(&browser_url, show_secrets)
    );
    println!("logs: {}", out_log.display());
    Ok(())
}

fn uninstall_quiet() -> Result<()> {
    if let Ok(room_file) = oxmgr_room_path() {
        let _ = std::fs::remove_file(room_file);
    }
    #[cfg(target_os = "macos")]
    {
        let uid = crate::serve::current_uid();
        let _ = in_home(&mut Command::new("launchctl"))
            .args(["bootout", &format!("gui/{uid}/{LABEL}")])
            .output();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = in_home(&mut Command::new("systemctl"))
            .args(["--user", "disable", "--now", LABEL])
            .output();
        // Also drop the oxmgr fallback registration, if any (harmless no-op when
        // absent). Covers the container path where install() used oxmgr.
        if let Some(oxmgr) = oxmgr_bin() {
            let _ = in_home(&mut Command::new(oxmgr))
                .args(["delete", OXMGR_NAME])
                .output();
        }
    }
    #[cfg(windows)]
    {
        // Both are no-ops when the task isn't there.
        stop_task();
        let _ = in_home(&mut Command::new("schtasks"))
            .args(["/delete", "/tn", LABEL, "/f"])
            .output();
    }
    Ok(())
}

pub fn uninstall() -> Result<()> {
    uninstall_quiet()?;
    // Drop the run receipt too: leaving it behind (with a now-dead pid) is
    // harmless for `already_current`'s liveness check, but removing it keeps the
    // state clean and avoids a stale version lingering on disk.
    if let Ok(receipt) = receipt_path() {
        let _ = std::fs::remove_file(receipt);
    }
    let path = unit_path()?;
    if path.exists() {
        std::fs::remove_file(&path)?;
        println!("removed {}", path.display());
    } else {
        println!("{LABEL} uninstalled (or was not installed)");
    }
    #[cfg(windows)]
    if let Ok(script) = script_path() {
        if script.exists() {
            std::fs::remove_file(&script)?;
            println!("removed {}", script.display());
        }
    }
    Ok(())
}

// --- restart ---------------------------------------------------------------

/// The supervisor invocation `restart` issues, as (program, args). Split out so
/// a test pins the exact command — on macOS the `-k` is the whole feature: plain
/// `launchctl kickstart` starts the service only if it is NOT already running,
/// so dropping the flag turns a restart into a silent no-op against a live
/// daemon (and the stale binary keeps serving).
#[cfg(target_os = "macos")]
fn restart_argv(uid: u32) -> (String, Vec<String>) {
    (
        "launchctl".to_string(),
        vec![
            "kickstart".to_string(),
            "-k".to_string(),
            format!("gui/{uid}/{LABEL}"),
        ],
    )
}

#[cfg(target_os = "linux")]
fn restart_argv() -> (String, Vec<String>) {
    (
        "systemctl".to_string(),
        vec![
            "--user".to_string(),
            "restart".to_string(),
            LABEL.to_string(),
        ],
    )
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn exec_restart(prog: &str, args: &[String]) -> Result<String> {
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    run(prog, &refs)
}

/// A restart only manages an EXISTING registration — it never writes a unit —
/// so a missing one is a user error, not something to paper over by installing.
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
fn ensure_installed(path: &std::path::Path) -> Result<()> {
    if path.exists() {
        return Ok(());
    }
    bail!(
        "{LABEL} is not installed ({} missing) — run `ayrs serve install` first",
        path.display()
    )
}

/// Bounce the installed daemon in place, keeping the unit exactly as it is.
///
/// This is the command to run after `bun run build:rs` replaces the binary at
/// the path the unit already names: the supervisor re-execs that path, so the
/// new build takes over without rewriting (or re-deciding) any config. Unlike
/// `install`, it never recomputes the service args, so it can't silently rotate
/// the room or change the sighost — and unlike `uninstall`+`install`, it leaves
/// boot-autostart untouched.
///
/// Safe for the local fleet: agents are spawned into their own session by
/// `spawn_detached` (see `serve/control.rs`, asserted by
/// `a_spawned_child_gets_its_own_session`), so bouncing the daemon does not take
/// the agents it spawned down with it.
pub fn restart() -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        let path = unit_path()?;
        ensure_installed(&path)?;
        let uid = crate::serve::current_uid();
        let (prog, args) = restart_argv(uid);
        // A plist can exist without ever having been bootstrapped (hand-copied,
        // or a `bootout` that left the file); kickstart then fails with "Could
        // not find service". `install` is what loads it, so point there.
        exec_restart(&prog, &args)
            .with_context(|| format!("{LABEL} is not loaded — run `ayrs serve install`"))?;
        println!("restarted {LABEL}");
    }
    #[cfg(target_os = "linux")]
    {
        if systemd_user_available() {
            let path = unit_path()?;
            ensure_installed(&path)?;
            let (prog, args) = restart_argv();
            exec_restart(&prog, &args)?;
            println!("restarted {LABEL}");
        } else if let Some(oxmgr) = oxmgr_bin() {
            // Same fallback `install` uses on a host with no systemd --user bus
            // (typically a container). oxmgr's `restart` takes an already
            // registered name, so a failure here means it never was registered.
            run(&oxmgr, &["restart", OXMGR_NAME])
                .with_context(|| format!("'{OXMGR_NAME}' is not registered with oxmgr"))?;
            println!("restarted {OXMGR_NAME} (via oxmgr)");
        } else {
            bail!("no systemd --user bus and no oxmgr on PATH — nothing to restart");
        }
    }
    #[cfg(windows)]
    {
        // Task Scheduler has no "restart": stop the running instance, then start
        // the task again. This path used to fall through to the unsupported-OS
        // arm below, which — once unit_path() gained a Windows branch — returned
        // Ok(()) having done nothing, so `ayrs serve restart` silently left the
        // old binary serving.
        let path = unit_path()?;
        ensure_installed(&path)?;
        stop_task();
        start_task(&log_pairs(&log_dir()?))?;
        println!("restarted {LABEL}");
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        // Bails with the "only supported on …" message.
        unit_path()?;
    }

    Ok(())
}

pub fn status() -> Result<()> {
    let path = unit_path()?;
    println!(
        "unit: {} ({})",
        path.display(),
        if path.exists() { "present" } else { "missing" }
    );
    #[cfg(target_os = "macos")]
    {
        let uid = crate::serve::current_uid();
        match run("launchctl", &["print", &format!("gui/{uid}/{LABEL}")]) {
            Ok(s) => {
                for line in s.lines() {
                    let t = line.trim();
                    if t.starts_with("state =")
                        || t.starts_with("pid =")
                        || t.starts_with("last exit code")
                    {
                        println!("{t}");
                    }
                }
            }
            Err(_) => println!("state = not loaded"),
        }
    }
    #[cfg(target_os = "linux")]
    {
        if systemd_user_available() {
            let s = in_home(&mut Command::new("systemctl"))
                .args(["--user", "status", LABEL])
                .output();
            if let Ok(o) = s {
                print!("{}", String::from_utf8_lossy(&o.stdout));
            }
        } else if let Some(oxmgr) = oxmgr_bin() {
            // Report the oxmgr fallback registration (the container path).
            println!("supervisor: oxmgr (no systemd --user bus)");
            let s = in_home(&mut Command::new(oxmgr)).args(["list"]).output();
            if let Ok(o) = s {
                let out = String::from_utf8_lossy(&o.stdout);
                for line in out.lines() {
                    if line.contains("NAME") || line.contains(OXMGR_NAME) {
                        println!("{line}");
                    }
                }
            }
        } else {
            println!("state = no supervisor (no systemd --user bus, no oxmgr)");
        }
    }
    #[cfg(windows)]
    {
        // Plain /fo LIST (not /v): six lines including Status and Next Run Time,
        // and no dependence on which field names this Windows locale prints.
        match run("schtasks", &["/query", "/tn", LABEL, "/fo", "LIST"]) {
            Ok(s) => {
                for line in s.lines().filter(|l| !l.trim().is_empty()) {
                    println!("{}", line.trim_end());
                }
            }
            Err(_) => println!("state = not registered"),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn oxmgr_name_match_is_exact() {
        assert!(!line_names_service("ayrs-serve-backup", "ayrs-serve"));
        assert!(!line_names_service(
            "| 3 | old-ayrs-serve | online |",
            "ayrs-serve"
        ));
        assert!(line_names_service(
            "| 2 | ayrs-serve | online | 1111 |",
            "ayrs-serve"
        ));
        assert!(line_names_service("ayrs-serve", "ayrs-serve"));
        assert!(line_names_service(
            r#"  "name": "ayrs-serve","#,
            "ayrs-serve"
        ));
        assert!(line_names_service("name: ayrs-serve", "ayrs-serve"));
    }

    use super::*;

    #[test]
    fn service_args_defaults_to_persisted_room() {
        assert_eq!(
            service_args("s.agent-yes.com"),
            vec!["serve", "--webrtc", "--sighost", "s.agent-yes.com"]
        );
    }

    fn receipt(version: &str, pid: u32) -> RunReceipt {
        RunReceipt {
            version: version.to_string(),
            pid,
            args: service_args("s.agent-yes.com"),
            room: None,
            err_log: None,
        }
    }

    #[test]
    fn receipt_current_when_version_args_and_pid_all_match() {
        // Our own pid is reliably alive; version + args match → up to date.
        let r = receipt(env!("CARGO_PKG_VERSION"), std::process::id());
        let args = service_args("s.agent-yes.com");
        assert!(receipt_is_current(&r, &args, &None));
    }

    #[test]
    fn receipt_stale_when_version_differs() {
        // An upgraded binary: the running daemon still reports the old version,
        // so install must NOT no-op (it should roll the daemon forward).
        let r = receipt("0.0.0-old", std::process::id());
        let args = service_args("s.agent-yes.com");
        assert!(!receipt_is_current(&r, &args, &None));
    }

    #[test]
    fn receipt_stale_when_config_differs() {
        // Same version, but a different sighost → a config change must reinstall.
        let r = receipt(env!("CARGO_PKG_VERSION"), std::process::id());
        let other = service_args("other.example.com");
        assert!(!receipt_is_current(&r, &other, &None));
    }

    #[test]
    fn receipt_stale_when_pid_is_dead() {
        // A crashed/stopped daemon left a receipt behind: a dead pid means the
        // service isn't actually running, so install must (re)start it.
        let dead = 4_194_303; // implausibly high pid, not us
        let r = receipt(env!("CARGO_PKG_VERSION"), dead);
        let args = service_args("s.agent-yes.com");
        assert!(!receipt_is_current(&r, &args, &None));
    }

    #[test]
    fn receipt_serde_round_trips() {
        let r = receipt(env!("CARGO_PKG_VERSION"), 12345);
        let json = serde_json::to_string(&r).unwrap();
        let back: RunReceipt = serde_json::from_str(&json).unwrap();
        assert_eq!(back.version, r.version);
        assert_eq!(back.pid, r.pid);
        assert_eq!(back.args, r.args);
    }

    #[test]
    fn oxmgr_command_joins_exe_and_args() {
        // oxmgr's `start <COMMAND>` positional takes one string it splits itself.
        let cmd = oxmgr_command("/root/.cargo/bin/ayrs", &service_args("s.agent-yes.com"));
        assert_eq!(
            cmd,
            "/root/.cargo/bin/ayrs serve --webrtc --sighost s.agent-yes.com"
        );
    }

    #[test]
    fn daemon_env_flags_forward_host_settings_only() {
        let env = [
            ("AGENT_YES_ICE_PUBLIC_IPS", "203.0.113.7"),
            ("AY_NAME", "alpha"),
            ("AGENT_YES_PID", "1111"),
            ("AGENT_YES_PACKAGE_ROOT", "/x/node_modules/agent-yes"),
            ("AY_JOIN_SECRET", "s"),
            ("AY_ROOM_URL", "https://example.com/#room:s"),
            ("AGENT_YES_EMPTY", ""),
            ("HOME", "/home/alice"),
            ("CF_TURN_KEY_ID", "k"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()));
        assert_eq!(
            daemon_env_flags(env),
            [
                "--env",
                "AGENT_YES_ICE_PUBLIC_IPS=203.0.113.7",
                "--env",
                "AY_NAME=alpha",
                "--env",
                "CF_TURN_KEY_ID=k"
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn vendored_oxmgr_is_found_behind_the_js_launcher() {
        let dir = std::env::temp_dir().join(format!("ay-oxmgr-{}", std::process::id()));
        let pkg = dir.join("node_modules/oxmgr");
        std::fs::create_dir_all(pkg.join("bin")).unwrap();
        std::fs::create_dir_all(pkg.join("vendor")).unwrap();
        std::fs::write(pkg.join("bin/oxmgr.js"), "").unwrap();
        let link = dir.join("oxmgr");
        let _ = std::fs::remove_file(&link);
        std::os::unix::fs::symlink(pkg.join("bin/oxmgr.js"), &link).unwrap();
        assert_eq!(vendored_oxmgr(&link), None); // vendor binary not there yet
        std::fs::write(pkg.join("vendor/oxmgr"), "").unwrap();
        let got = vendored_oxmgr(&link).unwrap();
        assert!(got.ends_with("node_modules/oxmgr/vendor/oxmgr"), "{got}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn oxmgr_command_quotes_spaces_and_specials() {
        // A path with a space must survive oxmgr's shell-style split as ONE token.
        let cmd = oxmgr_command("/home/a b/ayrs", &["serve".into(), "--webrtc".into()]);
        assert_eq!(cmd, "'/home/a b/ayrs' serve --webrtc");
        // embedded single quote → POSIX close/escape/reopen
        assert_eq!(sh_quote("a'b"), "'a'\\''b'");
        // safe tokens (incl. the room-URL charset) pass through unquoted
        assert_eq!(
            sh_quote("webrtc://r1:e1.ab@s.agent-yes.com"),
            "webrtc://r1:e1.ab@s.agent-yes.com"
        );
    }

    #[cfg(unix)]
    #[test]
    fn fd_limit_is_raised_to_the_wanted_figure_or_the_hard_cap() {
        let (before, after) = raise_fd_limit().expect("setrlimit must not fail on a dev box");
        assert!(after >= before, "limit went down: {before} -> {after}");
        let mut lim = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut lim) }, 0);
        // What the kernel reports is what we returned, and it is at least the
        // fallback figure unless the hard limit is lower still.
        assert_eq!(lim.rlim_cur as u64, after);
        assert!(after >= 10_240.min(lim.rlim_max as u64));
        // Idempotent: a second call is a no-op that reports the raised value.
        assert_eq!(raise_fd_limit(), Some((after, after)));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_does_not_throttle_the_service_and_replaces_a_unit_that_does() {
        let unit = render_unit("/bin/ayrs", &service_args("h"), &[], "/o", "/e");
        assert!(unit.contains("<key>ProcessType</key><string>Interactive</string>"));
        assert!(unit_is_current(&unit));
        assert!(!unit_is_current(&unit.replace("Interactive", "Background")));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn launchd_unit_requests_the_open_files_limit() {
        let plist = render_unit(
            "/x/bin/ayrs",
            &service_args("s.agent-yes.com"),
            &[],
            "/x/out.log",
            "/x/err.log",
        );
        assert!(plist.contains("<key>SoftResourceLimits</key>"));
        assert!(plist.contains(&format!(
            "<key>NumberOfFiles</key><integer>{WANTED_NOFILE}</integer>"
        )));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn systemd_unit_requests_the_open_files_limit() {
        let unit = render_unit(
            "/x/bin/ayrs",
            &service_args("s.agent-yes.com"),
            &[],
            "/x/out.log",
            "/x/err.log",
        );
        assert!(unit.contains(&format!("\nLimitNOFILE={WANTED_NOFILE}\n")));
    }

    const ROOM: &str = "webrtc://r1:e1.abab@s.agent-yes.com";

    #[test]
    fn an_explicit_room_goes_into_the_service_env_never_its_args() {
        let a = service_args("s.agent-yes.com");
        assert_eq!(a, ["serve", "--webrtc", "--sighost", "s.agent-yes.com"]);
        assert_eq!(
            service_env(&Some(ROOM.into())),
            [(ROOM_LINK_ENV.to_string(), ROOM.to_string())]
        );
        assert!(service_env(&Some(String::new())).is_empty());
        assert!(service_env(&None).is_empty());
    }

    #[test]
    fn a_bare_webrtc_flag_takes_the_link_from_the_env() {
        let env = Some(ROOM.to_string());
        assert_eq!(resolve_webrtc(Some(String::new()), env.clone()), env);
        // An explicit value wins, and without --webrtc there is no room.
        assert_eq!(
            resolve_webrtc(Some("webrtc://r2:e1.cd@h".into()), env.clone()).as_deref(),
            Some("webrtc://r2:e1.cd@h")
        );
        assert_eq!(resolve_webrtc(None, env), None);
        assert_eq!(
            resolve_webrtc(Some(String::new()), None).as_deref(),
            Some("")
        );
    }

    #[test]
    fn receipt_tells_rooms_apart_without_holding_the_link() {
        let args = service_args("s.agent-yes.com");
        let mut r = receipt(env!("CARGO_PKG_VERSION"), std::process::id());
        r.room = room_fingerprint(&Some(ROOM.into()));
        assert!(receipt_is_current(&r, &args, &Some(ROOM.into())));
        assert!(!receipt_is_current(
            &r,
            &args,
            &Some("webrtc://r2:e1.cd@h".into())
        ));
        assert!(!receipt_is_current(&r, &args, &None));
        let json = serde_json::to_string(&r).unwrap();
        assert!(!json.contains("e1.abab"), "{json}");
        // A receipt from before this field never matches an explicit room.
        let old: RunReceipt = serde_json::from_str(r#"{"version":"0","pid":1,"args":[]}"#).unwrap();
        assert_eq!(old.room, None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn plist_sets_the_room_link_in_its_environment() {
        let env = service_env(&Some(ROOM.into()));
        let u = render_unit("/bin/ayrs", &service_args("h"), &env, "/o", "/e");
        let (args, rest) = u.split_once("</array>").unwrap();
        assert!(!args.contains("e1.abab"), "{args}");
        assert!(rest.contains(&format!(
            "<key>EnvironmentVariables</key>\n  <dict>\n    <key>{ROOM_LINK_ENV}</key><string>{ROOM}</string>"
        )));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn systemd_unit_sets_the_room_link_in_its_environment() {
        let env = vec![(ROOM_LINK_ENV.to_string(), "a%b\"c".to_string())];
        let u = render_unit("/bin/ayrs", &service_args("h"), &env, "/o", "/e");
        assert!(
            u.contains("\nEnvironment=\"AY_WEBRTC_URL=a%%b\\\"c\"\nExecStart="),
            "{u}"
        );
        let exec = u.lines().find(|l| l.starts_with("ExecStart=")).unwrap();
        assert!(!exec.contains("a%"), "{exec}");
    }

    #[cfg(windows)]
    #[test]
    fn launcher_cmd_sets_the_room_link_before_the_daemon_line() {
        let env = service_env(&Some(ROOM.into()));
        let s = render_launcher_cmd("C:\\a\\ayrs.exe", &service_args("h"), &env, &[]);
        let set = format!("set \"{ROOM_LINK_ENV}={ROOM}\"\r\n");
        let at = s.find(&set).expect("set line");
        assert!(at < s.find("\"C:\\a\\ayrs.exe\"").unwrap());
    }

    #[test]
    fn install_receipt_urls_match_explicit_room() {
        let secret = "ab".repeat(32);
        let room_url = format!("webrtc://r1:e1.{secret}@s.agent-yes.com");
        let (webrtc, console) =
            super::super::share::resolve_share_urls(Some(&room_url), "ignored.example").unwrap();
        assert_eq!(webrtc, room_url);
        assert_eq!(console, format!("https://agent-yes.com/w/#r1:e1.{secret}"));
    }

    #[cfg(windows)]
    #[test]
    fn current_user_is_a_qualified_account() {
        let user = current_user();
        let (domain, name) = user.split_once('\\').expect("DOMAIN\\user");
        assert!(!domain.is_empty() && !name.is_empty());
        assert_eq!(user.trim(), user);
        assert_ne!(domain, "WORKGROUP");
    }

    #[cfg(windows)]
    #[test]
    fn task_xml_is_well_formed_and_escaped() {
        let xml = render_task_xml(
            "BOX\\me",
            "C:\\bin\\ay-spawn-hidden.exe",
            "cmd.exe /d /c call \"C:\\a&b\\s.cmd\"",
        );
        assert!(xml.starts_with("<?xml version=\"1.0\" encoding=\"UTF-16\"?>"));
        assert!(xml.contains("<UserId>BOX\\me</UserId>"));
        assert!(xml.contains("<Command>C:\\bin\\ay-spawn-hidden.exe</Command>"));
        // `&` must survive as an entity or Task Scheduler rejects the document.
        assert!(xml.contains("C:\\a&amp;b\\s.cmd"));
        assert!(xml.contains("<LogonType>InteractiveToken</LogonType>"));
        assert!(xml.contains("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"));
    }

    #[cfg(windows)]
    #[test]
    fn launcher_cmd_quotes_paths_and_redirects_both_streams() {
        let s = render_launcher_cmd(
            "C:\\Program Files\\ayrs.exe",
            &service_args("s.agent-yes.com"),
            &[],
            &log_pairs(std::path::Path::new("C:\\logs")),
        );
        assert!(s.contains("\"C:\\Program Files\\ayrs.exe\" \"serve\" \"--webrtc\""));
        assert!(s.contains("set \"AYRS_OUT_LOG=C:\\logs\\ayrs-serve.log\"\r\n"));
        assert!(s.contains("set \"AYRS_ERR_LOG=C:\\logs\\ayrs-serve.err.log\"\r\n"));
        assert!(s.ends_with(">> \"%AYRS_OUT_LOG%\" 2>> \"%AYRS_ERR_LOG%\"\r\n"));
        assert!(s.starts_with("@echo off"));
    }

    #[cfg(windows)]
    #[test]
    fn launcher_cmd_escapes_percent_so_batch_cannot_expand_it() {
        let s = render_launcher_cmd(
            "C:\\a\\ayrs.exe",
            &["serve".into(), "%PATH%".into()],
            &[],
            &[("C:\\50%\\o".into(), "C:\\50%\\e".into())],
        );
        assert!(s.contains("\"%%PATH%%\""));
        assert!(s.contains("AYRS_OUT_LOG=C:\\50%%\\o\""));
    }

    /// Run a launcher whose "daemon" is `cmd /d /c echo <word>`.
    #[cfg(windows)]
    fn launch_echo(dir: &std::path::Path, word: &str) {
        let args: Vec<String> = ["/d", "/c", "echo", word].map(String::from).into();
        let script = dir.join("launch it.cmd");
        std::fs::write(
            &script,
            render_launcher_cmd("cmd.exe", &args, &[], &log_pairs(dir)),
        )
        .unwrap();
        // Through `cmd`, as the task does. Started directly, a script whose path
        // has a `%` is refused by Rust 1.101 and later.
        let out = Command::new("cmd.exe")
            .args(["/d", "/c", "launch it.cmd"])
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(out.status.success(), "{out:?}");
    }

    #[cfg(windows)]
    #[test]
    fn launcher_uses_the_next_log_while_the_first_is_held() {
        use std::os::windows::fs::OpenOptionsExt;
        let root = tempfile::tempdir().unwrap();
        // Characters batch would act on if the path were not quoted throughout.
        let dir = root.path().join("a b & 50%");
        std::fs::create_dir(&dir).unwrap();
        let read = |p: &PathBuf| std::fs::read_to_string(p).unwrap_or_default();
        let logs = log_pairs(&dir);

        launch_echo(&dir, "first");
        assert!(read(&logs[0].0).contains("first"));

        // Held the way cmd's `>>` holds it: others may read, not write.
        let held = std::fs::OpenOptions::new()
            .append(true)
            .share_mode(1)
            .open(&logs[0].1)
            .unwrap();
        assert!(is_held(&logs[0].1));
        launch_echo(&dir, "second");
        assert!(!read(&logs[0].0).contains("second"));
        assert!(read(&logs[1].0).contains("second"));

        // Back to the usual log once it is free.
        drop(held);
        launch_echo(&dir, "third");
        assert!(read(&logs[0].0).contains("third"));
    }

    #[cfg(windows)]
    #[test]
    fn a_child_does_not_keep_a_private_handle_open() {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
        let dir = tempfile::tempdir().unwrap();
        for private in [false, true] {
            let path = dir.path().join(format!("{private}.log"));
            let log = std::fs::File::create(&path).unwrap();
            let handle = log.as_raw_handle();
            assert!(unsafe {
                SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) != 0
            });
            if private {
                make_private(handle);
            }
            let null = std::process::Stdio::null;
            let mut child = Command::new("ping")
                .args(["-n", "30", "127.0.0.1"])
                .stdin(null())
                .stdout(null())
                .stderr(null())
                .spawn()
                .unwrap();
            drop(log);
            let held = is_held(&path);
            child.kill().unwrap();
            child.wait().unwrap();
            assert_eq!(held, !private);
        }
    }

    #[cfg(windows)]
    #[test]
    fn only_the_process_that_wrote_the_receipt_is_ended() {
        let dir = tempfile::tempdir().unwrap();
        let receipt = dir.path().join("receipt");
        let ping = || {
            Command::new("ping")
                .args(["-n", "30", "127.0.0.1"])
                .stdout(std::process::Stdio::null())
                .spawn()
                .unwrap()
        };
        let mut daemon = ping();
        std::thread::sleep(std::time::Duration::from_millis(50));
        std::fs::write(&receipt, "x").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(50));
        let mut later = ping();

        // A later process with the recorded pid is not the daemon.
        assert!(RunningProcess::open_writer_of(&receipt, later.id()).is_none());
        let p = RunningProcess::open_writer_of(&receipt, daemon.id()).unwrap();
        assert!(!p.wait(std::time::Duration::ZERO));
        p.end();
        assert!(p.wait(std::time::Duration::from_secs(5)));
        assert!(later.try_wait().unwrap().is_none());
        later.kill().unwrap();
        later.wait().unwrap();
        daemon.wait().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn task_action_uses_call_so_a_spaced_home_survives_cmd_quote_stripping() {
        let (_cmd, args) = task_action(std::path::Path::new("C:\\Users\\a b\\.agent-yes\\x.cmd"));
        assert!(args.ends_with("/d /c call \"C:\\Users\\a b\\.agent-yes\\x.cmd\""));
    }

    #[cfg(windows)]
    #[test]
    fn utf16_xml_gets_the_bom_schtasks_requires() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("t.xml");
        write_utf16(&p, "<Task/>").unwrap();
        let b = std::fs::read(&p).unwrap();
        assert_eq!(&b[..2], &[0xFF, 0xFE]);
        assert_eq!(&b[2..6], &[b'<', 0, b'T', 0]);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn restart_kickstarts_the_loaded_unit_with_k() {
        let (prog, args) = restart_argv(501);
        assert_eq!(prog, "launchctl");
        // `-k` is load-bearing: without it kickstart only starts a service that
        // is NOT already running, so restarting a live daemon silently no-ops
        // and the old binary keeps serving.
        assert_eq!(args, vec!["kickstart", "-k", &format!("gui/501/{LABEL}")]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn restart_targets_the_user_unit() {
        let (prog, args) = restart_argv();
        assert_eq!(prog, "systemctl");
        // `--user`: the unit is installed into the per-user manager, so a
        // system-scope restart would look for a unit that does not exist there.
        assert_eq!(args, vec!["--user", "restart", LABEL]);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn plist_escapes_and_lists_every_arg() {
        let u = render_unit("/bin/ayrs", &service_args("a&b"), &[], "/o", "/e");
        assert!(u.contains("<string>/bin/ayrs</string>"));
        assert!(u.contains("<string>--webrtc</string>"));
        assert!(u.contains("<string>a&amp;b</string>"));
        assert!(u.contains(&format!("<string>{LABEL}</string>")));
    }

    #[cfg(unix)]
    #[test]
    fn resolve_service_exe_prefers_un_canonicalized_stable_path_shim() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("bin");
        let cache_dir = dir.path().join("cache/bin/1.2.3/commands-abc123");
        std::fs::create_dir_all(&bin_dir).unwrap();
        std::fs::create_dir_all(&cache_dir).unwrap();

        let cached_exe = cache_dir.join("ay");
        std::fs::write(&cached_exe, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&cached_exe, std::fs::Permissions::from_mode(0o755)).unwrap();

        let stable_shim = bin_dir.join("ay");
        std::os::unix::fs::symlink(&cached_exe, &stable_shim).unwrap();

        let path_env = std::env::join_paths([&cache_dir, &bin_dir]).unwrap();
        let resolved = resolve_service_exe(&cached_exe, Some("ay"), Some(&path_env));
        assert_eq!(resolved, stable_shim.to_string_lossy());
        assert!(!resolved.contains("cache/bin/"), "{resolved}");
    }

    #[cfg(unix)]
    #[test]
    fn resolve_service_exe_falls_back_to_current_exe_when_no_stable_shim_on_path() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let empty_bin = dir.path().join("empty-bin");
        let cache_dir = dir.path().join("cache/bin/1.2.3/commands-abc123");
        std::fs::create_dir_all(&empty_bin).unwrap();
        std::fs::create_dir_all(&cache_dir).unwrap();

        let cached_exe = cache_dir.join("ay");
        std::fs::write(&cached_exe, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&cached_exe, std::fs::Permissions::from_mode(0o755)).unwrap();

        let path_env = std::env::join_paths([&empty_bin]).unwrap();
        assert_eq!(
            resolve_service_exe(&cached_exe, Some("ay"), Some(&path_env)),
            cached_exe.to_string_lossy()
        );
        assert_eq!(
            resolve_service_exe(&cached_exe, Some("ay"), None),
            cached_exe.to_string_lossy()
        );
    }

    #[test]
    fn logical_command_name_distinguishes_ayrs_from_ay() {
        let p = std::path::Path::new("/x/bin/agent-yes-native");
        assert_eq!(logical_command_name(Some("ayrs"), p), "ayrs");
        assert_eq!(logical_command_name(Some("/usr/local/bin/ayrs"), p), "ayrs");
        assert_eq!(logical_command_name(Some("ay"), p), "ay");
        assert_eq!(logical_command_name(Some("agent-yes"), p), "ay");
        assert_eq!(logical_command_name(None, p), "ay");
        assert_eq!(
            logical_command_name(None, std::path::Path::new("/x/bin/ayrs")),
            "ayrs"
        );
    }

    #[cfg(unix)]
    #[test]
    fn build_service_path_preserves_and_deduplicates_with_shim_parent() {
        let path_env = std::ffi::OsStr::new("/usr/local/bin:/usr/bin:/usr/local/bin:/bin");
        assert_eq!(
            build_service_path("/home/user/.bun/bin/ay", Some(path_env)).as_deref(),
            Some("/home/user/.bun/bin:/usr/local/bin:/usr/bin:/bin")
        );
        // When shim parent is already present, preserve order without duplicating.
        let path_with_bun =
            std::ffi::OsStr::new("/usr/local/bin:/home/user/.bun/bin:/usr/bin:/home/user/.bun/bin");
        assert_eq!(
            build_service_path("/home/user/.bun/bin/ay", Some(path_with_bun)).as_deref(),
            Some("/usr/local/bin:/home/user/.bun/bin:/usr/bin")
        );
        // What `npm run` in a project puts first, and what depends on the directory.
        let from_project = std::ffi::OsStr::new("/repo/alpha/node_modules/.bin:tools:/usr/bin");
        assert_eq!(
            build_service_path("/usr/bin/ay", Some(from_project)).as_deref(),
            Some("/usr/bin")
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn plist_preserves_path_including_shim_parent_dir() {
        let env = service_unit_env(
            &None,
            "/Users/dev/.bun/bin/ay",
            Some(std::ffi::OsStr::new("/usr/local/bin:/usr/bin:/bin")),
        );
        let u = render_unit(
            "/Users/dev/.bun/bin/ay",
            &service_args("h"),
            &env,
            "/o",
            "/e",
        );
        assert!(
            u.contains(
                "<key>PATH</key><string>/Users/dev/.bun/bin:/usr/local/bin:/usr/bin:/bin</string>"
            ),
            "{u}"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn systemd_unit_preserves_path_including_shim_parent_dir() {
        let env = service_unit_env(
            &None,
            "/home/dev/.bun/bin/ay",
            Some(std::ffi::OsStr::new("/usr/local/bin:/usr/bin:/bin")),
        );
        let u = render_unit(
            "/home/dev/.bun/bin/ay",
            &service_args("h"),
            &env,
            "/o",
            "/e",
        );
        assert!(
            u.contains("Environment=\"PATH=/home/dev/.bun/bin:/usr/local/bin:/usr/bin:/bin\"\n"),
            "{u}"
        );
    }

    #[test]
    fn install_console_line_redacts_room_secret_by_default() {
        let secret = format!("e1.{}", "ab".repeat(32));
        let official = format!("https://agent-yes.com/w/#r123456:{secret}");
        let custom = format!("http://localhost:7778/w/#r123456:{secret}@sig.example.test");
        let query_frag = format!("https://agent-yes.com/room/#room=r123456&s={secret}");

        let redacted_official = redact_browser_url(&official);
        assert_eq!(redacted_official, "https://agent-yes.com/w/#r123456:***");
        assert!(!redacted_official.contains(&secret));

        let redacted_custom = redact_browser_url(&custom);
        assert_eq!(
            redacted_custom,
            "http://localhost:7778/w/#r123456:***@sig.example.test"
        );
        assert!(!redacted_custom.contains(&secret));

        let redacted_query = redact_browser_url(&query_frag);
        assert_eq!(redacted_query, "https://agent-yes.com/room/#***");
        assert!(!redacted_query.contains(&secret));

        let line = format_install_console_line(&official, false);
        assert!(line.contains("console: https://agent-yes.com/w/#r123456:***"));
        assert!(line.contains("ay serve status --show"));
        assert!(!line.contains(&secret));

        assert_eq!(
            format_install_console_line(&official, true),
            format!("console: {official}")
        );
    }

    #[cfg(unix)]
    #[test]
    fn reads_an_explicit_room_back_from_a_rendered_native_unit() {
        let room = "webrtc://r1:e1.ab%cd\"x@s.agent-yes.com";
        let env = vec![(ROOM_LINK_ENV.to_string(), room.to_string())];
        let unit = render_unit(
            "/x/bin/ayrs",
            &service_args("s.agent-yes.com"),
            &env,
            "/x/out.log",
            "/x/err.log",
        );
        assert_eq!(parse_unit_room_link(&unit).as_deref(), Some(room));
        // The persisted-room install carries no link: nothing to reveal.
        let bare = render_unit(
            "/x/bin/ayrs",
            &service_args("s.agent-yes.com"),
            &[],
            "/x/out.log",
            "/x/err.log",
        );
        assert_eq!(parse_unit_room_link(&bare), None);
    }

    #[test]
    fn reads_a_room_back_from_plist_and_windows_shims() {
        let plist = format!(
            "<key>EnvironmentVariables</key>\n  <dict>\n    <key>{ROOM_LINK_ENV}</key><string>a&amp;b</string>\n  </dict>"
        );
        assert_eq!(parse_unit_room_link(&plist).as_deref(), Some("a&b"));
        let cmd = format!("@echo off\r\nset \"{ROOM_LINK_ENV}={ROOM}\"\r\n");
        assert_eq!(parse_unit_room_link(&cmd).as_deref(), Some(ROOM));
    }
    #[test]
    fn oxmgr_install_room_link_is_revealed_when_no_native_unit_exists() {
        let secret = "ab".repeat(32);
        let room = format!("webrtc://r1:e1.{secret}@s.agent-yes.com");
        // No native unit, but the saved oxmgr room link is revealed.
        let got = reveal_console_from(None, Some(&format!("{room}\n")), || true).unwrap();
        assert_eq!(
            got.as_deref(),
            Some(format!("https://agent-yes.com/w/#r1:e1.{secret}").as_str())
        );
        // Nothing saved and no unit: nothing to reveal.
        assert_eq!(reveal_console_from(None, None, || true).unwrap(), None);
        assert_eq!(
            reveal_console_from(None, Some("  \n"), || true).unwrap(),
            None
        );
    }

    #[test]
    fn stale_oxmgr_room_file_without_a_registration_is_not_revealed() {
        let secret = "ab".repeat(32);
        let room = format!("webrtc://r1:e1.{secret}@s.agent-yes.com");
        // The service was removed from oxmgr outside `ay serve uninstall`, so the
        // leftover room file must not be trusted.
        let got = reveal_console_from(None, Some(&room), || false).unwrap();
        assert_eq!(got, None);
        // A native unit's own room link never consults oxmgr.
        let unit = format!("@echo off\r\nset \"{ROOM_LINK_ENV}={room}\"\r\n");
        let got = reveal_console_from(Some(&unit), None, || panic!("oxmgr not consulted")).unwrap();
        assert!(got.is_some());
    }
}
