//! Whose settings these are: this binary's side of ts/ownEnv.ts.
//!
//! No `.env` file is read here. But bun reads those of the current directory
//! before the JavaScript `ay` starts this binary, and that directory can be
//! anybody's. An agent gets those values. What is installed for the whole
//! machine, or runs on for every directory, must not, so the JavaScript names
//! them in two variables, and such a process is started without what they name.

use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::Command;

/// For what steers an update (updates.mjs), a sign and a name: `-NAME`, not the
/// user's, `?NAME`, perhaps not, or `0NAME` and `1NAME`, another value than theirs.
const UPDATES_MARK: &str = "UPDATES_ENV";
/// `NAME` for everything else a `.env` file set, and for most of those too (ts/ownEnv.ts).
const DOTENV_MARK: &str = "UPDATES_ENV_AGENT_YES";
/// What one `ay` holds back from another: a variable whose name follows this
/// one (selfEnv in ts/ownEnv.ts).
const HELD: &str = "UPDATES_ENV_HELD_";
/// What an `ay` that has updated itself sets for the new one that it starts (ts/ownEnv.ts).
const UPDATED: &str = "AGENT_YES_UPDATED";
/// Set in every session of the system, so not from a `.env` file: bun never replaces a value (ts/ownEnv.ts).
const ALWAYS_SET: &str = if cfg!(windows) {
    "PATH PATHEXT USERNAME USERPROFILE TEMP TMP HOMEDRIVE HOMEPATH APPDATA LOCALAPPDATA \
     PROGRAMDATA SYSTEMROOT SYSTEMDRIVE WINDIR COMSPEC"
} else {
    "PATH HOME USER LOGNAME SHELL LANG TERM TMPDIR"
};
/// The user's word that nothing is installed unasked, which stays (ts/ownEnv.ts).
const NO_UPDATE: &str = "AGENT_YES_NO_UPDATE";
/// agent-yes's own settings (ts/ownEnv.ts).
const SETTINGS: [&str; 4] = ["AGENT_YES_", "AY_", "CODEHOST_", "CF_TURN_"];

fn words(mark: &str) -> Vec<String> {
    let value = std::env::var(mark).unwrap_or_default();
    value
        .split(' ')
        .filter(|w| !w.is_empty())
        .map(String::from)
        .collect()
}

/// The names in the two marks that are not the user's, or may not be. But `?NAME` is
/// also said of a PATH or HOME that a `.env` file only mentions.
fn foreign(updates: &[String], dotenv: &[String]) -> HashSet<String> {
    let theirs = updates.iter().filter_map(|word| {
        let perhaps = || word.strip_prefix('?').filter(|name| !is_always_set(name));
        word.strip_prefix(['-', '0', '1']).or_else(perhaps)
    });
    theirs
        .chain(dotenv.iter().map(String::as_str))
        .map(String::from)
        .collect()
}

/// As the system compares the names of variables.
fn is_same(name: &str, other: &str) -> bool {
    match cfg!(windows) {
        true => name.eq_ignore_ascii_case(other),
        false => name == other,
    }
}

fn begins_with(name: &str, prefix: &str) -> bool {
    let start = name.get(..prefix.len());
    start.is_some_and(|start| is_same(start, prefix))
}

fn is_always_set(name: &str) -> bool {
    let mut names = ALWAYS_SET.split_whitespace();
    names.any(|other| is_same(name, other))
}

fn foreign_here() -> HashSet<String> {
    let names = foreign(&words(UPDATES_MARK), &words(DOTENV_MARK));
    let here = std::env::vars_os().filter_map(|(name, _)| name.into_string().ok());
    all_named(names, here)
}

/// `names`, with `*` (there were too many to say) as every name that is set
/// `here` but those of ALWAYS_SET and NO_UPDATE. Windows keeps the directory of
/// each drive under names such as `=C:`.
fn all_named(mut names: HashSet<String>, here: impl Iterator<Item = String>) -> HashSet<String> {
    if names.remove("*") {
        let is_kept =
            |name: &str| is_always_set(name) || is_same(name, NO_UPDATE) || name.starts_with('=');
        names.extend(here.filter(|name| !is_kept(name)));
    }
    names
}

fn is_setting(name: &str) -> bool {
    SETTINGS.iter().any(|prefix| begins_with(name, prefix))
}

/// Take agent-yes's settings that a `.env` file set out of this process, for
/// `serve`: they say who controls the agents of every directory, and what runs
/// before each of them. As dropSettings in ts/ownEnv.ts. Only sound while
/// there is one thread.
pub fn drop_settings() {
    for name in foreign_here().iter().filter(|name| is_setting(name)) {
        std::env::remove_var(name);
    }
}

