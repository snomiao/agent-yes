//! Exercise the real Rust launcher with synthetic CLIs and disposable homes.
#![cfg(unix)]
use std::{fs, os::unix::fs::PermissionsExt, process::Command};

#[test]
fn native_profile_launches_keep_resume_args_and_share_only_history() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().canonicalize().unwrap();
    let bin = home.join("bin");
    fs::create_dir(&bin).unwrap();
    for cli in ["claude", "agy"] {
        let program = bin.join(cli);
        fs::write(
            &program,
            r#"#!/bin/sh
printf '%s\n' "$HOME" "$CLAUDE_CONFIG_DIR" "$@" > "$CAPTURE"
"#,
        )
        .unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o700)).unwrap();
        let capture = home.join("capture");
        let run = |args: &[&str]| {
            Command::new(env!("CARGO_BIN_EXE_agent-yes"))
                .env_clear()
                .current_dir(&home)
                .env("HOME", &home)
                .env(
                    "PATH",
                    std::env::join_paths([
                        bin.as_path(),
                        std::path::Path::new("/usr/bin"),
                        std::path::Path::new("/bin"),
                    ])
                    .unwrap(),
                )
                .env("AGENT_YES_NO_UPDATE", "1")
                .env("CAPTURE", &capture)
                .args(args)
                .output()
                .unwrap()
        };
        let out = run(&["--profile=work", cli, "--resume", "thread"]);
        assert!(out.status.success(), "{out:?}");
        let profile = home.join(".agent-yes-profiles").join(cli).join("work");
        let expected = if cli == "claude" {
            format!(
                "{}\n{}\n--resume\nthread\n",
                home.display(),
                profile.display()
            )
        } else {
            format!("{}\n\n--no-server\n--resume\nthread\n", profile.display())
        };
        assert_eq!(fs::read_to_string(&capture).unwrap(), expected);
        let status = run(&["mod", "run", "profile", "status", cli, "work"]);
        assert!(status.status.success(), "{status:?}");
        assert!(fs::read_to_string(&capture)
            .unwrap()
            .contains(if cli == "claude" {
                "auth\nstatus"
            } else {
                "login\n--status"
            }));
        fs::remove_file(&capture).unwrap();
        let name = format!("profile-{cli}");
        assert!(run(&["mod", "rm", &name]).status.success());
        assert!(!run(&["--profile=work", cli]).status.success());
        assert!(!capture.exists());
        assert!(run(&["mod", "add", &name]).status.success());
    }
}
