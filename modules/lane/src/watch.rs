use anyhow::{bail, ensure, Context, Result};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    ffi::OsString,
    fs::{self, File, OpenOptions},
    io::{self, Seek},
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd},
        unix::fs::OpenOptionsExt,
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Plan {
    revision: String,
    state_file: PathBuf,
    state_digest: Option<String>,
    roles: Vec<Role>,
}

#[derive(Deserialize)]
struct Role {
    role: String,
    status: String,
    pid: Option<i32>,
    #[serde(rename = "waitFor")]
    wait_for: Option<i32>,
    delay: Option<u64>,
    reason: Option<String>,
}

// Only the short-lived fleet command knows about configuration, registry
// formats, delivery and launch. No JS runtime stays alive between events.
fn fleet(ay: &Path, args: &[OsString], expected: Option<&str>, arm: bool) -> Result<Plan> {
    let mut cmd = Command::new(ay);
    cmd.args(["fleet", "lane"]);
    if let Some(rev) = expected {
        cmd.args(["sync", "--expect", rev]);
        if arm {
            cmd.arg("--arm");
        }
    } else {
        cmd.arg("plan");
    }
    // Detached workers may inherit a pipe. A private unlinked file lets us
    // finish when the command exits without waiting for all writers to close.
    let mut out = tempfile::tempfile()?;
    let mut child = cmd
        .args(args)
        .arg("--json")
        .stdin(Stdio::null())
        .stdout(out.try_clone()?)
        .spawn()
        .context("could not run ay fleet lane")?;
    let deadline = Instant::now() + Duration::from_secs(120);
    loop {
        if let Some(status) = child.try_wait()? {
            ensure!(
                status.success(),
                "fleet command failed. Check lane status before retrying"
            );
            break;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            bail!("fleet command timed out. Inspect reservations before retrying");
        }
        std::thread::sleep(Duration::from_millis(40));
    }
    ensure!(
        out.metadata()?.len() <= 4_194_304,
        "fleet response too large"
    );
    out.rewind()?;
    serde_json::from_reader(out).context("invalid response from ay fleet lane")
}

fn manager_lock(path: &Path) -> Result<File> {
    let dir = path.parent().context("expected a fleet state directory")?;
    ensure!(path.is_absolute(), "expected an absolute state path");
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    let f = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .custom_flags(libc::O_NOFOLLOW)
        .mode(0o600)
        .open(path.with_extension("watch"))?;
    f.try_lock()
        .context("another watcher already owns this fleet")?;
    Ok(f)
}

