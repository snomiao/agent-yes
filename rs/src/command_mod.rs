//! Explicit local CLI commands. Only this binary's short-lived worker opens a
//! library. The server, the catalog writer and the JS launcher never load one.

use crate::{
    cli, config_loader,
    front_door_os::{self, Role},
};
use agent_yes::own_env;
use anyhow::{bail, ensure, Context, Result};
use std::{
    env,
    ffi::{OsStr, OsString},
    path::{Path, PathBuf},
};

const HELP: &str = "ay mod run profile --help   local login profiles (bundled)
ay mod add|rm profile       enable or disable local profile selection
ay mod add|rm profile-claude|profile-agy|profile-codex
ay mod add|rm profile-hot   experimental Codex TUI switching
ay profile codex switch PID --profile=QUERY
ay mod add codex-cloud       restore the bundled command
ay mod rm codex-cloud        disable it until restored
ay mod add weblm             install the experimental read-only Claude Cloud reader
ay mod update weblm          install this release's reader snapshot
ay mod add NAME FILE
ay mod ls
ay mod run NAME [ARGS...]   or   ay NAME [ARGS...]
ay mod update NAME FILE
ay mod rollback NAME
ay mod rm NAME

Only register trusted native libraries. They run with your permissions.
Use a macOS or dynamically linked Linux runner and a matching library exporting ay_mod_main_v1.";

// Old runners forward unfamiliar flags to an agent. An explicitly unsupported
// CLI plus a literal -- makes them reject this request before any launch,
// including when the module's own arguments contain --cli or --worktree.
// This protocol only accepts catalog operations, never a path to execute.
const WORKER: &str = "--cli=ay-mod-v1";

#[cfg(unix)]
mod weblm;

pub(crate) const NODE_HINT: &str = "AGENT_YES_MOD_NODE";

/// Only the default launcher pinned by the Node entry needs its interpreter.
/// A module can still override AGENT_YES_JS_CLI for a particular callback.
pub(crate) fn node_runtime(launcher: &str) -> Option<String> {
    let hint = own_env::own_var(NODE_HINT)?;
    let (node, script): (String, String) = serde_json::from_str(hint.to_str()?).ok()?;
    (script == launcher
        && Path::new(&script).is_absolute()
        && Path::new(&node).is_absolute()
        && own_env::own_var("AGENT_YES_JS_CLI").as_deref() == Some(OsStr::new(launcher)))
    .then_some(node)
}

