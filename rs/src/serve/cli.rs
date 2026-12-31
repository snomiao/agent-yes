//! Shared CLI entry point for `ay serve` (embedded in `agent-yes`) and the
//! transitional `ayrs` wrapper binary.
//!
//! Both `agent-yes serve ...` and `ayrs serve ...` converge on the exact same
//! [`run_serve_with_runtime`] implementation here so there is zero Bun startup
//! and zero double-spawning for native Rust serve invocations.
//!
//! Invocations that rely on TypeScript-only serve features (bare `ay serve`
//! Portless HTTPS console, `logs`/`healthcheck`/`start`/`stop`, `--no-rust`,
//! `--share`, `-d`/`--daemon`, `--local`, `--tls-cert`/`--tls-key`,
//! non-loopback `--host`, `--http` without `--port`, `--takeover`, `--json`,
//! `--show`, or `AGENT_YES_NO_RUST=1`) return [`CliOutcome::HandBack`] cleanly
//! without mutating process environment state.

use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::Context as _;
use clap::{Parser, Subcommand};

use crate::cli_read::CliOutcome;
use crate::serve::agent_share::{CwdPattern, Scope};
use crate::{build_info, reaper, serve};

/// Env var carrying an explicit API auth token (keeps the secret out of argv / `ps`).
/// Read and removed single-threaded before the async runtime starts.
pub const SERVE_TOKEN_ENV: &str = "AY_SERVE_TOKEN";

/// Service/management subactions handled natively in Rust.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServeAction {
    Install,
    Uninstall,
    Restart,
    Status,
    JoinSecret { new: bool },
}

/// Normalized arguments for running the Rust serve daemon or one of its
/// native service subactions.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServeArgs {
    pub webrtc: Option<String>,
    pub join: bool,
    pub sighost: String,
    pub port: Option<u16>,
    pub token: Option<String>,
    pub token_file: Option<PathBuf>,
    pub scope_cwd: Vec<String>,
    pub perm: Option<String>,
    pub ice_public_ips: Vec<String>,
    pub ice_udp_port: Option<u16>,
    pub action: Option<ServeAction>,
}

/// Pure routing decision for `ay serve <rest>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServeDispatch {
    Help,
    Run(ServeArgs),
    HandBack,
    Error(String),
}

// ---------------------------------------------------------------------------
// `ayrs` clap CLI (kept as a thin transitional wrapper)
// ---------------------------------------------------------------------------

#[derive(Parser)]
#[command(
    name = "ayrs",
    version = build_info::VERSION,
    about = "agent-yes Rust serve daemon"
)]
struct AyrsCli {
    #[command(subcommand)]
    command: AyrsCommand,
}

#[derive(Subcommand)]
enum AyrsCommand {
    /// Serve local agents to the browser console
    Serve {
        /// Host a WebRTC share room (webrtc://room:e1.<hex>@sighost to pin an
        /// explicit room; omit the value to load/mint the persisted one, or to
        /// take the link from AY_WEBRTC_URL, which keeps it out of `ps`)
        #[arg(long, num_args = 0..=1, default_missing_value = "")]
        webrtc: Option<String>,
        /// Host the --webrtc room as one more member next to its other hosts.
        /// Needs the room's join secret in AY_JOIN_SECRET; AY_NAME names this
        /// member (default: the hostname). With a bare --webrtc the room link
        /// comes from AY_ROOM_URL (else AY_ROOM), keeping it out of argv.
        #[arg(long, requires = "webrtc")]
        join: bool,
        /// Signaling host when minting a room
        #[arg(long, default_value = serve::share::DEFAULT_SIGHOST)]
        sighost: String,

        /// Also (or instead) serve the console over a local HTTP port.
        /// 0 picks a free port. Loopback only.
        #[arg(long)]
        port: Option<u16>,

        /// Explicit API auth token (default: load/create ~/.agent-yes/.serve-token
        /// when unscoped; overrides --token-file and AY_SERVE_TOKEN)
        #[arg(long)]
        token: Option<String>,

        /// Load or atomically create (0600) the API auth token at PATH, keeping
        /// the secret out of process argv (overrides AY_SERVE_TOKEN)
        #[arg(long = "token-file", value_name = "PATH")]
        token_file: Option<PathBuf>,

        /// Restrict the served API to agents whose spawn cwd matches this
        /// directory prefix or trailing `/*` pattern (repeatable)
        #[arg(long = "scope-cwd", value_name = "PATH_OR_GLOB")]
        scope_cwd: Vec<String>,

        /// Permission level for --scope-cwd: `r` (read-only, default) or `rw`
        #[arg(long = "perm", value_name = "r|rw")]
        perm: Option<String>,

        /// Install/uninstall/inspect the daemon as a native OS service
        /// (launchd on macOS, systemd --user on Linux, Task Scheduler on
        /// Windows) instead of running it in the foreground.
        #[command(subcommand)]
        action: Option<AyrsServeAction>,
    },
}

#[derive(Subcommand)]
enum AyrsServeAction {
    /// Register `serve --webrtc` with the OS supervisor and start it
    Install,
    /// Stop and deregister the service
    Uninstall,
    /// Bounce the installed service (picks up a rebuilt binary; keeps the unit,
    /// the room and boot-autostart exactly as they are)
    Restart,
    /// Show whether the service is installed and running
    Status {
        /// Also print the installed service's console URL (its explicit room link)
        #[arg(long)]
        show: bool,
        /// Internal: print only that URL (nothing when there is no explicit room),
        /// for the TypeScript `ay serve status --json --show` to embed.
        #[arg(long, hide = true, requires = "show")]
        link_only: bool,
    },
    /// Print what another host needs to join this room as a member: the
    /// room link and its join secret (minted on first use; the room requires
    /// it from the next hello on)
    JoinSecret {
        /// Mint a whole new fleet token instead: print AY_ROOM_URL and
        /// AY_JOIN_SECRET (env-file lines, nothing else on stdout) for a room
        /// every member joins with --join. Writes no file.
        #[arg(long)]
        new: bool,
    },
}

