//! How the repository of an agent's directory is doing, for `ay ls` and the
//! console. As ts/gitLook.ts, which says why: a repository's settings name
//! programs that git runs, so git is not run in a clone of `ay box`, whose
//! agent can write them, and a repository that a project carries as plain
//! files is none.

use crate::own_env::own_env;
use crate::serve::meta::GitInfo;
use serde::Deserialize;
use std::fs::OpenOptions;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

/// Why it is not run in a clone, for who asks about one.
pub const NOT_IN_A_CLONE: &str = "a clone of `ay box`: git is not run in it on the host";

/// What `git <args>` prints in `dir`; nothing if it fails, takes longer than
/// `limit`, or is not run there.
pub fn git(args: &[&str], dir: &Path, limit: Option<Duration>) -> Option<String> {
    let clones = box_clones();
    let named;
    let mut dir = dir;
    if !clones.is_empty() {
        // Asked about and run in by its real name: a link in `dir` could lead
        // elsewhere by then.
        named = std::fs::canonicalize(dir).ok()?;
        if clone_of(&named, &clones).is_some() {
            return None;
        }
        dir = &named;
    }
    printed(
        own_env(&mut Command::new("git"))
            .args(["-c", "safe.bareRepository=explicit"])
            .args(args)
            .current_dir(dir)
            // Without a lock on the index: a git that is killed would leave it behind.
            .env("GIT_OPTIONAL_LOCKS", "0"),
        limit,
    )
}

/// What a command prints, if it succeeds, and within `limit`. It has ended
/// afterwards, or was killed; processes it started itself (git by a wrapper
/// script, say) are left to end by themselves.
pub(crate) fn printed(command: &mut Command, limit: Option<Duration>) -> Option<String> {
    let Some(limit) = limit else {
        let out = command.output().ok().filter(|out| out.status.success())?;
        return Some(String::from_utf8_lossy(&out.stdout).into_owned());
    };
    let deadline = Instant::now() + limit;
    let mut git = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = git.stdout.take()?;
    let (tx, printed) = mpsc::channel();
    // Without a thread nothing is ever sent, which `recv_timeout` says at once.
    let _ = std::thread::Builder::new().spawn(move || {
        let mut out = Vec::new();
        let _ = stdout.read_to_end(&mut out);
        let _ = tx.send(out);
    });
    let left = deadline.saturating_duration_since(Instant::now());
    let out = printed.recv_timeout(left).ok();
    loop {
        match git.try_wait() {
            Ok(Some(status)) => {
                let out = out.filter(|_| status.success())?;
                return Some(String::from_utf8_lossy(&out).into_owned());
            }
            Ok(None) if out.is_some() && Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(1));
            }
            Ok(None) => {
                let _ = git.kill();
                return None;
            }
            // Nobody can say whose its pid is by now, so it gets no signal.
            Err(_) => return None,
        }
    }
}

/// A run of `ay box`, by the box's own record of it (ts/box/fork.ts).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct BoxRun {
    clone: Option<PathBuf>,
    branch: Option<String>,
    pruned: bool,
    launch_cwd: Option<PathBuf>,
    owner_pid: Option<u32>,
    runners: Vec<u32>,
}

struct BoxClone {
    dir: PathBuf,
    branch: Option<String>,
}

fn records() -> Option<PathBuf> {
    Some(crate::log_files::global_dir()?.join("box").join("records"))
}

/// Whether an agent is, or was, one of `ay box`: in its clone, or in the folder
/// itself (--rw, --ro) under a runner that started the shim. By such a runner also
/// if something else is where its clone was. The directory counts as it was called when
/// the agent started, too: from in there it can have put a link to elsewhere in its
/// place. As `findRecordByAgent` in ts/box/fork.ts.
pub fn is_boxed(runner: u32, cwd: &Path) -> bool {
    let runs = records().map(|records| read_runs(&records));
    let names = [cwd.to_path_buf(), real(cwd)];
    let mut runs = runs.into_iter().flatten();
    runs.any(|run| names.iter().any(|cwd| run.had(runner, cwd)))
}

