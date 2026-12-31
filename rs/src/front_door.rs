//! The native front door of the npm command `ay`: the pure part.
//!
//! When this binary is the command `ay` (see `front_door_os::role`), it
//! decides at the top of `main()` whether it answers itself (the version
//! line), starts the agent in its own process (a plain agent start inside a
//! strict set), or hands the command line back, unchanged, to the package's
//! JavaScript entry `dist/agent-yes.js`. The rules are those of
//! docs/front-door.md, one for one, in the same order, with the same reason
//! codes. `ts/frontDoor/reference.ts` is the same function in TypeScript, tied
//! to the launcher's own code, and tests/fixtures/front-door/decisions.jsonl
//! holds its decisions, which `tests::fixture` below requires this file to
//! reproduce, every one.
//!
//! This file reads nothing by itself and writes nothing: `decide` asks every
//! question about the process, the files and the terminal through `Probes`,
//! which `front_door_os.rs` answers for real. The predicates behind those
//! probes that need no file system (sections 3.8 and 6 of docs/front-door.md)
//! are here too, over injected inputs, and tests::probes checks them against
//! tests/fixtures/front-door/probes.json.
//!
//! The literal arrays below are read as text by ts/frontDoor/reference.spec.ts,
//! which requires them equal to the reference's tables: keep each in the form
//! `pub const NAME: &[&str] = &[ ... ];`, one string per element, and no quote
//! character in a comment inside one.

use std::ffi::OsString;

use crate::supported_clis::SUPPORTED_CLIS;

/// npm command -> JavaScript entry, relative to the package root. Phase 1: one row.
pub const COMMANDS: &[(&str, &str)] = &[("ay", "dist/agent-yes.js")];
/// The file name of this binary in the platform package: the value of
/// `rustify.bins.ay` in package.json and NATIVE_RUNNER in ts/rustBinary.ts.
pub const RUNNER_FILE: &str = "agent-yes-native";
/// The only package this binary is a command of.
pub const PACKAGE_NAME: &str = "agent-yes";

/// T6: the agent-yes option names and aliases the JavaScript defines
/// (ts/parseCliArgs.ts), each with its hyphens removed and in lower case.
pub const KNOWN_FLAG_NAMES: &[&str] = &[
    "profile",
    "robust",
    "r",
    "attach",
    "foreground",
    "prompt",
    "p",
    "timeout",
    "t",
    "idletimeout",
    "exitonidle",
    "e",
    "idle",
    "i",
    "idleaction",
    "ia",
    "continue",
    "c",
    "stdpush",
    "ipc",
    "fifo",
    "yes",
    "y",
    "version",
    "v",
    "worktree",
    "stream",
    "detach",
    "logfile",
    "verbose",
    "useskills",
    "swarmhint",
    "queue",
    "install",
    "appendprompt",
    "auto",
    "tray",
    "rust",
    "swarm",
    "experimentalswarm",
    "swarmtopic",
    "swarmlisten",
    "swarmbootstrap",
    "cli",
    "help",
];

/// T5: the PRE forms, the only tokens allowed before the CLI name, in the
/// order of docs/front-door.md. A token that ends in `=` is the joined form
/// (`--timeout=V`) and matches as a prefix; `pre_form` gives each its option
/// id and how its value is written.
pub const PRE_TOKENS: &[&str] = &[
    "--timeout",
    "--timeout=",
    "-t",
    "--idle-timeout",
    "--idle-timeout=",
    "--idle-action",
    "--idle-action=",
    "--robust",
    "--robust=",
    "-r",
    "--continue",
    "-c",
    "--auto",
    "--auto=",
    "--install",
    "--queue",
    "--use-skills",
    "--yes",
    "-y",
    "--stream",
    "--prompt",
    "--prompt=",
    "-p",
];

/// T4: tokens that act wherever they stand, also after `--`. One that ends
/// in `=` is a prefix.
pub const ANYWHERE_TOKENS: &[&str] = &[
    "--version",
    "-v",
    "--rust",
    "--rust=",
    "--swarm",
    "--swarm=",
    "--cli",
    "--cli=",
];

/// Arguments to a CLI that ask for its help or version and exit (S6): such a
/// start always runs in the foreground. CLI_INFO_FLAGS of ts/forkNested.ts.
pub const CLI_INFO_FLAGS: &[&str] = &["-h", "--help", "-v", "-V", "--version"];

/// T7: the modes whose `.env.M` and `.env.M.local` bun loads from the working
/// directory, beside `.env`, `.env.local` and the mode NODE_ENV names.
pub const ENV_FILE_MODES: &[&str] = &["development", "production", "test"];

/// T8: prefixes of variables that steer bun itself (BUN_INSTALL and NODE_ENV
/// excepted).
pub const BUN_ENV_PREFIXES: &[&str] = &["BUN_", "NODE_", "MIMALLOC_", "ICU_"];

/// T9: config keys that hold patterns (ts/configShared.ts compiles each with
/// new RegExp, which can throw).
pub const PATTERN_KEYS: &[&str] = &[
    "ready",
    "fatal",
    "working",
    "enter",
    "enterExclude",
    "typingRespond",
    "restartWithoutContinueArg",
    "updateAvailable",
    "autoRetry",
    "needsInput",
    "scrolledUp",
    "resumeCommand",
];

/// The kinds of stdout under which tests/fixtures/front-door/banner.json
/// measured the JavaScript's banner line, per system (rule SB1): every cell
/// there measured it on every run, so a native start writes the line itself.
/// A system or a kind that is not named here was not measured, and the start
/// is handed back. `tests::banner_cells` requires this to be what banner.json
/// says (the binary does not read the file: the macOS builds are made from
/// `rs/` alone).
pub const BANNER_MEASURED: &[(&str, &[&str])] = &[
    ("darwin", &["fifo", "socket", "terminal"]),
    ("linux", &["fifo", "socket", "terminal"]),
];

/// The level of the banner line as winston colours it in every measured cell.
pub const BANNER_LEVEL: &str = "\x1b[32minfo\x1b[39m";

// ---------------------------------------------------------------------------
// What the probes answer
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Linux,
    Darwin,
    Win32,
}

impl Platform {
    pub fn current() -> Platform {
        if cfg!(windows) {
            Platform::Win32
        } else if cfg!(target_os = "macos") {
            Platform::Darwin
        } else {
            Platform::Linux
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Platform::Linux => "linux",
            Platform::Darwin => "darwin",
            Platform::Win32 => "win32",
        }
    }
}

/// Rule G3: whether the package is this binary's own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Pkg {
    Ok,
    Unreadable,
    Name,
    Version,
    Unmapped,
    Git,
    Path,
}

/// Rule G5: what bun itself would do at start (B1 to B4).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BunStart {
    Bunfig,
    GlobalBunfig,
    Env,
    ConfigFile,
}

/// The files of table T7 in the working directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnvFiles {
    None,
    Present,
    /// One of them names PNPM_HOME or BUN_INSTALL_GLOBAL_DIR, or cannot be read.
    InstallVars,
}

/// Rule S7.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpawnGate {
    Off,
    Configured,
    AyHomeEmpty,
}

/// Section 6: what the JavaScript's update check would do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Update {
    NoOp,
    CheckDue,
    InstallDue,
}

/// Steps 1 and 2 of the config probe (rule S10).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigVerdict {
    LegacyTs,
    Unreadable,
    Shape,
    Schema,
    ExtraCli,
    Patterns,
}

/// What kind of file stdout is (rule SB1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StdoutKind {
    Terminal,
    #[cfg_attr(not(any(unix, test)), expect(dead_code))]
    Fifo,
    #[cfg_attr(not(any(unix, test)), expect(dead_code))]
    Socket,
    Other,
}

impl StdoutKind {
    pub fn name(self) -> &'static str {
        match self {
            StdoutKind::Terminal => "terminal",
            StdoutKind::Fifo => "fifo",
            StdoutKind::Socket => "socket",
            StdoutKind::Other => "other",
        }
    }
}

/// Everything `decide` may ask about the environment, the files and the
/// terminal: one method per field of the `Probes` object of
/// ts/frontDoor/reference.ts, with the same meaning. `decide` asks a probe
/// only when a rule needs it, in the order of the rules.
pub trait Probes {
    fn platform(&self) -> Platform;
    /// G1: AGENT_YES_NO_NATIVE is set, to any value.
    fn kill_switch(&self) -> bool;
    /// G2: the home directory as the JavaScript sees it is known.
    fn home_known(&self) -> bool;
    fn pkg(&self) -> Pkg;
    /// The version of `<root>/package.json`.
    fn version(&self) -> String;
    /// `release` or `debug`.
    fn build(&self) -> String;
    fn cwd_gone(&self) -> bool;
    fn bun_start(&self) -> Option<BunStart>;
    /// G6: every name and value of the environment is UTF-8.
    fn env_utf8(&self) -> bool;
    fn env_files(&self) -> EnvFiles;
    fn install_label(&self) -> String;
    fn no_exec(&self) -> bool;
    fn verbose_env(&self) -> bool;
    fn debug_env(&self) -> bool;
    fn tray_env(&self) -> bool;
    fn dyld_env(&self) -> bool;
    fn attach_env(&self) -> bool;
    fn stdout_tty(&self) -> bool;
    fn spawn_gate(&self) -> SpawnGate;
    fn updated_env(&self) -> bool;
    fn update(&self) -> Update;
    /// S9: `<home>/.agent-yes` is a directory.
    fn home_dir(&self) -> bool;
    /// S9a: the marker of the one-time migration exists.
    fn migrated(&self) -> bool;
    fn config(&self) -> Option<ConfigVerdict>;
    /// The CLIs whose configured defaultArgs name --output-format (step 3).
    fn config_stream_clis(&self) -> Vec<String>;
    fn exe_dir_config(&self) -> bool;
    fn cwd_occupied(&self) -> bool;
    /// AGENT_YES_PID unset and a live registered agent is an ancestor of this process.
    fn parent_inferable(&self) -> bool;
    /// S6: the CLI's binary (its config's `binary`, else its name) is on PATH.
    fn cli_found(&self, cli: &str) -> bool;
    fn stdout_kind(&self) -> StdoutKind;
    /// FORCE_COLOR or NO_COLOR set, or TERM unset or `dumb`.
    fn colour_env(&self) -> bool;
}

// ---------------------------------------------------------------------------
// The outcomes
// ---------------------------------------------------------------------------

