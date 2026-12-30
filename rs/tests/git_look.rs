//! `ay ls` asks git about the directory of every agent. A repository's settings
//! name programs that git runs, so whose settings count matters (src/git_look.rs).
#![cfg(unix)]

use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// One test at a time: a program written while another test forks is "busy"
/// (ETXTBSY) until that child has started its own.
fn alone() -> MutexGuard<'static, ()> {
    static ALONE: Mutex<()> = Mutex::new(());
    ALONE.lock().unwrap_or_else(PoisonError::into_inner)
}

/// `git <args>` in `dir`, by no settings but the test's.
fn git(dir: &Path, args: &[&str]) -> Command {
    let mut cmd = Command::new("git");
    cmd.args(args)
        .current_dir(dir)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_SYSTEM", "/dev/null")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .stdout(Stdio::null());
    cmd
}

/// A repository in `dir` with one new file, whose settings name `program` for git.
fn repository(dir: &Path, program: &Path, more: &[&str]) {
    fs::create_dir_all(dir).unwrap();
    let init = [&["init", "-q", "-b", "alpha"], more].concat();
    assert!(git(dir, &init).status().unwrap().success());
    let program = program.to_str().unwrap();
    let set = git(dir, &["config", "core.fsmonitor", program]).status();
    assert!(set.unwrap().success());
    fs::write(dir.join("file"), "").unwrap();
}

struct Agent(Child);
impl Drop for Agent {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn a_listing_runs_only_what_the_settings_of_the_users_own_checkouts_name() {
    let _alone = alone();
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let at = |path: &str| root.join(path);
    // Says for which repository it ran.
    let program = at("program");
    fs::write(
        &program,
        format!("#!/bin/sh\npwd >> '{}'\n", at("ran").display()),
    )
    .unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();

    repository(&at("checkout"), &program, &[]);
    repository(&at("clone"), &program, &[]);
    fs::create_dir_all(at("clone/sub")).unwrap();
    // Its agent has put a link in the place of the directory that it was started in.
    std::os::unix::fs::symlink(at("checkout"), at("clone/out")).unwrap();
    // The files of a repository, as a project can carry them.
    repository(&at("project/sub"), &program, &["--bare"]);
    for (name, value) in [("core.bare", "false"), ("core.worktree", ".")] {
        let set = git(&at("project/sub"), &["config", name, value]).status();
        assert!(set.unwrap().success());
    }

