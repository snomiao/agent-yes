#[cfg(unix)]
use agent_yes::hot_upgrade;
use agent_yes::{
    agent_permissions, build_info, cli_control, cli_read, config_loader, fifo, identity,
    live_output, log_files, own_env, pid_store, reaper, running_lock, serve, stream,
    supported_clis, usage, utils, vterm, whoami, workdir_sampler,
};

mod cli;
mod codex_cloud;
mod codex_profile;
mod codex_restart;
mod codex_sessions;
mod command_mod;
mod config;
#[cfg(any(windows, test))]
mod conpty_mode_filter;
mod context;
#[cfg(unix)]
mod cursor_query;
mod front_door;
mod front_door_os;
mod idle_hooks;
mod idle_waiter;
mod init_msg;
mod installer;
mod profile_hot;
mod profile_switch;
mod terminal_relay;
// rustify's hand-back helper v7, unchanged but for ROOT_ENV: the packer and the
// install smoke test look for its texts in the binary. Its lines are longer
// than rustfmt's.
#[rustfmt::skip]
mod js_fallback;
mod logger;
mod messaging;
mod non_tty_renderer;
mod paste_scan;
mod pipe_input;
mod profile;
mod pty_spawner;
mod queued_immediate;
mod quota_wait;
mod ready_manager;
mod restart_request;
mod subagent_approval;
mod swarm;
mod title_scanner;
mod usage_monitor;
mod webhook;

use anyhow::Result;
use cli::CliArgs;
use tracing::{error, info};

/// Detect how the Rust binary was installed.
/// Returns "cargo" for ~/.cargo/bin, "git" if running from a git repo target dir, or the path hint.
fn detect_install_method() -> &'static str {
    let exe = match std::env::current_exe() {
        Ok(p) => p,
        Err(_) => return "unknown",
    };
    let exe_str = exe.to_string_lossy();

    if exe_str.contains(".cargo/bin") {
        return "cargo install";
    }
    if exe_str.contains("/target/release") || exe_str.contains("/target/debug") {
        return "cargo build (dev)";
    }
    if exe_str.contains("node_modules") {
        return "npm/bun";
    }
    "binary"
}