/// Why a command line was handed back. The text form (`code`) is the reason
/// code of docs/front-door.md, which the fixture and the trace line carry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    ArgsNotUtf8,
    KillSwitch,
    HomeUnknown,
    Package(Pkg),
    CwdGone,
    Bun(BunStart),
    EnvNotUtf8,
    EnvFileInstallVars,
    Subcommand,
    TokenAnywhere,
    CwdFlag,
    TrailingHelp,
    GrammarPre,
    GrammarPreValueCli,
    GrammarTimeoutValue,
    GrammarDuplicate,
    GrammarNoCli,
    GrammarKnownFlag,
    Windows,
    NoExec,
    VerboseEnv,
    DebugEnv,
    TrayAuto,
    DyldEnv,
    EnvFiles,
    NestedBackground,
    SpawnGate,
    AyHomeEmpty,
    PostUpdate,
    UpdateCheckDue,
    UpdateInstallDue,
    HomeDirMissing,
    MigrationDue,
    Config(ConfigVerdict),
    #[allow(dead_code)]
    ConfigStreamArgs,
    ExeDirConfig,
    CwdOccupied,
    ParentInferable,
    BannerStdout,
    BannerColour,
    /// Rust only (3.7): the runner's parser refuses the vector.
    RunnerUsage,
    /// Rust only (8.1): the front door panicked.
    FrontDoorPanic,
}

impl Reason {
    pub fn code(self) -> &'static str {
        match self {
            Reason::ArgsNotUtf8 => "args-not-utf8",
            Reason::KillSwitch => "kill-switch",
            Reason::HomeUnknown => "home-unknown",
            // Pkg::Ok never hands back; it is named for completeness.
            Reason::Package(Pkg::Ok) => "package-ok",
            Reason::Package(Pkg::Unreadable) => "package-unreadable",
            Reason::Package(Pkg::Name) => "package-name",
            Reason::Package(Pkg::Version) => "package-version",
            Reason::Package(Pkg::Unmapped) => "package-unmapped",
            Reason::Package(Pkg::Git) => "package-git",
            Reason::Package(Pkg::Path) => "package-path",
            Reason::CwdGone => "cwd-gone",
            Reason::Bun(BunStart::Bunfig) => "bun-bunfig",
            Reason::Bun(BunStart::GlobalBunfig) => "bun-global-bunfig",
            Reason::Bun(BunStart::Env) => "bun-env",
            Reason::Bun(BunStart::ConfigFile) => "bun-config-file",
            Reason::EnvNotUtf8 => "env-not-utf8",
            Reason::EnvFileInstallVars => "env-file-install-vars",
            Reason::Subcommand => "subcommand",
            Reason::TokenAnywhere => "token-anywhere",
            Reason::CwdFlag => "cwd-flag",
            Reason::TrailingHelp => "trailing-help",
            Reason::GrammarPre => "grammar-pre",
            Reason::GrammarPreValueCli => "grammar-pre-value-cli",
            Reason::GrammarTimeoutValue => "grammar-timeout-value",
            Reason::GrammarDuplicate => "grammar-duplicate",
            Reason::GrammarNoCli => "grammar-no-cli",
            Reason::GrammarKnownFlag => "grammar-known-flag",
            Reason::Windows => "windows",
            Reason::NoExec => "no-exec",
            Reason::VerboseEnv => "verbose-env",
            Reason::DebugEnv => "debug-env",
            Reason::TrayAuto => "tray-auto",
            Reason::DyldEnv => "dyld-env",
            Reason::EnvFiles => "env-files",
            Reason::NestedBackground => "nested-background",
            Reason::SpawnGate => "spawn-gate",
            Reason::AyHomeEmpty => "ay-home-empty",
            Reason::PostUpdate => "post-update",
            Reason::UpdateCheckDue => "update-check-due",
            Reason::UpdateInstallDue => "update-install-due",
            Reason::HomeDirMissing => "home-dir-missing",
            Reason::MigrationDue => "migration-due",
            Reason::Config(ConfigVerdict::LegacyTs) => "config-legacy-ts",
            Reason::Config(ConfigVerdict::Unreadable) => "config-unreadable",
            Reason::Config(ConfigVerdict::Shape) => "config-shape",
            Reason::Config(ConfigVerdict::Schema) => "config-schema",
            Reason::Config(ConfigVerdict::ExtraCli) => "config-extra-cli",
            Reason::Config(ConfigVerdict::Patterns) => "config-patterns",
            Reason::ConfigStreamArgs => "config-stream-args",
            Reason::ExeDirConfig => "exe-dir-config",
            Reason::CwdOccupied => "cwd-occupied",
            Reason::ParentInferable => "parent-inferable",
            Reason::BannerStdout => "banner-stdout",
            Reason::BannerColour => "banner-colour",
            Reason::RunnerUsage => "runner-usage",
            Reason::FrontDoorPanic => "front-door-panic",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// Print this text on stdout and exit 0.
    Answer(String),
    /// Run the runner in this process with exactly these arguments.
    Native(Vec<String>),
    /// Start dist/agent-yes.js with the unchanged arguments.
    HandBack(Reason),
}

// ---------------------------------------------------------------------------
// decide
// ---------------------------------------------------------------------------

/// How the value of a PRE form is written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ValueKind {
    /// `--x V`
    Separate,
    /// `--x=V`
    Joined,
    /// a flag without a value
    None,
}

/// The option id of a token of PRE_TOKENS (table T5).
fn pre_id(token: &str) -> &'static str {
    match token.trim_end_matches('=') {
        "--timeout" | "-t" | "--idle-timeout" => "timeout",
        "--idle-action" => "idle-action",
        "--robust" | "-r" => "robust",
        "--continue" | "-c" => "continue",
        "--auto" => "auto",
        "--install" => "install",
        "--queue" => "queue",
        "--use-skills" => "use-skills",
        "--yes" | "-y" => "yes",
        "--stream" => "stream",
        "--prompt" | "-p" => "prompt",
        other => unreachable!("{other} is not a PRE form"),
    }
}

fn pre_kind(token: &str) -> ValueKind {
    if token.ends_with('=') {
        ValueKind::Joined
    } else if matches!(
        token,
        "--continue"
            | "-c"
            | "--install"
            | "--queue"
            | "--use-skills"
            | "--yes"
            | "-y"
            | "--stream"
    ) {
        ValueKind::None
    } else {
        ValueKind::Separate
    }
}

/// The PRE form `token` is: its option id, how its value is written, and the
/// value when it is written with `=`.
fn pre_form(token: &str) -> Option<(&'static str, ValueKind, Option<&str>)> {
    for form in PRE_TOKENS {
        let kind = pre_kind(form);
        if kind == ValueKind::Joined {
            if let Some(value) = token.strip_prefix(form) {
                return Some((pre_id(form), kind, Some(value)));
            }
        } else if token == *form {
            return Some((pre_id(form), kind, None));
        }
    }
    None
}

/// A flag name as table T6 holds it: hyphens removed, ASCII lower case.
pub fn normalize_flag_name(name: &str) -> String {
    name.chars()
        .filter(|c| *c != '-')
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

/// A token is *known* (T6) when it names an agent-yes option in any spelling.
pub fn is_known_flag(token: &str) -> bool {
    let Some(name) = token.strip_prefix("--") else {
        return false;
    };
    if name.is_empty() {
        return false;
    }
    let name = name.split('=').next().unwrap_or(name);
    let name = name.strip_prefix("no-").unwrap_or(name);
    KNOWN_FLAG_NAMES.contains(&normalize_flag_name(name).as_str())
}

/// Whether `token` is a token of T4 other than the version tokens.
fn acts_anywhere(token: &str) -> bool {
    ANYWHERE_TOKENS
        .iter()
        .filter(|t| **t != "--version" && **t != "-v")
        .any(|t| {
            if t.ends_with('=') {
                token.starts_with(t)
            } else {
                token == *t
            }
        })
}

fn has_line_end(value: &str) -> bool {
    value.contains(['\n', '\r', '\u{2028}', '\u{2029}'])
}

/// P1 to P6: the CLI's index when `args` is a plain start, else the reason it is not.
fn grammar(args: &[String], clis: &[&str]) -> Result<usize, Reason> {
    let dash = args.iter().position(|a| a == "--").unwrap_or(args.len());
    let mut seen: Vec<&str> = Vec::new();
    let mut i = 0;
    while let Some(token) = args.get(i) {
        let Some((id, kind, joined)) = pre_form(token) else {
            break;
        };
        let mut take = 1;
        let value: Option<&str> = match kind {
            ValueKind::Separate => {
                // P1: a separate value must exist and must not start with `-`.
                match args.get(i + 1) {
                    Some(v) if !v.starts_with('-') => {
                        take = 2;
                        Some(v.as_str())
                    }
                    _ => return Err(Reason::GrammarPre),
                }
            }
            ValueKind::Joined => joined,
            ValueKind::None => None,
        };
        if let Some(value) = value {
            // P1: the rules of robust and auto.
            if id == "robust" && value != "true" && value != "false" {
                return Err(Reason::GrammarPre);
            }
            if id == "auto" && value != "yes" && value != "no" {
                return Err(Reason::GrammarPre);
            }
            // P2: a separate value that is a CLI name.
            if kind == ValueKind::Separate && clis.contains(&value) {
                return Err(Reason::GrammarPreValueCli);
            }
            // P3: a timeout value with a line end.
            if id == "timeout" && has_line_end(value) {
                return Err(Reason::GrammarTimeoutValue);
            }
        }
        // P4: one option id once.
        if seen.contains(&id) {
            return Err(Reason::GrammarDuplicate);
        }
        seen.push(id);
        i += take;
    }
    // P5: the CLI name.
    match args.get(i) {
        Some(cli) if i < dash && clis.contains(&cli.as_str()) => {}
        _ => return Err(Reason::GrammarNoCli),
    }
    // P6: no known flag between the CLI name and `--`.
    if args[i + 1..dash].iter().any(|a| is_known_flag(a)) {
        return Err(Reason::GrammarKnownFlag);
    }
    Ok(i)
}

/// G2 to G6, in order.
fn guards(p: &dyn Probes) -> Option<Reason> {
    if !p.home_known() {
        return Some(Reason::HomeUnknown);
    }
    let pkg = p.pkg();
    if pkg != Pkg::Ok {
        return Some(Reason::Package(pkg));
    }
    if p.cwd_gone() {
        return Some(Reason::CwdGone);
    }
    if let Some(bun) = p.bun_start() {
        return Some(Reason::Bun(bun));
    }
    if !p.env_utf8() {
        return Some(Reason::EnvNotUtf8);
    }
    None
}

/// The native version line (section 5).
pub fn version_line(p: &dyn Probes) -> String {
    format!(
        "agent-yes v{} ({}) rust ({})\n",
        p.version(),
        p.install_label(),
        p.build()
    )
}

/// The banner line the JavaScript prints before it becomes the runner
/// (docs/front-door.md, "What was measured"), for a native start to print in
/// its place. `time` is the local time as `YYYY-MM-DD HH:mm:ss`.
pub fn banner_line(time: &str, version: &str, label: &str) -> String {
    format!("{time} [{BANNER_LEVEL}]: agent-yes v{version} ({label})\n")
}

/// Whether banner.json measured this kind of stdout on this system (SB1).
fn banner_measured(platform: Platform, kind: StdoutKind) -> bool {
    BANNER_MEASURED
        .iter()
        .any(|(system, kinds)| *system == platform.name() && kinds.contains(&kind.name()))
}

/// Whether a positional token looks like a static remote spec (`http://`,
/// `https://`, `webrtc://`, `token@host`, or `host:kw`).
fn looks_like_remote_token(token: &str) -> bool {
    token.starts_with("http://")
        || token.starts_with("https://")
        || token.starts_with("webrtc://")
        || token.contains('@')
        || token.contains(':')
}

/// Return the first positional argument in `rest`, skipping flags and values
/// of known value-taking flags.
fn first_positional<'a>(rest: &'a [String], value_flags: &[&str]) -> Option<&'a str> {
    let mut i = 0;
    while i < rest.len() {
        let a = rest[i].as_str();
        if a == "--" {
            return rest.get(i + 1).map(String::as_str);
        }
        if value_flags.contains(&a) {
            i += 2;
            continue;
        }
        if !a.starts_with('-') {
            return Some(a);
        }
        i += 1;
    }
    None
}

