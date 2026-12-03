//! Cross-runtime token publication: every loader (Rust or TypeScript, thread
//! or process) ends up with the one token on disk, and no reader ever sees a
//! partial one. Mirrored in ts/serveToken.ts.
//!
//! A publisher writes and syncs a private temp file, then makes it the final
//! name with `link`, which never replaces a rival's file. Where the filesystem
//! has no hard links it renames the temp file into place instead, under a lock
//! (see `publish_under_lock`).
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

/// How long a loader waits on a token file that exists but is still empty
/// (only an older or hand-rolled writer shows one, between its create and its
/// write), and on another publisher's lock. A file still empty after this was
/// left by a writer that died.
const WAIT: Duration = Duration::from_secs(2);
const POLL: Duration = Duration::from_millis(20);
/// A publication temp file older than this whose writer is dead was left by a
/// crash before its cleanup. After a successful link it is a second name for
/// the live token, so it must not outlive a rotation that deletes the token.
const STALE_TEMPORARY_AGE: Duration = Duration::from_secs(60);
/// A publisher holds the lock for milliseconds. One this old is abandoned even
/// if its owner pid looks alive (the pid may have been reused).
const STALE_LOCK_AGE: Duration = Duration::from_secs(30);

/// The filesystem steps tests replace to force failures and interleavings.
struct Ops<'a> {
    link: &'a dyn Fn(&Path, &Path) -> io::Result<()>,
    write: &'a dyn Fn(&mut File, &str) -> io::Result<()>,
    sync: &'a dyn Fn(&File) -> io::Result<()>,
}

fn real_link(from: &Path, to: &Path) -> io::Result<()> {
    fs::hard_link(from, to)
}
fn real_write(file: &mut File, token: &str) -> io::Result<()> {
    file.write_all(token.as_bytes())
}
fn real_sync(file: &File) -> io::Result<()> {
    file.sync_all()
}
const REAL: Ops<'static> = Ops {
    link: &real_link,
    write: &real_write,
    sync: &real_sync,
};

/// The trimmed contents ("" while the file is empty), or None when it is missing.
fn read_trimmed(path: &Path) -> io::Result<Option<String>> {
    match fs::read_to_string(path) {
        Ok(value) => Ok(Some(value.trim().to_owned())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn has_token(path: &Path) -> io::Result<bool> {
    Ok(read_trimmed(path)?.is_some_and(|token| !token.is_empty()))
}

struct Temporary(PathBuf);
impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| ".serve-token".to_owned())
}

/// Conservative liveness: a pid we may not signal (EPERM) or cannot read
/// counts as alive, so nothing of a possibly live publisher is removed.
fn pid_may_be_alive(pid: u32) -> bool {
    if pid == 0 || pid > i32::MAX as u32 {
        return true;
    }
    #[cfg(unix)]
    {
        // SAFETY: signal 0 only checks that the pid exists.
        let signalled = unsafe { libc::kill(pid as libc::pid_t, 0) } == 0;
        signalled || io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(windows)]
    {
        crate::pid_store::is_process_alive(pid)
    }
}

fn age(path: &Path) -> Option<Duration> {
    let modified = fs::metadata(path).and_then(|meta| meta.modified()).ok()?;
    SystemTime::now().duration_since(modified).ok()
}

/// Write `token` to a fresh private temp file next to `path`, synced. Nothing
/// takes it for the token until it is linked or renamed into place, so a short
/// or failed write is never seen. None: its random name collided.
fn write_temporary(
    parent: &Path,
    path: &Path,
    token: &str,
    ops: &Ops,
) -> io::Result<Option<Temporary>> {
    let temporary = parent.join(format!(
        "{}.{}.{}.tmp",
        file_name(path),
        std::process::id(),
        super::e2e::random_hex(12)
    ));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = match options.open(&temporary) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => return Ok(None),
        Err(error) => return Err(error),
    };
    let temporary = Temporary(temporary);
    let written = (ops.write)(&mut file, token).and_then(|()| (ops.sync)(&file));
    drop(file);
    written?; // on failure, dropping `temporary` removes it
    Ok(Some(temporary))
}