/// Quote one argv token for display in a copy-pasteable shell command. Leaves
/// shell-safe tokens (including a leading `~`/`~/path`, so `cd ~/foo` still
/// expands) bare; single-quotes anything else. Mirrors `shellDisplayQuote` in
/// ts/cwdPassthroughHint.ts.
fn shell_display_quote(s: &str) -> String {
    if s.is_empty() {
        return "''".to_string();
    }
    let safe = s
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "_@%+=:,./~-".contains(c));
    if safe {
        s.to_string()
    } else {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

/// Build the `--cwd` hint from a program name and its user args (everything after
/// argv[0]). Strips `--cwd <dir>` / `--cwd=<dir>` and rebuilds the copy-pasteable
/// `cd <dir> && <same command>` line. Returns None when no `--cwd` appears before
/// the `--` separator — past it the token belongs to the CLI or the prompt, and
/// agent-yes has no business reading it. Pure so it can be unit tested. Mirrors
/// detectCwdPassthrough in ts/cwdPassthroughHint.ts.
fn build_cwd_migration(prog: &str, user_args: &[String]) -> Option<String> {
    let end = user_args
        .iter()
        .position(|a| a == "--")
        .unwrap_or(user_args.len());
    let mut dir: Option<String> = None;
    let mut rest: Vec<String> = Vec::new();
    let mut saw = false;
    let mut i = 0;
    while i < user_args.len() {
        let arg = &user_args[i];
        if i < end && arg == "--cwd" {
            saw = true;
            // `--cwd DIR` — consume the value unless the next token is a flag.
            if let Some(next) = user_args.get(i + 1) {
                if !next.starts_with('-') {
                    dir = Some(next.clone());
                    i += 2;
                    continue;
                }
            }
            i += 1;
            continue;
        }
        if i < end {
            if let Some(v) = arg.strip_prefix("--cwd=") {
                saw = true;
                dir = Some(v.to_string());
                i += 1;
                continue;
            }
        }
        rest.push(arg.clone());
        i += 1;
    }
    if !saw {
        return None;
    }

    let mut cmd = shell_display_quote(prog);
    for a in &rest {
        cmd.push(' ');
        cmd.push_str(&shell_display_quote(a));
    }
    // `<dir>` is a placeholder shown when the flag had no value — keep it bare.
    let dir_disp = match dir {
        Some(ref d) => shell_display_quote(d),
        None => "<dir>".to_string(),
    };
    Some(format!(
        "\x1b[33m⚠ --cwd is not an agent-yes flag\x1b[0m — it is passed straight through to the CLI. To run the agent somewhere else:\n\n    cd {dir_disp} && {cmd}"
    ))
}

/// `--cwd <dir>` is not an agent-yes flag: it rides along to the target CLI like
/// any other unknown option, so the agent runs wherever `ay` was invoked. Print
/// the `cd <dir> && <same command>` hint so that's not a surprise, then continue.
/// The JS launcher prints its own (more faithful — it knows the `cy`/`ay` name the
/// user typed) copy and sets AGENT_YES_SUPPRESS_CWD_WARN, so this mirror only
/// fires on a direct `agent-yes … --cwd` invocation that bypassed the launcher.
fn warn_cwd_passthrough() {
    if std::env::var_os("AGENT_YES_SUPPRESS_CWD_WARN").is_some() {
        return;
    }
    let raw: Vec<String> = std::env::args().collect();
    let prog = raw
        .first()
        .map(|p| {
            p.rsplit(['/', '\\'])
                .next()
                .unwrap_or(p.as_str())
                .to_string()
        })
        .unwrap_or_else(|| "agent-yes".to_string());
    if let Some(msg) = build_cwd_migration(&prog, &raw[1..]) {
        eprintln!("{msg}");
    }
}

/// Who this binary is decides everything else (docs/front-door.md, section
/// 2): the npm command `ay` (the front door answers, starts the agent, or
/// hands back to the package's JavaScript), a command file whose package is
/// gone (one line, exit 127), or the plain runner (everything below, as
/// before). Decided before the tokio runtime exists, while the process has
/// one thread.
fn main() -> Result<()> {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    use front_door_os::{Checked, Role};
    let role = front_door_os::role();
    if !matches!(role, Role::Orphan(_)) {
        let args: Vec<_> = std::env::args_os().skip(1).collect();
        if matches!(
            args.first().and_then(|v| v.to_str()),
            Some("profile" | "profiles")
        ) && args.get(1..3).is_some_and(|v| v == ["codex", "switch"])
            && std::env::args_os()
                .next()
                .is_some_and(|v| command_mod::manager_name(std::path::Path::new(&v), false))
        {
            return profile_switch::client(
                &args[3..]
                    .iter()
                    .map(|v| v.to_string_lossy().into_owned())
                    .collect::<Vec<_>>(),
            );
        }
    }
    match command_mod::dispatch(&role) {
        Ok(Some(code)) => std::process::exit(code),
        Ok(None) => {}
        Err(error) => {
            eprintln!("ay mod: {error:#}");
            std::process::exit(1);
        }
    }
    match role {
        Role::Standalone => {
            // Handle `agent-yes serve ...` before `runner_main` starts its
            // tokio runtime so env vars can be cleaned single-threaded and
            // `serve::cli` owns its own runtime.
            let raw_args: Vec<String> = std::env::args().collect();
            if raw_args.get(1).map(String::as_str) == Some("serve") {
                if let cli_read::CliOutcome::Exit(code) =
                    serve::cli::dispatch_ay_serve(&raw_args[2..], None)
                {
                    std::process::exit(code);
                }
            }
            agent_yes::own_env::take_back();
            run_subcommand(&raw_args);
            runner_main(None)
        }
        Role::Orphan(orphan) => front_door_os::orphan_exit(&orphan),
        Role::Command(command) => {
            // A panic in the front door is a decline: the JavaScript answers.
            let checked = js_fallback::attempt(|| {
                Ok::<_, js_fallback::HandBack>(front_door_os::decide_and_check(&command))
            })
            .unwrap_or(Checked::HandBack(front_door::Reason::FrontDoorPanic));
            match checked {
                Checked::Answer(text) => front_door_os::answer(&command, &text),
                Checked::Native { args, banner } => {
                    agent_yes::own_env::take_back();
                    front_door_os::start_native(&command, &banner);
                    runner_main(Some(args))
                }
                Checked::NativeSubcommand(args) => {
                    if let Some(itself) = front_door_os::Itself::now() {
                        cli_read::set_background(move |args, dir| {
                            itself.start_in_background(args, dir)
                        });
                    }
                    let outcome = match args.first().map(String::as_str) {
                        Some("usage") => {
                            // Where the agents of a project keep their files.
                            agent_yes::own_env::take_back();
                            cli_read::CliOutcome::Exit(usage::cli::run_usage(&args[1..]))
                        }
                        Some("reap") => cli_read::CliOutcome::Exit(reaper::run_reap(&args[1..])),
                        Some("whoami") => {
                            cli_read::CliOutcome::Exit(whoami::run_whoami(&args[1..]))
                        }
                        Some("serve") => {
                            let ui_dir = command.root.join("lab").join("ui");
                            serve::cli::dispatch_ay_serve(&args[1..], Some(&ui_dir))
                        }
                        _ => cli_read::dispatch(&args)
                            .or_else(|| cli_control::dispatch(&args))
                            .unwrap_or(cli_read::CliOutcome::HandBack),
                    };
                    match outcome {
                        cli_read::CliOutcome::Exit(code) => {
                            front_door_os::forget_launcher_env(&command);
                            std::process::exit(code);
                        }
                        cli_read::CliOutcome::HandBack => {
                            front_door_os::hand_back(&command, front_door::Reason::Subcommand);
                        }
                    }
                }
                Checked::HandBack(reason) => front_door_os::hand_back(&command, reason),
            }
        }
    }
}

/// Native subcommands run directly in Rust without delegating to JS, and before the
/// runtime starts: none of its threads takes a signal that a command holds back.
fn run_subcommand(raw_args: &[String]) {
    match raw_args.get(1).map(String::as_str) {
        Some("usage") => {
            let code = usage::cli::run_usage(&raw_args[2..]);
            std::process::exit(code);
        }
        Some("reap") => {
            let code = reaper::run_reap(&raw_args[2..]);
            std::process::exit(code);
        }
        Some("whoami") => {
            let code = whoami::run_whoami(&raw_args[2..]);
            std::process::exit(code);
        }
        // Without a word it says what it can do.
        None if cli::is_manager_invocation() => {
            if let Some(cli_read::CliOutcome::Exit(code)) =
                cli_read::dispatch(&["help".to_string()])
            {
                std::process::exit(code);
            }
        }
        // To `cy`, `read` is a prompt, and its help is another text.
        Some(first) if !matches!(first, "read" | "help") || cli::is_manager_invocation() => {
            if let Some(cli_read::CliOutcome::Exit(code)) =
                cli_read::dispatch(&raw_args[1..]).or_else(|| cli_control::dispatch(&raw_args[1..]))
            {
                std::process::exit(code);
            }
        }
        _ => {}
    }
}

/// The agent runner. `native` is None in the Standalone role (the arguments
/// are the process's own), and the arguments the front door parsed for a
/// native start of the command `ay`.
#[tokio::main]
async fn runner_main(native: Option<cli::Args>) -> Result<()> {
    let is_native = native.is_some();
    let args = match native {
        // The front door has decided: nothing here reads the process's own
        // arguments, which are the user's and not the runner's vector.
        Some(parsed) => cli::resolve_args(parsed, "")?,
        None => {
            // Delegate management subcommands (ls/send/restart/stop/serve/…) to the JS
            // launcher. This binary is only the agent runner; without this, a leading
            // subcommand word would be parsed by clap as prompt text and spawn an agent.
            // Must run before parse_args(). See cli::maybe_delegate_subcommand.
            if let Some(code) = cli::maybe_delegate_subcommand() {
                std::process::exit(code);
            }

            // `--cwd` reads like an agent-yes flag but isn't one — it is forwarded to the
            // target CLI, so the agent runs wherever `ay` was invoked. Point at `cd` before
            // that surprises anyone. Runs AFTER the subcommand delegation above, so the
            // `--cwd` FILTER on `ay ls/status/spawn/schedule` never reaches this.
            warn_cwd_passthrough();

            // Parse CLI arguments
            cli::parse_args()?
        }
    };

    // Initialize logging
    logger::init(args.verbose);

    // A native start is the command of an installed npm package: the label is
    // what the runner of a handed-back start prints on the same machine
    // (docs/front-door.md, 1.3 item 2), whatever the executable's own path says.
    let install_method = if is_native {
        "npm/bun"
    } else {
        detect_install_method()
    };
    info!(
        "agent-yes v{} ({}) rust ({})",
        env!("CARGO_PKG_VERSION"),
        install_method,
        build_info::BUILD
    );

    // The agent always runs where the wrapper runs. There is no flag that moves it
    // (`--cwd` is forwarded to the CLI, see warn_cwd_passthrough), so the wrapper's
    // own cwd, the agent's cwd and the recorded cwd cannot drift apart — the
    // divergence that used to break display and search on agent-yes.com is
    // unreachable rather than merely fixed. To run elsewhere: `cd <dir> && ay …`.
    let cwd = std::env::current_dir()
        .map_err(|e| anyhow::anyhow!("Failed to get current working directory: {}", e))?
        .to_string_lossy()
        .to_string();

    // Check for swarm mode (new --swarm flag or deprecated --experimental-swarm)
    if args.swarm.is_some() {
        #[cfg(feature = "swarm")]
        {
            let exit_code = run_swarm_mode(args, &cwd).await?;
            std::process::exit(exit_code);
        }

        #[cfg(not(feature = "swarm"))]
        {
            swarm::swarm_not_available();
            std::process::exit(1);
        }
    }

    // Run the agent (or adopt an existing PTY after a SIGUSR2 hot-upgrade)
    let result = if args.adopt_pty_fd.is_some()
        || args.child_pid.is_some()
        || args.handoff_state.is_some()
    {
        run_adopted_agent(args).await
    } else {
        run_agent(args, &cwd).await
    };
    // The terminal is restored by now: stop streaming piped input (the producer
    // gets SIGPIPE when this process ends) and say why it stopped, if it did.
    pipe_input::shutdown();
    pipe_input::report_at_exit();
    let exit_code = result?;

    std::process::exit(exit_code);
}

async fn run_adopted_agent(args: CliArgs) -> Result<i32> {
    #[cfg(not(unix))]
    {
        let _ = args;
        anyhow::bail!("PTY hot-upgrade adopt mode is only supported on Unix");
    }

    #[cfg(unix)]
    {
        use crate::config::get_runtime_cli_config;
        use crate::context::AgentContext;
        use crate::pid_store::PidStore;
        use crate::pty_spawner::adopt_pty;

        let master_fd = args
            .adopt_pty_fd
            .ok_or_else(|| anyhow::anyhow!("--adopt-pty-fd is required in adopt mode"))?;
        let child_pid = args
            .child_pid
            .ok_or_else(|| anyhow::anyhow!("--child-pid is required in adopt mode"))?;
        let state_path = args
            .handoff_state
            .ok_or_else(|| anyhow::anyhow!("--handoff-state is required in adopt mode"))?;

        let state = hot_upgrade::read_and_remove_handoff_state(&state_path)?;
        let cli_config = get_runtime_cli_config(&state.cli)?;
        let pid = std::process::id();

        let mut ctx = adopt_pty(master_fd, child_pid)?;
        reaper::register(pid, child_pid as i32);

        let mut agent_ctx = AgentContext::new(
            state.cli.clone(),
            cli_config,
            state.verbose,
            args.robust,
            state.auto_yes,
            state.cwd.clone(),
            pid,
            state.rows.max(1),
            state.cols.max(1),
            state.non_tty,
            None,
        );
        agent_ctx.restore_from_handoff(&state).await;

        let fifo_path = state.fifo_file.as_ref().map(std::path::PathBuf::from);
        let pid_store = PidStore::new();
        pid_store.update_adopted(
            pid,
            &state.cli,
            state.prompt.as_deref(),
            &state.cwd,
            state.log_file.as_deref(),
            state.fifo_file.as_deref(),
            state.agent_id.clone(),
            state.started_at,
            state.parent_pid,
        );

        let _workdir_sampler = workdir_sampler::spawn(pid, state.agent_id.clone());
        let mut keyboard = None;

        let run_result = agent_ctx
            .run_with_fifo(
                &mut ctx,
                state.idle_exit,
                args.idle_action.as_deref(),
                fifo_path.clone(),
                &mut keyboard,
            )
            .await;

        ctx.reap_group();
        if let Some(ref p) = fifo_path {
            fifo::cleanup_fifo(p);
        }
        fifo::cleanup_stdin_activity(pid);
        workdir_sampler::remove_workdir(pid);

        let rendered_log = agent_ctx.finalize_log();
        let exit_code = run_result.as_ref().copied().unwrap_or(1);
        let exit_reason = if agent_ctx.is_user_abort {
            "user_abort"
        } else if exit_code == 0 {
            "completed"
        } else {
            "crashed"
        };
        pid_store.update_status(
            pid,
            "exited",
            Some(exit_code),
            Some(exit_reason),
            rendered_log.as_deref(),
        );
        webhook::notify("EXIT", state.prompt.as_deref().unwrap_or(""), &state.cwd);
        Ok(exit_code)
    }
}

#[cfg(unix)]
fn codex_socket(home: &std::path::Path) -> bool {
    use std::os::unix::fs::FileTypeExt;
    home.join("app-server-control/app-server-control.sock")
        .metadata()
        .is_ok_and(|m| m.file_type().is_socket())
}

#[cfg(not(unix))]
fn codex_socket(_: &std::path::Path) -> bool {
    false
}

// Keep in sync with localCodexTui in ts/codexFlags.ts. A single bare
// subcommand can also arrive as the parsed prompt.
fn codex_local_tui(args: &[String], prompt: Option<&str>) -> bool {
    let excluded = |arg: &str| {
        matches!(
            arg,
            "exec"
                | "e"
                | "app-server"
                | "exec-server"
                | "remote-control"
                | "login"
                | "logout"
                | "help"
                | "review"
                | "mcp"
                | "plugin"
                | "app"
                | "completion"
                | "update"
                | "doctor"
                | "sandbox"
                | "debug"
                | "queue"
                | "archive"
                | "delete"
                | "unarchive"
                | "migrate-rollouts"
                | "migrate-nfs-db"
                | "features"
                | "apply"
                | "agents"
                | "--remote"
                | "--remote-auth-token-env"
                | "--cloud"
                | "--no-daemon"
                | "--help"
                | "-h"
                | "--version"
                | "-V"
        )
    };
    !args
        .iter()
        .take_while(|s| *s != "--")
        .any(|s| excluded(s.split('=').next().unwrap_or_default()))
        && !prompt.is_some_and(excluded)
}

async fn run_agent(mut args: CliArgs, cwd: &str) -> Result<i32> {
    use crate::config::get_runtime_cli_config;
    use crate::context::AgentContext;
    use crate::pid_store::PidStore;
    use crate::pty_spawner::spawn_agent;

    let mut cli_config = get_runtime_cli_config(&args.cli)?;
    let cloud = args.cli == "codex-cloud";
    if cloud {
        command_mod::require_cloud()?;
    }
    profile::configure(
        &args.cli,
        &mut args.profile,
        &mut cli_config,
        &args.raw_cli_args,
    )
    .await?;
    let mut scoped = cloud || (args.cli == "codex" && args.profile.is_some());
    if scoped {
        anyhow::ensure!(
            !args.continue_session,
            "Use resume with an explicit thread ID for Cloud or a named Codex profile"
        );
        // Never replay a task or select the default cwd's thread after disconnect.
        args.robust = false;
    }
    if cloud {
        args.auto_yes = false;
        anyhow::ensure!(!args.skip_permissions, "codex-cloud does not support --yes");
        anyhow::ensure!(
            cli_config.binary.as_deref() == Some("codex") && cli_config.default_args == ["--cloud"],
            "codex-cloud requires the built-in codex --cloud launch"
        );
    }
    if let Err(error) = usage_monitor::prepare(cwd, &args.cli) {
        tracing::warn!("Workspace usage monitor setup failed: {error}");
    }

    // Rust-first NDJSON / JSON-stream pipe mode — checked BEFORE PTY `<ay-msg>`
    // envelope wrapping so stream tasks stay verbatim, and inspecting `raw_cli_args`
    // so native flags after `--` (e.g. `ay claude -- -p --output-format stream-json`)
    // are recognized too.
    let mut stream_candidate: Vec<String> = Vec::new();
    stream_candidate.extend(cli_config.default_args.iter().cloned());
    stream_candidate.extend(args.raw_cli_args.iter().cloned());
    if let Some(mut plan) = crate::stream::detect::plan_stream_launch(
        &args.cli,
        &stream_candidate,
        args.explicit_prompt.as_deref(),
        args.stream,
    ) {
        {
            let binary = cli_config.binary.as_deref().unwrap_or(args.cli.as_str());
            if !installer::ensure_cli_installed(
                &args.cli,
                binary,
                &cli_config.install,
                args.install,
            ) {
                return Ok(127);
            }
        }
        if args.skip_permissions {
            if matches!(
                plan.protocol,
                crate::stream::types::StreamProtocol::CodexAppServer
            ) {
                plan.bypass_approvals = true;
            } else {
                for ya in &cli_config.yes_args {
                    if !plan.args.contains(ya) {
                        plan.args.push(ya.clone());
                    }
                }
                if cli_config.yes_args.is_empty()
                    && matches!(plan.protocol, crate::stream::types::StreamProtocol::Claude)
                {
                    plan.args.push("--dangerously-skip-permissions".to_string());
                }
            }
        }
        if args.continue_session
            && matches!(plan.protocol, crate::stream::types::StreamProtocol::Claude)
            && !plan.args.iter().any(|a| a == "--continue" || a == "-c")
        {
            plan.args.push("--continue".to_string());
        }
        let perms = crate::agent_permissions::derive_permissions(
            &plan.args,
            &cli_config.yes_args,
            false,
            false,
        );
        return crate::stream::runner::run_stream(crate::stream::runner::StreamRunConfig {
            plan,
            cwd: cwd.to_string(),
            binary: cli_config.binary.clone(),
            profile: args.profile.clone(),
            extra_env: cli_config.env.clone(),
            permissions: Some(perms),
            no_tty: args.no_tty,
            force_tty: args.force_tty,
        })
        .await;
    }

    // Wrap the initial spawn prompt in the same nonce-tagged `<ay-msg …>`
    // provenance envelope that `ay send` applies, when this agent was spawned BY
    // another agent — so a child can authenticate its bootstrap prompt, the one
    // message that establishes its threat model for the parent. No-op for a
    // top-level (human-launched) agent or a slash command; see
    // pid_store::wrap_spawn_prompt. Skipped for shell CLIs ("typed"): their prompt
    // is a command typed into an interactive shell, and `<ay-msg …>` tags would be
    // executed as a command rather than read as provenance.
    if !cloud && cli_config.prompt_arg != "typed" {
        if let Some(prompt) = args.prompt.take() {
            args.prompt = Some(crate::pid_store::wrap_spawn_prompt(&prompt));
        }
    }

    // Pre-flight: make sure the wrapped CLI is actually installed before we
    // enter the spawn/restart loop. A missing CLI otherwise produces an endless
    // crash-restart loop (the shell prints "not recognized", exits 1, and
    // --robust restarts). Instead, show the install command and offer to run it.
    {
        let binary = cli_config.binary.as_deref().unwrap_or(args.cli.as_str());
        if !installer::ensure_cli_installed(&args.cli, binary, &cli_config.install, args.install) {
            // 127 = conventional "command not found" exit status.
            return Ok(127);
        }
    }

    // `producer | ay <harness> "prompt"`: when stdin is a pipe or a file, take it
    // over now, before anything else can read it (see pipe_input.rs). The first
    // batch of piped lines is composed into the prompt below; the rest streams
    // as messages once the agent is ready. None for every other stdin.
    let pipe = pipe_input::start(&cli_config.prompt_arg);

    // Build command arguments in the SAME order the TypeScript runtime builds
    // them (ts/index.ts): default_args first, then user cli_args, then the
    // prompt (front for `first-arg`, back for `last-arg`), then `-y` yolo args.
    // Order matters for CLIs whose default_args are launcher flags that must
    // precede the first positional — dsh-legacy needs `--profile headless` before the
    // task it boots.
    let mut cmd_args: Vec<String> = Vec::new();
    cmd_args.extend(cli_config.default_args.iter().cloned());
    cmd_args.extend(args.cli_args.iter().cloned());

    let switchable = args.cli == "codex"
        && codex_local_tui(
            &cmd_args
                .iter()
                .filter(|a| a.as_str() != "--no-daemon")
                .cloned()
                .collect::<Vec<_>>(),
            args.prompt.as_deref(),
        )
        && !is_noninteractive_codex_invocation("codex", &cmd_args)
        && cli_config.binary.as_deref().unwrap_or("codex") == "codex";
    let hot = switchable
        && !cmd_args.iter().any(|arg| arg == "--no-daemon")
        && args.profile.is_some()
        && command_mod::hot_enabled()?;
    // A shared Codex daemon starts tools outside the wrapper's process tree.
    // Keep the wrapper as an ancestor so sender verification works even when
    // the shell strips AGENT_YES_PID. Apply before capturing restart arguments.
    if args.cli == "codex"
        && cli_config.binary.as_deref().unwrap_or("codex") == "codex"
        && !hot
        && std::env::var("AY_CODEX_SHARED_DAEMON").as_deref() != Ok("1")
        && codex_local_tui(&cmd_args, args.prompt.as_deref())
        && (args.profile.is_some()
            || codex_restart::home(&cli_config, cwd).is_some_and(|home| codex_socket(&home)))
    {
        cmd_args.insert(0, "--no-daemon".into());
    }

    let mut resume_base = cmd_args.clone();

    // Wrap a SUB-agent's initial prompt in `<ay-init-msg …>` — the same
    // attribution + reply route `ay send` puts on every later message, plus an
    // explicit duty to report back when finished or stuck. Only the DELIVERED
    // prompt is wrapped: `args.prompt` stays the raw task, so the registry (and
    // therefore `ay ls`) still shows what this agent was actually asked to do.
    // No-op for a top-level agent (no inherited AGENT_YES_PID). See init_msg.rs
    // — the format is byte-identical to ts/initMsg.ts.
    let delivered_prompt: Option<String> = args.prompt.as_ref().map(|raw| {
        if cloud {
            return raw.clone();
        }
        let spawner = std::env::var("AGENT_YES_PID")
            .ok()
            .and_then(|v| v.trim().parse::<u32>().ok())
            .filter(|p| *p > 0)
            .and_then(|parent| {
                let records = PidStore::new().read_all().ok()?;
                init_msg::spawner_from_records(&records, parent)
            });

        match spawner {
            Some(s) => {
                // The spawner runs on THIS host (we resolved it from a local
                // wrapper pid), so the local user/host and its cwd's branch are
                // the right defaults — same call ts/index.ts makes.
                let ident = identity::format_identity(&identity::IdentityParts {
                    cwd: &s.cwd,
                    pid: s.pid,
                    ..Default::default()
                });
                init_msg::build_init_msg(raw, &s, &init_msg::mint_nonce(), &ident)
            }
            None => raw.clone(),
        }
    });

    // Piped text joins the prompt AFTER the provenance wrapping above, so the
    // wrapper is not applied to it twice; `args.prompt` stays the raw
    // command-line prompt, so the registry never holds piped data.
    let delivered_prompt = match &pipe {
        Some(session) => session.compose(delivered_prompt),
        None => delivered_prompt,
    };

    // Add prompt based on promptArg configuration.
    //
    // "typed" is the shell mode (bash/cmd/powershell): the prompt is NOT passed
    // as an argv (that would run-and-exit, e.g. `bash -c`), it is typed into the
    // interactive session after the shell prompt is ready — see `initial_input`
    // below and its consumer in AgentContext::run_with_fifo.
    let mut deferred_first_arg_prompt: Option<String> = None;
    if let Some(ref prompt) = delivered_prompt {
        match cli_config.prompt_arg.as_str() {
            "first-arg" => {
                // Placed below, once `-y` and restore/session args are in `cmd_args`: a
                // `--` guard must come after every flag, or Codex reads them as positionals.
                deferred_first_arg_prompt = Some(prompt.clone());
            }
            "last-arg" => {
                cmd_args.push(prompt.clone());
            }
            "typed" => {}
            flag if flag.starts_with("--") || flag.starts_with("-") => {
                // `--flag <prompt>` goes at the FRONT (matching ts/index.ts):
                // `[flag, prompt, …default_args, …cli_args]`.
                cmd_args.insert(0, prompt.clone());
                cmd_args.insert(0, flag.to_string());
            }
            _ => {}
        }
    }

    // For "typed" (shell) CLIs, carry the prompt into the run loop so it is typed
    // into the live session once ready; every other mode delivered it via argv.
    let initial_input = if cli_config.prompt_arg == "typed" {
        delivered_prompt.clone()
    } else {
        None
    };

    // Add the per-CLI "yolo" args if -y was passed. Each CLI declares its own
    // (claude: --dangerously-skip-permissions; codex:
    // --dangerously-bypass-approvals-and-sandbox). Codex rejects the claude flag
    // outright, and its bwrap sandbox fails to init inside an already-sandboxed
    // container ("bwrap: Failed to make / slave: Permission denied"), so its
    // bypass flag is the correct escape hatch for those environments.
    // Appended after default_args (matching the TS fallback in ts/index.ts).
    if args.skip_permissions {
        cmd_args.extend(cli_config.yes_args.iter().cloned());
    }

    // Codex session resume: look up stored session ID for this cwd
    if args.continue_session && crate::cli::is_codex_family(&args.cli) {
        if let Some(session_id) = codex_sessions::get_session(cwd) {
            info!("Resuming codex session: {}", session_id);
            cmd_args.push("--session".to_string());
            cmd_args.push(session_id);
        } else {
            cmd_args.extend(cli_config.restore_args.iter().cloned());
        }
    } else if args.continue_session {
        cmd_args.extend(cli_config.restore_args.iter().cloned());
    }

    if let Some(prompt) = deferred_first_arg_prompt.as_deref() {
        place_first_arg_prompt(&args.cli, &args.cli_args, &mut cmd_args, prompt);
    }

    // Subcommands accept their own --cloud option. Never leave it at the
    // interactive top level when launching a non-interactive task.
    if cloud {
        if let Some(pos) = agent_yes::cli_control::codex_subcommand_index(&args.cli_args) {
            cmd_args.remove(0);
            cmd_args.insert(pos + 1, "--cloud".into());
        }
    }
    // For an in-place `ay restart --foreground`: the launch argv as it was
    // (`fresh` replays it), and the same argv WITHOUT the prompt, which a resume
    // builds on so a resumed session isn't handed its first task a second time.
    let initial_cmd_args = cmd_args.clone();
    if args.skip_permissions {
        resume_base.extend(cli_config.yes_args.iter().cloned());
    }

    // Acquire run lock if --queue
    let _lock = if args.queue {
        let lock = running_lock::RunningLock::new(cwd);
        lock.acquire(args.prompt.as_deref()).await?;
        Some(lock)
    } else {
        None
    };

    let pid = std::process::id();

    // Decide TTY vs plain rendering once. When stdout is piped/redirected (or
    // --no-tty / NO_COLOR / CI), emit plain rendered text instead of the raw
    // TUI byte stream. See docs/non-tty-output.md.
    let stdout_is_tty = std::io::IsTerminal::is_terminal(&std::io::stdout());
    let render_plain =
        crate::non_tty_renderer::should_render_plain(args.force_tty, args.no_tty, stdout_is_tty);
    if render_plain {
        info!("stdout is not a TTY (or --no-tty): emitting plain rendered text on exit");
    }

    // Clean up stale PID records on startup
    let mut pid_store = PidStore::new().with_profile(args.profile.clone());
    // Directory-based recovery also finds files whose registry rows were pruned.
    log_files::compact_orphan_logs(cwd);
    pid_store.prune_old_logs();
    pid_store.clean_stale();
    // ...then recover any agent that a PRIOR clean_stale dropped while it was
    // still running (see PidStore::recover_orphans). Ordered after the sweep so
    // it observes the post-sweep registry, and scoped to this agent's own
    // project dir plus the global one — a startup must not stat the whole disk.
    {
        let mut dirs: Vec<std::path::PathBuf> = Vec::new();
        if let Some(g) = crate::log_files::global_dir() {
            dirs.push(g);
        }
        if let Ok(cwd) = std::env::current_dir() {
            if let Some(d) = crate::log_files::project_log_dir(&cwd.to_string_lossy()) {
                dirs.push(d);
            }
        }
        let recovered = pid_store.recover_orphans(&dirs);
        if recovered > 0 {
            info!(
                "recovered {} unregistered but still-running agent(s)",
                recovered
            );
        }
    }

    // Defense-in-depth: sweep the orphan-reaper registry, killing the recorded
    // process group of any PRIOR agent whose wrapper died without running its own
    // reap_group (SIGKILL / OOM / force-restart). Cheap and runs on every start.
    reaper::sweep();

    // Crash-restart loop guard: if the agent keeps exiting non-zero almost
    // immediately, restarting is futile (misconfig, broken install, etc.).
    // Track consecutive fast failures and give up after a few rather than
    // spinning forever.
    let mut fast_failures: u32 = 0;
    let mut is_initial_launch = true;

    // In-place restart state. A marker left by a dead process that had our pid
    // number must never trigger a respawn, so start from a clean slate. The
    // agent id minted on the first iteration is re-used by every respawn: the
    // wrapper (and so the pid, FIFO and terminal) is the same agent throughout.
    restart_request::clear(pid);
    let mut stable_agent_id: Option<String> = None;
    let mut in_place_restart = false;
    let mut iter_initial_input = initial_input.clone();
    let mut keyboard = None;
    let mut resuming: Option<codex_restart::Restart> = None;
    let mut codex_scope = if !cloud && cli::is_codex_family(&args.cli) {
        codex_restart::home(&cli_config, cwd)
            .and_then(|home| Some((home.clone(), home.canonicalize().ok()?)))
    } else {
        None
    };
    const MAX_FAST_FAILURES: u32 = 3;
    const FAST_FAILURE_WINDOW: std::time::Duration = std::time::Duration::from_secs(3);

    loop {
        let iter_start = std::time::Instant::now();

        let mut launch = cmd_args.clone();
        let backend = if hot {
            let home = codex_scope
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("Missing profile home"))?
                .1
                .clone();
            Some(profile_hot::Hot::start(
                home,
                cwd.into(),
                &mut launch,
                &mut cli_config,
            )?)
        } else {
            None
        };
        // Spawn the agent process
        let mut ctx = match spawn_agent(
            &args.cli,
            &launch,
            &cli_config,
            cwd,
            args.verbose,
            codex_scope.as_ref().filter(|_| resuming.is_some()),
        )
        .await
        {
            Ok(ctx) => ctx,
            Err(_) if resuming.is_some() => {
                resuming.as_mut().unwrap().failed();
                return Ok(1);
            }
            Err(e) => return Err(e),
        };

        // Record (wrapper pid, agent pgid) so a later sweep reaps this agent's
        // process group if WE die before running reap_group (e.g. SIGKILL).
        if let Some(child_pid) = ctx.child.process_id() {
            reaper::register(std::process::id(), child_pid as i32);
        }

        // Create agent context (also initialises log file)
        let (term_cols, term_rows) = crate::pty_spawner::get_terminal_size();
        let mut agent_ctx = AgentContext::new(
            args.cli.clone(),
            cli_config.clone(),
            args.verbose,
            args.robust,
            args.auto_yes,
            cwd.to_string(),
            pid,
            term_rows,
            term_cols,
            render_plain,
            iter_initial_input.clone(),
        );
        let launch_prompt = if resuming.is_none() {
            args.prompt.as_deref()
        } else {
            None
        };
        agent_ctx.codex_startup_update_eligible = crate::cli::is_codex_family(&args.cli)
            && !is_noninteractive_codex_invocation(
                &args.cli,
                &effective_codex_args(&cli_config.default_args, &args.raw_cli_args),
            );
        agent_ctx.codex_session_isolated = scoped;
        agent_ctx.codex_scope = codex_scope.clone();
        agent_ctx.resumed = resuming.take();
        if let Some((_, original)) = codex_scope
            .as_ref()
            .filter(|_| switchable && (hot || resume_base.iter().any(|a| a == "--no-daemon")))
        {
            agent_ctx.hot = backend;
            agent_ctx.control = profile_switch::listen(cli_config.clone(), original.clone())
                .map_err(|e| eprintln!("ay: profile switch unavailable ({e})"))
                .ok();
        }
        if let Some(p) = launch_prompt {
            agent_ctx.set_launch_prompt(p);
        }

        // Create per-pid FIFO for `cy send <keyword> <msg>`. Best-effort —
        // failure (Windows, full disk, etc.) just means cy send won't work
        // against this agent. The agent itself runs fine without it.
        let fifo_path = fifo::fifo_path(pid);
        let fifo_path = match &fifo_path {
            Some(p) => match fifo::create_fifo(p) {
                Ok(()) => Some(p.clone()),
                Err(e) => {
                    tracing::warn!("Failed to create FIFO at {:?}: {}", p, e);
                    None
                }
            },
            None => None,
        };
        let fifo_str = fifo_path.as_ref().map(|p| p.to_string_lossy().to_string());

        // Register in PID store and send RUNNING webhook
        let log_file = agent_ctx.raw_log_path();
        // Stamp the permission posture alongside the record: `auto_continue` is
        // robust AND a CLI that declares restore_args — robust alone only
        // restarts, it resumes nothing. Mirrors ts/index.ts.
        let permissions = agent_permissions::derive_permissions(
            &cmd_args,
            &cli_config.yes_args,
            args.robust,
            args.robust && !cli_config.restore_args.is_empty(),
        );
        pid_store.register_with_agent_id(
            pid,
            &args.cli,
            launch_prompt,
            cwd,
            log_file.as_deref(),
            fifo_str.as_deref(),
            Some(permissions),
            stable_agent_id.clone(),
        );
        webhook::notify("RUNNING", launch_prompt.unwrap_or(""), cwd);

        // Sample where the agent's shells actually work (workdir_sampler.rs);
        // stops when this iteration's loop ends.
        let my_pid = std::process::id();
        let my_record = pid_store.find_agent(my_pid);
        let agent_id = my_record.as_ref().and_then(|r| r.agent_id.clone());
        let started_at_ms = my_record
            .as_ref()
            .map(|r| r.started_at)
            .unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
        let parent_pid = my_record.as_ref().and_then(|r| r.parent_pid);
        let parent_agent_id = parent_pid
            .and_then(|ppid| pid_store.find_agent(ppid))
            .and_then(|r| r.agent_id);
        agent_ctx.set_identity(
            agent_id.clone(),
            started_at_ms,
            launch_prompt.map(str::to_string),
            parent_pid,
            parent_agent_id,
        );
        if stable_agent_id.is_none() {
            stable_agent_id = agent_id.clone();
        }
        // A crashed predecessor with our pid may have left a sample behind.
        workdir_sampler::remove_workdir(my_pid);
        let _workdir_sampler = workdir_sampler::spawn(my_pid, agent_id);

        // After an in-place restart, tell the waiting `ay restart` once the
        // respawned CLI is ready for input. Aborted with the iteration, so a CLI
        // that dies before becoming ready never reports ready.
        let ready_reporter = in_place_restart.then(|| {
            let mut first_ready = agent_ctx.stdin_first_ready.clone();
            tokio::spawn(async move {
                first_ready.wait().await;
                restart_request::mark_ready(pid);
            })
        });
        in_place_restart = false;

        // Stream the rest of a pipe once the agent can take messages: first
        // ready, registered above, plus a short settle (the same pattern as
        // the shell's typed prompt). Started once; a respawn keeps the stream.
        let pump_gate = pipe.as_ref().filter(|p| p.has_pump()).map(|p| {
            let mut first_ready = agent_ctx.stdin_first_ready.clone();
            let starter = p.pump_handle();
            tokio::spawn(async move {
                first_ready.wait().await;
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                starter.start();
            })
        });
        if let Some(session) = &pipe {
            agent_ctx.set_pipe_input(session.tty.clone());
        }

        // Run the main loop
        let run_result = agent_ctx
            .run_with_fifo(
                &mut ctx,
                args.timeout_ms,
                args.idle_action.as_deref(),
                fifo_path.clone(),
                &mut keyboard,
            )
            .await;

        if let Some(alias) = agent_ctx.switched.take() {
            args.profile = Some(alias);
            pid_store = pid_store.with_profile(args.profile.clone());
            codex_scope = agent_ctx.codex_scope.clone();
            cli_config = agent_ctx.cli_config.clone();
        }

        // Reap the agent's process group. claude has exited (or is exiting), but
        // any descendant it leaked — a `yes | cmd`, a background build, etc. —
        // would otherwise keep running, orphaned to PID 1 and often pinning a
        // core. The child's pgid survives that reparenting, so this catches them.
        // Runs on every loop exit (crash, fatal, normal, restart).
        ctx.reap_group();
        if let Some(h) = ready_reporter {
            h.abort();
        }
        if let Some(h) = pump_gate {
            h.abort();
        }

        // FIFO cleanup — happens for every loop exit (crash, fatal, normal).
        if let Some(ref p) = fifo_path {
            fifo::cleanup_fifo(p);
        }
        // Drop the typing-activity marker so a dead pid's stale timestamp can't
        // linger and mislead `ay ls`/`ay send` after this agent is gone.
        fifo::cleanup_stdin_activity(pid);
        workdir_sampler::remove_workdir(pid);

        // Render the full scrollback to <pid>.log and drop the now-redundant
        // raw byte log (kept only when the session used the alternate screen).
        // The returned path repoints the pid index from the raw log to it.
        let rendered_log = agent_ctx.finalize_log();
        // Even an I/O error in the event loop must run finalization and cleanup.
        let exit_code = run_result.as_ref().copied().unwrap_or(1);

        let restart_after_codex_update = is_initial_launch
            && run_result.is_ok()
            && exit_code == 0
            && !agent_ctx.is_user_abort
            && !agent_ctx.is_fatal
            && !is_noninteractive_codex_invocation(
                &args.cli,
                &effective_codex_args(&cli_config.default_args, &args.raw_cli_args),
            )
            && agent_ctx.completed_codex_startup_update();
        is_initial_launch = false;

        // Update PID store and send EXIT webhook
        // Consumed here (not after the status update) so the exit it asked for
        // is recorded as a restart rather than a completion or crash.
        let restart_req = if run_result.is_ok() {
            restart_request::take_pending(pid)
        } else {
            None
        };
        let exit_reason = if restart_req.is_some() || agent_ctx.codex_restart.is_some() {
            "restarted"
        } else if agent_ctx.is_user_abort {
            "user_abort"
        } else if agent_ctx.is_fatal {
            "fatal"
        } else if restart_after_codex_update {
            "codex_updated"
        } else if exit_code == 0 {
            "completed"
        } else {
            "crashed"
        };
        pid_store.update_status(
            pid,
            "exited",
            Some(exit_code),
            Some(exit_reason),
            rendered_log.as_deref(),
        );
        webhook::notify(
            "EXIT",
            &format!("{} exitCode={}", exit_reason, exit_code),
            cwd,
        );
        if let Some(mut request) = agent_ctx.codex_restart.take() {
            if run_result.is_ok() && exit_code == 0 && !agent_ctx.is_user_abort {
                if let Ok(id) = request.prepare() {
                    if let Some(target) = request.target.as_ref() {
                        anyhow::ensure!(
                            target.home.canonicalize()? == target.home,
                            "Profile home changed"
                        );
                        cli_config.env.insert(
                            "CODEX_HOME".into(),
                            target.home.to_string_lossy().into_owned(),
                        );
                        codex_scope = Some((target.home.clone(), target.home.clone()));
                        args.profile = Some(target.alias.clone());
                        pid_store = pid_store.with_profile(args.profile.clone());
                        scoped = true;
                        args.robust = false;
                    }
                    cmd_args = codex_restart::resume_args(&resume_base, &id);
                    iter_initial_input = None;
                    fast_failures = 0;
                    eprintln!("ay: resuming Codex thread {id}");
                    resuming = Some(request);
                    continue;
                }
            }
            request.failed();
            return Ok(1);
        }
        // A failed explicit resume must never fall through to the fresh or
        // robust startup paths, even if the child exited successfully.
        if let Some(mut r) = agent_ctx.resumed.take() {
            if !agent_ctx.is_user_abort
                && (!agent_ctx.resume_ready
                    || exit_code != 0
                    || run_result.is_err()
                    || agent_ctx.should_restart_without_continue)
            {
                r.failed();
                return Ok(exit_code.max(1));
            }
        }
        run_result?;

        // `ay restart --foreground` asked for this exit: respawn the CLI in this
        // same wrapper (same pid, FIFO, agent id and terminal) instead of
        // returning. Checked first: the exit it requested is not a crash, and a
        // CLI that exits 0 would otherwise end the wrapper.
        if let Some(req) = restart_req {
            let default_resume = restart_request::resume_args(
                crate::cli::is_codex_family(&args.cli),
                if crate::cli::is_codex_family(&args.cli) {
                    codex_sessions::get_session(cwd)
                } else {
                    None
                },
                &cli_config.restore_args,
            );
            cmd_args = restart_request::respawn_args(
                &req,
                &initial_cmd_args,
                &resume_base,
                &cli_config.restore_args,
                default_resume,
            );
            // A resumed shell must not have its launch command typed again.
            iter_initial_input = if req.fresh {
                initial_input.clone()
            } else {
                None
            };
            fast_failures = 0;
            in_place_restart = true;
            info!(
                "In-place restart requested; respawning {} {:?}",
                args.cli, cmd_args
            );
            continue;
        }

        if restart_after_codex_update {
            info!("Codex updated successfully; restarting with the same arguments");
            continue;
        }

        // Handle restart-without-continue (e.g., "No conversation found to continue")
        // Must be checked before normal crash restart to avoid re-adding --continue
        if agent_ctx.should_restart_without_continue {
            info!("Restarting without continue args...");
            // Remove restore args (--continue, --resume) from cmd_args
            cmd_args.retain(|a| !cli_config.restore_args.contains(a));
            continue;
        }

        // Check if we should restart
        if args.robust && exit_code != 0 && !agent_ctx.is_fatal && !agent_ctx.is_user_abort {
            // Count consecutive fast failures; a run that survived past the
            // window is a real session, so reset the counter on it.
            if iter_start.elapsed() < FAST_FAILURE_WINDOW {
                fast_failures += 1;
            } else {
                fast_failures = 0;
            }
            if fast_failures >= MAX_FAST_FAILURES {
                error!(
                    "Agent exited non-zero within {}s {} times in a row — giving up to avoid a \
                     crash-restart loop (last exit code {}). Check the agent CLI and its config.",
                    FAST_FAILURE_WINDOW.as_secs(),
                    fast_failures,
                    exit_code
                );
                return Ok(exit_code);
            }
            info!("Agent crashed with code {}, restarting...", exit_code);
            // Add restore args for next iteration
            if !cmd_args.iter().any(|a| cli_config.restore_args.contains(a)) {
                cmd_args.extend(cli_config.restore_args.iter().cloned());
            }
            continue;
        }

        return Ok(exit_code);
    }
}

