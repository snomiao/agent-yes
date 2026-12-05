// `ayrs` — standalone pure-Rust ay-serve daemon (experimental). Currently
// implements `ayrs serve --webrtc`: host a browser-console share room over
// WebRTC with no Bun/Node process involved. Coexists with the TS `ay serve`
// (separate room persisted in ~/.agent-yes/.share-room-ayrs).
#![allow(dead_code)]

#[path = "../agent_permissions.rs"]
mod agent_permissions;
// `--version` names the build (debug or release), as the agent-yes binary's does.
#[path = "../build_info.rs"]
mod build_info;
// pid_store::wrap_spawn_prompt renders the parent's standardized identity.
#[path = "../identity.rs"]
mod identity;
#[path = "../pid_store.rs"]
mod pid_store;
// needs_input classification reuses the CLI `needsInput`/`working` patterns
// that ship embedded in default.config.yaml, so the Rust daemon's dot matches
// `ay ls` exactly instead of re-deriving its own heuristics.
#[path = "../config_loader.rs"]
mod config_loader;
#[path = "../fifo.rs"]
mod fifo;
#[path = "../live_output.rs"]
mod live_output;
#[path = "../log_files.rs"]
mod log_files;
#[path = "../reaper.rs"]
mod reaper;
#[path = "../serve/mod.rs"]
mod serve;
#[path = "../supported_clis.rs"]
mod supported_clis;
#[path = "../vterm.rs"]
mod vterm;
// The serve API reports where each agent works, read from the wrapper's samples.
#[path = "../workdir_sampler.rs"]
mod workdir_sampler;

use clap::{Parser, Subcommand};

#[derive(Parser)]
#[command(
    name = "ayrs",
    version = build_info::VERSION,
    about = "agent-yes Rust serve daemon (experimental)"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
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
        #[arg(long)]
        join: bool,
        /// Private version-1 invite file; only its path is persisted.
        #[arg(long)]
        room_file: Option<std::path::PathBuf>,
        /// Signaling host when minting a room
        #[arg(long, default_value = serve::share::DEFAULT_SIGHOST)]
        sighost: String,

        /// Also (or instead) serve the console over a local HTTP port.
        /// 0 picks a free port. Loopback only.
        #[arg(long)]
        port: Option<u16>,

        /// Install/uninstall/inspect the daemon as a native OS service
        /// (launchd on macOS, systemd --user on Linux, Task Scheduler on
        /// Windows) instead of running it in the foreground.
        #[command(subcommand)]
        action: Option<ServeAction>,
    },
}

