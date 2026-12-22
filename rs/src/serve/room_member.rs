//! This host's identity as one member of a shared room.
//!
//! A room can have several hosts (machines, containers), each serving its own
//! agents to every viewer; the signaling server tells them apart by a peer id
//! of `h-<host id>` and shows viewers each member's name (see
//! lab/ui/cf/roomRouting.ts). Hosting in such a room takes the room's join
//! secret J (`j1.<64 hex>`), which the view link does not carry: a viewer can
//! watch and talk to agents but cannot add a host of its own.
//!
//! - host id: random, kept in ~/.agent-yes/.share-host-id so a restart (and
//!   the periodic signaling re-hello) keeps the same peer id.
//! - name: `AY_NAME`, else the hostname.
//! - J: `AY_JOIN_SECRET`, else the one in a HOST link
//!   (`…#<room>:e1.<view>:j1.<join>`), else ~/.agent-yes/.share-join-<room>,
//!   written by `ayrs serve join-secret` on the machine that hands the room out.

use anyhow::{bail, Result};
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;

use super::e2e;

pub struct Member {
    pub host_id: String,
    pub name: String,
    /// The host token for this room, when this host has its join secret.
    pub host_token: Option<String>,
}

fn global_dir() -> PathBuf {
    crate::log_files::global_dir().unwrap_or_else(|| PathBuf::from(".agent-yes"))
}

fn join_secret_path(room: &str) -> PathBuf {
    global_dir().join(format!(".share-join-{room}"))
}

