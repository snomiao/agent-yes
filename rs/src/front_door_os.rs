//! The native front door of the npm command `ay`: everything that touches the
//! process (docs/front-door.md, sections 2 to 5). Which role this binary has
//! (`role`), the real probes behind `front_door::decide` (`RealProbes`), the
//! hand-back to the package's JavaScript (`hand_back`), the native answer and
//! start, and the self-check of `cli::delegate_to_js` in the Standalone role
//! (`delegate_target`).
//!
//! What this file decides is proven by running the built binary through
//! every state (tests/front-door/e2e.ts, "the hand-back matrix") and by
//! rs/tests/front_door_orphan.rs; its own tests build layouts in temporary
//! directories. It is outside the coverage gate (rs/tarpaulin.toml).

use std::ffi::{OsStr, OsString};
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::front_door::{
    self as fd, BunStart, ConfigFile, ConfigPlace, ConfigVerdict, EnvFiles, Outcome, Pkg, Platform,
    Probes, Reason, SpawnGate, StdoutKind, Update, COMMANDS, CONFIG_NAMES, PACKAGE_NAME,
    RUNNER_FILE,
};
use crate::js_fallback;
use agent_yes::cli_read::write_stdout;

// ---------------------------------------------------------------------------
// Who am I (section 2)
// ---------------------------------------------------------------------------

/// How the root of a Command was found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum By {
    /// W1: the file's place (`<root>/rustify/ay`, `<cd>/ay`).
    Place,
    /// W1c, W3: `AGENT_YES_PACKAGE_ROOT`.
    Env,
    /// W2: the place of `argv[0]`, when the executable's own path is unknown.
    Argv0,
}

/// This binary is the npm command `name` of the package at `root`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Command {
    pub root: PathBuf,
    pub name: String,
    pub by: By,
}

/// A file at a command's place, under a command's name, whose package is gone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Orphan {
    pub exe: PathBuf,
    pub name: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Role {
    Command(Command),
    Orphan(Orphan),
    Standalone,
}

/// What the role is decided from: the process's own facts, injectable for tests.
#[derive(Debug, Clone, Default)]
pub struct Facts {
    /// `std::env::current_exe()`, as reported (None when it fails).
    pub exe: Option<PathBuf>,
    pub argv0: Option<OsString>,
    /// `AGENT_YES_PACKAGE_ROOT`.
    pub root_env: Option<OsString>,
    pub path: Option<OsString>,
    pub cwd: Option<PathBuf>,
}

impl Facts {
    pub fn of_process() -> Facts {
        Facts {
            exe: std::env::current_exe().ok(),
            argv0: std::env::args_os().next(),
            root_env: std::env::var_os(js_fallback::ROOT_ENV),
            path: std::env::var_os("PATH"),
            cwd: std::env::current_dir().ok(),
        }
    }
}

/// The file name without a trailing `.exe` (compared without regard to case,
/// removed on Windows only).
fn stem(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_str()?;
    if cfg!(windows) && name.len() > 4 && name[name.len() - 4..].eq_ignore_ascii_case(".exe") {
        return Some(name[..name.len() - 4].to_string());
    }
    Some(name.to_string())
}

fn is_command_name(name: &str) -> bool {
    COMMANDS.iter().any(|(n, _)| *n == name)
}

/// The variable, when it is valid: not empty, and `V/package.json` is a file.
fn valid_root_env(value: Option<&OsStr>) -> Option<PathBuf> {
    let v = value.filter(|v| !v.is_empty())?;
    let root = PathBuf::from(v);
    root.join("package.json").is_file().then_some(root)
}

/// The record of a commands directory, as the hand-back helper reads it.
fn read_record(record: &Path) -> Option<PathBuf> {
    use std::io::Read;
    let mut bytes = Vec::new();
    std::fs::File::open(record)
        .ok()?
        .take(64 * 1024)
        .read_to_end(&mut bytes)
        .ok()?;
    let text = String::from_utf8(bytes).ok()?;
    let text = text.strip_suffix('\n').unwrap_or(&text);
    let text = text.strip_suffix('\r').unwrap_or(text);
    let root = PathBuf::from(text);
    root.is_absolute().then_some(root)
}

/// What the place of `exe` says.
enum Place {
    /// W1: a root.
    Root(PathBuf),
    /// W1c: a command's place without its package, and why.
    Missing(String),
    Nothing,
}

fn place_of(exe: &Path) -> Place {
    let Some(dir) = exe.parent() else {
        return Place::Nothing;
    };
    let marker = dir.join("package.json").is_file();
    if marker {
        if let Some(root) = dir.parent() {
            if root.join("package.json").is_file() {
                return Place::Root(root.to_path_buf());
            }
        }
    }
    let commands = dir
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.starts_with("commands-"));
    let record = dir.join("package-root");
    let recorded = if commands { read_record(&record) } else { None };
    if let Some(root) = &recorded {
        if root.join("package.json").is_file() {
            return Place::Root(root.clone());
        }
    }
    if marker {
        let parent = dir.parent().unwrap_or(dir);
        return Place::Missing(format!(
            "{} is missing",
            parent.join("package.json").display()
        ));
    }
    if commands {
        return Place::Missing(match recorded {
            None => format!("the record {} cannot be read", record.display()),
            Some(root) => format!(
                "the record {} names {}, which holds no package.json",
                record.display(),
                root.display()
            ),
        });
    }
    Place::Nothing
}

/// W1 and W1c for the file `exe`; None when neither applies.
fn by_place(exe: &Path, facts: &Facts, by: By) -> Option<Role> {
    let name = stem(exe);
    let command = name.as_deref().is_some_and(is_command_name);
    match place_of(exe) {
        Place::Root(root) if command => Some(Role::Command(Command {
            root,
            name: name.unwrap_or_default(),
            by,
        })),
        Place::Root(_) => Some(Role::Standalone),
        Place::Missing(detail) if command => {
            Some(match valid_root_env(facts.root_env.as_deref()) {
                Some(root) => Role::Command(Command {
                    root,
                    name: name.unwrap_or_default(),
                    by: By::Env,
                }),
                None => Role::Orphan(Orphan {
                    exe: exe.to_path_buf(),
                    name: name.unwrap_or_default(),
                    detail,
                }),
            })
        }
        _ => None,
    }
}