/// What a `.env` file set here, but for agent-yes's own settings, which the
/// `ay` that gets them reads, and for PATH, without which none is found. Each
/// name is spelled as it is here: a program can ask for it by that alone.
fn to_hold() -> Vec<(String, OsString)> {
    let foreign = foreign_here();
    let is_held = |name: &str| {
        let is_ours = begins_with(name, UPDATES_MARK) || is_setting(name);
        is_marked(name, &foreign) && !is_ours && !is_same(name, "PATH")
    };
    std::env::vars_os()
        .filter_map(|(name, value)| Some((name.into_string().ok()?, value)))
        .filter(|(name, _)| is_held(name))
        .collect()
}

/// Start `cmd`, another `ay`, with what a `.env` file set under other names,
/// until that `ay` runs: it asks for things with the user's tokens, and before
/// it can tell whose a variable is, the system and its runtime have read it.
/// As selfEnv in ts/ownEnv.ts.
pub fn self_env(cmd: &mut Command) -> &mut Command {
    for (name, value) in to_hold() {
        cmd.env_remove(&name).env(format!("{HELD}{name}"), value);
    }
    cmd
}

/// The same for this process and all that it starts: what `serve` and the
/// JavaScript ask for is not to go by it. An agent gets it from its own `ay`
/// (take_back). Only sound while there is one thread.
pub fn hold() {
    for (name, value) in to_hold() {
        std::env::remove_var(&name);
        std::env::set_var(format!("{HELD}{name}"), value);
    }
}

/// Give what was held back from this process its own name again, for the agent
/// that it starts. No value is replaced: one that is set here already is what
/// the user's login shell gave. And only what the marks name was held back.
/// Only sound while there is one thread.
pub fn take_back() {
    let foreign = foreign(&words(UPDATES_MARK), &words(DOTENV_MARK));
    for (held, value) in std::env::vars_os() {
        let Some(name) = held.to_str().and_then(|name| name.strip_prefix(HELD)) else {
            continue;
        };
        std::env::remove_var(&held);
        if is_marked(name, &foreign) && std::env::var_os(name).is_none() {
            std::env::set_var(name, value);
        }
    }
}

/// Whether `marks` name `name`. For Windows they are in capitals, a variable
/// need not be.
fn is_marked(name: &str, marks: &HashSet<String>) -> bool {
    let is_named = || marks.iter().any(|mark| is_same(name, mark));
    !name.is_empty() && (marks.contains("*") || is_named())
}

/// The variable `name`, unless a `.env` file set it.
pub fn own_var(name: &str) -> Option<OsString> {
    std::env::var_os(name).filter(|_| !is_marked(name, &foreign_here()))
}

/// PATH without what a project can put there: relative (and empty) entries,
/// which are looked up in the current directory, and a `node_modules/.bin`.
/// As `ownPath` in updates.mjs.
pub fn own_path(path: &OsStr) -> OsString {
    let dirs = std::env::split_paths(path)
        .filter(|dir| dir.is_absolute() && !dir.ends_with(Path::new("node_modules").join(".bin")));
    std::env::join_paths(dirs).unwrap_or_default()
}

/// Whether `name` may be a setting of the project's .npmrc: npm (npx, npm run)
/// hands those on as npm_config_*, and two of them under a second name. As
/// `fromNpmrc` in ts/ownEnv.ts.
fn from_npmrc(name: &str, value: &str, env: impl Fn(&str) -> Option<String>) -> bool {
    let has = |name: &str| env(name).is_some_and(|v| !v.is_empty());
    if !has("npm_command") && !has("npm_execpath") {
        return false;
    }
    // Windows does not tell cases apart. Elsewhere NPM_TOKEN is the user's.
    let same = |other: &str| is_same(name, other);
    ["npm_config_", "npm_package_", "npm_lifecycle_"]
        .into_iter()
        .any(|prefix| begins_with(name, prefix))
        || [
            "npm_command",
            "npm_execpath",
            "npm_node_execpath",
            "INIT_CWD",
        ]
        .into_iter()
        .any(same)
        || [
            ("EDITOR", "npm_config_editor"),
            ("NODE_OPTIONS", "npm_config_node_options"),
        ]
        .into_iter()
        .any(|(second, setting)| same(second) && env(setting).as_deref() == Some(value))
}