/// Run in swarm mode - P2P agent networking
#[cfg(feature = "swarm")]
async fn run_swarm_mode(args: CliArgs, cwd: &str) -> Result<i32> {
    use crate::swarm::{
        generate_room_code, SwarmCommand, SwarmConfig, SwarmEvent2, SwarmNode, SwarmUrlConfig,
    };
    use tokio::sync::mpsc;
    use tracing::{info, warn};

    // Parse swarm value using new URL parser
    let swarm_value = args.swarm.as_deref();
    let mut url_config = SwarmUrlConfig::parse(swarm_value);

    // Merge deprecated flags (for backwards compatibility)
    if !args.swarm_bootstrap.is_empty() && url_config.bootstrap_peers.is_empty() {
        url_config.bootstrap_peers = args.swarm_bootstrap.clone();
    }
    if args.swarm_topic != "agent-yes-swarm" && url_config.topic == "agent-yes-swarm" {
        url_config.topic = args.swarm_topic.clone();
    }

    // Generate room code for this session
    let room_code = generate_room_code();

    info!("Starting swarm mode");
    info!("  Topic: {}", url_config.topic);
    info!("  Room Code: {}", room_code);
    if !url_config.bootstrap_peers.is_empty() {
        info!("  Bootstrap peers: {:?}", url_config.bootstrap_peers);
    }
    if let Some(ref code) = url_config.room_code {
        info!("  Resolving room code: {}", code);
    }

    let listen_addr = url_config
        .listen_addr
        .or(args.swarm_listen)
        .unwrap_or_else(|| "/ip4/0.0.0.0/tcp/0".to_string());

    let config = SwarmConfig {
        listen_addr,
        topic: url_config.topic.clone(),
        bootstrap_peers: url_config.bootstrap_peers.clone(),
        cli: args.cli.clone(),
        cwd: cwd.to_string(),
        room_code: Some(room_code.clone()),
        room_code_to_resolve: url_config.room_code.clone(),
    };

    let node = SwarmNode::new(config).await?;

    // Create channels for communication
    let (cmd_tx, cmd_rx) = mpsc::channel::<SwarmCommand>(100);
    let (event_tx, mut event_rx) = mpsc::channel::<SwarmEvent2>(100);

    // Spawn the swarm node
    let swarm_handle = tokio::spawn(async move {
        if let Err(e) = node.run(cmd_rx, event_tx).await {
            tracing::error!("Swarm error: {}", e);
        }
    });

    // Handle stdin for commands (only if we have a TTY)
    let cmd_tx_clone = cmd_tx.clone();
    let is_tty = std::io::IsTerminal::is_terminal(&std::io::stdin());

    let stdin_handle = tokio::spawn(async move {
        if !is_tty {
            // Not a TTY, just wait forever
            info!("Running in non-interactive mode (no TTY)");
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
            }
        }

        use tokio::io::{AsyncBufReadExt, BufReader};
        let stdin = tokio::io::stdin();
        let mut reader = BufReader::new(stdin);
        let mut line = String::new();

        println!("\n[Swarm Mode Commands]");
        println!("  /task <prompt>  - Broadcast a task to the swarm");
        println!("  /chat <msg>     - Send a chat message");
        println!("  /status         - Get swarm status");
        println!("  /quit           - Exit swarm mode");
        println!("");

        loop {
            line.clear();
            print!("> ");
            use std::io::Write;
            std::io::stdout().flush().ok();

            match reader.read_line(&mut line).await {
                Ok(0) => break, // EOF
                Ok(_) => {
                    let line = line.trim();
                    if line.starts_with("/task") {
                        let prompt = line.strip_prefix("/task").unwrap_or("").trim().to_string();
                        if prompt.is_empty() {
                            println!("Usage: /task <prompt>");
                        } else {
                            let _ = cmd_tx_clone
                                .send(SwarmCommand::BroadcastTask { prompt })
                                .await;
                        }
                    } else if line.starts_with("/chat") {
                        let message = line.strip_prefix("/chat").unwrap_or("").trim().to_string();
                        if message.is_empty() {
                            println!("Usage: /chat <message>");
                        } else {
                            let _ = cmd_tx_clone.send(SwarmCommand::Chat { message }).await;
                        }
                    } else if line == "/status" || line == "/s" {
                        let _ = cmd_tx_clone.send(SwarmCommand::GetStatus).await;
                    } else if line == "/quit" || line == "/exit" || line == "/q" {
                        let _ = cmd_tx_clone.send(SwarmCommand::Shutdown).await;
                        break;
                    } else if line == "/help" || line == "/?" || line == "?" {
                        println!("\n[Swarm Mode Commands]");
                        println!("  /task <prompt>  - Broadcast a task to the swarm");
                        println!("  /chat <msg>     - Send a chat message");
                        println!("  /status         - Get swarm status");
                        println!("  /quit           - Exit swarm mode");
                    } else if !line.is_empty() && !line.starts_with("/") {
                        // Treat non-command input as chat
                        let _ = cmd_tx_clone
                            .send(SwarmCommand::Chat {
                                message: line.to_string(),
                            })
                            .await;
                    } else if !line.is_empty() {
                        println!("Unknown command: {}. Try /help", line);
                    }
                }
                Err(e) => {
                    warn!("Stdin error: {}", e);
                    break;
                }
            }
        }
    });

    // Handle events
    let event_handle = tokio::spawn(async move {
        while let Some(event) = event_rx.recv().await {
            match event {
                SwarmEvent2::PeerDiscovered { peer_id } => {
                    println!("\n[+] Peer discovered: {}", peer_id);
                }
                SwarmEvent2::PeerLeft { peer_id } => {
                    println!("\n[-] Peer left: {}", peer_id);
                }
                SwarmEvent2::TaskReceived { task_id, prompt } => {
                    println!("\n[Task] {}: {}", task_id, prompt);
                }
                SwarmEvent2::TaskUpdate { task_id, status } => {
                    println!("\n[Task Update] {}: {}", task_id, status);
                }
                SwarmEvent2::ChatReceived { agent_id, message } => {
                    println!("\n[{}] {}", agent_id, message);
                }
                SwarmEvent2::BecameCoordinator => {
                    println!("\n[*] You are now the coordinator!");
                }
                SwarmEvent2::NewCoordinator { coordinator_id } => {
                    println!("\n[*] New coordinator: {}", coordinator_id);
                }
                SwarmEvent2::Status {
                    peer_count,
                    is_coordinator,
                    coordinator_id,
                } => {
                    println!("\n[Status]");
                    println!("  Peers: {}", peer_count);
                    println!(
                        "  Coordinator: {}",
                        if is_coordinator {
                            "You"
                        } else {
                            coordinator_id.as_deref().unwrap_or("Unknown")
                        }
                    );
                }
            }
            print!("> ");
            use std::io::Write;
            std::io::stdout().flush().ok();
        }
    });

    // Wait for any task to complete
    tokio::select! {
        _ = swarm_handle => {
            info!("Swarm node stopped");
        }
        _ = stdin_handle => {
            info!("Stdin handler stopped");
        }
        _ = event_handle => {
            info!("Event handler stopped");
        }
        _ = tokio::signal::ctrl_c() => {
            info!("Received Ctrl+C, shutting down");
            let _ = cmd_tx.send(SwarmCommand::Shutdown).await;
        }
    }

    Ok(0)
}