/// Entry point for the standalone `ayrs` binary.
pub fn run_ayrs_main() -> anyhow::Result<()> {
    let cli = AyrsCli::parse();
    let AyrsCommand::Serve {
        webrtc,
        join,
        sighost,
        port,
        token,
        token_file,
        scope_cwd,
        perm,
        action,
    } = cli.command;
    if let Some(AyrsServeAction::Status {
        show: true,
        link_only,
    }) = action
    {
        let revealed = serve::service::reveal_installed_console();
        if link_only {
            if let Ok(Some(url)) = revealed {
                println!("{url}");
            }
            return Ok(());
        }
        if let Ok(Some(url)) = revealed {
            serve::service::status()?;
            println!("console: {url}");
            return Ok(());
        }
    }
    let action = action.map(|a| match a {
        AyrsServeAction::Install => ServeAction::Install,
        AyrsServeAction::Uninstall => ServeAction::Uninstall,
        AyrsServeAction::Restart => ServeAction::Restart,
        AyrsServeAction::Status { .. } => ServeAction::Status,
        AyrsServeAction::JoinSecret { new } => ServeAction::JoinSecret { new },
    });
    run_serve_with_runtime(
        ServeArgs {
            webrtc,
            join,
            sighost,
            port,
            token,
            token_file,
            scope_cwd,
            perm,
            ice_public_ips: Vec::new(),
            ice_udp_port: None,
            action,
        },
        None,
    )
}

// ---------------------------------------------------------------------------
// `ay serve` parser & dispatcher
// ---------------------------------------------------------------------------

const TS_ONLY_SUBACTIONS: &[&str] = &["logs", "healthcheck", "start", "stop"];
const NATIVE_SUBACTIONS: &[&str] = &["install", "uninstall", "restart", "status", "join-secret"];
const LOOPBACK_HOSTS: &[&str] = &["127.0.0.1", "localhost", "::1"];

/// Help text printed for `ay serve --help` / `ay serve -h` (zero Bun).
pub fn format_serve_help() -> String {
    format!(
        concat!(
            "Usage: ay serve [options] [subcommand]\n\n",
            "Start an API server (WebRTC and/or loopback HTTP) so browsers and remote\n",
            "machines can list/tail/send agents.\n\n",
            "Modes:\n",
            "  --webrtc [URL]    Share over WebRTC (bare flag loads/mints the persisted\n",
            "                    room in ~/.agent-yes/.share-room-ayrs, or pass a room\n",
            "                    link to join that room). Needs no port.\n",
            "  --join            Host the --webrtc room as one more member next to its\n",
            "                    other hosts. Needs AY_JOIN_SECRET; AY_NAME names this\n",
            "                    member. With bare --webrtc, reads AY_ROOM_URL / AY_ROOM.\n",
            "  --port N          Serve the HTTP API + web console on loopback port N\n",
            "                    (0 picks a free port).\n",
            "  --sighost HOST    Signaling host when minting a room\n",
            "                    (default: {sighost})\n",
            "  --token TOKEN     Auth token (overrides --token-file / AY_SERVE_TOKEN;\n",
            "                    default: load/create ~/.agent-yes/.serve-token when unscoped)\n",
            "  --token-file PATH Load or atomically create (0600) the API auth token at PATH\n",
            "                    (keeps the token out of argv; overrides AY_SERVE_TOKEN)\n",
            "  --scope-cwd PATH  Restrict the served API to agents whose spawn cwd matches\n",
            "                    this directory prefix or trailing `/*` pattern (repeatable,\n",
            "                    default-deny; requires --token-file, AY_SERVE_TOKEN, or\n",
            "                    --token when used with --port)\n",
            "  --perm r|rw       Permission level for --scope-cwd: `r` (read-only, default)\n",
            "                    or `rw` (allow send/resize/presence for in-scope agents)\n",
            "  --ice-public-ip IP|auto\n",
            "                    (with --webrtc) Address(es) viewers reach this host at.\n",
            "                    Repeatable or comma-separated.\n",
            "  --ice-udp-port N  (with --webrtc) Single UDP port for every viewer.\n\n",
            "Subcommands:\n",
            "  ay serve install      Register with the OS supervisor (launchd / systemd / Task Scheduler)\n",
            "  ay serve uninstall    Stop and deregister the OS service\n",
            "  ay serve restart      Bounce the installed service in place\n",
            "  ay serve status       Show whether the service is installed and running\n",
            "  ay serve join-secret [--new] [--webrtc URL] [--sighost H]\n",
            "                        Print room link + join secret for member hosts\n",
            "  ay serve logs         View daemon logs (TypeScript/oxmgr daemon)\n\n",
            "TypeScript-only options (hand back to JS runtime):\n",
            "  bare `ay serve`       Portless HTTPS console\n",
            "  --share / --http / --host <non-loopback> / --tls-cert / --tls-key\n",
            "  -d, --daemon / --local / --takeover / --no-rust\n",
        ),
        sighost = serve::share::DEFAULT_SIGHOST
    )
}

fn is_valid_ice_ip(s: &str) -> bool {
    s.eq_ignore_ascii_case("auto") || (!s.contains('%') && s.parse::<IpAddr>().is_ok())
}

