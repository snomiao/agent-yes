//! CLI tool configuration module

use crate::config_loader::{
    compile_regex_list, compile_screen_patterns, load_cascading_config, CliConfigOverride,
    ConfigFile, InstallConfigOverride, RegexSource,
};
use anyhow::{anyhow, Context, Result};
use regex::Regex;
use std::collections::HashMap;
#[cfg(test)]
use std::sync::OnceLock;

const BUILTIN_CLI_DEFAULTS: &str = include_str!("../default.config.yaml");

/// Configuration for a CLI tool.
///
/// Several fields (install, version, help, bunx, system_prompt, system,
/// update_available) are populated from the YAML config and consumed by the
/// TS side / external tooling; the Rust runtime reads only a subset today.
/// Keeping them here means a single source of truth for the schema.
#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct CliConfig {
    /// How to pass the prompt argument
    pub prompt_arg: String,
    /// Binary name (if different from CLI name)
    pub binary: Option<String>,
    /// Env vars injected into the spawned agent (e.g. glm → Z.AI). Values
    /// support ${VAR} expansion against the launching env at spawn time.
    pub env: HashMap<String, String>,
    /// Install command
    pub install: InstallConfig,
    /// Version command
    pub version: Option<String>,
    /// Help URL or hint
    pub help: Option<String>,
    /// Use bunx metadata
    pub bunx: bool,
    /// System prompt flag
    pub system_prompt: Option<String>,
    /// System prompt content
    pub system: Option<String>,
    /// Ready patterns (agent is ready for input)
    pub ready: Vec<Regex>,
    /// Working patterns (agent is currently processing)
    pub working: Vec<Regex>,
    /// Enter patterns (auto-press Enter)
    pub enter: Vec<Regex>,
    /// Enter exclusion patterns
    pub enter_exclude: Vec<Regex>,
    /// Fatal patterns (exit on match)
    pub fatal: Vec<Regex>,
    /// Auto-retry patterns: on match, type "retry" with exponential backoff
    /// (up to 8h) instead of exiting. Checked before `fatal`.
    pub auto_retry: Vec<Regex>,
    /// Update available banner patterns
    pub update_available: Vec<Regex>,
    /// Typing responses (send text on pattern match)
    pub typing_respond: HashMap<String, Vec<Regex>>,
    /// Restart with continue patterns
    pub restart_without_continue: Vec<Regex>,
    /// Restore args (added on crash restart)
    pub restore_args: Vec<String>,
    /// Exit command
    pub exit_command: Vec<String>,
    /// Default args
    pub default_args: Vec<String>,
    /// Args appended when `-y` / `--yes` is passed — the per-CLI "yolo" flag.
    /// claude maps `-y` to `--dangerously-skip-permissions`; codex maps it to
    /// `--dangerously-bypass-approvals-and-sandbox` (codex rejects the claude
    /// flag, and its bwrap sandbox can't init inside an already-sandboxed/
    /// containerized environment).
    pub yes_args: Vec<String>,
    /// Use cursor-based rendering (no newlines)
    pub no_eol: bool,
    /// No-output watchdog timeout (seconds). While a `working` spinner is on
    /// screen, a live CLI repaints its timer ~every second, so zero visible
    /// output for this long means the API stream silently stalled (the stream
    /// `await` never resolved). On trip: send Esc to cancel; if still stalled,
    /// exit non-zero so a `--robust` run restarts with `--continue`. 0 disables.
    pub stall_timeout_secs: u64,
    /// Wedge watchdog timeout (seconds). Complements `stall_timeout_secs`:
    /// some frozen states repaint no `working` marker at all (observed: claude
    /// wedged mid-"Compacting conversation…" at 0% CPU for days, its screen
    /// matching neither `ready` nor `working` nor `needs_input`). When the
    /// screen shows none of those and the PTY has been silent this long, the
    /// CLI is treated as wedged and recovered via the same Esc → force-restart
    /// ladder. 0 disables — the default, enabled per-CLI in
    /// default.config.yaml only where the ready markers are trustworthy.
    pub wedge_timeout_secs: u64,
    /// Needs-input menu patterns: the agent is parked on an interactive
    /// selection (AskUserQuestion / permission prompt) — a legitimate
    /// indefinite wait for a human, exempt from the wedge watchdog.
    pub needs_input: Vec<Regex>,
    /// Scrolled-up marker: the fullscreen transcript is scrolled away from the
    /// bottom, which can hide a pending prompt. See context.rs scroll_bottom_check.
    pub scrolled_up: Vec<Regex>,
    /// Liveness window in ms: if we send stdin and the agent produces no PTY
    /// output within this window, mark it `unresponsive`. 0 = disabled.
    pub unresponsive_timeout_ms: u64,
    /// Ride out an account quota cap (agy's "Individual quota reached" banner):
    /// read `/usage`, resend the interrupted input on a backoff ladder capped at
    /// the reset, and publish the wait to `ay ls`. See quota_wait.rs.
    pub quota_wait: bool,
}

