//! Cross-runtime token publication: every loader (Rust or TypeScript, thread
//! or process) ends up with the one token on disk. Mirrored in ts/serveToken.ts.
//!
//! A publisher writes and syncs a private temp file, then makes it the final
//! name with `link`. Where that fails it creates the final name exclusively
//! instead (`create_final`). Both are create-if-absent, so no publisher, on
//! either path, ever replaces a token another one has published. Native room
//! join credentials reuse this policy with their own generator.
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

/// How long a loader waits on a token file that exists but is still empty:
/// the exclusive-create fallback (or an older writer) shows one between its
/// create and its write. A file still empty after this was left by a writer
/// that died.
const WAIT: Duration = Duration::from_secs(2);
const POLL: Duration = Duration::from_millis(20);
/// A publication temp file older than this whose writer is gone was left by a
/// crash before its cleanup. After a successful link it is a second name for
/// the live token, so it must not outlive a rotation that deletes the token.
const STALE_TEMPORARY_AGE: Duration = Duration::from_secs(60);

/// What a liveness probe established about a pid. Only `Gone` counts as
/// dead: a publisher we cannot inspect may still be mid-publish.
#[derive(Clone, Copy, Debug, PartialEq)]
enum PidState {
    Alive,
    Gone,
    Unknown,
}

/// The filesystem and process steps tests replace to force failures and
/// interleavings.
#[derive(Clone, Copy)]
struct Ops<'a> {
    link: &'a dyn Fn(&Path, &Path) -> io::Result<()>,
    write: &'a dyn Fn(&mut File, &str) -> io::Result<()>,
    sync: &'a dyn Fn(&File) -> io::Result<()>,
    pid_state: &'a dyn Fn(u32) -> PidState,
    generate: &'a dyn Fn() -> String,
    label: &'a str,
    remedy: &'a str,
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
fn generate_serve_token() -> String {
    super::e2e::random_hex(24)
}
const REAL: Ops<'static> = Ops {
    link: &real_link,
    write: &real_write,
    sync: &real_sync,
    pid_state: &probe_pid,
    generate: &generate_serve_token,
    label: "Serve token file",
    remedy: "delete it and restart `ay serve`",
};

#[cfg(unix)]
fn probe_pid(pid: u32) -> PidState {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return PidState::Unknown;
    };
    if pid <= 0 {
        return PidState::Unknown;
    }
    // SAFETY: signal 0 only checks that the pid exists.
    if unsafe { libc::kill(pid, 0) } == 0 {
        return PidState::Alive;
    }
    match io::Error::last_os_error().raw_os_error() {
        Some(libc::ESRCH) => PidState::Gone,
        _ => PidState::Unknown, // EPERM: alive, owned by someone else
    }
}

#[cfg(windows)]
fn probe_pid(pid: u32) -> PidState {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, FALSE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    // Pid 0 is the System Idle Process, never a publisher; OpenProcess
    // rejects it with ERROR_INVALID_PARAMETER, which would read as gone.
    if pid == 0 {
        return PidState::Unknown;
    }
    // SAFETY: plain Win32 calls on a handle we own and close.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if handle.is_null() {
            return state_from_open_failure(GetLastError());
        }
        let mut code = 0u32;
        let queried = GetExitCodeProcess(handle, &mut code) != 0;
        CloseHandle(handle);
        state_from_exit_code(queried, code)
    }
}

const ERROR_INVALID_PARAMETER: u32 = 87;
const STILL_ACTIVE: u32 = 259;

/// Windows `OpenProcess` failed. Only ERROR_INVALID_PARAMETER says no such
/// process exists; access denied (a live process we may not open) and every
/// other error leave it unknown.
#[cfg_attr(not(windows), allow(dead_code))]
fn state_from_open_failure(error: u32) -> PidState {
    if error == ERROR_INVALID_PARAMETER {
        PidState::Gone
    } else {
        PidState::Unknown
    }
}

