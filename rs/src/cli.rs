//! CLI argument parsing module

use anyhow::{anyhow, Result};
use clap::{ArgAction, Parser};
use std::env;

// ---------------------------------------------------------------------------
// Subcommand delegation to the TypeScript launcher
// ---------------------------------------------------------------------------
//
// This Rust binary is ONLY the agent runner. The management subcommands
// (`ay ls`, `ay send`, `ay restart`, `ay stop`, `ay serve`, …) are implemented
// solely in the TypeScript layer (ts/subcommands.ts). When this binary is
// invoked with a leading subcommand word — e.g. a cargo-installed `agent-yes`
// that shadows the JS launcher on PATH runs `agent-yes restart 1234` — clap's
// `trailing_var_arg` would parse `restart 1234` as PROMPT text and launch an
// agent instead. Detect that case up front and re-exec the JS launcher, which
// owns the subcommand dispatch.

/// Management subcommands handled by the TypeScript CLI, not this runner.
/// MUST mirror `SUBCOMMANDS` in ts/subcommands.ts — keep the two in sync.
pub const SUBCOMMANDS: &[&str] = &[
    "ls",
    "ls-refresh",
    "list",
    "ps",
    "usage",
    "status",
    "whoami",
    // CLI side in ts/onIdle.ts; the runner side is idle_hooks.rs.
    "on-idle",
    "result",
    "notify",
    "notifyd",
    "cat",
    "tail",
    "head",
    "hist",
    "history",
    "send",
    "send-drain",
    "submit",
    "key",
    "select",
    "msgs",
    "spawn",
    "attach",
    "stop",
    "exit",
    "restart",
    "note",
    "todo",
    "ask",
    "answer",
    "ch",
    "channels",
    "term",
    "widget",
    "mint",
    "serve",
    "tray",
    "schedule",
    "remote",
    "expose",
    "callback",
    "reap",
    "gc",
    "dsh-legacy",
    "help",
];

/// Subcommands recognised only on the generic manager entry (`ay`/`agent-yes`),
/// not on a cli-bound alias like `cy`. Two reasons a name lands here: it manages
/// the host (`setup`, `ws`), or it is an ordinary English verb people open prompts
/// with (`read`, `share`, `connect`, `kill` — `cy read src/main.rs and explain it` and
/// `cy connect the frontend to the API` must reach the agent; the commands stay
/// on the manager entry). Mirrors `MANAGER_SUBCOMMANDS` in ts/subcommands.ts.
pub const MANAGER_SUBCOMMANDS: &[&str] = &[
    "feedback",
    "mod",
    // manage this host
    "auth",
    "box",
    "fleet",
    "setup",
    "worktree",
    "prune",
    "ws",
    "schedules",
    "sched",
    "cron",
    "ext",
    "my",
    // prompt-word verbs
    "read",
    "reply",
    "share",
    "connect",
    "kill",
    "wake",
];

/// Whether `name` is a management subcommand. `manager_commands` (true for the
/// generic `ay`/`agent-yes` entry) additionally admits manager-only commands
/// (`setup`, `ws`, `read`); false for a cli-bound alias (cy/claude-yes/…) so those
/// names fall through to running the agent. Mirrors `isSubcommand` in ts/subcommands.ts.
pub fn is_subcommand(name: &str, manager_commands: bool) -> bool {
    SUBCOMMANDS.contains(&name) || (manager_commands && MANAGER_SUBCOMMANDS.contains(&name))
}

/// Mirror of ts/invokedCli.ts `invokedCliName`: the agent CLI implied by the
/// binary name (cy/claude-yes → "claude", codex-yes → "codex", …), or None for
/// the generic `ay`/`agent-yes`/`cli` manager entry. Used to tell a cli-bound
/// alias apart from the manager so manager-only subcommands (setup) don't hijack
/// an alias's prompt.
pub(crate) fn invoked_cli_name(exe_base: &str) -> Option<String> {
    let base = exe_base
        .strip_suffix(".js")
        .or_else(|| exe_base.strip_suffix(".ts"))
        .unwrap_or(exe_base);
    // Generic manager entries resolve to None.
    if matches!(base, "agent-yes" | "agent" | "cli" | "cli-yes" | "ay") {
        return None;
    }
    let raw = base.strip_suffix("-yes").unwrap_or(base);
    if raw.is_empty() {
        return None;
    }
    // Short aliases (must match CLI_ALIASES in ts/invokedCli.ts).
    match raw {
        "cy" => Some("claude".to_string()),
        other => Some(other.to_string()),
    }
}

/// A platform runner is not a bound agent alias. A JS-launched command
/// module can call current_exe() with a manager verb and a pinned JS launcher.
pub(crate) fn platform_runner(name: &str) -> bool {
    matches!(
        name,
        "agent-yes-native"
            | "agent-yes-darwin-arm64"
            | "agent-yes-darwin-x64"
            | "agent-yes-linux-x64-musl"
            | "agent-yes-linux-arm64-musl"
    )
}

/// Whether the current executable was invoked as a generic manager entry
/// (`ay`/`agent-yes`/etc.) rather than a CLI-bound alias (`cy`/`claude-yes`).
pub fn is_manager_invocation() -> bool {
    let exe_base = env::current_exe()
        .ok()
        .and_then(|p| p.file_stem().map(|s| s.to_string_lossy().to_string()))
        .unwrap_or_default();
    invoked_cli_name(&exe_base).is_none()
}

/// Pure decision: should an invocation named `exe_base` with leading user arg
/// `first_arg` delegate to the JS launcher? Split out from
/// [`maybe_delegate_subcommand`] (which reads process globals) so it's testable.
fn should_delegate(first_arg: &str, exe_base: &str) -> bool {
    let manager_commands = invoked_cli_name(exe_base).is_none();
    is_subcommand(first_arg, manager_commands)
}

/// Pure decision: is this a completely bare MANAGER invocation (`agent-yes` /
/// `ay` with no user args)? Those print help instead of launching claude — `ay`
/// means agent-yes, the fleet manager, so a zero-argument run is "what can this
/// do?", not "start an agent". Mirrors `isBareManagerInvocation` in
/// ts/subcommands.ts. A cli-bound alias is excluded: bare `cy` / `claude-yes`
/// still spawns claude.
fn is_bare_manager_invocation(has_args: bool, exe_base: &str) -> bool {
    !has_args && invoked_cli_name(exe_base).is_none()
}

/// If this binary was invoked with a leading management subcommand, re-exec the
/// JS launcher and return `Some(exit_code)` for the caller to exit with;
/// otherwise return `None` so the normal agent-run proceeds.
///
/// Only the FIRST user arg is inspected — mirrors the TS dispatch, which keys
/// off `process.argv[2]` alone (a subcommand buried after flags is not one).
pub fn maybe_delegate_subcommand() -> Option<i32> {
    let raw: Vec<String> = env::args().collect();
    let exe_base = env::current_exe()
        .ok()
        .and_then(|p| p.file_stem().map(|s| s.to_string_lossy().to_string()))
        .unwrap_or_default();
    // raw[0] is the binary itself, so raw[1] is the first user arg.
    let Some(first) = raw.get(1) else {
        // No args at all: the manager entry shows help; a cli-bound alias runs.
        return is_bare_manager_invocation(false, &exe_base)
            .then(|| delegate_to_js(&["help".to_string()]));
    };
    // A direct runner invocation must not forward a JS runtime selector and
    // the following CLI name as arguments to the default agent.
    if first == "--no-rust" && invoked_cli_name(&exe_base).is_none() {
        return Some(delegate_to_js(&raw[1..]));
    }
    if Args::try_parse_from(&raw)
        .ok()
        .is_some_and(|a| a.worktree.is_some())
    {
        return Some(delegate_to_js(&raw[1..]));
    }
    let module_callback = platform_runner(&exe_base)
        && agent_yes::own_env::own_var("AGENT_YES_JS_CLI").is_some()
        && is_subcommand(first, true);
    if !should_delegate(first, &exe_base) && !module_callback {
        return None;
    }
    Some(delegate_to_js(&raw[1..]))
}

/// The JS launcher this binary may start, resolved to a full path.
#[derive(Clone)]
pub(crate) struct JsLauncher {
    /// The file to start.
    pub target: std::path::PathBuf,
    /// Its argv[0], normally `AGENT_YES_JS_CLI` or `ay`.
    #[cfg_attr(not(unix), expect(dead_code))]
    pub name: String,
    /// A Node module callback starts the pinned interpreter with this entry.
    pub script: Option<std::path::PathBuf>,
}