/// Start `cmd` with the user's own environment: without what a `.env` file or a
/// project's .npmrc set. What runs on after this process is started `in_home`
/// as well.
pub fn own_env(cmd: &mut Command) -> &mut Command {
    for name in foreign_here() {
        cmd.env_remove(name);
    }
    for (name, value) in std::env::vars_os() {
        let (text, value) = (name.to_string_lossy(), value.to_string_lossy());
        if text.starts_with(HELD) || from_npmrc(&text, &value, |name| std::env::var(name).ok()) {
            cmd.env_remove(&name);
        }
    }
    set_mark(cmd, UPDATES_MARK, None);
    set_mark(cmd, DOTENV_MARK, None);
    if let Some(path) = own_var("PATH") {
        cmd.env("PATH", own_path(&path));
    }
    cmd
}

/// Start `cmd` with that environment in the user's home directory, so that it
/// does not hold on to this one: an installer (which reads the user's own
/// ~/.npmrc there), a service or process manager.
pub fn in_home(cmd: &mut Command) -> &mut Command {
    own_env(cmd).current_dir(home())
}

/// The user's home directory, or the root where there is none.
pub fn home() -> PathBuf {
    let name = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    own_var(name)
        .map(PathBuf::from)
        .filter(|dir| dir.is_absolute() && dir.is_dir())
        .unwrap_or_else(|| PathBuf::from(if cfg!(windows) { "C:\\" } else { "/" }))
}

/// Give `cmd`, an agent's `ay`, the values of the user's login shell on top of this
/// process's. Those are the user's, whatever a mark says of the ones they replace.
pub fn overlay(cmd: &mut Command, shell: &HashMap<String, String>) {
    cmd.envs(shell);
    for mark in [UPDATES_MARK, DOTENV_MARK] {
        let signs = if mark == UPDATES_MARK { 1 } else { 0 };
        set_mark(cmd, mark, left(&words(mark), signs, shell));
    }
}

/// After an update, nothing is said too, if it is known: an `ay` that gets no
/// mark then was started by an older version, and goes by the `.env` files
/// (startEnv in ts/ownEnv.ts).
fn set_mark(cmd: &mut Command, mark: &str, value: Option<String>) {
    let is_updated = std::env::var_os(UPDATED).is_some_and(|version| !version.is_empty())
        && std::env::var_os(DOTENV_MARK).is_some();
    let nothing = (is_updated && mark == DOTENV_MARK).then(String::new);
    match value.or(nothing) {
        Some(value) => cmd.env(mark, value),
        None => cmd.env_remove(mark),
    };
}

