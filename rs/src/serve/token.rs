//! Cross-runtime token publication: every loader (Rust or TypeScript, thread
//! or process) ends up with the one token on disk. Where the filesystem has
//! hard links the final name is never seen empty or partially written.
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

/// How long a loader waits on a token file that exists but is still empty.
/// Hard-link publication never shows one; the exclusive-create fallback (and an
/// older or hand-rolled writer) does, between its create and its write. A file
/// still empty after this was left by a writer that died.
const EMPTY_WAIT: Duration = Duration::from_secs(2);
const EMPTY_POLL: Duration = Duration::from_millis(20);
/// A publication temp file this old was left by a writer that died before its
/// cleanup. After a successful link it is a second name for the live token, so
/// it must not outlive a rotation that deletes `.serve-token`.
const STALE_TEMPORARY_AGE: Duration = Duration::from_secs(60);

type LinkFn = dyn Fn(&Path, &Path) -> io::Result<()>;

/// The trimmed contents ("" while the file is empty), or None when it is missing.
fn read_trimmed(path: &Path) -> io::Result<Option<String>> {
    match fs::read_to_string(path) {
        Ok(value) => Ok(Some(value.trim().to_owned())),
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

fn exclusive_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

/// Create `path` exclusively (0600) holding `token`, synced. Ok(false): it
/// already exists. A failed write removes the file again, so nobody waits on
/// an empty file that will never be filled.
fn create_exclusive(path: &Path, token: &str) -> io::Result<bool> {
    let mut file = match exclusive_options().open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => return Ok(false),
        Err(error) => return Err(error),
    };
    if let Err(error) = file
        .write_all(token.as_bytes())
        .and_then(|()| file.sync_all())
    {
        drop(file);
        let _ = fs::remove_file(path);
        return Err(error);
    }
    Ok(true)
}

/// Publish a fresh token at `path` unless a rival got there first (Ok(None)).
fn publish(parent: &Path, path: &Path, link: &LinkFn) -> io::Result<Option<String>> {
    fs::create_dir_all(parent)?;
    let token = super::e2e::random_hex(24);
    let temporary = Temporary(parent.join(format!(
        "{}.{}.{}.tmp",
        file_name(path),
        std::process::id(),
        super::e2e::random_hex(12)
    )));
    if !create_exclusive(&temporary.0, &token)? {
        return Ok(None); // a random name collided: just go around again
    }
    // Atomic create-if-absent, shared with TypeScript. Opening the final name
    // with create_new would expose it before its contents were written.
    match link(&temporary.0, path) {
        Ok(()) => Ok(Some(token)),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(None),
        // No hard links on this filesystem (FAT/exFAT, many SMB and FUSE
        // mounts: ENOTSUP, EPERM, ENOSYS, EXDEV). Fall back to an exclusive
        // create of the final name; the moment it is still empty is what the
        // bounded re-read in load_or_create_with covers.
        Err(_) => Ok(create_exclusive(path, &token)?.then_some(token)),
    }
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| ".serve-token".to_owned())
}

/// Remove publication temp files (`<name>.<pid>.<hex>.tmp`) older than
/// STALE_TEMPORARY_AGE. A live writer's temp file is milliseconds old.
fn sweep_stale_temporaries(parent: &Path, path: &Path) {
    let prefix = format!("{}.", file_name(path));
    let Ok(entries) = fs::read_dir(parent) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !(name.starts_with(&prefix) && name.ends_with(".tmp")) {
            continue;
        }
        let stale = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age >= STALE_TEMPORARY_AGE);
        if stale {
            let _ = fs::remove_file(entry.path());
        }
    }
}

pub fn load_or_create(path: &Path) -> io::Result<String> {
    load_or_create_with(path, EMPTY_WAIT, &|from, to| fs::hard_link(from, to))
}