/// New files are private at open, before any bytes or later permission changes.
fn open_private(path: &std::path::Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn write_private(path: &std::path::Path, text: &str) -> Result<()> {
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    let mut file = open_private(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    // Tighten existing files before replacing their contents too.
    file.set_len(0)?;
    file.write_all(text.as_bytes())?;
    Ok(())
}

pub fn host_id() -> String {
    let path = global_dir().join(".share-host-id");
    if let Ok(t) = std::fs::read_to_string(&path) {
        let t = t.trim();
        if !t.is_empty() && t.len() <= 32 && t.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return t.to_string();
        }
    }
    let id = e2e::random_hex(4);
    let _ = write_private(&path, &id);
    id
}

pub fn member_name() -> String {
    std::env::var("AY_NAME")
        .ok()
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(crate::identity::raw_hostname)
}

/// The join secret this host has for `room`: `AY_JOIN_SECRET`, else the saved one.
pub fn join_secret(room: &str) -> Option<String> {
    std::env::var("AY_JOIN_SECRET")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            std::fs::read_to_string(join_secret_path(room))
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
}

/// The room's join secret, minted and saved when there is none yet. The room
/// starts requiring it the next time this host says hello. Concurrent publishers
/// reuse the stored credential instead of overwriting it. Publication uses the
/// serve-token policy, including its partial-read limit when linking fails.
pub fn join_secret_or_mint(room: &str) -> Result<String> {
    if let Some(j) = join_secret(room) {
        return Ok(j);
    }
    Ok(super::token::load_or_create_generated(
        &join_secret_path(room),
        "Join secret file",
        "delete it and rerun `ay serve join-secret` or `ay share invite --member`",
        e2e::mint_join_secret,
    )?)
}

/// `join`: this host was asked to join someone else's room, which needs J.
/// `from_link`: the join secret a host link carried.
pub fn for_room(room: &str, sighost: &str, join: bool, from_link: Option<&str>) -> Result<Member> {
    let env = std::env::var("AY_JOIN_SECRET")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let secret = env
        .or_else(|| from_link.map(str::to_string))
        .or_else(|| join_secret(room));
    let host_token = match secret {
        Some(j) => Some(e2e::derive_host_token(&j, room, sighost)?),
        None if join => bail!(
            "joining room {room} as a host needs its join secret: use the room's HOST link \
             (…:j1.<…>) or set AY_JOIN_SECRET (the room's owner prints both with \
             `ay serve join-secret`)"
        ),
        None => None,
    };
    Ok(Member {
        host_id: host_id(),
        name: member_name(),
        host_token,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant};

    struct Workers(Vec<Child>);
    impl Drop for Workers {
        fn drop(&mut self) {
            for child in &mut self.0 {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }

    fn wait_child(child: &mut Child) -> std::process::ExitStatus {
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            if let Some(status) = child.try_wait().unwrap() {
                return status;
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                panic!("Test child timed out");
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn invalid_join_child() {
        if std::env::var("AY_TEST_INVALID_JOIN_CHILD").as_deref() != Ok("1") {
            return;
        }
        let error = join_secret_or_mint("room-synthetic")
            .unwrap_err()
            .to_string();
        assert!(error.contains("Join secret file"));
        assert!(error.contains(&std::env::var("AY_TEST_JOIN_WHY").unwrap()));
        assert!(error.contains("rerun `ay serve join-secret` or `ay share invite --member`"));
        assert!(!error.contains("restart `ay serve`"));
    }

    #[test]
    fn empty_or_uncreatable_join_files_report_the_join_specific_remedy() {
        for missing in [false, true] {
            if missing && !cfg!(unix) {
                continue;
            }
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join(".share-join-room-synthetic");
            if missing {
                #[cfg(unix)]
                std::os::unix::fs::symlink(dir.path().join("missing-target"), &path).unwrap();
            } else {
                std::fs::write(&path, " \n").unwrap();
            }
            let mut child = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "serve::room_member::tests::invalid_join_child"])
                .env_remove("AY_JOIN_SECRET")
                .env("AGENT_YES_HOME", dir.path())
                .env("AY_TEST_INVALID_JOIN_CHILD", "1")
                .env(
                    "AY_TEST_JOIN_WHY",
                    if missing {
                        "reads as missing but cannot be created"
                    } else {
                        "is empty"
                    },
                )
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            assert!(wait_child(&mut child).success());
            if !missing {
                assert_eq!(std::fs::read_to_string(&path).unwrap(), " \n");
            }
        }
    }

    #[test]
    fn credential_child() {
        if std::env::var("AY_TEST_JOIN_CHILD").as_deref() != Ok("1") {
            return;
        }
        let gate = PathBuf::from(std::env::var_os("AY_TEST_JOIN_GATE").unwrap());
        std::fs::write(std::env::var_os("AY_TEST_JOIN_READY").unwrap(), "ready").unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while !gate.exists() {
            assert!(Instant::now() < deadline, "Join worker barrier timed out");
            std::thread::sleep(Duration::from_millis(5));
        }
        let value = join_secret_or_mint("room-synthetic").unwrap();
        write_private(
            &PathBuf::from(std::env::var_os("AY_TEST_JOIN_RECEIPT").unwrap()),
            &value,
        )
        .unwrap();
    }

    #[test]
    fn processes_mint_one_join_credential_and_preserve_it_on_reuse() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let gate = dir.path().join("gate");
        let mut workers = Workers(Vec::new());
        for i in 0..6 {
            workers.0.push(
                Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", "serve::room_member::tests::credential_child"])
                    .env_remove("AY_JOIN_SECRET")
                    .env("AGENT_YES_HOME", &home)
                    .env("AY_TEST_JOIN_CHILD", "1")
                    .env("AY_TEST_JOIN_GATE", &gate)
                    .env("AY_TEST_JOIN_READY", dir.path().join(format!("ready-{i}")))
                    .env(
                        "AY_TEST_JOIN_RECEIPT",
                        dir.path().join(format!("receipt-{i}")),
                    )
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .unwrap(),
            );
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        while (0..6).any(|i| !dir.path().join(format!("ready-{i}")).exists()) {
            assert!(
                Instant::now() < deadline,
                "Join workers did not reach barrier"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        std::fs::write(&gate, "go").unwrap();
        let deadline = Instant::now() + Duration::from_secs(30);
        for child in &mut workers.0 {
            loop {
                if let Some(status) = child.try_wait().unwrap() {
                    assert!(status.success(), "Join worker failed");
                    break;
                }
                assert!(Instant::now() < deadline, "Join worker timed out");
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        let path = home.join(".share-join-room-synthetic");
        let value = std::fs::read_to_string(&path).unwrap();
        assert!(value.starts_with("j1.") && value.len() == 67);
        for i in 0..6 {
            assert!(
                std::fs::read_to_string(dir.path().join(format!("receipt-{i}"))).unwrap() == value
            );
        }
        // A subsequent process adopts exactly the same persisted credential.
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "serve::room_member::tests::credential_child"])
            .env_remove("AY_JOIN_SECRET")
            .env("AGENT_YES_HOME", &home)
            .env("AY_TEST_JOIN_CHILD", "1")
            .env("AY_TEST_JOIN_GATE", &gate)
            .env("AY_TEST_JOIN_READY", dir.path().join("ready-reuse"))
            .env("AY_TEST_JOIN_RECEIPT", dir.path().join("receipt-reuse"))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        assert!(wait_child(&mut child).success());
        assert!(std::fs::read_to_string(dir.path().join("receipt-reuse")).unwrap() == value);
        assert_eq!(std::fs::read_dir(&home).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn private_creation_child() {
        if std::env::var("AY_TEST_PRIVATE_CHILD").as_deref() != Ok("1") {
            return;
        }
        // This disposable child alone changes its umask, not the test runner.
        // SAFETY: this disposable child changes only its own process umask.
        unsafe {
            libc::umask(0o022);
        }
        let path = PathBuf::from(std::env::var_os("AY_TEST_PRIVATE_PATH").unwrap());
        let value = join_secret_or_mint("room-synthetic").unwrap();
        assert!(value.starts_with("j1.") && value.len() == 67);
        // The actual creator never chmods the published credential: this mode
        // comes from its exclusive creation under the child's umask 022.
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(join_secret_path("room-synthetic"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        let file = open_private(&path).unwrap();
        // Inspect immediately after open: no writer or chmod has run yet.
        assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(file.metadata().unwrap().len(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn new_private_files_are_0600_at_creation_under_umask_022() {
        let dir = tempfile::tempdir().unwrap();
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "serve::room_member::tests::private_creation_child",
            ])
            .env_remove("AY_JOIN_SECRET")
            .env("AGENT_YES_HOME", dir.path())
            .env("AY_TEST_PRIVATE_CHILD", "1")
            .env("AY_TEST_PRIVATE_PATH", dir.path().join("private-file"))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        assert!(
            wait_child(&mut child).success(),
            "Creation-time permissions were not private"
        );
    }
}
