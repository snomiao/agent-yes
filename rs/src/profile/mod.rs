//! Built-in profile dispatcher. Each launch resolves only its required provider.
mod agy;
mod claude;
mod codex;

use crate::{command_mod, config::CliConfig};
use agent_yes::own_env;
use anyhow::{bail, ensure, Context, Result};
use std::{collections::HashMap, ffi::OsString, fs, path::Path, process::Command};

pub const MODS: [&str; 4] = ["profile", "profile-codex", "profile-claude", "profile-agy"];
const HELP: &str = "ay --profile=NAME claude|agy|codex
ay mod run profile login claude|agy NAME
ay mod run profile status claude|agy NAME
ay auth profiles codex login NAME
Dependencies: profile-codex, profile-claude, profile-agy";

struct Provider {
    name: &'static str,
    variable: &'static str,
    conflicts: &'static [&'static str],
    login: &'static [&'static str],
    status: &'static [&'static str],
    setup: fn(&Path, &Path) -> Result<()>,
}

fn provider(cli: &str) -> Result<&'static Provider> {
    match cli {
        "claude" => Ok(&claude::PROVIDER),
        "agy" => Ok(&agy::PROVIDER),
        "codex" => bail!("Use ay auth profiles codex --help"),
        _ => bail!("Unknown local profile provider. {HELP}"),
    }
}

fn private_dir(path: &Path) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    if let Err(e) = builder.create(path) {
        if e.kind() != std::io::ErrorKind::AlreadyExists {
            return Err(e.into());
        }
    }
    ensure!(
        path.symlink_metadata()?.is_dir(),
        "Expected a real directory at {}",
        path.display()
    );
    Ok(())
}

// Link only conversation data. Never merge arbitrary pre-existing profile files.
fn link(source: &Path, dest: &Path, dirs: &[&str], files: &[&str]) -> Result<()> {
    for root in [source, dest] {
        fs::create_dir_all(root)?;
        ensure!(
            root.symlink_metadata()?.is_dir(),
            "Unexpected profile link at {}",
            root.display()
        );
    }
    for name in dirs.iter().chain(files) {
        let from = source.join(name);
        let to = dest.join(name);
        let directory = dirs.contains(name);
        if directory {
            private_dir(&from)?;
        } else if !from.try_exists()? {
            let mut opts = fs::OpenOptions::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            if let Err(e) = opts.write(true).create_new(true).open(&from) {
                if e.kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(e.into());
                }
            }
        }
        ensure!(
            directory || from.symlink_metadata()?.is_file(),
            "Invalid history file at {}",
            from.display()
        );
        #[cfg(unix)]
        let result = std::os::unix::fs::symlink(&from, &to);
        #[cfg(windows)]
        let result = if directory {
            std::os::windows::fs::symlink_dir(&from, &to)
        } else {
            std::os::windows::fs::symlink_file(&from, &to)
        };
        if let Err(e) = result {
            if e.kind() != std::io::ErrorKind::AlreadyExists {
                return Err(e.into());
            }
            ensure!(
                fs::read_link(&to).ok().as_ref() == Some(&from),
                "Refusing to replace {}",
                to.display()
            );
        }
    }
    Ok(())
}

impl Provider {
    fn prepare(&self, home: &Path, alias: &str) -> Result<String> {
        ensure!(
            (1..=48).contains(&alias.len())
                && alias.starts_with(|c: char| c.is_ascii_alphanumeric())
                && alias
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')),
            "Use a short profile alias with letters, digits, hyphens or underscores"
        );
        ensure!(
            home.is_absolute() && home.parent().is_some(),
            "An absolute user home is required"
        );
        let mut dir = home.to_path_buf();
        for part in [".agent-yes-profiles", self.name, alias] {
            dir.push(part);
            private_dir(&dir)?;
        }
        let text = dir.to_str().context("Invalid profile path")?;
        ensure!(!text.contains('$'), "Unsupported profile path");
        (self.setup)(home, &dir)?;
        Ok(text.to_owned())
    }