fn valid(name: &str) -> bool {
    name.len() <= 48
        && name.starts_with(|c: char| c.is_ascii_lowercase())
        && name
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

fn reserved(name: &str) -> bool {
    // An explicit local build may override the bundled command.
    // The manager retains --cli=codex-cloud for the existing PTY transport.
    if name == "codex-cloud" {
        return false;
    }
    cli::is_subcommand(name, true)
        || cli::SUPPORTED_CLIS.contains(&name)
        || name.ends_with("-yes")
        || matches!(
            name,
            "ay" | "cy" | "cli" | "agent" | "ayrs" | "liagent" | "ay-mod-v1"
        )
        || config_loader::load_cascading_config()
            .clis
            .contains_key(name)
}

fn store() -> Result<PathBuf> {
    let root = if let Some(dir) = own_env::own_var("AGENT_YES_HOME") {
        PathBuf::from(dir)
    } else {
        PathBuf::from(
            own_env::own_var(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
                .context("set HOME to an absolute directory")?,
        )
        .join(".agent-yes")
    };
    ensure!(
        root.is_absolute(),
        "the module store needs an absolute home directory"
    );
    Ok(root.join("modules"))
}

fn entry(dir: &Path, name: &str) -> PathBuf {
    dir.join(format!("{name}.json"))
}

fn disabled(dir: &Path) -> Result<bool> {
    match std::fs::symlink_metadata(dir.join("codex-cloud.disabled")) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

pub(crate) fn require_cloud() -> Result<()> {
    ensure!(
        !disabled(&store()?)?,
        "codex-cloud is disabled. Restore it with ay mod add codex-cloud"
    );
    Ok(())
}

pub(crate) fn require_profile(name: &str) -> Result<()> {
    ensure!(
        crate::profile::MODS.contains(&name),
        "Unknown profile module"
    );
    ensure!(
        !store()?.join(format!("{name}.disabled")).try_exists()?,
        "{name} is disabled. Restore it with ay mod add {name}"
    );
    Ok(())
}

pub fn hot_enabled() -> Result<bool> {
    Ok(store()?.join("profile-hot.enabled").try_exists()?)
}

fn profile_command(dir: &Path, args: &[OsString]) -> Result<Option<i32>> {
    {
        let marker = dir.join("profile-hot.enabled");
        if args == ["add", "profile-hot"] {
            std::fs::create_dir_all(dir)?;
            if !marker.try_exists()? {
                std::fs::File::create_new(marker)?;
            }
            println!("enabled profile-hot for new named Codex sessions");
            return Ok(Some(0));
        }
        if args == ["rm", "profile-hot"] {
            if marker.try_exists()? {
                std::fs::remove_file(marker)?;
            }
            println!("disabled profile-hot for new sessions");
            return Ok(Some(0));
        }
        if args == ["ls"] && marker.try_exists()? {
            println!("profile-hot  enabled");
        }
    }
    if args == ["ls"] {
        for name in crate::profile::MODS {
            if !dir.join(format!("{name}.disabled")).try_exists()? {
                println!("{name}  bundled");
            }
        }
    }
    let Some(name) = args
        .get(1)
        .and_then(|v| v.to_str())
        .filter(|s| crate::profile::MODS.contains(s))
    else {
        return Ok(None);
    };
    let marker = dir.join(format!("{name}.disabled"));
    match (args[0].to_str(), &args[2..]) {
        (Some("run"), rest) => return crate::profile::run(name, rest).map(Some),
        (Some("rm"), []) => {
            std::fs::create_dir_all(dir)?;
            if let Err(e) = std::fs::File::create_new(marker) {
                if e.kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(e.into());
                }
            }
            println!("disabled {name}");
        }
        (Some("add"), []) => {
            if let Err(e) = std::fs::remove_file(marker) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    return Err(e.into());
                }
            }
            println!("enabled {name}");
        }
        _ => bail!("Use ay mod add, rm or run with bundled profile modules"),
    }
    Ok(Some(0))
}

fn shortcut(name: &str) -> bool {
    if name == "codex-cloud" {
        // Even when disabled, never let a command become a prompt.
        return true;
    }
    // Do not create a store, parse config or change the existing unknown-word
    // path for people who have never registered this particular command.
    store().is_ok_and(|dir| entry(&dir, name).is_file())
        && !reserved(name)
        // Dynamic CLI names are known only to JS. Leave the existing launch
        // path alone in this case, including its treatment of --version.
        && !own_env::home().join(".agent-yes/config.ts").exists()
        && !Path::new(".agent-yes/config.ts").exists()
        && !Path::new("node_modules/.agent-yes/config.ts").exists()
}

pub(crate) fn manager_name(path: &Path, worker: bool) -> bool {
    path.file_stem()
        .and_then(OsStr::to_str)
        .is_some_and(|name| {
            cli::invoked_cli_name(name).is_none() || (worker && cli::platform_runner(name))
        })
}

