//! Actual CLI refusal controls. All homes and supervisors are synthetic.
#![cfg(unix)]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

fn files(root: &Path) -> Vec<PathBuf> {
    fn walk(root: &Path, dir: &Path, out: &mut Vec<PathBuf>) {
        for entry in fs::read_dir(dir).unwrap() {
            let entry = entry.unwrap();
            out.push(entry.path().strip_prefix(root).unwrap().to_path_buf());
            if entry.file_type().unwrap().is_dir() {
                walk(root, &entry.path(), out);
            }
        }
    }
    let mut out = Vec::new();
    walk(root, root, &mut out);
    out.sort();
    out
}

fn run(
    binary: &Path,
    action: &[&str],
    root: &Path,
) -> (Output, Vec<PathBuf>, Vec<PathBuf>, PathBuf) {
    let home = root.join("home");
    let state = root.join("state");
    let bin = root.join("fake-bin");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&state).unwrap();
    fs::create_dir_all(&bin).unwrap();
    let marker = root.join("manager-called");
    // PATH contains ONLY these fakes, so a regression cannot reach a real
    // supervisor. /bin/sh is used only to execute this marker-writing script.
    for name in ["launchctl", "systemctl", "oxmgr", "schtasks"] {
        let path = bin.join(name);
        fs::write(
            &path,
            "#!/bin/sh\nprintf called >> \"$PRIVATE_ROOM_MANAGER_MARKER\"\nexit 0\n",
        )
        .unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    }
    if matches!(action[0], "restart" | "uninstall" | "status") {
        let unit = if cfg!(target_os = "macos") {
            home.join("Library/LaunchAgents/com.snomiao.ayrs-serve.plist")
        } else {
            home.join(".config/systemd/user/com.snomiao.ayrs-serve.service")
        };
        fs::create_dir_all(unit.parent().unwrap()).unwrap();
        fs::write(unit, "synthetic installed unit").unwrap();
    }
    let before = files(root);
    let output = Command::new(binary)
        .args(["serve", "--room-file"])
        .arg(root.join("missing-private-invite.json"))
        .args(action)
        .env_clear()
        .env("HOME", &home)
        .env("AGENT_YES_HOME", &state)
        .env("PATH", &bin)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .env("PRIVATE_ROOM_MANAGER_MARKER", &marker)
        .output()
        .unwrap();
    let after = files(root);
    (output, before, after, marker)
}

#[test]
fn every_room_file_action_refuses_before_credentials_files_or_manager_calls() {
    for action in [
        vec!["join-secret"],
        vec!["join-secret", "--new"],
        vec!["restart"],
        vec!["uninstall"],
        vec!["status"],
        vec!["install"],
    ] {
        let temp = tempfile::tempdir().unwrap();
        let (output, before, after, marker) =
            run(Path::new(env!("CARGO_BIN_EXE_ayrs")), &action, temp.path());
        // Never include stdout in diagnostics: a regression can emit credentials.
        assert!(
            !output.status.success(),
            "action unexpectedly succeeded: {}",
            action[0]
        );
        assert!(
            output.stdout.is_empty(),
            "action emitted unexpected stdout: {}",
            action[0]
        );
        assert!(String::from_utf8_lossy(&output.stderr)
            .contains("--room-file is unsupported with service actions or join-secret"));
        assert!(
            !marker.exists(),
            "fake supervisor was invoked: {}",
            action[0]
        );
        assert_eq!(
            before, after,
            "action changed synthetic files: {}",
            action[0]
        );
    }
}

/// Optional independent before-fix control; opt in with a copied candidate
/// binary. Its stdout is captured and never printed or committed.
#[test]
#[ignore = "requires ROOM_FILE_BEFORE_FIX_BINARY pointing to a copied before-fix candidate"]
fn supplied_before_fix_binary_reproduces_ignored_room_file() {
    let binary = std::env::var_os("ROOM_FILE_BEFORE_FIX_BINARY")
        .expect("supply the copied before-fix candidate binary");
    let binary = PathBuf::from(binary);
    for action in [vec!["join-secret"], vec!["restart"]] {
        let temp = tempfile::tempdir().unwrap();
        let (output, before, after, marker) = run(&binary, &action, temp.path());
        assert!(
            output.status.success(),
            "before-fix control no longer reproduces: {}",
            action[0]
        );
        if action[0] == "join-secret" {
            assert!(!output.stdout.is_empty());
            assert_ne!(before, after);
        } else {
            assert!(marker.exists());
        }
    }
}