#[cfg(test)]
mod cwd_passthrough_tests {
    use super::{build_cwd_migration, shell_display_quote};

    fn args(parts: &[&str]) -> Vec<String> {
        parts.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn quotes_only_when_needed() {
        assert_eq!(shell_display_quote("/ws/app"), "/ws/app");
        assert_eq!(shell_display_quote("~/ws/product"), "~/ws/product");
        assert_eq!(shell_display_quote(""), "''");
        assert_eq!(shell_display_quote("a b"), "'a b'");
        assert_eq!(shell_display_quote("it's"), "'it'\\''s'");
    }

    #[test]
    fn strips_cwd_space_form() {
        let msg = build_cwd_migration(
            "agent-yes",
            &args(&["--cli", "claude", "--cwd", "/ws/app", "-p", "fix"]),
        )
        .expect("--cwd before `--` should produce a hint");
        assert!(
            msg.contains("cd /ws/app && agent-yes --cli claude -p fix"),
            "{msg}"
        );
        assert!(msg.contains("--cwd is not an agent-yes flag"));
    }

    #[test]
    fn strips_cwd_equals_form() {
        let msg = build_cwd_migration("agent-yes", &args(&["--cwd=/tmp/x", "codex"])).unwrap();
        assert!(msg.contains("cd /tmp/x && agent-yes codex"), "{msg}");
    }

    #[test]
    fn keeps_home_relative_dir_bare() {
        let msg = build_cwd_migration("agent-yes", &args(&["--cwd", "~/ws/product"])).unwrap();
        assert!(msg.contains("cd ~/ws/product && agent-yes"), "{msg}");
    }

    #[test]
    fn placeholder_when_value_missing() {
        let msg = build_cwd_migration("agent-yes", &args(&["--cli", "claude", "--cwd"])).unwrap();
        assert!(msg.contains("cd <dir> && agent-yes --cli claude"), "{msg}");
    }

    #[test]
    fn no_hint_when_cwd_is_absent() {
        assert!(build_cwd_migration("agent-yes", &args(&["claude", "-p", "fix"])).is_none());
    }

    #[test]
    fn no_hint_for_cwd_after_the_separator() {
        // Past `--` the token is the CLI's or the prompt's, not a misplaced flag —
        // and it is forwarded verbatim either way, so there is nothing to suggest.
        assert!(
            build_cwd_migration("agent-yes", &args(&["claude", "--", "--cwd", "/ws/app"]))
                .is_none()
        );
    }
}

/// Where a `first-arg` prompt goes (mirrors `withFirstArgPrompt` in `ts/index.ts`): first, except
/// after a leading Codex subcommand, where it follows the arguments. A dash-leading prompt there
/// gets a `--` so Codex never reads it as a flag.
fn place_first_arg_prompt(
    cli: &str,
    cli_args: &[String],
    cmd_args: &mut Vec<String>,
    prompt: &str,
) {
    let has_separator = cmd_args.iter().any(|a| a == "--");
    if !prompt_belongs_after_subcommand(cli, cli_args) {
        // A prompt that Codex would read as a flag or subcommand must not lead the argv: it
        // goes last, behind `--`, so it stays literal prompt text.
        if cli == "codex-cloud"
            || cli.starts_with("codex")
                && (prompt.starts_with('-') || CODEX_SUBCOMMAND_WORDS.contains(&prompt))
        {
            if !has_separator {
                cmd_args.push("--".to_string());
            }
            cmd_args.push(prompt.to_string());
        } else {
            cmd_args.insert(0, prompt.to_string());
        }
        return;
    }
    // After `exec` / `resume`: a dash-leading prompt, or `resume` / `review` after `exec` (which would be
    // the nested subcommand), gets `--`.
    let sub = agent_yes::cli_control::codex_subcommand_index(cli_args);
    let needs_separator = prompt.starts_with('-')
        || (sub.is_some_and(|at| cli_args[at] == "exec")
            && (prompt == "resume" || prompt == "review" || prompt == "help"));

    if needs_separator && !has_separator {
        cmd_args.push("--".to_string());
    }
    cmd_args.push(prompt.to_string());
}

/// Words Codex reads as a subcommand when they lead its argv (mirrors `ts/index.ts`).
const CODEX_SUBCOMMAND_WORDS: &[&str] = &[
    "exec",
    "resume",
    "app-server",
    "review",
    "login",
    "logout",
    "mcp",
    "fork",
    "cloud",
    "apply",
    "sandbox",
    "debug",
    "features",
    "completion",
    "mcp-server",
    // Aliases: `e` = exec, `a` = apply.
    "e",
    "a",
    "help",
];

/// Does a leading Codex subcommand mean a first-arg prompt must go after the arguments?
/// Mirrors `promptBelongsAfterSubcommand` in `ts/index.ts`.
fn prompt_belongs_after_subcommand(cli: &str, cmd_args: &[String]) -> bool {
    cli.starts_with("codex") && agent_yes::cli_control::codex_subcommand_index(cmd_args).is_some()
}

#[cfg(test)]
mod prompt_placement_tests {
    use super::prompt_belongs_after_subcommand;