impl JsLauncher {
    /// A command for the launcher with `args`, started under its own name
    /// (argv[0]) like [`delegate_to_js`] does. The caller sets stdio.
    pub fn command(&self, args: &[String]) -> std::process::Command {
        let mut cmd = std::process::Command::new(&self.target);
        agent_yes::own_env::self_env(&mut cmd);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.arg0(&self.name);
        }
        if let Some(script) = &self.script {
            // Consume the default pair here. A nested JS invocation can then
            // pin its own runtime without mistaking our default for an override.
            cmd.env_remove(crate::command_mod::NODE_HINT)
                .env_remove("AGENT_YES_JS_CLI")
                .arg(script);
        }
        cmd.args(args);
        cmd
    }
}

/// Find the JS launcher by the rules `delegate_to_js` uses (`AGENT_YES_JS_CLI`,
/// else `ay` on PATH, never this very binary). `sub` only names the subcommand
/// in a refusal message. Does not start anything: the piped-stdin pump spawns
/// it as a child instead of replacing this process.
pub(crate) fn resolve_js_launcher(
    sub: &str,
) -> Result<JsLauncher, crate::front_door_os::DelegateError> {
    let js_cli = env::var("AGENT_YES_JS_CLI").ok().filter(|s| !s.is_empty());
    let launcher = js_cli.clone().unwrap_or_else(|| "ay".to_string());
    let exe = env::current_exe().ok();
    let path = env::var_os("PATH");
    let cwd = env::current_dir().ok();
    let resolve = |name: &str, explicit| {
        crate::front_door_os::delegate_target(
            sub,
            name,
            explicit,
            exe.as_deref(),
            path.as_deref(),
            cwd.as_deref(),
        )
    };
    let target = resolve(&launcher, js_cli.is_some())?;
    if let Some(node) = crate::command_mod::node_runtime(&launcher) {
        return Ok(JsLauncher {
            target: resolve(&node, true)?,
            name: node,
            script: Some(target),
        });
    }
    Ok(JsLauncher {
        target,
        name: launcher,
        script: None,
    })
}

/// Re-exec the JS launcher with `forward_args`, inheriting stdio and propagating
/// the exit code. Target is `ay` by default; `AGENT_YES_JS_CLI` overrides with a
/// path or command name for non-standard installs.
///
/// Runs only in the Standalone role: as the npm command `ay` (the front
/// door's Command role) `decide` hands every subcommand back to the package's
/// JavaScript before the runner starts, and a native start skips this check
/// (docs/front-door.md, 8.2). The target is resolved to a full path first,
/// and refused when it is this very binary, or when this binary is itself
/// named as the launcher: with a native `ay` on PATH, starting `ay` by name
/// could start this file again (8.3).
fn delegate_to_js(forward_args: &[String]) -> i32 {
    let sub = forward_args.first().map(String::as_str).unwrap_or("");
    let js_cli = env::var("AGENT_YES_JS_CLI").ok().filter(|s| !s.is_empty());
    let launcher = js_cli.clone().unwrap_or_else(|| "ay".to_string());

    let not_found_msg = || {
        eprintln!(
            "agent-yes: '{sub}' is a management subcommand handled by the JS CLI, but the \
             launcher '{launcher}' was not found on PATH.\nRun it via `ay {sub} …`, or set \
             AGENT_YES_JS_CLI to the launcher path."
        );
    };

    let found = match resolve_js_launcher(sub) {
        Ok(found) => found,
        Err(crate::front_door_os::DelegateError::NotFound) => {
            not_found_msg();
            return 127;
        }
        Err(crate::front_door_os::DelegateError::Refused(message)) => {
            eprintln!("{message}");
            return 127;
        }
    };

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // exec replaces this process, so signals/exit propagate perfectly; it
        // returns only if the launcher couldn't be started.
        let err = found.command(forward_args).exec();
        if err.kind() == std::io::ErrorKind::NotFound {
            not_found_msg();
        } else {
            eprintln!("agent-yes: failed to delegate '{sub}' to '{launcher}': {err}");
        }
        127
    }
    #[cfg(not(unix))]
    {
        match found.command(forward_args).status() {
            Ok(status) => status.code().unwrap_or(1),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                not_found_msg();
                127
            }
            Err(err) => {
                eprintln!("agent-yes: failed to delegate '{sub}' to '{launcher}': {err}");
                127
            }
        }
    }
}

/// Supported CLI tools
// MUST mirror the `clis:` keys in default.config.yaml — this list gates CLI
// validation and binary-name detection (`glm-yes` → "glm"). A new CLI added to
// the YAML won't be runnable via the Rust runtime until it's listed here too.
/// True for the codex CLI and every codex-derived variant (`codex-ds`,
/// `codex-ds-direct`, …) — they all run the same `codex` binary and print the
/// same session-id banner, so the session capture/resume path must treat them
/// alike. Keying those sites on an exact `== "codex"` made `--continue` on a
/// variant silently start a fresh session instead of resuming.
///
/// The per-cwd session store is therefore shared across codex variants. That is
/// fine: resuming re-applies the launching CLI's own `defaultArgs`, so a session
/// resumed via `codex-ds` still talks to DeepSeek.
pub fn is_codex_family(cli: &str) -> bool {
    cli == "codex" || cli.starts_with("codex-")
}

pub use crate::supported_clis::SUPPORTED_CLIS;

// Most fields here are read elsewhere in the binary; the ones that aren't
// are kept either for forward use (auto-install, use-skills) or as deprecated
// CLI compat aliases consumed by `resolve_args` and not read downstream.
// Marking them dead_code at the struct level keeps the public CLI surface
// stable without per-field annotations every commit.
#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct CliArgs {
    pub cli: String,
    pub profile: Option<String>,
    pub cli_args: Vec<String>,
    /// Unsplit args after the CLI name (preserving `--` and native flags after `--`
    /// for stream-mode planning).
    pub raw_cli_args: Vec<String>,
    /// Prompt explicitly passed via `-p` / `--prompt` (excludes positional words
    /// already present in `raw_cli_args`).
    pub explicit_prompt: Option<String>,
    pub prompt: Option<String>,
    pub timeout_ms: Option<u64>,
    pub idle_action: Option<String>,
    pub robust: bool,
    pub continue_session: bool,
    pub verbose: bool,
    pub auto_yes: bool,
    pub install: bool,
    pub queue: bool,
    pub use_skills: bool,
    pub skip_permissions: bool,
    /// Force raw TUI passthrough even when stdout is not a TTY.
    pub force_tty: bool,
    /// Force plain rendered text output even when stdout is a TTY.
    pub no_tty: bool,
    /// Enable NDJSON / JSON-stream mode with inline human-interactive TUI.
    pub stream: bool,
    /// Swarm mode: None = disabled, Some(value) = enabled with optional config
    /// Value can be: topic name, room code (XXX-XXX), ay:// URL, or multiaddr
    pub swarm: Option<String>,
    /// Deprecated: use --swarm instead
    pub experimental_swarm: bool,
    /// Deprecated: listen address override (use ay:// URL listen param instead)
    pub swarm_listen: Option<String>,
    /// Deprecated: use --swarm <topic> instead
    pub swarm_topic: String,
    /// Deprecated: use --swarm ay://...?peer=... instead
    pub swarm_bootstrap: Vec<String>,
    /// Internal hot-upgrade adopt flags (Unix only).
    pub adopt_pty_fd: Option<i32>,
    pub child_pid: Option<u32>,
    pub handoff_state: Option<std::path::PathBuf>,
}

#[derive(Parser, Debug)]
#[command(name = "agent-yes")]
#[command(version = crate::build_info::VERSION)]
#[command(about = "Meta-harness for driving and coordinating agent harnesses")]
#[command(after_help = "\
Piped input:
  gh-live tail | ay codex explain all those msgs
  cat notes.txt | ay claude \"summarize\"
    The prompt words and the first piped lines reach the agent together; later
    lines follow as messages while it runs. At the end of the pipe the session
    stays interactive, and you can type to the agent as usual.
    AGENT_YES_STDIN=raw sends piped bytes as keystrokes (the old behaviour);
    AGENT_YES_STDIN=off ignores the pipe.")]
pub(crate) struct Args {
    /// CLI tool to use (claude, codex, copilot, cursor, grok, qwen, auggie)
    #[arg(long, default_value = "claude")]
    cli: String,

    /// The JS launcher has already chosen the foreground path. Consume this
    /// option so clap still sees later wrapper flags, especially --profile.
    #[arg(long, alias = "foreground", hide = true)]
    attach: bool,

    /// Select a Claude or agy profile name, or a registered Codex alias or email
    #[arg(long)]
    profile: Option<String>,