/// The first regular file named `name` in the directories of `path` (an empty
/// entry is the working directory; on Windows `.exe` is appended to a name
/// without an extension).
fn search_path(name: &OsStr, path: Option<&OsStr>, cwd: Option<&Path>) -> Option<PathBuf> {
    let mut file = name.to_os_string();
    if cfg!(windows) && Path::new(name).extension().is_none() {
        file.push(".exe");
    }
    for dir in std::env::split_paths(path?) {
        let dir = if dir.as_os_str().is_empty() {
            cwd?.to_path_buf()
        } else {
            dir
        };
        let candidate = dir.join(&file);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn has_separator(s: &OsStr) -> bool {
    let s = s.to_string_lossy();
    s.contains('/') || (cfg!(windows) && s.contains('\\'))
}

/// `std::fs::canonicalize`, without the `\\?\` prefix Windows gives it (a
/// verbatim path takes no `/`, and its `?` would read as rule G3's `package-path`).
fn canonical(p: &Path) -> std::io::Result<PathBuf> {
    let c = std::fs::canonicalize(p)?;
    if cfg!(windows) {
        if let Some(rest) = c.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
            if !rest.starts_with("UNC\\") {
                return Ok(PathBuf::from(rest));
            }
        }
    }
    Ok(c)
}

/// The role, from the given facts (section 2.2).
pub fn role_from(facts: &Facts) -> Role {
    // `exe`, canonical on Linux and macOS.
    let exe = facts.exe.clone().map(|e| {
        if cfg!(unix) {
            std::fs::canonicalize(&e).unwrap_or(e)
        } else {
            e
        }
    });
    match &exe {
        // W1, W1c
        Some(exe) => {
            if let Some(role) = by_place(exe, facts, By::Place) {
                return role;
            }
        }
        // W2
        None => {
            let candidate = facts.argv0.as_deref().and_then(|a| {
                if has_separator(a) {
                    Some(PathBuf::from(a))
                } else {
                    search_path(a, facts.path.as_deref(), facts.cwd.as_deref())
                }
            });
            if let Some(found) = candidate.and_then(|c| canonical(&c).ok()) {
                if let Some(role) = by_place(&found, facts, By::Argv0) {
                    return role;
                }
            }
        }
    }
    // W3
    if let Some(root) = valid_root_env(facts.root_env.as_deref()) {
        let argv0_stem = facts.argv0.as_deref().and_then(|a| stem(Path::new(a)));
        let exe_is_runner = match &exe {
            None => true,
            Some(e) => stem(e).as_deref() == Some(RUNNER_FILE),
        };
        if let Some(name) = argv0_stem.filter(|n| is_command_name(n)) {
            if exe_is_runner {
                return Role::Command(Command {
                    root,
                    name,
                    by: By::Env,
                });
            }
        }
    }
    // W4
    Role::Standalone
}

/// The role of this process.
pub fn role() -> Role {
    role_from(&Facts::of_process())
}

/// The Orphan's one line (2.4), and exit code 127. Reads no argument, starts
/// nothing, writes no file.
pub fn orphan_exit(orphan: &Orphan) -> ! {
    let _ = writeln!(
        std::io::stderr(),
        "agent-yes: this `{}` ({}) is a command of the npm package agent-yes, but the package is not where it should be: {}. Install agent-yes again with the package manager that installed it (bun i -g agent-yes, npm i -g agent-yes, or pnpm add -g agent-yes).",
        orphan.name,
        orphan.exe.display(),
        orphan.detail
    );
    std::process::exit(127)
}

// ---------------------------------------------------------------------------
// The real probes (section 3.8)
// ---------------------------------------------------------------------------

/// The probes of `front_door::decide`, answered from the process, the files
/// and the terminal. Everything is read, nothing is written.
pub struct RealProbes {
    root: PathBuf,
    command: String,
    env: Vec<(OsString, OsString)>,
    cwd: Option<PathBuf>,
    /// `current_exe()` as reported, not canonicalized (rule S11).
    exe: Option<PathBuf>,
    platform: Platform,
    now_ms: f64,
    stdout: (bool, StdoutKind),
    package: std::cell::OnceCell<Option<serde_json::Map<String, serde_json::Value>>>,
    label: std::cell::OnceCell<String>,
    config: std::cell::OnceCell<(Option<ConfigVerdict>, Vec<String>)>,
}

impl RealProbes {
    pub fn of_process(command: &Command) -> RealProbes {
        RealProbes::new(
            command,
            std::env::vars_os().collect(),
            std::env::current_dir().ok(),
            std::env::current_exe().ok(),
            stdout_state(),
        )
    }

    pub fn new(
        command: &Command,
        env: Vec<(OsString, OsString)>,
        cwd: Option<PathBuf>,
        exe: Option<PathBuf>,
        stdout: (bool, StdoutKind),
    ) -> RealProbes {
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as f64)
            .unwrap_or(0.0);
        RealProbes {
            root: command.root.clone(),
            command: command.name.clone(),
            env,
            cwd,
            exe,
            platform: Platform::current(),
            now_ms,
            stdout,
            package: Default::default(),
            label: Default::default(),
            config: Default::default(),
        }
    }

    fn var_os(&self, name: &str) -> Option<&OsStr> {
        let found = |n: &OsStr| {
            if cfg!(windows) {
                n.to_string_lossy().eq_ignore_ascii_case(name)
            } else {
                n == name
            }
        };
        self.env
            .iter()
            .find(|(n, _)| found(n))
            .map(|(_, v)| v.as_os_str())
    }

    fn var(&self, name: &str) -> Option<&str> {
        self.var_os(name).and_then(|v| v.to_str())
    }

    fn set_not_empty(&self, name: &str) -> bool {
        self.var_os(name).is_some_and(|v| !v.is_empty())
    }

    /// home_js: HOME on Linux and macOS, USERPROFILE on Windows, when not empty.
    fn home(&self) -> Option<PathBuf> {
        let name = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        self.var_os(name)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }

    /// ay_home: AGENT_YES_HOME when set, else `<home>/.agent-yes`.
    fn ay_home(&self) -> Option<PathBuf> {
        match self.var_os("AGENT_YES_HOME") {
            Some(v) => Some(PathBuf::from(v)),
            None => self.home().map(|h| h.join(".agent-yes")),
        }
    }

    fn package(&self) -> Option<&serde_json::Map<String, serde_json::Value>> {
        self.package
            .get_or_init(|| {
                let text = std::fs::read_to_string(self.root.join("package.json")).ok()?;
                match serde_json::from_str(&text).ok()? {
                    serde_json::Value::Object(m) => Some(m),
                    _ => None,
                }
            })
            .as_ref()
    }

    fn package_version(&self) -> String {
        self.package()
            .and_then(|p| p.get("version"))
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string()
    }

    fn env_lookup(&self) -> impl Fn(&str) -> Option<String> + '_ {
        move |name| self.var(name).map(str::to_string)
    }

    fn configs(&self) -> &(Option<ConfigVerdict>, Vec<String>) {
        self.config.get_or_init(|| {
            let home = self.home();
            let cwd = self.cwd.clone();
            let mut legacy = Vec::new();
            if let Some(h) = &home {
                legacy.push(h.join(".agent-yes").join("config.ts"));
            }
            if let Some(c) = &cwd {
                legacy.push(c.join("node_modules").join(".agent-yes").join("config.ts"));
                legacy.push(c.join(".agent-yes").join("config.ts"));
            }
            let legacy_ts = legacy.iter().any(|p| exists_no_follow(p));
            let mut files = Vec::new();
            for (place, dir) in [
                (ConfigPlace::Dist, Some(self.root.join("dist"))),
                (ConfigPlace::Home, home),
                (ConfigPlace::Cwd, cwd),
            ] {
                let Some(dir) = dir else { continue };
                for name in CONFIG_NAMES {
                    let file = dir.join(name);
                    if std::fs::metadata(&file).is_ok() {
                        files.push(ConfigFile {
                            place,
                            name: name.to_string(),
                            text: std::fs::read_to_string(&file).ok(),
                        });
                        break;
                    }
                }
            }
            fd::config_state(legacy_ts, &files)
        })
    }
}

fn exists_no_follow(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok()
}

/// Whether stdout is a terminal, and what kind of file it is (`fstat`).
pub fn stdout_state() -> (bool, StdoutKind) {
    use std::io::IsTerminal;
    let tty = std::io::stdout().is_terminal();
    #[cfg(unix)]
    {
        let kind = if tty {
            StdoutKind::Terminal
        } else {
            // SAFETY: fstat on descriptor 1 into a zeroed stat buffer.
            let mut st: libc::stat = unsafe { std::mem::zeroed() };
            if unsafe { libc::fstat(1, &mut st) } != 0 {
                StdoutKind::Other
            } else {
                match st.st_mode & libc::S_IFMT {
                    libc::S_IFIFO => StdoutKind::Fifo,
                    libc::S_IFSOCK => StdoutKind::Socket,
                    _ => StdoutKind::Other,
                }
            }
        };
        (tty, kind)
    }
    #[cfg(not(unix))]
    {
        (
            tty,
            if tty {
                StdoutKind::Terminal
            } else {
                StdoutKind::Other
            },
        )
    }
}

impl Probes for RealProbes {
    fn platform(&self) -> Platform {
        self.platform
    }

    fn kill_switch(&self) -> bool {
        self.var_os("AGENT_YES_NO_NATIVE").is_some()
    }

    fn home_known(&self) -> bool {
        self.home().is_some()
    }

    fn pkg(&self) -> Pkg {
        let Some(pkg) = self.package() else {
            return Pkg::Unreadable;
        };
        if pkg.get("name").and_then(|v| v.as_str()) != Some(PACKAGE_NAME) {
            return Pkg::Name;
        }
        if pkg.get("version").and_then(|v| v.as_str()) != Some(env!("CARGO_PKG_VERSION")) {
            return Pkg::Version;
        }
        let mapped = pkg
            .get("rustify")
            .and_then(|r| r.get("bins"))
            .and_then(|b| b.get(&self.command))
            .is_some_and(|v| v.is_string());
        if !mapped {
            return Pkg::Unmapped;
        }
        if exists_no_follow(&self.root.join(".git")) {
            return Pkg::Git;
        }
        match self.root.to_str() {
            Some(p) if !p.contains('?') && (cfg!(windows) || !p.contains('\\')) => Pkg::Ok,
            _ => Pkg::Path,
        }
    }

    fn version(&self) -> String {
        self.package_version()
    }

    fn build(&self) -> String {
        crate::build_info::BUILD.to_string()
    }

    fn cwd_gone(&self) -> bool {
        self.cwd.is_none()
    }

    fn bun_start(&self) -> Option<BunStart> {
        let cwd = self.cwd.clone().unwrap_or_default();
        let cwd_bunfig = exists_no_follow(&cwd.join("bunfig.toml"));
        let xdg_bunfig = self
            .var_os("XDG_CONFIG_HOME")
            .filter(|x| !x.is_empty())
            .is_some_and(|x| exists_no_follow(&Path::new(x).join(".bunfig.toml")));
        let home_bunfig = self
            .home()
            .is_some_and(|h| exists_no_follow(&h.join(".bunfig.toml")));
        let env: Vec<(&str, &str)> = self
            .env
            .iter()
            .filter_map(|(n, v)| Some((n.to_str()?, v.to_str()?)))
            .collect();
        // Every regular package.json, tsconfig.json and jsconfig.json from the
        // cwd up, read only when B1 to B3 have passed.
        let texts = cwd.ancestors().flat_map(|dir| {
            ["package.json", "tsconfig.json", "jsconfig.json"]
                .into_iter()
                .filter_map(move |name| {
                    let file = dir.join(name);
                    std::fs::metadata(&file)
                        .ok()
                        .filter(|m| m.is_file())
                        .map(|_| std::fs::read_to_string(&file).ok())
                })
        });
        let texts: Vec<Option<String>> = if cwd_bunfig || xdg_bunfig || home_bunfig {
            Vec::new()
        } else {
            texts.collect()
        };
        fd::bun_start_state(
            cwd_bunfig,
            xdg_bunfig,
            home_bunfig,
            env,
            texts.iter().map(|t| t.as_deref()),
            self.platform,
        )
    }

    fn env_utf8(&self) -> bool {
        self.env
            .iter()
            .all(|(n, v)| n.to_str().is_some() && v.to_str().is_some())
    }

    fn env_files(&self) -> EnvFiles {
        let Some(cwd) = &self.cwd else {
            return EnvFiles::None;
        };
        fd::env_files_state(
            |name| {
                let file = cwd.join(name);
                std::fs::symlink_metadata(&file).ok()?;
                Some(std::fs::read(&file).ok())
            },
            self.var("NODE_ENV"),
        )
    }

