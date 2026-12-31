//! Real dlopen and process isolation tests. Set AY_TEST_MOD_JS to the absolute
//! path of dist/agent-yes.js after a local build to include the JS front door.
#![cfg(any(
    target_os = "macos",
    all(target_os = "linux", not(target_feature = "crt-static"))
))]

use std::{
    env, fs,
    io::Write,
    os::unix::{ffi::OsStrExt, fs::symlink, process::ExitStatusExt},
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    time::{Duration, Instant},
};

const BIN: &str = env!("CARGO_BIN_EXE_agent-yes");

fn build(dir: &Path, rev: &str) -> PathBuf {
    let out = dir.join(format!("fixture {rev}{}", env::consts::DLL_SUFFIX));
    let mut cmd = Command::new("rustc");
    cmd.args([
        "--edition=2021",
        "--crate-type=cdylib",
        "tests/fixtures/command_mod.rs",
    ])
    .env("REVISION", rev)
    .arg("-o")
    .arg(&out);
    if rev == "missing" {
        cmd.args(["--cfg", "missing"]);
    }
    assert!(cmd.status().unwrap().success());
    out
}

struct Lab<'a> {
    home: &'a Path,
    program: PathBuf,
}

impl Lab<'_> {
    fn cmd(&self, args: &[&str]) -> Command {
        let mut cmd = if self.program.extension().is_some_and(|ext| ext == "js") {
            let mut c = Command::new("bun");
            c.args(["--no-install", "--no-env-file"]).arg(&self.program);
            c
        } else {
            Command::new(&self.program)
        };
        cmd.env_clear()
            .env("HOME", self.home)
            .env("AGENT_YES_NO_UPDATE", "1")
            .env(
                "PATH",
                env::join_paths([
                    self.home.join("bin"),
                    PathBuf::from("/usr/bin"),
                    PathBuf::from("/bin"),
                ])
                .unwrap(),
            )
            .current_dir(self.home)
            .args(args);
        cmd
    }

    fn call(&self, args: &[&str], code: i32) -> Output {
        let result = self.cmd(args).output().unwrap();
        assert_eq!(result.status.code(), Some(code), "{args:?}: {result:?}");
        result
    }

    fn waiting_worker(&self) -> std::process::Child {
        let marker = self.home.join("started");
        let mut running = self
            .cmd(&["sample", "wait"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(30);
        while fs::read_to_string(&marker).unwrap_or_default().is_empty() {
            assert!(
                Instant::now() < deadline && running.try_wait().unwrap().is_none(),
                "module did not start"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(
            fs::read_to_string(&marker).unwrap(),
            running.id().to_string()
        );
        fs::remove_file(marker).unwrap();
        running
    }

    fn check_weblm(&self, v1: &str) {
        let store = self.home.join(".agent-yes/modules");
        let record = store.join("weblm.json");
        let snapshot = || {
            let entry: serde_json::Value =
                serde_json::from_slice(&fs::read(&record).unwrap()).unwrap();
            let id = entry["current"]["weblm_v1"].as_str().unwrap();
            store.join(format!("weblm-{id}.js"))
        };
        // No directory search, no generic installation by name.
        fs::write(self.home.join("weblm.js"), "throw Error('untrusted')").unwrap();
        self.call(&["mod", "add", "sample"], 1);
        self.call(&["mod", "run", "weblm", "--help"], 1);
        self.call(&["mod", "update", "weblm"], 1);
        assert!(!record.exists());
        self.call(&["mod", "add", "weblm"], 0);
        assert!(
            String::from_utf8_lossy(&self.call(&["mod", "ls"], 0).stdout)
                .contains("(experimental Claude reader)")
        );
        let first = snapshot();
        assert_eq!(
            fs::read(&first).unwrap(),
            include_bytes!("../src/command_mod/reader.js")
        );
        self.call(&["mod", "add", "weblm"], 1);
        let help = self.call(&["weblm", "--help"], 0).stdout;
        assert!(String::from_utf8_lossy(&help).contains("claude tail SESSION_ID"));
        assert_eq!(
            self.call(&["mod", "run", "weblm", "--help"], 0).stdout,
            help
        );
        let denied = self.call(&["weblm", "claude", "ls", "--json"], 2);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&denied.stdout).unwrap()["error"],
            "profile_required"
        );
        self.call(&["mod", "update", "weblm"], 0);
        assert_ne!(snapshot(), first);
        self.call(&["mod", "rollback", "weblm"], 0);
        assert_eq!(snapshot(), first);
        // The existing explicit library form is still available for this name.
        self.call(&["mod", "update", "weblm", v1], 0);
        assert_eq!(self.call(&["weblm"], 0).stdout, b"v1|5:weblm\n");
        self.call(&["mod", "rollback", "weblm"], 0);
        assert_eq!(self.call(&["weblm", "--help"], 0).stdout, help);
        fs::remove_file(&first).unwrap();
        symlink(self.home.join("weblm.js"), &first).unwrap();
        self.call(&["mod", "run", "weblm", "--help"], 1);
        self.call(&["mod", "rm", "weblm"], 0);
        self.call(&["mod", "run", "weblm", "--help"], 1);
        assert!(!record.exists());
        let config = self.home.join(".agent-yes.config.json");
        fs::write(&config, r#"{"clis":{"weblm":{}}}"#).unwrap();
        self.call(&["mod", "add", "weblm"], 1);
        fs::remove_file(&config).unwrap();
        fs::remove_file(self.home.join("weblm.js")).unwrap();
    }

    fn check(&self, v1: &str, v2: &str, missing: &str) {
        self.check_weblm(v1);
        assert_eq!(
            self.call(&["mod", "ls"], 0).stdout,
            b"profile  bundled\nprofile-codex  bundled\nprofile-claude  bundled\nprofile-agy  bundled\ncodex-cloud  bundled\n"
        );
        self.call(&["codex-cloud", "--help"], 0);
        self.call(&["mod", "rm", "codex-cloud"], 0);
        assert_eq!(self.call(&["mod", "ls"], 0).stdout,b"profile  bundled\nprofile-codex  bundled\nprofile-claude  bundled\nprofile-agy  bundled\n");
        self.call(&["codex-cloud", "ls"], 1);
        self.call(&["mod", "run", "codex-cloud", "--help"], 1);
        self.call(&["mod", "add", "codex-cloud"], 0);
        self.call(&["codex-cloud", "--help"], 0);
        for name in [
            "ls",
            "setup",
            "mod",
            "cy",
            "codex-yes",
            "codex",
            "../outside",
            "a.b",
            "",
        ] {
            self.call(&["mod", "add", name, v1], 1);
        }
        self.call(&["mod", "add", "sample", v1], 0);
        self.call(&["mod", "add", "sample", v2], 1);
        self.call(&["mod", "rollback", "sample"], 1);
        self.call(&["mod", "update", "sample", "absent"], 1);
        let raw = ["sample", "--version", "--worktree=x", "--", "", "a b", "λ"];
        let expected = "v1|6:sample|9:--version|12:--worktree=x|2:--|0:|3:a b|2:λ\n".as_bytes();
        assert_eq!(self.call(&raw, 0).stdout, expected);
        assert_eq!(
            self.call(&[&["mod", "run"][..], &raw].concat(), 0).stdout,
            expected
        );
        self.call(&["sample", "exit"], 23);
        if self.program.extension().is_some() {
            self.call(&["sample", "callback"], 0);
        }
        if self.program.extension().is_none() {
            let bytes = self
                .cmd(&["sample"])
                .arg(std::ffi::OsStr::from_bytes(b"\xff"))
                .output()
                .unwrap();
            assert_eq!(bytes.stdout, b"v1|6:sample|1:\xff\n");
        }

        let mut running = self.waiting_worker();
        self.call(&["mod", "update", "sample", v2], 0);
        assert_eq!(self.call(&["sample"], 0).stdout, b"v2|6:sample\n");
        running.stdin.take().unwrap().write_all(b"x").unwrap();
        let result = running.wait_with_output().unwrap();
        assert!(result.status.success());
        assert_eq!(result.stdout, b"v1|6:sample|4:wait\nv1\n");

        let mut receiver = self.waiting_worker();
        // SAFETY: this is our own unreaped child, never a PID supplied by a file.
        assert_eq!(
            unsafe { libc::kill(receiver.id() as i32, libc::SIGTERM) },
            0
        );
        let until = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(status) = receiver.try_wait().unwrap() {
                assert_eq!(status.signal(), Some(libc::SIGTERM));
                break;
            }
            assert!(Instant::now() < until, "module did not receive TERM");
            std::thread::sleep(Duration::from_millis(20));
        }

        self.call(&["mod", "rollback", "sample"], 0);
        assert_eq!(self.call(&["sample"], 0).stdout, b"v1|6:sample\n");
        self.call(&["mod", "update", "sample", missing], 0);
        let listing = self.call(&["mod", "ls"], 0);
        assert!(String::from_utf8_lossy(&listing.stdout).contains("rollback available"));
        let error = self.call(&["sample"], 1);
        assert!(String::from_utf8_lossy(&error.stderr).contains("ay_mod_main_v1"));
        self.call(&["mod", "rollback", "sample"], 0);

        let config = self.home.join(".agent-yes.config.json");
        fs::write(&config, r#"{"clis":{"sample":{},"custom":{}}}"#).unwrap();
        self.call(&["mod", "add", "custom", v1], 1);
        self.call(&["mod", "run", "sample"], 1);
        self.call(&["mod", "rm", "sample"], 0);
        fs::remove_file(config).unwrap();
        self.call(&["mod", "run", "sample"], 1);
        assert_eq!(
            self.call(&["mod", "ls"], 0).stdout,
            b"profile  bundled\nprofile-codex  bundled\nprofile-claude  bundled\nprofile-agy  bundled\ncodex-cloud  bundled\n"
        );
    }
}

#[test]
fn both_native_roles_and_optional_js() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let v1 = build(home, "v1");
    let v2 = build(home, "v2");
    let missing = build(home, "missing");
    let native = home.join("rustify/ay");
    fs::create_dir(native.parent().unwrap()).unwrap();
    fs::write(home.join("package.json"), "{}").unwrap();
    fs::write(home.join("rustify/package.json"), "{}").unwrap();
    fs::hard_link(BIN, &native)
        .or_else(|_| fs::copy(BIN, &native).map(|_| ()))
        .unwrap();
    let mut programs = vec![PathBuf::from(BIN), native];
    if let Some(script) = env::var_os("AY_TEST_MOD_JS") {
        let bun = env::split_paths(&env::var_os("PATH").unwrap())
            .filter(|dir| dir.is_absolute())
            .map(|dir| dir.join("bun"))
            .find(|bin| bin.is_file())
            .expect("Bun required for the JS entry");
        fs::create_dir(home.join("bin")).unwrap();
        symlink(bun, home.join("bin/bun")).unwrap();
        programs.push(fs::canonicalize(script).unwrap());
    }
    for program in programs {
        Lab { home, program }.check(
            v1.to_str().unwrap(),
            v2.to_str().unwrap(),
            missing.to_str().unwrap(),
        );
    }
}

#[test]
fn cloud_from_a_platform_runner_keeps_its_own_manager() {
    use std::os::unix::{fs::PermissionsExt, process::CommandExt};

    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let program = home.join("bin/agent-yes-native");
    fs::create_dir(home.join("bin")).unwrap();
    fs::hard_link(BIN, &program)
        .or_else(|_| fs::copy(BIN, &program).map(|_| ()))
        .unwrap();
    fs::write(home.join("package.json"), "{}").unwrap();
    fs::create_dir(home.join("dist")).unwrap();
    let entry = home.join("dist/agent-yes.js");
    // Stand in for the package entry, including the binding it gives a worker.
    fs::write(
        &entry,
        r#"#!/bin/sh
case "$1" in
  codex-cloud) export AGENT_YES_JS_CLI="$0"
    exec "$HOME/bin/agent-yes-native" --cli=ay-mod-v1 -- run "$@" ;;
  auth) echo "$@" ;;
  *) exit 41 ;;
