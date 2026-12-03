//! Cross-runtime token publication: the final name is never partially written.
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

fn read_token(path: &Path) -> io::Result<Option<String>> {
    match fs::read_to_string(path) {
        Ok(value) => {
            let value = value.trim().to_owned();
            if value.is_empty() {
                Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Serve token file is empty",
                ))
            } else {
                Ok(Some(value))
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

struct Temporary(PathBuf);
impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

pub fn load_or_create(path: &Path) -> io::Result<String> {
    if let Some(token) = read_token(path)? {
        return Ok(token);
    }
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Missing token directory"))?;
    fs::create_dir_all(parent)?;
    let temporary_path = parent.join(format!(
        ".serve-token.{}.{}.tmp",
        std::process::id(),
        super::e2e::random_hex(12)
    ));
    let token = super::e2e::random_hex(24);
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary_path)?;
    let temporary = Temporary(temporary_path);
    file.write_all(token.as_bytes())?;
    file.sync_all()?;
    drop(file);
    // Atomic create-if-absent, shared with TypeScript. Opening the final name
    // with create_new would still expose it before its contents were written.
    match fs::hard_link(&temporary.0, path) {
        Ok(()) => Ok(token),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            read_token(path)?.ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::NotFound,
                    "Serve token disappeared during publication",
                )
            })
        }
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    #[test]
    fn existing_and_empty_tokens_are_never_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".serve-token");
        fs::write(&path, "synthetic-existing-token\n").unwrap();
        assert!(load_or_create(&path).unwrap() == "synthetic-existing-token");
        assert!(fs::read_to_string(&path).unwrap() == "synthetic-existing-token\n");
        fs::write(&path, "").unwrap();
        assert_eq!(
            load_or_create(&path).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
        assert_eq!(fs::metadata(&path).unwrap().len(), 0);
    }

    #[test]
    fn publication_child() {
        if std::env::var("AY_TEST_TOKEN_CHILD").as_deref() != Ok("1") {
            return;
        }
        let path = PathBuf::from(std::env::var_os("AY_TEST_TOKEN_PATH").unwrap());
        let gate = PathBuf::from(std::env::var_os("AY_TEST_GATE").unwrap());
        fs::write(std::env::var_os("AY_TEST_READY").unwrap(), "ready").unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while !gate.exists() {
            assert!(Instant::now() < deadline, "Token worker barrier timed out");
            std::thread::sleep(Duration::from_millis(5));
        }
        let token = load_or_create(&path).unwrap();
        fs::write(std::env::var_os("AY_TEST_RECEIPT").unwrap(), token).unwrap();
    }

    #[test]
    fn rust_and_typescript_processes_publish_one_complete_private_token() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".serve-token");
        let gate = dir.path().join("gate");
        let executable = std::env::current_exe().unwrap();
        let bun_available = Command::new("bun")
            .arg("--version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        let count = if bun_available { 10 } else { 6 };
        let mut children = Vec::new();
        for i in 0..count {
            let mut command = if i < 6 {
                let mut command = Command::new(&executable);
                command.args([
                    "--exact",
                    "serve::token::tests::publication_child",
                    "--nocapture",
                ]);
                command
            } else {
                let mut command = Command::new("bun");
                command.args(["-e","const {loadOrCreateServeToken}=await import(process.env.AY_TEST_MODULE);const fs=await import('node:fs/promises');await fs.writeFile(process.env.AY_TEST_READY,'ready');while(true){try{await fs.access(process.env.AY_TEST_GATE);break}catch{await new Promise(r=>setTimeout(r,5))}}await fs.writeFile(process.env.AY_TEST_RECEIPT,await loadOrCreateServeToken(process.env.AY_TEST_TOKEN_PATH),{mode:0o600});"]);
                command.env(
                    "AY_TEST_MODULE",
                    Path::new(env!("CARGO_MANIFEST_DIR"))
                        .parent()
                        .unwrap()
                        .join("ts/serveToken.ts"),
                );
                command
            };
            children.push(
                command
                    .env("AY_TEST_TOKEN_CHILD", "1")
                    .env("AY_TEST_TOKEN_PATH", &path)
                    .env("AY_TEST_GATE", &gate)
                    .env("AY_TEST_READY", dir.path().join(format!("ready-{i}")))
                    .env("AY_TEST_RECEIPT", dir.path().join(format!("receipt-{i}")))
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .unwrap(),
            );
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        while (0..count).any(|i| !dir.path().join(format!("ready-{i}")).exists()) {
            assert!(
                Instant::now() < deadline,
                "Token workers did not reach the barrier"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        fs::write(&gate, "go").unwrap();
        for mut child in children {
            assert!(child.wait().unwrap().success(), "Token worker failed");
        }
        let token = fs::read_to_string(&path).unwrap();
        assert!(token.len() >= 40, "Token was incomplete");
        for i in 0..count {
            assert!(
                fs::read_to_string(dir.path().join(format!("receipt-{i}"))).unwrap() == token,
                "Workers used different tokens"
            );
        }
        assert!(!fs::read_dir(dir.path()).unwrap().any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".tmp")));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }
}