    /// Run in a managed git worktree (handled by the JS launcher).
    #[arg(long)]
    worktree: Option<String>,

    /// Initial prompt text
    #[arg(short, long)]
    prompt: Option<String>,

    /// Exit on idle (e.g., "60s", "1m", "5m")
    #[arg(short, long)]
    timeout: Option<String>,

    /// Deprecated: Exit on idle (alias for --timeout)
    #[arg(long = "exit-on-idle", hide = true)]
    exit_on_idle: Option<String>,

    /// Deprecated: Alias for --timeout
    #[arg(long = "idle-timeout", hide = true)]
    idle_timeout: Option<String>,

    /// Action to perform when idle timeout is reached instead of exiting (e.g. "check TODO.md")
    #[arg(long = "idle-action", short = 'a')]
    idle_action: Option<String>,

    /// Auto-restart on crash
    #[arg(short, long, default_value = "true", action = ArgAction::Set)]
    robust: bool,

    /// Resume previous session
    #[arg(short = 'c', long = "continue")]
    continue_session: bool,

    /// Debug logging
    #[arg(long, default_value = "false")]
    verbose: bool,

    /// Auto-yes mode (yes/no)
    #[arg(long, default_value = "yes")]
    auto: String,

    /// Auto-install missing CLI
    #[arg(long, default_value = "false")]
    install: bool,

    /// Queue execution (no concurrent agents)
    #[arg(long, default_value = "false")]
    queue: bool,

    /// Prepend SKILL.md context
    #[arg(long, default_value = "false")]
    use_skills: bool,

    /// Pass --dangerously-skip-permissions to the CLI
    #[arg(short = 'y', long = "yes", default_value = "false")]
    yes: bool,

    /// Force raw TUI passthrough even when stdout is not a TTY (piped/redirected)
    #[arg(long = "force-tty", default_value = "false")]
    force_tty: bool,

    /// Force plain rendered text output even when stdout is a TTY
    #[arg(long = "no-tty", default_value = "false")]
    no_tty: bool,

    /// Run in NDJSON / JSON-stream pipe mode with inline human-interactive TUI
    #[arg(long = "stream", default_value = "false")]
    stream: bool,

    /// Enable swarm mode for multi-agent P2P networking
    ///
    /// Value formats:
    ///   --swarm my-project       Topic name (LAN auto-discovery)
    ///   --swarm ABC-123          Room code (6-char, easy to share)
    ///   --swarm "ay://..."       Swarm URL (for internet)
    ///   --swarm "/ip4/..."       Raw multiaddr (direct connect)
    #[arg(long, num_args = 0..=1, default_missing_value = "agent-yes-swarm")]
    swarm: Option<String>,

    /// Deprecated: use --swarm instead
    #[arg(long, default_value = "false", hide = true)]
    experimental_swarm: bool,

    /// Deprecated: use ay:// URL with listen param
    #[arg(long, hide = true)]
    swarm_listen: Option<String>,

    /// Deprecated: use --swarm <topic> instead
    #[arg(long, default_value = "agent-yes-swarm", hide = true)]
    swarm_topic: String,

    /// Deprecated: use --swarm ay://...?peer=... instead
    #[arg(long, hide = true)]
    swarm_bootstrap: Vec<String>,

    /// Internal: adopt an inherited PTY master fd across hot-upgrade execve()
    #[arg(long = "adopt-pty-fd", hide = true)]
    adopt_pty_fd: Option<i32>,

    /// Internal: adopted child PID across hot-upgrade execve()
    #[arg(long = "child-pid", hide = true)]
    child_pid: Option<u32>,

    /// Internal: path to HandoffState JSON across hot-upgrade execve()
    #[arg(long = "handoff-state", hide = true)]
    handoff_state: Option<std::path::PathBuf>,

    /// Additional arguments for the CLI tool
    #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
    args: Vec<String>,

    /// Index in `args` where an explicit `--` began (clap strips the `--`
    /// itself); everything from there on is prompt text, never a native
    /// subcommand. Filled by `parse_args` from the raw argv.
    #[arg(skip)]
    escape_at: Option<usize>,
}

/// Where in the parsed trailing args an explicit `--` started, from the raw argv.
fn escape_index(raw: &[String], trailing_len: usize) -> Option<usize> {
    let dash = raw.iter().position(|a| a == "--")?;
    let after = raw.len() - dash - 1;
    Some(trailing_len.saturating_sub(after))
}

/// Parse CLI arguments
pub fn parse_args() -> Result<CliArgs> {
    // Detect CLI from binary name
    let exe_name = env::current_exe()
        .ok()
        .and_then(|p| p.file_stem().map(|s| s.to_string_lossy().to_string()))
        .unwrap_or_default();

    let raw: Vec<String> = env::args().skip(1).collect();
    let args = parse_launch_args(&exe_name, &raw).unwrap_or_else(|err| err.exit());
    resolve_args(args, &exe_name)
}

/// Stop parsing wrapper flags at a native profile after an explicit --cli.
/// With a positional CLI, clap's trailing_var_arg already keeps that boundary.
pub(crate) fn parse_launch_args(exe: &str, raw: &[String]) -> clap::error::Result<Args> {
    let end = raw.iter().position(|a| a == "--").unwrap_or(raw.len());
    let prefix = &raw[..end];
    if prefix
        .iter()
        .take_while(|a| !SUPPORTED_CLIS.contains(&a.as_str()) && !a.starts_with("--cli="))
        .any(|a| a == "--account" || a.starts_with("--account="))
    {
        return Err(clap::Error::raw(
            clap::error::ErrorKind::UnknownArgument,
            "Unknown --account. Use --profile before the CLI name\n",
        ));
    }
    let native = prefix
        .iter()
        .position(|a| a == "--cli" || a.starts_with("--cli="))
        .and_then(|at| {
            (at + 1..end).find(|&i| raw[i] == "--profile" || raw[i].starts_with("--profile="))
        })
        .unwrap_or(raw.len());
    let mut args = Args::try_parse_from(
        std::iter::once(exe.to_string()).chain(raw[..native].iter().cloned()),
    )?;
    args.args.extend_from_slice(&raw[native..]);
    args.escape_at = escape_index(raw, args.args.len());
    Ok(args)
}

