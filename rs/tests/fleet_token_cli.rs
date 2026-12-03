use std::process::Command;

fn mint(host: &str) -> (tempfile::TempDir, std::process::Output) {
    let home = tempfile::tempdir().unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_ayrs"))
        .args(["serve", "--sighost", host, "join-secret", "--new"])
        .env_clear()
        .env("HOME", home.path())
        .env("AGENT_YES_HOME", home.path())
        .output()
        .unwrap();
    (home, output)
}

#[test]
fn fleet_token_cli_rejects_unsafe_hosts_before_printing_credentials() {
    for host in [
        "s.example space",
        "s.example;echo",
        "$(echo)",
        "s.example\n",
        "s.example:0",
    ] {
        let (home, output) = mint(host);
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert!(stderr.contains("invalid signaling host"));
        assert!(!stderr.contains(host));
        assert!(!stderr.contains("e1."));
        assert!(!stderr.contains("j1."));
        assert_eq!(std::fs::read_dir(home.path()).unwrap().count(), 0);
    }
}

#[test]
fn fleet_token_cli_prints_only_two_assignments_and_writes_no_files() {
    for host in ["s.example", "s.example:7778", "[::1]:7778"] {
        let (home, output) = mint(host);
        assert!(output.status.success());
        assert!(output.stderr.is_empty());
        let stdout = String::from_utf8(output.stdout).unwrap();
        let lines: Vec<_> = stdout.lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].starts_with("AY_ROOM_URL=webrtc://"));
        assert!(lines[0].ends_with(&format!("@{host}")));
        assert!(lines[1].starts_with("AY_JOIN_SECRET=j1."));
        assert_eq!(std::fs::read_dir(home.path()).unwrap().count(), 0);
    }
}