#[derive(Subcommand)]
enum ServeAction {
    /// Register `ayrs serve --webrtc` with the OS supervisor and start it
    Install,
    /// Stop and deregister the service
    Uninstall,
    /// Bounce the installed service (picks up a rebuilt binary; keeps the unit,
    /// the room and boot-autostart exactly as they are)
    Restart,
    /// Show whether the service is installed and running
    Status,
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

fn main() -> anyhow::Result<()> {
    // Read the room link out of the environment BEFORE the runtime starts any
    // thread (removing an env var is only sound single-threaded), so no agent
    // or shell this daemon spawns inherits it. It arrives in the env rather
    // than as `--webrtc <link>` because a command line is public: `ps` shows
    // it to every local user.
    let env_room = std::env::var(serve::service::ROOM_LINK_ENV)
        .ok()
        .filter(|v| !v.is_empty());
    std::env::remove_var(serve::service::ROOM_LINK_ENV);
    // A daemon started from inside an agent's shell (directly, or through an
    // oxmgr daemon that agent started) inherits that agent's AGENT_YES_PID for
    // its whole life. Every agent spawned through it would then be recorded as
    // that agent's child, and told to report to it, even long after it exited.
    // The TS server drops it at startup too (ts/serve.ts), but that code never
    // runs when `ay serve` hands off to ayrs.
    std::env::remove_var("AGENT_YES_PID");
    let cli = Cli::parse();
    // Reject before starting threads, minting credentials, inspecting a unit,
    // or invoking a supervisor. Actions do not consume private invite files yet.
    if matches!(
        &cli.command,
        Command::Serve {
            room_file: Some(_),
            action: Some(_),
            ..
        }
    ) {
        anyhow::bail!("--room-file is unsupported with service actions or join-secret");
    }
    let private_room = match &cli.command {
        Command::Serve {
            room_file: Some(path),
            webrtc,
            join,
            action: None,
            ..
        } => {
            if env_room.is_some() || webrtc.as_ref().is_some_and(|v| !v.is_empty()) {
                anyhow::bail!("choose --room-file or an explicit room link, not both");
            }
            let loaded = serve::service_config::read_private_room(path, None)?;
            if *join {
                loaded.require_member()?;
            }
            Some(loaded)
        }
        _ => None,
    };
    // This runs before the Tokio runtime creates threads. Member naming never
    // needs a credential-bearing supervisor environment variable.
    if let Some(name) = private_room.as_ref().and_then(|r| r.member_name.as_ref()) {
        std::env::set_var("AY_NAME", name);
    }
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(run(cli, env_room, private_room))
}

async fn run(
    cli: Cli,
    env_room: Option<String>,
    private_room: Option<serve::service_config::PrivateRoom>,
) -> anyhow::Result<()> {
    match cli.command {
        Command::Serve {
            webrtc,
            join,
            room_file,
            sighost,
            action,
            port,
        } => {
            // A bare --webrtc takes the link from the env when one was given.
            let webrtc = if let Some(room) = &private_room {
                Some(room.url.clone())
            } else {
                serve::service::resolve_webrtc(webrtc, env_room)
            };
            let join = join
                || private_room.as_ref().is_some_and(|r| {
                    serve::share::parse_share_url(&r.url).is_ok_and(|r| r.join.is_some())
                });
            if join && webrtc.is_none() && room_file.is_none() {
                anyhow::bail!("--join requires WebRTC");
            }
            let settings_overlay =
                serve::service_config::settings_overlay(|name| std::env::var(name).ok());
            let config = serve::service_config::ServiceConfig {
                webrtc: webrtc.is_some()
                    || room_file.is_some()
                    || (matches!(&action, Some(ServeAction::Install)) && port.is_none()),
                join,
                port,
                sighost: sighost.clone(),
                room_file,
                settings: serve::service_config::merge_settings(
                    &std::collections::BTreeMap::new(),
                    &settings_overlay,
                )?,
            };
            match action {
                // Service management never needs a room up front: the unit
                // re-runs `ayrs serve --webrtc` which loads/mints as usual.
                Some(ServeAction::Install) => {
                    return serve::service::install(&webrtc, &config, &settings_overlay)
                }
                Some(ServeAction::Uninstall) => return serve::service::uninstall(),
                Some(ServeAction::Restart) => return serve::service::restart(),
                Some(ServeAction::Status) => return serve::service::status(),
                Some(ServeAction::JoinSecret { new: true }) => {
                    if webrtc.as_deref().is_some_and(|w| !w.is_empty()) {
                        anyhow::bail!("join-secret --new mints a new room; drop --webrtc <link>");
                    }
                    print!("{}", serve::share::format_new_fleet_token(&sighost));
                    return Ok(());
                }
                Some(ServeAction::JoinSecret { new: false }) => {
                    return serve::share::print_join_secret(webrtc.as_deref(), &sighost)
                }
                None => {}
            }
            // Supervisors hand us a small open-files limit (launchd: 256) that
            // WebRTC peers — one UDP socket per interface each — chew through;
            // see serve/service.rs WANTED_NOFILE for what breaks past it.
            match serve::service::raise_fd_limit() {
                Some((before, after)) if after != before => {
                    eprintln!("[ayrs serve] open-files limit raised {before} -> {after}");
                }
                Some(_) => {}
                None => eprintln!("[ayrs serve] could not raise the open-files limit"),
            }

            // Liveness stamp for the supervisor's `ay serve healthcheck`
            // (serve/heartbeat.rs) — without it a stale stamp from an earlier
            // TypeScript daemon read as "wedged" and restarted us every ~45 s.
            let _heartbeat = serve::heartbeat::spawn();

            // Recover the login-shell env in the background now, so the first
            // /api/spawn doesn't pay the shell's rc-file startup cost (see
            // serve/shell_env.rs — launchd hands us a bare PATH).
            serve::shell_env::warm();

            // Sweep the orphan-reaper registry on startup: kill the recorded
            // process group of any PRIOR agent whose wrapper died without its
            // own cleanup. Mirrors rs/src/main.rs. Also the defense layer that
            // eventually clears any zombie an old (pre-fix) daemon left behind.
            reaper::sweep();

            // Reclaim raw logs whose own writer cannot: an agent exec'd before
            // log compaction shipped keeps that image for its whole life, so
            // nothing inside it will ever cap its log (see serve/log_gc.rs).
            serve::log_gc::spawn();

            // --port and --webrtc are independent transports over the SAME API
            // surface; running both is the normal local+remote setup.
            //
            // Load the serve token ONCE, here, for both of them. Each used to load
            // it on its own as they started, so on a fresh home both could mint a
            // token: the file kept one, and the HTTP server could hold the other
            // and answer every client with 401 until the next restart.
            let token = if port.is_some() || webrtc.is_some() {
                use anyhow::Context as _;
                serve::api::load_or_create_token().context("serve token")?
            } else {
                String::new() // nothing to serve: bailed out below
            };
            // Attest actual transport config and file identity, never credentials.
            // A raw explicit link has no noncredential persistent identity to
            // attest. Do not let it masquerade as the default persisted room.
            if private_room.is_some() || !webrtc.as_ref().is_some_and(|v| !v.is_empty()) {
                serve::service::write_run_receipt(
                    &config,
                    private_room.as_ref().map(|r| &r.identity),
                );
            }
            let http = port.map(|p| tokio::spawn(serve::http::run(p, token.clone())));
            match webrtc {
                Some(webrtc) => {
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
                        private_room: private_room.is_some(),
                    })
                    .await
                }
                None => match http {
                    Some(h) => h.await?,
                    None => anyhow::bail!("ayrs serve needs --webrtc and/or --port"),
                },
            }
        }
    }
}