/// Built-in no-output watchdog timeout when a CLI doesn't override it. Generous
/// on purpose: real work keeps the spinner's timer ticking (counts as output),
/// so only a frozen render loop reaches this. Override per-CLI via
/// `stallTimeoutSecs` in default.config.yaml or a user config.
pub const DEFAULT_STALL_TIMEOUT_SECS: u64 = 300;

/// Install command catalogue per-platform. Currently consumed only by the TS
/// side; mirrored here so the YAML schema round-trips cleanly through Rust.
#[allow(dead_code)]
#[derive(Debug, Clone, Default)]
pub struct InstallConfig {
    pub single: Option<String>,
    pub npm: Option<String>,
    pub bash: Option<String>,
    pub powershell: Option<String>,
    pub unix: Option<String>,
    pub windows: Option<String>,
}

/// Get configuration for a specific CLI.
/// All configs are compiled once and cached for the process lifetime.
#[cfg(test)]
pub fn get_cli_config(cli: &str) -> Result<CliConfig> {
    static CONFIGS: OnceLock<Result<HashMap<String, CliConfig>, String>> = OnceLock::new();
    let configs = CONFIGS.get_or_init(|| load_builtin_cli_configs().map_err(|err| err.to_string()));
    let configs = configs
        .as_ref()
        .map_err(|err| anyhow!("Failed to load CLI defaults: {}", err))?;

    configs
        .get(cli)
        .cloned()
        .ok_or_else(|| anyhow!("Unknown CLI: {}", cli))
}

/// Get configuration for a specific CLI with runtime cascading overrides applied.
pub fn get_runtime_cli_config(cli: &str) -> Result<CliConfig> {
    let mut merged = load_builtin_config_file()?;
    merged.merge(load_cascading_config());

    build_cli_configs(merged)?
        .remove(cli)
        .ok_or_else(|| anyhow!("Unknown CLI: {}", cli))
}

#[cfg(test)]
fn load_builtin_cli_configs() -> Result<HashMap<String, CliConfig>> {
    build_cli_configs(load_builtin_config_file()?)
}

fn load_builtin_config_file() -> Result<ConfigFile> {
    serde_yaml::from_str(BUILTIN_CLI_DEFAULTS)
        .context("Failed to parse embedded default.config.yaml")
}

fn build_cli_configs(config: ConfigFile) -> Result<HashMap<String, CliConfig>> {
    config
        .clis
        .into_iter()
        .map(|(name, raw)| {
            build_cli_config(raw)
                .with_context(|| format!("Failed to build CLI config for '{}'", name))
                .map(|cfg| (name, cfg))
        })
        .collect()
}

fn build_cli_config(raw: CliConfigOverride) -> Result<CliConfig> {
    Ok(CliConfig {
        prompt_arg: raw.prompt_arg.unwrap_or_else(|| "last-arg".to_string()),
        binary: raw.binary,
        env: raw.env.unwrap_or_default(),
        install: compile_install_config(raw.install),
        version: raw.version,
        help: raw.help,
        bunx: raw.bunx.unwrap_or(false),
        system_prompt: raw.system_prompt,
        system: raw.system,
        ready: compile_screen_patterns(raw.ready, true)?,
        working: compile_regex_list(raw.working)?,
        enter: compile_screen_patterns(raw.enter, true)?,
        enter_exclude: compile_screen_patterns(raw.enter_exclude, true)?,
        fatal: compile_screen_patterns(raw.fatal, true)?,
        auto_retry: compile_regex_list(raw.auto_retry)?,
        update_available: compile_regex_list(raw.update_available)?,
        typing_respond: compile_typing_respond(raw.typing_respond)?,
        restart_without_continue: compile_regex_list(raw.restart_without_continue_arg)?,
        restore_args: raw.restore_args.unwrap_or_default(),
        exit_command: raw.exit_commands.unwrap_or_default(),
        default_args: raw.default_args.unwrap_or_default(),
        yes_args: raw.yes_args.unwrap_or_default(),
        no_eol: raw.no_eol.unwrap_or(false),
        stall_timeout_secs: raw.stall_timeout_secs.unwrap_or(DEFAULT_STALL_TIMEOUT_SECS),
        wedge_timeout_secs: raw.wedge_timeout_secs.unwrap_or(0),
        needs_input: compile_regex_list(raw.needs_input)?,
        scrolled_up: compile_regex_list(raw.scrolled_up)?,
        unresponsive_timeout_ms: raw.unresponsive_timeout_ms.unwrap_or(0),
        quota_wait: raw.quota_wait.unwrap_or(false),
    })
}

