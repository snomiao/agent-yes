//! The built binary at a command's place whose package is gone
//! (docs/front-door.md, 2.4 and 4.7): it says so in one line and exits 127,
//! and starts nothing, so a script or a shim that started it is not started
//! again. With the root variable naming a valid package it is the command
//! after all, and hands back.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const BIN: &str = env!("CARGO_BIN_EXE_agent-yes");

/// A copy of the built binary at `to` (a hard link where the file system allows it).
fn place_binary(to: &Path) {
    std::fs::create_dir_all(to.parent().unwrap()).unwrap();
    if std::fs::hard_link(BIN, to).is_err() {
        std::fs::copy(BIN, to).unwrap();
    }
}

/// Runs `command` to its end, at most `limit`: exit code, stderr, how long.
fn run(mut command: Command, limit: Duration) -> (Option<i32>, String, Duration) {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    // The tests run in parallel threads: a fork of one inherits, until its
    // exec, the descriptor another thread still has open on a script it is
    // writing, and exec'ing that script then fails with ETXTBSY (Linux CI,
    // matrix-test run 47582469981). The file is complete; try again.
    let mut attempts = 0;
    let mut child = loop {
        match command.spawn() {
            Err(e) if e.kind() == std::io::ErrorKind::ExecutableFileBusy && attempts < 100 => {
                attempts += 1;
                std::thread::sleep(Duration::from_millis(20));
            }
            other => break other.unwrap(),
        }
    };
    let started = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break Some(status);
        }
        if started.elapsed() > limit + Duration::from_secs(10) {
            let _ = child.kill();
            break None;
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    let elapsed = started.elapsed();
    let mut stderr = String::new();
    use std::io::Read;
    child
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut stderr)
        .unwrap();
    (status.and_then(|s| s.code()), stderr, elapsed)
}

fn lines(file: &Path) -> usize {
    std::fs::read_to_string(file)
        .map(|t| t.lines().count())
        .unwrap_or(0)
}

fn temp() -> (tempfile::TempDir, PathBuf) {
    let t = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(t.path()).unwrap();
    // Without Windows' verbatim prefix, as a command shim names a path.
    let base = match base.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        Some(rest) => PathBuf::from(rest),
        None => base,
    };
    (t, base)
}

#[cfg(unix)]
fn executable(file: &Path, text: &str) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, text).unwrap();
    std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o755)).unwrap();
}

/// pnpm's rewritten script, as launcher v5 writes it: it starts the command's
/// file whenever that is there, with the root variable set.
#[cfg(unix)]
fn pnpm_script(base: &Path, copy: &Path, root: &Path) -> PathBuf {
    let script = base.join("bin").join("ay");
    executable(
        &script,
        &format!(
            "#!/bin/sh\necho started >> '{}'\nAGENT_YES_PACKAGE_ROOT='{}'; export AGENT_YES_PACKAGE_ROOT; exec '{}' \"$@\"\n",
            base.join("count").display(),
            root.display(),
            copy.display()
        ),
    );
    script
}

#[cfg(unix)]
#[test]
fn an_orphan_exits_127_and_starts_nothing() {
    let (_t, base) = temp();
    let missing = base.join("gone").join("agent-yes");
    let copy = base.join("commands-0123456789ab").join("ay");
    place_binary(&copy);
    std::fs::write(
        copy.parent().unwrap().join("package-root"),
        format!("{}\n", missing.display()),
    )
    .unwrap();
    let script = pnpm_script(&base, &copy, &missing);
    let home = base.join("home");
    std::fs::create_dir_all(&home).unwrap();
    let path = format!("{}:/usr/bin:/bin", base.join("bin").display());
    for args in [&["ls"][..], &[], &["claude"]] {
        let before = lines(&base.join("count"));
        let mut command = Command::new(&script);
        command
            .args(args)
            .env_clear()
            .env("PATH", &path)
            .env("HOME", &home)
            .env("AGENT_YES_NO_UPDATE", "1")
            .current_dir(&base);
        let (code, stderr, elapsed) = run(command, Duration::from_secs(2));
        assert_eq!(code, Some(127), "ay {args:?}: {stderr}");
        assert!(
            stderr.starts_with("agent-yes: this "),
            "ay {args:?}: {stderr}"
        );
        assert!(stderr.contains("is not where it should be"), "{stderr}");
        assert!(
            elapsed < Duration::from_secs(2),
            "ay {args:?} took {elapsed:?}"
        );
        assert_eq!(
            lines(&base.join("count")),
            before + 1,
            "ay {args:?} started again"
        );
    }
}