    fn install_label(&self) -> String {
        self.label
            .get_or_init(|| label(&self.root, &self.env_lookup(), self.platform))
            .clone()
    }

    fn no_exec(&self) -> bool {
        self.var_os("AGENT_YES_NO_EXEC") == Some(OsStr::new("1"))
    }

    fn verbose_env(&self) -> bool {
        self.set_not_empty("VERBOSE")
    }

    fn debug_env(&self) -> bool {
        self.set_not_empty("DEBUG") || self.set_not_empty("DIAGNOSTICS")
    }

    fn tray_env(&self) -> bool {
        self.var_os("AGENT_YES_TRAY") == Some(OsStr::new("1"))
    }

    fn dyld_env(&self) -> bool {
        self.env
            .iter()
            .any(|(n, _)| n.to_string_lossy().starts_with("DYLD_"))
    }

    fn attach_env(&self) -> bool {
        self.var_os("AGENT_YES_ATTACH") == Some(OsStr::new("1"))
    }

    fn stdout_tty(&self) -> bool {
        self.stdout.0
    }

    fn spawn_gate(&self) -> SpawnGate {
        let ay_home = self.var("AGENT_YES_HOME");
        let config_file = self.ay_home().map(|h| h.join("config.json"));
        let text = config_file
            .as_ref()
            .filter(|f| std::fs::metadata(f).is_ok())
            .map(|f| std::fs::read_to_string(f).ok());
        fd::spawn_gate_state(
            self.var("AGENT_YES_MAX_AGENTS"),
            self.var("AGENT_YES_MIN_FREE_MB"),
            ay_home,
            text.as_ref().map(|t| t.as_deref()),
        )
    }

    fn updated_env(&self) -> bool {
        self.set_not_empty("AGENT_YES_UPDATED")
    }

    fn update(&self) -> Update {
        let cache = self.home().and_then(|h| {
            std::fs::read_to_string(h.join(".cache").join("agent-yes").join("update-check.json"))
                .ok()
        });
        let installed = self.package_version();
        let r = real(&self.root);
        let env = self.env_lookup();
        let install = find_global_install(&r, &env, self.platform);
        let writable = install.is_some_and(|m| can_update(m, &r));
        fd::update_state(&fd::UpdateInput {
            now_ms: self.now_ms,
            cache: cache.as_deref(),
            no_update: self.var("AGENT_YES_NO_UPDATE"),
            updated: self.var("AGENT_YES_UPDATED"),
            installed: &installed,
            install,
            writable,
        })
    }

    fn home_dir(&self) -> bool {
        self.home().is_some_and(|h| h.join(".agent-yes").is_dir())
    }

    fn migrated(&self) -> bool {
        self.home()
            .is_some_and(|h| exists_no_follow(&h.join(".agent-yes").join("native-migration-1")))
    }

    fn config(&self) -> Option<ConfigVerdict> {
        self.configs().0
    }

    fn config_stream_clis(&self) -> Vec<String> {
        self.configs().1.clone()
    }

    fn exe_dir_config(&self) -> bool {
        let Some(dir) = self.exe.as_ref().and_then(|e| e.parent()) else {
            return false;
        };
        CONFIG_NAMES.iter().any(|n| exists_no_follow(&dir.join(n)))
    }