    fn sv(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn dash_leading_codex_prompt_is_guarded_with_double_dash() {
        let cli_args = sv(&["exec", "--json"]);
        let mut cmd = cli_args.clone();
        super::place_first_arg_prompt("codex", &cli_args, &mut cmd, "--help");
        assert_eq!(cmd, sv(&["exec", "--json", "--", "--help"]));
        let mut cmd = cli_args.clone();
        super::place_first_arg_prompt("codex", &cli_args, &mut cmd, "fix it");
        assert_eq!(cmd, sv(&["exec", "--json", "fix it"]));
        let plain = sv(&["--model", "m"]);
        let mut cmd = plain.clone();
        super::place_first_arg_prompt("codex", &plain, &mut cmd, "hi");
        assert_eq!(cmd, sv(&["hi", "--model", "m"]));
    }

    #[test]
    fn codex_subcommand_aliases_are_escaped_as_literal_prompts() {
        for word in ["e", "a", "help"] {
            let cli_args = sv(&["--model", "m"]);
            let mut cmd = cli_args.clone();
            super::place_first_arg_prompt("codex", &cli_args, &mut cmd, word);
            assert_eq!(cmd, sv(&["--model", "m", "--", word]));
        }
    }

    #[test]
    fn resume_and_review_after_exec_are_guarded_with_double_dash() {
        for word in ["resume", "review"] {
            let cli_args = sv(&["exec", "--json"]);
            let mut cmd = cli_args.clone();
            super::place_first_arg_prompt("codex", &cli_args, &mut cmd, word);
            assert_eq!(cmd, sv(&["exec", "--json", "--", word]));
        }
        // A plain prompt after `exec` stays unguarded.
        let cli_args = sv(&["exec"]);
        let mut cmd = cli_args.clone();
        super::place_first_arg_prompt("codex", &cli_args, &mut cmd, "fix it");
        assert_eq!(cmd, sv(&["exec", "fix it"]));
    }

    #[test]
    fn the_guard_goes_after_yes_and_session_args_assembled_beforehand() {
        // main assembles yes/restore/session args BEFORE placing the prompt, so the `--`
        // sits behind every flag instead of in front of them.
        let cli_args = sv(&["--model", "m"]);
        let mut cmd = cli_args.clone();
        cmd.extend(sv(&[
            "--dangerously-bypass-approvals-and-sandbox",
            "--session",
            "abc",
        ]));
        super::place_first_arg_prompt("codex", &cli_args, &mut cmd, "--help");
        assert_eq!(
            cmd,
            sv(&[
                "--model",
                "m",
                "--dangerously-bypass-approvals-and-sandbox",
                "--session",
                "abc",
                "--",
                "--help"
            ])
        );
    }

    #[test]
    fn subcommand_behind_global_options_takes_the_prompt_after_it() {
        let args = sv(&["--model", "m", "exec", "--json"]);
        assert!(super::prompt_belongs_after_subcommand("codex", &args));
        assert!(!super::prompt_belongs_after_subcommand(
            "codex",
            &sv(&["--model", "exec"])
        ));
        assert!(!super::prompt_belongs_after_subcommand(
            "codex",
            &sv(&["--", "exec"])
        ));
        let place = |prompt: &str| {
            let mut cmd = args.clone();
            super::place_first_arg_prompt("codex", &args, &mut cmd, prompt);
            cmd
        };
        assert_eq!(
            place("fix it"),
            sv(&["--model", "m", "exec", "--json", "fix it"])
        );
        for word in ["resume", "review", "help", "--help"] {
            assert_eq!(
                place(word),
                sv(&["--model", "m", "exec", "--json", "--", word])
            );
        }
    }

    #[test]
    fn literal_codex_prompts_are_escaped_at_the_spawn_boundary() {
        let place = |cli_args: &[&str], prompt: &str| {
            let cli_args = sv(cli_args);
            let mut cmd = cli_args.clone();
            super::place_first_arg_prompt("codex", &cli_args, &mut cmd, prompt);
            cmd
        };
        // Plain launch: dash-leading or subcommand-looking prompts go last behind `--`.
        assert_eq!(
            place(&["--model", "m"], "--help"),
            sv(&["--model", "m", "--", "--help"])
        );
        assert_eq!(place(&[], "resume"), sv(&["--", "resume"]));
        assert_eq!(
            place(&["--model", "m"], "exec"),
            sv(&["--model", "m", "--", "exec"])
        );
        // An ordinary prompt still leads; an existing `--` is reused.
        assert_eq!(
            place(&["--model", "m"], "hello"),
            sv(&["hello", "--model", "m"])
        );
        assert_eq!(place(&["--", "x"], "--help"), sv(&["--", "x", "--help"]));
        // After exec: `resume` is the nested subcommand unless escaped.
        assert_eq!(
            place(&["exec", "--json"], "resume"),
            sv(&["exec", "--json", "--", "resume"])
        );
        assert_eq!(
            place(&["resume", "--last"], "resume"),
            sv(&["resume", "--last", "resume"])
        );
        assert_eq!(
            place(&["exec", "--", "a"], "resume"),
            sv(&["exec", "--", "a", "resume"])
        );
    }

    #[test]
    fn codex_exec_prompt_goes_after_the_subcommand() {
        assert!(prompt_belongs_after_subcommand(
            "codex",
            &sv(&["exec", "--json"])
        ));
        assert!(prompt_belongs_after_subcommand(
            "codex",
            &sv(&["resume", "--last"])
        ));
        assert!(!prompt_belongs_after_subcommand(
            "codex",
            &sv(&["--model", "m"])
        ));
        assert!(!prompt_belongs_after_subcommand("claude", &sv(&["exec"])));
    }
}

/// The Codex args as launched: the CLI config's `default_args` followed by the
/// user's raw args, the same order `plan_stream_launch` is fed.
fn effective_codex_args(default_args: &[String], raw_cli_args: &[String]) -> Vec<String> {
    default_args.iter().chain(raw_cli_args).cloned().collect()
}

/// Codex subcommands that never show the interactive startup updater.
fn is_noninteractive_codex_invocation(cli: &str, cli_args: &[String]) -> bool {
    const NONINTERACTIVE: &[&str] = &[
        "exec",
        "e",
        "review",
        "apply",
        "mcp",
        "login",
        "logout",
        "completion",
        "cloud",
        "sandbox",
        "update",
    ];
    if !crate::cli::is_codex_family(cli) {
        return false;
    }
    // Codex options that take a separate value; every other flag is boolean and must
    // not swallow a following subcommand (`codex --search exec task`).
    const VALUE_OPTIONS: &[&str] = &[
        "-c",
        "--config",
        "-m",
        "--model",
        "-p",
        "--profile",
        "-s",
        "--sandbox",
        "-a",
        "--ask-for-approval",
        "-C",
        "--cd",
        "-i",
        "--image",
        "--add-dir",
        "--enable",
        "--disable",
        "--local-provider",
        "--output-schema",
        "-o",
        "--output-last-message",
    ];
    // `cli_args` is the user's raw argument list (before prompt extraction, which moves
    // a bare `exec` into the prompt). Skip option values like `--model exec` the same
    // way prompt extraction does, and stop at a `--` separator (what follows is prompt).
    let mut skip_next = false;
    for (i, arg) in cli_args.iter().enumerate() {
        if skip_next {
            skip_next = false;
            continue;
        }
        if arg == "--" {
            return false;
        }
        if arg.starts_with('-') {
            if VALUE_OPTIONS.contains(&arg.as_str()) && i + 1 < cli_args.len() {
                skip_next = true;
            }
            continue;
        }
        return NONINTERACTIVE.contains(&arg.as_str());
    }
    false
}

#[cfg(test)]
mod noninteractive_codex_tests {
    use super::effective_codex_args;
    use super::is_noninteractive_codex_invocation as check;