/// Resolve parsed clap Args into CliArgs (testable without process args)
pub(crate) fn resolve_args(args: Args, exe_name: &str) -> Result<CliArgs> {
    let cli_from_name = detect_cli_from_name(exe_name);

    // Parse trailing args - first arg might be CLI name
    let (trailing_cli, remaining_args) = if args.cli == "codex-cloud" && args.escape_at == Some(0) {
        // clap consumes the separator after an explicit selector. Restore it
        // so a literal task may itself be an option, CLI or subcommand name.
        let mut literal = vec!["--".to_owned()];
        literal.extend(args.args.iter().cloned());
        (None, literal)
    } else {
        extract_cli_from_args(&args.args)
    };

    // Determine CLI: priority is explicit --cli, then trailing positional, then binary name
    let cli = if args.cli != "claude" {
        // Explicit --cli flag was used
        args.cli.clone()
    } else if let Some(ref tc) = trailing_cli {
        // First positional arg is a valid CLI name
        tc.clone()
    } else if let Some(ref cn) = cli_from_name {
        // Detected from binary name (e.g., claude-yes)
        cn.clone()
    } else {
        // Default to claude
        args.cli.clone()
    };

    // Validate CLI
    if !SUPPORTED_CLIS.contains(&cli.as_str()) {
        return Err(anyhow!(
            "Unsupported CLI: {}. Supported: {:?}",
            cli,
            SUPPORTED_CLIS
        ));
    }

    // Parse timeout (check all aliases)
    let timeout_str = args.timeout.or(args.idle_timeout).or(args.exit_on_idle);
    // `--timeout 0` means no idle timeout, as in the TypeScript runtime.
    let timeout_ms = timeout_str
        .map(|s| parse_duration(&s))
        .transpose()?
        .filter(|&ms| ms > 0);

    // Parse prompt from remaining args (after --)
    let raw_cli_args = remaining_args.clone();
    let explicit_prompt = args.prompt.clone();
    // `--cli=codex resume ...` / `--cli=codex exec [resume] ...` (how `ay restart`
    // relaunches Codex): these are the wrapped CLI's own subcommands, not prompt
    // text, so keep them native. Tokens at or after an explicit `--` are literal.
    // Decided on the RESOLVED cli, so `agent-yes codex exec …` (positional selector) and
    // `--cli=codex exec …` behave the same. Removing the positional selector moved every
    // token one place left, so the escape index moves with it.
    let native_subcommands = if cli == "codex" || cli.starts_with("codex-") {
        let escaped_at = args.escape_at.map_or(usize::MAX, |e| {
            e.saturating_sub(usize::from(trailing_cli.is_some()))
        });
        // Codex's global options may sit in front of the subcommand
        // (`codex --model m exec --json …`): find it past them, never past an escaped `--`.
        let scan_to = escaped_at.min(remaining_args.len());
        let at = crate::cli_control::codex_native_subcommand_index(&remaining_args[..scan_to]);
        let mut n = 0usize;
        if let Some(at) = at {
            n = at + 1;
            // `exec resume` / `exec review` are nested native subcommands, also behind
            // exec's own options (`exec --json resume --last`).
            if remaining_args[at] == "exec" {
                if let Some(nested) = nested_exec_subcommand(&remaining_args[at + 1..scan_to]) {
                    n = at + 1 + nested + 1;
                }
            }
        }
        // `resume <session-id>`: the id is the first bare word after `resume`'s own options
        // (`resume --model m <id> go`) and is part of the native subcommand, not prompt text.
        // With `--last` there is no id: the next bare word is the prompt.
        if n > 0 && remaining_args[n - 1] == "resume" {
            let limit = escaped_at.min(remaining_args.len());
            let mut saw_last = false;
            let mut i = n;
            while i < limit {
                let arg = &remaining_args[i];
                if !arg.starts_with('-') || arg == "-" {
                    if !saw_last {
                        n = i + 1;
                    }
                    break;
                }
                if arg == "--last" {
                    saw_last = true;
                }
                if !arg.contains('=')
                    && !agent_yes::cli_control::CODEX_BOOLEAN_FLAGS.contains(&arg.as_str())
                    && i + 1 < limit
                    && !remaining_args[i + 1].starts_with('-')
                {
                    i += 1;
                }
                i += 1;
            }
        }
        n
    } else {
        0
    };
    let (cli_args, prompt) = if native_subcommands > 0 {
        let (mut cli_args, prompt) = extract_prompt_from_args_for(
            &cli,
            remaining_args[native_subcommands..].to_vec(),
            args.prompt,
        );
        for (i, token) in remaining_args[..native_subcommands].iter().enumerate() {
            cli_args.insert(i, token.clone());
        }
        (cli_args, prompt)
    } else {
        extract_prompt_from_args_for(&cli, remaining_args, args.prompt)
    };

    if cli_args
        .iter()
        .any(|arg| arg == "--account" || arg.starts_with("--account="))
        && matches!(cli.as_str(), "codex" | "codex-cloud")
    {
        return Err(anyhow!(
            "Unknown --account. Use --profile before the Codex CLI name"
        ));
    }

    // Handle swarm mode: new --swarm flag takes precedence over deprecated flags
    let swarm = if args.swarm.is_some() {
        args.swarm.clone()
    } else if args.experimental_swarm {
        // Backwards compat: convert old flags to new format
        Some(args.swarm_topic.clone())
    } else {
        None
    };

    Ok(CliArgs {
        cli,
        profile: args.profile,
        cli_args,
        raw_cli_args,
        explicit_prompt,
        prompt,
        timeout_ms,
        idle_action: args.idle_action,
        robust: args.robust,
        continue_session: args.continue_session,
        verbose: args.verbose,
        auto_yes: args.auto.to_lowercase() != "no",
        install: args.install,
        queue: args.queue,
        use_skills: args.use_skills,
        skip_permissions: args.yes,
        force_tty: args.force_tty,
        no_tty: args.no_tty,
        stream: args.stream,
        swarm,
        experimental_swarm: args.experimental_swarm,
        swarm_listen: args.swarm_listen,
        swarm_topic: args.swarm_topic,
        swarm_bootstrap: args.swarm_bootstrap,
        adopt_pty_fd: args.adopt_pty_fd,
        child_pid: args.child_pid,
        handoff_state: args.handoff_state,
    })
}

/// Index (within `args`, the tokens after `exec`) of a nested `resume` / `review` past exec's
/// own options, or `None` when the first bare word is not one (or `--` comes first). A flag takes
/// the next bare word as its value unless it is `--flag=value` or a Codex boolean. Mirrors
/// `locateNestedExecSubcommand` in `ts/parseCliArgs.ts`.
fn nested_exec_subcommand(args: &[String]) -> Option<usize> {
    let mut i = 0usize;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--" {
            return None;
        }
        if !arg.starts_with('-') || arg == "-" {
            return (arg == "resume" || arg == "review").then_some(i);
        }
        if !arg.contains('=')
            && !agent_yes::cli_control::CODEX_BOOLEAN_FLAGS.contains(&arg.as_str())
            && args.get(i + 1).is_some_and(|next| !next.starts_with('-'))
        {
            i += 1;
        }
        i += 1;
    }
    None
}

/// Extract CLI name from first positional argument if it's a valid CLI
fn extract_cli_from_args(args: &[String]) -> (Option<String>, Vec<String>) {
    if let Some(first) = args.first() {
        // Check if first arg is a supported CLI name (without -yes suffix handling)
        let cli_name = first.strip_suffix("-yes").unwrap_or(first);
        if SUPPORTED_CLIS.contains(&cli_name) {
            return (Some(cli_name.to_string()), args[1..].to_vec());
        }
    }
    (None, args.to_vec())
}

/// Detect CLI tool from binary name (e.g., "claude-yes" -> "claude")
fn detect_cli_from_name(name: &str) -> Option<String> {
    for cli in SUPPORTED_CLIS {
        if name.starts_with(cli) && name.contains("-yes") {
            return Some(cli.to_string());
        }
    }
    None
}

/// Parse human-readable duration to milliseconds
fn parse_duration(s: &str) -> Result<u64> {
    let s = s.trim();

    // Try parsing as humantime duration
    if let Ok(duration) = humantime::parse_duration(s) {
        return Ok(duration.as_millis() as u64);
    }

    // Try parsing as plain number (assume seconds)
    if let Ok(secs) = s.parse::<u64>() {
        return Ok(secs * 1000);
    }

    Err(anyhow!("Invalid duration format: {}", s))
}

/// Extract prompt from args (handles -- separator and bare words)
#[cfg(test)]
fn extract_prompt_from_args(
    args: Vec<String>,
    explicit_prompt: Option<String>,
) -> (Vec<String>, Option<String>) {
    extract_prompt_from_args_for("", args, explicit_prompt)
}