/// Windows `GetExitCodeProcess` on an open handle. A process that exited with
/// code 259 reads as still active, which errs on the alive side.
#[cfg_attr(not(windows), allow(dead_code))]
fn state_from_exit_code(queried: bool, code: u32) -> PidState {
    match (queried, code) {
        (false, _) => PidState::Unknown,
        (true, STILL_ACTIVE) => PidState::Alive,
        (true, _) => PidState::Gone,
    }
}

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

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| ".serve-token".to_owned())
}

fn age(path: &Path) -> Option<Duration> {
    let modified = fs::metadata(path).and_then(|meta| meta.modified()).ok()?;
    SystemTime::now().duration_since(modified).ok()
}

/// Open `path` for writing only if it does not exist yet, owner-only.
/// Ok(None): it already exists.
fn create_exclusive(path: &Path) -> io::Result<Option<File>> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options.open(path) {
        Ok(file) => {
            #[cfg(all(test, unix))]
            {
                use std::os::unix::fs::PermissionsExt;
                // Sample the actual creation, before writing or any chmod.
                // The umask-022 child reaches this via join_secret_or_mint.
                assert_eq!(file.metadata()?.permissions().mode() & 0o777, 0o600);
                assert_eq!(file.metadata()?.len(), 0);
            }
            Ok(Some(file))
        }
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(None),
        Err(error) => Err(error),
    }
}

/// Write `token` to a fresh private temp file next to `path`, synced. Nothing
/// takes it for the token until it is linked into place, so a failure here
/// publishes nothing. None: its random name collided.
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
    let Some(mut file) = create_exclusive(&temporary)? else {
        return Ok(None);
    };
    let temporary = Temporary(temporary);
    let written = (ops.write)(&mut file, token).and_then(|()| (ops.sync)(&file));
    drop(file);
    written?; // on failure, dropping `temporary` removes it
    Ok(Some(temporary))
}

/// The fallback for ANY `link` error other than AlreadyExists: mainly no hard
/// links (FAT/exFAT, many SMB and FUSE mounts), but also EIO, EDQUOT or a
/// Windows sharing violation from an antivirus scan. Create the final name
/// exclusively and write the token into it. Like `link` it is
/// create-if-absent, so mixed link and fallback publishers converge on
/// whichever created the file first.
///
/// Known, accepted limit: during the write of this short credential, a reader
/// could see a partial token (an empty file is waited for). That can happen
/// whenever this fallback runs, and is no worse than before atomic publication.
/// Once the token is visible it may have been
/// read, so a failed sync keeps it (durability, not correctness); only a
/// failed write removes the file, which would otherwise hold a broken token.
fn create_final(path: &Path, token: &str, ops: &Ops) -> io::Result<bool> {
    let Some(mut file) = create_exclusive(path)? else {
        return Ok(false);
    };
    if let Err(error) = (ops.write)(&mut file, token) {
        drop(file);
        let _ = fs::remove_file(path);
        return Err(error);
    }
    let _ = (ops.sync)(&file);
    Ok(true)
}

/// Publish a fresh token at `path` unless a rival got there first (Ok(None)).
fn publish(parent: &Path, path: &Path, ops: &Ops) -> io::Result<Option<String>> {
    fs::create_dir_all(parent)?;
    let token = (ops.generate)();
    let Some(temporary) = write_temporary(parent, path, &token, ops)? else {
        return Ok(None); // go around again
    };
    match (ops.link)(&temporary.0, path) {
        Ok(()) => Ok(Some(token)),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(None),
        Err(_) => Ok(create_final(path, &token, ops)?.then_some(token)),
    }
}