pub fn dispatch(role: &Role) -> Result<Option<i32>> {
    if matches!(role, Role::Orphan(_)) {
        return Ok(None);
    }
    let mut raw = env::args_os();
    let Some(program) = raw.next() else {
        return Ok(None);
    };
    let Some(first) = raw.next() else {
        return Ok(None);
    };
    let Some(word) = first.to_str() else {
        return Ok(None);
    };
    let worker = word == WORKER;
    if !worker && !valid(word) {
        return Ok(None);
    }
    // A symlink named cy remains bound even if current_exe resolves to ay.
    // Only the internal protocol can enter through a platform runner.
    if !manager_name(Path::new(&program), worker)
        || (matches!(role, Role::Standalone)
            && !env::current_exe().is_ok_and(|p| manager_name(&p, worker)))
        || (matches!(role, Role::Command(_))
            && !worker
            && env::var_os("AGENT_YES_NO_NATIVE").is_some())
    {
        return Ok(None);
    }
    if worker && raw.next().as_deref() != Some(OsStr::new("--")) {
        bail!("invalid module worker request, use ay mod help");
    }
    let args: Vec<_> = if worker || word == "mod" {
        raw.collect()
    } else if shortcut(word) {
        [OsString::from("run"), first]
            .into_iter()
            .chain(raw)
            .collect()
    } else {
        return Ok(None);
    };
    let cloud = args.get(1).is_some_and(|a| a == "codex-cloud");
    if let Role::Command(command) = role {
        // A shim can start the platform binary as 'ay' with the package root
        // in the environment. Re-executing current_exe() would lose both and
        // could send through another ay on PATH. The package's JS entry pins
        // its own manager for worker callbacks, including on Node-only hosts.
        if !worker && cloud && args[0] == "run" && command.by != front_door_os::By::Place {
            front_door_os::hand_back(command, crate::front_door::Reason::Subcommand);
        }
        front_door_os::forget_launcher_env(command);
    }
    if args.len() <= 1
        && args
            .first()
            .is_none_or(|a| a == "--help" || a == "help" || a == "-h")
    {
        println!("{HELP}");
        return Ok(Some(0));
    }
    let dir = store()?;
    if let Some(code) = profile_command(&dir, &args)? {
        return Ok(Some(code));
    }
    if args == ["ls"] && !disabled(&dir)? && !entry(&dir, "codex-cloud").try_exists()? {
        println!("codex-cloud  bundled");
    }
    if cloud && args[0] == "run" {
        require_cloud()?;
        if !entry(&dir, "codex-cloud").try_exists()? {
            let words: Vec<_> = args[2..].iter().map(OsString::as_os_str).collect();
            crate::codex_cloud::run(&words).map_err(|e| anyhow::anyhow!("codex-cloud: {e}"))?;
            return Ok(Some(0));
        }
    }
    let toggle = cloud && args.len() == 2 && (args[0] == "rm" || args[0] == "add");
    #[cfg(unix)]
    {
        ensure!(
            toggle
                || args == ["ls"]
                || cfg!(target_os = "macos")
                || cfg!(all(target_os = "linux", not(target_feature = "crt-static"))),
            "native libraries need macOS or a dynamically linked Linux runner"
        );
        unix::run(&args, worker).map(Some)
    }
    #[cfg(not(unix))]
    {
        if args == ["ls"] {
            return Ok(Some(0));
        }
        ensure!(
            toggle,
            "native libraries need macOS or a dynamically linked Linux runner"
        );
        std::fs::create_dir_all(&dir)?;
        let marker = dir.join("codex-cloud.disabled");
        if args[0] == "rm" {
            std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(marker)?;
        } else if disabled(&dir)? {
            std::fs::remove_file(marker)?;
        }
        Ok(Some(0))
    }
}

#[cfg(unix)]
mod unix {
    use super::*;
    use serde::{Deserialize, Serialize};
    use std::{
        ffi::{c_char, c_int, CString},
        fs::{self, DirBuilder, File, OpenOptions},
        io::{self, Write},
        os::unix::{
            ffi::OsStrExt,
            fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
            process::CommandExt,
        },
        process::Command,
    };
    use tempfile::NamedTempFile;
    use uuid::Uuid;

    #[derive(Serialize, Deserialize)]
    struct Entry {
        current: Snapshot,
        previous: Option<Snapshot>,
    }

    // Native entries retain their original string encoding. Only the explicit
    // fileless WebLM operation can install the packaged browser program.
    #[derive(Serialize, Deserialize)]
    #[serde(untagged, deny_unknown_fields)]
    enum Snapshot {
        Native(String),
        Weblm { weblm_v1: String },
    }

    impl Snapshot {
        fn id(&self) -> &str {
            match self {
                Self::Native(id) | Self::Weblm { weblm_v1: id } => id,
            }
        }
        fn path(&self, dir: &Path) -> PathBuf {
            match self {
                Self::Native(id) => dir.join(format!("module-{id}{}", env::consts::DLL_SUFFIX)),
                Self::Weblm { weblm_v1: id } => dir.join(format!("weblm-{id}.js")),
            }
        }
    }

    fn private(meta: &fs::Metadata) -> bool {
        // SAFETY: geteuid takes no arguments and has no preconditions.
        meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o022 == 0
    }