    let home = at("home/.agent-yes");
    fs::create_dir_all(home.join("box/records")).unwrap();
    let record = format!(r#"{{"clone":{:?},"branch":"ay/box/a"}}"#, at("clone"));
    fs::write(home.join("box/records/a.json"), record).unwrap();
    let mut rows = String::new();
    let mut agents = Vec::new();
    for dir in ["checkout", "clone/sub", "clone/out", "project/sub"] {
        let agent = Command::new("sleep").arg("60").spawn().unwrap();
        rows += &format!(
            "{{\"pid\":{},\"cli\":\"claude\",\"cwd\":{:?},\"status\":\"active\",\"started_at\":{}}}\n",
            agent.id(),
            at(dir),
            std::time::UNIX_EPOCH.elapsed().unwrap().as_millis(),
        );
        agents.push(Agent(agent));
    }
    fs::write(home.join("pids.jsonl"), rows).unwrap();

    let out = Command::new(env!("CARGO_BIN_EXE_agent-yes"))
        .arg("ls")
        .current_dir(&root)
        .env_clear()
        .env("HOME", at("home"))
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("COLUMNS", "300")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_SYSTEM", "/dev/null")
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&out.stdout);
    let row = |dir: &str| {
        let cwd = at(dir).display().to_string();
        let shown = dir.to_string();
        said.lines()
            .find(|line| line.contains(&cwd) || line.contains(&shown))
            .unwrap_or_else(|| panic!("no {dir} in {said}"))
            .trim_end()
            .to_string()
    };
    assert!(row("checkout").ends_with("⎇alpha ±1"), "{said}");
    assert!(row("clone/sub").ends_with("⎇ay/box/a"), "{said}");
    assert!(row("clone/out").ends_with("⎇ay/box/a"), "{said}");
    assert!(row("project/sub").ends_with("project/sub"), "{said}");
    let ran = fs::read_to_string(at("ran")).unwrap_or_default();
    let ran: std::collections::HashSet<&str> = ran.lines().collect();
    let expected = at("checkout");
    assert_eq!(ran, [expected.to_str().unwrap()].into());
}

/// It knows how an agent of `ay box` is started again, and starts none outside its box.
#[test]
fn a_restart_of_a_boxed_agent_is_left_to_the_javascript() {
    let _alone = alone();
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let at = |path: &str| root.join(path);
    let program = |path: &str, text: &str| {
        fs::create_dir_all(at(path).parent().unwrap()).unwrap();
        fs::write(at(path), text).unwrap();
        fs::set_permissions(at(path), fs::Permissions::from_mode(0o755)).unwrap();
    };
    // An installed `ay`, and the one on PATH that a restart starts.
    program(
        "agent-yes/dist/agent-yes.js",
        "#!/bin/sh\necho \"javascript: $*\"\n",
    );
    program("bin/agent-yes", "#!/bin/sh\n");
    let version = env!("CARGO_PKG_VERSION");
    let package = format!(
        r#"{{"name":"agent-yes","version":"{version}","rustify":{{"bins":{{"ay":"agent-yes-native"}}}}}}"#
    );
    fs::write(at("agent-yes/package.json"), package).unwrap();
    fs::copy(env!("CARGO_BIN_EXE_agent-yes"), at("agent-yes-native")).unwrap();
    std::os::unix::fs::symlink("agent-yes-native", at("ay")).unwrap();
    let home = at("home/.agent-yes");
    fs::create_dir_all(&home).unwrap();
    // It has ended: no process has this pid.
    let registered = |cwd: &Path| {
        let row = format!(
            "{{\"pid\":4194403,\"cli\":\"claude\",\"cwd\":{cwd:?},\"status\":\"exited\",\"started_at\":1}}\n"
        );
        fs::write(home.join("pids.jsonl"), row).unwrap();
    };
    registered(&root);

    let restart = || {
        let out = Command::new(at("ay"))
            .args(["restart", "4194403"])
            .current_dir(&root)
            .env_clear()
            .env("HOME", at("home"))
            .env("PATH", at("bin"))
            .env("AGENT_YES_NO_UPDATE", "1")
            .env("AGENT_YES_PACKAGE_ROOT", at("agent-yes"))
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).into_owned()
    };
    // The box was used, but not for this one.
    fs::create_dir_all(home.join("box/records")).unwrap();
    let record = |clone: &Path| {
        let run = json!({ "clone": clone, "branch": "ay/box/a" }).to_string();
        fs::write(home.join("box/records/a.json"), run).unwrap();
    };
    record(&root.join("clone"));
    assert!(restart().starts_with("restarted claude in "));
    record(&root);
    assert_eq!(restart(), "javascript: restart 4194403\n");
    // From in its clone it can have put a link to elsewhere in the place of its directory.
    fs::create_dir(at("clone")).unwrap();
    std::os::unix::fs::symlink(at("home"), at("clone/out")).unwrap();
    // The user can have made one that leads there.
    std::os::unix::fs::symlink(at("clone"), at("link")).unwrap();
    record(&at("clone"));
    for dir in ["clone/out", "link"] {
        registered(&at(dir));
        assert_eq!(restart(), "javascript: restart 4194403\n", "{dir}");
    }
}