fn expand_token_file_path(raw: &Path) -> anyhow::Result<PathBuf> {
    let s = raw.to_string_lossy();
    let trimmed = s.trim();
    if trimmed.is_empty() {
        anyhow::bail!("--token-file requires a non-empty path");
    }
    if trimmed == "~" {
        anyhow::bail!("--token-file cannot be the home directory itself");
    }
    if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix(r"~\"))
    {
        let home = dirs::home_dir().context("cannot resolve home directory for --token-file")?;
        let rest = rest.trim_start_matches(['/', '\\']);
        if rest.is_empty() {
            anyhow::bail!("--token-file cannot be the home directory itself");
        }
        return Ok(home.join(rest));
    }
    Ok(raw.to_path_buf())
}

/// Validate `--scope-cwd` / `--perm` against `action` and build the runtime [`Scope`].
pub fn build_scope_from_args(
    scope_cwd: &[String],
    perm: Option<&str>,
    action: Option<&ServeAction>,
) -> Result<Scope, String> {
    if scope_cwd.is_empty() {
        if perm.is_some() {
            return Err("--perm requires --scope-cwd".to_string());
        }
        return Ok(Scope::Full);
    }
    if action.is_some() {
        return Err("--scope-cwd cannot be used with service subcommands".to_string());
    }
    let rw = match perm.unwrap_or("r") {
        "r" => false,
        "rw" => true,
        other => {
            return Err(format!("invalid --perm {other:?} (expected 'r' or 'rw')"));
        }
    };
    let mut patterns = Vec::with_capacity(scope_cwd.len());
    for raw in scope_cwd {
        let pat =
            CwdPattern::parse(raw).map_err(|e| format!("invalid --scope-cwd {raw:?}: {e}"))?;
        patterns.push(pat);
    }
    Ok(Scope::Cwd {
        patterns,
        raw_patterns: scope_cwd.to_vec(),
        rw,
    })
}

/// Resolve the API auth token and optional backing token-file path using the
/// documented precedence (`--token` > `--token-file` > `AY_SERVE_TOKEN` >
/// master `.serve-token` ONLY when unscoped).
fn resolve_serve_token(
    explicit_token: Option<String>,
    token_file: Option<PathBuf>,
    env_token: Option<String>,
    scope: &Scope,
    port: Option<u16>,
    webrtc: Option<&str>,
) -> anyhow::Result<(String, Option<PathBuf>)> {
    let explicit_token = match explicit_token {
        Some(t) => {
            let trimmed = t.trim().to_string();
            if trimmed.is_empty() {
                anyhow::bail!("--token must not be empty");
            }
            Some(trimmed)
        }
        None => None,
    };
    let need_token = port.is_some() || (scope.is_full() && webrtc.is_some());
    if !need_token {
        return Ok((String::new(), None));
    }
    if let Some(t) = explicit_token {
        return Ok((t, None));
    }
    if let Some(raw_path) = token_file {
        let path = expand_token_file_path(&raw_path)?;
        let token = serve::token::load_or_create(&path)
            .with_context(|| format!("serve token file {}", path.display()))?;
        return Ok((token, Some(path)));
    }
    if let Some(t) = env_token {
        return Ok((t, None));
    }
    if !scope.is_full() {
        anyhow::bail!(
            "--scope-cwd with --port requires --token-file, {SERVE_TOKEN_ENV}, or --token \
             (refusing to reuse master .serve-token)"
        );
    }
    let path = serve::api::token_path();
    let token = serve::api::load_or_create_token().context("serve token")?;
    Ok((token, Some(path)))
}

/// Pure parser for `ay serve <rest>`. Does not touch the environment or start
/// any runtime, so it is fast, side-effect-free, and thoroughly unit-testable.
pub fn parse_ay_serve(rest: &[String], no_rust_env: bool) -> ServeDispatch {
    // `--help` / `-h` always succeeds natively without spawning Bun, unless a
    // TS-only subaction was explicitly named first.
    if matches!(rest.first().map(String::as_str), Some(s) if TS_ONLY_SUBACTIONS.contains(&s)) {
        return ServeDispatch::HandBack;
    }
    if rest.iter().any(|a| a == "-h" || a == "--help") {
        return ServeDispatch::Help;
    }
    // Never hand back `--scope-cwd`, `--perm`, or `--token-file` to TypeScript,
    // which does not implement directory scoping or token-file isolation: fail
    // closed in Rust instead.
    let has_scope_flag = rest.iter().any(|a| {
        a == "--scope-cwd"
            || a.starts_with("--scope-cwd=")
            || a == "--perm"
            || a.starts_with("--perm=")
    });
    let has_token_file_flag = rest
        .iter()
        .any(|a| a == "--token-file" || a.starts_with("--token-file="));
    let rust_only_security_flag = has_scope_flag || has_token_file_flag;
    if no_rust_env || rest.is_empty() {
        if has_scope_flag {
            return ServeDispatch::Error(
                "--scope-cwd is only supported by the native Rust server".to_string(),
            );
        }
        if has_token_file_flag {
            return ServeDispatch::Error(
                "--token-file is only supported by the native Rust server".to_string(),
            );
        }
        return ServeDispatch::HandBack;
    }
    if rest.iter().any(|a| a == "--no-rust") {
        if has_scope_flag {
            return ServeDispatch::Error(
                "--scope-cwd cannot be combined with --no-rust".to_string(),
            );
        }
        if has_token_file_flag {
            return ServeDispatch::Error(
                "--token-file cannot be combined with --no-rust".to_string(),
            );
        }
        return ServeDispatch::HandBack;
    }

    let mut webrtc: Option<String> = None;
    let mut join = false;
    let mut sighost = serve::share::DEFAULT_SIGHOST.to_string();
    let mut port: Option<u16> = None;
    let mut token: Option<String> = None;
    let mut token_file: Option<PathBuf> = None;
    let mut scope_cwd: Vec<String> = Vec::new();
    let mut perm: Option<String> = None;
    let mut ice_public_ips: Vec<String> = Vec::new();
    let mut ice_udp_port: Option<u16> = None;
    let mut action: Option<ServeAction> = None;
    let mut join_secret_new = false;
    let mut saw_http = false;
    let mut saw_loopback_host = false;

    let fail_or_handback = |msg: &str| -> ServeDispatch {
        if rust_only_security_flag {
            ServeDispatch::Error(msg.to_string())
        } else {
            ServeDispatch::HandBack
        }
    };

    let mut i = 0;
    while i < rest.len() {
        let raw = rest[i].as_str();
        if !raw.starts_with('-') {
            if action.is_some() {
                return fail_or_handback(&format!("unexpected argument {raw:?}"));
            }
            match raw {
                "install" => action = Some(ServeAction::Install),
                "uninstall" => action = Some(ServeAction::Uninstall),
                "restart" => action = Some(ServeAction::Restart),
                "status" => action = Some(ServeAction::Status),
                "join-secret" => action = Some(ServeAction::JoinSecret { new: false }),
                _ => return fail_or_handback(&format!("unknown subcommand {raw:?}")),
            }
            i += 1;
            continue;
        }

        let (name, inline) = match raw.split_once('=') {
            Some((n, v)) => (n, Some(v)),
            None => (raw, None),
        };

        let take_value = |idx: &mut usize| -> Option<&str> {
            if let Some(v) = inline {
                return Some(v);
            }
            let next = rest.get(*idx + 1).map(String::as_str)?;
            if next.starts_with('-') {
                return None;
            }
            *idx += 1;
            Some(next)
        };

        match name {
            "--webrtc" => {
                let val = if let Some(v) = inline {
                    if v.is_empty() {
                        None
                    } else {
                        Some(v)
                    }
                } else {
                    match rest.get(i + 1).map(String::as_str) {
                        Some(next)
                            if !next.starts_with('-') && !NATIVE_SUBACTIONS.contains(&next) =>
                        {
                            i += 1;
                            Some(next)
                        }
                        _ => None,
                    }
                };
                match val {
                    None => webrtc = Some(String::new()),
                    Some(v) => match serve::share::normalize_room_link(v) {
                        Some(norm) => webrtc = Some(norm),
                        None => return fail_or_handback("invalid --webrtc room link"),
                    },
                }
            }
            "--join" => {
                if inline.is_some() {
                    return fail_or_handback("--join takes no value");
                }
                join = true;
            }
            "--new" => {
                if inline.is_some() {
                    return fail_or_handback("--new takes no value");
                }
                join_secret_new = true;
            }
            "--sighost" => {
                let Some(v) = take_value(&mut i) else {
                    return fail_or_handback("--sighost requires a host");
                };
                if v.is_empty() {
                    return fail_or_handback("--sighost requires a non-empty host");
                }
                sighost = v.to_string();
            }
            "--port" => {
                let Some(v) = take_value(&mut i) else {
                    return fail_or_handback("--port requires a port number");
                };
                let Ok(p) = v.parse::<u16>() else {
                    return fail_or_handback(&format!("invalid --port {v:?}"));
                };
                port = Some(p);
            }
            "--token" => {
                let Some(v) = take_value(&mut i) else {
                    return fail_or_handback("--token requires a value");
                };
                if v.is_empty() {
                    return fail_or_handback("--token requires a non-empty value");
                }
                token = Some(v.to_string());
            }
            "--token-file" => {
                let Some(v) = take_value(&mut i) else {
                    return ServeDispatch::Error("--token-file requires a path".to_string());
                };
                if v.trim().is_empty() {
                    return ServeDispatch::Error(
                        "--token-file requires a non-empty path".to_string(),
                    );
                }
                token_file = Some(PathBuf::from(v));
            }
            "--scope-cwd" => {
                let Some(v) = take_value(&mut i) else {
                    return ServeDispatch::Error(
                        "--scope-cwd requires an absolute path or glob".to_string(),
                    );
                };
                scope_cwd.push(v.to_string());
            }
            "--perm" => {
                let Some(v) = take_value(&mut i) else {
                    return ServeDispatch::Error("--perm requires 'r' or 'rw'".to_string());
                };
                if v != "r" && v != "rw" {
                    return ServeDispatch::Error(format!(
                        "invalid --perm {v:?} (expected 'r' or 'rw')"
                    ));
                }
                perm = Some(v.to_string());
            }
            "--http" => {
                if inline.is_some() {
                    return fail_or_handback("--http takes no value");
                }
                saw_http = true;
            }
            "--host" => {
                let Some(v) = take_value(&mut i) else {
                    return fail_or_handback("--host requires a value");
                };
                if !LOOPBACK_HOSTS.contains(&v) {
                    return fail_or_handback(&format!(
                        "--host {v:?} is not supported with --scope-cwd (loopback only)"
                    ));
                }
                saw_loopback_host = true;
            }
            "--ice-public-ip" => {
                let Some(v) = take_value(&mut i) else {
                    return fail_or_handback("--ice-public-ip requires a value");
                };
                let parts: Vec<&str> = v
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .collect();
                if parts.is_empty() || !parts.iter().all(|s| is_valid_ice_ip(s)) {
                    return fail_or_handback(&format!("invalid --ice-public-ip {v:?}"));
                }
                ice_public_ips.extend(parts.into_iter().map(str::to_string));
            }
            "--ice-udp-port" => {
                let Some(v) = take_value(&mut i) else {
                    return fail_or_handback("--ice-udp-port requires a port");
                };
                let Ok(p) = v.parse::<u16>() else {
                    return fail_or_handback(&format!("invalid --ice-udp-port {v:?}"));
                };
                if p == 0 {
                    return fail_or_handback("--ice-udp-port must be > 0");
                }
                ice_udp_port = Some(p);
            }
            _ => return fail_or_handback(&format!("unsupported option {raw:?} with --scope-cwd")),
        }
        i += 1;
    }

    if let Err(msg) = build_scope_from_args(&scope_cwd, perm.as_deref(), action.as_ref()) {
        return ServeDispatch::Error(msg);
    }

    if join_secret_new {
        match &mut action {
            Some(ServeAction::JoinSecret { new }) => *new = true,
            _ => return fail_or_handback("--new is only valid with join-secret"),
        }
    }

    if (saw_http || saw_loopback_host) && port.is_none() {
        return fail_or_handback("--http/--host require --port");
    }
    if (!ice_public_ips.is_empty() || ice_udp_port.is_some()) && webrtc.is_none() {
        return fail_or_handback("--ice-public-ip/--ice-udp-port require --webrtc");
    }
    if join && webrtc.is_none() {
        return ServeDispatch::Error("--join requires --webrtc".to_string());
    }
    if matches!(action, Some(ServeAction::JoinSecret { new: true }))
        && webrtc.as_deref().is_some_and(|w| !w.is_empty())
    {
        return ServeDispatch::Error(
            "join-secret --new mints a new room; drop --webrtc <link>".to_string(),
        );
    }
    if matches!(action, Some(ServeAction::JoinSecret { .. })) && (port.is_some() || join) {
        return ServeDispatch::HandBack;
    }
    if action.is_none() && port.is_none() && webrtc.is_none() {
        if has_scope_flag {
            return ServeDispatch::Error("--scope-cwd requires --port and/or --webrtc".to_string());
        }
        if has_token_file_flag {
            return ServeDispatch::Error(
                "--token-file requires --port and/or --webrtc".to_string(),
            );
        }
        return ServeDispatch::HandBack;
    }

    ServeDispatch::Run(ServeArgs {
        webrtc,
        join,
        sighost,
        port,
        token,
        token_file,
        scope_cwd,
        perm,
        ice_public_ips,
        ice_udp_port,
        action,
    })
}

/// True when `rest` is exactly `status --show`.
fn is_status_show(rest: &[String]) -> bool {
    matches!(rest, [a, b] if a == "status" && b == "--show")
}

/// Dispatch `ay serve <rest>` natively in Rust.
///
/// MUST be called while the process is still single-threaded (before any tokio
/// runtime starts), because it removes secret-bearing env vars
/// (`AY_WEBRTC_URL`, `AGENT_YES_PID`) and optionally sets `AGENT_YES_UI_DIR` /
/// `AGENT_YES_ICE_*` before launching the async serve runtime.
pub fn dispatch_ay_serve(rest: &[String], ui_dir_hint: Option<&Path>) -> CliOutcome {
    let no_rust_env = std::env::var("AGENT_YES_NO_RUST").as_deref() == Ok("1");
    // `status --show` is TypeScript's, except for a native service installed with
    // an explicit room link, which only the installed unit knows: reveal it here.
    // With no such room this falls through and hands back. (`--json` never comes
    // here: TypeScript prints the full schema and asks `ayrs` for the link.)
    if !no_rust_env && is_status_show(rest) {
        if let Ok(Some(url)) = serve::service::reveal_installed_console() {
            let _ = serve::service::status();
            println!("console: {url}");
            return CliOutcome::Exit(0);
        }
    }
    match parse_ay_serve(rest, no_rust_env) {
        ServeDispatch::Help => {
            print!("{}", format_serve_help());
            CliOutcome::Exit(0)
        }
        ServeDispatch::HandBack => CliOutcome::HandBack,
        ServeDispatch::Error(msg) => {
            eprintln!("ay serve: {msg}");
            CliOutcome::Exit(1)
        }
        ServeDispatch::Run(args) => match run_serve_with_runtime(args, ui_dir_hint) {
            Ok(()) => CliOutcome::Exit(0),
            Err(err) => {
                eprintln!("ay serve: {err:#}");
                CliOutcome::Exit(1)
            }
        },
    }
}

/// Probe `tailscale ip -4` when `--ice-public-ip auto` is passed, mirroring
/// `iceEnv` in `ts/serveRust.ts`. Best-effort; returns `None` if unavailable.
fn tailscale_ipv4() -> Option<String> {
    let out = crate::own_env::in_home(&mut std::process::Command::new("tailscale"))
        .args(["ip", "-4"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let ip = String::from_utf8_lossy(&out.stdout)
        .lines()
        .next()?
        .trim()
        .to_string();
    ip.parse::<IpAddr>().ok().map(|_| ip)
}

/// Apply ICE CLI flags into the environment variables consumed by
/// `serve::ice_net` (single-threaded, before tokio starts).
fn apply_ice_env(ice_public_ips: &[String], ice_udp_port: Option<u16>) {
    if !ice_public_ips.is_empty() {
        let mut resolved: Vec<String> = Vec::new();
        for entry in ice_public_ips {
            if entry.eq_ignore_ascii_case("auto") {
                if !resolved.iter().any(|x| x == "auto") {
                    resolved.push("auto".to_string());
                }
                if let Some(ts) = tailscale_ipv4() {
                    if !resolved.iter().any(|x| x == &ts) {
                        resolved.push(ts);
                    }
                }
            } else if !resolved.iter().any(|x| x == entry) {
                resolved.push(entry.clone());
            }
        }
        if !resolved.is_empty() {
            std::env::set_var("AGENT_YES_ICE_PUBLIC_IPS", resolved.join(","));
        }
    }
    if let Some(p) = ice_udp_port {
        std::env::set_var("AGENT_YES_ICE_UDP_PORT", p.to_string());
    }
}

/// Resolve the `--webrtc` flag against `AY_WEBRTC_URL`: only unscoped
/// (`Scope::Full`) runs may inherit the ambient master room link from
/// `AY_WEBRTC_URL`; scoped runs ignore it so bare `--webrtc --scope-cwd`
/// always mints a fresh unpersisted room unless an explicit URL was passed.
fn resolve_webrtc_for_scope(
    flag: Option<String>,
    env_room: Option<String>,
    scope: &Scope,
) -> Option<String> {
    let env_room = if scope.is_full() { env_room } else { None };
    serve::service::resolve_webrtc(flag, env_room)
}

/// Shared execution engine for both `ayrs serve` and `ay serve`.
///
/// Must be called single-threaded before creating a tokio runtime.
pub fn run_serve_with_runtime(args: ServeArgs, ui_dir_hint: Option<&Path>) -> anyhow::Result<()> {
    crate::own_env::drop_settings();
    crate::own_env::hold();
    // Read secret-bearing env vars BEFORE the runtime starts any thread
    // (removing an env var is only sound single-threaded), so no agent or shell
    // this daemon spawns inherits them.
    let env_room = std::env::var(serve::service::ROOM_LINK_ENV)
        .ok()
        .filter(|v| !v.is_empty());
    std::env::remove_var(serve::service::ROOM_LINK_ENV);
    let env_token = std::env::var(SERVE_TOKEN_ENV)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    std::env::remove_var(SERVE_TOKEN_ENV);
    // Drop any inherited AGENT_YES_PID so console-spawned agents are clean
    // top-level agents rather than mis-rooted under the shell that launched serve.
    std::env::remove_var("AGENT_YES_PID");

    let scope = build_scope_from_args(&args.scope_cwd, args.perm.as_deref(), args.action.as_ref())
        .map_err(anyhow::Error::msg)?;

    if let Some(dir) = ui_dir_hint {
        if std::env::var_os(serve::http::UI_DIR_ENV).is_none() && dir.is_dir() {
            std::env::set_var(serve::http::UI_DIR_ENV, dir);
        }
    }
    apply_ice_env(&args.ice_public_ips, args.ice_udp_port);

    // Synchronous service/secret actions do not need a tokio runtime.
    let webrtc = resolve_webrtc_for_scope(args.webrtc, env_room, &scope);
    if let Some(action) = args.action {
        return match action {
            ServeAction::Install => serve::service::install(&webrtc, &args.sighost),
            ServeAction::Uninstall => serve::service::uninstall(),
            ServeAction::Restart => serve::service::restart(),
            ServeAction::Status => serve::service::status(),
            ServeAction::JoinSecret { new: true } => {
                if webrtc.as_deref().is_some_and(|w| !w.is_empty()) {
                    anyhow::bail!("join-secret --new mints a new room; drop --webrtc <link>");
                }
                print!("{}", serve::share::format_new_fleet_token(&args.sighost)?);
                Ok(())
            }
            ServeAction::JoinSecret { new: false } => {
                serve::share::print_join_secret(webrtc.as_deref(), &args.sighost)
            }
        };
    }

    let (token, token_file_hint) = resolve_serve_token(
        args.token,
        args.token_file,
        env_token,
        &scope,
        args.port,
        webrtc.as_deref(),
    )?;

    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(run_daemon(
            webrtc,
            args.join,
            args.sighost,
            args.port,
            token,
            token_file_hint,
            Arc::new(scope),
        ))
}

async fn run_daemon(
    webrtc: Option<String>,
    join: bool,
    sighost: String,
    port: Option<u16>,
    token: String,
    token_file_hint: Option<PathBuf>,
    scope: Arc<Scope>,
) -> anyhow::Result<()> {
    // Before anything is spawned: no child may keep our log files open.
    #[cfg(windows)]
    serve::service::keep_logs_from_children();

    // Supervisors hand us a small open-files limit (launchd: 256) that
    // WebRTC peers — one UDP socket per interface each — chew through;
    // see serve/service.rs WANTED_NOFILE for what breaks past it.
    match serve::service::raise_fd_limit() {
        Some((before, after)) if after != before => {
            eprintln!("[ay serve] open-files limit raised {before} -> {after}");
        }
        Some(_) => {}
        None => eprintln!("[ay serve] could not raise the open-files limit"),
    }

    // Primary-daemon-only side effects: skip when scoped so a scoped listener
    // coexists cleanly with the primary fleet daemon.
    let _heartbeat = if scope.is_full() {
        // Recover the login-shell env in the background now, so the first
        // /api/spawn doesn't pay the shell's rc-file startup cost.
        serve::shell_env::warm();
        // Sweep the orphan-reaper registry on startup.
        reaper::sweep();
        // Reclaim raw logs whose own writer cannot.
        serve::log_gc::spawn();
        // Liveness stamp for the supervisor's `ay serve healthcheck`.
        Some(serve::heartbeat::spawn())
    } else {
        None
    };

    // Return glibc per-thread arenas after a burst of renders. No-op off glibc.
    serve::heap_trim::spawn();

    let http = port.map(|p| {
        tokio::spawn(serve::http::run_with_scope(
            p,
            token.clone(),
            scope.clone(),
            token_file_hint.clone(),
        ))
    });
    match (webrtc, http) {
        (Some(webrtc), Some(http_handle)) => {
            let share_fut = async move {
                if scope.is_full() {
                    serve::service::write_run_receipt(
                        &serve::service::service_args(&sighost),
                        &Some(webrtc.clone()),
                    );
                    let url = if webrtc.is_empty() {
                        None
                    } else {
                        Some(webrtc)
                    };
                    serve::share::run_share(serve::share::ShareConfig {
                        url,
                        sighost,
                        join,
                        api_token: token,
                        token_file: token_file_hint,
                    })
                    .await
                } else {
                    let url = if webrtc.is_empty() {
                        None
                    } else {
                        Some(webrtc)
                    };
                    serve::share::run_scoped_share(url, sighost, join, scope).await
                }
            };
            tokio::select! {
                res = share_fut => res,
                res = http_handle => res?,
            }
        }
        (Some(webrtc), None) => {
            if scope.is_full() {
                serve::service::write_run_receipt(
                    &serve::service::service_args(&sighost),
                    &Some(webrtc.clone()),
                );
                let url = if webrtc.is_empty() {
                    None
                } else {
                    Some(webrtc)
                };
                serve::share::run_share(serve::share::ShareConfig {
                    url,
                    sighost,
                    join,
                    api_token: token,
                    token_file: token_file_hint,
                })
                .await
            } else {
                let url = if webrtc.is_empty() {
                    None
                } else {
                    Some(webrtc)
                };
                serve::share::run_scoped_share(url, sighost, join, scope).await
            }
        }
        (None, Some(http_handle)) => http_handle.await?,
        (None, None) => anyhow::bail!("ay serve needs --webrtc and/or --port"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|x| x.to_string()).collect()
    }

    fn valid_room_url() -> String {
        let secret = "ab".repeat(32);
        format!("webrtc://r1:e1.{secret}@s.agent-yes.com")
    }

    #[test]
    fn help_flag_is_handled_natively() {
        assert_eq!(parse_ay_serve(&s(&["--help"]), false), ServeDispatch::Help);
        assert_eq!(parse_ay_serve(&s(&["-h"]), false), ServeDispatch::Help);
        assert_eq!(
            parse_ay_serve(&s(&["install", "--help"]), false),
            ServeDispatch::Help
        );
        let text = format_serve_help();
        assert!(text.contains("Usage: ay serve"));
        assert!(text.contains("--webrtc"));
        assert!(text.contains("--port"));
        assert!(text.contains("join-secret"));
    }

    #[test]
    fn bare_serve_and_no_rust_hand_back() {
        assert_eq!(parse_ay_serve(&s(&[]), false), ServeDispatch::HandBack);
        assert_eq!(
            parse_ay_serve(&s(&["--webrtc"]), true),
            ServeDispatch::HandBack
        );
        assert_eq!(
            parse_ay_serve(&s(&["--webrtc", "--no-rust"]), false),
            ServeDispatch::HandBack
        );
    }

    #[test]
    fn ts_only_subactions_and_flags_hand_back() {
        for sub in ["logs", "healthcheck", "start", "stop"] {
            assert_eq!(
                parse_ay_serve(&s(&[sub]), false),
                ServeDispatch::HandBack,
                "expected HandBack for {sub}"
            );
            assert_eq!(
                parse_ay_serve(&s(&[sub, "--help"]), false),
                ServeDispatch::HandBack,
                "expected HandBack for {sub} --help"
            );
        }
        for args in [
            &["--share"][..],
            &["--http"][..],
            &["--host", "0.0.0.0", "--port", "8080"][..],
            &["--host", "127.0.0.1"][..],
            &["-d", "--webrtc"][..],
            &["--daemon", "--webrtc"][..],
            &["--local"][..],
            &["--tls-cert", "a.pem", "--tls-key", "b.pem", "--port", "443"][..],
            &["--webrtc", "--takeover"][..],
            &["status", "--json"][..],
            &["status", "--show"][..],
            &["status", "--show", "--json"][..],
            &["status", "--json", "--show"][..],
        ] {
            assert_eq!(
                parse_ay_serve(&s(args), false),
                ServeDispatch::HandBack,
                "expected HandBack for {args:?}"
            );
        }
    }

    #[test]
    fn status_show_is_only_the_plain_two_word_form() {
        assert!(is_status_show(&s(&["status", "--show"])));
        assert!(!is_status_show(&s(&["status", "--show", "--json"])));
        assert!(!is_status_show(&s(&["status", "--json", "--show"])));
        assert!(!is_status_show(&s(&["status", "--json"])));
        assert!(!is_status_show(&s(&["status"])));
    }

    #[test]
    fn ayrs_serve_status_accepts_show() {
        let cli = AyrsCli::try_parse_from(["ayrs", "serve", "status", "--show"]).unwrap();
        let AyrsCommand::Serve { action, .. } = cli.command;
        assert!(matches!(
            action,
            Some(AyrsServeAction::Status {
                show: true,
                link_only: false
            })
        ));
        let cli = AyrsCli::try_parse_from(["ayrs", "serve", "status"]).unwrap();
        let AyrsCommand::Serve { action, .. } = cli.command;
        assert!(matches!(
            action,
            Some(AyrsServeAction::Status {
                show: false,
                link_only: false
            })
        ));
    }

    #[test]
    fn parses_webrtc_port_host_http_token_sighost_and_ice() {
        let room = valid_room_url();
        let res = parse_ay_serve(
            &s(&[
                "--webrtc",
                &room,
                "--join",
                "--sighost=sig.example.com",
                "--port",
                "8765",
                "--http",
                "--host",
                "127.0.0.1",
                "--token",
                "tok123",
                "--ice-public-ip",
                "203.0.113.7,auto",
                "--ice-udp-port=47000",
            ]),
            false,
        );
        assert_eq!(
            res,
            ServeDispatch::Run(ServeArgs {
                webrtc: Some(room),
                join: true,
                sighost: "sig.example.com".to_string(),
                port: Some(8765),
                token: Some("tok123".to_string()),
                token_file: None,
                scope_cwd: Vec::new(),
                perm: None,
                ice_public_ips: vec!["203.0.113.7".to_string(), "auto".to_string()],
                ice_udp_port: Some(47000),
                action: None,
            })
        );
    }

    #[test]
    fn normalizes_https_room_links_for_webrtc() {
        let secret = "cd".repeat(32);
        let console_link = format!("https://agent-yes.com/room/#room=r2&s=e1.{secret}");
        let expected = format!("webrtc://r2:e1.{secret}@s.agent-yes.com");
        assert_eq!(
            parse_ay_serve(&s(&["--webrtc", &console_link]), false),
            ServeDispatch::Run(ServeArgs {
                webrtc: Some(expected),
                join: false,
                sighost: serve::share::DEFAULT_SIGHOST.to_string(),
                port: None,
                token: None,
                token_file: None,
                scope_cwd: Vec::new(),
                perm: None,
                ice_public_ips: Vec::new(),
                ice_udp_port: None,
                action: None,
            })
        );
    }

    #[test]
    fn parses_native_service_subactions() {
        assert_eq!(
            parse_ay_serve(&s(&["install", "--webrtc"]), false),
            ServeDispatch::Run(ServeArgs {
                webrtc: Some(String::new()),
                join: false,
                sighost: serve::share::DEFAULT_SIGHOST.to_string(),
                port: None,
                token: None,
                token_file: None,
                scope_cwd: Vec::new(),
                perm: None,
                ice_public_ips: Vec::new(),
                ice_udp_port: None,
                action: Some(ServeAction::Install),
            })
        );
        assert_eq!(
            parse_ay_serve(&s(&["--webrtc", "install"]), false),
            ServeDispatch::Run(ServeArgs {
                webrtc: Some(String::new()),
                join: false,
                sighost: serve::share::DEFAULT_SIGHOST.to_string(),
                port: None,
                token: None,
                token_file: None,
                scope_cwd: Vec::new(),
                perm: None,
                ice_public_ips: Vec::new(),
                ice_udp_port: None,
                action: Some(ServeAction::Install),
            })
        );
        assert_eq!(
            parse_ay_serve(&s(&["uninstall"]), false),
            ServeDispatch::Run(ServeArgs {
                webrtc: None,
                join: false,
                sighost: serve::share::DEFAULT_SIGHOST.to_string(),
                port: None,
                token: None,
                token_file: None,
                scope_cwd: Vec::new(),
                perm: None,
                ice_public_ips: Vec::new(),
                ice_udp_port: None,
                action: Some(ServeAction::Uninstall),
            })
        );
        assert_eq!(
            parse_ay_serve(&s(&["restart"]), false),
            ServeDispatch::Run(ServeArgs {
                webrtc: None,
                join: false,
                sighost: serve::share::DEFAULT_SIGHOST.to_string(),
                port: None,
                token: None,
                token_file: None,
                scope_cwd: Vec::new(),
                perm: None,
                ice_public_ips: Vec::new(),
                ice_udp_port: None,
                action: Some(ServeAction::Restart),
            })
        );
        assert_eq!(
            parse_ay_serve(&s(&["status"]), false),
            ServeDispatch::Run(ServeArgs {
                webrtc: None,
                join: false,
                sighost: serve::share::DEFAULT_SIGHOST.to_string(),
                port: None,
                token: None,
                token_file: None,
                scope_cwd: Vec::new(),
                perm: None,
                ice_public_ips: Vec::new(),
                ice_udp_port: None,
                action: Some(ServeAction::Status),
            })
        );
        assert_eq!(
            parse_ay_serve(
                &s(&["join-secret", "--new", "--sighost", "sig.example.com"]),
                false
            ),
            ServeDispatch::Run(ServeArgs {
                webrtc: None,
                join: false,
                sighost: "sig.example.com".to_string(),
                port: None,
                token: None,
                token_file: None,
                scope_cwd: Vec::new(),
                perm: None,
                ice_public_ips: Vec::new(),
                ice_udp_port: None,
                action: Some(ServeAction::JoinSecret { new: true }),
            })
        );
    }

    #[test]
    fn rejects_invalid_join_and_join_secret_combinations() {
        assert!(matches!(
            parse_ay_serve(&s(&["--join"]), false),
            ServeDispatch::Error(_)
        ));
        let room = valid_room_url();
        assert!(matches!(
            parse_ay_serve(&s(&["join-secret", "--new", "--webrtc", &room]), false),
            ServeDispatch::Error(_)
        ));
    }

    fn synth_abs_path(sub: &str) -> String {
        #[cfg(windows)]
        {
            format!(r"C:\{}", sub.replace('/', r"\"))
        }
        #[cfg(not(windows))]
        {
            format!("/{sub}")
        }
    }

    #[test]
    fn parses_scope_cwd_perm_and_token_file_in_both_forms() {
        let glob = synth_abs_path("workspace/acme/app/tree/*");
        let beta = synth_abs_path("workspace/beta/repo");
        let tok_path = synth_abs_path("workspace/acme/scoped.token");
        let beta_eq = format!("--scope-cwd={beta}");

        let res = parse_ay_serve(
            &s(&[
                "--port",
                "8765",
                "--scope-cwd",
                &glob,
                &beta_eq,
                "--perm=rw",
                "--token-file",
                &tok_path,
            ]),
            false,
        );
        assert_eq!(
            res,
            ServeDispatch::Run(ServeArgs {
                webrtc: None,
                join: false,
                sighost: serve::share::DEFAULT_SIGHOST.to_string(),
                port: Some(8765),
                token: None,
                token_file: Some(PathBuf::from(&tok_path)),
                scope_cwd: vec![glob.clone(), beta.clone()],
                perm: Some("rw".to_string()),
                ice_public_ips: Vec::new(),
                ice_udp_port: None,
                action: None,
            })
        );

        let cli = AyrsCli::try_parse_from([
            "ayrs",
            "serve",
            "--port",
            "8765",
            "--scope-cwd",
            &glob,
            "--scope-cwd",
            &beta,
            "--perm",
            "rw",
            "--token-file",
            &tok_path,
        ])
        .unwrap();
        let AyrsCommand::Serve {
            port,
            scope_cwd,
            perm,
            token_file,
            ..
        } = cli.command;
        assert_eq!(port, Some(8765));
        assert_eq!(scope_cwd, vec![glob, beta]);
        assert_eq!(perm.as_deref(), Some("rw"));
        assert_eq!(token_file, Some(PathBuf::from(tok_path)));

        let help = format_serve_help();
        assert!(help.contains("--scope-cwd"));
        assert!(help.contains("--perm"));
        assert!(help.contains("--token-file"));
    }

    #[test]
    fn scope_cwd_and_token_file_fail_closed_on_invalid_combinations() {
        let valid_dir = synth_abs_path("workspace/acme");
        let valid_tok = synth_abs_path("workspace/acme/scoped.token");
        let bad_mid = synth_abs_path("workspace/*/tree");
        let root_dir = synth_abs_path("");
        let root_glob = synth_abs_path("*");
        for bad in [
            vec!["--port", "0", "--scope-cwd", "relative/path"],
            vec!["--port", "0", "--scope-cwd", &root_glob],
            vec!["--port", "0", "--scope-cwd", &root_dir],
            vec!["--port", "0", "--scope-cwd", &bad_mid],
            vec!["--port", "0", "--scope-cwd", ""],
            vec!["--port", "0", "--scope-cwd"],
            vec!["--port", "0", "--perm", "rw"],
            vec!["--port", "0", "--scope-cwd", &valid_dir, "--perm", "admin"],
            vec!["--port", "0", "--scope-cwd", &valid_dir, "--perm"],
            vec!["--port", "0", "--scope-cwd", &valid_dir, "--token-file"],
            vec!["--port", "0", "--scope-cwd", &valid_dir, "--token-file="],
            vec!["--scope-cwd", &valid_dir],
            vec!["--port", "0", "--scope-cwd", &valid_dir, "--no-rust"],
            vec!["--port", "0", "--token-file", &valid_tok, "--no-rust"],
            vec![
                "--port",
                "0",
                "--token-file",
                &valid_tok,
                "--host",
                "0.0.0.0",
            ],
            vec!["--token-file", &valid_tok],
            vec![
                "--port",
                "0",
                "--scope-cwd",
                &valid_dir,
                "--host",
                "0.0.0.0",
            ],
            vec!["install", "--webrtc", "--scope-cwd", &valid_dir],
            vec!["uninstall", "--scope-cwd", &valid_dir],
            vec!["restart", "--scope-cwd", &valid_dir],
            vec!["status", "--scope-cwd", &valid_dir],
            vec!["join-secret", "--scope-cwd", &valid_dir],
        ] {
            assert!(
                matches!(parse_ay_serve(&s(&bad), false), ServeDispatch::Error(_)),
                "expected ServeDispatch::Error for {bad:?}"
            );
        }
        // Even with AGENT_YES_NO_RUST=1, --scope-cwd and --token-file fail closed instead of handing back to TS.
        assert!(matches!(
            parse_ay_serve(&s(&["--port", "0", "--scope-cwd", &valid_dir]), true),
            ServeDispatch::Error(_)
        ));
        assert!(matches!(
            parse_ay_serve(&s(&["--port", "0", "--token-file", &valid_tok]), true),
            ServeDispatch::Error(_)
        ));
    }

    #[test]
    fn scoped_bare_webrtc_ignores_ambient_ay_webrtc_url() {
        let dir = tempfile::tempdir().unwrap();
        let scoped_dir = dir.path().join("acme").to_string_lossy().into_owned();
        let scope_cwd = build_scope_from_args(&[scoped_dir], Some("r"), None).unwrap();
        let master = valid_room_url();
        let explicit = format!("webrtc://rscoped:e1.{}@s.agent-yes.com", "ef".repeat(32));

        // Full scope still inherits AY_WEBRTC_URL for bare --webrtc.
        assert_eq!(
            resolve_webrtc_for_scope(Some(String::new()), Some(master.clone()), &Scope::Full),
            Some(master.clone())
        );
        // Scoped bare --webrtc ignores AY_WEBRTC_URL so it mints a fresh unpersisted room.
        assert_eq!(
            resolve_webrtc_for_scope(Some(String::new()), Some(master.clone()), &scope_cwd),
            Some(String::new())
        );
        // Scoped explicit --webrtc keeps the explicit room link.
        assert_eq!(
            resolve_webrtc_for_scope(Some(explicit.clone()), Some(master), &scope_cwd),
            Some(explicit)
        );
    }

    #[test]
    fn expand_token_file_path_supports_unix_and_windows_tilde_separators() {
        let home = dirs::home_dir().expect("home dir");
        assert_eq!(
            expand_token_file_path(Path::new("~/tokens/scoped.token")).unwrap(),
            home.join("tokens/scoped.token")
        );
        assert_eq!(
            expand_token_file_path(Path::new(r"~\tokens\scoped.token")).unwrap(),
            home.join(r"tokens\scoped.token")
        );
        assert!(expand_token_file_path(Path::new("~")).is_err());
        assert!(expand_token_file_path(Path::new("~/")).is_err());
        assert!(expand_token_file_path(Path::new(r"~\")).is_err());
    }

    #[test]
    fn resolve_serve_token_enforces_priority_and_refuses_master_for_scoped_http() {
        let dir = tempfile::tempdir().unwrap();
        let tok_file = dir.path().join("scoped.token");
        let scoped_dir = dir
            .path()
            .join("acme")
            .join("app")
            .to_string_lossy()
            .into_owned();
        let scope_cwd = build_scope_from_args(&[scoped_dir], Some("r"), None).unwrap();

        // Scoped HTTP with no token source refuses to reuse master .serve-token.
        let err = resolve_serve_token(None, None, None, &scope_cwd, Some(0), None).unwrap_err();
        assert!(
            err.to_string()
                .contains("refusing to reuse master .serve-token"),
            "{err}"
        );

        // Scoped WebRTC-only needs no HTTP token.
        let (tok, hint) =
            resolve_serve_token(None, None, None, &scope_cwd, None, Some("")).unwrap();
        assert!(tok.is_empty());
        assert!(hint.is_none());

        // Priority: --token > --token-file > AY_SERVE_TOKEN.
        let (tok, hint) = resolve_serve_token(
            Some("inline-tok".into()),
            Some(tok_file.clone()),
            Some("env-tok".into()),
            &scope_cwd,
            Some(0),
            None,
        )
        .unwrap();
        assert_eq!(tok, "inline-tok");
        assert!(hint.is_none());
        assert!(!tok_file.exists());

        let (tok, hint) = resolve_serve_token(
            None,
            Some(tok_file.clone()),
            Some("env-tok".into()),
            &scope_cwd,
            Some(0),
            None,
        )
        .unwrap();
        assert_eq!(tok.len(), 48);
        assert_eq!(hint.as_deref(), Some(tok_file.as_path()));
        assert_eq!(std::fs::read_to_string(&tok_file).unwrap(), tok);

        let (tok, hint) = resolve_serve_token(
            None,
            None,
            Some("env-tok".into()),
            &scope_cwd,
            Some(0),
            None,
        )
        .unwrap();
        assert_eq!(tok, "env-tok");
        assert!(hint.is_none());
    }
}
