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
use std::path::Path;

use anyhow::Context as _;
use clap::{Parser, Subcommand};

use crate::cli_read::CliOutcome;
use crate::{build_info, reaper, serve};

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

        /// Explicit API auth token (default: load/create ~/.agent-yes/.serve-token)
        #[arg(long)]
        token: Option<String>,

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
        action,
    } = cli.command;
    if matches!(action, Some(AyrsServeAction::Status { show: true })) {
        if let Ok(Some(url)) = serve::service::reveal_installed_console() {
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
            "  --token TOKEN     Auth token (default: load/create ~/.agent-yes/.serve-token)\n",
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
    if no_rust_env || rest.is_empty() {
        return ServeDispatch::HandBack;
    }
    if rest.iter().any(|a| a == "--no-rust") {
        return ServeDispatch::HandBack;
    }

    let mut webrtc: Option<String> = None;
    let mut join = false;
    let mut sighost = serve::share::DEFAULT_SIGHOST.to_string();
    let mut port: Option<u16> = None;
    let mut token: Option<String> = None;
    let mut ice_public_ips: Vec<String> = Vec::new();
    let mut ice_udp_port: Option<u16> = None;
    let mut action: Option<ServeAction> = None;
    let mut join_secret_new = false;
    let mut saw_http = false;
    let mut saw_loopback_host = false;

    let mut i = 0;
    while i < rest.len() {
        let raw = rest[i].as_str();
        if !raw.starts_with('-') {
            if action.is_some() {
                return ServeDispatch::HandBack;
            }
            match raw {
                "install" => action = Some(ServeAction::Install),
                "uninstall" => action = Some(ServeAction::Uninstall),
                "restart" => action = Some(ServeAction::Restart),
                "status" => action = Some(ServeAction::Status),
                "join-secret" => action = Some(ServeAction::JoinSecret { new: false }),
                _ => return ServeDispatch::HandBack,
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
                        None => return ServeDispatch::HandBack,
                    },
                }
            }
            "--join" => {
                if inline.is_some() {
                    return ServeDispatch::HandBack;
                }
                join = true;
            }
            "--new" => {
                if inline.is_some() {
                    return ServeDispatch::HandBack;
                }
                join_secret_new = true;
            }
            "--sighost" => {
                let Some(v) = take_value(&mut i) else {
                    return ServeDispatch::HandBack;
                };
                if v.is_empty() {
                    return ServeDispatch::HandBack;
                }
                sighost = v.to_string();
            }
            "--port" => {
                let Some(v) = take_value(&mut i) else {
                    return ServeDispatch::HandBack;
                };
                let Ok(p) = v.parse::<u16>() else {
                    return ServeDispatch::HandBack;
                };
                port = Some(p);
            }
            "--token" => {
                let Some(v) = take_value(&mut i) else {
                    return ServeDispatch::HandBack;
                };
                if v.is_empty() {
                    return ServeDispatch::HandBack;
                }
                token = Some(v.to_string());
            }
            "--http" => {
                if inline.is_some() {
                    return ServeDispatch::HandBack;
                }
                saw_http = true;
            }
            "--host" => {
                let Some(v) = take_value(&mut i) else {
                    return ServeDispatch::HandBack;
                };
                if !LOOPBACK_HOSTS.contains(&v) {
                    return ServeDispatch::HandBack;
                }
                saw_loopback_host = true;
            }
            "--ice-public-ip" => {
                let Some(v) = take_value(&mut i) else {
                    return ServeDispatch::HandBack;
                };
                let parts: Vec<&str> = v
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .collect();
                if parts.is_empty() || !parts.iter().all(|s| is_valid_ice_ip(s)) {
                    return ServeDispatch::HandBack;
                }
                ice_public_ips.extend(parts.into_iter().map(str::to_string));
            }
            "--ice-udp-port" => {
                let Some(v) = take_value(&mut i) else {
                    return ServeDispatch::HandBack;
                };
                let Ok(p) = v.parse::<u16>() else {
                    return ServeDispatch::HandBack;
                };
                if p == 0 {
                    return ServeDispatch::HandBack;
                }
                ice_udp_port = Some(p);
            }
            _ => return ServeDispatch::HandBack,
        }
        i += 1;
    }

    if join_secret_new {
        match &mut action {
            Some(ServeAction::JoinSecret { new }) => *new = true,
            _ => return ServeDispatch::HandBack,
        }
    }

    if (saw_http || saw_loopback_host) && port.is_none() {
        return ServeDispatch::HandBack;
    }
    if (!ice_public_ips.is_empty() || ice_udp_port.is_some()) && webrtc.is_none() {
        return ServeDispatch::HandBack;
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
        return ServeDispatch::HandBack;
    }

    ServeDispatch::Run(ServeArgs {
        webrtc,
        join,
        sighost,
        port,
        token,
        ice_public_ips,
        ice_udp_port,
        action,
    })
}

/// `Some(json)` when `rest` is exactly `status --show` (`false`) or `status` with
/// `--show` and `--json` in either order (`true`).
fn status_show_form(rest: &[String]) -> Option<bool> {
    let r: Vec<&str> = rest.iter().map(String::as_str).collect();
    match r.as_slice() {
        ["status", "--show"] => Some(false),
        ["status", "--show", "--json"] | ["status", "--json", "--show"] => Some(true),
        _ => None,
    }
}

/// The `--json` status of a native service installed with an explicit room link:
/// the subset of `ay serve status --json` that the installed unit can answer.
fn room_status_json(console_url: &str) -> String {
    serde_json::to_string_pretty(&serde_json::json!({
        "installed": true,
        "shareLink": console_url,
        "shareLinkStale": false,
        "masked": false,
    }))
    .unwrap_or_default()
}