/// The `marks` of names that `shell` has not. Each name follows so many `signs`.
fn left(marks: &[String], signs: usize, shell: &HashMap<String, String>) -> Option<String> {
    let theirs = |mark: &&str| {
        mark.get(signs..)
            .is_none_or(|name| !shell.contains_key(name))
    };
    let kept: Vec<&str> = marks.iter().map(String::as_str).filter(theirs).collect();
    (!kept.is_empty()).then(|| kept.join(" "))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(text: &str) -> Vec<String> {
        text.split(' ').map(String::from).collect()
    }

    #[test]
    fn names_what_may_not_be_the_users() {
        // Another tool that uses the template sets its mark alone.
        let updates = list("-HTTPS_PROXY ?HTTP_PROXY ?PATH 0ACME_UPDATES 1LINT_UPDATES");
        let names = foreign(&updates, &list("API_KEY HTTPS_PROXY"));
        let expected = "HTTPS_PROXY HTTP_PROXY ACME_UPDATES LINT_UPDATES API_KEY";
        assert_eq!(names, HashSet::from_iter(list(expected)));
    }

    #[test]
    fn a_star_names_all_that_a_session_does_not_always_set() {
        let always = if cfg!(windows) { "Path" } else { "HOME" };
        let here = || ["API_KEY", always, "AY_NAME", NO_UPDATE].map(String::from);
        let all = |mark: &str| all_named(foreign(&[], &list(mark)), here().into_iter());
        assert_eq!(
            all("*"),
            HashSet::from(["API_KEY", "AY_NAME"].map(String::from))
        );
        assert_eq!(all("AY_NAME"), HashSet::from(["AY_NAME".to_string()]));
        assert_eq!(
            all_named(HashSet::from(["*".into()]), ["=C:".into()].into_iter()),
            HashSet::new()
        );
        // Windows sets no HOME: there a project's file may be the only one that does.
        let home = all_named(HashSet::from(["*".into()]), ["HOME".into()].into_iter());
        assert_eq!(home.contains("HOME"), cfg!(windows));
    }

    #[test]
    fn a_mark_is_a_name_as_the_system_compares_it() {
        let marks = HashSet::from(["HTTP_PROXY".to_string()]);
        assert!(is_marked("HTTP_PROXY", &marks));
        assert_eq!(is_marked("Http_Proxy", &marks), cfg!(windows));
        assert!(!is_marked("API_KEY", &marks));
        let all = HashSet::from(["*".to_string()]);
        assert!(is_marked("API_KEY", &all));
        assert!(!is_marked("", &all));
    }

    #[test]
    fn what_is_held_back_keeps_its_spelling() {
        let _guard = crate::log_files::ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let name = "Own_Env_Test";
        std::env::set_var(name, "a value");
        std::env::set_var(DOTENV_MARK, name.to_uppercase());
        let held = to_hold();
        std::env::remove_var(name);
        std::env::remove_var(DOTENV_MARK);
        let is_held = held.contains(&(name.to_string(), "a value".into()));
        assert_eq!(is_held, cfg!(windows));
        assert_eq!(is_setting("Agent_Yes_Home"), cfg!(windows));
    }

    #[test]
    fn what_npm_hands_on_may_be_the_projects() {
        let theirs = |env: &[(&str, &str)], name: &str| {
            let get = |name: &str| env.iter().find(|(n, _)| *n == name).map(|(_, v)| *v);
            from_npmrc(name, get(name).unwrap_or("x"), |n| get(n).map(String::from))
        };
        let npm = [
            ("npm_execpath", "/x/npm-cli.js"),
            ("npm_config_editor", "./edit"),
            ("EDITOR", "./edit"),
            ("NODE_OPTIONS", "--no-warnings"),
        ];
        for name in [
            "npm_config_registry",
            "npm_package_name",
            "INIT_CWD",
            "EDITOR",
        ] {
            assert!(theirs(&npm, name), "{name}");
        }
        // Not a setting of npm's, one that npm did not set, and one that only sounds like it.
        for name in ["PATH", "NODE_OPTIONS", "npm_token"] {
            assert!(!theirs(&npm, name), "{name}");
        }
        assert_eq!(theirs(&npm, "NPM_CONFIG_REGISTRY"), cfg!(windows));
        // Without npm the user has set it in their shell.
        assert!(!theirs(&npm[1..], "npm_config_registry"));
    }

    #[test]
    fn own_path_drops_what_a_project_can_fill() {
        let abs = std::env::temp_dir();
        let bin = abs.join("project").join("node_modules").join(".bin");
        let all = [
            abs.clone(),
            PathBuf::from("."),
            PathBuf::new(),
            "tools".into(),
            bin,
        ];
        let joined = std::env::join_paths(all).unwrap();
        assert_eq!(own_path(&joined), std::env::join_paths([abs]).unwrap());
    }

    #[test]
    fn what_the_login_shell_gives_is_no_longer_marked() {
        let names = ["HTTPS_PROXY", "ACME_UPDATES", "1ST"].map(String::from);
        let shell = HashMap::from(names.map(|name| (name, "the user's".to_string())));
        let left = |marks: &str, signs| left(&list(marks), signs, &shell);
        let updates = "-HTTPS_PROXY ?NO_PROXY 0ACME_UPDATES 1LINT_UPDATES";
        assert_eq!(left(updates, 1).as_deref(), Some("?NO_PROXY 1LINT_UPDATES"));
        assert_eq!(
            left("HTTPS_PROXY 1ST API_KEY", 0).as_deref(),
            Some("API_KEY")
        );
        assert_eq!(left("*", 0).as_deref(), Some("*"));
        assert_eq!(left("HTTPS_PROXY", 0), None);
    }

    #[test]
    fn an_agent_has_no_mark_for_what_the_login_shell_gives() {
        let _guard = crate::log_files::ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        std::env::set_var(UPDATES_MARK, "?HTTPS_PROXY");
        std::env::set_var(DOTENV_MARK, "HTTPS_PROXY API_KEY");
        let mut agent = Command::new("ay");
        let shell = HashMap::from(["HTTPS_PROXY"].map(|name| (name.into(), "the user's".into())));
        overlay(&mut agent, &shell);
        std::env::remove_var(UPDATES_MARK);
        std::env::remove_var(DOTENV_MARK);
        let env: HashMap<_, _> = agent.get_envs().collect();
        assert_eq!(env[OsStr::new(UPDATES_MARK)], None);
        assert_eq!(env[OsStr::new(DOTENV_MARK)], Some(OsStr::new("API_KEY")));
    }
}