/// The options of `cat`, `read`, `tail` and `head` that take a value.
const READ_VALUES: [&str; 11] = [
    "-n",
    "--last",
    "--head",
    "--range",
    "--before-line",
    "--limit",
    "--cwd",
    "--until",
    "--fail-on",
    "--count",
    "--timeout",
];

/// Whether `args` is a subcommand invocation handled natively by Rust.
///
/// Mirrors `isNativeSubcommand` in `ts/frontDoor/reference.ts`:
/// - `help`, `hist`/`history`, `usage`, `reap`, `whoami`, `kill`: always native.
/// - Tier 1 read-only local subcommands (`ls`/`list`, `ps`, `status`,
///   `cat`/`read`/`tail`/`head`, `result`, `note`) and Tier 1 control/messaging
///   local subcommands (`stop`, `exit`, `restart`, `msgs`, `key`, `submit`,
///   `send`): native unless static remote, streaming, or unported flags/specs
///   are present; `status` and `result` also wait and watch, and `ls` shows the
///   last answer of each remote. The name of a remote (from `remotes.yaml`),
///   interactive TTY pickers, or complex delivery/composer flows still hand back
///   cleanly via `CliOutcome::HandBack`.
pub fn is_native_subcommand(args: &[String]) -> bool {
    let Some(cmd) = args.first().map(String::as_str) else {
        return false;
    };
    let rest = &args[1..];
    match cmd {
        "help" | "hist" | "history" | "notify" | "todo" | "usage" | "reap" | "whoami" | "kill"
        | "mod" => true,
        // The daemon itself is JavaScript.
        "notifyd" => !rest.first().is_some_and(|a| a == "run" || a == "once"),
        "ls" | "list" => !rest.iter().any(|a| {
            matches!(
                a.as_str(),
                "--hosts"
                    | "--all-hosts"
                    | "--waitFor"
                    | "--wait-for"
                    | "--remote"
                    | "--versions"
                    | "--timeout"
                    | "--grace"
            ) || a.starts_with("--waitFor=")
                || a.starts_with("--wait-for=")
                || a.starts_with("--remote=")
                || a.starts_with("--timeout=")
                || a.starts_with("--grace=")
                || (!a.starts_with('-') && looks_like_remote_token(a))
        }),
        "ps" => !rest
            .iter()
            .any(|a| matches!(a.as_str(), "--procs" | "--remote") || a.starts_with("--remote=")),
        "cat" | "read" | "tail" | "head" => {
            !rest.iter().any(|a| {
                matches!(a.as_str(), "--regex" | "--reconnect-timeout" | "--remote")
                    || a.starts_with("--reconnect-timeout=")
                    || a.starts_with("--remote=")
            }) && !first_positional(rest, &READ_VALUES).is_some_and(looks_like_remote_token)
        }
        "result" if rest.first().is_some_and(|a| a == "set") => true,
        "status" | "result" | "note" => !rest.iter().any(|a| {
            a == "--remote"
                || a.starts_with("--remote=")
                || (!a.starts_with('-') && looks_like_remote_token(a))
        }),
        "stop" => {
            !rest
                .iter()
                .any(|a| a == "--remote" || a.starts_with("--remote="))
                && !first_positional(rest, &["--method", "--cwd"])
                    .is_some_and(looks_like_remote_token)
        }
        "exit" => {
            !rest
                .iter()
                .any(|a| a == "--remote" || a.starts_with("--remote="))
                && !first_positional(rest, &["--cwd"]).is_some_and(looks_like_remote_token)
        }
        "msgs" => {
            !rest
                .iter()
                .any(|a| a == "--remote" || a.starts_with("--remote="))
                && !first_positional(rest, &["-n", "--n", "--cwd"])
                    .is_some_and(looks_like_remote_token)
        }
        "key" | "select" => {
            !rest
                .iter()
                .any(|a| a == "--remote" || a.starts_with("--remote="))
                && !first_positional(rest, &["--pace", "--timeout", "--cwd"])
                    .is_some_and(looks_like_remote_token)
        }
        "restart" => {
            !rest
                .iter()
                .any(|a| a == "--remote" || a.starts_with("--remote=") || a == "--scheduled")
                && !first_positional(rest, &["--cwd"]).is_some_and(looks_like_remote_token)
        }
        "submit" => {
            !rest
                .iter()
                .any(|a| a == "--remote" || a.starts_with("--remote="))
                && !first_positional(rest, &["--cwd"]).is_some_and(looks_like_remote_token)
        }
        "send" => {
            !rest
                .iter()
                .any(|a| a == "--remote" || a.starts_with("--remote="))
                && !first_positional(rest, &["--code", "--remark", "--source", "--cwd"])
                    .is_some_and(looks_like_remote_token)
        }
        "serve" => {
            // Plain `status --show` goes to Rust first: it reveals a native service's
            // explicit room link, and hands back to TypeScript when there is none.
            // `--json` always stays TypeScript's (the full status schema); it asks
            // `ayrs` for the revealed link itself.
            if matches!(
                rest,
                [a, b] if a == "status" && b == "--show"
            ) {
                return true;
            }
            if matches!(
                rest.first().map(String::as_str),
                Some("logs" | "healthcheck" | "start" | "stop")
            ) {
                return false;
            }
            let has_port = rest
                .iter()
                .any(|a| a == "--port" || a.starts_with("--port="));
            for (i, a) in rest.iter().enumerate() {
                let s = a.as_str();
                if matches!(
                    s,
                    "--no-rust"
                        | "--share"
                        | "-d"
                        | "--daemon"
                        | "--local"
                        | "--tls-cert"
                        | "--tls-key"
                        | "--takeover"
                        | "--allow-spawn"
                        | "--json"
                        | "--show"
                ) || s.starts_with("--share=")
                    || s.starts_with("--tls-cert=")
                    || s.starts_with("--tls-key=")
                {
                    return false;
                }
                if (s == "--http" || s.starts_with("--http=")) && !has_port {
                    return false;
                }
                if s == "--host" {
                    if !has_port {
                        return false;
                    }
                    let val = rest.get(i + 1).map(String::as_str);
                    if !matches!(val, Some("127.0.0.1" | "localhost" | "::1")) {
                        return false;
                    }
                } else if let Some(val) = s.strip_prefix("--host=") {
                    if !has_port || !matches!(val, "127.0.0.1" | "localhost" | "::1") {
                        return false;
                    }
                }
            }
            true
        }
        _ => false,
    }
}