impl BoxRun {
    /// Whether an agent of this runner in `cwd` is one of its own.
    /// Where its clone was removed, the user can have put something else.
    fn had(&self, runner: u32, cwd: &Path) -> bool {
        let is_runner = self.owner_pid == Some(runner) || self.runners.contains(&runner);
        match (&self.clone, &self.launch_cwd) {
            (Some(clone), _) => {
                (cwd.starts_with(clone) || cwd.starts_with(real(clone)))
                    && (is_runner || !(self.pruned && clone.exists()))
            }
            (None, Some(folder)) => is_runner && (cwd == folder || cwd == real(folder)),
            (None, None) => false,
        }
    }
}

/// What is known of `dir` if it is in a clone that is still there.
pub fn in_box_clone(dir: &Path) -> Option<GitInfo> {
    let clones = box_clones();
    if clones.is_empty() {
        return None; // most have none, and a dead mount does not answer
    }
    // Under the name it has, too: its agent can have put a link to elsewhere in its place.
    let named = clones.iter().find(|clone| dir.starts_with(&clone.dir));
    let branch = match named {
        Some(clone) => clone.branch.clone(),
        None => clone_of(&real(dir), &clones)?,
    };
    Some(GitInfo {
        branch,
        ..GitInfo::default()
    })
}

fn real(dir: &Path) -> PathBuf {
    std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf())
}

/// The branch of the clone that `dir`, a real path, is in. It is not known for
/// a work tree elsewhere of a clone's repository.
fn clone_of(dir: &Path, clones: &[BoxClone]) -> Option<Option<String>> {
    let around = |inner: &Path| clones.iter().find(|run| inner.starts_with(&run.dir));
    if let Some(clone) = around(dir) {
        return Some(clone.branch.clone());
    }
    around(&repository_of(dir)?).map(|_| None)
}

/// Where the repository is that git finds from `dir` up.
fn repository_of(dir: &Path) -> Option<PathBuf> {
    dir.ancestors().find_map(|at| {
        let place = at.join(".git");
        let kind = std::fs::metadata(&place).ok()?;
        if kind.is_dir() {
            return Some(real(&place));
        }
        let text = kind.is_file().then(|| start_of(&place).ok())??;
        let named = text.strip_prefix("gitdir: ")?.lines().next()?;
        Some(real(&at.join(named)))
    })
}

/// The start of a file. Should it be a pipe by now, or without an end, that takes no longer.
fn start_of(file: &Path) -> io::Result<String> {
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut options, libc::O_NONBLOCK);
    let mut text = String::new();
    let file = options.read(true).open(file)?;
    file.take(8192).read_to_string(&mut text)?;
    Ok(text)
}

struct Known {
    records: PathBuf,
    changed: SystemTime,
    /// Whether that was long enough ago when they were read.
    settled: bool,
    read: Instant,
    clones: Arc<Vec<BoxClone>>,
}

/// The clones that are still there.
fn box_clones() -> Arc<Vec<BoxClone>> {
    records().map_or_else(Arc::default, |records| box_clones_in(&records))
}

/// The console asks at every poll, for every agent.
fn box_clones_in(records: &Path) -> Arc<Vec<BoxClone>> {
    static KNOWN: Mutex<Option<Known>> = Mutex::new(None);
    let Ok(changed) = std::fs::metadata(records).and_then(|meta| meta.modified()) else {
        return Arc::default();
    };
    let mut known = KNOWN
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    // Every change of a record renames a file in there, but two can come at the
    // same time by its clock. So a new one is not trusted yet, but good enough
    // for a moment. (An agent cannot have started in its clone so soon.)
    if let Some(last) = known.as_ref().filter(|last| last.records == records) {
        let trusted = last.settled && last.changed == changed;
        if trusted || last.read.elapsed() < Duration::from_millis(250) {
            return last.clones.clone();
        }
    }
    let clones = Arc::new(read_clones(records));
    *known = Some(Known {
        records: records.to_path_buf(),
        changed,
        settled: (changed.elapsed()).is_ok_and(|age| age > Duration::from_secs(1)),
        read: Instant::now(),
        clones: clones.clone(),
    });
    clones
}

fn read_clones(records: &Path) -> Vec<BoxClone> {
    let kept = read_runs(records).into_iter().filter(|run| !run.pruned);
    kept.filter_map(|run| {
        Some(BoxClone {
            dir: real(&run.clone?),
            branch: run.branch,
        })
    })
    .collect()
}