fn compile_install_config(install: Option<InstallConfigOverride>) -> InstallConfig {
    match install {
        Some(InstallConfigOverride::Single(command)) => InstallConfig {
            single: Some(command),
            ..InstallConfig::default()
        },
        Some(InstallConfigOverride::Multiple {
            npm,
            bash,
            powershell,
            unix,
            windows,
        }) => InstallConfig {
            single: None,
            npm,
            bash,
            powershell,
            unix,
            windows,
        },
        None => InstallConfig::default(),
    }
}

fn compile_typing_respond(
    typing_respond: Option<HashMap<String, Vec<RegexSource>>>,
) -> Result<HashMap<String, Vec<Regex>>> {
    typing_respond
        .unwrap_or_default()
        .into_iter()
        .map(|(message, sources)| {
            compile_regex_list(Some(sources)).map(|compiled| (message, compiled))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn merged_config_from_yaml(cli: &str, yaml: &str) -> CliConfig {
        let mut merged = load_builtin_config_file().unwrap();
        let overrides: ConfigFile = serde_yaml::from_str(yaml).unwrap();
        merged.merge(overrides);
        build_cli_configs(merged).unwrap().remove(cli).unwrap()
    }

    #[test]
    fn test_get_cli_config() {
        let config = get_cli_config("claude").unwrap();
        assert_eq!(config.prompt_arg, "last-arg");
        assert!(!config.ready.is_empty());
        assert!(!config.enter.is_empty());
        // `-y` maps to claude's own permission-skip flag.
        assert_eq!(config.yes_args, vec!["--dangerously-skip-permissions"]);
    }

    #[test]
    fn test_unknown_cli() {
        let result = get_cli_config("unknown");
        assert!(result.is_err());
    }

    /// Self-trigger guard: the informative auto-retry message is typed into the
    /// PTY and stays visible in the transcript, so if it ever matched a CLI's
    /// own screen-scrape patterns it would re-arm the retry loop (autoRetry),
    /// block the streak reset, kill the session (fatal), or fake a state
    /// (working/enter/needsInput/typingRespond). Assert every producible
    /// message is inert against every CLI's patterns.
    #[test]
    fn test_auto_retry_message_is_inert_against_all_cli_patterns() {
        use crate::context::{build_retry_message, RETRY_REASONS};
        let configs = load_builtin_cli_configs().unwrap();
        assert!(!configs.is_empty());
        for (cli, config) in &configs {
            for reason in RETRY_REASONS {
                for (attempt, since, next) in [(1u32, 0u64, 8u64), (5, 500, 128), (12, 30_000, 256)]
                {
                    let msg = build_retry_message(attempt, reason, since, next);
                    let groups: [(&str, &Vec<Regex>); 5] = [
                        ("autoRetry", &config.auto_retry),
                        ("fatal", &config.fatal),
                        ("enter", &config.enter),
                        ("working", &config.working),
                        ("needsInput", &config.needs_input),
                    ];
                    for (kind, patterns) in groups {
                        for rx in patterns {
                            assert!(
                                !rx.is_match(&msg),
                                "retry message must not match {cli}.{kind} /{rx}/: {msg}"
                            );
                        }
                    }
                    for (send, patterns) in &config.typing_respond {
                        for rx in patterns {
                            assert!(
                                !rx.is_match(&msg),
                                "retry message must not match {cli}.typingRespond[{send}] /{rx}/: {msg}"
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn test_opencode_patterns() {
        let config = get_cli_config("opencode").unwrap();
        // Real screen excerpt from OpenCode 1.18.15's permission dialog (wide
        // TUI rows collapsed): Enter accepts because focus defaults to Confirm.
        let dialog = "△ Always allow\n\nThis will allow the following patterns until OpenCode is restarted\n\n- /Users/dev/*\n\n Confirm   Cancel                                  ⇆ select  enter confirm";
        assert!(config.enter.iter().any(|rx| rx.is_match(dialog)));
        // Prose merely mentioning the buttons must NOT trigger an Enter.
        assert!(!config
            .enter
            .iter()
            .any(|rx| rx.is_match("click Confirm or Cancel in the Always allow dialog")));
        // Any confirm dialog (even one enter doesn't auto-accept) surfaces as
        // needs_input instead of hanging silently.
        assert!(config
            .needs_input
            .iter()
            .any(|rx| rx.is_match(" Confirm   Cancel        ⇆ select  enter confirm")));
        // The prompt goes via --prompt (positional arg is a project dir).
        assert_eq!(config.prompt_arg, "--prompt");
    }

    /// First-run onboarding (fresh HOME): the theme picker is auto-answered
    /// with Enter and reads as needs_input while on screen; the login-method
    /// menu is needs_input and is never auto-answered.
    #[test]
    fn test_claude_first_run_onboarding_patterns() {
        let theme = "Let's get started.\n Choose the text style that looks best with your terminal\n To change this later, run /theme\n   Auto (match terminal)\n ❯ ✔ Dark mode\n   Light mode\n   Dark mode (colorblind-friendly)";
        let login = "Select login method:\n\n ❯ 1. Claude account with subscription · Individual, Team, or Enterprise\n   2. Anthropic Console account · API usage billing";
        for cli in ["claude", "glm"] {
            let c = get_cli_config(cli).unwrap();
            assert!(c.enter.iter().any(|rx| rx.is_match(theme)), "{cli}");
            assert!(
                c.enter
                    .iter()
                    .any(|rx| rx.is_match(" ❯ ✔ Auto (match terminal)")),
                "{cli}"
            );
            assert!(c.needs_input.iter().any(|rx| rx.is_match(theme)), "{cli}");
            assert!(c.needs_input.iter().any(|rx| rx.is_match(login)), "{cli}");
            assert!(!c.enter.iter().any(|rx| rx.is_match(login)), "{cli}");
        }
    }

    #[test]
    fn test_claude_patterns() {
        let config = get_cli_config("claude").unwrap();
        assert!(config.ready[0].is_match("? for shortcuts"));
        // Index-agnostic: the `enter` list grows as new prompts are added.
        assert!(config.enter.iter().any(|rx| rx.is_match("❯ 1. Yes")));
        assert!(config
            .enter
            .iter()
            .any(|rx| rx.is_match("Press Enter to continue")));
        assert!(!config.working.is_empty());
        assert!(config.working[0].is_match("esc to interrupt"));
        // Wedge watchdog is armed for claude (its ready markers are
        // trustworthy) and needsInput exempts menu-parked sessions.
        assert_eq!(config.wedge_timeout_secs, 1800);
        assert!(!config.needs_input.is_empty());
        assert!(config.needs_input[0].is_match("❯ 1. Yes, apply this fix"));
        assert!(!config.fatal.is_empty());
        assert!(config.fatal[0].is_match("error: unknown option '--foo'"));
        // Usage-limit / overload are now auto-retried (typed "retry"), not fatal.
        assert!(!config.auto_retry.is_empty());
        assert!(config
            .auto_retry
            .iter()
            .any(|rx| rx.is_match("Claude usage limit reached")));
        assert!(config
            .auto_retry
            .iter()
            .any(|rx| rx.is_match("● API Error: Overloaded")));
        // 5xx API errors (e.g. a 529 rendered as a raw JSON blob, no "Overloaded"
        // wording) must also auto-retry…
        assert!(config.auto_retry.iter().any(|rx| rx
            .is_match(r#"● API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}"#)));
        assert!(config
            .auto_retry
            .iter()
            .any(|rx| rx.is_match("API Error: 503 Service Unavailable")));
        // A stalled/aborted SSE stream prints no status code but is just as
        // transient — it must auto-retry too…
        assert!(config.auto_retry.iter().any(|rx| rx.is_match(
            "API Error: Response stalled mid-stream. The response above may be incomplete."
        )));
        // …including when the terminal wraps "mid-stream" across rows…
        assert!(config
            .auto_retry
            .iter()
            .any(|rx| rx.is_match("API Error: Response stalled mid-\nstream.")));
        // …but the agent merely *discussing* a stalled mid-stream (docs, commit
        // messages, this feature's own PR) must NOT self-trigger a retry — the
        // "API Error:" chrome anchor is what separates the real banner from prose.
        assert!(!config.auto_retry.iter().any(
            |rx| rx.is_match("shipped the Response stalled mid-stream auto-retry in v1.153.0")
        ));
        assert!(!config
            .auto_retry
            .iter()
            .any(|rx| rx.is_match("the download stalled mid-stream so I retried it")));
        // A dropped connection mid-response is the same transient class — it must
        // auto-retry too…
        assert!(config.auto_retry.iter().any(|rx| rx.is_match(
            "API Error: Connection closed mid-response. The response above may be incomplete."
        )));
        // …including when the terminal wraps "mid-response" across rows…
        assert!(config
            .auto_retry
            .iter()
            .any(|rx| rx.is_match("API Error: Connection closed mid-\nresponse.")));
        // …but an agent merely *discussing* a closed connection (prose, commit
        // messages) must NOT self-trigger a retry — the "API Error:" anchor is
        // what separates the real banner from narration.
        assert!(!config.auto_retry.iter().any(|rx| rx
            .is_match("the connection closed mid-response so claude lost the tail of the answer")));
        assert!(!config
            .auto_retry
            .iter()
            .any(|rx| rx.is_match("added a Connection closed mid-response auto-retry pattern")));
        // …but a stray status-like number in normal output must NOT.
        assert!(!config
            .auto_retry
            .iter()
            .any(|rx| rx.is_match("processed 529 files in 500ms")));
        // Rate-limit is anchored to the API Error chrome: real 429 banners retry…
        assert!(config.auto_retry.iter().any(|rx| rx
            .is_match(r#"API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}"#)));
        // …but ordinary screen content that merely mentions rate limits must
        // NOT — a rendered task list ("client ignores rate-limit drop") and an
        // agent's own summary (INGEST_RATE_LIMIT_PER_MIN) both armed spurious
        // retries on perfectly healthy sessions.
        assert!(!config.auto_retry.iter().any(|rx| rx.is_match(
            "P1: client ignores rate-limit drop → customer events permanently lost (#215)"
        )));
        assert!(!config
            .auto_retry
            .iter()
            .any(|rx| rx.is_match("set INGEST_RATE_LIMIT_PER_MIN below the batch cap")));
        // The transient "Overloaded" toast still matches as a whole line…
        assert!(config
            .auto_retry
            .iter()
            .any(|rx| rx.is_match("  ⎿ Overloaded\n? for shortcuts")));
        assert!(config.auto_retry.iter().any(|rx| rx.is_match("Overloaded")));
        // …but not embedded in prose / commit titles / task lists.
        assert!(!config
            .auto_retry
            .iter()
            .any(|rx| rx.is_match("fix: treat Overloaded banners as recoverable")));
        // Session/5-hour limit banners need the full "… limit reached" phrase.
        assert!(config
            .auto_retry
            .iter()
            .any(|rx| rx.is_match("5-hour limit reached ∙ resets 3am")));
        assert!(!config
            .auto_retry
            .iter()
            .any(|rx| rx.is_match("bump the session limit for QA runs")));
        assert!(!config.typing_respond.is_empty());
        assert!(config.typing_respond.contains_key("1\n"));
        assert_eq!(config.restore_args, vec!["--continue"]);
        assert!(!config.restart_without_continue.is_empty());
        assert_eq!(config.exit_command, vec!["/exit"]);
        assert!(config.default_args.is_empty());
        assert!(!config.no_eol);
        assert!(config.binary.is_none());
        assert_eq!(config.system_prompt, Some("--append-system-prompt".into()));
        assert!(config.system.is_none());
        assert!(config.bunx);
        // A question of the agent's own is left to the user.
        assert!(config
            .enter_exclude
            .iter()
            .any(|rx| rx.is_match("❯ 1. Yes, proceed\n  2. Later\n  3. Chat about this")));
        assert!(config.update_available.is_empty());
        assert!(config.install.single.is_none());
        assert!(config.install.bash.is_some());
        assert!(config.install.powershell.is_some());
        assert!(config.install.npm.is_some());
    }

    #[test]
    fn test_codex_config() {
        let config = get_cli_config("codex").unwrap();
        assert_eq!(config.prompt_arg, "first-arg");
        assert!(config.binary.is_none());
        assert!(config.install.npm.is_some());
        assert!(!config.ready.is_empty());
        assert!(config.ready[0].is_match("⏎ send"));
        assert!(config.ready.iter().any(|rx| rx.is_match("› ")));
        assert!(!config.enter.is_empty());
        // codex 0.140 highlights the selected option with "›" (U+203A); the
        // enter patterns must match that glyph (the old ASCII ">" never did).
        assert!(config
            .enter
            .iter()
            .any(|rx| rx.is_match("› 1. Yes, proceed (y)")));
        assert!(config
            .enter
            .iter()
            .any(|rx| rx.is_match("› 1. Approve and run now")));
        // …and not the non-affirmative option when it is the highlighted one.
        assert!(!config
            .enter
            .iter()
            .any(|rx| rx.is_match("› 3. No, and tell Codex what to do differently (esc)")));
        assert!(!config.working.is_empty());
        assert!(config.working[0].is_match("Working (10s • esc to interrupt)"));
        assert!(!config.fatal.is_empty());
        assert!(!config.update_available.is_empty());
        assert!(config.update_available[0].is_match("✨⬆️ Update available!"));
        assert_eq!(config.restore_args, vec!["resume", "--last"]);
        assert!(config.restart_without_continue.is_empty());
        assert!(config.exit_command.is_empty());
        assert_eq!(config.default_args, vec!["--search"]);
        // `-y` maps to codex's bypass flag — NOT claude's --dangerously-skip-
        // permissions (codex rejects it) — and it also skips codex's bwrap
        // sandbox, which can't init inside an already-sandboxed container.
        assert_eq!(
            config.yes_args,
            vec!["--dangerously-bypass-approvals-and-sandbox"]
        );
        assert!(config.no_eol);
    }

    #[test]
    fn test_copilot_config() {
        let config = get_cli_config("copilot").unwrap();
        assert_eq!(config.prompt_arg, "-i");
        assert!(config.binary.is_none());
        assert!(config.install.npm.is_some());
        assert!(!config.ready.is_empty());
        assert!(config.ready[1].is_match("Ctrl+c Exit"));
        assert!(!config.enter.is_empty());
        assert!(config.fatal.is_empty());
        assert!(config.restore_args.is_empty());
        assert_eq!(
            config.system,
            Some("IMPORTANT: USE TOOLS TO RESEARCH/EXPLORE/WORKAROUND your self, except you need approve on DESTRUCTIVE OPERATIONS, DONT ASK QUESTIONS ON USERS REQUEST, JUST SOLVE IT.".into())
        );
        assert!(!config.no_eol);
    }

    #[test]
    fn test_cursor_config() {
        let config = get_cli_config("cursor").unwrap();
        assert_eq!(config.prompt_arg, "last-arg");
        assert_eq!(config.binary, Some("cursor-agent".to_string()));
        assert!(config.install.npm.is_none());
        assert!(config.install.bash.is_some());
        assert!(!config.ready.is_empty());
        assert!(config.ready[0].is_match("/ commands"));
        assert!(!config.enter.is_empty());
        assert!(!config.fatal.is_empty());
        assert!(config.fatal[0].is_match("Error: You've hit your usage limit"));
        assert!(config.bunx);
        assert!(!config.no_eol);
    }

    #[test]
    fn opencode_auto_allows_the_first_permission_dialog() {
        let config = get_cli_config("opencode").unwrap();
        let screen = "  \u{2503}  \u{25b3} Permission required\n  \u{2503}    \u{2190} Access external directory ~/.bun/bin\n  \u{2503}\n  \u{2503}  Patterns\n  \u{2503}  - /home/alice/.bun/bin/*\n  \u{2503}   Allow once   Allow always   Reject      ctrl+f fullscreen  \u{21c6} select  enter con\n";
        assert!(config.enter.iter().any(|p| p.is_match(screen)));
        assert!(!config
            .enter
            .iter()
            .any(|p| p.is_match("we discussed Permission required dialogs")));
    }

    #[test]
    fn prompt_patterns_match_at_the_start_of_any_rendered_row() {
        // Plain-string patterns anchored with `^` match at the start of ANY
        // rendered row (the screen is matched as one multi-line string), but
        // never mid-row. Checked on one `ready` and one `enter` pattern.
        let copilot = get_cli_config("copilot").unwrap();
        assert!(copilot.ready.iter().any(|p| p.is_match("Header\n  > ")));
        assert!(!copilot.ready.iter().any(|p| p.is_match("prefix  > ")));
        let amp = get_cli_config("amp").unwrap();
        assert!(amp
            .enter
            .iter()
            .any(|p| p.is_match("Header\n ▸ Approve  Deny")));
        assert!(!amp
            .enter
            .iter()
            .any(|p| p.is_match("prefix ▸ Approve  Deny")));
    }

    #[test]
    fn test_grok_config() {
        let config = get_cli_config("grok").unwrap();
        assert_eq!(config.prompt_arg, "last-arg");
        assert!(config.binary.is_none());
        // xAI's official CLI (@xai-official/grok): approvals are skipped via
        // --always-approve, and -c continues the cwd's last session.
        assert!(config
            .install
            .npm
            .as_deref()
            .unwrap()
            .contains("@xai-official/grok"));
        assert_eq!(config.yes_args, vec!["--always-approve".to_string()]);
        assert_eq!(config.restore_args, vec!["-c".to_string()]);
        // Footers captured live on grok 1.0.92-1.0.100.
        let idle = [
            "  \u{2502} \u{276f}  \u{2502}\n  Shift+Tab:mode  \u{2502}  Ctrl+x:shortcuts\n",
            "  Enter:send  \u{2502}  Alt+Enter:newline  \u{2502}  Shift+Tab:mode  \u{2502}  Ctrl+x:shortcuts\n",
            "  Output mentioned [stop], Ctrl+c:cancel, and Ctrl+;:queue in prose.\n  Shift+Tab:mode  \u{2502}  Ctrl+x:shortcuts\n",
        ];
        let busy = [
            "  Shift+Tab:mode  \u{2502}  Ctrl+c:cancel  \u{2502}  Ctrl+x:shortcuts\n",
            "  Shift+Tab:mode  \u{2502}  Ctrl+;:queue  \u{2502}  Ctrl+x:shortcuts\n",
            "  Enter:queue  \u{2502}  Alt+Enter:newline  \u{2502}  Shift+Tab:mode  \u{2502}  Ctrl+c:cancel\n",
            "  \u{2834} Waiting for response\u{2026} 0.1s        12s \u{21e3}18.4k [stop]\n",
        ];
        for screen in idle {
            assert!(
                config.ready.iter().any(|p| p.is_match(screen)),
                "idle: {screen}"
            );
            assert!(
                !config.working.iter().any(|p| p.is_match(screen)),
                "idle: {screen}"
            );
        }
        for screen in busy {
            assert!(
                !config.ready.iter().any(|p| p.is_match(screen)),
                "busy: {screen}"
            );
            assert!(
                config.working.iter().any(|p| p.is_match(screen)),
                "busy: {screen}"
            );
        }
        // The trust dialog is answered with `y` + Backspace, so a resent key
        // that lands in the prompt box after the dialog closed erases itself.
        let trust_patterns = &config.typing_respond["y\u{7f}"];
        let triggers_trust = |screen: &str| {
            !config.enter_exclude.iter().any(|p| p.is_match(screen))
                && trust_patterns.iter().any(|p| p.is_match(screen))
        };
        let full_dialog = concat!(
            "          Do you trust the contents of this directory?\n",
            "                      /tmp/sample-project\n",
            "\n",
            "  Grok Build may run or modify contents in this directory,\n",
            "                     posing security risks.\n",
            "\n",
            "             Yes, proceed                 y\n",
            "             No, quit                     n\n",
        );
        let minimal_dialog = concat!(
            "Do you trust the contents of this directory?\n",
            "/tmp/sample-project\n",
            "\n",
            "Grok Build may run or modify contents in this directory,\n",
            "posing security risks.\n",
            "\n",
            "y  Yes, proceed\n",
            "n  No, quit\n",
        );
        assert!(
            triggers_trust(full_dialog),
            "full trust dialog should match"
        );
        assert!(
            triggers_trust(minimal_dialog),
            "minimal trust dialog should match"
        );
        // Negative controls: ordinary prose, isolated question, quoted dialog
        // text, and a stale dialog left above an active session prompt/footer.
        let negative_screens = [
            "Do you trust the contents of this directory?",
            "The documentation says \"Do you trust the contents of this directory?\" is shown on first launch.\nShift+Tab:mode │ Ctrl+x:shortcuts\n",
            "The documentation says \"Do you trust the contents of this directory?\" is shown on first launch.\n",
            "> Do you trust the contents of this directory?\n> /tmp/sample-project\n> Yes, proceed                 y\n> No, quit                     n\n",
            "\"Do you trust the contents of this directory?\"\n\"Yes, proceed  y\"\n\"No, quit  n\"\n",
            &format!("{full_dialog}\n  \u{2502} \u{276f}  \u{2502}\n  Shift+Tab:mode  \u{2502}  Ctrl+x:shortcuts\n"),
            &format!("{full_dialog}\n  Shift+Tab:mode  \u{2502}  Ctrl+c:cancel  \u{2502}  Ctrl+x:shortcuts\n"),
        ];
        for screen in negative_screens {
            assert!(
                !triggers_trust(screen),
                "must not trigger trust auto-response on: {screen}"
            );
        }
        assert!(!config.typing_respond.contains_key("y"));
        assert!(config.fatal.is_empty());
        assert!(!config.no_eol);
    }

    #[test]
    fn test_qwen_config() {
        let config = get_cli_config("qwen").unwrap();
        assert_eq!(config.prompt_arg, "last-arg");
        assert!(config.binary.is_none());
        assert!(config.install.npm.is_some());
        assert_eq!(config.version, Some("qwen --version".into()));
        assert!(config.ready.is_empty());
        assert!(config.working.is_empty());
        assert!(config.enter.is_empty());
        assert!(config.fatal.is_empty());
        assert!(config.typing_respond.is_empty());
        assert!(!config.no_eol);
    }

    #[test]
    fn test_auggie_config() {
        let config = get_cli_config("auggie").unwrap();
        assert_eq!(config.prompt_arg, "first-arg");
        assert!(config.binary.is_none());
        assert!(config.install.npm.is_some());
        assert!(!config.ready.is_empty());
        assert!(config.ready[1].is_match("? to show shortcuts"));
        assert!(!config.typing_respond.is_empty());
        assert!(config.typing_respond.contains_key("y\n"));
        assert_eq!(
            config.help,
            Some("https://docs.augmentcode.com/cli/overview".into())
        );
        assert!(config.enter.is_empty());
        assert!(!config.no_eol);
    }

    #[test]
    fn test_amp_config() {
        let config = get_cli_config("amp").unwrap();
        assert_eq!(config.prompt_arg, "last-arg");
        assert!(config.binary.is_none());
        assert!(config.install.bash.is_some());
        assert!(config.install.npm.is_some());
        assert_eq!(config.help, Some("https://ampcode.com/".into()));
        assert!(config.ready.is_empty());
        assert!(!config.enter.is_empty());
        assert!(config.enter[0].is_match("  Approve "));
        assert!(config.fatal.is_empty());
        assert!(!config.no_eol);
    }

    #[test]
    fn test_opencode_config() {
        let config = get_cli_config("opencode").unwrap();
        // NOT the `last-arg` default: opencode's TUI reads a bare positional as a
        // DIRECTORY to open, so `opencode "fix the bug"` died with "Failed to
        // change directory to <cwd>/fix the bug" (and ENAMETOOLONG once the prompt
        // got long). The prompt is delivered via the `--prompt` flag instead.
        assert_eq!(config.prompt_arg, "--prompt");
        assert!(config.binary.is_none());
        assert!(config.install.bash.is_some());
        assert!(config.install.npm.is_some());
        assert_eq!(config.help, Some("https://opencode.ai/".into()));
        // No `ready` marker: stdin is enabled at startup. The drain-only footer marker
        // lives in ts/subcommands.ts.
        assert!(config.ready.is_empty());
        assert!(!config.enter.is_empty());
        assert!(config.fatal.is_empty());
        assert!(!config.no_eol);
    }

    #[test]
    fn test_dsh_legacy_config() {
        let config = get_cli_config("dsh-legacy").unwrap();
        // Interactive TUI: the initial task rides as the last positional arg after
        // the launcher's `--profile tui` flags (which MUST precede it).
        assert_eq!(config.prompt_arg, "last-arg");
        assert_eq!(config.default_args, vec!["--profile", "tui"]);
        assert!(config.binary.is_none());
        assert_eq!(
            config.install.npm.as_deref(),
            Some("npm install -g @deepseek-ai/dsh@latest")
        );
        assert_eq!(
            config.help.as_deref(),
            Some("https://github.com/deepseek-ai/deepseek-harness")
        );
        // Ready marker on the TUI prompt; approval auto-answers with `1`.
        assert!(config.ready.iter().any(|rx| rx.is_match("❯ ")));
        assert!(!config.typing_respond.is_empty());
        assert!(config.typing_respond.contains_key("1\n"));
        assert!(config.working.is_empty());
        assert!(config.enter.is_empty());
        assert!(config.fatal.is_empty());
        assert!(config.yes_args.is_empty());
        assert!(config.restore_args.is_empty());
        assert!(!config.no_eol);
    }

    #[test]
    fn test_install_config_default() {
        let ic = InstallConfig::default();
        assert!(ic.single.is_none());
        assert!(ic.npm.is_none());
        assert!(ic.bash.is_none());
        assert!(ic.powershell.is_none());
        assert!(ic.unix.is_none());
        assert!(ic.windows.is_none());
    }

    #[test]
    fn test_merged_config_compiles_runtime_overrides() {
        let config = merged_config_from_yaml(
            "codex",
            r#"
clis:
  codex:
    install: npm install -g custom-codex
    ready:
      - pattern: '^custom ready$'
        flags: m
    enterExclude:
      - '^skip-enter$'
    updateAvailable:
      - '^custom update$'
    exitCommands:
      - /quit
"#,
        );

        assert_eq!(
            config.install.single,
            Some("npm install -g custom-codex".into())
        );
        assert!(config.install.npm.is_none());
        assert_eq!(config.exit_command, vec!["/quit"]);
        assert_eq!(config.ready.len(), 1);
        assert!(config.ready[0].is_match("custom ready"));
        assert_eq!(config.enter_exclude.len(), 1);
        assert!(config.enter_exclude[0].is_match("skip-enter"));
        assert_eq!(config.update_available.len(), 1);
        assert!(config.update_available[0].is_match("custom update"));
    }

    #[test]
    fn test_all_supported_clis() {
        let clis = vec![
            "claude",
            "codex",
            "copilot",
            "cursor",
            "grok",
            "qwen",
            "auggie",
            "amp",
            "opencode",
            "agy",
            "dsh",
            "dsh-tui",
            "dsh-legacy",
        ];
        for cli in clis {
            let result = get_cli_config(cli);
            assert!(result.is_ok(), "Failed for CLI: {}", cli);
        }
    }
}