/// Dispatch `ay serve <rest>` natively in Rust.
///
/// MUST be called while the process is still single-threaded (before any tokio
/// runtime starts), because it removes secret-bearing env vars
/// (`AY_WEBRTC_URL`, `AGENT_YES_PID`) and optionally sets `AGENT_YES_UI_DIR` /
/// `AGENT_YES_ICE_*` before launching the async serve runtime.
pub fn dispatch_ay_serve(rest: &[String], ui_dir_hint: Option<&Path>) -> CliOutcome {
    let no_rust_env = std::env::var("AGENT_YES_NO_RUST").as_deref() == Ok("1");
    // `status --show` (with or without `--json`) is TypeScript's, except for a native
    // service installed with an explicit room link, which only the installed unit
    // knows: reveal it here. With no such room this falls through and hands back.
    if !no_rust_env {
        if let Some(json) = status_show_form(rest) {
            if let Ok(Some(url)) = serve::service::reveal_installed_console() {
                if json {
                    println!("{}", room_status_json(&url));
                } else {
                    let _ = serve::service::status();
                    println!("console: {url}");
                }
                return CliOutcome::Exit(0);
            }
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
    let out = std::process::Command::new("tailscale")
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

/// Shared execution engine for both `ayrs serve` and `ay serve`.
///
/// Must be called single-threaded before creating a tokio runtime.
pub fn run_serve_with_runtime(args: ServeArgs, ui_dir_hint: Option<&Path>) -> anyhow::Result<()> {
    // Read the room link out of the environment BEFORE the runtime starts any
    // thread (removing an env var is only sound single-threaded), so no agent
    // or shell this daemon spawns inherits it.
    let env_room = std::env::var(serve::service::ROOM_LINK_ENV)
        .ok()
        .filter(|v| !v.is_empty());
    std::env::remove_var(serve::service::ROOM_LINK_ENV);
    // Drop any inherited AGENT_YES_PID so console-spawned agents are clean
    // top-level agents rather than mis-rooted under the shell that launched serve.
    std::env::remove_var("AGENT_YES_PID");

    if let Some(dir) = ui_dir_hint {
        if std::env::var_os(serve::http::UI_DIR_ENV).is_none() && dir.is_dir() {
            std::env::set_var(serve::http::UI_DIR_ENV, dir);
        }
    }
    apply_ice_env(&args.ice_public_ips, args.ice_udp_port);

    // Synchronous service/secret actions do not need a tokio runtime.
    let webrtc = serve::service::resolve_webrtc(args.webrtc, env_room);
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

    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(run_daemon(
            webrtc,
            args.join,
            args.sighost,
            args.port,
            args.token,
        ))
}

async fn run_daemon(
    webrtc: Option<String>,
    join: bool,
    sighost: String,
    port: Option<u16>,
    explicit_token: Option<String>,
) -> anyhow::Result<()> {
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

    // Liveness stamp for the supervisor's `ay serve healthcheck`.
    let _heartbeat = serve::heartbeat::spawn();

    // Recover the login-shell env in the background now, so the first
    // /api/spawn doesn't pay the shell's rc-file startup cost.
    serve::shell_env::warm();

    // Sweep the orphan-reaper registry on startup.
    reaper::sweep();

    // Reclaim raw logs whose own writer cannot.
    serve::log_gc::spawn();

    // Return glibc per-thread arenas after a burst of renders. No-op off glibc.
    serve::heap_trim::spawn();

    // Load the serve token ONCE for both transports so they never race on a
    // fresh home.
    let token = if port.is_some() || webrtc.is_some() {
        match explicit_token {
            Some(t) => t,
            None => serve::api::load_or_create_token().context("serve token")?,
        }
    } else {
        String::new()
    };

    let http = port.map(|p| tokio::spawn(serve::http::run(p, token.clone())));
    match webrtc {
        Some(webrtc) => {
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
            })
            .await
        }
        None => match http {
            Some(h) => h.await?,
            None => anyhow::bail!("ay serve needs --webrtc and/or --port"),
        },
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
    fn status_show_form_accepts_show_with_json_in_either_order() {
        let f = |a: &[&str]| status_show_form(&s(a));
        assert_eq!(f(&["status", "--show"]), Some(false));
        assert_eq!(f(&["status", "--show", "--json"]), Some(true));
        assert_eq!(f(&["status", "--json", "--show"]), Some(true));
        assert_eq!(f(&["status", "--json"]), None);
        assert_eq!(f(&["status"]), None);
        assert_eq!(f(&["status", "--show", "--port", "1"]), None);
    }

    #[test]
    fn room_status_json_carries_the_installed_room_url() {
        let v: serde_json::Value =
            serde_json::from_str(&room_status_json("https://rooms.example/#alpha")).unwrap();
        assert_eq!(v["installed"], true);
        assert_eq!(v["shareLink"], "https://rooms.example/#alpha");
        assert_eq!(v["masked"], false);
    }

    #[test]
    fn ayrs_serve_status_accepts_show() {
        let cli = AyrsCli::try_parse_from(["ayrs", "serve", "status", "--show"]).unwrap();
        let AyrsCommand::Serve { action, .. } = cli.command;
        assert!(matches!(
            action,
            Some(AyrsServeAction::Status { show: true })
        ));
        let cli = AyrsCli::try_parse_from(["ayrs", "serve", "status"]).unwrap();
        let AyrsCommand::Serve { action, .. } = cli.command;
        assert!(matches!(
            action,
            Some(AyrsServeAction::Status { show: false })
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
}
