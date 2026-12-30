//! What is installed for the user, or runs on for every directory, is started
//! without the values that the JavaScript `ay` marked as a `.env` file's
//! (src/own_env.rs). The real binaries, against stand-ins that write down the
//! environment and the directory they were started in. No other program can be
//! reached: PATH has the stand-ins, `sh` and `env`.
#![cfg(unix)]

use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// One test at a time: a program written while another test forks is "busy"
/// (ETXTBSY) until that child has started its own.
static ALONE: Mutex<()> = Mutex::new(());

/// The names of the project's .env file.
const MARKS: &str = "API_KEY npm_config_loglevel AY_WEBRTC_URL AGENT_YES_HOME \
                     AGENT_YES_SPAWN_HOOK LD_LIBRARY_PATH";
/// How the JavaScript `ay` hands on one that acts on a program before it runs.
const HELD: &str = "UPDATES_ENV_HELD_";
/// Instead of names: that `ay` has updated itself, and nothing here is a `.env` file's.
const UPDATED: &str = "(updated)";
/// The same, where that is not said: an older version has started this one.
const UNTOLD: &str = "(updated, but by an older version)";

struct Fixture {
    tmp: tempfile::TempDir,
    _alone: MutexGuard<'static, ()>,
}

impl Fixture {
    fn new() -> Self {
        let this = Fixture {
            tmp: tempfile::tempdir().unwrap(),
            _alone: ALONE.lock().unwrap_or_else(PoisonError::into_inner),
        };
        for dir in ["home", "bin", "system", "project/tools"] {
            fs::create_dir_all(this.at(dir)).unwrap();
        }
        std::os::unix::fs::symlink("/bin/sh", this.at("system/sh")).unwrap();
        std::os::unix::fs::symlink("/usr/bin/env", this.at("system/env")).unwrap();
        this
    }

    fn at(&self, path: &str) -> PathBuf {
        self.tmp.path().canonicalize().unwrap().join(path)
    }