/// Same, knowing the wrapped CLI: Codex's boolean flags (`--json`, `--full-auto`, ...) never
/// take a value, so the bare word after one is prompt text.
fn extract_prompt_from_args_for(
    cli: &str,
    args: Vec<String>,
    explicit_prompt: Option<String>,
) -> (Vec<String>, Option<String>) {
    if let Some(prompt) = explicit_prompt {
        return (args, Some(prompt));
    }

    // Look for -- separator
    if let Some(pos) = args.iter().position(|a| a == "--") {
        let cli_args = args[..pos].to_vec();
        let prompt_parts: Vec<String> = args[pos + 1..].to_vec();
        let prompt = if prompt_parts.is_empty() {
            None
        } else {
            Some(prompt_parts.join(" "))
        };
        return (cli_args, prompt);
    }

    // No -- separator: treat non-flag bare words as prompt text.
    // Flag-like args (starting with -) and their values stay as cli_args.
    let mut cli_args = Vec::new();
    let mut prompt_parts = Vec::new();
    let mut skip_next = false;

    for (i, arg) in args.iter().enumerate() {
        if skip_next {
            skip_next = false;
            continue;
        }
        if arg.starts_with('-') {
            cli_args.push(arg.clone());
            // If it's a flag like --foo bar (not --foo=bar), consume next arg as its value
            let codex_bool = cli.starts_with("codex")
                && agent_yes::cli_control::CODEX_BOOLEAN_FLAGS.contains(&arg.as_str());
            if !arg.contains('=') && !codex_bool {
                if let Some(next) = args.get(i + 1) {
                    if !next.starts_with('-') {
                        cli_args.push(next.clone());
                        skip_next = true;
                    }
                }
            }
        } else {
            prompt_parts.push(arg.clone());
        }
    }

    let prompt = if prompt_parts.is_empty() {
        None
    } else {
        Some(prompt_parts.join(" "))
    };

    (cli_args, prompt)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worktree_option_is_only_a_wrapper_option_before_positionals() {
        let a = Args::try_parse_from(["agent-yes", "--worktree=admin", "claude"]).unwrap();
        assert_eq!(a.worktree.as_deref(), Some("admin"));
        let a = Args::try_parse_from(["agent-yes", "claude", "--worktree=inner"]).unwrap();
        assert!(a.worktree.is_none());
        assert!(is_subcommand("worktree", true));
        assert!(!is_subcommand("worktree", false));
        assert!(is_subcommand("prune", true));
        assert!(!is_subcommand("prune", false));
    }

    #[test]
    fn test_is_subcommand() {
        // Management subcommands are recognised for both manager and alias.
        for sub in [
            "restart",
            "ls",
            "ls-refresh",
            "send",
            "stop",
            "serve",
            "tail",
            "reap",
        ] {
            assert!(is_subcommand(sub, true), "{sub} should be a subcommand");
            assert!(is_subcommand(sub, false), "{sub} should be a subcommand");
        }
        // Non-subcommands (cli names, flags, arbitrary prompt words) are not.
        for other in ["claude", "codex", "-p", "--cli=claude", "restartx", "hello"] {
            assert!(!is_subcommand(other, true), "{other} is not a subcommand");
        }
        // `setup`, `auth` and account-scoped `my` are manager-only: subcommands for
        // `ay`/`agent-yes`, not prompt words captured by a cli-bound alias like `cy`.
        for sub in ["setup", "auth", "my"] {
            assert!(is_subcommand(sub, true));
            assert!(!is_subcommand(sub, false));
        }
        // Same for the prompt-word verbs: `ay read <keyword>` pages a log and
        // `ay connect <url>` saves a remote, while `cy read foo.rs` / `cy connect
        // the frontend to the API` are prompt text and must not be swallowed.
        for sub in ["read", "share", "connect", "kill"] {
            assert!(is_subcommand(sub, true), "ay {sub} is a subcommand");
            assert!(!is_subcommand(sub, false), "cy {sub} is prompt text");
            assert!(should_delegate(sub, "ay"));
            assert!(!should_delegate(sub, "cy"));
            assert!(!should_delegate(sub, "claude-yes"));
        }
        // `on-idle` is implemented in the JS CLI only, on every entry.
        for exe in ["ay", "agent-yes", "cy", "codex-yes"] {
            assert!(should_delegate("on-idle", exe), "{exe} on-idle");
        }
        // Their siblings stay universal — nobody opens a prompt with `cat`/`tail`.
        assert!(is_subcommand("cat", false));
        assert!(is_subcommand("tail", false));
    }

    #[test]
    fn test_invoked_cli_name() {
        // Generic manager entries → None.
        for name in ["agent-yes", "agent", "cli", "cli-yes", "ay", "ay.js"] {
            assert_eq!(invoked_cli_name(name), None, "{name} is the manager entry");
        }
        // Cli-bound names and aliases → their target CLI.
        assert_eq!(invoked_cli_name("claude-yes"), Some("claude".into()));
        assert_eq!(invoked_cli_name("codex-yes"), Some("codex".into()));
        assert_eq!(invoked_cli_name("cy"), Some("claude".into()));
    }

    #[test]
    fn test_should_delegate() {
        // Generic manager: any subcommand (including setup) delegates.
        assert!(should_delegate("restart", "agent-yes"));
        assert!(should_delegate("ls", "ay"));
        assert!(should_delegate("setup", "agent-yes"));
        assert!(should_delegate("my", "ay"));
        // Cli-bound alias: management subcommands still delegate, but `setup`
        // does not (it's a prompt word for that alias).
        assert!(should_delegate("restart", "claude-yes"));
        assert!(should_delegate("send", "cy"));
        assert!(!should_delegate("setup", "claude-yes"));
        assert!(!should_delegate("my", "cy"));
        // Prompts / cli names / flags never delegate.
        assert!(!should_delegate("claude", "agent-yes"));
        assert!(!should_delegate("-p", "agent-yes"));
        assert!(!should_delegate("fix", "agent-yes"));
    }

    #[test]
    fn test_is_bare_manager_invocation() {
        // Bare manager entry → help (delegated to the JS CLI).
        assert!(is_bare_manager_invocation(false, "agent-yes"));
        assert!(is_bare_manager_invocation(false, "ay"));
        // Bare cli-bound alias → still spawns its agent.
        assert!(!is_bare_manager_invocation(false, "cy"));
        assert!(!is_bare_manager_invocation(false, "claude-yes"));
        assert!(!is_bare_manager_invocation(false, "codex-yes"));
        // With args, nothing is "bare" — normal dispatch decides.
        assert!(!is_bare_manager_invocation(true, "agent-yes"));
        assert!(!is_bare_manager_invocation(true, "cy"));
    }

    #[test]
    fn test_detect_cli_from_name_all() {
        assert_eq!(detect_cli_from_name("claude-yes"), Some("claude".into()));
        assert_eq!(detect_cli_from_name("codex-yes"), Some("codex".into()));
        assert_eq!(detect_cli_from_name("copilot-yes"), Some("copilot".into()));
        assert_eq!(detect_cli_from_name("cursor-yes"), Some("cursor".into()));
        assert_eq!(detect_cli_from_name("grok-yes"), Some("grok".into()));
        assert_eq!(detect_cli_from_name("qwen-yes"), Some("qwen".into()));
        assert_eq!(detect_cli_from_name("auggie-yes"), Some("auggie".into()));
        assert_eq!(detect_cli_from_name("amp-yes"), Some("amp".into()));
        assert_eq!(
            detect_cli_from_name("opencode-yes"),
            Some("opencode".into())
        );
        assert_eq!(detect_cli_from_name("agent-yes"), None);
        assert_eq!(detect_cli_from_name("something"), None);
        assert_eq!(detect_cli_from_name(""), None);
    }

    #[test]
    fn test_parse_duration_valid() {
        assert_eq!(parse_duration("60s").unwrap(), 60000);
        assert_eq!(parse_duration("1m").unwrap(), 60000);
        assert_eq!(parse_duration("5m").unwrap(), 300000);
        assert_eq!(parse_duration("60").unwrap(), 60000);
        assert_eq!(parse_duration("  30  ").unwrap(), 30000);
        assert_eq!(parse_duration("2h").unwrap(), 7200000);
    }

    #[test]
    fn test_parse_duration_invalid() {
        assert!(parse_duration("abc").is_err());
        assert!(parse_duration("").is_err());
    }

    #[test]
    fn test_extract_prompt_with_separator() {
        let args = vec!["--flag".into(), "--".into(), "my".into(), "prompt".into()];
        let (cli_args, prompt) = extract_prompt_from_args(args, None);
        assert_eq!(cli_args, vec!["--flag"]);
        assert_eq!(prompt, Some("my prompt".into()));
    }

    #[test]
    fn test_extract_prompt_explicit() {
        let args = vec!["--flag".into()];
        let (cli_args, prompt) = extract_prompt_from_args(args, Some("explicit".into()));
        assert_eq!(cli_args, vec!["--flag"]);
        assert_eq!(prompt, Some("explicit".into()));
    }

    #[test]
    fn test_extract_prompt_empty_after_separator() {
        let args = vec!["--flag".into(), "--".into()];
        let (cli_args, prompt) = extract_prompt_from_args(args, None);
        assert_eq!(cli_args, vec!["--flag"]);
        assert_eq!(prompt, None);
    }

    #[test]
    fn test_extract_prompt_no_separator_flag_with_value() {
        // --flag value: "value" is consumed as flag's value, not prompt
        let args = vec!["--flag".into(), "value".into()];
        let (cli_args, prompt) = extract_prompt_from_args(args, None);
        assert_eq!(cli_args, vec!["--flag", "value"]);
        assert_eq!(prompt, None);
    }

    #[test]
    fn test_extract_prompt_bare_words_as_prompt() {
        // Bare words without -- should become the prompt
        let args = vec![
            "rebuild".into(),
            "and".into(),
            "analyze".into(),
            "problems".into(),
        ];
        let (cli_args, prompt) = extract_prompt_from_args(args, None);
        assert!(cli_args.is_empty());
        assert_eq!(prompt, Some("rebuild and analyze problems".into()));
    }

    #[test]
    fn test_extract_prompt_mixed_flags_and_bare_words() {
        // Flags stay as cli_args, bare words become prompt
        let args = vec![
            "--timeout".into(),
            "5m".into(),
            "solve".into(),
            "all".into(),
            "todos".into(),
        ];
        let (cli_args, prompt) = extract_prompt_from_args(args, None);
        assert_eq!(cli_args, vec!["--timeout", "5m"]);
        assert_eq!(prompt, Some("solve all todos".into()));
    }

    #[test]
    fn test_extract_cli_from_args() {
        let args = vec!["codex".into(), "hello".into(), "world".into()];
        let (cli, remaining) = extract_cli_from_args(&args);
        assert_eq!(cli, Some("codex".into()));
        assert_eq!(remaining, vec!["hello", "world"]);

        let args = vec!["codex-yes".into(), "hello".into()];
        let (cli, remaining) = extract_cli_from_args(&args);
        assert_eq!(cli, Some("codex".into()));
        assert_eq!(remaining, vec!["hello"]);

        let args = vec!["--flag".into(), "value".into()];
        let (cli, remaining) = extract_cli_from_args(&args);
        assert_eq!(cli, None);
        assert_eq!(remaining, vec!["--flag", "value"]);

        let args: Vec<String> = vec![];
        let (cli, remaining) = extract_cli_from_args(&args);
        assert_eq!(cli, None);
        assert!(remaining.is_empty());
    }

    #[test]
    fn test_extract_cli_from_args_all_clis() {
        for cli in SUPPORTED_CLIS {
            let args = vec![cli.to_string(), "arg1".into()];
            let (detected, remaining) = extract_cli_from_args(&args);
            assert_eq!(detected, Some(cli.to_string()));
            assert_eq!(remaining, vec!["arg1"]);
        }
    }

    #[test]
    fn test_resolve_args_bare_words_as_prompt() {
        // `cy arg1 arg2` → bare words become prompt (not CLI args)
        let mut args = default_args();
        args.args = vec!["arg1".into(), "arg2".into()];
        let result = resolve_args(args, "claude-yes").unwrap();
        assert_eq!(result.cli, "claude");
        assert!(result.cli_args.is_empty());
        assert_eq!(result.prompt, Some("arg1 arg2".into()));
    }

    #[test]
    fn test_resolve_args_bare_words_with_flags() {
        // bare words mixed with flags: flags → cli_args, bare words → prompt
        let mut args = default_args();
        args.args = vec![
            "--some-flag".into(),
            "value".into(),
            "fix".into(),
            "the".into(),
            "bug".into(),
        ];
        let result = resolve_args(args, "claude-yes").unwrap();
        assert_eq!(result.cli, "claude");
        assert_eq!(result.cli_args, vec!["--some-flag", "value"]);
        assert_eq!(result.prompt, Some("fix the bug".into()));
    }

    #[test]
    fn test_resolve_args_keeps_codex_resume_subcommand_native() {
        let mut args = default_args();
        args.cli = "codex".into();
        args.args = vec![
            "resume".into(),
            "--last".into(),
            "-p".into(),
            "profile-a".into(),
        ];
        let result = resolve_args(args, "agent-yes").unwrap();
        assert_eq!(result.cli, "codex");
        assert_eq!(result.cli_args, vec!["resume", "--last", "-p", "profile-a"]);
        assert_eq!(result.prompt, None);

        // Non-Codex CLIs keep `resume work` as prompt text.
        let mut args = default_args();
        args.cli = "opencode".into();
        args.args = vec!["resume".into(), "work".into()];
        let result = resolve_args(args, "agent-yes").unwrap();
        assert!(result.cli_args.is_empty());
        assert_eq!(result.prompt, Some("resume work".into()));
    }

    #[test]
    fn test_supported_clis_count() {
        assert_eq!(SUPPORTED_CLIS.len(), 21);
        // The claude-compatible providers (run the `claude` binary via env) must
        // be present, else their `*-yes` bins fail validation in the Rust runtime.
        for cli in ["glm", "pi", "agy"] {
            assert!(SUPPORTED_CLIS.contains(&cli), "missing {cli}");
        }
        // Each listed CLI must resolve to a real config (catches a name in this
        // list that isn't actually defined in default.config.yaml).
        for cli in SUPPORTED_CLIS {
            assert!(
                crate::config::get_cli_config(cli).is_ok(),
                "SUPPORTED_CLIS entry '{cli}' has no config in default.config.yaml"
            );
        }
    }

    fn default_args() -> Args {
        Args {
            attach: false,
            profile: None,
            worktree: None,
            cli: "claude".into(),
            prompt: None,
            timeout: None,
            exit_on_idle: None,
            idle_timeout: None,
            idle_action: None,
            robust: true,
            continue_session: false,
            verbose: false,
            auto: "yes".into(),
            install: false,
            queue: false,
            use_skills: false,
            yes: false,
            force_tty: false,
            no_tty: false,
            stream: false,
            swarm: None,
            experimental_swarm: false,
            swarm_listen: None,
            swarm_topic: "agent-yes-swarm".into(),
            swarm_bootstrap: vec![],
            adopt_pty_fd: None,
            child_pid: None,
            handoff_state: None,
            args: vec![],
            escape_at: None,
        }
    }

    #[test]
    fn test_resolve_args_default() {
        let result = resolve_args(default_args(), "agent-yes").unwrap();
        assert_eq!(result.cli, "claude");
        assert!(result.prompt.is_none());
        assert!(result.timeout_ms.is_none());
        assert!(result.robust);
        assert!(!result.continue_session);
        assert!(!result.verbose);
        assert!(result.auto_yes);
        assert!(!result.install);
        assert!(!result.queue);
        assert!(result.swarm.is_none());
    }

    #[test]
    fn test_resolve_args_explicit_cli() {
        let mut args = default_args();
        args.cli = "codex".into();
        let result = resolve_args(args, "agent-yes").unwrap();
        assert_eq!(result.cli, "codex");
    }

    #[test]
    fn test_resolve_args_trailing_cli() {
        let mut args = default_args();
        args.args = vec!["codex".into(), "hello".into()];
        let result = resolve_args(args, "agent-yes").unwrap();
        assert_eq!(result.cli, "codex");
        assert!(result.cli_args.is_empty());
        assert_eq!(result.prompt, Some("hello".into()));
    }

    #[test]
    fn test_resolve_args_binary_name_cli() {
        let result = resolve_args(default_args(), "codex-yes").unwrap();
        assert_eq!(result.cli, "codex");
    }

    #[test]
    fn test_resolve_args_unsupported_cli() {
        let mut args = default_args();
        args.cli = "unsupported".into();
        assert!(resolve_args(args, "agent-yes").is_err());
    }

    #[test]
    fn test_resolve_args_with_timeout() {
        let mut args = default_args();
        args.timeout = Some("5m".into());
        let result = resolve_args(args, "agent-yes").unwrap();
        assert_eq!(result.timeout_ms, Some(300000));
    }

    #[test]
    fn test_resolve_args_timeout_zero_is_no_timeout() {
        for zero in ["0", "0s"] {
            let mut args = default_args();
            args.timeout = Some(zero.into());
            assert_eq!(resolve_args(args, "agent-yes").unwrap().timeout_ms, None);
        }
    }

    #[test]
    fn test_resolve_args_idle_timeout_alias() {
        let mut args = default_args();
        args.idle_timeout = Some("60s".into());
        let result = resolve_args(args, "agent-yes").unwrap();
        assert_eq!(result.timeout_ms, Some(60000));
    }

    #[test]
    fn test_resolve_args_exit_on_idle_alias() {
        let mut args = default_args();
        args.exit_on_idle = Some("30".into());
        let result = resolve_args(args, "agent-yes").unwrap();
        assert_eq!(result.timeout_ms, Some(30000));
    }

    /// Resolve an argv exactly as the binary would (clap parse, then resolve_args).
    fn resolve(argv: &[&str]) -> CliArgs {
        let raw: Vec<String> = argv.iter().map(|a| a.to_string()).collect();
        let args = parse_launch_args("agent-yes", &raw).unwrap();
        resolve_args(args, "agent-yes").unwrap()
    }

    #[test]
    fn restart_handoff_keeps_native_flags_after_cli_selector() {
        // What buildRustArgs emits for `--continue claude --model opus`.
        let r = resolve(&["--cli=claude", "--continue", "--model", "opus"]);
        assert_eq!(r.cli, "claude");
        assert!(r.continue_session);
        assert_eq!(r.cli_args, vec!["--model", "opus"]);
        assert_eq!(r.prompt, None);

        let r = resolve(&["--cli=claude", "--model=opus", "--add-dir", "/x/alpha"]);
        assert_eq!(r.cli_args, vec!["--model=opus", "--add-dir", "/x/alpha"]);
    }

    #[test]
    fn native_resume_before_double_dash_stays_a_subcommand() {
        let r = resolve(&["--cli=codex", "resume", "--last", "--", "do", "it"]);
        assert_eq!(r.cli_args, vec!["resume", "--last"]);
        assert_eq!(r.prompt, Some("do it".into()));
    }

    #[test]
    fn codex_cloud_profile_and_environment_have_different_owners() {
        let r = resolve(&[
            "--profile=dev@",
            "codex-cloud",
            "--env",
            "saved",
            "--",
            "check",
        ]);
        assert_eq!(r.profile.as_deref(), Some("dev@"));
        assert_eq!(r.cli, "codex-cloud");
        assert_eq!(r.cli_args, ["--env", "saved"]);
        assert_eq!(r.prompt.as_deref(), Some("check"));
        let attached = resolve(&["--attach", "--profile=dev2", "codex-cloud"]);
        assert_eq!(attached.profile.as_deref(), Some("dev2"));
        assert!(attached.cli_args.is_empty());
        let both = resolve(&[
            "--profile",
            "work",
            "codex",
            "--profile=review",
            "--",
            "task",
        ]);
        assert_eq!(both.profile.as_deref(), Some("work"));
        assert_eq!(both.cli_args, ["--profile=review"]);
        let inner = resolve(&["codex", "--profile", "review", "exec", "--json"]);
        assert_eq!(inner.profile, None);
        assert_eq!(inner.cli_args, ["--profile", "review", "exec", "--json"]);
        let restarted = resolve(&[
            "--cli=codex",
            "--prompt=hello world",
            "--profile",
            "review",
            "--config",
            "k=v",
        ]);
        assert!(restarted.profile.is_none());
        assert_eq!(restarted.prompt.as_deref(), Some("hello world"));
        assert_eq!(
            restarted.cli_args,
            ["--profile", "review", "--config", "k=v"]
        );
        for task in ["codex", "--profile=other", "--account=literal", "exec"] {
            let literal = resolve(&["--cli=codex-cloud", "--", task]);
            assert_eq!(literal.prompt.as_deref(), Some(task));
            assert!(literal.cli_args.is_empty());
        }
        let plain = resolve(&["codex", "--", "--profile=other"]);
        assert!(plain.profile.is_none());
        assert_eq!(plain.prompt.as_deref(), Some("--profile=other"));
    }

    #[test]
    fn codex_exec_and_exec_resume_stay_native() {
        let r = resolve(&["--cli=codex", "exec", "--json", "--model", "m"]);
        assert_eq!(r.cli_args, vec!["exec", "--json", "--model", "m"]);
        assert_eq!(r.prompt, None);

        let r = resolve(&[
            "--cli=codex",
            "exec",
            "resume",
            "--last",
            "--json",
            "--model",
            "m",
        ]);
        assert_eq!(
            r.cli_args,
            vec!["exec", "resume", "--last", "--json", "--model", "m"]
        );
        assert_eq!(r.prompt, None);

        // A literal `exec` after `--` is prompt text.
        let r = resolve(&["--cli=codex", "--", "exec", "it"]);
        assert!(r.cli_args.is_empty());
        assert_eq!(r.prompt, Some("exec it".into()));
    }

    #[test]
    fn explicit_resume_session_id_stays_native() {
        let id = "01941234-5678-7abc-def0-123456789abc";
        let r = resolve(&["--cli=codex", "resume", id]);
        assert_eq!(r.cli_args, vec!["resume", id]);
        assert_eq!(r.prompt, None);

        let r = resolve(&["--cli=codex", "exec", "resume", id]);
        assert_eq!(r.cli_args, vec!["exec", "resume", id]);
        assert_eq!(r.prompt, None);

        let r = resolve(&["--cli=codex", "resume", "--last"]);
        assert_eq!(r.cli_args, vec!["resume", "--last"]);

        // After `--` the same words are literal prompt text.
        let r = resolve(&["--cli=codex", "--", "resume", id]);
        assert!(r.cli_args.is_empty());
        assert_eq!(r.prompt, Some(format!("resume {id}")));
    }

    #[test]
    fn explicit_prompt_flag_round_trips_fresh_restart_prompts() {
        let r = resolve(&["--cli=claude", "--prompt", "fix the bug"]);
        assert_eq!(r.prompt, Some("fix the bug".into()));
        assert!(r.cli_args.is_empty());
        let r = resolve(&["--cli=claude", "--prompt=--model"]);
        assert_eq!(r.prompt, Some("--model".into()));
        assert!(r.cli_args.is_empty());
    }

    #[test]
    fn codex_app_server_stays_a_native_subcommand() {
        let r = resolve(&["--cli=codex", "app-server", "--listen", "stdio://"]);
        assert_eq!(r.cli_args, vec!["app-server", "--listen", "stdio://"]);
        assert_eq!(r.prompt, None);
    }

    #[test]
    fn codex_boolean_flags_do_not_swallow_the_exec_prompt() {
        let r = resolve(&["--cli=codex", "exec", "--json", "fix", "the", "bug"]);
        assert_eq!(r.cli_args, vec!["exec", "--json"]);
        assert_eq!(r.prompt, Some("fix the bug".into()));
        let r = resolve(&["--cli=codex", "exec", "--full-auto", "--search", "do it"]);
        assert_eq!(r.cli_args, vec!["exec", "--full-auto", "--search"]);
        assert_eq!(r.prompt, Some("do it".into()));
        // A value flag still keeps its value.
        let r = resolve(&["--cli=codex", "exec", "--model", "m", "do it"]);
        assert_eq!(r.cli_args, vec!["exec", "--model", "m"]);
    }

    #[test]
    fn positional_codex_selector_keeps_native_subcommands() {
        let r = resolve(&["codex", "exec", "--json", "fix", "it"]);
        assert_eq!(r.cli, "codex");
        assert_eq!(r.cli_args, vec!["exec", "--json"]);
        assert_eq!(r.prompt, Some("fix it".into()));
        let id = "019e4fa1-1111-7222-8333-444455556666";
        let r = resolve(&["codex", "resume", id]);
        assert_eq!(r.cli_args, vec!["resume", id]);
        let r = resolve(&["codex", "exec", "resume", id]);
        assert_eq!(r.cli_args, vec!["exec", "resume", id]);
        let r = resolve(&["codex", "app-server", "--listen", "stdio://"]);
        assert_eq!(r.cli_args, vec!["app-server", "--listen", "stdio://"]);
        // Same as the `--cli=codex` form.
        assert_eq!(
            resolve(&["codex", "resume", "--last"]).cli_args,
            resolve(&["--cli=codex", "resume", "--last"]).cli_args
        );
        // After an explicit `--` the words are literal prompt text, whichever way codex is named.
        let r = resolve(&["codex", "--", "resume", "work"]);
        assert!(r.cli_args.is_empty());
        assert_eq!(r.prompt, Some("resume work".into()));
        let r = resolve(&["codex", "exec", "--", "review"]);
        assert_eq!(r.cli_args, vec!["exec"]);
        assert_eq!(r.prompt, Some("review".into()));
    }

    #[test]
    fn codex_subcommand_stays_native_behind_global_options() {
        for argv in [
            vec!["codex", "--model", "m", "exec", "--json", "do", "work"],
            vec![
                "--cli=codex",
                "--model",
                "m",
                "exec",
                "--json",
                "do",
                "work",
            ],
        ] {
            let r = resolve(&argv);
            assert_eq!(
                r.cli_args,
                vec!["--model", "m", "exec", "--json"],
                "{argv:?}"
            );
            assert_eq!(r.prompt, Some("do work".into()), "{argv:?}");
        }
        let r = resolve(&["codex", "--json", "exec", "resume", "abc-123", "-c", "k=v"]);
        assert_eq!(
            r.cli_args,
            vec!["--json", "exec", "resume", "abc-123", "-c", "k=v"]
        );
        let r = resolve(&["codex", "-m", "x", "exec", "review", "--uncommitted"]);
        assert_eq!(r.cli_args[..4], ["-m", "x", "exec", "review"]);
        // `exec` as a flag value, or after an escaped `--`, is prompt text.
        let r = resolve(&["codex", "--model", "exec", "go"]);
        assert_eq!(r.cli_args, vec!["--model", "exec"]);
        assert_eq!(r.prompt, Some("go".into()));
        let r = resolve(&["codex", "--model", "m", "--", "exec", "go"]);
        assert_eq!(r.cli_args, vec!["--model", "m"]);
        assert_eq!(r.prompt, Some("exec go".into()));
    }

    #[test]
    fn nested_subcommand_after_exec_options_stays_native() {
        let id = "019e4fa1-1111-7222-8333-444455556666";
        for head in [vec!["codex"], vec!["--cli=codex"]] {
            let mut argv = head.clone();
            argv.extend(["exec", "--json", "resume", "--last", "go"]);
            let r = resolve(&argv);
            assert_eq!(
                r.cli_args,
                vec!["exec", "--json", "resume", "--last"],
                "{argv:?}"
            );
            assert_eq!(r.prompt, Some("go".into()), "{argv:?}");
            let mut argv = head.clone();
            argv.extend([
                "exec",
                "--sandbox",
                "workspace-write",
                "--json",
                "resume",
                id,
            ]);
            let r = resolve(&argv);
            assert_eq!(
                r.cli_args,
                vec![
                    "exec",
                    "--sandbox",
                    "workspace-write",
                    "--json",
                    "resume",
                    id
                ],
                "{argv:?}"
            );
            assert_eq!(r.prompt, None, "{argv:?}");
        }
        let r = resolve(&["codex", "exec", "--json", "review", "--uncommitted"]);
        assert_eq!(r.cli_args[..3], ["exec", "--json", "review"]);
        // A prompt word, a flag value, or an escaped `--` is not the nested subcommand.
        let r = resolve(&["codex", "exec", "--model", "resume", "go"]);
        assert_eq!(r.cli_args, vec!["exec", "--model", "resume"]);
        assert_eq!(r.prompt, Some("go".into()));
        let r = resolve(&["codex", "exec", "--json", "--", "resume"]);
        assert_eq!(r.cli_args, vec!["exec", "--json"]);
        assert_eq!(r.prompt, Some("resume".into()));
    }

    /// Like `resolve`, but for a binary named after the CLI (`codex-yes`).
    fn resolve_as(exe: &str, argv: &[&str]) -> CliArgs {
        let mut full = vec![exe];
        full.extend_from_slice(argv);
        let mut args = Args::try_parse_from(&full).unwrap();
        let raw: Vec<String> = full.iter().skip(1).map(|a| a.to_string()).collect();
        args.escape_at = escape_index(&raw, args.args.len());
        resolve_args(args, exe).unwrap()
    }

    #[test]
    fn codex_yes_binary_keeps_native_subcommands() {
        let r = resolve_as("codex-yes", &["exec", "--json", "do", "work"]);
        assert_eq!(r.cli, "codex");
        assert_eq!(r.cli_args, vec!["exec", "--json"]);
        assert_eq!(r.prompt, Some("do work".into()));
        let r = resolve_as("codex-yes", &["--model", "m", "exec", "--json", "go"]);
        assert_eq!(r.cli_args, vec!["--model", "m", "exec", "--json"]);
        assert_eq!(r.prompt, Some("go".into()));
        let r = resolve_as("codex-yes", &["resume", "--last"]);
        assert_eq!(r.cli_args, vec!["resume", "--last"]);
        let r = resolve_as("codex-yes", &["--", "exec", "go"]);
        assert!(r.cli_args.is_empty());
        assert_eq!(r.prompt, Some("exec go".into()));
    }

    #[test]
    fn positional_codex_keeps_p_and_c_as_its_own_flags() {
        // After the positional selector clap hands everything to the trailing args: Codex's
        // `-p profile` / `-c k=v` are never the wrapper's `--prompt` / `--continue`.
        let r = resolve(&["codex", "-p", "profile-a", "exec", "--json", "task"]);
        assert_eq!(r.cli_args, vec!["-p", "profile-a", "exec", "--json"]);
        assert_eq!(r.prompt, Some("task".into()));
        assert!(!r.continue_session);
        let r = resolve(&["codex", "-c", "k=v", "resume", "--last"]);
        assert_eq!(r.cli_args, vec!["-c", "k=v", "resume", "--last"]);
        assert!(!r.continue_session);
    }

    #[test]
    fn app_server_behind_global_options_stays_native() {
        let r = resolve(&["codex", "--search", "app-server", "--listen", "stdio://"]);
        assert_eq!(
            r.cli_args,
            vec!["--search", "app-server", "--listen", "stdio://"]
        );
        assert_eq!(r.prompt, None);
        let r = resolve(&["--cli=codex", "--model", "m", "app-server"]);
        assert_eq!(r.cli_args, vec!["--model", "m", "app-server"]);
    }

    #[test]
    fn resume_session_id_is_found_past_resume_options_unless_last() {
        let r = resolve(&["codex", "resume", "--model", "m", "abc-123", "continue"]);
        assert_eq!(r.cli_args, vec!["resume", "--model", "m", "abc-123"]);
        assert_eq!(r.prompt, Some("continue".into()));
        let r = resolve(&["codex", "exec", "resume", "--json", "abc-123", "go"]);
        assert_eq!(r.cli_args, vec!["exec", "resume", "--json", "abc-123"]);
        assert_eq!(r.prompt, Some("go".into()));
        // `--last` means there is no id: the next bare word is the prompt.
        let r = resolve(&["codex", "resume", "--last", "--model", "m", "go"]);
        assert_eq!(r.cli_args, vec!["resume", "--last", "--model", "m"]);
        assert_eq!(r.prompt, Some("go".into()));
        // No id, or an escaped `--`, leaves the words to the prompt.
        let r = resolve(&["codex", "resume", "--model", "m"]);
        assert_eq!(r.cli_args, vec!["resume", "--model", "m"]);
        assert_eq!(r.prompt, None);
        let r = resolve(&["codex", "resume", "--model", "m", "--", "abc"]);
        assert_eq!(r.cli_args, vec!["resume", "--model", "m"]);
        assert_eq!(r.prompt, Some("abc".into()));
    }

    #[test]
    fn codex_exec_review_is_a_native_nested_subcommand() {
        for argv in [
            vec!["codex", "exec", "review", "--uncommitted"],
            vec!["--cli=codex", "exec", "review", "--uncommitted"],
        ] {
            let r = resolve(&argv);
            assert_eq!(r.cli_args[..2], ["exec", "review"], "{argv:?}");
            assert!(
                r.cli_args.contains(&"--uncommitted".to_string()),
                "{argv:?}"
            );
            assert_eq!(r.prompt, None, "{argv:?}");
        }
    }

    #[test]
    fn literal_resume_after_double_dash_is_prompt_text() {
        let r = resolve(&["--cli=codex", "--", "resume", "work"]);
        assert_eq!(r.cli, "codex");
        assert!(r.cli_args.is_empty());
        assert_eq!(r.prompt, Some("resume work".into()));
    }

    #[test]
    fn test_resolve_args_with_prompt() {
        let mut args = default_args();
        args.prompt = Some("hello world".into());
        let result = resolve_args(args, "agent-yes").unwrap();
        assert_eq!(result.prompt, Some("hello world".into()));
    }

    #[test]
    fn test_resolve_args_prompt_from_trailing() {
        let mut args = default_args();
        args.args = vec!["--".into(), "my".into(), "prompt".into()];
        let result = resolve_args(args, "agent-yes").unwrap();
        assert_eq!(result.prompt, Some("my prompt".into()));
    }

    #[test]
    fn test_resolve_args_auto_no() {
        let mut args = default_args();
        args.auto = "no".into();
        let result = resolve_args(args, "agent-yes").unwrap();
        assert!(!result.auto_yes);
    }

    #[test]
    fn test_resolve_args_auto_yes_case_insensitive() {
        let mut args = default_args();
        args.auto = "NO".into();
        let result = resolve_args(args, "agent-yes").unwrap();
        assert!(!result.auto_yes);
    }

    #[test]
    fn test_resolve_args_swarm() {
        let mut args = default_args();
        args.swarm = Some("my-topic".into());
        let result = resolve_args(args, "agent-yes").unwrap();
        assert_eq!(result.swarm, Some("my-topic".into()));
    }

    #[test]
    fn test_resolve_args_experimental_swarm_compat() {
        let mut args = default_args();
        args.experimental_swarm = true;
        args.swarm_topic = "custom-topic".into();
        let result = resolve_args(args, "agent-yes").unwrap();
        assert_eq!(result.swarm, Some("custom-topic".into()));
    }

    #[test]
    fn test_resolve_args_continue_session() {
        let mut args = default_args();
        args.continue_session = true;
        let result = resolve_args(args, "agent-yes").unwrap();
        assert!(result.continue_session);
    }

    #[test]
    fn test_resolve_args_verbose() {
        let mut args = default_args();
        args.verbose = true;
        let result = resolve_args(args, "agent-yes").unwrap();
        assert!(result.verbose);
    }

    #[test]
    fn test_resolve_args_cwd_is_forwarded_to_the_cli() {
        // `--cwd` is not an agent-yes flag: it rides along to the target CLI like
        // any other unknown option, so agent-yes never has a cwd but its own.
        let mut args = default_args();
        args.args = vec!["--cwd".into(), "/tmp".into()];
        let result = resolve_args(args, "agent-yes").unwrap();
        assert_eq!(
            result.cli_args,
            vec!["--cwd".to_string(), "/tmp".to_string()]
        );
    }

    #[test]
    fn test_resolve_args_invalid_timeout() {
        let mut args = default_args();
        args.timeout = Some("invalid".into());
        assert!(resolve_args(args, "agent-yes").is_err());
    }
}