fn read_runs(records: &Path) -> Vec<BoxRun> {
    let files = std::fs::read_dir(records).into_iter().flatten().flatten();
    files
        .map(|entry| entry.path())
        .filter(|file| file.extension().is_some_and(|ext| ext == "json"))
        .filter_map(|file| serde_json::from_slice(&std::fs::read(file).ok()?).ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const LIMIT: Duration = Duration::from_secs(2);

    #[test]
    fn a_clone_is_known_by_the_records_of_the_box() {
        let tmp = tempfile::tempdir().unwrap();
        let at = |path: &str| tmp.path().join(path);
        for dir in ["records", "clone/sub", "clone-2", "gone"] {
            fs::create_dir_all(at(dir)).unwrap();
        }
        let write = |name: &str, clone: &str, more: &str| {
            let text = format!("{{\"clone\":{:?},\"cli\":\"claude\"{more}}}", at(clone));
            fs::write(at("records").join(name), text).unwrap();
        };
        write("a.json", "clone", ",\"branch\":\"ay/box/a\"");
        write("b.json", "gone", ",\"branch\":\"ay/box/b\",\"pruned\":true");
        write("c.json.1111.tmp", "clone-2", "");
        fs::write(at("records/d.json"), "{\"mode\":\"rw\"}").unwrap();
        fs::write(at("records/e.json"), "{").unwrap();

        let clones = read_clones(&at("records"));
        assert_eq!(clones.len(), 1);
        assert_eq!(clones[0].branch.as_deref(), Some("ay/box/a"));
        assert_eq!(clones[0].dir, real(&at("clone")));
        // Read again when it changes, though it did just now, but not at once.
        assert_eq!(box_clones_in(&at("records")).len(), 1);
        write("f.json", "clone-2", "");
        assert_eq!(box_clones_in(&at("records")).len(), 1);
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(box_clones_in(&at("records")).len(), 2);
        assert!(box_clones_in(&at("none")).is_empty());
    }

    #[test]
    fn a_work_tree_elsewhere_of_a_clones_repository_counts_as_in_it() {
        let tmp = tempfile::tempdir().unwrap();
        let root = real(tmp.path());
        for dir in ["clone/.git/worktrees/a", "tree/sub", "repo/.git", "repo/x"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        let named = format!(
            "gitdir: {}\n",
            root.join("clone/.git/worktrees/a").display()
        );
        fs::write(root.join("tree/.git"), named).unwrap();
        fs::write(
            root.join("repo/x/.git"),
            "gitdir: ../../clone/.git/worktrees/a",
        )
        .unwrap();
        let clones = [BoxClone {
            dir: root.join("clone"),
            branch: Some("ay/box/a".into()),
        }];
        let of = |dir: &str| clone_of(&root.join(dir), &clones);
        assert_eq!(of("clone/sub"), Some(Some("ay/box/a".into())));
        assert_eq!(of("tree/sub"), Some(None));
        assert_eq!(of("repo/x"), Some(None));
        assert_eq!(of("repo"), None);
        assert_eq!(of("clone-2"), None);
    }

    #[test]
    fn an_agent_is_known_by_the_clone_or_by_the_folder_and_any_of_its_runners() {
        let tmp = tempfile::tempdir().unwrap();
        let root = real(tmp.path());
        fs::create_dir(root.join("clone")).unwrap();
        let run = |json: serde_json::Value| serde_json::from_value::<BoxRun>(json).unwrap();
        let clone = root.join("clone");
        let mut one = run(serde_json::json!({ "clone": clone, "ownerPid": 7, "runners": [6, 7] }));
        assert!(one.had(8, &clone.join("sub")));
        assert!(!one.had(7, &root.join("clone-2")));
        assert!(!one.had(7, &root));
        // Removed, and with something else in its place.
        one.pruned = true;
        for (runner, had) in [(6, true), (7, true), (8, false)] {
            assert_eq!(one.had(runner, &clone.join("sub")), had, "{runner}");
        }
        fs::remove_dir(&clone).unwrap();
        assert!(one.had(8, &clone.join("sub")));
        // It is the user's link that leads to it.
        #[cfg(unix)]
        {
            fs::create_dir(root.join("home")).unwrap();
            std::os::unix::fs::symlink(root.join("home"), &clone).unwrap();
            one.pruned = false;
            assert!(one.had(8, &root.join("home/sub")) && one.had(8, &clone.join("sub")));
        }

        let run =
            run(serde_json::json!({ "launchCwd": root, "ownerPid": 7, "runners": [5, 6, 7] }));
        for (runner, had) in [(5, true), (6, true), (7, true), (8, false)] {
            assert_eq!(run.had(runner, &root), had, "{runner}");
        }
        assert!(!run.had(7, &root.join("sub")));
    }

    #[cfg(unix)]
    #[test]
    fn nothing_but_a_file_is_read_for_the_name_of_a_repository() {
        let tmp = tempfile::tempdir().unwrap();
        let root = real(tmp.path());
        for dir in ["pipe", "endless", "repo/.git"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        let made = Command::new("mkfifo").arg(root.join("pipe/.git")).status();
        assert!(made.unwrap().success());
        std::os::unix::fs::symlink("/dev/zero", root.join("endless/.git")).unwrap();
        for dir in ["pipe", "endless"] {
            assert_eq!(repository_of(&root.join(dir)), None, "{dir}");
        }
        // Nor do these when they have become one just now.
        assert!(start_of(&root.join("pipe/.git")).is_ok_and(|text| text.is_empty()));
        assert!(start_of(&root.join("endless/.git")).is_ok_and(|text| text.len() == 8192));
        let long = format!("gitdir: ../repo/.git\n{}", "x".repeat(10_000));
        fs::remove_file(root.join("pipe/.git")).unwrap();
        fs::write(root.join("pipe/.git"), long).unwrap();
        let found = repository_of(&root.join("pipe"));
        assert_eq!(found, Some(root.join("repo/.git")));
    }

    #[cfg(unix)]
    #[test]
    fn git_is_not_waited_for_beyond_its_time() {
        let dir = tempfile::tempdir().unwrap();
        let init = Command::new("git")
            .args(["init", "-q"])
            .current_dir(dir.path())
            .status();
        assert!(init.unwrap().success());
        // An alias of the repository that never ends.
        let alias = ["-c", "alias.nap=!exec sleep 60", "nap"];
        let start = Instant::now();
        assert_eq!(git(&alias, dir.path(), Some(LIMIT)), None);
        assert!(start.elapsed() < Duration::from_secs(10));
    }

    /// A git that is killed would leave its lock on the index behind.
    #[test]
    fn git_status_does_not_write_to_the_repository() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("file");
        fs::write(&file, "text").unwrap();
        for args in [&["init", "-q"][..], &["add", "file"]] {
            let git = Command::new("git")
                .args(args)
                .current_dir(dir.path())
                .status();
            assert!(git.unwrap().success());
        }
        // The same text with another time: what git writes down when it may.
        let time = SystemTime::now() - Duration::from_secs(3600);
        let file = OpenOptions::new().write(true).open(&file).unwrap();
        file.set_modified(time).unwrap();
        let index = || fs::read(dir.path().join(".git/index")).unwrap();
        let before = index();
        assert!(git(&["status", "--porcelain=v2"], dir.path(), None).is_some());
        assert!(index() == before);
    }

    #[cfg(unix)]
    #[test]
    fn a_git_that_does_not_end_is_killed() {
        let dir = tempfile::tempdir().unwrap();
        let mut stubborn = Command::new("sh");
        stubborn
            .args([
                "-c",
                "trap '' TERM; echo $$ > pid; while :; do sleep 1; done",
            ])
            .current_dir(dir.path());
        assert_eq!(printed(&mut stubborn, Some(LIMIT)), None);
        let pid = fs::read_to_string(dir.path().join("pid")).unwrap();
        let pid: libc::pid_t = pid.trim().parse().unwrap();
        // It is this process's child, so the pid is not another's before this.
        let end = Instant::now() + Duration::from_secs(10);
        let mut status = 0;
        // SAFETY: plain syscall; `status` outlives it.
        while unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) } == 0 {
            assert!(Instant::now() < end, "still running");
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(libc::WIFSIGNALED(status) && libc::WTERMSIG(status) == libc::SIGKILL);
    }
}