    fn cwd_occupied(&self) -> bool {
        let pids_file = self.ay_home().map(|h| h.join("pids.jsonl"));
        let pids = match &pids_file {
            None => None,
            Some(f) => match std::fs::read_to_string(f) {
                Ok(t) => Some(Some(t)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                Err(_) => Some(None),
            },
        };
        let cwd = self
            .cwd
            .as_ref()
            .map(|c| c.to_string_lossy().to_string())
            .unwrap_or_default();
        fd::cwd_occupied_state(
            self.var("AGENT_YES_NO_CWD_WARN"),
            pids.as_ref().map(|p| p.as_deref()),
            process_alive,
            &cwd,
        )
    }

    fn parent_inferable(&self) -> bool {
        let pids_file = self.ay_home().map(|h| h.join("pids.jsonl"));
        let pids = match &pids_file {
            None => None,
            Some(f) => match std::fs::read_to_string(f) {
                Ok(t) => Some(Some(t)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                Err(_) => Some(None),
            },
        };
        fd::parent_inferable_state(
            self.set_not_empty("AGENT_YES_PID"),
            self.var("AGENT_YES_NO_INFER_PARENT"),
            pids.as_ref().map(|p| p.as_deref()),
            || {
                use agent_yes::cli_control::{ancestor_pids_from_table, read_ancestry_table};
                let table = read_ancestry_table()?;
                Some(ancestor_pids_from_table(std::process::id(), &table, 32))
            },
        )
    }

    fn cli_found(&self, cli: &str) -> bool {
        // As the runner's pre-flight (installer::ensure_cli_installed, step 1)
        // and binaryOnPath in ts/forkNested.ts. A config that cannot be read
        // counts as found: the JavaScript then decides as before.
        let binary = match crate::config::get_runtime_cli_config(cli) {
            Ok(c) => c.binary.unwrap_or_else(|| cli.to_string()),
            Err(_) => return true,
        };
        crate::installer::binary_exists(&binary)
    }

    fn stdout_kind(&self) -> StdoutKind {
        self.stdout.1
    }

    fn colour_env(&self) -> bool {
        self.var_os("FORCE_COLOR").is_some()
            || self.var_os("NO_COLOR").is_some()
            || match self.var_os("TERM") {
                None => true,
                Some(t) => t == "dumb",
            }
    }
}

/// `kill(pid, 0)` succeeds or fails with EPERM.
fn process_alive(pid: i64) -> bool {
    #[cfg(unix)]
    {
        // 0, negative and out-of-range pids name a group or every process,
        // not one process, so they would always look alive.
        let Some(pid) = libc::pid_t::try_from(pid).ok().filter(|p| *p > 0) else {
            return false;
        };
        // SAFETY: signal 0 only asks whether the process exists.
        if unsafe { libc::kill(pid, 0) } == 0 {
            return true;
        }
        std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        true
    }
}

// ---------------------------------------------------------------------------
// The install label (section 5.2)
// ---------------------------------------------------------------------------

/// The canonical path, or `p` when it cannot be had; without `\\?\` on Windows.
fn real(p: &Path) -> PathBuf {
    match std::fs::canonicalize(p) {
        Ok(r) => {
            let s = r.to_string_lossy();
            match s.strip_prefix(r"\\?\") {
                Some(rest) if cfg!(windows) => PathBuf::from(rest),
                _ => r,
            }
        }
        Err(_) => p.to_path_buf(),
    }
}

fn slash(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

fn norm(p: &Path, platform: Platform) -> String {
    let s = slash(p);
    if platform == Platform::Win32 {
        s.to_lowercase()
    } else {
        s
    }
}

/// Node's path.resolve(dir, x): joined, then `.` and `..` taken out lexically.
fn resolve(dir: &Path, x: &str) -> PathBuf {
    let joined = dir.join(x);
    let mut out = PathBuf::new();
    for part in joined.components() {
        match part {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// The targets a command shim names (ts/globalInstaller.ts shimTargets).
fn shim_targets(file: &Path) -> Vec<PathBuf> {
    let Ok(text) = std::fs::read_to_string(file) else {
        return Vec::new();
    };
    let dir = file.parent().unwrap_or(Path::new(""));
    let mut out = Vec::new();
    let declared = regex::Regex::new(r"(?m)^# cmd-shim-target=(.+)$").unwrap();
    if let Some(m) = declared.captures(&text) {
        let t = m[1].trim();
        if !t.is_empty() {
            out.push(PathBuf::from(t));
        }
    }
    let basedir = regex::Regex::new(r#""\$basedir/([^"]+)""#).unwrap();
    for m in basedir.captures_iter(&text) {
        out.push(resolve(dir, &m[1]));
    }
    let dp0 = regex::Regex::new(r#""%(?:~dp0|dp0%)\\([^"]+)""#).unwrap();
    for m in dp0.captures_iter(&text) {
        out.push(resolve(dir, &m[1].replace('\\', "/")));
    }
    out
}

/// The command names in the `bin` of `r/package.json`, in file order.
fn commands_of(r: &Path) -> Vec<String> {
    let Ok(text) = std::fs::read_to_string(r.join("package.json")) else {
        return Vec::new();
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else {
        return Vec::new();
    };
    match v.get("bin") {
        Some(serde_json::Value::String(_)) => r
            .file_name()
            .map(|n| vec![n.to_string_lossy().to_string()])
            .unwrap_or_default(),
        Some(serde_json::Value::Object(m)) => m.keys().cloned().collect(),
        _ => Vec::new(),
    }
}

fn inside(d: &Path, parent: &Path, platform: Platform) -> bool {
    let p = norm(parent, platform);
    norm(d, platform).starts_with(&format!("{}/", p.trim_end_matches('/')))
}

/// find_global_install of section 5.2: `bun`, `npm` or `pnpm`.
pub fn find_global_install(
    r: &Path,
    env: &dyn Fn(&str) -> Option<String>,
    platform: Platform,
) -> Option<&'static str> {
    let modules = r.parent()?;
    if modules.file_name()? != "node_modules" {
        return None;
    }
    let nm = norm(modules, platform);
    if nm.ends_with("/install/global/node_modules") || nm == "install/global/node_modules" {
        return Some("bun");
    }
    if let Some(dir) = env("BUN_INSTALL_GLOBAL_DIR").filter(|d| !d.is_empty()) {
        if nm == norm(&real(Path::new(&dir)).join("node_modules"), platform) {
            return Some("bun");
        }
    }
    let commands = commands_of(r);
    if let Some(pnpm_home) = env("PNPM_HOME").filter(|d| !d.is_empty()) {
        let home = PathBuf::from(&pnpm_home);
        for dir in [home.join("bin"), home.clone()] {
            for name in &commands {
                for t in shim_targets(&dir.join(name)) {
                    if inside(&real(&t), r, platform) {
                        return Some("pnpm");
                    }
                }
            }
        }
    }
    let pnpm_store = regex::Regex::new(r"/global/[0-9]+/(node_modules/)?\.pnpm/").unwrap();
    if pnpm_store.is_match(&norm(r, platform)) {
        return Some("pnpm");
    }
    if platform == Platform::Win32 {
        let prefix = modules.parent()?;
        let marker = format!("node_modules/{}/", r.file_name()?.to_string_lossy()).to_lowercase();
        for name in &commands {
            if let Ok(text) = std::fs::read_to_string(prefix.join(format!("{name}.cmd"))) {
                if text.replace('\\', "/").to_lowercase().contains(&marker) {
                    return Some("npm");
                }
            }
        }
        return None;
    }
    let lib = modules.parent()?;
    if lib.file_name()? != "lib" {
        return None;
    }
    let bin = lib.parent()?.join("bin");
    for name in &commands {
        let Ok(t) = std::fs::canonicalize(bin.join(name)) else {
            continue;
        };
        if inside(&t, r, platform) {
            return Some("npm");
        }
    }
    None
}

/// label(root) of section 5.2.
pub fn label(root: &Path, env: &dyn Fn(&str) -> Option<String>, platform: Platform) -> String {
    let r = real(root);
    if !slash(&r.join("dist")).contains("node_modules") {
        return "source".to_string();
    }
    if let Some(m) = find_global_install(&r, env, platform) {
        return m.to_string();
    }
    let p = slash(&r).to_lowercase();
    let matches = |re: &str| regex::Regex::new(re).unwrap().is_match(&p);
    if p.contains("/_npx/") {
        return "npx".to_string();
    }
    if matches(r"/bunx-[^/]+/node_modules/") {
        return "bunx".to_string();
    }
    if p.contains("/pnpm/dlx/") {
        return "pnpm dlx".to_string();
    }
    if matches(r"/store/v[0-9]+/links/") {
        return "pnpm".to_string();
    }
    if matches(r"/yarn/(data/)?global/node_modules/") {
        return "yarn".to_string();
    }
    let in_modules = r
        .parent()
        .and_then(|m| m.file_name())
        .is_some_and(|n| n == "node_modules");
    if in_modules { "project" } else { "unknown" }.to_string()
}

/// can_update of section 6: the directories an install writes are writable.
fn can_update(manager: &str, r: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let writable = |p: &Path| {
            let Ok(c) = std::ffi::CString::new(p.as_os_str().as_bytes()) else {
                return false;
            };
            // SAFETY: access() reads the NUL-terminated path only.
            unsafe { libc::access(c.as_ptr(), libc::W_OK) == 0 }
        };
        let Some(parent) = r.parent() else {
            return false;
        };
        if !writable(parent) {
            return false;
        }
        if manager == "npm" {
            let prefix = r.ancestors().nth(3);
            return prefix.is_some_and(|p| writable(&p.join("bin")));
        }
        true
    }
    #[cfg(not(unix))]
    {
        let _ = (manager, r);
        true
    }
}

// ---------------------------------------------------------------------------
// The outcomes (section 3.3)
// ---------------------------------------------------------------------------

/// `Outcome` after the clap check of 3.7: a native start carries the parsed
/// arguments, and the banner line to print before the runner starts.
pub enum Checked {
    Answer(String),
    Native {
        args: crate::cli::Args,
        banner: String,
    },
    NativeSubcommand(Vec<String>),
    HandBack(Reason),
}

/// The clap check of 3.7 for a native vector.
pub fn runner_accepts(vector: &[String]) -> Option<crate::cli::Args> {
    use clap::Parser;
    crate::cli::Args::try_parse_from(
        std::iter::once(RUNNER_FILE.to_string()).chain(vector.iter().cloned()),
    )
    .ok()
}

/// Builds the real probes, decides, and runs the clap check.
pub fn decide_and_check(command: &Command) -> Checked {
    let probes = RealProbes::of_process(command);
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    check(fd::decide(&command.name, &args, &probes), &probes)
}

fn check(outcome: Outcome, probes: &dyn Probes) -> Checked {
    match outcome {
        Outcome::Answer(text) => Checked::Answer(text),
        Outcome::HandBack(reason) => Checked::HandBack(reason),
        Outcome::Native(vector) if fd::is_native_subcommand(&vector) => {
            Checked::NativeSubcommand(vector)
        }
        Outcome::Native(vector) => match runner_accepts(&vector) {
            None => Checked::HandBack(Reason::RunnerUsage),
            Some(args) => Checked::Native {
                args,
                banner: fd::banner_line(
                    &chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
                    &probes.version(),
                    &probes.install_label(),
                ),
            },
        },
    }
}

/// Takes the launcher's two variables out of this process's environment: the
/// trace variable, and the root variable when it names this root.
pub fn forget_launcher_env(command: &Command) {
    let names_root = js_fallback::names_root(&command.root);
    std::env::remove_var(js_fallback::TRACE_ENV);
    if names_root {
        std::env::remove_var(js_fallback::ROOT_ENV);
    }
}

/// The native answer: the text on stdout, exit 0.
pub fn answer(command: &Command, text: &str) -> ! {
    forget_launcher_env(command);
    write_stdout(text);
    std::process::exit(0)
}

/// Before a native start: the launcher's variables go, and the banner line the
/// JavaScript would have printed is printed.
pub fn start_native(command: &Command, banner: &str) {
    forget_launcher_env(command);
    write_stdout(banner);
}

// ---------------------------------------------------------------------------
// The hand-back (section 4)
// ---------------------------------------------------------------------------

/// Starts `<root>/dist/agent-yes.js` with the unchanged arguments (4.1).
pub fn hand_back(command: &Command, reason: Reason) -> ! {
    agent_yes::own_env::hold();
    if std::env::var_os(js_fallback::TRACE_ENV).is_some_and(|v| !v.is_empty()) {
        let _ = writeln!(std::io::stderr(), "agent-yes: hand-back: {}", reason.code());
    }
    let path = std::env::var_os("PATH");
    let home_name = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let home = std::env::var_os(home_name)
        .filter(|h| !h.is_empty())
        .map(PathBuf::from);
    if !bun_on_path(path.as_deref(), std::env::current_dir().ok().as_deref()) {
        let bun_install = std::env::var_os("BUN_INSTALL").map(PathBuf::from);
        if let Some(dir) = find_bun(bun_install.as_deref(), home.as_deref(), &command.root) {
            std::env::set_var("PATH", appended_path(path.as_deref(), &dir));
        }
    }
    if command.by == By::Argv0 {
        std::env::set_var(js_fallback::ROOT_ENV, &command.root);
    }
    let entry = COMMANDS
        .iter()
        .find(|(n, _)| *n == command.name)
        .map(|(_, e)| *e)
        .unwrap_or(COMMANDS[0].1);
    js_fallback::run(entry)
}

/// This command, to be started again with other arguments.
pub struct Itself {
    program: PathBuf,
    #[cfg(unix)]
    name: OsString,
}

impl Itself {
    /// To be asked at the start: an update can replace the program while it runs.
    pub fn now() -> Option<Self> {
        let name = std::env::args_os().next()?;
        let program = std::env::current_exe().unwrap_or_else(|_| PathBuf::from(&name));
        Some(Itself {
            program,
            #[cfg(unix)]
            name: match has_separator(&name) {
                true => std::path::absolute(&name).ok()?.into(),
                false => name,
            },
        })
    }

    /// The program, or the `ay` on PATH where that is not there any more.
    fn command(&self) -> Option<std::process::Command> {
        use agent_yes::own_env::{own_path, own_var};
        use std::process::Command;
        let is_there = self.program.is_file();
        let mut again = if is_there {
            Command::new(&self.program)
        } else {
            let path = own_path(&own_var("PATH")?);
            Command::new(search_path(OsStr::new("ay"), Some(&path), None)?)
        };
        #[cfg(unix)]
        if is_there {
            std::os::unix::process::CommandExt::arg0(&mut again, &self.name);
        }
        if !is_there {
            again.env_remove(js_fallback::ROOT_ENV);
        }
        Some(again)
    }

    /// Starts it with `args`, to go on by itself: in a session of its own, without
    /// this terminal or anything else that is open here, such as the lock of a
    /// script, and in `dir` if there is one. False when it does not start.
    pub fn start_in_background(&self, args: &[String], dir: Option<&Path>) -> bool {
        use std::process::Stdio;
        let Some(mut again) = self.command() else {
            return false;
        };
        again.args(args).stderr(Stdio::null());
        again.stdin(Stdio::null()).stdout(Stdio::null());
        if let Some(dir) = dir {
            // All that is relative is so to this directory.
            again.current_dir(std::path::absolute(dir).unwrap_or_else(|_| dir.into()));
            for name in ["AGENT_YES_HOME", "AGENT_YES_UI_DIR"] {
                let here = std::env::var_os(name).filter(|it| !it.is_empty());
                if let Some(path) = here.and_then(|it| std::path::absolute(it).ok()) {
                    again.env(name, path);
                }
            }
        }
        // It notes the directory.
        agent_yes::own_env::self_env(&mut again);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            let open: Vec<i32> = match std::fs::read_dir("/dev/fd") {
                Ok(open) => open
                    .flatten()
                    .filter_map(|fd| fd.file_name().to_str()?.parse().ok())
                    .collect(),
                Err(_) => (3..256).collect(),
            };
            // SAFETY: the new process makes only async-signal-safe calls, and none of
            // them allocates.
            unsafe {
                again.pre_exec(move || {
                    // The one between them ends at once. So this one, which can go on
                    // for long, has no child to wait for.
                    match libc::fork() {
                        -1 => return Err(std::io::Error::last_os_error()),
                        0 => {}
                        _ => libc::_exit(0),
                    }
                    for fd in open.iter().filter(|fd| **fd > 2) {
                        libc::fcntl(*fd, libc::F_SETFD, libc::FD_CLOEXEC);
                    }
                    match libc::setsid() {
                        -1 => Err(std::io::Error::last_os_error()),
                        _ => Ok(()),
                    }
                })
            };
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
            use windows_sys::Win32::System::Console::{
                GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
            };
            // A new process gets every handle that can be inherited, whatever its own
            // three are. Whoever reads this command's output would wait for both.
            for handle in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
                // SAFETY: it marks a handle of this process, and fails where there is none.
                unsafe { SetHandleInformation(GetStdHandle(handle), HANDLE_FLAG_INHERIT, 0) };
            }
            const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
            // A console without a window. The JavaScript this starts would open a
            // window of its own if there were none.
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            again.creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
        }
        let Ok(mut started) = again.spawn() else {
            return false;
        };
        if cfg!(unix) {
            let _ = started.wait(); // the one between them
        }
        true
    }
}

fn is_executable_file(p: &Path) -> bool {
    let Ok(m) = std::fs::metadata(p) else {
        return false;
    };
    if !m.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        m.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Whether `env` (Linux, macOS) or the helper's lookup (Windows) finds bun on PATH.
pub fn bun_on_path(path: Option<&OsStr>, cwd: Option<&Path>) -> bool {
    let Some(path) = path else {
        return false;
    };
    for dir in std::env::split_paths(path) {
        if cfg!(windows) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            let pathext = std::env::var("PATHEXT").unwrap_or_else(|_| {
                ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC".to_string()
            });
            for ext in pathext.split(';') {
                let lower = ext.to_ascii_lowercase();
                if [".com", ".exe", ".bat", ".cmd"].contains(&lower.as_str())
                    && dir.join(format!("bun{ext}")).is_file()
                {
                    return true;
                }
            }
        } else {
            let dir = if dir.as_os_str().is_empty() {
                match cwd {
                    Some(c) => c.to_path_buf(),
                    None => continue,
                }
            } else {
                dir
            };
            if is_executable_file(&dir.join("bun")) {
                return true;
            }
        }
    }
    false
}

/// The directory of bun in its usual places (4.4), when PATH has none.
pub fn find_bun(bun_install: Option<&Path>, home: Option<&Path>, root: &Path) -> Option<PathBuf> {
    let exe = if cfg!(windows) { "bun.exe" } else { "bun" };
    let ok = |p: &Path| {
        if cfg!(windows) {
            p.is_file()
        } else {
            is_executable_file(p)
        }
    };
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(b) = bun_install.filter(|b| b.is_absolute()) {
        candidates.push(b.join("bin").join(exe));
    }
    if let Some(h) = home {
        candidates.push(h.join(".bun").join("bin").join(exe));
    }
    let up = |n: usize| root.ancestors().nth(n).map(Path::to_path_buf);
    let names = |p: Option<PathBuf>| -> Vec<String> {
        p.map(|p| {
            p.components()
                .map(|c| c.as_os_str().to_string_lossy().to_string())
                .collect()
        })
        .unwrap_or_default()
    };
    let modules = names(up(1));
    if modules.len() >= 3 && modules[modules.len() - 3..] == ["install", "global", "node_modules"] {
        if let Some(base) = up(4) {
            candidates.push(base.join("bin").join(exe));
        }
    }
    if cfg!(windows) {
        if let Some(prefix) = up(2) {
            candidates.push(prefix.join("bun.cmd"));
            candidates.push(prefix.join("bun.exe"));
        }
    } else {
        if up(2).is_some_and(|l| l.file_name().is_some_and(|n| n == "lib")) {
            if let Some(prefix) = up(3) {
                candidates.push(prefix.join("bin").join("bun"));
            }
        }
        candidates.push(PathBuf::from("/usr/local/bin/bun"));
        candidates.push(PathBuf::from("/opt/homebrew/bin/bun"));
    }
    candidates
        .into_iter()
        .find(|c| ok(c))
        .and_then(|c| c.parent().map(Path::to_path_buf))
}

/// PATH with `dir` at its end (4.4).
pub fn appended_path(path: Option<&OsStr>, dir: &Path) -> OsString {
    let sep = if cfg!(windows) { ";" } else { ":" };
    let mut out = match path.filter(|p| !p.is_empty()) {
        Some(p) => {
            let mut o = p.to_os_string();
            o.push(sep);
            o
        }
        None if cfg!(windows) => OsString::new(),
        None => OsString::from("/usr/bin:/bin:"),
    };
    out.push(dir.as_os_str());
    out
}

// ---------------------------------------------------------------------------
// delegate_to_js in the Standalone role: the self-check (8.3)
// ---------------------------------------------------------------------------

#[derive(Debug, PartialEq, Eq)]
pub enum DelegateError {
    /// Not found on PATH, or PATH is not set: today's message, 127.
    NotFound,
    /// Steps 3 and 4: this message, 127.
    Refused(String),
}

fn same_name(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

/// The full path `cli::delegate_to_js` may start for `launcher`, or why not.
pub fn delegate_target(
    sub: &str,
    launcher: &str,
    js_cli_set: bool,
    exe: Option<&Path>,
    path: Option<&OsStr>,
    cwd: Option<&Path>,
) -> Result<PathBuf, DelegateError> {
    // 2. A full path.
    let target = if has_separator(OsStr::new(launcher)) {
        PathBuf::from(launcher)
    } else {
        let mut file = OsString::from(launcher);
        if cfg!(windows) && Path::new(launcher).extension().is_none() {
            file.push(".exe");
        }
        let path = path.ok_or(DelegateError::NotFound)?;
        let mut found = None;
        for dir in std::env::split_paths(path) {
            let dir = if dir.as_os_str().is_empty() {
                match cwd {
                    Some(c) => c.to_path_buf(),
                    None => continue,
                }
            } else {
                dir
            };
            let candidate = dir.join(&file);
            let usable = if cfg!(windows) {
                candidate.is_file()
            } else {
                is_executable_file(&candidate)
            };
            if usable {
                found = Some(candidate);
                break;
            }
        }
        found.ok_or(DelegateError::NotFound)?
    };
    let launcher_stem = stem(Path::new(launcher)).unwrap_or_else(|| launcher.to_string());
    // 3. This binary is itself named as the launcher.
    if !js_cli_set {
        if let Some(exe) = exe {
            let names = [
                stem(exe),
                std::fs::canonicalize(exe).ok().and_then(|c| stem(&c)),
            ];
            if names.iter().flatten().any(|n| same_name(n, &launcher_stem)) {
                return Err(DelegateError::Refused(format!(
                    "agent-yes: '{sub}' is a management subcommand of the JS CLI, but this binary is itself named '{launcher}' ({}) and has no npm package around it. Install the npm package (bun i -g agent-yes), or set AGENT_YES_JS_CLI to the JS launcher.",
                    exe.display()
                )));
            }
        }
    }
    // 4. The target is this binary, or that cannot be told.
    let same = match exe {
        None => true,
        Some(exe) => match (std::fs::canonicalize(&target), std::fs::canonicalize(exe)) {
            (Ok(a), Ok(b)) => same_name(&a.to_string_lossy(), &b.to_string_lossy()),
            _ => false,
        },
    };
    if same {
        return Err(DelegateError::Refused(format!(
            "agent-yes: '{sub}' is a management subcommand of the JS CLI, but '{launcher}' is this same binary ({}). Install the npm package (bun i -g agent-yes), or set AGENT_YES_JS_CLI to the JS launcher.",
            exe.map(|e| e.display().to_string())
                .unwrap_or_else(|| "its path is unknown".to_string())
        )));
    }
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[cfg(unix)]
    #[test]
    fn a_pid_that_names_no_single_process_is_not_alive() {
        assert!(!process_alive(0));
        assert!(!process_alive(-1));
        assert!(!process_alive(i64::from(i32::MAX) + 1));
        assert!(process_alive(i64::from(std::process::id())));
    }

    fn tmp() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    fn real_dir(t: &tempfile::TempDir) -> PathBuf {
        canonical(t.path()).unwrap()
    }

    fn write(p: &Path, text: &str) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }

    fn package(root: &Path) {
        write(
            &root.join("package.json"),
            &format!(
                r#"{{"name":"agent-yes","version":"{}","bin":{{"agent-yes":"dist/agent-yes.js","ay":"rustify/ay"}},"rustify":{{"bins":{{"ay":"agent-yes-native"}}}}}}"#,
                env!("CARGO_PKG_VERSION")
            ),
        );
    }

    fn facts(exe: Option<&Path>, argv0: &str, root_env: Option<&Path>) -> Facts {
        Facts {
            exe: exe.map(Path::to_path_buf),
            argv0: Some(OsString::from(argv0)),
            root_env: root_env.map(|r| r.as_os_str().to_os_string()),
            path: None,
            cwd: None,
        }
    }

    fn command(root: &Path, by: By) -> Role {
        Role::Command(Command {
            root: root.to_path_buf(),
            name: "ay".to_string(),
            by,
        })
    }

    /// The layouts of section 2.3, one assertion per row that can be built here.
    #[test]
    fn front_door_role_on_the_layouts_of_2_3() {
        let t = tmp();
        let base = real_dir(&t);
        let root = base.join("lib/node_modules/agent-yes");
        package(&root);
        write(&root.join("rustify/package.json"), r#"{"type":"commonjs"}"#);
        write(&root.join("rustify/ay"), "");
        let pp = base.join("lib/node_modules/agent-yes-linux-x64/bin/agent-yes-native");
        write(&pp, "");
        let cd = base.join("cache/agent-yes/bin/1/commands-0123456789ab");
        write(&cd.join("ay"), "");
        write(&cd.join("package-root"), &format!("{}\n", root.display()));

        // W1a: <root>/rustify/ay, with and without the variable.
        let exe = root.join("rustify/ay");
        assert_eq!(
            role_from(&facts(Some(&exe), "ay", None)),
            command(&root, By::Place)
        );
        assert_eq!(
            role_from(&facts(Some(&exe), "ay", Some(&root))),
            command(&root, By::Place)
        );
        // W1b: <cd>/ay, the record names the root.
        assert_eq!(
            role_from(&facts(Some(&cd.join("ay")), "/x/ay", None)),
            command(&root, By::Place)
        );
        // W3: the launcher starts the platform package's file as `ay`.
        assert_eq!(
            role_from(&facts(Some(&pp), "ay", Some(&root))),
            command(&root, By::Env)
        );
        // W4: the runner the JavaScript starts by its full path, the variable inherited or not.
        let runner_argv0 = pp.to_string_lossy().to_string();
        assert_eq!(
            role_from(&facts(Some(&pp), &runner_argv0, Some(&root))),
            Role::Standalone
        );
        assert_eq!(
            role_from(&facts(Some(&pp), &runner_argv0, None)),
            Role::Standalone
        );
        // W4: the launcher's variable without a command's name.
        assert_eq!(
            role_from(&facts(Some(&pp), "agent-yes", Some(&root))),
            Role::Standalone
        );
        // W4: a dev build, a cargo install.
        let dev = base.join("rs/target/release/agent-yes");
        write(&dev, "");
        assert_eq!(
            role_from(&facts(Some(&dev), "ay", Some(&root))),
            Role::Standalone
        );
        // W1, another name at a command's place: Standalone.
        let other = root.join("rustify/agent-yes-copy");
        write(&other, "");
        assert_eq!(
            role_from(&facts(Some(&other), "ay", None)),
            Role::Standalone
        );
        // W1 through a symbolic link: the canonical path decides.
        #[cfg(unix)]
        {
            let link = base.join("bin/ay");
            std::fs::create_dir_all(link.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(&exe, &link).unwrap();
            assert_eq!(
                role_from(&facts(Some(&link), "ay", None)),
                command(&root, By::Place)
            );
        }
    }

    #[test]
    fn front_door_role_orphans_and_w1c() {
        let t = tmp();
        let base = real_dir(&t);
        let gone = base.join("gone/agent-yes");
        let other = base.join("other/agent-yes");
        package(&other);

        // <root>/rustify/ay whose package.json is gone.
        let exe = gone.join("rustify/ay");
        write(&gone.join("rustify/package.json"), "{}");
        write(&exe, "");
        let detail = format!("{} is missing", gone.join("package.json").display());
        assert_eq!(
            role_from(&facts(Some(&exe), "ay", None)),
            Role::Orphan(Orphan {
                exe: exe.clone(),
                name: "ay".into(),
                detail
            })
        );
        // W1c with a valid variable: a Command found by the variable.
        assert_eq!(
            role_from(&facts(Some(&exe), "ay", Some(&other))),
            command(&other, By::Env)
        );

        // A commands directory without its record.
        let cd = base.join("cache/commands-aaaa");
        let ay = cd.join("ay");
        write(&ay, "");
        let record = cd.join("package-root");
        assert_eq!(
            role_from(&facts(Some(&ay), &ay.to_string_lossy(), None)),
            Role::Orphan(Orphan {
                exe: ay.clone(),
                name: "ay".into(),
                detail: format!("the record {} cannot be read", record.display())
            })
        );
        // A record that names a directory without package.json.
        write(&record, &format!("{}\r\n", gone.display()));
        assert_eq!(
            role_from(&facts(Some(&ay), &ay.to_string_lossy(), Some(&gone))),
            Role::Orphan(Orphan {
                exe: ay.clone(),
                name: "ay".into(),
                detail: format!(
                    "the record {} names {}, which holds no package.json",
                    record.display(),
                    gone.display()
                )
            })
        );
        // A relative record cannot be read as one.
        write(&record, "relative/dir\n");
        assert!(matches!(
            role_from(&facts(Some(&ay), "ay", None)),
            Role::Orphan(Orphan { detail, .. }) if detail.ends_with("cannot be read")
        ));
        // Not a command's name: no W1c, and W3 does not apply either.
        let copy = cd.join("agent-yes");
        write(&copy, "");
        assert_eq!(
            role_from(&facts(Some(&copy), "ay", Some(&other))),
            Role::Standalone
        );
        // A directory that is not named commands-…: nothing.
        let plain = base.join("cache/agent-yes-linux-x64");
        write(&plain, "");
        assert_eq!(
            role_from(&facts(Some(&plain), "/x", None)),
            Role::Standalone
        );
    }

    #[test]
    fn front_door_role_from_argv0_when_the_exe_is_unknown() {
        let t = tmp();
        let base = real_dir(&t);
        let root = base.join("pkg/agent-yes");
        package(&root);
        write(&root.join("rustify/package.json"), "{}");
        // The PATH search appends `.exe` on Windows, as the system does.
        let exe = root.join(if cfg!(windows) {
            "rustify/ay.exe"
        } else {
            "rustify/ay"
        });
        write(&exe, "");
        // W2 by a path.
        assert_eq!(
            role_from(&facts(None, &exe.to_string_lossy(), None)),
            command(&root, By::Argv0)
        );
        // W2 by a PATH search.
        let mut f = facts(None, "ay", None);
        f.path = Some(std::env::join_paths([base.join("nothing"), root.join("rustify")]).unwrap());
        assert_eq!(role_from(&f), command(&root, By::Argv0));
        // Nothing found: W3 with the variable, else Standalone.
        let mut f = facts(None, "ay", Some(&root));
        f.path = Some(OsString::from(base.join("nothing")));
        assert_eq!(role_from(&f), command(&root, By::Env));
        let mut f = facts(None, "ay", None);
        f.path = None;
        assert_eq!(role_from(&f), Role::Standalone);
    }

    fn probes_with(
        root: &Path,
        env: &[(&str, &str)],
        cwd: &Path,
        exe: Option<&Path>,
    ) -> RealProbes {
        RealProbes::new(
            &Command {
                root: root.to_path_buf(),
                name: "ay".into(),
                by: By::Place,
            },
            env.iter()
                .map(|(k, v)| (OsString::from(k), OsString::from(v)))
                .collect(),
            Some(cwd.to_path_buf()),
            exe.map(Path::to_path_buf),
            (true, StdoutKind::Terminal),
        )
    }

    /// A tree of probes.json under `base`: directories, files with text, links.
    fn build_tree(base: &Path, tree: &Value) {
        for entry in tree.as_array().unwrap() {
            let p = base.join(entry["path"].as_str().unwrap());
            if entry["dir"].as_bool() == Some(true) {
                std::fs::create_dir_all(&p).unwrap();
            } else if let Some(link) = entry["link"].as_str() {
                std::fs::create_dir_all(p.parent().unwrap()).unwrap();
                // A link target starting with `/` is inside the tree.
                let target = match link.strip_prefix('/') {
                    Some(inside) => base.join(inside),
                    None => PathBuf::from(link),
                };
                #[cfg(unix)]
                std::os::unix::fs::symlink(target, &p).unwrap();
                #[cfg(not(unix))]
                let _ = target;
            } else {
                let text = entry["text"].as_str().unwrap_or("");
                write(&p, &text.replace("{T}", &base.to_string_lossy()));
            }
        }
    }

    fn probes_json() -> Value {
        serde_json::from_str(include_str!("../../tests/fixtures/front-door/probes.json")).unwrap()
    }

    /// The real install label on the trees of probes.json (POSIX layouts).
    #[cfg(unix)]
    #[test]
    fn front_door_probes_install_label() {
        for v in probes_json()["installLabel"].as_array().unwrap() {
            if v["windows"].as_bool() == Some(true) {
                continue;
            }
            let t = tmp();
            let base = real_dir(&t);
            build_tree(&base, &v["tree"]);
            let env: Vec<(String, String)> = v["env"]
                .as_object()
                .unwrap()
                .iter()
                .map(|(k, x)| {
                    let x = x.as_str().unwrap().replace("{T}", &base.to_string_lossy());
                    (k.clone(), x)
                })
                .collect();
            let lookup = |name: &str| env.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone());
            let root = base.join(v["root"].as_str().unwrap());
            let got = label(&root, &lookup, Platform::Linux);
            assert_eq!(got, v["expected"].as_str().unwrap(), "{}", v["name"]);
        }
    }

    #[test]
    fn front_door_probes_home_dir_and_exe_dir_config() {
        for v in probes_json()["homeDir"].as_array().unwrap() {
            let t = tmp();
            let base = real_dir(&t);
            if cfg!(not(unix)) && v.to_string().contains("\"link\"") {
                continue;
            }
            build_tree(&base, &v["tree"]);
            let home = base.join("h");
            let home_s = home.to_string_lossy().to_string();
            let p = probes_with(
                &base,
                &[("HOME", &home_s), ("USERPROFILE", &home_s)],
                &base,
                None,
            );
            assert_eq!(
                p.home_dir(),
                v["expected"].as_bool().unwrap(),
                "{}",
                v["name"]
            );
        }
        for v in probes_json()["exeDirConfig"].as_array().unwrap() {
            let t = tmp();
            let base = real_dir(&t);
            if cfg!(not(unix)) && v.to_string().contains("\"link\"") {
                continue;
            }
            build_tree(&base, &v["tree"]);
            let exe = base.join("e").join("ay");
            let p = probes_with(&base, &[], &base, Some(&exe));
            assert_eq!(
                p.exe_dir_config(),
                v["expected"].as_bool().unwrap(),
                "{}",
                v["name"]
            );
        }
    }

    /// The real spawn-gate and pid-index probes against files in a temporary home.
    #[test]
    fn front_door_probes_spawn_gate_and_cwd_occupied() {
        for v in probes_json()["spawnGate"].as_array().unwrap() {
            // AGENT_YES_HOME set and empty: relative to the cwd, nothing to build.
            let t = tmp();
            let base = real_dir(&t);
            let ay_home = base.join("ay-home");
            std::fs::create_dir_all(&ay_home).unwrap();
            match &v["config"] {
                Value::String(s) if s == "absent" => {}
                Value::Null => std::fs::write(ay_home.join("config.json"), [0xff, 0xfe]).unwrap(),
                Value::String(s) => std::fs::write(ay_home.join("config.json"), s).unwrap(),
                _ => unreachable!(),
            }
            let ay_home_s = ay_home.to_string_lossy().to_string();
            let mut env: Vec<(&str, &str)> = Vec::new();
            match v["ayHome"].as_str() {
                Some("") => env.push(("AGENT_YES_HOME", "")),
                _ => env.push(("AGENT_YES_HOME", &ay_home_s)),
            }
            if let Some(m) = v["maxAgents"].as_str() {
                env.push(("AGENT_YES_MAX_AGENTS", m));
            }
            if let Some(m) = v["minFreeMb"].as_str() {
                env.push(("AGENT_YES_MIN_FREE_MB", m));
            }
            let p = probes_with(&base, &env, &base, None);
            let want = match v["expected"].as_str().unwrap() {
                "off" => SpawnGate::Off,
                "configured" => SpawnGate::Configured,
                _ => SpawnGate::AyHomeEmpty,
            };
            assert_eq!(p.spawn_gate(), want, "{v}");
        }
        // The pid index: this process is alive, pid 2147483647 is taken for dead.
        let t = tmp();
        let base = real_dir(&t);
        let ay_home = base.join("ay-home");
        std::fs::create_dir_all(&ay_home).unwrap();
        let work = base.join("work");
        std::fs::create_dir_all(&work).unwrap();
        let ay_home_s = ay_home.to_string_lossy().to_string();
        let env = [("AGENT_YES_HOME", ay_home_s.as_str())];
        let p = probes_with(&base, &env, &work, None);
        assert!(!p.cwd_occupied(), "no pids.jsonl");
        let me = std::process::id();
        std::fs::write(
            ay_home.join("pids.jsonl"),
            format!("{}\n", serde_json::json!({ "pid": me, "cwd": work })),
        )
        .unwrap();
        let p = probes_with(&base, &env, &work, None);
        assert!(p.cwd_occupied(), "a live agent here");
        std::fs::write(
            ay_home.join("pids.jsonl"),
            format!(
                "{}\n",
                serde_json::json!({ "pid": me, "cwd": work, "status": "exited" })
            ),
        )
        .unwrap();
        let p = probes_with(&base, &env, &work, None);
        assert!(!p.cwd_occupied(), "exited");
        let p = probes_with(
            &base,
            &[
                ("AGENT_YES_HOME", ay_home_s.as_str()),
                ("AGENT_YES_NO_CWD_WARN", "1"),
            ],
            &work,
            None,
        );
        assert!(!p.cwd_occupied());
    }

    /// The real parent-inferable probe: a registered record whose pid is this
    /// process's parent (an ancestor in the real process table).
    #[cfg(unix)]
    #[test]
    fn front_door_probes_parent_inferable() {
        let t = tmp();
        let base = real_dir(&t);
        let ay_home = base.join("ay-home");
        std::fs::create_dir_all(&ay_home).unwrap();
        let ay_home_s = ay_home.to_string_lossy().to_string();
        let env = [("AGENT_YES_HOME", ay_home_s.as_str())];
        assert!(
            !probes_with(&base, &env, &base, None).parent_inferable(),
            "no pids.jsonl"
        );
        let parent = std::os::unix::process::parent_id();
        std::fs::write(
            ay_home.join("pids.jsonl"),
            format!(
                "{}\n",
                serde_json::json!({ "pid": 2147483646u32, "wrapper_pid": parent })
            ),
        )
        .unwrap();
        assert!(
            probes_with(&base, &env, &base, None).parent_inferable(),
            "parent registered"
        );
        let nested = [
            ("AGENT_YES_HOME", ay_home_s.as_str()),
            ("AGENT_YES_PID", "1111"),
        ];
        assert!(
            !probes_with(&base, &nested, &base, None).parent_inferable(),
            "env says"
        );
        std::fs::write(
            ay_home.join("pids.jsonl"),
            format!(
                "{}\n",
                serde_json::json!({ "pid": 2147483646u32, "wrapper_pid": 2147483645u32 })
            ),
        )
        .unwrap();
        assert!(
            !probes_with(&base, &env, &base, None).parent_inferable(),
            "not an ancestor"
        );
    }

    /// The real config probe: the vectors of probes.json as files in a root, a home and a cwd.
    #[test]
    fn front_door_probes_config() {
        for v in probes_json()["config"].as_array().unwrap() {
            let t = tmp();
            let base = real_dir(&t);
            let root = base.join("root");
            let home = base.join("home");
            let cwd = base.join("cwd");
            for d in [root.join("dist"), home.clone(), cwd.clone()] {
                std::fs::create_dir_all(d).unwrap();
            }
            if v["legacyTs"].as_bool() == Some(true) {
                write(&cwd.join(".agent-yes/config.ts"), "export default {}");
            }
            for f in v["files"].as_array().unwrap() {
                let dir = match f["place"].as_str().unwrap() {
                    "dist" => root.join("dist"),
                    "home" => home.clone(),
                    _ => cwd.clone(),
                };
                let file = dir.join(f["name"].as_str().unwrap());
                match f["text"].as_str() {
                    Some(text) => std::fs::write(file, text).unwrap(),
                    None => std::fs::write(file, [0xff, 0xfe, 0x00]).unwrap(),
                }
            }
            let home_s = home.to_string_lossy().to_string();
            let p = probes_with(
                &root,
                &[("HOME", &home_s), ("USERPROFILE", &home_s)],
                &cwd,
                None,
            );
            let want = v["expected"]["verdict"].as_str().map(|s| match s {
                "legacy-ts" => ConfigVerdict::LegacyTs,
                "unreadable" => ConfigVerdict::Unreadable,
                "shape" => ConfigVerdict::Shape,
                "schema" => ConfigVerdict::Schema,
                "extra-cli" => ConfigVerdict::ExtraCli,
                _ => ConfigVerdict::Patterns,
            });
            let mut stream = p.config_stream_clis();
            stream.sort();
            let mut want_stream: Vec<String> =
                serde_json::from_value(v["expected"]["streamClis"].clone()).unwrap();
            want_stream.sort();
            assert_eq!((p.config(), stream), (want, want_stream), "{}", v["name"]);
        }
    }

    /// The real probes against an installed package: the package checks,
    /// .env files, bun's start, the version line.
    #[test]
    fn front_door_probes_package_and_bun() {
        let t = tmp();
        let base = real_dir(&t);
        let root = base.join("install/global/node_modules/agent-yes");
        package(&root);
        let home = base.join("home");
        std::fs::create_dir_all(home.join(".agent-yes")).unwrap();
        let cwd = base.join("work");
        std::fs::create_dir_all(&cwd).unwrap();
        let home_s = home.to_string_lossy().to_string();
        let env = [
            ("HOME", home_s.as_str()),
            ("USERPROFILE", home_s.as_str()),
            ("TERM", "xterm"),
        ];
        let p = probes_with(&root, &env, &cwd, None);
        assert_eq!(p.pkg(), Pkg::Ok);
        assert_eq!(p.install_label(), "bun");
        assert_eq!(p.bun_start(), None);
        assert_eq!(p.env_files(), EnvFiles::None);
        assert!(p.env_utf8() && p.home_known() && p.home_dir() && !p.migrated());
        assert!(!p.colour_env());
        assert_eq!(
            fd::decide("ay", &[OsString::from("--version")], &p),
            Outcome::Answer(format!(
                "agent-yes v{} (bun) rust ({})\n",
                env!("CARGO_PKG_VERSION"),
                crate::build_info::BUILD
            ))
        );
        std::fs::write(cwd.join(".env"), "A=1\n").unwrap();
        assert_eq!(
            probes_with(&root, &env, &cwd, None).env_files(),
            EnvFiles::Present
        );
        std::fs::write(cwd.join(".env.local"), "PNPM_HOME=x\n").unwrap();
        assert_eq!(
            probes_with(&root, &env, &cwd, None).env_files(),
            EnvFiles::InstallVars
        );
        std::fs::write(cwd.join("package.json"), "{ // c\n \"a\": 1, }").unwrap();
        assert_eq!(probes_with(&root, &env, &cwd, None).bun_start(), None);
        std::fs::write(cwd.join("package.json"), "{").unwrap();
        assert_eq!(
            probes_with(&root, &env, &cwd, None).bun_start(),
            Some(BunStart::ConfigFile)
        );
        std::fs::write(cwd.join("bunfig.toml"), "").unwrap();
        assert_eq!(
            probes_with(&root, &env, &cwd, None).bun_start(),
            Some(BunStart::Bunfig)
        );
        let with_bun = [("HOME", home_s.as_str()), ("BUN_OPTIONS", "--preload x")];
        assert_eq!(
            probes_with(&root, &with_bun, &base, None).bun_start(),
            Some(BunStart::Env)
        );
        std::fs::create_dir(root.join(".git")).unwrap();
        assert_eq!(probes_with(&root, &env, &cwd, None).pkg(), Pkg::Git);
        std::fs::remove_dir(root.join(".git")).unwrap();
        write(
            &root.join("package.json"),
            r#"{"name":"agent-yes","version":"0.0.0-other","rustify":{"bins":{"ay":"x"}}}"#,
        );
        assert_eq!(probes_with(&root, &env, &cwd, None).pkg(), Pkg::Version);
        write(&root.join("package.json"), r#"{"name":"claude-yes"}"#);
        assert_eq!(probes_with(&root, &env, &cwd, None).pkg(), Pkg::Name);
        write(&root.join("package.json"), "[]");
        assert_eq!(probes_with(&root, &env, &cwd, None).pkg(), Pkg::Unreadable);
        write(
            &root.join("package.json"),
            &format!(
                r#"{{"name":"agent-yes","version":"{}"}}"#,
                env!("CARGO_PKG_VERSION")
            ),
        );
        assert_eq!(probes_with(&root, &env, &cwd, None).pkg(), Pkg::Unmapped);
    }

    /// The update probe against a real cache file and install.
    #[cfg(unix)]
    #[test]
    fn front_door_probes_update() {
        let t = tmp();
        let base = real_dir(&t);
        let root = base.join("install/global/node_modules/agent-yes");
        package(&root);
        let home = base.join("home");
        let cache = home.join(".cache/agent-yes/update-check.json");
        let home_s = home.to_string_lossy().to_string();
        let env = [("HOME", home_s.as_str())];
        let p = || probes_with(&root, &env, &base, None);
        assert_eq!(p().update(), Update::CheckDue);
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis();
        write(
            &cache,
            &format!(
                r#"{{"checkedAt":{now},"latestVersion":"{}"}}"#,
                env!("CARGO_PKG_VERSION")
            ),
        );
        assert_eq!(p().update(), Update::NoOp);
        write(
            &cache,
            &format!(r#"{{"checkedAt":{now},"latestVersion":"9999.0.0"}}"#),
        );
        assert_eq!(p().update(), Update::InstallDue);
        write(
            &cache,
            &format!(
                r#"{{"checkedAt":{},"latestVersion":"9999.0.0"}}"#,
                now - 7_200_000
            ),
        );
        assert_eq!(p().update(), Update::CheckDue);
        let no_update = [("HOME", home_s.as_str()), ("AGENT_YES_NO_UPDATE", "1")];
        assert_eq!(
            probes_with(&root, &no_update, &base, None).update(),
            Update::NoOp
        );
    }

    /// 3.7: the vector must be one the runner's parser takes.
    #[test]
    fn front_door_clap_check() {
        let p = {
            let t = tmp();
            let base = real_dir(&t);
            package(&base);
            probes_with(&base, &[], &base, None)
        };
        for args in [
            &["claude", "-h"][..],
            &["claude", "-V"],
            &["claude", "-r"],
            &["claude", "-t"],
            &["claude", "-y", "-y"],
        ] {
            let vector = fd::build_rust_args(
                &args.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
                None,
                crate::supported_clis::SUPPORTED_CLIS,
            );
            assert!(
                matches!(
                    check(Outcome::Native(vector), &p),
                    Checked::HandBack(Reason::RunnerUsage)
                ),
                "ay {args:?}"
            );
        }
        for args in [
            &["--cli=claude"][..],
            &["--cli=claude", "-c", "--model", "x", "--", "go"],
            &["--cli=codex", "-y", "--timeout", "5m", "--", "go"],
        ] {
            let vector: Vec<String> = args.iter().map(|s| s.to_string()).collect();
            assert!(runner_accepts(&vector).is_some(), "{args:?}");
        }
    }

    /// 4.4: bun's usual places, when PATH has none.
    #[cfg(unix)]
    #[test]
    fn front_door_bun_lookup() {
        use std::os::unix::fs::PermissionsExt;
        let t = tmp();
        let base = real_dir(&t);
        let exe = |p: &Path| {
            write(p, "#!/bin/sh\n");
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        let root = base.join("bunhome/install/global/node_modules/agent-yes");
        std::fs::create_dir_all(&root).unwrap();
        assert!(!bun_on_path(Some(OsStr::new("/nonexistent")), None));
        exe(&base.join("bunhome/bin/bun"));
        assert_eq!(find_bun(None, None, &root), Some(base.join("bunhome/bin")));
        exe(&base.join("home/.bun/bin/bun"));
        assert_eq!(
            find_bun(None, Some(&base.join("home")), &root),
            Some(base.join("home/.bun/bin"))
        );
        exe(&base.join("bi/bin/bun"));
        assert_eq!(
            find_bun(Some(&base.join("bi")), Some(&base.join("home")), &root),
            Some(base.join("bi/bin"))
        );
        let npm_root = base.join("prefix/lib/node_modules/agent-yes");
        exe(&base.join("prefix/bin/bun"));
        assert_eq!(
            find_bun(None, None, &npm_root),
            Some(base.join("prefix/bin"))
        );
        assert!(bun_on_path(Some(base.join("prefix/bin").as_os_str()), None));
        assert_eq!(
            appended_path(None, Path::new("/d")),
            OsString::from("/usr/bin:/bin:/d")
        );
        assert_eq!(
            appended_path(Some(OsStr::new("/a")), Path::new("/d")),
            OsString::from("/a:/d")
        );
    }

    /// 8.3: the self-check of delegate_to_js in the Standalone role.
    #[cfg(unix)]
    #[test]
    fn front_door_self_check() {
        use std::os::unix::fs::PermissionsExt;
        let t = tmp();
        let base = real_dir(&t);
        let me = std::env::current_exe().unwrap();
        // Step 4: `ay` on PATH is a link to this very binary.
        let bin = base.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::os::unix::fs::symlink(&me, bin.join("ay")).unwrap();
        let got = delegate_target("ls", "ay", false, Some(&me), Some(bin.as_os_str()), None);
        assert!(
            matches!(&got, Err(DelegateError::Refused(m)) if m.contains("is this same binary")),
            "{got:?}"
        );
        // Step 3: this binary is itself named `ay`.
        let other = base.join("other");
        std::fs::create_dir_all(&other).unwrap();
        write(&other.join("ay"), "#!/bin/sh\n");
        std::fs::set_permissions(other.join("ay"), std::fs::Permissions::from_mode(0o755)).unwrap();
        let named = base.join("named/ay");
        write(&named, "");
        let got = delegate_target(
            "ls",
            "ay",
            false,
            Some(&named),
            Some(other.as_os_str()),
            None,
        );
        assert!(
            matches!(&got, Err(DelegateError::Refused(m)) if m.contains("is itself named 'ay'")),
            "{got:?}"
        );
        // With AGENT_YES_JS_CLI step 3 does not apply; another file is started.
        assert_eq!(
            delegate_target(
                "ls",
                "ay",
                true,
                Some(&named),
                Some(other.as_os_str()),
                None
            ),
            Ok(other.join("ay"))
        );
        // Under another name the binary delegates to `ay` as today.
        assert_eq!(
            delegate_target("ls", "ay", false, Some(&me), Some(other.as_os_str()), None),
            Ok(other.join("ay"))
        );
        // Not found, PATH not set, the executable unknown.
        assert_eq!(
            delegate_target(
                "ls",
                "ay",
                false,
                Some(&me),
                Some(base.join("none").as_os_str()),
                None
            ),
            Err(DelegateError::NotFound)
        );
        assert_eq!(
            delegate_target("ls", "ay", false, Some(&me), None, None),
            Err(DelegateError::NotFound)
        );
        assert!(matches!(
            delegate_target("ls", "ay", false, None, Some(other.as_os_str()), None),
            Err(DelegateError::Refused(_))
        ));
        // A path is taken as written.
        assert_eq!(
            delegate_target(
                "ls",
                &other.join("ay").to_string_lossy(),
                true,
                Some(&me),
                None,
                None
            ),
            Ok(other.join("ay"))
        );
    }
}
