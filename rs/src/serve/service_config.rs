//! Effective native service configuration and private invite-file reader.
//! No supervisor commands are executed here.
use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
#[cfg(target_os = "linux")]
use std::io::Read;
use std::path::{Path, PathBuf};

#[derive(Clone, Serialize, PartialEq, Eq)]
pub struct ServiceConfig {
    pub webrtc: bool,
    pub join: bool,
    pub port: Option<u16>,
    pub sighost: String,
    pub room_file: Option<PathBuf>,
    pub settings: BTreeMap<String, String>,
}

impl ServiceConfig {
    pub fn validate(&self) -> Result<()> {
        if !self.webrtc && self.port.is_none() {
            bail!("native service needs --webrtc and/or --port");
        }
        if self.join && (!self.webrtc || self.room_file.is_none()) {
            bail!("installed --join requires --webrtc and a private --room-file");
        }
        if self.room_file.as_ref().is_some_and(|p| !p.is_absolute())
            || (self.room_file.is_some() && !self.webrtc)
        {
            bail!("--room-file requires an absolute path and WebRTC");
        }
        if self.sighost.is_empty()
            || !self
                .sighost
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-:[]_".contains(&b))
        {
            bail!("invalid signaling host");
        }
        for (name, value) in &self.settings {
            if !valid_setting(name, value, false) {
                bail!("unsupported or invalid persistent native setting");
            }
        }
        Ok(())
    }

    /// Only public options and a private-file PATH enter a manager command.
    pub fn args(&self) -> Result<Vec<String>> {
        self.validate()?;
        let mut args = vec!["serve".into()];
        if self.webrtc {
            args.push("--webrtc=".into());
        }
        if self.join {
            args.push("--join".into());
        }
        if let Some(port) = self.port {
            args.extend(["--port".into(), port.to_string()]);
        }
        args.extend(["--sighost".into(), self.sighost.clone()]);
        if let Some(file) = &self.room_file {
            let file = file
                .to_str()
                .ok_or_else(|| anyhow::anyhow!("private room path is not UTF-8"))?;
            if file.chars().any(char::is_control) {
                bail!("invalid private room path");
            }
            args.extend(["--room-file".into(), file.into()]);
        }
        Ok(args)
    }