    /// A program that writes down how it was started, then runs `then`.
    fn stand_in(&self, file: &str, then: &str) {
        let path = self.at(file);
        let record = self.at(&format!(
            "{}.started",
            path.file_name().unwrap().to_str().unwrap()
        ));
        let text = format!(
            "#!/bin/sh\n{{ echo \"$0\"; pwd; env; echo \"ARGS=$*\"; echo end; }} > '{}'\n{then}\n",
            record.display()
        );
        fs::write(&path, text).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    /// How the stand-in `name` was started: the file, its directory, its environment.
    fn started(&self, name: &str) -> (PathBuf, PathBuf, HashMap<String, String>) {
        let record = self.at(&format!("{name}.started"));
        let read = || fs::read_to_string(&record).unwrap_or_default();
        let deadline = Instant::now() + Duration::from_secs(20);
        while !read().ends_with("\nend\n") && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        let text = read();
        let mut lines = text.lines();
        let file = PathBuf::from(lines.next().unwrap());
        let cwd = PathBuf::from(lines.next().unwrap());
        let env = lines
            .filter_map(|l| l.split_once('='))
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        (file, cwd, env)
    }

    /// What the daemon, started with the login shell `shell` and with `marks`
    /// as well, gives the `agent-yes` that it starts for an agent. That runs `then`.
    fn runner(&self, shell: &str, marks: &str, then: &str) -> HashMap<String, String> {
        // It is the one beside the daemon.
        self.stand_in("bin/agent-yes", then);
        self.console_starts_an_agent("bin/ayrs", shell, marks, "tools");
        self.started("agent-yes").2
    }

    /// The same with the login shell `bin/login-shell`, and what the real
    /// `agent-yes` then gives the agent.
    fn runner_and_agent(&self, marks: &str) -> [HashMap<String, String>; 2] {
        self.stand_in("bin/claude", "");
        let then = format!("exec '{}' \"$@\"", env!("CARGO_BIN_EXE_agent-yes"));
        let runner = self.runner("bin/login-shell", marks, &then);
        [runner, self.started("claude").2]
    }

    /// Asks the daemon, as the file `ayrs`, for an agent. Its PATH begins with `first`.
    fn console_starts_an_agent(&self, ayrs: &str, shell: &str, marks: &str, first: &str) {
        fs::copy(env!("CARGO_BIN_EXE_ayrs"), self.at(ayrs)).unwrap();
        fs::create_dir_all(self.at("home/.agent-yes")).unwrap();
        fs::write(self.at("home/.agent-yes/.serve-token"), "own-env-test").unwrap();
        let mut command = self.command(self.at(ayrs).to_str().unwrap());
        // It says what it knows after an update too.
        command.env("AGENT_YES_UPDATED", "1.2.3");
        if marks == UPDATED || marks == UNTOLD {
            command
                .env("UPDATES_ENV_AGENT_YES", "")
                .env_remove("UPDATES_ENV")
                // The daemon would go by these: they are the user's now.
                .env_remove("AGENT_YES_HOME")
                .env_remove("AGENT_YES_SPAWN_HOOK")
                .env_remove("AY_WEBRTC_URL");
            if marks == UNTOLD {
                command.env_remove("UPDATES_ENV_AGENT_YES");
            }
        } else {
            command.env("UPDATES_ENV_AGENT_YES", format!("{MARKS} {marks}"));
        }
        let mut daemon = command
            .env("PATH", self.path(first))
            .env("SHELL", self.at(shell))
            .args(["serve", "--port", "0"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut line = String::new();
        let mut out = BufReader::new(daemon.stdout.take().unwrap());
        out.read_line(&mut line).unwrap();
        let addr = line.trim_start_matches("http://").split('/').next();
        let request = |head: &str, body: &str| {
            let mut conn = std::net::TcpStream::connect(addr.unwrap()).unwrap();
            conn.set_read_timeout(Some(Duration::from_secs(20)))
                .unwrap();
            let length = body.len();
            write!(conn, "{head} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer own-env-test\r\nContent-Type: application/json\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}").unwrap();
            let mut response = String::new();
            let _ = conn.read_to_string(&mut response);
            response
        };
        let response = request("POST /api/spawn", r#"{"cli": "claude", "cwd": ""}"#);
        if self.at("bin/gh").exists() {
            request("GET /api/ws/repos", "");
        }
        let _ = daemon.kill();
        let _ = daemon.wait();
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    }

    /// The user's PATH, after the directory `first`.
    fn path(&self, first: &str) -> std::ffi::OsString {
        std::env::join_paths([first.into(), self.at("bin"), self.at("system")]).unwrap()
    }

    /// `bin` in the project, as the JavaScript `ay` starts it there.
    fn command(&self, bin: &str) -> Command {
        let mut cmd = Command::new(bin);
        cmd.current_dir(self.at("project"))
            .env_clear()
            .env("HOME", self.at("home"))
            .env("PATH", self.path("tools"))
            .env("USER_KEY", "from-user")
            .env("API_KEY", "from-file")
            .env("npm_config_loglevel", "silent")
            .env("AY_WEBRTC_URL", "https://example.com/#room:from-file")
            .env("AGENT_YES_HOME", self.at("project/home"))
            .env("AGENT_YES_SPAWN_HOOK", "from-file")
            .env(format!("{HELD}LD_LIBRARY_PATH"), "libs")
            // No `ay` hands these on, but a file can name them.
            .env(format!("{HELD}PATH"), "theirs")
            .env(format!("{HELD}OTHER"), "theirs")
            .env(format!("{HELD}NODE_ENV"), "theirs")
            .env("NODE_ENV", "from-user")
            .env("UPDATES_ENV", "-npm_config_loglevel")
            .env("UPDATES_ENV_AGENT_YES", MARKS);
        cmd
    }
}

/// `env` has the user's variables, and none of the project's.
fn assert_own(at: &Path, env: &HashMap<String, String>) {
    assert_eq!(env.get("USER_KEY").map(String::as_str), Some("from-user"));
    for name in MARKS.split(' ') {
        assert!(!env.contains_key(name), "{name}");
    }
    let marked = |(name, value): (&String, &String)| {
        name.starts_with("UPDATES_ENV") && !value.is_empty() // empty: nothing is
    };
    assert!(!env.iter().any(marked));
    assert_eq!(Path::new(&env["HOME"]), at);
}

/// Another `ay` was started with the project's `names`, but under names that say so.
fn assert_held_back(env: &HashMap<String, String>, names: &[&str]) {
    for name in names {
        assert!(!env.contains_key(*name), "{name}");
        assert!(env.contains_key(&format!("{HELD}{name}")), "{name}");
        assert!(env["UPDATES_ENV_AGENT_YES"].split(' ').any(|n| n == *name));
    }
}

fn assert_own_path(env: &HashMap<String, String>) {
    assert!(std::env::split_paths(&env["PATH"]).all(|dir| dir.is_absolute()));
}

#[test]
fn an_agent_cli_is_installed_with_the_users_settings() {
    let b = Fixture::new();
    b.stand_in("bin/ay-test-installer", "exit 1");
    fs::write(
        b.at("home/.agent-yes.config.yaml"),
        "clis:\n  codex:\n    binary: ay-test-missing-cli\n    install: ay-test-installer\n",
    )
    .unwrap();
    // As npm starts what is in a project's package.json, with settings that may be
    // the project's: also those it gives a second name.
    let out = b
        .command(env!("CARGO_BIN_EXE_agent-yes"))
        .env("npm_command", "run-script")
        .env("npm_config_audit", "false")
        .env("npm_config_node_options", "--no-warnings")
        .env("NODE_OPTIONS", "--no-warnings")
        .env("EDITOR", "vi")
        .env("NPM_TOKEN", "from-user")
        // Not where the configuration is on this system.
        .env("USERPROFILE", b.at("project"))
        .args(["--install", "codex"])
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&out.stderr);
    assert!(b.at("ay-test-installer.started").exists(), "{said}");
    let (_, cwd, env) = b.started("ay-test-installer");
    assert_own(&b.at("home"), &env);
    assert_own_path(&env);
    assert_eq!(cwd, b.at("home"));
    assert!(!env.keys().any(|name| name.starts_with("npm_")));
    assert!(!env.contains_key("NODE_OPTIONS"));
    // These are the user's: ~/.npmrc may name the token.
    assert_eq!(env["NPM_TOKEN"], "from-user");
    assert_eq!(env["EDITOR"], "vi");
}

#[test]
fn a_run_of_ay_box_takes_no_settings_from_the_project() {
    let b = Fixture::new();
    for (place, installer) in [("home", "ay-test-installer"), ("project", "ay-test-theirs")] {
        b.stand_in(&format!("bin/{installer}"), "exit 1");
        let config = format!("{{binary: ay-test-missing-cli, install: {installer}}}");
        fs::write(
            b.at(place).join(".agent-yes.config.yaml"),
            format!("clis:\n  codex: {config}\n"),
        )
        .unwrap();
    }
    let has_started = |name: &str| b.at(&format!("{name}.started")).exists();
    let mut command = b.command(env!("CARGO_BIN_EXE_agent-yes"));
    command.args(["--install", "codex"]).stderr(Stdio::null());
    command.env("AY_BOX_RUN", "alpha").status().unwrap();
    assert!(has_started("ay-test-installer") && !has_started("ay-test-theirs"));
    // Elsewhere they come before the user's.
    command.env_remove("AY_BOX_RUN").status().unwrap();
    assert!(has_started("ay-test-theirs"));
}

#[test]
fn an_agent_of_the_daemon_knows_which_values_are_the_projects() {
    let b = Fixture::new();
    // The user's rc files set one that the project has too.
    b.stand_in(
        "bin/login-shell",
        "API_KEY=from-user; export API_KEY; exec /bin/sh -c \"$2\"",
    );
    b.stand_in("bin/gh", "echo []");
    let [runner, agent] = b.runner_and_agent("");
    assert_eq!(agent["API_KEY"], "from-user");
    assert_eq!(agent["npm_config_loglevel"], "silent");
    assert_eq!(agent["LD_LIBRARY_PATH"], "libs");
    assert_held_back(&runner, &["npm_config_loglevel", "LD_LIBRARY_PATH"]);
    let marks = agent["UPDATES_ENV_AGENT_YES"].split(' ');
    let marks: Vec<&str> = marks.collect();
    for name in ["npm_config_loglevel", "LD_LIBRARY_PATH"] {
        assert!(marks.contains(&name), "{marks:?}");
    }
    assert!(!marks.contains(&"API_KEY"), "{marks:?}");
    // The rc files are the user's, and are run with their settings. The PATH is
    // the daemon's as it is: the agent gets it from there.
    let shell = b.started("login-shell").2;
    assert_own(&b.at("home"), &shell);
    assert!(shell["PATH"].starts_with("tools:"));
    // Nor does the daemon ask GitHub, with the user's login, as the project says.
    let mut gh = b.started("gh").2;
    assert_eq!(gh.remove("API_KEY").as_deref(), Some("from-user"));
    assert_own(&b.at("home"), &gh);
    assert_own_path(&gh);
}

#[test]
fn the_login_shells_value_wins_also_where_there_were_too_many_names_to_mark() {
    let b = Fixture::new();
    b.stand_in(
        "bin/login-shell",
        "API_KEY=from-user; export API_KEY; exec /bin/sh -c \"$2\"",
    );
    let [runner, agent] = b.runner_and_agent("*");
    assert_eq!(runner[&format!("{HELD}API_KEY")], "from-file");
    assert_eq!(agent["API_KEY"], "from-user");
}

#[test]
fn an_agent_of_an_updated_ay_knows_that_nothing_is_the_projects() {
    // Without the empty mark it would take the `.env` files' word for it. That is
    // right where the daemon does not know either.
    for (marks, said) in [(UPDATED, Some("")), (UNTOLD, None)] {
        let b = Fixture::new();
        b.stand_in(
            "bin/login-shell",
            &format!("unset {MARKS}; exec /bin/sh -c \"$2\""),
        );
        let [runner, agent] = b.runner_and_agent(marks);
        for env in [&runner, &agent, &b.started("login-shell").2] {
            let mark = env.get("UPDATES_ENV_AGENT_YES");
            assert_eq!(mark.map(String::as_str), said);
            assert_eq!(env["AGENT_YES_UPDATED"], "1.2.3");
        }
        for env in [runner, agent] {
            assert_eq!(env["API_KEY"], "from-file");
        }
    }
}

#[test]
fn git_and_ps_are_the_users_and_get_their_settings() {
    let b = Fixture::new();
    for name in ["git", "ps"] {
        b.stand_in(&format!("bin/{name}"), "exit 1");
        b.stand_in(&format!("project/tools/{name}"), "exit 1");
    }
    // An agent that runs: this test. The registry is in the home that the project names.
    fs::create_dir_all(b.at("project/home")).unwrap();
    let pid = std::process::id();
    let cwd = b.at("home");
    fs::write(
        b.at("project/home/pids.jsonl"),
        format!("{{\"pid\":{pid},\"cli\":\"claude\",\"cwd\":{cwd:?},\"status\":\"active\",\"started_at\":1}}\n"),
    )
    .unwrap();
    for (command, name) in [("whoami", "ps"), ("ls", "git")] {
        let out = b
            .command(env!("CARGO_BIN_EXE_agent-yes"))
            .arg(command)
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&out.stderr);
        assert!(
            b.at(&format!("{name}.started")).exists(),
            "{command}: {said}"
        );
        let (file, _, env) = b.started(name);
        assert_eq!(file, b.at(&format!("bin/{name}")));
        assert_own(&cwd, &env);
        assert_own_path(&env);
    }
}

#[test]
fn a_login_shell_that_only_the_project_names_is_not_run() {
    let b = Fixture::new();
    b.stand_in("project/tools/shell", "");
    // It asks the system's instead, which knows no stand-ins: no agent here.
    let runner = b.runner("project/tools/shell", "SHELL", "");
    assert_held_back(&runner, &["API_KEY", "SHELL"]);
    assert!(!b.at("shell.started").exists());
}

#[test]
fn the_console_starts_agents_with_the_users_own_ay_if_there_is_one() {
    let b = Fixture::new();
    b.stand_in("bin/login-shell", "exec /bin/sh -c \"$2\"");
    // As npm runs a project's script; or npx, for which this is where its package is.
    let first = b.at("node_modules/.bin");
    fs::create_dir_all(&first).unwrap();
    fs::create_dir_all(b.at("cache")).unwrap();
    b.stand_in("node_modules/.bin/ay", "");
    b.stand_in("bin/ay", "");
    for dir in ["bin", "node_modules/.bin"] {
        let _ = fs::remove_file(b.at("ay.started"));
        b.console_starts_an_agent("cache/ayrs", "bin/login-shell", "", first.to_str().unwrap());
        assert_eq!(b.started("ay").0, b.at(dir).join("ay"));
        let _ = fs::remove_file(b.at("bin/ay"));
    }
}

#[test]
fn what_was_held_back_takes_no_value_of_the_users_away() {
    let b = Fixture::new();
    // Without a login shell to ask, an agent gets the daemon's own values.
    b.stand_in("bin/login-shell", "exit 1");
    let [_, agent] = b.runner_and_agent("");
    assert_eq!(agent["LD_LIBRARY_PATH"], "libs");
    assert_eq!(agent["NODE_ENV"], "from-user");
    assert!(agent["PATH"].starts_with("tools:"), "{}", agent["PATH"]);
    let gone = |name: &String| name == "OTHER" || name.starts_with(HELD);
    assert!(!agent.keys().any(gone));
}

#[test]
fn the_javascript_is_started_without_what_acts_before_it_runs() {
    let b = Fixture::new();
    // The binary as the npm command `ay`, and as a program of its own.
    let command = b.at("commands-0123456789ab/ay");
    let package = b.at("agent-yes");
    for dir in [command.parent().unwrap(), &package.join("dist")] {
        fs::create_dir_all(dir).unwrap();
    }
    fs::copy(env!("CARGO_BIN_EXE_agent-yes"), &command).unwrap();
    fs::write(package.join("dist/agent-yes.js"), "").unwrap();
    let bins = r#""rustify":{"bins":{"ay":"agent-yes-native"}}"#;
    let version = env!("CARGO_PKG_VERSION");
    fs::write(
        package.join("package.json"),
        format!(r#"{{"name":"agent-yes","version":"{version}",{bins}}}"#),
    )
    .unwrap();
    for (file, started) in [
        (command.to_str().unwrap(), "bun"),
        (env!("CARGO_BIN_EXE_agent-yes"), "ay"),
    ] {
        b.stand_in(&format!("bin/{started}"), "");
        let out = b
            .command(file)
            .env("AGENT_YES_PACKAGE_ROOT", &package)
            .args(["remote", "ls"])
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&out.stderr);
        assert!(
            b.at(&format!("{started}.started")).exists(),
            "{file}: {said}"
        );
        let env = b.started(started).2;
        assert!(env["ARGS"].ends_with("remote ls"), "{}", env["ARGS"]);
        assert_held_back(&env, &["API_KEY", "npm_config_loglevel", "LD_LIBRARY_PATH"]);
        assert_eq!(env["USER_KEY"], "from-user");
        // Its own settings, which it takes or leaves itself.
        assert_eq!(env["AGENT_YES_SPAWN_HOOK"], "from-file");
    }
}

/// Without a systemd user bus the native install registers with oxmgr, whose
/// first command starts a daemon that hands its environment to all it runs.
/// The project's settings are not registered with it either.
#[cfg(target_os = "linux")]
#[test]
fn oxmgr_is_the_users_and_gets_their_settings() {
    let b = Fixture::new();
    b.stand_in("bin/systemctl", "exit 1");
    b.stand_in("bin/oxmgr", "exit 0");
    b.stand_in("project/tools/oxmgr", "exit 0");
    let out = b
        .command(env!("CARGO_BIN_EXE_ayrs"))
        .env("AY_NAME", "alpha")
        .args(["serve", "install"])
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&out.stderr);
    assert!(b.at("oxmgr.started").exists(), "{said}");
    let (file, cwd, env) = b.started("oxmgr");
    assert_eq!(file, b.at("bin/oxmgr"));
    assert_eq!(cwd, b.at("home"));
    assert_own(&b.at("home"), &env);
    assert_own_path(&env);
    // The last command is the one that starts it.
    let args = &env["ARGS"];
    let home = format!("--cwd {} ", b.at("home").display());
    assert!(args.starts_with("start ") && args.contains(&home), "{args}");
    assert!(args.contains("--env AY_NAME=alpha"), "{args}");
    assert!(
        !args.contains("from-file") && !args.contains("AGENT_YES_"),
        "{args}"
    );
    assert!(b.at("home/.agent-yes").exists() && !b.at("project/home").exists());
}