/// The front door's decision for the npm command `command` (`ay`), the
/// user's arguments `args` (argv[1..]) and what the probes answer
/// (docs/front-door.md, "The rules, in evaluation order").
pub fn decide(command: &str, args: &[OsString], probes: &dyn Probes) -> Outcome {
    let _ = command;
    use Outcome::HandBack as Back;
    // G0
    let Some(mut args) = args
        .iter()
        .map(|a| a.to_str().map(str::to_string))
        .collect::<Option<Vec<String>>>()
    else {
        return Back(Reason::ArgsNotUtf8);
    };
    // G1
    if probes.kill_switch() {
        return Back(Reason::KillSwitch);
    }

    // The OS entry handles mod and registered shortcuts before flag parsing
    // using args_os. Model the explicit command here for an empty catalog.
    if args.first().is_some_and(|a| a == "mod") {
        return Outcome::Native(args);
    }
    // A version request: the guards, then A1.
    if args.first().is_some_and(|a| a == "-v") || args.iter().any(|a| a == "--version") {
        if let Some(reason) = guards(probes) {
            return Back(reason);
        }
        if probes.env_files() == EnvFiles::InstallVars {
            return Back(Reason::EnvFileInstallVars);
        }
        return Outcome::Answer(version_line(probes));
    }

    // The other two ways to ask for the help.
    if args.is_empty() || (args.len() == 1 && (args[0] == "-h" || args[0] == "--help")) {
        args = vec!["help".to_string()];
    }

    // Handed back by shape: no probe is asked.
    if is_native_subcommand(&args) {
        if let Some(reason) = guards(probes) {
            return Back(reason);
        }
        return Outcome::Native(args);
    }
    if crate::cli::is_subcommand(&args[0], true) {
        return Back(Reason::Subcommand);
    }
    if args.iter().any(|a| acts_anywhere(a)) {
        return Back(Reason::TokenAnywhere);
    }
    let dash = args.iter().position(|a| a == "--").unwrap_or(args.len());
    if args[..dash]
        .iter()
        .any(|a| a == "--cwd" || a.starts_with("--cwd="))
    {
        return Back(Reason::CwdFlag);
    }
    if args.last().is_some_and(|a| a == "help") {
        return Back(Reason::TrailingHelp);
    }

    // The grammar.
    let cli_at = match grammar(&args, SUPPORTED_CLIS) {
        Ok(i) => i,
        Err(reason) => return Back(reason),
    };

    // The guards.
    if let Some(reason) = guards(probes) {
        return Back(reason);
    }

    // State.
    let platform = probes.platform();
    if platform == Platform::Win32 {
        return Back(Reason::Windows);
    }
    if probes.no_exec() {
        return Back(Reason::NoExec);
    }
    if probes.verbose_env() {
        return Back(Reason::VerboseEnv);
    }
    if probes.debug_env() {
        return Back(Reason::DebugEnv);
    }
    if platform == Platform::Darwin && probes.tray_env() {
        return Back(Reason::TrayAuto);
    }
    if platform == Platform::Darwin && probes.dyld_env() {
        return Back(Reason::DyldEnv);
    }
    if probes.env_files() != EnvFiles::None {
        return Back(Reason::EnvFiles);
    }
    // shouldForkNested (ts/forkNested.ts) with detach false: any start whose
    // stdout is not a terminal is detached by the JavaScript, nested or not,
    // unless it asks the CLI for its help or version, or the CLI is not
    // installed (the runner's pre-flight answers that, with 127).
    if !probes.attach_env()
        && !probes.stdout_tty()
        && !args[cli_at + 1..dash]
            .iter()
            .any(|a| CLI_INFO_FLAGS.contains(&a.as_str()))
        && probes.cli_found(&args[cli_at])
    {
        return Back(Reason::NestedBackground);
    }
    match probes.spawn_gate() {
        SpawnGate::Configured => return Back(Reason::SpawnGate),
        SpawnGate::AyHomeEmpty => return Back(Reason::AyHomeEmpty),
        SpawnGate::Off => {}
    }
    if probes.updated_env() {
        return Back(Reason::PostUpdate);
    }
    match probes.update() {
        Update::CheckDue => return Back(Reason::UpdateCheckDue),
        Update::InstallDue => return Back(Reason::UpdateInstallDue),
        Update::NoOp => {}
    }
    if !probes.home_dir() {
        return Back(Reason::HomeDirMissing);
    }
    if !probes.migrated() {
        return Back(Reason::MigrationDue);
    }
    if let Some(verdict) = probes.config() {
        return Back(Reason::Config(verdict));
    }
    // Stream defaultArgs (--output-format stream-json, etc.) are now handled
    // natively by the Rust stream runner (`rs/src/stream/`).
    let _ = probes.config_stream_clis();
    if probes.exe_dir_config() {
        return Back(Reason::ExeDirConfig);
    }
    if probes.cwd_occupied() {
        return Back(Reason::CwdOccupied);
    }
    if probes.parent_inferable() {
        return Back(Reason::ParentInferable);
    }
    // The banner: only where banner.json measured this kind of stdout on this system.
    if !banner_measured(platform, probes.stdout_kind()) {
        return Back(Reason::BannerStdout);
    }
    if probes.colour_env() {
        return Back(Reason::BannerColour);
    }

    // N1
    Outcome::Native(build_rust_args(&args, None, SUPPORTED_CLIS))
}

/// A literal port of ts/buildRustArgs.ts: the runner's arguments for the
/// user's arguments `args` (argv[2..] there).
pub fn build_rust_args(
    args: &[String],
    cli_from_script: Option<&str>,
    supported: &[&str],
) -> Vec<String> {
    // drop --rust and --rust=…, wherever they stand
    let raw: Vec<String> = args
        .iter()
        .filter(|a| *a != "--rust" && !a.starts_with("--rust="))
        .cloned()
        .collect();
    if raw
        .iter()
        .any(|a| a == "--swarm" || a.starts_with("--swarm="))
    {
        return raw;
    }
    if raw.iter().any(|a| a.starts_with("--cli=") || a == "--cli") {
        return raw;
    }
    let end = raw.iter().position(|a| a == "--").unwrap_or(raw.len());
    if let Some(i) = raw[..end]
        .iter()
        .position(|a| supported.contains(&a.as_str()))
    {
        // Keep ay's login selector before the CLI and native configuration after it.
        if raw[..i]
            .iter()
            .any(|a| a == "--profile" || a.starts_with("--profile="))
        {
            return raw;
        }
        // Keep Codex config flags after the positional clap boundary.
        if (raw[i] == "codex" || raw[i].starts_with("codex-"))
            && raw[i + 1..end]
                .iter()
                .any(|a| a == "-c" || a.starts_with("-c="))
        {
            return raw;
        }
        let mut out = vec![format!("--cli={}", raw[i])];
        out.extend(
            raw.iter()
                .enumerate()
                .filter(|(j, _)| *j != i)
                .map(|(_, a)| a.clone()),
        );
        return out;
    }
    if let Some(cli) = cli_from_script {
        let mut out = vec![format!("--cli={cli}")];
        out.extend(raw);
        return out;
    }
    raw
}

// ---------------------------------------------------------------------------
// The predicates behind the probes (sections 3.8 and 6), over injected inputs
// ---------------------------------------------------------------------------

/// A version as section 6 parses it: the core groups and the prerelease identifiers.
fn parse_version(v: &str) -> Option<(Vec<&str>, Vec<&str>)> {
    let re =
        regex::Regex::new(r"^v?([0-9]+(?:\.[0-9]+)*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$")
            .expect("the version pattern compiles");
    let m = re.captures(js_trim(v))?;
    let core = m.get(1)?.as_str().split('.').collect();
    let pre = m
        .get(2)
        .map(|p| p.as_str().split('.').collect())
        .unwrap_or_default();
    Some((core, pre))
}

/// String.prototype.trim: JavaScript's white space and line ends.
fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// A character of JavaScript's `\s`.
fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// Two digit strings: leading zeros stripped (one digit kept), the longer is
/// greater, equal lengths compare as text.
fn compare_digits(x: &str, y: &str) -> i32 {
    // x.replace(/^0+(?=\d)/, ""): leading zeros go, one digit stays.
    let strip = |s: &str| -> String {
        let t = s.trim_start_matches('0');
        if t.is_empty() && !s.is_empty() {
            "0".to_string()
        } else {
            t.to_string()
        }
    };
    let (p, q) = (strip(x), strip(y));
    if p.len() != q.len() {
        return if p.len() > q.len() { 1 } else { -1 };
    }
    match p.cmp(&q) {
        std::cmp::Ordering::Equal => 0,
        std::cmp::Ordering::Greater => 1,
        std::cmp::Ordering::Less => -1,
    }
}

/// compare_versions of section 6, a port of ts/versionChecker.ts.
pub fn compare_versions(a: &str, b: &str) -> i32 {
    let (Some(x), Some(y)) = (parse_version(a), parse_version(b)) else {
        return 0;
    };
    for i in 0..x.0.len().max(y.0.len()) {
        let c = compare_digits(
            x.0.get(i).copied().unwrap_or("0"),
            y.0.get(i).copied().unwrap_or("0"),
        );
        if c != 0 {
            return c;
        }
    }
    match (x.1.is_empty(), y.1.is_empty()) {
        (true, true) => return 0,
        (true, false) => return 1,
        (false, true) => return -1,
        _ => {}
    }
    let all_digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    for i in 0..x.1.len().max(y.1.len()) {
        let (Some(p), Some(q)) = (x.1.get(i), y.1.get(i)) else {
            return if x.1.get(i).is_none() { -1 } else { 1 };
        };
        let (pn, qn) = (all_digits(p), all_digits(q));
        if pn && qn {
            let c = compare_digits(p, q);
            if c != 0 {
                return c;
            }
        } else if pn != qn {
            return if pn { -1 } else { 1 };
        } else if p != q {
            return if p > q { 1 } else { -1 };
        }
    }
    0
}

/// What `update_state` reads (section 6).
#[derive(Debug, Clone)]
pub struct UpdateInput<'a> {
    pub now_ms: f64,
    /// The text of update-check.json, or None when it cannot be read.
    pub cache: Option<&'a str>,
    pub no_update: Option<&'a str>,
    pub updated: Option<&'a str>,
    pub installed: &'a str,
    /// What find_global_install answers.
    pub install: Option<&'a str>,
    pub writable: bool,
}

/// update_state of section 6, rules U1 to U10.
pub fn update_state(u: &UpdateInput) -> Update {
    if u.no_update.is_some_and(|v| !v.is_empty()) {
        return Update::NoOp;
    }
    if u.updated.is_some_and(|v| !v.is_empty()) {
        return Update::NoOp;
    }
    let Some(text) = u.cache else {
        return Update::CheckDue;
    };
    let Ok(serde_json::Value::Object(cache)) = serde_json::from_str::<serde_json::Value>(text)
    else {
        return Update::CheckDue;
    };
    let Some(checked_at) = cache.get("checkedAt").and_then(|v| v.as_f64()) else {
        return Update::CheckDue;
    };
    if u.now_ms - checked_at >= 3_600_000.0 {
        return Update::CheckDue;
    }
    let Some(latest) = cache.get("latestVersion").and_then(|v| v.as_str()) else {
        return Update::CheckDue;
    };
    if compare_versions(u.installed, latest) >= 0 {
        return Update::NoOp;
    }
    if u.install.is_none() || !u.writable {
        return Update::NoOp;
    }
    Update::InstallDue
}

/// jsonc_lite_ok of section 3.8: the text, without comments and trailing
/// commas, parses into an object.
pub fn jsonc_lite_ok(text: &str) -> bool {
    let s: Vec<char> = text
        .strip_prefix('\u{FEFF}')
        .unwrap_or(text)
        .chars()
        .collect();
    // A string from `"` to the next unescaped `"`, copied whole.
    let string_end = |s: &[char], i: usize| -> usize {
        let mut j = i + 1;
        while j < s.len() && s[j] != '"' {
            j += if s[j] == '\\' { 2 } else { 1 };
        }
        (j + 1).min(s.len())
    };
    let mut out: Vec<char> = Vec::with_capacity(s.len());
    let mut i = 0;
    while i < s.len() {
        let c = s[i];
        if c == '"' {
            let end = string_end(&s, i);
            out.extend_from_slice(&s[i..end]);
            i = end;
        } else if c == '/' && s.get(i + 1) == Some(&'/') {
            while i < s.len() && s[i] != '\n' {
                i += 1;
            }
        } else if c == '/' && s.get(i + 1) == Some(&'*') {
            let rest = &s[i + 2..];
            match rest.windows(2).position(|w| w == ['*', '/']) {
                Some(p) => i = i + 2 + p + 2,
                None => return false,
            }
        } else {
            out.push(c);
            i += 1;
        }
    }
    let s = out;
    let mut out: Vec<char> = Vec::with_capacity(s.len());
    let mut i = 0;
    while i < s.len() {
        let c = s[i];
        if c == '"' {
            let end = string_end(&s, i);
            out.extend_from_slice(&s[i..end]);
            i = end;
        } else if c == ','
            && s[i + 1..]
                .iter()
                .find(|c| !is_js_space(**c))
                .is_some_and(|c| *c == '}' || *c == ']')
        {
            i += 1;
        } else {
            out.push(c);
            i += 1;
        }
    }
    let text: String = out.into_iter().collect();
    matches!(
        serde_json::from_str::<serde_json::Value>(&text),
        Ok(serde_json::Value::Object(_))
    )
}