    fn directory(dir: &Path, create: bool) -> Result<bool> {
        for d in [dir.parent().unwrap(), dir] {
            if create {
                DirBuilder::new().recursive(true).mode(0o700).create(d)?;
            } else if !d.try_exists()? {
                return Ok(false);
            }
            let meta = fs::symlink_metadata(d)?;
            ensure!(
                meta.is_dir() && private(&meta),
                "use a user-owned module directory without symlinks or group/other write access"
            );
        }
        Ok(true)
    }

    pub(super) fn open(path: &Path, lock: bool) -> Result<File> {
        let file = OpenOptions::new()
            .read(true)
            .write(lock)
            .create(lock)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?;
        let meta = file.metadata()?;
        ensure!(
            meta.is_file() && private(&meta),
            "expected a user-owned regular file without group/other write access"
        );
        Ok(file)
    }

    fn read(dir: &Path, name: &str) -> Result<Entry> {
        let file = open(&entry(dir, name), false)
            .with_context(|| format!("cannot read registration for '{name}' (see ay mod ls)"))?;
        let record: Entry = serde_json::from_reader(file).context("invalid module registration")?;
        for snapshot in std::iter::once(&record.current).chain(&record.previous) {
            ensure!(
                name == "weblm" || matches!(snapshot, Snapshot::Native(_)),
                "invalid module registration"
            );
            let id = snapshot.id();
            ensure!(
                id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()),
                "invalid snapshot ID"
            );
        }
        Ok(record)
    }

    fn snapshot(dir: &Path, name: &str, source: Option<&OsString>) -> Result<Snapshot> {
        let mut copy = NamedTempFile::new_in(dir)?;
        let id = Uuid::new_v4().simple().to_string();
        let snapshot = if let Some(source) = source {
            let mut input = OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NONBLOCK)
                .open(source)
                .context("cannot open local library file")?;
            ensure!(
                input.metadata()?.is_file(),
                "expected a regular library file"
            );
            io::copy(&mut input, &mut copy)?;
            Snapshot::Native(id)
        } else {
            ensure!(name == "weblm", "{HELP}");
            copy.write_all(weblm::READER.as_bytes())?;
            Snapshot::Weblm { weblm_v1: id }
        };
        copy.as_file().sync_all()?;
        copy.persist_noclobber(snapshot.path(dir))?;
        Ok(snapshot)
    }

    fn list(dir: &Path) -> Result<()> {
        if !directory(dir, false)? {
            return Ok(());
        }
        let mut names = Vec::new();
        for item in fs::read_dir(dir)? {
            let file = item?.file_name();
            if let Some(name) = file
                .to_str()
                .and_then(|s| s.strip_suffix(".json"))
                .filter(|n| valid(n))
            {
                names.push(name.to_owned());
            }
        }
        names.sort();
        for name in names {
            let e = read(dir, &name)?;
            println!(
                "{name}  {}{}{}",
                e.current.id(),
                match e.current {
                    Snapshot::Native(_) => "",
                    Snapshot::Weblm { .. } => "  (experimental Claude reader)",
                },
                if e.previous.is_some() {
                    "  (rollback available)"
                } else {
                    ""
                }
            );
        }
        Ok(())
    }

    fn change(dir: &Path, op: &str, name: &str, file: Option<&OsString>) -> Result<()> {
        let cloud = name == "codex-cloud";
        ensure!(
            directory(dir, op == "add" || (cloud && op == "rm"))?,
            "unknown command '{name}'"
        );
        let lock = open(&dir.join(".lock"), true)?;
        lock.lock()?;
        let path = entry(dir, name);
        let exists = path.try_exists()?;
        let marker = dir.join("codex-cloud.disabled");
        if cloud && op == "rm" {
            // Mark first. An interrupted removal must never expose the default.
            open(&marker, true)?;
            if exists {
                fs::remove_file(path)?;
            }
            println!("disabled {name}");
            return Ok(());
        }
        if cloud && op == "add" && file.is_none() {
            ensure!(
                !exists,
                "codex-cloud has a local build. Remove it first with ay mod rm codex-cloud"
            );
            if disabled(dir)? {
                fs::remove_file(marker)?;
            }
            println!("enabled {name} (bundled)");
            return Ok(());
        }
        if op == "add" {
            ensure!(!exists, "'{name}' already registered, use ay mod update");
        } else {
            ensure!(exists, "unknown command '{name}'");
        }
        if op == "rm" {
            fs::remove_file(path)?;
        } else {
            let next = match op {
                "add" => Entry {
                    current: snapshot(dir, name, file)?,
                    previous: None,
                },
                "update" => {
                    let old = read(dir, name)?;
                    Entry {
                        current: snapshot(dir, name, file)?,
                        previous: Some(old.current),
                    }
                }
                "rollback" => {
                    let mut old = read(dir, name)?;
                    let previous = old.previous.as_mut().context("no previous snapshot")?;
                    open(&previous.path(dir), false).context("previous snapshot unavailable")?;
                    std::mem::swap(&mut old.current, previous);
                    old
                }
                _ => unreachable!(),
            };
            // A reader gets one entire generation. Retain old files so that a
            // reader between resolving and opening one can finish undisturbed.
            let mut temp = NamedTempFile::new_in(dir)?;
            serde_json::to_writer(&mut temp, &next)?;
            temp.flush()?;
            temp.as_file().sync_all()?;
            temp.persist(path)?;
        }
        if cloud && op == "add" && disabled(dir)? {
            fs::remove_file(marker)?;
        }
        println!("{op} {name}");
        Ok(())
    }

    pub(super) fn run(args: &[OsString], worker: bool) -> Result<i32> {
        let dir = store()?;
        if args == ["ls"] {
            list(&dir)?;
            return Ok(0);
        }
        let [op, raw, rest @ ..] = args else {
            bail!("{HELP}")
        };
        let op = op.to_str().unwrap_or_default();
        let name = raw
            .to_str()
            .filter(|s| valid(s))
            .context("use 1-48 lowercase letters, digits or hyphens starting with a letter")?;
        // Even an older registration loses to a new built-in or configured CLI.
        // Removal must remain available to clean up such a shadowed name.
        ensure!(
            op == "rm" || !reserved(name),
            "'{name}' is reserved by ay or a configured agent"
        );
        match (op, rest) {
            ("run", _) if worker => {
                ensure!(directory(&dir, false)?, "unknown command '{name}'");
                let record = read(&dir, name)?;
                let path = record.current.path(&dir);
                match record.current {
                    Snapshot::Native(_) => invoke(&path, &args[1..]),
                    Snapshot::Weblm { .. } => weblm::run(&dir, open(&path, false)?, &args[2..]),
                }
            }
            ("run", _) => {
                // Replace only this CLI invocation. A long-running command
                // keeps the PID, terminal and signal target of the caller.
                let error = own_env::own_env(&mut Command::new(env::current_exe()?))
                    .args([WORKER, "--"])
                    .args(args)
                    .exec();
                Err(error).context("cannot start the native command worker")
            }
            ("add", []) if name == "codex-cloud" => {
                change(&dir, op, name, None)?;
                Ok(0)
            }
            ("add" | "update", []) if name == "weblm" => {
                change(&dir, op, name, None)?;
                Ok(0)
            }
            ("add" | "update", [_]) | ("rollback" | "rm", []) => {
                change(&dir, op, name, rest.first())?;
                Ok(0)
            }
            _ => bail!("{HELP}"),
        }
    }

    type Main = unsafe extern "C" fn(c_int, *const *const c_char) -> c_int;

    fn invoke(path: &Path, args: &[OsString]) -> Result<i32> {
        open(path, false).context("missing or unsafe snapshot, use ay mod update or rollback")?;
        let strings = args
            .iter()
            .map(|s| CString::new(s.as_bytes()))
            .collect::<Result<Vec<_>, _>>()?;
        let mut argv: Vec<_> = strings.iter().map(|s| s.as_ptr()).collect();
        argv.push(std::ptr::null());
        // SAFETY: registration is an explicit trust decision covering constructors,
        // dependencies, the exact C signature and termination. Both the library and
        // the borrowed strings outlive the call. A worker makes only one such call.
        unsafe {
            let lib = libloading::Library::new(path)
                .context("cannot load snapshot, check library architecture and dependencies")?;
            let entry = lib
                .get::<Main>(b"ay_mod_main_v1\0")
                .context("missing ay_mod_main_v1, use ay mod update or rollback")?;
            Ok(entry(strings.len().try_into()?, argv.as_ptr()))
        }
    }
}