pub fn run(ay: &Path, args: &[OsString]) -> Result<()> {
    let mut roles = false;
    let mut file = false;
    for pair in args.chunks(2) {
        ensure!(pair.len() == 2 && !pair[1].is_empty(), "{}", super::HELP);
        match pair[0].to_str() {
            Some("--role") if !roles => roles = true,
            Some("-f" | "--file") if !file => file = true,
            _ => bail!("{}", super::HELP),
        }
    }
    ensure!(roles && file, "{}", super::HELP);
    let initial = fleet(ay, args, None, false)?;
    let _lock = manager_lock(&initial.state_file)?;
    let mut arm = true;
    let mut last = String::new();
    loop {
        let plan = fleet(ay, args, Some(&initial.revision), arm)?;
        ensure!(
            plan.revision == initial.revision && plan.state_file == initial.state_file,
            "plan changed. Inspect the fleet before restarting"
        );
        arm = false;
        let summary = plan
            .roles
            .iter()
            .map(|r| {
                format!(
                    "{} {}{}{}",
                    r.role,
                    r.status,
                    r.pid.map(|p| format!(" {p}")).unwrap_or_default(),
                    r.reason
                        .as_ref()
                        .map(|s| format!(" ({s})"))
                        .unwrap_or_default()
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        if last != summary {
            eprintln!("{summary}");
            last = summary;
        }
        wait(&plan)?;
    }
}

fn digest(path: &Path) -> io::Result<Option<String>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(format!("{:x}", Sha256::digest(bytes)))),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

// The state file is atomically replaced. Watch the inode through the next
// rename (its parent before first creation), then rebuild this small set.
// Re-read the digest after subscription to close the read/subscribe gap.
fn wait(plan: &Plan) -> Result<()> {
    let queue = Queue::new()?;
    let file = match File::open(&plan.state_file) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => File::open(
            plan.state_file
                .parent()
                .context("missing state directory")?,
        )?,
        result => result?,
    };
    queue.add(
        file.as_raw_fd(),
        libc::EVFILT_VNODE,
        libc::EV_CLEAR,
        libc::NOTE_WRITE | libc::NOTE_RENAME | libc::NOTE_DELETE,
    )?;
    for pid in plan.roles.iter().filter_map(|r| r.pid.or(r.wait_for)) {
        ensure!(pid > 0, "invalid watch PID");
        match queue.add(pid, libc::EVFILT_PROC, libc::EV_ONESHOT, libc::NOTE_EXIT) {
            Err(e) if e.raw_os_error() == Some(libc::ESRCH) => return Ok(()),
            result => result.context("cannot watch worker exit")?,
        }
    }
    let deadline = plan
        .roles
        .iter()
        .filter_map(|r| r.delay)
        .min()
        .map(|ms| Instant::now() + Duration::from_millis(ms.clamp(1, 60_000)));
    loop {
        if digest(&plan.state_file)? != plan.state_digest {
            return Ok(());
        }
        let Some(event) = queue.next(deadline)? else {
            return Ok(());
        };
        let notes = event.fflags;
        if event.filter == libc::EVFILT_PROC || notes & (libc::NOTE_RENAME | libc::NOTE_DELETE) != 0
        {
            return Ok(());
        }
    }
}

struct Queue(OwnedFd);
impl Queue {
    fn new() -> io::Result<Self> {
        // SAFETY: kqueue returns a new descriptor on success.
        let fd = unsafe { libc::kqueue() };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let queue = Self(unsafe { OwnedFd::from_raw_fd(fd) });
        if unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(queue)
    }

    fn add(&self, id: i32, filter: i16, flags: u16, fflags: u32) -> io::Result<()> {
        let change = libc::kevent {
            ident: id as usize,
            filter,
            flags: libc::EV_ADD | flags,
            fflags,
            data: 0,
            udata: std::ptr::null_mut(),
        };
        // SAFETY: one input event, no output buffer or timeout.
        if unsafe {
            libc::kevent(
                self.0.as_raw_fd(),
                &change,
                1,
                std::ptr::null_mut(),
                0,
                std::ptr::null(),
            )
        } < 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    fn next(&self, deadline: Option<Instant>) -> io::Result<Option<libc::kevent>> {
        loop {
            let timeout = deadline.map(|at| {
                let d = at.saturating_duration_since(Instant::now());
                libc::timespec {
                    tv_sec: d.as_secs() as _,
                    tv_nsec: d.subsec_nanos() as _,
                }
            });
            let mut event = std::mem::MaybeUninit::uninit();
            // SAFETY: a single result slot, read only when kevent returns 1.
            let n = unsafe {
                libc::kevent(
                    self.0.as_raw_fd(),
                    std::ptr::null(),
                    0,
                    event.as_mut_ptr(),
                    1,
                    timeout.as_ref().map_or(std::ptr::null(), |t| t),
                )
            };
            if n == 1 {
                return Ok(Some(unsafe { event.assume_init() }));
            }
            if n == 0 {
                return Ok(None);
            }
            let error = io::Error::last_os_error();
            if error.kind() != io::ErrorKind::Interrupted {
                return Err(error);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    fn plan(file: &Path, pid: Option<i32>, delay: u64) -> Plan {
        Plan {
            state_file: file.to_owned(),
            state_digest: digest(file).unwrap(),
            revision: String::new(),
            roles: vec![Role {
                role: "build".into(),
                status: "live".into(),
                pid,
                wait_for: None,
                delay: Some(delay),
                reason: None,
            }],
        }
    }

    #[test]
    fn excludes_another_manager_and_releases_on_drop() {
        let home = tempfile::tempdir().unwrap();
        let file = home.path().join("fleets/alpha.json");
        let first = manager_lock(&file).unwrap();
        assert!(manager_lock(&file).is_err());
        drop(first);
        assert!(manager_lock(&file).is_ok());
    }

    #[test]
    fn wakes_on_process_exit_without_polling() {
        let home = tempfile::tempdir().unwrap();
        let mut child = Command::new("/bin/sleep").arg("0.25").spawn().unwrap();
        let snapshot = plan(
            &home.path().join("fleet.json"),
            Some(child.id() as i32),
            5000,
        );
        let start = Instant::now();
        let result = wait(&snapshot);
        child.wait().unwrap();
        result.unwrap();
        assert!(start.elapsed() < Duration::from_secs(4));
    }

    #[test]
    fn observes_a_draining_wrapper_without_a_delivery_pid() {
        let home = tempfile::tempdir().unwrap();
        let mut child = Command::new("/bin/sleep").arg("0.25").spawn().unwrap();
        let mut snapshot = plan(&home.path().join("fleet.json"), None, 5000);
        snapshot.roles[0] = serde_json::from_value(serde_json::json!({
            "role": "build", "status": "conflict", "waitFor": child.id(), "delay": 5000
        }))
        .unwrap();
        let start = Instant::now();
        let result = wait(&snapshot);
        child.wait().unwrap();
        result.unwrap();
        assert!(start.elapsed() < Duration::from_secs(4));
    }

    #[test]
    fn catches_creation_replacement_and_a_change_before_subscription() {
        let home = tempfile::tempdir().unwrap();
        let file = home.path().join("fleet.json");
        for value in ["one", "two", "three"] {
            let snapshot = plan(&file, None, 5000);
            let dst = file.clone();
            let writer = std::thread::spawn(move || {
                if value != "three" {
                    std::thread::sleep(Duration::from_millis(100));
                }
                let tmp = dst.with_extension("tmp");
                fs::write(&tmp, value).unwrap();
                fs::rename(tmp, dst).unwrap();
            });
            if value == "three" {
                std::thread::sleep(Duration::from_millis(150));
            }
            let start = Instant::now();
            wait(&snapshot).unwrap();
            writer.join().unwrap();
            assert!(start.elapsed() < Duration::from_secs(4));
            assert_eq!(fs::read_to_string(&file).unwrap(), value);
        }
    }

    #[test]
    fn honours_deadlines_and_rejects_unsafe_selections() {
        let home = tempfile::tempdir().unwrap();
        let file = home.path().join("fleet.json");
        let snapshot = plan(&file, None, 80);
        let start = Instant::now();
        wait(&snapshot).unwrap();
        assert!(start.elapsed() >= Duration::from_millis(60));
        for args in [
            vec![],
            vec!["--role", "alpha"],
            vec!["-f", "file"],
            vec!["--role", "alpha", "--arm"],
        ] {
            let args: Vec<_> = args.into_iter().map(OsString::from).collect();
            assert!(run(&file, &args).is_err());
        }
    }
}