    /// Hash only noncredential configuration and filesystem identity, never a
    /// room URL, token, invite contents or a digest of any credential.
    pub fn fingerprint(&self, identity: Option<&FileIdentity>) -> Result<String> {
        use sha2::{Digest, Sha256};
        self.validate()?;
        let bytes = serde_json::to_vec(&(self, identity))?;
        Ok(Sha256::digest(bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect())
    }
}

fn approved_setting(name: &str) -> bool {
    matches!(
        name,
        "AY_NAME" | "AGENT_YES_HOME" | "AGENT_YES_ICE_PUBLIC_IPS" | "AGENT_YES_ICE_UDP_PORT"
    )
}

fn valid_setting(name: &str, value: &str, allow_empty: bool) -> bool {
    if !approved_setting(name) || value.chars().any(char::is_control) {
        return false;
    }
    if value.is_empty() {
        return allow_empty;
    }
    match name {
        "AY_NAME" => {
            value.len() <= 64
                && value
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._ -".contains(&b))
        }
        "AGENT_YES_HOME" => Path::new(value).is_absolute(),
        "AGENT_YES_ICE_UDP_PORT" => value.parse::<u16>().is_ok_and(|p| p > 0),
        "AGENT_YES_ICE_PUBLIC_IPS" => value
            .split(',')
            .all(|v| v.trim() == "auto" || v.trim().parse::<std::net::IpAddr>().is_ok()),
        _ => false,
    }
}

/// Capture before merging: an explicitly empty value is a removal operation.
pub fn settings_overlay(get: impl Fn(&str) -> Option<String>) -> BTreeMap<String, String> {
    [
        "AY_NAME",
        "AGENT_YES_HOME",
        "AGENT_YES_ICE_PUBLIC_IPS",
        "AGENT_YES_ICE_UDP_PORT",
    ]
    .iter()
    .filter_map(|name| get(name).map(|value| (name.to_string(), value)))
    .collect()
}

/// Explicit current overlay: omission preserves, empty removes, sorted output.
/// Unknown/credential settings refuse rather than disappearing silently.
pub fn merge_settings(
    prior: &BTreeMap<String, String>,
    current: &BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>> {
    let mut merged = prior.clone();
    for (key, value) in prior.iter().chain(current.iter()) {
        if !valid_setting(key, value, true) {
            bail!("unsupported or invalid persistent native setting");
        }
    }
    for (key, value) in current {
        if value.is_empty() {
            merged.remove(key);
        } else {
            merged.insert(key.clone(), value.clone());
        }
    }
    merged.retain(|_, value| !value.is_empty());
    Ok(merged)
}

#[derive(Clone, Serialize, PartialEq, Eq, Debug)]
pub struct FileIdentity {
    device: u64,
    inode: u64,
    length: u64,
    modified_seconds: i64,
    modified_nanos: i64,
    changed_seconds: i64,
    changed_nanos: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Invite {
    version: u32,
    #[serde(rename = "roomUrl")]
    room_url: String,
    #[serde(rename = "memberName")]
    #[serde(default, deserialize_with = "optional_member_name")]
    member_name: Option<String>,
}

fn optional_member_name<'de, D: serde::Deserializer<'de>>(
    decoder: D,
) -> std::result::Result<Option<String>, D::Error> {
    String::deserialize(decoder).map(Some)
}

// Intentionally no Debug/Serialize: the URL is never a receipt/log payload.
pub struct PrivateRoom {
    pub url: String,
    pub member_name: Option<String>,
    pub identity: FileIdentity,
}

impl PrivateRoom {
    pub fn require_member(&self) -> Result<()> {
        if super::share::parse_share_url(&self.url)?.join.is_none() {
            bail!("private room file lacks a member credential");
        }
        Ok(())
    }
}

fn decode_invite(text: &str) -> Result<(String, Option<String>)> {
    let invite: Invite =
        serde_json::from_str(text).map_err(|_| anyhow::anyhow!("invalid private invite schema"))?;
    if invite.version != 1 {
        bail!("unsupported private invite version");
    }
    if invite.member_name.as_ref().is_some_and(|n| {
        n.is_empty()
            || n.len() > 64
            || !n
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._ -".contains(&b))
    }) {
        bail!("invalid private invite member name");
    }
    let url = super::share::normalize_room_link(&invite.room_url)
        .ok_or_else(|| anyhow::anyhow!("invalid private invite room"))?;
    let room = super::share::parse_share_url(&url)
        .map_err(|_| anyhow::anyhow!("invalid private invite room"))?;
    if room.room.len() > 128
        || !room
            .room
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        || !room
            .host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-:[]_".contains(&b))
    {
        bail!("invalid private invite room");
    }
    if !super::e2e::parse_secret(&room.token)
        .map(|(_, encrypted)| encrypted)
        .unwrap_or(false)
    {
        bail!("private invite requires an encrypted room");
    }
    if room.join.as_ref().is_some_and(|j| {
        !j.strip_prefix("j1.")
            .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
    }) {
        bail!("invalid private invite join credential");
    }
    Ok((url, invite.member_name))
}

#[cfg(target_os = "linux")]
fn identity(meta: &std::fs::Metadata) -> FileIdentity {
    use std::os::unix::fs::MetadataExt;
    FileIdentity {
        device: meta.dev(),
        inode: meta.ino(),
        length: meta.len(),
        modified_seconds: meta.mtime(),
        modified_nanos: meta.mtime_nsec(),
        changed_seconds: meta.ctime(),
        changed_nanos: meta.ctime_nsec(),
    }
}

#[cfg(target_os = "linux")]
fn private_metadata(meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    meta.is_file()
        && meta.uid() == unsafe { libc::getuid() }
        && meta.permissions().mode() & 0o7777 == 0o600
        && meta.len() <= 65536
}

/// Open+fstat the same no-follow handle. Call again under the install lock before
/// registration and compare identity to reject replacement since planning.
#[cfg(target_os = "linux")]
pub fn read_private_room(path: &Path, expected: Option<&FileIdentity>) -> Result<PrivateRoom> {
    read_private_room_with_hook(path, expected, |_| {})
}

#[cfg(target_os = "linux")]
fn read_private_room_with_hook(
    path: &Path,
    expected: Option<&FileIdentity>,
    after_validation: impl FnOnce(&std::fs::File),
) -> Result<PrivateRoom> {
    use std::os::unix::fs::OpenOptionsExt;
    let read = || -> Result<PrivateRoom> {
        if !path.is_absolute() {
            bail!("absolute path required");
        }
        let mut file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK)
            .open(path)?;
        let meta = file.metadata()?;
        if !private_metadata(&meta) {
            bail!("unsafe private invite file");
        }
        let before = identity(&meta);
        if expected.is_some_and(|e| e != &before) {
            bail!("private invite identity changed");
        }
        after_validation(&file);
        let mut text = String::new();
        file.by_ref().take(65537).read_to_string(&mut text)?;
        let after = file.metadata()?;
        if text.len() > 65536 || !private_metadata(&after) || identity(&after) != before {
            bail!("private invite changed while reading");
        }
        let (url, member_name) = decode_invite(&text)?;
        Ok(PrivateRoom {
            url,
            member_name,
            identity: before,
        })
    };
    // Do not print underlying IO/JSON/parser errors: they can include contents.
    read().map_err(|_| anyhow::anyhow!("cannot validate private room file: {}", path.display()))
}

/// Mode bits do not prove privacy in the presence of extended macOS ACLs.
#[cfg(target_os = "macos")]
pub fn read_private_room(path: &Path, _expected: Option<&FileIdentity>) -> Result<PrivateRoom> {
    bail!(
        "macOS private ACL validation is not implemented for room file: {}",
        path.display()
    )
}

/// Refuse until an audited private-ACL reader exists; never infer ACL privacy
/// from Windows readonly attributes or POSIX permission bits.
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn read_private_room(path: &Path, _expected: Option<&FileIdentity>) -> Result<PrivateRoom> {
    bail!(
        "private ACL validation is not implemented for room file: {}",
        path.display()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture_path(name: &str) -> String {
        if cfg!(windows) {
            format!("C:\\repo\\{name}")
        } else {
            format!("/repo/{name}")
        }
    }
    fn config() -> ServiceConfig {
        ServiceConfig {
            webrtc: false,
            join: false,
            port: Some(7432),
            sighost: "signal.example.invalid".into(),
            room_file: None,
            settings: BTreeMap::new(),
        }
    }
    fn invite() -> String {
        format!(
            r#"{{"version":1,"roomUrl":"webrtc://r000000000000:e1.{}:j1.{}@signal.example.invalid","memberName":"alpha"}}"#,
            "a".repeat(64),
            "b".repeat(64)
        )
    }
    #[test]
    fn http_only_and_member_args_round_trip_without_credentials() {
        let mut cfg = config();
        assert_eq!(
            cfg.args().unwrap(),
            vec![
                "serve",
                "--port",
                "7432",
                "--sighost",
                "signal.example.invalid"
            ]
        );
        cfg.webrtc = true;
        cfg.join = true;
        cfg.room_file = Some(PathBuf::from(fixture_path("private invite.json")));
        let args = cfg.args().unwrap();
        assert!(args.contains(&"--join".into()));
        assert!(args.contains(&"--port".into()));
        assert!(args.contains(&fixture_path("private invite.json")));
        assert!(!args.join(" ").contains("e1."));
    }
    #[test]
    fn invalid_configs_and_unapproved_settings_fail_closed() {
        let mut cfg = config();
        cfg.port = None;
        assert!(cfg.args().is_err());
        cfg.port = Some(7432);
        cfg.join = true;
        assert!(cfg.args().is_err());
        let prior = BTreeMap::from([
            ("AY_NAME".into(), "alpha".into()),
            ("AGENT_YES_HOME".into(), fixture_path("home")),
        ]);
        let current = BTreeMap::from([
            ("AY_NAME".into(), "".into()),
            ("AGENT_YES_ICE_UDP_PORT".into(), "40000".into()),
        ]);
        let merged = merge_settings(&prior, &current).unwrap();
        assert!(!merged.contains_key("AY_NAME"));
        assert_eq!(merged["AGENT_YES_HOME"], fixture_path("home"));
        assert!(merge_settings(
            &prior,
            &BTreeMap::from([("AY_WEBRTC_URL".into(), "synthetic".into())])
        )
        .is_err());
    }
    #[test]
    fn invalid_invites_do_not_echo_credentials() {
        for text in [
            invite().replace("\"version\":1", "\"version\":2"),
            invite().replace("\"version\":1", "\"extra\":true,\"version\":1"),
            "invalid synthetic contents".into(),
        ] {
            let err = decode_invite(&text).err().unwrap().to_string();
            assert!(!err.contains("e1."));
            assert!(!err.contains(&"a".repeat(64)));
        }
        assert!(decode_invite(&invite()).is_ok());
    }

    #[test]
    fn invalid_schema_types_and_member_names_are_rejected_without_value_echo() {
        for text in [
            invite().replace("\"version\":1", "\"version\":\"1\""),
            invite().replace("\"version\":1", "\"version\":1,\"version\":1"),
            invite().replace("\"memberName\":\"alpha\"", "\"memberName\":null"),
            invite().replace("\"memberName\":\"alpha\"", "\"memberName\":12"),
            invite().replace("alpha", "bad\\nname"),
            invite().replace("\"roomUrl\":", "\"unexpectedRoomUrl\":"),
        ] {
            let error = decode_invite(&text).err().unwrap().to_string();
            assert!(!error.contains("e1."));
            assert!(!error.contains(&"a".repeat(64)));
        }
    }

    #[test]
    fn invite_reader_reuses_console_and_key_value_room_link_normalization() {
        let (_, name) = decode_invite(&invite().replace(
            "webrtc://r000000000000:",
            "https://agent-yes.com/w/#r000000000000:",
        ))
        .unwrap();
        assert_eq!(name.as_deref(), Some("alpha"));
        let url = format!("https://agent-yes.com/room/#s=e1.{}&room=r000000000000&j=j1.{}&sig=signal.example.invalid", "a".repeat(64), "b".repeat(64));
        let text = serde_json::json!({"version":1,"roomUrl":url}).to_string();
        let (room, _) = decode_invite(&text).unwrap();
        assert!(room.starts_with("webrtc://r000000000000:e1."));
        let duplicate =
            serde_json::json!({"version":1,"roomUrl":format!("{url}&room=ambiguous")}).to_string();
        assert!(decode_invite(&duplicate).is_err());
    }
    #[cfg(target_os = "linux")]
    #[test]
    fn actual_private_file_reader_rejects_modes_symlinks_and_replaced_identity() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("invite.json");
        std::fs::write(&path, invite()).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let first = read_private_room(&path, None).unwrap();
        assert_eq!(first.member_name.as_deref(), Some("alpha"));
        assert!(read_private_room(&path, Some(&first.identity)).is_ok());
        let other = dir.path().join("replacement");
        std::fs::write(&other, invite()).unwrap();
        std::fs::set_permissions(&other, std::fs::Permissions::from_mode(0o600)).unwrap();
        std::fs::rename(&other, &path).unwrap();
        assert!(read_private_room(&path, Some(&first.identity)).is_err());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(read_private_room(&path, None).is_err());
        let link = dir.path().join("link");
        symlink(&path, &link).unwrap();
        assert!(read_private_room(&link, None).is_err());
        assert!(read_private_room(dir.path(), None).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn mode_0600_is_not_treated_as_macos_private_acl_proof() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("invite.json");
        std::fs::write(&path, invite()).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let error = read_private_room(&path, None).err().unwrap().to_string();
        assert!(error.contains("ACL validation"));
        assert!(!error.contains("e1."));
    }

    #[test]
    fn cli_capture_preserves_explicit_empty_removal_before_prior_settings_merge() {
        let overlay = settings_overlay(|name| {
            if name == "AY_NAME" {
                Some(String::new())
            } else {
                None
            }
        });
        assert_eq!(overlay.get("AY_NAME").map(String::as_str), Some(""));
        let prior = BTreeMap::from([
            ("AY_NAME".into(), "alpha".into()),
            ("AGENT_YES_HOME".into(), fixture_path("home")),
        ]);
        let merged = merge_settings(&prior, &overlay).unwrap();
        assert!(!merged.contains_key("AY_NAME"));
        assert_eq!(merged["AGENT_YES_HOME"], fixture_path("home"));
    }

    #[test]
    fn member_and_viewer_invites_have_distinct_join_authority() {
        let (url, member_name) = decode_invite(&invite()).unwrap();
        let identity = FileIdentity {
            device: 0,
            inode: 0,
            length: 0,
            modified_seconds: 0,
            modified_nanos: 0,
            changed_seconds: 0,
            changed_nanos: 0,
        };
        let mut room = PrivateRoom {
            url,
            member_name,
            identity,
        };
        assert!(room.require_member().is_ok());
        room.url = room.url.replace(&format!(":j1.{}", "b".repeat(64)), "");
        let error = room.require_member().unwrap_err().to_string();
        assert!(error.contains("member credential"));
        assert!(!error.contains("e1."));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn creation_is_private_and_permissions_content_and_path_read_races_are_detected() {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("invite.json");
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
            .unwrap();
        assert_eq!(
            file.metadata().unwrap().permissions().mode() & 0o7777,
            0o600
        );
        file.write_all(invite().as_bytes()).unwrap();
        file.sync_all().unwrap();
        drop(file);
        assert!(read_private_room(&path, None).is_ok());
        assert!(read_private_room_with_hook(&path, None, |file| {
            file.set_permissions(std::fs::Permissions::from_mode(0o644))
                .unwrap();
        })
        .is_err());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(read_private_room_with_hook(&path, None, |_| {
            std::fs::write(&path, "invalid synthetic content").unwrap();
        })
        .is_err());
        std::fs::write(&path, invite()).unwrap();
        let first = read_private_room(&path, None).unwrap();
        let replacement = dir.path().join("replacement");
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&replacement)
            .unwrap();
        file.write_all(invite().as_bytes()).unwrap();
        drop(file);
        let opened = read_private_room_with_hook(&path, Some(&first.identity), |_| {
            std::fs::rename(&replacement, &path).unwrap();
        });
        // A changed ctime can reject immediately; otherwise the same open
        // handle still supplies the original room. Reopening must reject.
        if let Ok(opened) = opened {
            assert_eq!(opened.url, first.url);
        }
        assert!(read_private_room(&path, Some(&first.identity)).is_err());
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    #[test]
    fn unknown_private_acl_proof_is_refused_without_file_io() {
        assert!(read_private_room(Path::new("C:\\repo\\invite.json"), None)
            .err()
            .unwrap()
            .to_string()
            .contains("ACL validation"));
    }
    #[test]
    fn fingerprints_cover_only_nonsecret_config_and_identity() {
        let a = config();
        let mut b = a.clone();
        b.port = Some(7433);
        assert_ne!(a.fingerprint(None).unwrap(), b.fingerprint(None).unwrap());
        assert_eq!(a.fingerprint(None).unwrap(), a.fingerprint(None).unwrap());
    }
}
