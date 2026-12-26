//! Private per-spawn TMPDIR. Only a verifier goes in the shared PID index.
use std::{fs, path::PathBuf};

pub struct SenderCapability {
    pub dir: PathBuf,
    pub digest: String,
}

impl SenderCapability {
    pub fn nested() -> bool {
        let base = std::env::temp_dir();
        let name = base.file_name().and_then(|s| s.to_str()).unwrap_or("");
        base.is_absolute()
            && name.starts_with("ay")
            && (8..=10).contains(&name.len())
            && base.join(".ay-sender").is_file()
    }

    #[cfg(unix)]
    pub fn create() -> Option<Self> {
        use rand::RngCore;
        use sha2::{Digest, Sha256};
        use std::io::Write;
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};

        let mut base = std::env::temp_dir();
        // Nested wrappers use siblings, keeping socket paths short and lifetimes independent.
        if Self::nested() {
            base.pop();
        }
        let mut bytes = [0u8; 32];
        rand::rngs::OsRng.try_fill_bytes(&mut bytes).ok()?;
        let token = hex::encode(bytes);
        let dir = base.join(format!("ay{:08x}", rand::random::<u32>()));
        fs::DirBuilder::new().mode(0o700).create(&dir).ok()?;
        let cap = Self {
            dir,
            digest: hex::encode(Sha256::digest(token.as_bytes())),
        };
        // Rust registers the supervisor itself as both PID and wrapper PID.
        let pid = std::process::id();
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(cap.dir.join(".ay-sender"))
            .ok()?;
        write!(
            file,
            r#"{{"wrapper_pid":{pid},"pid":{pid},"token":"{token}"}}"#
        )
        .ok()?;
        Some(cap)
    }

    #[cfg(not(unix))]
    pub fn create() -> Option<Self> {
        None
    }
}

impl Drop for SenderCapability {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.dir.join(".ay-sender"));
        // Do not recursively remove files left by a still-running descendant.
        let _ = fs::remove_dir(&self.dir);
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn sender_capability_is_private_and_scoped() {
        let cap = SenderCapability::create().unwrap();
        let other = SenderCapability::create().unwrap();
        let path = cap.dir.join(".ay-sender");
        assert_eq!(
            fs::metadata(&cap.dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let value: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(value["pid"], std::process::id());
        assert_eq!(value["wrapper_pid"], value["pid"]);
        assert!(
            hex::encode(Sha256::digest(value["token"].as_str().unwrap().as_bytes())) == cap.digest
        );
        assert!(other.digest != cap.digest);
        drop(cap);
        assert!(!path.exists() && !path.parent().unwrap().exists());
        assert!(other.dir.exists());
    }
}