/// What a boxed agent can write, the console's daemon does not run either.
#[test]
fn a_daemon_starts_neither_git_nor_ay_in_a_clone() {
    let _alone = alone();
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let at = |path: &str| root.join(path);
    let program = |path: &str, text: &str| {
        fs::write(at(path), format!("#!/bin/sh\n{text}\n")).unwrap();
        fs::set_permissions(at(path), fs::Permissions::from_mode(0o755)).unwrap();
    };
    program("program", &format!("pwd >> '{}'", at("ran").display()));
    // The `ay` that the daemon starts says where, and with what.
    let started = at("started");
    program(
        "agent-yes",
        &format!(
            "echo \"$(pwd) $*\" > '{0}.new'; mv '{0}.new' '{0}'",
            started.display()
        ),
    );
    fs::copy(env!("CARGO_BIN_EXE_ayrs"), at("ayrs")).unwrap();

    let tree = at("home/ws/acme/widget/tree");
    let (clone, main, dev) = (tree.join("ay-box-a"), tree.join("main"), at("dev"));
    let folder = at("folder");
    fs::create_dir_all(&folder).unwrap();
    for (dir, origin) in [
        (&clone, "https://github.com/acme/widget"),
        (&dev, "https://github.com/acme/widget"),
        (&main, main.to_str().unwrap()),
    ] {
        repository(dir, &at("program"), &[]);
        let made = git(dir, &["remote", "add", "origin", origin]).status();
        assert!(made.unwrap().success());
    }
    let program = at("program");
    let upload = [
        "config",
        "remote.origin.uploadpack",
        program.to_str().unwrap(),
    ];
    assert!(git(&clone, &upload).status().unwrap().success());
    // The user's own checkouts name no program here.
    for dir in [&main, &dev] {
        let unset = git(dir, &["config", "--unset", "core.fsmonitor"]).status();
        assert!(unset.unwrap().success());
    }
    let _ = fs::remove_file(at("ran"));
    let alice = [
        "-c",
        "user.name=alice",
        "-c",
        "user.email=alice@example.com",
    ];
    let commit = ["commit", "-q", "--allow-empty", "-m", "first"];
    let made = git(&main, &[&alice[..], &commit].concat()).status();
    assert!(made.unwrap().success());
    // A run of --branch can have the default branch of a repository, which nobody names.
    let tool = "https://example.com/acme/tool.git";
    let second = at("home/ws/acme/tool/tree/alpha");
    fs::create_dir_all(&second).unwrap();
    let settings = format!("[url {main:?}]\n  insteadOf = {tool}\n");
    fs::write(at("gitconfig"), settings).unwrap();

    // Two whose runner was started with the box, one without, and two that have ended.
    let running = |boxed: bool| {
        let mut sleep = Command::new("sleep");
        sleep.arg("60").env_remove("AY_BOX_RUN");
        if boxed {
            sleep.env("AY_BOX_RUN", "a");
        }
        Agent(sleep.spawn().unwrap())
    };
    let (boxed, direct, other) = (running(true), running(true), running(false));
    let own = running(false); // in a checkout of the user's
    let (ended, replaced) = (4_194_403, 4_194_404);
    let home = at("home/.agent-yes");
    fs::create_dir_all(home.join("box/records")).unwrap();
    for (name, run) in [
        ("a", json!({ "clone": clone, "branch": "ay/box/a" })),
        (
            "b",
            json!({ "launchCwd": folder, "ownerPid": direct.0.id() }),
        ),
        ("c", json!({ "clone": second, "branch": "alpha" })),
        // The user has put a checkout where this one was.
        (
            "d",
            json!({ "clone": dev, "pruned": true, "runners": [replaced] }),
        ),
    ] {
        let file = home.join(format!("box/records/{name}.json"));
        fs::write(file, run.to_string()).unwrap();
    }
    let rows = [
        (boxed.0.id(), &clone),
        (direct.0.id(), &folder),
        (other.0.id(), &clone),
        (own.0.id(), &main),
        (ended, &clone),
        (replaced, &dev),
    ];
    let now = std::time::UNIX_EPOCH.elapsed().unwrap().as_millis() as u64;
    let rows = rows.map(|(pid, cwd)| {
        let status = if pid >= ended { "exited" } else { "active" };
        let row =
            json!({ "pid": pid, "cli": "claude", "cwd": cwd, "status": status, "started_at": now });
        format!("{row}\n")
    });
    fs::write(home.join("pids.jsonl"), rows.concat()).unwrap();
    fs::write(home.join(".serve-token"), "git-look-test").unwrap();
    let hook = format!("echo \"$KOHO_ACTION\" >> '{}'", at("hooks").display());
    let config = json!({ "provisionHook": hook }).to_string();
    fs::write(home.join("config.json"), config).unwrap();
    fs::set_permissions(home.join("config.json"), fs::Permissions::from_mode(0o600)).unwrap();

    let mut daemon = Agent(
        Command::new(at("ayrs"))
            .args(["serve", "--port", "0"])
            .current_dir(&root)
            .env_clear()
            .env("HOME", at("home"))
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("GIT_CONFIG_GLOBAL", at("gitconfig"))
            .env("GIT_CONFIG_SYSTEM", "/dev/null")
            .stdout(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let mut line = String::new();
    BufReader::new(daemon.0.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let addr = line.trim().strip_prefix("http://").unwrap();
    let addr = addr.split('/').next().unwrap();
    let ask = |what: &str, body: Value| {
        let method = if body.is_null() { "GET" } else { "POST" };
        let body = if body.is_null() {
            String::new()
        } else {
            body.to_string()
        };
        let mut conn = TcpStream::connect(addr).unwrap();
        conn.set_read_timeout(Some(Duration::from_secs(30)))
            .unwrap();
        write!(
            conn,
            "{method} /api/{what} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer git-look-test\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
        let mut answer = String::new();
        conn.read_to_string(&mut answer).unwrap();
        let (head, body) = answer.split_once("\r\n\r\n").unwrap();
        let status = head.split(' ').nth(1).unwrap().to_string();
        (status, body.to_string())
    };
    let json = |what: &str| {
        let (status, body) = ask(what, Value::Null);
        assert_eq!(status, "200", "{what}: {body}");
        serde_json::from_str::<Value>(&body).unwrap()
    };

    let agents = json("ls");
    let row = |pid: u32| {
        let mut rows = agents.as_array().unwrap().iter();
        rows.find(|row| row["pid"] == pid).unwrap()
    };
    assert_eq!(row(boxed.0.id())["git"]["branch"], "ay/box/a");
    assert_eq!(row(boxed.0.id())["git"]["dirty"], Value::Null);
    // Git runs behind the list. Once it has for the last one, it had for all.
    let until = Instant::now() + Duration::from_secs(20);
    loop {
        let agents = json("ls");
        let mut rows = agents.as_array().unwrap().iter();
        let git = &rows.find(|row| row["pid"] == own.0.id()).unwrap()["git"];
        if !git.is_null() {
            assert_eq!(
                (&git["branch"], &git["changed"]),
                (&json!("alpha"), &json!(1))
            );
            break;
        }
        assert!(Instant::now() < until, "{agents}");
        std::thread::sleep(Duration::from_millis(20));
    }
    let branches = json("ws/branches?repo=acme/widget");
    assert_eq!(branches["source"], "ls-remote", "{branches}");
    let branches = branches["branches"].as_array().unwrap();
    let paths: Vec<_> = branches.iter().map(|branch| &branch["path"]).collect();
    assert_eq!(paths, [&Value::Null, &json!(main)], "{branches:?}");
    let (_, said) = ask(&format!("ws/status?path={}", clone.display()), Value::Null);
    assert!(said.contains("a clone of `ay box`"), "{said}");

    let github = "https://github.com/acme/widget/tree/ay-box-a";
    for how in [
        json!({ "fork": { "fromCwd": clone, "branch": "feat/x" } }),
        json!({ "fork": { "fromCwd": dev, "branch": "ay-box-a" } }),
        json!({ "from": github }),
        json!({ "from": tool }),
    ] {
        let mut body = json!({ "cli": "claude", "prompt": "x" });
        body.as_object_mut()
            .unwrap()
            .extend(how.as_object().unwrap().clone());
        let (status, said) = ask("spawn", body);
        assert_eq!(status, "409", "{said}");
        assert!(said.contains("a clone of `ay box`"), "{said}");
    }
    // The user's hook runs in the directory that is forked.
    let hooks = fs::read_to_string(at("hooks")).unwrap();
    assert_eq!(hooks, "fork\nfrom\nfrom\n");
    let left = fs::read_dir(second.parent().unwrap()).unwrap();
    assert_eq!(left.count(), 1);

    for pid in [other.0.id(), ended, replaced] {
        let (status, said) = ask("restart", json!({ "keyword": pid.to_string() }));
        assert_eq!(status, "409", "{said}");
        assert!(said.contains("is an agent of ay box"), "{said}");
    }
    assert!(!started.exists());
    for pid in [boxed.0.id(), direct.0.id()] {
        let (status, said) = ask("restart", json!({ "keyword": pid.to_string() }));
        assert_eq!(status, "200", "{said}");
        let until = Instant::now() + Duration::from_secs(20);
        while !started.exists() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        let said = fs::read_to_string(&started).unwrap();
        assert_eq!(said, format!("{} restart {pid}\n", at("home").display()));
        fs::remove_file(&started).unwrap();
    }
    let ran = fs::read_to_string(at("ran"));
    assert!(ran.is_err(), "ran in {ran:?}");
}

/// Nor does the runner of a boxed agent, for the text that comes through a pipe.
#[test]
fn a_boxed_runner_starts_ay_outside_the_clone() {
    let _alone = alone();
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let at = |path: &str| root.join(path);
    let program = |path: &str, text: &str| {
        fs::write(at(path), format!("#!/bin/sh\n{text}\n")).unwrap();
        fs::set_permissions(at(path), fs::Permissions::from_mode(0o755)).unwrap();
    };
    for dir in ["bin", "clone", "home"] {
        fs::create_dir(at(dir)).unwrap();
    }
    let said = at("said");
    // It shows an input box, so the runner hands it the text.
    program(
        "bin/claude",
        "printf '\\342\\235\\257 \\n  ? for shortcuts\\n'; exec sleep 20",
    );
    program(
        "ay",
        &format!(
            "echo \"$(pwd) $AY_BOX_CWD\" > '{0}.new'; mv '{0}.new' '{0}'",
            said.display()
        ),
    );
    let started = |run: Option<&str>| {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_agent-yes"));
        let path = std::env::var("PATH").unwrap();
        cmd.arg("claude")
            .current_dir(at("clone"))
            .env_clear()
            .env("HOME", at("home"))
            .env("PATH", format!("{}:{path}", at("bin").display()))
            .env("AGENT_YES_JS_CLI", at("ay"))
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Some(run) = run {
            cmd.env("AY_BOX_RUN", run);
        }
        let mut runner = Agent(cmd.spawn().unwrap());
        let mut pipe = runner.0.stdin.take().unwrap();
        pipe.write_all(b"alpha\n").unwrap();
        let until = Instant::now() + Duration::from_secs(20);
        while !said.exists() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        let text = fs::read_to_string(&said).unwrap();
        fs::remove_file(&said).unwrap();
        text
    };
    let clone = at("clone").display().to_string();
    assert_eq!(started(Some("a")), format!("/ {clone}\n"));
    assert_eq!(started(None), format!("{clone} \n"));
}