    fn env(&self, alias: &str, env: &mut HashMap<String, String>) -> Result<()> {
        for &key in self.conflicts {
            ensure!(
                std::env::var_os(key).is_none() && !env.contains_key(key),
                "Conflicting {key} with named login"
            );
        }
        env.insert(self.variable.into(), self.prepare(&own_env::home(), alias)?);
        Ok(())
    }
}

pub(crate) fn require(cli: &str) -> Result<()> {
    command_mod::require_profile("profile")?;
    command_mod::require_profile(&format!("profile-{cli}"))
}

pub fn run(name: &str, args: &[OsString]) -> Result<i32> {
    command_mod::require_profile(name)?;
    let mut words = args.iter().map(|a| a.to_str().unwrap_or(""));
    let op = words.next().unwrap_or("help");
    if matches!(op, "help" | "--help" | "-h") {
        println!("{HELP}");
        return Ok(0);
    }
    let cli = name
        .strip_prefix("profile-")
        .or_else(|| words.next())
        .context(HELP)?;
    let p = provider(cli)?;
    require(cli)?;
    let alias = words.next().context(HELP)?;
    ensure!(words.next().is_none(), "{HELP}");
    let args = match op {
        "login" => p.login,
        "status" => p.status,
        _ => bail!("{HELP}"),
    };
    let mut env = HashMap::new();
    p.env(alias, &mut env)?;
    let status = own_env::own_env(Command::new(p.name))
        .current_dir(own_env::home())
        .args(args)
        .envs(env)
        .status()?;
    Ok(status.code().unwrap_or(1))
}

pub async fn configure(
    cli: &str,
    alias: &mut Option<String>,
    config: &mut CliConfig,
    native: &[String],
) -> Result<()> {
    if matches!(cli, "claude" | "agy") {
        let Some(query) = alias else { return Ok(()) };
        require(cli)?;
        let p = provider(cli)?;
        ensure!(
            config.binary.as_deref().unwrap_or(cli) == cli,
            "Named profiles require the native {cli} binary"
        );
        if cli == "agy" {
            ensure!(
                !config.default_args.iter().chain(native).any(|arg| matches!(
                    arg.split('=').next(),
                    Some("--server" | "--remote-agent" | "--no-server")
                )),
                "Named agy profiles manage --no-server automatically and require a local session"
            );
            config.default_args.insert(0, "--no-server".into());
        }
        p.env(query, &mut config.env)?;
        return Ok(());
    }
    if let Some(selected) = crate::codex_profile::select(cli, alias.as_deref(), config).await? {
        if cli == "codex" {
            codex::share(Path::new(&selected.home), &own_env::home().join(".codex"))?;
        }
        config.env.insert("CODEX_HOME".into(), selected.home);
        *alias = Some(selected.alias);
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn shared_threads_and_separate_logins() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let home = temp.path().canonicalize()?;
        for (cli, data, threads) in [
            ("claude", ".claude", "projects"),
            ("agy", ".gemini/antigravity-cli", "conversations"),
        ] {
            let p = provider(cli)?;
            let first = PathBuf::from(p.prepare(&home, "first")?);
            let second = PathBuf::from(p.prepare(&home, "second")?);
            assert_eq!(first, PathBuf::from(p.prepare(&home, "first")?));
            fs::write(first.join("private"), "test")?;
            assert!(!second.join("private").exists());
            let dir = |root: PathBuf| if cli == "agy" { root.join(data) } else { root };
            fs::write(dir(first).join(threads).join("id"), "new")?;
            assert_eq!(fs::read(dir(second).join(threads).join("id"))?, b"new");
            assert_eq!(fs::read(home.join(data).join(threads).join("id"))?, b"new");
        }
        Ok(())
    }

    #[test]
    fn invalid_aliases_and_unexpected_links_fail_closed() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let home = temp.path().canonicalize()?;
        let p = provider("claude")?;
        for alias in ["", "../test", "a/b", "-v", "a$b"] {
            assert!(p.prepare(&home, alias).is_err());
        }
        std::os::unix::fs::symlink(&home, home.join(".agent-yes-profiles"))?;
        assert!(p.prepare(&home, "first").is_err());
        Ok(())
    }
}