esac
"#,
    )
    .unwrap();
    fs::set_permissions(&entry, fs::Permissions::from_mode(0o700)).unwrap();
    let out = Lab { home, program }
        .cmd(&["codex-cloud", "profiles", "--help"])
        .arg0("ay")
        .env("AGENT_YES_PACKAGE_ROOT", home)
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    assert_eq!(out.stdout, b"auth profiles codex --help\n");
}

#[test]
fn catalog_cannot_redirect_to_another_file() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let lab = Lab {
        home,
        program: PathBuf::from(BIN),
    };
    let store = home.join(".agent-yes/modules");
    fs::create_dir_all(&store).unwrap();
    let record = store.join("sample.json");
    fs::write(&record, r#"{"current":"../../outside"}"#).unwrap();
    let bad = lab.call(&["sample"], 1);
    assert!(String::from_utf8_lossy(&bad.stderr).contains("invalid snapshot ID"));
    let id = "0".repeat(32);
    fs::write(&record, format!(r#"{{"current":"{id}"}}"#)).unwrap();
    symlink(
        BIN,
        store.join(format!("module-{id}{}", env::consts::DLL_SUFFIX)),
    )
    .unwrap();
    let bad = lab.call(&["mod", "run", "sample"], 1);
    assert!(String::from_utf8_lossy(&bad.stderr).contains("unsafe snapshot"));
}

#[test]
fn profile_dependencies_are_checked_on_each_invocation() {
    let dir = tempfile::tempdir().unwrap();
    let lab = Lab {
        home: dir.path(),
        program: BIN.into(),
    };
    lab.call(&["mod", "run", "profile", "--help"], 0);
    lab.call(&["mod", "rm", "profile-agy"], 0);
    lab.call(&["mod", "run", "profile", "status", "agy", "example"], 1);
    let listing = String::from_utf8(lab.call(&["mod", "ls"], 0).stdout).unwrap();
    assert!(!listing.contains("profile-agy"));
    assert!(listing.contains("profile-claude"));
    lab.call(&["mod", "add", "profile-agy"], 0);
    lab.call(&["mod", "run", "profile-agy", "--help"], 0);
    lab.call(&["mod", "rm", "profile"], 0);
    lab.call(&["mod", "run", "profile", "--help"], 1);
    lab.call(&["mod", "add", "profile"], 0);
    lab.call(&["mod", "run", "profile", "--help"], 0);
}