/// Publish a fresh token at `path` unless a rival got there first (Ok(None)).
fn publish(parent: &Path, path: &Path, ops: &Ops, wait: Duration) -> io::Result<Option<String>> {
    fs::create_dir_all(parent)?;
    let token = super::e2e::random_hex(24);
    let Some(temporary) = write_temporary(parent, path, &token, ops)? else {
        return Ok(None); // go around again
    };
    // Atomic create-if-absent, shared with TypeScript.
    match (ops.link)(&temporary.0, path) {
        Ok(()) => Ok(Some(token)),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(None),
        // No hard links here (FAT/exFAT, many SMB and FUSE mounts: ENOTSUP,
        // EPERM, ENOSYS, EXDEV).
        Err(_) => publish_under_lock(path, &temporary, token, wait),
    }
}

fn lock_path(path: &Path) -> PathBuf {
    path.with_file_name(format!("{}.lock", file_name(path)))
}

fn lock_is_stale(lock: &Path) -> bool {
    let owner = fs::read_to_string(lock.join("owner"))
        .ok()
        .and_then(|pid| pid.trim().parse::<u32>().ok());
    if owner.is_some_and(|pid| !pid_may_be_alive(pid)) {
        return true;
    }
    // No owner yet (its holder died between mkdir and writing it), or a pid
    // that was reused.
    age(lock).is_some_and(|age| age >= STALE_LOCK_AGE)
}

fn remove_lock(lock: &Path) -> bool {
    let _ = fs::remove_file(lock.join("owner"));
    fs::remove_dir(lock).is_ok()
}

/// The no-hard-link path. Publishers serialize on an atomic `mkdir` of
/// `<token>.lock` (atomic on FAT and SMB too) and, holding it, rename their
/// complete, synced temp file over the still-absent final name. Readers take
/// no lock: a rename is all-or-nothing, so they see no token or a whole one.
///
/// The rename would replace a file that appeared without the lock, so this
/// relies on every publisher on one filesystem taking this same path, which
/// holds for this code: where links fail, they fail for all of it. An older ay
/// writing the file directly during a concurrent first mint is not covered,
/// and neither are two contenders breaking the same stale lock at once (that
/// needs a crash mid-publish too).
fn publish_under_lock(
    path: &Path,
    temporary: &Temporary,
    token: String,
    wait: Duration,
) -> io::Result<Option<String>> {
    let lock = lock_path(path);
    let deadline = Instant::now() + wait;
    loop {
        match fs::create_dir(&lock) {
            Ok(()) => break,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
        if has_token(path)? {
            return Ok(None); // the holder published
        }
        if lock_is_stale(&lock) && remove_lock(&lock) {
            continue;
        }
        if Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                format!(
                    "Serve token lock {} is still held; if nothing else is starting, \
                     delete it and restart `ay serve`",
                    lock.display()
                ),
            ));
        }
        std::thread::sleep(POLL);
    }
    let _ = fs::write(lock.join("owner"), std::process::id().to_string());
    let published = match read_trimmed(path) {
        // A holder before us published (or an older writer is mid-write).
        Ok(Some(_)) => Ok(None),
        Ok(None) => fs::rename(&temporary.0, path).map(|()| Some(token)),
        Err(error) => Err(error),
    };
    remove_lock(&lock);
    published
}