    fn v(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn covers_codex_variants() {
        assert!(check("codex", &v(&["exec", "task"])));
        assert!(check("codex-ds", &v(&["exec", "task"])));
        assert!(check("codex-ds-direct", &v(&["exec"])));
        assert!(!check("claude", &v(&["exec"])));
    }

    #[test]
    fn explicit_update_is_noninteractive() {
        assert!(check("codex", &v(&["update"])));
        assert!(check("codex", &v(&["--search", "update"])));
        assert!(!check("codex", &v(&["--model", "update"])));
    }

    #[test]
    fn boolean_flags_do_not_swallow_the_subcommand() {
        assert!(check("codex", &v(&["--search", "exec", "task"])));
        assert!(check("codex", &v(&["--full-auto", "--oss", "exec"])));
        assert!(check("codex", &v(&["--model", "gpt", "exec"])));
        assert!(check("codex", &v(&["-c", "k=v", "--search", "review"])));
    }

    #[test]
    fn value_options_hide_their_value_and_interactive_stays_interactive() {
        assert!(!check("codex", &v(&["--model", "exec"])));
        assert!(!check("codex", &v(&["resume"])));
        assert!(!check("codex", &v(&["--", "exec"])));
        assert!(!check("codex", &v(&[])));
    }

    #[test]
    fn default_args_exec_is_noninteractive() {
        let eff = effective_codex_args(&v(&["exec"]), &v(&["task"]));
        assert_eq!(eff, v(&["exec", "task"]));
        assert!(check("codex", &eff));
        // Raw args alone would have been misclassified as interactive.
        assert!(!check("codex", &v(&["task"])));
        assert!(!check(
            "codex",
            &effective_codex_args(&v(&[]), &v(&["task"]))
        ));
    }
}

#[cfg(test)]
mod codex_sender_tests {
    use super::*;

    #[test]
    fn only_local_interactive_codex_uses_the_wrapper_process_tree() {
        for arg in [
            "exec",
            "app-server",
            "--remote",
            "--remote=unix://",
            "--cloud",
            "--no-daemon",
            "--help",
        ] {
            assert!(!codex_local_tui(&["--search".into(), arg.into()], None));
        }
        assert!(!codex_local_tui(&[], Some("login")));
        assert!(codex_local_tui(&["resume".into(), "--last".into()], None));
        assert!(codex_local_tui(
            &["--".into(), "exec".into()],
            Some("review a change")
        ));
    }

    #[cfg(unix)]
    #[test]
    fn only_a_control_socket_enables_automatic_isolation() {
        let dir = tempfile::tempdir_in("/tmp").unwrap();
        let control = dir.path().join("app-server-control");
        std::fs::create_dir(&control).unwrap();
        let endpoint = control.join("app-server-control.sock");
        assert!(!codex_socket(dir.path()));
        std::fs::write(&endpoint, "").unwrap();
        assert!(!codex_socket(dir.path()));
        std::fs::remove_file(&endpoint).unwrap();
        let _listener = std::os::unix::net::UnixListener::bind(endpoint).unwrap();
        assert!(codex_socket(dir.path()));
    }
}