/// The names of table T7 for this NODE_ENV.
pub fn env_file_names(node_env: Option<&str>) -> Vec<String> {
    let mut modes: Vec<&str> = ENV_FILE_MODES.to_vec();
    if let Some(mode) = node_env.filter(|m| !m.is_empty()) {
        if !modes.contains(&mode) {
            modes.push(mode);
        }
    }
    let mut names = vec![".env".to_string(), ".env.local".to_string()];
    for m in modes {
        names.push(format!(".env.{m}"));
        names.push(format!(".env.{m}.local"));
    }
    names
}

/// The envFiles probe over what the working directory holds: for each name
/// of T7 that exists, its bytes, or None when it cannot be read.
pub fn env_files_state(
    exists_and_read: impl Fn(&str) -> Option<Option<Vec<u8>>>,
    node_env: Option<&str>,
) -> EnvFiles {
    let mut state = EnvFiles::None;
    for name in env_file_names(node_env) {
        let Some(bytes) = exists_and_read(&name) else {
            continue;
        };
        state = EnvFiles::Present;
        let names_install_vars = |b: &[u8]| {
            [
                b"PNPM_HOME".as_slice(),
                b"BUN_INSTALL_GLOBAL_DIR".as_slice(),
            ]
            .iter()
            .any(|needle| b.windows(needle.len()).any(|w| w == *needle))
        };
        match bytes {
            None => return EnvFiles::InstallVars,
            Some(b) if names_install_vars(&b) => return EnvFiles::InstallVars,
            Some(_) => {}
        }
    }
    state
}

/// Rule B3 / table T8 over variable names and values.
pub fn bun_env_set<'a>(
    env: impl IntoIterator<Item = (&'a str, &'a str)>,
    platform: Platform,
) -> bool {
    env.into_iter().any(|(name, value)| {
        let n = if platform == Platform::Win32 {
            name.to_uppercase()
        } else {
            name.to_string()
        };
        if value.is_empty() || n == "BUN_INSTALL" || n == "NODE_ENV" {
            return false;
        }
        BUN_ENV_PREFIXES.iter().any(|p| n.starts_with(p))
    })
}

/// The spawn-gate probe (3.8): an upper bound of spawnGateEnabled().
/// `config` is the text of `<ay_home>/config.json`: None when absent,
/// Some(None) when it cannot be read.
pub fn spawn_gate_state(
    max_agents: Option<&str>,
    min_free_mb: Option<&str>,
    ay_home: Option<&str>,
    config: Option<Option<&str>>,
) -> SpawnGate {
    let set = |v: Option<&str>| v.is_some_and(|v| !js_trim(v).is_empty());
    if set(max_agents) || set(min_free_mb) {
        return SpawnGate::Configured;
    }
    if ay_home == Some("") {
        return SpawnGate::AyHomeEmpty;
    }
    let Some(config) = config else {
        return SpawnGate::Off;
    };
    let Some(text) = config else {
        return SpawnGate::Configured;
    };
    let Ok(serde_json::Value::Object(value)) = serde_json::from_str::<serde_json::Value>(text)
    else {
        return SpawnGate::Configured;
    };
    let positive = |key: &str| {
        value
            .get(key)
            .and_then(|v| v.as_f64())
            .is_some_and(|n| n > 0.0)
    };
    if positive("maxAgents") || positive("minFreeMb") {
        SpawnGate::Configured
    } else {
        SpawnGate::Off
    }
}

/// Node's path.resolve on POSIX, against the absolute directory `cwd`.
pub fn resolve_posix(cwd: &str, p: &str) -> String {
    let joined = if p.starts_with('/') {
        p.to_string()
    } else {
        format!("{cwd}/{p}")
    };
    let mut parts: Vec<&str> = Vec::new();
    for seg in joined.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    format!("/{}", parts.join("/"))
}

/// The cwd-occupied probe (3.8): an upper bound of warnIfCwdOccupied.
/// `pids` is the text of pids.jsonl: None when absent, Some(None) when it
/// cannot be read.
pub fn cwd_occupied_state(
    no_cwd_warn: Option<&str>,
    pids: Option<Option<&str>>,
    alive: impl Fn(i64) -> bool,
    cwd: &str,
) -> bool {
    if no_cwd_warn == Some("1") {
        return false;
    }
    let Some(pids) = pids else {
        return false;
    };
    let Some(text) = pids else {
        return true;
    };
    // Merged per pid, in the order the pids were first seen.
    let mut merged: Vec<(u64, serde_json::Map<String, serde_json::Value>)> = Vec::new();
    for line in text.split('\n') {
        let t = js_trim(line);
        if t.is_empty() {
            continue;
        }
        let Ok(serde_json::Value::Object(rec)) = serde_json::from_str::<serde_json::Value>(t)
        else {
            continue;
        };
        let Some(pid) = rec.get("pid").and_then(|v| v.as_f64()) else {
            continue;
        };
        // -0 and 0 are one key, as in a JavaScript Map.
        let key = if pid == 0.0 {
            0.0f64.to_bits()
        } else {
            pid.to_bits()
        };
        match merged.iter_mut().find(|(k, _)| *k == key) {
            Some((_, record)) => record.extend(rec),
            None => merged.push((key, rec)),
        }
    }
    let here = resolve_posix(cwd, cwd);
    for (_, rec) in merged {
        if rec.get("status").and_then(|v| v.as_str()) == Some("exited") {
            continue;
        }
        let pid = rec.get("pid").and_then(|v| v.as_f64()).unwrap_or(f64::NAN);
        let live = if pid.fract() == 0.0 && (1.0..=2147483647.0).contains(&pid) {
            alive(pid as i64)
        } else {
            true
        };
        if !live {
            continue;
        }
        match rec.get("cwd").and_then(|v| v.as_str()) {
            None => return true,
            Some(c) if resolve_posix(cwd, c) == here => return true,
            Some(_) => {}
        }
    }
    false
}

/// The parent-inferable probe (3.8): an upper bound of inferParentAgentPid
/// (ts/spawnerAncestry.ts), which the launcher runs when AGENT_YES_PID is unset
/// and then stamps on the environment of the runner. `pids` is the text of
/// pids.jsonl as for [`cwd_occupied_state`]; `ancestors` is asked only when a
/// record could match, and answers None when the process table cannot be read.
/// The registration-age check and the merge of a pid's lines are left out:
/// both can only turn a yes into a no.
pub fn parent_inferable_state(
    nested: bool,
    no_infer: Option<&str>,
    pids: Option<Option<&str>>,
    ancestors: impl FnOnce() -> Option<Vec<u32>>,
) -> bool {
    if nested || no_infer == Some("1") {
        return false;
    }
    let Some(pids) = pids else {
        return false;
    };
    let Some(text) = pids else {
        return true;
    };
    let mut registered: Vec<u32> = Vec::new();
    for line in text.split('\n') {
        let t = js_trim(line);
        if t.is_empty() {
            continue;
        }
        let Ok(serde_json::Value::Object(rec)) = serde_json::from_str::<serde_json::Value>(t)
        else {
            continue;
        };
        if rec.get("status").and_then(|v| v.as_str()) == Some("exited") {
            continue;
        }
        // A row that names no agent (a recovered "unknown" row, a shell lane)
        // is never a parent (ts/attributableAgent.ts). Only a line that SAYS so
        // is skipped: a line without a cli may be a partial update of an agent.
        if rec
            .get("cli")
            .and_then(|v| v.as_str())
            .is_some_and(|cli| !agent_yes::pid_store::is_attributable_agent_cli(cli))
        {
            continue;
        }
        for key in ["pid", "wrapper_pid"] {
            if let Some(p) = rec.get(key).and_then(|v| v.as_u64()) {
                if let Ok(p) = u32::try_from(p) {
                    registered.push(p);
                }
            }
        }
    }
    if registered.is_empty() {
        return false;
    }
    match ancestors() {
        None => true,
        Some(chain) => chain.iter().any(|a| registered.contains(a)),
    }
}

/// Where a config file lies, for the config probe.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigPlace {
    /// The package's dist directory: needs no schema reference.
    Dist,
    Home,
    Cwd,
}

/// The three names a config file may have, in the order the JavaScript tries them.
pub const CONFIG_NAMES: [&str; 3] = [
    ".agent-yes.config.json",
    ".agent-yes.config.yml",
    ".agent-yes.config.yaml",
];

/// One config file as the config probe sees it: the first of CONFIG_NAMES that
/// exists in its place, and its text (None when it cannot be read as UTF-8).
#[derive(Debug, Clone)]
pub struct ConfigFile {
    pub place: ConfigPlace,
    pub name: String,
    pub text: Option<String>,
}

/// A YAML mapping key as the JavaScript's `yaml` package turns it into an
/// object key: scalars by their text; anything else is not a key here.
fn yaml_key(key: &serde_yaml::Value) -> Option<String> {
    match key {
        serde_yaml::Value::String(s) => Some(s.clone()),
        serde_yaml::Value::Number(n) => Some(n.to_string()),
        serde_yaml::Value::Bool(b) => Some(b.to_string()),
        serde_yaml::Value::Null => Some(String::new()),
        _ => None,
    }
}

/// A value read from a config file, in the shapes the config probe asks about.
enum Doc {
    Map(Vec<(String, Doc)>),
    Seq(Vec<Doc>),
    Str(String),
    Null,
    Other,
    /// A mapping whose keys are not all scalars.
    BadMap,
}

impl Doc {
    fn from_json(v: &serde_json::Value) -> Doc {
        match v {
            serde_json::Value::Object(m) => Doc::Map(
                m.iter()
                    .map(|(k, v)| (k.clone(), Doc::from_json(v)))
                    .collect(),
            ),
            serde_json::Value::Array(a) => Doc::Seq(a.iter().map(Doc::from_json).collect()),
            serde_json::Value::String(s) => Doc::Str(s.clone()),
            serde_json::Value::Null => Doc::Null,
            _ => Doc::Other,
        }
    }