/// Remove publication temp files (`<name>.<pid>.<hex>.tmp`) whose writer is
/// confirmed gone and that are older than STALE_TEMPORARY_AGE. A writer that
/// may be alive keeps its file however old (it may be paused mid-publish),
/// and so does one whose pid cannot be read.
fn sweep_stale_temporaries(parent: &Path, path: &Path, ops: &Ops) {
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
        let Some((digits, nonce)) = rest.split_once('.') else {
            continue;
        };
        if digits.is_empty()
            || !digits.bytes().all(|c| c.is_ascii_digit())
            || nonce.len() != 24
            || !nonce.bytes().all(|c| c.is_ascii_hexdigit())
        {
            continue;
        }
        let Some(pid) = digits.parse().ok() else {
            continue;
        };
        if (ops.pid_state)(pid) != PidState::Gone {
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

/// Reuse the existing publication policy for another private credential format.
/// Hard links publish complete contents; the exclusive-create fallback retains
/// its documented partial-read window whenever linking fails.
pub fn load_or_create_generated(
    path: &Path,
    label: &str,
    remedy: &str,
    generate: impl Fn() -> String,
) -> io::Result<String> {
    let ops = Ops {
        generate: &generate,
        label,
        remedy,
        ..REAL
    };
    load_or_create_with(path, WAIT, &ops)
}

fn load_or_create_with(path: &Path, wait: Duration, ops: &Ops) -> io::Result<String> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Missing token directory"))?;
    sweep_stale_temporaries(parent, path, ops);
    // Every retry below goes through this deadline: a path that reads as
    // missing yet cannot be created (a dangling symlink) must not spin.
    let deadline = Instant::now() + wait;
    loop {
        let mut on_disk = read_trimmed(path)?;
        if on_disk.is_none() {
            if let Some(token) = publish(parent, path, ops)? {
                return Ok(token);
            }
            on_disk = read_trimmed(path)?; // a rival published first
        }
        // Empty: its writer has not written yet. Missing again: a path that
        // cannot be created, such as a dangling symlink.
        match on_disk {
            Some(token) if !token.is_empty() => return Ok(token),
            _ if Instant::now() < deadline => std::thread::sleep(POLL),
            Some(_) => return Err(unusable(path, "is empty", ops)),
            None => {
                return Err(unusable(
                    path,
                    "reads as missing but cannot be created",
                    ops,
                ))
            }
        }
    }
}

fn unusable(path: &Path, why: &str, ops: &Ops) -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        format!("{} {} {why}; {}", ops.label, path.display(), ops.remedy),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::process::{Child, Command, Stdio};
    use std::sync::{Arc, Barrier};

    const SHORT_WAIT: Duration = Duration::from_millis(60);

    /// What `link` returns on a filesystem without hard links.
    fn no_hard_links(_: &Path, _: &Path) -> io::Result<()> {
        Err(io::Error::from(io::ErrorKind::Unsupported))
    }
    const NO_HARD_LINKS: Ops<'static> = Ops {
        link: &no_hard_links,
        ..REAL
    };

    /// Everything next to the token but the token itself.
    fn leftovers(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name != ".serve-token")
            .collect();
        names.sort();
        names
    }

    /// A child that has exited and been waited on. Keep it until its pid has
    /// been checked: on Windows its open handle stops the pid from being
    /// reused meanwhile.
    struct Exited(Child);
    impl Exited {
        fn id(&self) -> u32 {
            self.0.id()
        }
    }
    fn exited_child() -> Exited {
        let mut child = Command::new(std::env::current_exe().unwrap())
            .arg("--list")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        child.wait().unwrap();
        Exited(child)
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

    fn synthetic(what: &str) -> io::Error {
        io::Error::other(format!("synthetic {what} failure"))
    }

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

    /// 16 threads × 5 rounds; `fallback_every` picks which threads lack links.
    fn race(fallback_every: usize) {
        for _round in 0..5 {
            let dir = tempfile::tempdir().unwrap();
            // A state dir that does not exist yet, too.
            let path = dir.path().join("state").join(".serve-token");
            let threads = 16;
            let barrier = Arc::new(Barrier::new(threads));
            let handles: Vec<_> = (0..threads)
                .map(|i| {
                    let (barrier, path) = (barrier.clone(), path.clone());
                    std::thread::spawn(move || {
                        let ops = if i % fallback_every == 0 {
                            &NO_HARD_LINKS
                        } else {
                            &REAL
                        };
                        barrier.wait();
                        load_or_create_with(&path, WAIT, ops).unwrap()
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
    fn falls_back_to_an_exclusive_create_without_hard_links() {
        race(1);
    }

    #[test]
    fn mixed_link_and_fallback_publishers_agree() {
        race(2);
    }

    #[test]
    fn a_fallback_publisher_adopts_a_token_linked_while_it_wrote() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".serve-token");
        let linked = RefCell::new(None);
        // The linking publisher runs to completion inside the fallback
        // publisher's first write, after it found no token.
        let write = |file: &mut File, token: &str| {
            if linked.borrow().is_none() {
                *linked.borrow_mut() = Some(load_or_create_with(&path, WAIT, &REAL).unwrap());
            }
            real_write(file, token)
        };
        let ops = Ops {
            write: &write,
            ..NO_HARD_LINKS
        };
        let adopted = load_or_create_with(&path, WAIT, &ops).unwrap();
        let linked = linked.into_inner().unwrap();
        assert_eq!(adopted, linked);
        assert_eq!(fs::read_to_string(&path).unwrap(), linked);
        assert_eq!(leftovers(dir.path()), Vec::<String>::new());
    }

    #[test]
    fn a_linking_publisher_adopts_a_token_created_while_it_wrote() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".serve-token");
        let created = RefCell::new(None);
        let write = |file: &mut File, token: &str| {
            if created.borrow().is_none() {
                *created.borrow_mut() =
                    Some(load_or_create_with(&path, WAIT, &NO_HARD_LINKS).unwrap());
            }
            real_write(file, token)
        };
        let ops = Ops {
            write: &write,
            ..REAL
        };
        let adopted = load_or_create_with(&path, WAIT, &ops).unwrap();
        let created = created.into_inner().unwrap();
        assert_eq!(adopted, created);
        assert_eq!(fs::read_to_string(&path).unwrap(), created);
        assert_eq!(leftovers(dir.path()), Vec::<String>::new());
    }

    #[test]
    fn a_split_write_on_the_link_path_is_never_visible() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".serve-token");
        // What a reader finds at the final name halfway through the write.
        let seen = RefCell::new(Vec::new());
        let write = |file: &mut File, token: &str| {
            file.write_all(&token.as_bytes()[..5])?;
            seen.borrow_mut().push(read_trimmed(&path).unwrap());
            file.write_all(&token.as_bytes()[5..])
        };
        let ops = Ops {
            write: &write,
            ..REAL
        };
        let token = load_or_create_with(&path, WAIT, &ops).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), token);
        assert_eq!(*seen.borrow(), vec![None]);
    }

    #[test]
    fn a_failed_sync_before_linking_publishes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".serve-token");
        let sync = |_: &File| Err(synthetic("sync"));
        let ops = Ops {
            sync: &sync,
            ..REAL
        };
        let error = load_or_create_with(&path, SHORT_WAIT, &ops).unwrap_err();
        assert!(error.to_string().contains("synthetic sync failure"));
        assert!(!path.exists());
        assert_eq!(leftovers(dir.path()), Vec::<String>::new());
        let token = load_or_create(&path).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), token);
    }

    #[test]
    fn a_failed_sync_after_the_fallback_create_keeps_the_visible_token() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".serve-token");
        let calls = Cell::new(0);
        // The first sync is the temp file's; the second, the final name's.
        let sync = |file: &File| {
            calls.set(calls.get() + 1);
            if calls.get() == 1 {
                real_sync(file)
            } else {
                Err(synthetic("sync"))
            }
        };
        let ops = Ops {
            sync: &sync,
            ..NO_HARD_LINKS
        };
        let token = load_or_create_with(&path, WAIT, &ops).unwrap();
        assert_eq!(calls.get(), 2);
        assert_eq!(fs::read_to_string(&path).unwrap(), token);
    }

    #[test]
    fn a_failed_fallback_write_removes_the_broken_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".serve-token");
        let calls = Cell::new(0);
        let write = |file: &mut File, token: &str| {
            calls.set(calls.get() + 1);
            if calls.get() == 1 {
                return real_write(file, token); // the temp file
            }
            file.write_all(&token.as_bytes()[..5])?;
            Err(synthetic("write"))
        };
        let ops = Ops {
            write: &write,
            ..NO_HARD_LINKS
        };
        let error = load_or_create_with(&path, SHORT_WAIT, &ops).unwrap_err();
        assert!(error.to_string().contains("synthetic write failure"));
        assert!(!path.exists());
        assert_eq!(leftovers(dir.path()), Vec::<String>::new());
    }

    #[test]
    fn sweeps_only_old_temporaries_of_dead_publishers() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".serve-token");
        let exited = exited_child();
        let (dead, live) = (exited.id(), std::process::id());
        let old_dead = format!(".serve-token.{dead}.aaaaaaaaaaaaaaaaaaaaaaaa.tmp");
        let old_live = format!(".serve-token.{live}.bbbbbbbbbbbbbbbbbbbbbbbb.tmp"); // a paused publisher
        let new_dead = format!(".serve-token.{dead}.cccccccccccccccccccccccc.tmp");
        let no_pid = ".serve-token.x.dddddddddddddddddddddddd.tmp".to_owned();
        let unrelated = "other.1111.tmp".to_owned();
        for name in [&old_dead, &old_live, &new_dead, &no_pid, &unrelated] {
            fs::write(dir.path().join(name), "synthetic").unwrap();
        }
        for name in [&old_dead, &old_live, &no_pid, &unrelated] {
            set_age(&dir.path().join(name), Duration::from_secs(120));
        }
        load_or_create(&path).unwrap();
        let mut kept = vec![old_live, new_dead, no_pid, unrelated];
        kept.sort();
        assert_eq!(leftovers(dir.path()), kept);
    }

    #[test]
    fn sweep_requires_exact_pid_and_24_hex_nonce_not_a_neighbor_room_prefix() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".share-join-a");
        let nonce = "a".repeat(24);
        let removed = format!(".share-join-a.12345.{nonce}.tmp");
        let kept = vec![
            format!(".share-join-a.12345.x.456.{nonce}.tmp"),
            ".share-join-a.12345.abcd.tmp".to_owned(),
            format!(".share-join-a.+12345.{nonce}.tmp"),
            format!(".share-join-a.12345.{nonce}.extra.tmp"),
            format!(".share-join-a.12345.{}g.tmp", "a".repeat(23)),
        ];
        for name in std::iter::once(&removed).chain(kept.iter()) {
            fs::write(dir.path().join(name), "synthetic").unwrap();
            set_age(&dir.path().join(name), Duration::from_secs(120));
        }
        let gone = |_: u32| PidState::Gone;
        let ops = Ops {
            pid_state: &gone,
            ..REAL
        };
        load_or_create_with(&path, WAIT, &ops).unwrap();
        assert!(!dir.path().join(removed).exists());
        for name in kept {
            assert!(dir.path().join(name).exists());
        }
    }

    #[test]
    fn keeps_temporaries_of_a_publisher_it_cannot_inspect() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".serve-token");
        let exited = exited_child();
        let old = format!(".serve-token.{}.aaaaaaaaaaaaaaaaaaaaaaaa.tmp", exited.id());
        fs::write(dir.path().join(&old), "synthetic").unwrap();
        set_age(&dir.path().join(&old), Duration::from_secs(120));
        // What an access-denied probe (Windows OpenProcess) yields.
        let denied = |_: u32| state_from_open_failure(5);
        let ops = Ops {
            pid_state: &denied,
            ..REAL
        };
        load_or_create_with(&path, WAIT, &ops).unwrap();
        assert_eq!(leftovers(dir.path()), vec![old]);
    }

    #[test]
    fn only_a_confirmed_exit_counts_as_dead() {
        // Real probes on this OS.
        assert_eq!(probe_pid(std::process::id()), PidState::Alive);
        let exited = exited_child();
        assert_eq!(probe_pid(exited.id()), PidState::Gone);
        assert_eq!(probe_pid(0), PidState::Unknown);
        // The Windows mapping, checked on every OS.
        const ERROR_ACCESS_DENIED: u32 = 5;
        assert_eq!(
            state_from_open_failure(ERROR_ACCESS_DENIED),
            PidState::Unknown
        );
        assert_eq!(
            state_from_open_failure(ERROR_INVALID_PARAMETER),
            PidState::Gone
        );
        assert_eq!(state_from_exit_code(false, 0), PidState::Unknown);
        assert_eq!(state_from_exit_code(true, STILL_ACTIVE), PidState::Alive);
        assert_eq!(state_from_exit_code(true, 0), PidState::Gone);
    }

    #[cfg(unix)]
    #[test]
    fn a_dangling_symlink_fails_within_the_wait_instead_of_spinning() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".serve-token");
        // Reads as missing, yet link and create_new both see it as existing.
        std::os::unix::fs::symlink(dir.path().join("missing-target"), &path).unwrap();
        let started = Instant::now();
        let error = load_or_create_with(&path, SHORT_WAIT, &REAL).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        let message = error.to_string();
        assert!(
            message.contains("reads as missing but cannot be created"),
            "{message}"
        );
        assert!(
            message.contains("delete it and restart `ay serve`"),
            "{message}"
        );
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(leftovers(dir.path())
            .iter()
            .all(|name| !name.ends_with(".tmp")));
    }

    #[test]
    fn generated_join_credentials_converge_after_all_contenders_observe_missing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".share-join-room-synthetic");
        let arrivals = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let workers: Vec<_> = (0..4)
            .map(|_| {
                let (path, arrivals) = (path.clone(), arrivals.clone());
                std::thread::spawn(move || {
                    load_or_create_generated(
                        &path,
                        "Join secret file",
                        "rerun `ay serve join-secret`",
                        || {
                            arrivals.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                            let deadline = Instant::now() + Duration::from_secs(10);
                            while arrivals.load(std::sync::atomic::Ordering::SeqCst) < 4 {
                                assert!(
                                    Instant::now() < deadline,
                                    "Credential factory barrier timed out"
                                );
                                std::thread::sleep(Duration::from_millis(5));
                            }
                            super::super::e2e::mint_join_secret()
                        },
                    )
                    .unwrap()
                })
            })
            .collect();
        let values: Vec<_> = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect();
        let persisted = fs::read_to_string(&path).unwrap();
        assert!(persisted.starts_with("j1.") && persisted.len() == 67);
        assert!(values.iter().all(|value| value == &persisted));
        assert_private(&path);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn generated_credentials_preserve_existing_bytes_without_calling_the_factory() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".share-join-room-synthetic");
        let existing = format!("j1.{}\n", "a".repeat(64));
        fs::write(&path, &existing).unwrap();
        let value = load_or_create_generated(
            &path,
            "Join secret file",
            "rerun `ay serve join-secret`",
            || panic!("Existing credential was replaced"),
        )
        .unwrap();
        assert!(value == existing.trim());
        assert!(fs::read_to_string(&path).unwrap() == existing);
    }

    #[test]
    fn generated_credentials_are_private_before_writing_on_link_and_fallback_paths() {
        for (base, expected_writes) in [(&REAL, 1), (&NO_HARD_LINKS, 2)] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join(".share-join-room-synthetic");
            let writes = Cell::new(0);
            let write = |file: &mut File, value: &str| {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    assert_eq!(file.metadata()?.permissions().mode() & 0o777, 0o600);
                }
                assert_eq!(file.metadata()?.len(), 0); // Observe before any credential bytes.
                writes.set(writes.get() + 1);
                real_write(file, value)
            };
            let ops = Ops {
                write: &write,
                generate: &super::super::e2e::mint_join_secret,
                ..*base
            };
            let value = load_or_create_with(&path, WAIT, &ops).unwrap();
            assert!(value.starts_with("j1.") && value.len() == 67);
            assert!(fs::read_to_string(&path).unwrap() == value);
            assert_eq!(writes.get(), expected_writes);
            assert_private(&path);
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        }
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