#[cfg(unix)]
#[test]
fn a_lost_record_with_a_valid_root_variable_is_the_command() {
    let (_t, base) = temp();
    let root = base.join("pkg").join("agent-yes");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(
        root.join("package.json"),
        format!(
            r#"{{"name":"agent-yes","version":"{}","rustify":{{"bins":{{"ay":"agent-yes-native"}}}}}}"#,
            env!("CARGO_PKG_VERSION")
        ),
    )
    .unwrap();
    let copy = base.join("commands-0123456789ab").join("ay");
    place_binary(&copy);
    let script = pnpm_script(&base, &copy, &root);
    let home = base.join("home");
    std::fs::create_dir_all(&home).unwrap();
    let mut command = Command::new(&script);
    command
        .arg("spawn")
        .env_clear()
        .env(
            "PATH",
            format!("{}:/usr/bin:/bin", base.join("bin").display()),
        )
        .env("HOME", &home)
        .env("AGENT_YES_NO_UPDATE", "1")
        .env("RUSTIFY_HANDBACK_TRACE", "1")
        .current_dir(&base);
    // Whether bun is there to run the (missing) entry is not asked.
    let (_, stderr, _) = run(command, Duration::from_secs(30));
    let mut lines = stderr.lines();
    assert_eq!(
        lines.next(),
        Some("agent-yes: hand-back: subcommand"),
        "{stderr}"
    );
    assert_eq!(
        lines.next(),
        Some("rustify: handed back to the JavaScript"),
        "{stderr}"
    );
}

#[cfg(windows)]
#[test]
fn an_orphan_exits_127_and_starts_nothing() {
    let (_t, base) = temp();
    let missing = base.join("gone").join("agent-yes");
    let copy = base.join("commands-0123456789ab").join("ay.exe");
    place_binary(&copy);
    std::fs::write(
        copy.parent().unwrap().join("package-root"),
        format!("{}\r\n", missing.display()),
    )
    .unwrap();
    // npm's shim, started the way a user's shell starts it: through cmd.
    let bin = base.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let shim = bin.join("ay.cmd");
    std::fs::write(
        &shim,
        format!(
            "@echo started >> \"{}\"\r\n@\"{}\" %*\r\n@exit /b %errorlevel%\r\n",
            base.join("count").display(),
            copy.display()
        ),
    )
    .unwrap();
    let home = base.join("home");
    std::fs::create_dir_all(&home).unwrap();
    let path = format!(
        "{};{}",
        bin.display(),
        std::env::var("PATH").unwrap_or_default()
    );
    for args in [&["ls"][..], &[], &["claude"]] {
        let before = lines(&base.join("count"));
        let mut command = Command::new("cmd");
        command
            .arg("/d")
            .arg("/c")
            .arg(&shim)
            .args(args)
            .env("PATH", &path)
            .env("USERPROFILE", &home)
            .env("HOME", &home)
            .env("AGENT_YES_HOME", home.join(".agent-yes"))
            .env("AGENT_YES_NO_UPDATE", "1")
            .env_remove("AGENT_YES_PACKAGE_ROOT")
            .current_dir(&base);
        let (code, stderr, elapsed) = run(command, Duration::from_secs(2));
        assert_eq!(code, Some(127), "ay {args:?}: {stderr}");
        assert!(
            stderr.starts_with("agent-yes: this "),
            "ay {args:?}: {stderr}"
        );
        assert!(stderr.contains("is not where it should be"), "{stderr}");
        assert!(
            elapsed < Duration::from_secs(2),
            "ay {args:?} took {elapsed:?}"
        );
        assert_eq!(
            lines(&base.join("count")),
            before + 1,
            "ay {args:?}: ay.cmd started again"
        );
    }
}