    fn from_yaml(v: &serde_yaml::Value) -> Doc {
        match v {
            serde_yaml::Value::Mapping(m) => {
                let mut out = Vec::new();
                for (k, v) in m {
                    let Some(k) = yaml_key(k) else {
                        return Doc::BadMap;
                    };
                    out.push((k, Doc::from_yaml(v)));
                }
                Doc::Map(out)
            }
            serde_yaml::Value::Sequence(s) => Doc::Seq(s.iter().map(Doc::from_yaml).collect()),
            serde_yaml::Value::String(s) => Doc::Str(s.clone()),
            serde_yaml::Value::Null => Doc::Null,
            serde_yaml::Value::Tagged(t) => Doc::from_yaml(&t.value),
            _ => Doc::Other,
        }
    }

    fn get(&self, key: &str) -> Option<&Doc> {
        match self {
            Doc::Map(m) => m.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
}

/// Steps 1 to 3 of the config probe (3.8): the verdict, and the CLIs whose
/// defaultArgs name --output-format.
pub fn config_state(legacy_ts: bool, files: &[ConfigFile]) -> (Option<ConfigVerdict>, Vec<String>) {
    use ConfigVerdict as V;
    if legacy_ts {
        return (Some(V::LegacyTs), Vec::new());
    }
    let mut stream: Vec<String> = Vec::new();
    for place in [ConfigPlace::Dist, ConfigPlace::Home, ConfigPlace::Cwd] {
        let Some(file) = CONFIG_NAMES
            .iter()
            .find_map(|n| files.iter().find(|f| f.place == place && f.name == *n))
        else {
            continue;
        };
        let Some(text) = file.text.as_deref() else {
            return (Some(V::Unreadable), Vec::new());
        };
        let json = file.name.ends_with(".json");
        let doc = if json {
            match serde_json::from_str::<serde_json::Value>(text) {
                Ok(v) => Doc::from_json(&v),
                Err(_) => return (Some(V::Unreadable), Vec::new()),
            }
        } else {
            match serde_yaml::from_str::<serde_yaml::Value>(text) {
                // parseYaml(content) ?? {}
                Ok(serde_yaml::Value::Null) => Doc::Map(Vec::new()),
                Ok(v) => Doc::from_yaml(&v),
                Err(_) => return (Some(V::Unreadable), Vec::new()),
            }
        };
        if !matches!(doc, Doc::Map(_)) {
            return (Some(V::Shape), Vec::new());
        }
        if place != ConfigPlace::Dist {
            let schema = if json {
                doc.get("$schema").is_some()
            } else {
                text.contains("yaml-language-server:") && text.contains("$schema")
            };
            if !schema {
                return (Some(V::Schema), Vec::new());
            }
        }
        let clis = match doc.get("clis") {
            None => continue,
            Some(Doc::Null) => continue,
            Some(Doc::Map(m)) => m,
            Some(_) => return (Some(V::Shape), Vec::new()),
        };
        for (name, entry) in clis {
            if !SUPPORTED_CLIS.contains(&name.as_str()) {
                return (Some(V::ExtraCli), Vec::new());
            }
            let Doc::Map(e) = entry else {
                return (Some(V::Shape), Vec::new());
            };
            if PATTERN_KEYS
                .iter()
                .any(|k| e.iter().any(|(key, _)| key == k))
            {
                return (Some(V::Patterns), Vec::new());
            }
            if let Some(args) = entry.get("defaultArgs") {
                let Doc::Seq(items) = args else {
                    return (Some(V::Shape), Vec::new());
                };
                let mut names_stream = false;
                for item in items {
                    let Doc::Str(a) = item else {
                        return (Some(V::Shape), Vec::new());
                    };
                    names_stream |= a == "--output-format" || a.starts_with("--output-format=");
                }
                if names_stream && !stream.contains(name) {
                    stream.push(name.clone());
                }
            }
        }
    }
    (None, stream)
}

/// G5, B1 to B4: `config_texts` holds, for every regular file `package.json`,
/// `tsconfig.json` or `jsconfig.json` in the cwd and above it, its text, or
/// None when it cannot be read as UTF-8.
pub fn bun_start_state<'a>(
    cwd_bunfig: bool,
    xdg_bunfig: bool,
    home_bunfig: bool,
    env: impl IntoIterator<Item = (&'a str, &'a str)>,
    config_texts: impl IntoIterator<Item = Option<&'a str>>,
    platform: Platform,
) -> Option<BunStart> {
    if cwd_bunfig {
        return Some(BunStart::Bunfig);
    }
    if xdg_bunfig || home_bunfig {
        return Some(BunStart::GlobalBunfig);
    }
    if bun_env_set(env, platform) {
        return Some(BunStart::Env);
    }
    for text in config_texts {
        match text {
            Some(t) if jsonc_lite_ok(t) => {}
            _ => return Some(BunStart::ConfigFile),
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::collections::BTreeMap;

    /// Probe values as plain data: ALL_CLEAR of the fixture with a case's changes.
    #[derive(Clone)]
    struct Values(BTreeMap<String, Value>);

    impl Values {
        fn s(&self, k: &str) -> String {
            self.0[k]
                .as_str()
                .unwrap_or_else(|| panic!("{k} is a string"))
                .to_string()
        }
        fn b(&self, k: &str) -> bool {
            self.0[k]
                .as_bool()
                .unwrap_or_else(|| panic!("{k} is a boolean"))
        }
        fn opt(&self, k: &str) -> Option<String> {
            self.0[k].as_str().map(str::to_string)
        }
    }

    impl Probes for Values {
        fn platform(&self) -> Platform {
            match self.s("platform").as_str() {
                "linux" => Platform::Linux,
                "darwin" => Platform::Darwin,
                "win32" => Platform::Win32,
                other => panic!("platform {other}"),
            }
        }
        fn kill_switch(&self) -> bool {
            self.b("killSwitch")
        }
        fn home_known(&self) -> bool {
            self.b("homeKnown")
        }
        fn pkg(&self) -> Pkg {
            match self.s("pkg").as_str() {
                "ok" => Pkg::Ok,
                "unreadable" => Pkg::Unreadable,
                "name" => Pkg::Name,
                "version" => Pkg::Version,
                "unmapped" => Pkg::Unmapped,
                "git" => Pkg::Git,
                "path" => Pkg::Path,
                other => panic!("pkg {other}"),
            }
        }
        fn version(&self) -> String {
            self.s("version")
        }
        fn build(&self) -> String {
            self.s("build")
        }
        fn cwd_gone(&self) -> bool {
            self.b("cwdGone")
        }
        fn bun_start(&self) -> Option<BunStart> {
            self.opt("bunStart").map(|v| match v.as_str() {
                "bunfig" => BunStart::Bunfig,
                "global-bunfig" => BunStart::GlobalBunfig,
                "env" => BunStart::Env,
                "config-file" => BunStart::ConfigFile,
                other => panic!("bunStart {other}"),
            })
        }
        fn env_utf8(&self) -> bool {
            self.b("envUtf8")
        }
        fn env_files(&self) -> EnvFiles {
            match self.s("envFiles").as_str() {
                "none" => EnvFiles::None,
                "present" => EnvFiles::Present,
                "install-vars" => EnvFiles::InstallVars,
                other => panic!("envFiles {other}"),
            }
        }
        fn install_label(&self) -> String {
            self.s("installLabel")
        }
        fn no_exec(&self) -> bool {
            self.b("noExec")
        }
        fn verbose_env(&self) -> bool {
            self.b("verboseEnv")
        }
        fn debug_env(&self) -> bool {
            self.b("debugEnv")
        }
        fn tray_env(&self) -> bool {
            self.b("trayEnv")
        }
        fn dyld_env(&self) -> bool {
            self.b("dyldEnv")
        }
        fn attach_env(&self) -> bool {
            self.b("attachEnv")
        }
        fn stdout_tty(&self) -> bool {
            self.b("stdoutTty")
        }
        fn spawn_gate(&self) -> SpawnGate {
            match self.s("spawnGate").as_str() {
                "off" => SpawnGate::Off,
                "configured" => SpawnGate::Configured,
                "ay-home-empty" => SpawnGate::AyHomeEmpty,
                other => panic!("spawnGate {other}"),
            }
        }
        fn updated_env(&self) -> bool {
            self.b("updatedEnv")
        }
        fn update(&self) -> Update {
            parse_update(&self.s("update"))
        }
        fn home_dir(&self) -> bool {
            self.b("homeDir")
        }
        fn migrated(&self) -> bool {
            self.b("migrated")
        }
        fn config(&self) -> Option<ConfigVerdict> {
            self.opt("config").map(|v| parse_verdict(&v))
        }
        fn config_stream_clis(&self) -> Vec<String> {
            serde_json::from_value(self.0["configStreamClis"].clone()).unwrap()
        }
        fn exe_dir_config(&self) -> bool {
            self.b("exeDirConfig")
        }
        fn cwd_occupied(&self) -> bool {
            self.b("cwdOccupied")
        }
        fn parent_inferable(&self) -> bool {
            self.b("parentInferable")
        }
        fn cli_found(&self, _cli: &str) -> bool {
            self.b("cliFound")
        }
        fn stdout_kind(&self) -> StdoutKind {
            match self.s("stdoutKind").as_str() {
                "terminal" => StdoutKind::Terminal,
                "fifo" => StdoutKind::Fifo,
                "socket" => StdoutKind::Socket,
                "other" => StdoutKind::Other,
                other => panic!("stdoutKind {other}"),
            }
        }
        fn colour_env(&self) -> bool {
            self.b("colourEnv")
        }
    }

    fn parse_update(v: &str) -> Update {
        match v {
            "noop" => Update::NoOp,
            "check-due" => Update::CheckDue,
            "install-due" => Update::InstallDue,
            other => panic!("update {other}"),
        }
    }

    fn parse_verdict(v: &str) -> ConfigVerdict {
        match v {
            "legacy-ts" => ConfigVerdict::LegacyTs,
            "unreadable" => ConfigVerdict::Unreadable,
            "shape" => ConfigVerdict::Shape,
            "schema" => ConfigVerdict::Schema,
            "extra-cli" => ConfigVerdict::ExtraCli,
            "patterns" => ConfigVerdict::Patterns,
            other => panic!("config {other}"),
        }
    }

    const DECISIONS: &str = include_str!("../../tests/fixtures/front-door/decisions.jsonl");
    const PROBES: &str = include_str!("../../tests/fixtures/front-door/probes.json");
    const BANNER: &str = include_str!("../../tests/fixtures/front-door/banner.json");

    fn header() -> Value {
        serde_json::from_str(DECISIONS.lines().next().unwrap()).unwrap()
    }

    /// Every line of decisions.jsonl, decided again: the same outcome, reason,
    /// runner arguments and version line.
    #[test]
    fn fixture() {
        let head = header();
        assert_eq!(head["format"], 2);
        let all_clear: BTreeMap<String, Value> =
            serde_json::from_value(head["allClear"].clone()).unwrap();
        let mut failures = Vec::new();
        let mut cases = 0;
        for line in DECISIONS.lines().skip(1) {
            let case: Value = serde_json::from_str(line).unwrap();
            cases += 1;
            let mut values = all_clear.clone();
            for (k, v) in case["probes"].as_object().unwrap() {
                assert!(values.contains_key(k), "{}: unknown probe {k}", case["id"]);
                values.insert(k.clone(), v.clone());
            }
            let args: Vec<OsString> = case["args"]
                .as_array()
                .unwrap()
                .iter()
                .map(|a| OsString::from(a.as_str().unwrap()))
                .collect();
            let got = decide(case["command"].as_str().unwrap(), &args, &Values(values));
            let want = match case["outcome"].as_str().unwrap() {
                "native" => format!(
                    "native {:?}",
                    serde_json::from_value::<Vec<String>>(case["runnerArgs"].clone()).unwrap()
                ),
                "answer" => format!("answer {:?}", case["stdout"].as_str().unwrap()),
                "handback" => format!("handback {}", case["reason"].as_str().unwrap()),
                other => panic!("outcome {other}"),
            };
            let got = match got {
                Outcome::Native(v) => format!("native {v:?}"),
                Outcome::Answer(s) => format!("answer {s:?}"),
                Outcome::HandBack(r) => format!("handback {}", r.code()),
            };
            if got != want {
                failures.push(format!(
                    "{} ay {}: got {got}, want {want}",
                    case["id"], case["args"]
                ));
            }
        }
        assert_eq!(cases, head["cases"].as_u64().unwrap() as usize);
        assert!(cases >= 6000, "{cases} cases, fewer than 6,000");
        assert!(
            failures.is_empty(),
            "{} of {cases} cases differ:\n{}",
            failures.len(),
            failures
                .iter()
                .take(40)
                .cloned()
                .collect::<Vec<_>>()
                .join("\n")
        );
    }

    /// `ay on-idle …` belongs to the JavaScript, whatever its message says.
    #[test]
    fn on_idle_is_handed_back() {
        let all_clear: BTreeMap<String, Value> =
            serde_json::from_value(header()["allClear"].clone()).unwrap();
        for args in [
            &["on-idle"][..],
            &["on-idle", "3m", "--name", "ci", "Check CI"],
            &["on-idle", "25m", "/compact"],
            &["on-idle", "3m", "codex"],
            &["on-idle", "--cancel", "all"],
        ] {
            let args: Vec<OsString> = args.iter().map(OsString::from).collect();
            match decide("ay", &args, &Values(all_clear.clone())) {
                Outcome::HandBack(reason) => {
                    assert_eq!(reason.code(), Reason::Subcommand.code(), "{args:?}")
                }
                other => panic!("{args:?}: {other:?}"),
            }
        }
    }

    /// The tables of the fixture's header are this file's.
    #[test]
    fn tables() {
        let head = header();
        let t = &head["tables"];
        let strings = |v: &Value| -> Vec<String> { serde_json::from_value(v.clone()).unwrap() };
        let mut clis = strings(&t["clis"]);
        clis.sort();
        let mut ours: Vec<String> = SUPPORTED_CLIS.iter().map(|s| s.to_string()).collect();
        ours.sort();
        assert_eq!(clis, ours);
        let mut known = strings(&t["knownFlagNames"]);
        known.sort();
        let mut ours: Vec<String> = KNOWN_FLAG_NAMES.iter().map(|s| s.to_string()).collect();
        ours.sort();
        assert_eq!(known, ours);
        let pre: Vec<(String, String, String)> = t["pre"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| {
                (
                    f["id"].as_str().unwrap().to_string(),
                    f["token"].as_str().unwrap().to_string(),
                    f["value"].as_str().unwrap().to_string(),
                )
            })
            .collect();
        let ours: Vec<(String, String, String)> = PRE_TOKENS
            .iter()
            .map(|t| {
                let kind = match pre_kind(t) {
                    ValueKind::Separate => "separate",
                    ValueKind::Joined => "joined",
                    ValueKind::None => "none",
                };
                (pre_id(t).to_string(), t.to_string(), kind.to_string())
            })
            .collect();
        assert_eq!(pre, ours);
        assert_eq!(strings(&t["anywhere"]), ANYWHERE_TOKENS);
        assert_eq!(strings(&t["envFileModes"]), ENV_FILE_MODES);
        assert_eq!(strings(&t["bunEnvPrefixes"]), BUN_ENV_PREFIXES);
        assert_eq!(strings(&t["patternKeys"]), PATTERN_KEYS);
    }

    /// BANNER_MEASURED is what banner.json measured.
    #[test]
    fn banner_cells() {
        let file: Value = serde_json::from_str(BANNER).unwrap();
        let mut measured: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for cell in file["cells"].as_array().unwrap() {
            let Some(kind) = cell["stdout"].as_str() else {
                continue;
            };
            let system = cell["platform"]
                .as_str()
                .unwrap()
                .split('-')
                .next()
                .unwrap();
            let kinds = measured.entry(system.to_string()).or_default();
            if !kinds.iter().any(|k| k == kind) {
                kinds.push(kind.to_string());
            }
            // Every measured cell is "always": a native start writes the line.
            assert_eq!(cell["withBanner"], cell["runs"], "{cell}");
            let sample = cell["sample"].as_str().unwrap();
            assert!(
                sample.contains(&format!("[{BANNER_LEVEL}]: agent-yes v")),
                "{sample}"
            );
        }
        for kinds in measured.values_mut() {
            kinds.sort();
        }
        let ours: BTreeMap<String, Vec<String>> = BANNER_MEASURED
            .iter()
            .map(|(s, k)| (s.to_string(), k.iter().map(|k| k.to_string()).collect()))
            .collect();
        assert_eq!(measured, ours);
        assert_eq!(
            banner_line("2026-12-05 19:14:06", "1.320.2", "bun"),
            "2026-12-05 19:14:06 [\u{1b}[32minfo\u{1b}[39m]: agent-yes v1.320.2 (bun)\n"
        );
    }

    fn probes() -> Value {
        serde_json::from_str(PROBES).unwrap()
    }

    /// The pure sections of probes.json.
    #[test]
    fn probes_compare_versions() {
        for v in probes()["compareVersions"].as_array().unwrap() {
            let (a, b, want) = (
                v[0].as_str().unwrap(),
                v[1].as_str().unwrap(),
                v[2].as_i64().unwrap(),
            );
            assert_eq!(
                compare_versions(a, b) as i64,
                want,
                "compare_versions({a:?}, {b:?})"
            );
        }
    }

    #[test]
    fn probes_update() {
        for v in probes()["update"].as_array().unwrap() {
            let s = |k: &str| v[k].as_str();
            let u = UpdateInput {
                now_ms: v["nowMs"].as_f64().unwrap(),
                cache: s("cache"),
                no_update: s("noUpdate"),
                updated: s("updated"),
                installed: s("installed").unwrap(),
                install: s("install"),
                writable: v["writable"].as_bool().unwrap(),
            };
            assert_eq!(
                update_state(&u),
                parse_update(s("expected").unwrap()),
                "{v}"
            );
        }
    }

    #[test]
    fn probes_spawn_gate() {
        for v in probes()["spawnGate"].as_array().unwrap() {
            let config = match &v["config"] {
                Value::String(s) if s == "absent" => None,
                Value::Null => Some(None),
                Value::String(s) => Some(Some(s.as_str())),
                other => panic!("config {other}"),
            };
            let got = spawn_gate_state(
                v["maxAgents"].as_str(),
                v["minFreeMb"].as_str(),
                v["ayHome"].as_str(),
                config,
            );
            let want = match v["expected"].as_str().unwrap() {
                "off" => SpawnGate::Off,
                "configured" => SpawnGate::Configured,
                "ay-home-empty" => SpawnGate::AyHomeEmpty,
                other => panic!("{other}"),
            };
            assert_eq!(got, want, "{v}");
        }
    }

    #[test]
    fn probes_parent_inferable() {
        let pids = r#"{"pid":1111,"wrapper_pid":1110,"status":"active"}
{"pid":2222,"wrapper_pid":2221,"status":"exited"}
not json
"#;
        let chain = || Some(vec![8000, 1111, 1110]);
        assert!(parent_inferable_state(false, None, Some(Some(pids)), chain));
        // Only the wrapper is an ancestor.
        assert!(parent_inferable_state(
            false,
            None,
            Some(Some(pids)),
            || Some(vec![8000, 1110])
        ));
        // No registered ancestor, or only an exited one.
        assert!(!parent_inferable_state(
            false,
            None,
            Some(Some(pids)),
            || Some(vec![8000, 2221])
        ));
        // A row that names no agent is no parent: the launcher skips it.
        let non_agents = r#"{"pid":8000,"cli":"unknown","status":"active"}
{"pid":1111,"wrapper_pid":1110,"cli":"zsh","status":"active"}
"#;
        assert!(!parent_inferable_state(
            false,
            None,
            Some(Some(non_agents)),
            chain
        ));
        let with_agent =
            format!("{non_agents}{{\"pid\":3333,\"cli\":\"claude\",\"status\":\"active\"}}\n");
        assert!(parent_inferable_state(
            false,
            None,
            Some(Some(&with_agent)),
            || Some(vec![8000, 3333])
        ));
        // AGENT_YES_PID set, or the opt-out: the launcher does not look.
        assert!(!parent_inferable_state(true, None, Some(Some(pids)), chain));
        assert!(!parent_inferable_state(
            false,
            Some("1"),
            Some(Some(pids)),
            chain
        ));
        // No pids.jsonl: nothing to match, and the table is not read.
        assert!(!parent_inferable_state(false, None, None, || panic!(
            "not asked"
        )));
        assert!(!parent_inferable_state(
            false,
            None,
            Some(Some("")),
            || panic!("not asked")
        ));
        // Unreadable index or process table: the safe side.
        assert!(parent_inferable_state(false, None, Some(None), chain));
        assert!(parent_inferable_state(
            false,
            None,
            Some(Some(pids)),
            || None
        ));
    }

    #[test]
    fn probes_cwd_occupied() {
        for v in probes()["cwdOccupied"].as_array().unwrap() {
            let pids = match &v["pids"] {
                Value::String(s) if s == "absent" => None,
                Value::Null => Some(None),
                Value::String(s) => Some(Some(s.as_str())),
                other => panic!("pids {other}"),
            };
            let live: Vec<i64> = serde_json::from_value(v["live"].clone()).unwrap();
            let got = cwd_occupied_state(
                v["noCwdWarn"].as_str(),
                pids,
                |pid| live.contains(&pid),
                v["cwd"].as_str().unwrap(),
            );
            assert_eq!(got, v["expected"].as_bool().unwrap(), "{v}");
        }
    }

    #[test]
    fn probes_config() {
        for v in probes()["config"].as_array().unwrap() {
            let files: Vec<ConfigFile> = v["files"]
                .as_array()
                .unwrap()
                .iter()
                .map(|f| ConfigFile {
                    place: match f["place"].as_str().unwrap() {
                        "dist" => ConfigPlace::Dist,
                        "home" => ConfigPlace::Home,
                        "cwd" => ConfigPlace::Cwd,
                        other => panic!("{other}"),
                    },
                    name: f["name"].as_str().unwrap().to_string(),
                    text: f["text"].as_str().map(str::to_string),
                })
                .collect();
            let (verdict, mut stream) = config_state(v["legacyTs"].as_bool().unwrap(), &files);
            let want = v["expected"]["verdict"].as_str().map(parse_verdict);
            let mut want_stream: Vec<String> =
                serde_json::from_value(v["expected"]["streamClis"].clone()).unwrap();
            stream.sort();
            want_stream.sort();
            assert_eq!((verdict, stream), (want, want_stream), "{}", v["name"]);
        }
    }

    #[test]
    fn probes_jsonc_lite() {
        for v in probes()["jsoncLite"].as_array().unwrap() {
            let text = v[0].as_str().unwrap();
            assert_eq!(jsonc_lite_ok(text), v[1].as_bool().unwrap(), "{text:?}");
        }
    }

    #[test]
    fn probes_env_files() {
        for v in probes()["envFiles"].as_array().unwrap() {
            let files = v["files"].as_object().unwrap();
            let got = env_files_state(
                |name| {
                    files
                        .get(name)
                        .map(|t| t.as_str().map(|s| s.as_bytes().to_vec()))
                },
                v["nodeEnv"].as_str(),
            );
            let want = match v["expected"].as_str().unwrap() {
                "none" => EnvFiles::None,
                "present" => EnvFiles::Present,
                "install-vars" => EnvFiles::InstallVars,
                other => panic!("{other}"),
            };
            assert_eq!(got, want, "{v}");
        }
    }

    #[test]
    fn probes_bun_start() {
        for v in probes()["bunStart"].as_array().unwrap() {
            let input = &v["input"];
            let platform = match v["platform"].as_str().unwrap() {
                "linux" => Platform::Linux,
                "darwin" => Platform::Darwin,
                _ => Platform::Win32,
            };
            let env: Vec<(String, String)> = input["env"]
                .as_object()
                .unwrap()
                .iter()
                .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_string()))
                .collect();
            let dirs: Vec<Vec<Option<String>>> = input["configFiles"]
                .as_array()
                .unwrap()
                .iter()
                .map(|d| {
                    d.as_object()
                        .unwrap()
                        .values()
                        .map(|t| t.as_str().map(str::to_string))
                        .collect()
                })
                .collect();
            let got = bun_start_state(
                input["cwdBunfig"].as_bool().unwrap(),
                input["xdgConfigHome"]
                    .as_str()
                    .is_some_and(|x| !x.is_empty())
                    && input["xdgBunfig"].as_bool().unwrap(),
                input["homeBunfig"].as_bool().unwrap(),
                env.iter().map(|(k, v)| (k.as_str(), v.as_str())),
                dirs.iter().flatten().map(|t| t.as_deref()),
                platform,
            );
            let want = v["expected"].as_str().map(|e| match e {
                "bunfig" => BunStart::Bunfig,
                "global-bunfig" => BunStart::GlobalBunfig,
                "env" => BunStart::Env,
                "config-file" => BunStart::ConfigFile,
                other => panic!("{other}"),
            });
            assert_eq!(got, want, "{v}");
        }
    }

    #[test]
    fn probes_resolve() {
        for v in probes()["resolve"].as_array().unwrap() {
            let (cwd, p, want) = (
                v[0].as_str().unwrap(),
                v[1].as_str().unwrap(),
                v[2].as_str().unwrap(),
            );
            assert_eq!(resolve_posix(cwd, p), want, "resolve({cwd:?}, {p:?})");
        }
    }

    #[test]
    fn build_rust_args_examples() {
        let s = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let b = |v: &[&str]| build_rust_args(&s(v), None, SUPPORTED_CLIS);
        assert_eq!(
            b(&["--profile", "codex", "codex-cloud"]),
            s(&["--profile", "codex", "codex-cloud"])
        );
        assert_eq!(b(&["claude"]), s(&["--cli=claude"]));
        assert_eq!(
            b(&["claude", "--", "fix", "the", "bug"]),
            s(&["--cli=claude", "--", "fix", "the", "bug"])
        );
        assert_eq!(
            b(&["-y", "--timeout", "5m", "codex", "--model", "x", "--", "go"]),
            s(&[
                "--cli=codex",
                "-y",
                "--timeout",
                "5m",
                "--model",
                "x",
                "--",
                "go"
            ])
        );
        assert_eq!(
            b(&["claude", "codex", "is", "slow"]),
            s(&["--cli=claude", "codex", "is", "slow"])
        );
        assert_eq!(
            b(&["--rust", "x", "--", "claude"]),
            s(&["x", "--", "claude"])
        );
        assert_eq!(
            build_rust_args(&s(&["-y"]), Some("claude"), SUPPORTED_CLIS),
            s(&["--cli=claude", "-y"])
        );
        assert_eq!(b(&["--swarm", "claude"]), s(&["--swarm", "claude"]));
        assert_eq!(b(&["--cli=codex", "claude"]), s(&["--cli=codex", "claude"]));
    }

    #[test]
    fn reason_codes_are_unique() {
        let reasons = [
            Reason::ArgsNotUtf8,
            Reason::RunnerUsage,
            Reason::FrontDoorPanic,
            Reason::BannerStdout,
            Reason::BannerColour,
        ];
        let mut codes: Vec<&str> = reasons.iter().map(|r| r.code()).collect();
        codes.sort();
        codes.dedup();
        assert_eq!(codes.len(), reasons.len());
    }

    #[test]
    fn native_vs_handback_routing() {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        // Native Rust invocations
        for args in [
            &["serve"][..],
            &["serve", "--help"][..],
            &["serve", "-h"][..],
            &["serve", "--webrtc"][..],
            &["serve", "--port", "8765"][..],
            &["serve", "--port=8765", "--http", "--host", "127.0.0.1"][..],
            &["serve", "--port", "8765", "--host=localhost"][..],
            &[
                "serve",
                "--webrtc",
                "--join",
                "--sighost",
                "sig.example.com",
            ][..],
            &["serve", "--token", "tok123", "--port", "8765"][..],
            &[
                "serve",
                "--port",
                "8765",
                "--scope-cwd",
                "/workspace/acme/app/tree/*",
                "--perm",
                "rw",
                "--token-file",
                "/workspace/acme/scoped.token",
            ][..],
            &[
                "serve",
                "--port=8765",
                "--scope-cwd=/workspace/acme/app",
                "--perm=r",
                "--token-file=/workspace/acme/scoped.token",
            ][..],
            &[
                "serve",
                "--webrtc",
                "--scope-cwd",
                "/workspace/acme/app/tree/*",
            ][..],
            &["serve", "install"][..],
            &["serve", "uninstall"][..],
            &["serve", "restart"][..],
            &["serve", "status"][..],
            // Rust reveals a native service's room link first, else hands back to TS.
            &["serve", "status", "--show"][..],
            &["serve", "join-secret"][..],
            &["serve", "join-secret", "--new"][..],
            &["help"][..],
            &["hist", "--all"][..],
            &["status", "alpha", "--wait", "--timeout", "30s"][..],
            &["status", "alpha", "--watch", "--interval=1"][..],
            &["result", "alpha", "--wait"][..],
            &["result", "set", "https://example.com"][..],
            &["ls", "--watch", "--cwd", "."][..],
            &["ls", "-w", "alpha", "--interval=1"][..],
            &["tail", "-f", "alpha", "--plain"][..],
            &["tail", "alpha", "--until", "url: http://x", "--fail-on=a@b"][..],
            &["cat", "--range", "10:12", "alpha"][..],
        ] {
            assert!(
                is_native_subcommand(&s(args)),
                "expected native for {args:?}"
            );
        }
        // TS-only invocations (must HandBack)
        for args in [
            &["serve", "status", "--show", "--json"][..],
            &["serve", "status", "--json", "--show"][..],
            &["serve", "logs"][..],
            &["serve", "healthcheck"][..],
            &["serve", "start"][..],
            &["serve", "stop"][..],
            &["serve", "--no-rust", "--webrtc"][..],
            &["serve", "--share"][..],
            &["serve", "-d", "--webrtc"][..],
            &["serve", "--daemon"][..],
            &["serve", "--local"][..],
            &["serve", "--http"][..],
            &["serve", "--host", "0.0.0.0", "--port", "8765"][..],
            &["serve", "--host=0.0.0.0", "--port=8765"][..],
            &["serve", "--host", "127.0.0.1"][..],
            &["serve", "--tls-cert", "c.pem", "--tls-key", "k.pem"][..],
            &["serve", "--webrtc", "--takeover"][..],
            &["serve", "status", "--json"][..],
            &["status", "alpha", "--wait", "--remote", "host-a"][..],
            &["result", "https://example.com", "--wait"][..],
            &["ls", "--watch", "host:alpha"][..],
            &["tail", "alpha", "--until", "a.b", "--regex"][..],
            &["tail", "-n", "5", "host:alpha", "-f"][..],
            &["cat", "--", "a@b"][..],
        ] {
            assert!(
                !is_native_subcommand(&s(args)),
                "expected HandBack for {args:?}"
            );
        }
    }
}