/// Remove publication temp files (`<name>.<pid>.<hex>.tmp`) whose writer is
/// dead and that are older than STALE_TEMPORARY_AGE. A live writer's file is
/// kept however old (it may be paused mid-publish), and so is one whose pid
/// cannot be read.
fn sweep_stale_temporaries(parent: &Path, path: &Path) {
    let prefix = format!("{}.", file_name(path));
    let Ok(entries) = fs::read_dir(parent) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(rest) = name
            .to_str()
            .and_then(|name| name.strip_prefix(&prefix))
            .and_then(|rest| rest.strip_suffix(".tmp"))
        else {
            continue;
        };
        let Some(pid) = rest.split('.').next().and_then(|pid| pid.parse().ok()) else {
            continue;
        };
        if pid_may_be_alive(pid) {
            continue;
        }
        if age(&entry.path()).is_some_and(|age| age >= STALE_TEMPORARY_AGE) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

pub fn load_or_create(path: &Path) -> io::Result<String> {
    load_or_create_with(path, WAIT, &REAL)
}

fn load_or_create_with(path: &Path, wait: Duration, ops: &Ops) -> io::Result<String> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Missing token directory"))?;
    sweep_stale_temporaries(parent, path);
    // Every retry below goes through this deadline: a path that reads as
    // missing yet cannot be created (a dangling symlink) must not spin.
    let deadline = Instant::now() + wait;
    loop {
        match read_trimmed(path)? {
            Some(token) if !token.is_empty() => return Ok(token),
            Some(_) => {} // exists but empty: its writer has not written yet
            None => {
                if let Some(token) = publish(parent, path, ops, wait)? {
                    return Ok(token);
                }
                // A rival published first.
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
        std::thread::sleep(POLL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::process::{Child, Command, Stdio};
    use std::sync::{Arc, Barrier};

    const SHORT_WAIT: Duration = Duration::from_millis(60);

    /// What `link` returns on a filesystem without hard links.
    fn no_hard_links(_: &Path, _: &Path) -> io::Result<()> {
        Err(io::Error::from(io::ErrorKind::Unsupported))
    }
    const NO_HARD_LINKS: Ops<'static> = Ops {
        link: &no_hard_links,
        write: &real_write,
        sync: &real_sync,
    };
    type LinkFn = fn(&Path, &Path) -> io::Result<()>;
    const BOTH_PATHS: [LinkFn; 2] = [real_link, no_hard_links];

    /// Everything next to the token but the token itself: temps and locks.
    fn leftovers(dir: &Path) -> Vec<String> {
        fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name != ".serve-token")
            .collect()
    }

    /// A pid that certainly belonged to a process that has exited.
    fn dead_pid() -> u32 {
        let mut child = Command::new(std::env::current_exe().unwrap())
            .arg("--list")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let pid = child.id();
        child.wait().unwrap();
        pid
    }

    fn set_age(path: &Path, age: Duration) {
        let file = OpenOptions::new().write(true).open(path).unwrap();
        file.set_modified(SystemTime::now() - age).unwrap();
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
        let error = load_or_create_with(&path, SHORT_WAIT, &REAL).unwrap_err();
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
    fn falls_back_to_a_locked_rename_without_hard_links() {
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
                        load_or_create_with(&path, WAIT, &NO_HARD_LINKS).unwrap()
                    })
                })
                .collect();
            let tokens: Vec<String> = handles.into_iter().map(|h| h.join().unwrap()).collect();
            assert!(tokens.iter().all(|t| *t == tokens[0]), "{tokens:?}");
            assert_eq!(tokens[0].len(), 48);
            assert_eq!(fs::read_to_string(&path).unwrap(), tokens[0]);
            assert_private(&path);
            assert_eq!(leftovers(path.parent().unwrap()), Vec::<String>::new());
        }
    }

    #[test]
    fn a_split_token_write_is_never_visible() {
        for link in BOTH_PATHS {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join(".serve-token");
            // What a reader finds at the final name halfway through each write.
            let seen = RefCell::new(Vec::new());
            let write = |file: &mut File, token: &str| {
                file.write_all(&token.as_bytes()[..5])?;
                seen.borrow_mut().push(read_trimmed(&path).unwrap());
                file.write_all(&token.as_bytes()[5..])
            };
            let ops = Ops {
                link: &link,
                write: &write,
                sync: &real_sync,
            };
            let token = load_or_create_with(&path, WAIT, &ops).unwrap();
            assert_eq!(fs::read_to_string(&path).unwrap(), token);
            assert_eq!(*seen.borrow(), vec![None]);
            assert_eq!(leftovers(dir.path()), Vec::<String>::new());
        }
    }

    #[test]
    fn a_failed_sync_publishes_nothing() {
        for link in BOTH_PATHS {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join(".serve-token");
            let seen = RefCell::new(Vec::new());
            let sync = |_: &File| {
                seen.borrow_mut().push(path.exists());
                Err(io::Error::other("synthetic sync failure"))
            };
            let ops = Ops {
                link: &link,
                write: &real_write,
                sync: &sync,
            };
            let error = load_or_create_with(&path, SHORT_WAIT, &ops).unwrap_err();
            assert!(error.to_string().contains("synthetic sync failure"));
            // Nobody could have read the unsynced token: it never had the name.
            assert_eq!(*seen.borrow(), vec![false]);
            assert!(!path.exists());
            assert_eq!(leftovers(dir.path()), Vec::<String>::new());
            let token = load_or_create(&path).unwrap();
            assert_eq!(fs::read_to_string(&path).unwrap(), token);
        }
    }

    #[test]
    fn breaks_a_lock_left_by_a_dead_publisher() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".serve-token");
        let lock = lock_path(&path);
        fs::create_dir(&lock).unwrap();
        fs::write(lock.join("owner"), dead_pid().to_string()).unwrap();
        let token = load_or_create_with(&path, WAIT, &NO_HARD_LINKS).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), token);
        assert_eq!(leftovers(dir.path()), Vec::<String>::new());
    }

    #[test]
    fn waits_on_a_live_lock_and_then_gives_up() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".serve-token");
        let lock = lock_path(&path);
        fs::create_dir(&lock).unwrap();
        fs::write(lock.join("owner"), std::process::id().to_string()).unwrap();
        let error = load_or_create_with(&path, SHORT_WAIT, &NO_HARD_LINKS).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert!(error.to_string().contains(&lock.display().to_string()));
        assert!(lock.join("owner").exists(), "a live lock is never broken");
        assert!(!path.exists());
        assert_eq!(leftovers(dir.path()), vec![".serve-token.lock".to_owned()]);
    }

    #[test]
    fn sweeps_only_old_temporaries_of_dead_publishers() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".serve-token");
        let (dead, live) = (dead_pid(), std::process::id());
        let old_dead = format!(".serve-token.{dead}.aaaa.tmp");
        let old_live = format!(".serve-token.{live}.bbbb.tmp"); // a paused publisher
        let new_dead = format!(".serve-token.{dead}.cccc.tmp");
        let no_pid = ".serve-token.x.dddd.tmp".to_owned();
        let unrelated = "other.1111.tmp".to_owned();
        for name in [&old_dead, &old_live, &new_dead, &no_pid, &unrelated] {
            fs::write(dir.path().join(name), "synthetic").unwrap();
        }
        for name in [&old_dead, &old_live, &no_pid, &unrelated] {
            set_age(&dir.path().join(name), Duration::from_secs(120));
        }
        load_or_create(&path).unwrap();
        let mut left = leftovers(dir.path());
        left.sort();
        let mut kept = vec![old_live, new_dead, no_pid, unrelated];
        kept.sort();
        assert_eq!(left, kept);
    }

    #[cfg(unix)]
    #[test]
    fn a_dangling_symlink_fails_within_the_wait_instead_of_spinning() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".serve-token");
        // Reads as missing, yet link sees it as existing.
        std::os::unix::fs::symlink(dir.path().join("missing-target"), &path).unwrap();
        let started = Instant::now();
        let error = load_or_create_with(&path, SHORT_WAIT, &REAL).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(leftovers(dir.path())
            .iter()
            .all(|name| !name.ends_with(".tmp")));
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
        assert!(leftovers(dir.path())
            .iter()
            .all(|name| !name.ends_with(".tmp")));
        assert_private(&path);
    }
}