fn load_or_create_with(path: &Path, empty_wait: Duration, link: &LinkFn) -> io::Result<String> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Missing token directory"))?;
    sweep_stale_temporaries(parent, path);
    // Every retry below goes through this deadline: a path that reads as
    // missing yet cannot be created (a dangling symlink) must not spin.
    let deadline = Instant::now() + empty_wait;
    loop {
        match read_trimmed(path)? {
            Some(token) if !token.is_empty() => return Ok(token),
            Some(_) => {} // exists but empty: its creator has not written yet
            None => {
                if let Some(token) = publish(parent, path, link)? {
                    return Ok(token);
                }
                // A rival published first; its file is normally complete.
                if let Some(token) = read_trimmed(path)?.filter(|t| !t.is_empty()) {
                    return Ok(token);
                }
            }
        }
        if Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "Serve token file {} is empty; delete it and restart `ay serve`",
                    path.display()
                ),
            ));
        }
        std::thread::sleep(EMPTY_POLL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Child, Command, Stdio};
    use std::sync::{Arc, Barrier};

    const SHORT_WAIT: Duration = Duration::from_millis(60);

    fn hard_link(from: &Path, to: &Path) -> io::Result<()> {
        fs::hard_link(from, to)
    }

    /// What `link` returns on a filesystem without hard links.
    fn no_hard_links(_: &Path, _: &Path) -> io::Result<()> {
        Err(io::Error::from(io::ErrorKind::Unsupported))
    }

    fn temporaries(dir: &Path) -> Vec<String> {
        fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect()
    }

    #[cfg(unix)]
    fn assert_private(path: &Path) {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    #[cfg(not(unix))]
    fn assert_private(_: &Path) {}

    #[test]
    fn existing_and_empty_tokens_are_never_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".serve-token");
        fs::write(&path, "synthetic-existing-token\n").unwrap();
        assert!(load_or_create(&path).unwrap() == "synthetic-existing-token");
        assert!(fs::read_to_string(&path).unwrap() == "synthetic-existing-token\n");
        fs::write(&path, "").unwrap();
        let error = load_or_create_with(&path, SHORT_WAIT, &hard_link).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        let message = error.to_string();
        assert!(message.contains(&path.display().to_string()), "{message}");
        assert!(
            message.contains("delete it and restart `ay serve`"),
            "{message}"
        );
        assert_eq!(fs::metadata(&path).unwrap().len(), 0);
    }

    #[test]
    fn waits_for_a_created_but_unwritten_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".serve-token");
        fs::write(&path, "").unwrap();
        let writer = {
            let path = path.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(80));
                fs::write(&path, "synthetic-late-token").unwrap();
            })
        };
        assert_eq!(load_or_create(&path).unwrap(), "synthetic-late-token");
        writer.join().unwrap();
    }

    #[test]
    fn falls_back_to_an_exclusive_create_without_hard_links() {
        for _round in 0..5 {
            let dir = tempfile::tempdir().unwrap();
            // A state dir that does not exist yet, too.
            let path = dir.path().join("state").join(".serve-token");
            let threads = 16;
            let barrier = Arc::new(Barrier::new(threads));
            let handles: Vec<_> = (0..threads)
                .map(|_| {
                    let (barrier, path) = (barrier.clone(), path.clone());
                    std::thread::spawn(move || {
                        barrier.wait();
                        load_or_create_with(&path, EMPTY_WAIT, &no_hard_links).unwrap()
                    })
                })
                .collect();
            let tokens: Vec<String> = handles.into_iter().map(|h| h.join().unwrap()).collect();
            assert!(tokens.iter().all(|t| *t == tokens[0]), "{tokens:?}");
            assert_eq!(tokens[0].len(), 48);
            assert_eq!(fs::read_to_string(&path).unwrap(), tokens[0]);
            assert_private(&path);
            assert_eq!(temporaries(path.parent().unwrap()), Vec::<String>::new());
        }
    }

    #[test]
    fn sweeps_only_stale_publication_temporaries() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".serve-token");
        let stale = dir.path().join(".serve-token.1111.aaaa.tmp");
        let fresh = dir.path().join(".serve-token.2222.bbbb.tmp");
        let unrelated = dir.path().join("other.1111.tmp");
        for file in [&stale, &fresh, &unrelated] {
            fs::write(file, "synthetic").unwrap();
        }
        let old = SystemTime::now() - Duration::from_secs(120);
        for file in [&stale, &unrelated] {
            let handle = OpenOptions::new().write(true).open(file).unwrap();
            handle.set_modified(old).unwrap();
        }
        load_or_create(&path).unwrap();
        assert!(!stale.exists());
        assert!(fresh.exists(), "a live writer's temp file must survive");
        assert!(unrelated.exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_dangling_symlink_fails_within_the_wait_instead_of_spinning() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".serve-token");
        // Reads as missing, yet both link and create_new see it as existing.
        std::os::unix::fs::symlink(dir.path().join("missing-target"), &path).unwrap();
        let started = Instant::now();
        let error = load_or_create_with(&path, SHORT_WAIT, &hard_link).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(temporaries(dir.path()), Vec::<String>::new());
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

    /// Kills every worker still running when dropped, so a failed assertion
    /// (or a worker that never reaches the barrier) leaves no orphans behind.
    struct Workers(Vec<Child>);
    impl Drop for Workers {
        fn drop(&mut self) {
            for child in &mut self.0 {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }

    /// The `file://` URL Bun's `import()` takes on every OS (a bare Windows
    /// path is not a valid module specifier).
    fn file_url(path: &Path) -> String {
        let path = path.to_string_lossy().replace('\\', "/");
        if path.starts_with('/') {
            format!("file://{path}")
        } else {
            format!("file:///{path}")
        }
    }

    // A Bun worker: signal ready, wait for the gate (up to 10 s, then exit 2 so
    // it can never poll forever), load the token, and write it as a receipt.
    const BUN_WORKER: &str =
        "const {loadOrCreateServeToken}=await import(process.env.AY_TEST_MODULE);\
        const fs=await import('node:fs/promises');\
        await fs.writeFile(process.env.AY_TEST_READY,'ready');\
        const end=Date.now()+10000;\
        while(true){try{await fs.access(process.env.AY_TEST_GATE);break}\
        catch{if(Date.now()>end)process.exit(2);await new Promise(r=>setTimeout(r,5))}}\
        await fs.writeFile(process.env.AY_TEST_RECEIPT,\
        await loadOrCreateServeToken(process.env.AY_TEST_TOKEN_PATH),{mode:0o600});";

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
        let mut workers = Workers(Vec::new());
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
                command.args(["-e", BUN_WORKER]);
                command.env(
                    "AY_TEST_MODULE",
                    file_url(
                        &Path::new(env!("CARGO_MANIFEST_DIR"))
                            .parent()
                            .unwrap()
                            .join("ts/serveToken.ts"),
                    ),
                );
                command
            };
            workers.0.push(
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
        // Bounded: a wedged worker fails the test (and Workers kills it)
        // instead of hanging `cargo test`.
        let deadline = Instant::now() + Duration::from_secs(30);
        for child in &mut workers.0 {
            let status = loop {
                if let Some(status) = child.try_wait().unwrap() {
                    break status;
                }
                assert!(Instant::now() < deadline, "Token worker did not finish");
                std::thread::sleep(Duration::from_millis(10));
            };
            assert!(status.success(), "Token worker failed");
        }
        let token = fs::read_to_string(&path).unwrap();
        assert!(token.len() >= 40, "Token was incomplete");
        for i in 0..count {
            assert!(
                fs::read_to_string(dir.path().join(format!("receipt-{i}"))).unwrap() == token,
                "Workers used different tokens"
            );
        }
        assert_eq!(temporaries(dir.path()), Vec::<String>::new());
        assert_private(&path);
    }
}
