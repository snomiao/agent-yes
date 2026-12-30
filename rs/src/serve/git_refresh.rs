//! Git status per repo for the agent list, kept fresh by what agents do.
//!
//! `ask` returns the last snapshot at once (`None` the first time) and never
//! waits for git. While a client is connected (`connect`), each listed repo is
//! looked at again:
//!
//! - about `SOON_MS` after its git files changed (a commit, a branch switch, a push);
//! - open in a console: about `SOON_MS` after its agents print something, and
//!   every `OPEN_MS` regardless, for edits made by hand;
//! - other repos: when their agents print something, at most every `ACTIVE_MS`;
//! - otherwise every `IDLE_MS`.
//!
//! At most `MAX_GITS` run at once, the open repo first and one per repo, so a big
//! fleet makes the snapshots later rather than the host slower: a `git status`
//! per agent per request once made a first `/api/ls` over ~40 agents take 1m48s.
//! With no client connected nothing runs, except the one look a lone `/api/ls`
//! asks for.
//!
//! Deliberately no file watcher: a recursive one also reports every write git
//! ignores, and git replaces HEAD and index by renaming, which a watch on the
//! file itself loses. Looking at a few mtimes costs next to nothing.
//!
//! Of an agent in a clone of `ay box` only the branch is known (see git_look.rs).
//!
//! Same rules as ts/repoGitStatus.ts.

use crate::git_look;
use crate::serve::meta::{parse_porcelain_v2, GitInfo};
use once_cell::sync::Lazy;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;
use tokio::sync::watch;

/// Most `git status` runs at the same time, over all repos.
const MAX_GITS: usize = 2;
/// How often repos are checked for a reason to run git, while a client is connected.
const TICK: Duration = Duration::from_millis(500);
/// Least time between two runs in a repo that is open or whose git files changed.
const SOON_MS: i64 = 1_000;
const OPEN_MS: i64 = 2_000;
const ACTIVE_MS: i64 = 5_000;
const IDLE_MS: i64 = 30_000;
/// An agent the list has not asked about for this long no longer counts.
const UNLISTED_MS: i64 = 15_000;
/// A repo nobody has asked about for this long is forgotten.
const FORGET_MS: i64 = 10 * 60_000;
const GIT_TIMEOUT: Duration = Duration::from_secs(10);

/// Which version of a file is there: when it was modified, and its size.
type FileVersion = Option<(std::time::SystemTime, u64)>;

fn version_of(file: &Path) -> FileVersion {
    let m = std::fs::metadata(file).ok()?;
    Some((m.modified().ok()?, m.len()))
}

fn mtime_ms(file: &str) -> Option<i64> {
    let (at, _) = version_of(Path::new(file))?;
    Some(at.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as i64)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Found {
    root: PathBuf,
    /// Elsewhere for a worktree or submodule, whose `.git` is a file naming it.
    git_dir: PathBuf,
    /// Where the refs are: a worktree shares it with its repo.
    common_dir: PathBuf,
}

/// The repo a directory is in, read from disk without a git process.
fn find_repo(cwd: &str) -> Option<Found> {
    // Two names of one directory are one repo. Not on Windows, where the result is
    // a `\\\\?\\` path, in which git does not run.
    let start = if cfg!(windows) {
        std::path::absolute(cwd).ok()?
    } else {
        std::fs::canonicalize(cwd).ok()?
    };
    for dir in start.ancestors() {
        let dot_git = dir.join(".git");
        let git_dir = if dot_git.is_dir() {
            dot_git
        } else if let Ok(text) = std::fs::read_to_string(&dot_git) {
            match text.strip_prefix("gitdir: ") {
                Some(named) => dir.join(named.trim_end_matches(['\r', '\n'])),
                None => continue,
            }
        } else {
            continue;
        };
        if !git_dir.join("HEAD").exists() {
            continue;
        }
        let common_dir = match std::fs::read_to_string(git_dir.join("commondir")) {
            Ok(common) => git_dir.join(common.trim()),
            Err(_) => git_dir.clone(),
        };
        return Some(Found {
            root: dir.to_path_buf(),
            git_dir,
            common_dir,
        });
    }
    None
}

struct Agent {
    log: Option<String>,
    output_at: i64,
    used_at: i64,
}

struct Repo {
    at: Found,
    /// The current branch's upstream, as the last run named it.
    upstream: Option<String>,
    val: Option<GitInfo>,
    /// `None` until the first run.
    started_at: Option<i64>,
    finished_at: Option<i64>,
    used_at: i64,
    /// Its git files as they were when the last run started.
    versions: HashMap<PathBuf, FileVersion>,
    /// They changed since then.
    touched: bool,
    wanted: bool,
    busy: bool,
    agents: HashMap<u32, Agent>,
}

/// The small files to look at for a repo: at least one of them changes with every
/// commit, branch switch, reset, stage and fetch, and with a push of this branch.
fn git_files(at: &Found, upstream: Option<&str>) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = ["HEAD", "index", "logs/HEAD", "FETCH_HEAD"]
        .iter()
        .map(|f| at.git_dir.join(f))
        .collect();
    files.push(at.common_dir.join("packed-refs"));
    if let Some(name) = upstream {
        // `origin/main`, or `main` when the upstream is a local branch.
        for kind in ["remotes", "heads"] {
            files.push(at.common_dir.join("refs").join(kind).join(name));
        }
    }
    files
}

fn versions_of(files: Vec<PathBuf>) -> HashMap<PathBuf, FileVersion> {
    files
        .into_iter()
        .map(|f| {
            let v = version_of(&f);
            (f, v)
        })
        .collect()
}

impl Repo {
    fn new(at: Found, now: i64) -> Self {
        Self {
            at,
            upstream: None,
            val: None,
            started_at: None,
            finished_at: None,
            used_at: now,
            versions: HashMap::new(),
            touched: false,
            wanted: false,
            busy: false,
            agents: HashMap::new(),
        }
    }

    fn is_open(&self, open: &HashSet<u32>) -> bool {
        self.agents.keys().any(|pid| open.contains(pid))
    }

    fn due(&self, open: &HashSet<u32>, now: i64) -> bool {
        let (Some(started), Some(finished)) = (self.started_at, self.finished_at) else {
            return true;
        };
        let since = now - finished;
        if since >= IDLE_MS || (self.touched && since >= SOON_MS) {
            return true;
        }
        let active = self.agents.values().any(|a| a.output_at > started);
        if self.is_open(open) {
            since >= OPEN_MS || (active && since >= SOON_MS)
        } else {
            active && since >= ACTIVE_MS
        }
    }
}

struct Cwd {
    /// The root of its repo; `None` when it is in none.
    root: Option<PathBuf>,
    found_at: i64,
    used_at: i64,
}

#[derive(Default)]
struct State {
    repos: HashMap<PathBuf, Repo>,
    /// So that agents in the same repo (or its subdirs) share one snapshot.
    cwds: HashMap<String, Cwd>,
    /// Agents some viewer has open, as of the last tick.
    open: HashSet<u32>,
    clients: usize,
    ticking: bool,
    workers: usize,
    swept_at: i64,
}

type Run = dyn Fn(&Path) -> Option<String> + Send + Sync;
type Boxed = dyn Fn(&Path) -> Option<GitInfo> + Send + Sync;

pub struct GitRefresh {
    state: Mutex<State>,
    run: Box<Run>,
    boxed: Box<Boxed>,
    open: Box<dyn Fn() -> HashSet<u32> + Send + Sync>,
    now: Box<dyn Fn() -> i64 + Send + Sync>,
    changed: watch::Sender<u64>,
}

pub static GIT: Lazy<GitRefresh> = Lazy::new(|| {
    GitRefresh::new(
        |root| {
            let status = ["status", "--porcelain=v2", "--branch"];
            git_look::git(&status, root, Some(GIT_TIMEOUT))
        },
        git_look::in_box_clone,
        crate::serve::nego::open_agents,
        crate::cli_read::now_ms,
    )
});

/// A client that watches the list, until this is dropped.
pub struct Client(&'static GitRefresh);

impl Drop for Client {
    fn drop(&mut self) {
        let mut st = self.0.lock();
        st.clients -= 1;
        if st.clients == 0 {
            for repo in st.repos.values_mut() {
                repo.wanted = false;
                repo.agents.clear();
            }
        }
    }
}

impl GitRefresh {
    fn new(
        run: impl Fn(&Path) -> Option<String> + Send + Sync + 'static,
        boxed: impl Fn(&Path) -> Option<GitInfo> + Send + Sync + 'static,
        open: impl Fn() -> HashSet<u32> + Send + Sync + 'static,
        now: impl Fn() -> i64 + Send + Sync + 'static,
    ) -> Self {
        Self {
            state: Mutex::default(),
            run: Box::new(run),
            boxed: Box::new(boxed),
            open: Box::new(open),
            now: Box::new(now),
            changed: watch::channel(0).0,
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The last known status of the repo a listed agent works in.
    pub fn ask(
        &'static self,
        cwd: &str,
        pid: u32,
        log: Option<&str>,
        output_at: Option<i64>,
    ) -> Option<GitInfo> {
        if let Some(known) = (self.boxed)(Path::new(cwd)) {
            // Not to be mixed up with a checkout that was there before.
            let mut st = self.lock();
            if let Some(root) = st.cwds.remove(cwd).and_then(|c| c.root) {
                st.repos.remove(&root);
            }
            return Some(known);
        }
        let now = (self.now)();
        let known = {
            let mut st = self.lock();
            if now - st.swept_at >= 60_000 {
                st.swept_at = now;
                st.repos.retain(|_, r| now - r.used_at < FORGET_MS);
                st.cwds.retain(|_, c| now - c.used_at < FORGET_MS);
            }
            match st.cwds.get_mut(cwd) {
                // A directory outside any repo may become one (`git init`).
                Some(c) if c.root.is_some() || now - c.found_at < IDLE_MS => {
                    c.used_at = now;
                    Some(c.root.clone())
                }
                _ => None,
            }
        };
        let is_new = known.is_none();
        // Not under the lock: this reads the disk.
        let (root, found) = match known {
            Some(root) => (root, None),
            None => {
                let found = find_repo(cwd);
                (found.as_ref().map(|f| f.root.clone()), found)
            }
        };
        let mut st = self.lock();
        if is_new {
            st.cwds.insert(
                cwd.to_string(),
                Cwd {
                    root: root.clone(),
                    found_at: now,
                    used_at: now,
                },
            );
        }
        let root = root?;
        if let Some(found) = found {
            st.repos
                .entry(root.clone())
                .or_insert_with(|| Repo::new(found, now));
        }
        let Some(repo) = st.repos.get_mut(&root) else {
            st.cwds.remove(cwd); // it was gone, or forgotten: look for it again
            return None;
        };
        repo.used_at = now;
        let before = repo.agents.get(&pid).map_or(0, |a| a.output_at);
        repo.agents.insert(
            pid,
            Agent {
                log: log.map(str::to_string),
                output_at: before.max(output_at.unwrap_or(0)),
                used_at: now,
            },
        );
        let val = repo.val.clone();
        self.want_due(&mut st, Some(&root));
        val
    }

    /// Like `ask`, for a row already shown: it is no reason to look again.
    pub fn peek(&self, cwd: &str) -> Option<GitInfo> {
        let st = self.lock();
        st.repos.get(st.cwds.get(cwd)?.root.as_ref()?)?.val.clone()
    }

    /// Fires whenever some repo's status is another than before.
    pub fn changes(&self) -> watch::Receiver<u64> {
        self.changed.subscribe()
    }

    /// A client watches the list from now until it drops the returned value.
    pub fn connect(&'static self) -> Client {
        let mut st = self.lock();
        st.clients += 1;
        if !st.ticking {
            st.ticking = true;
            let ticker = std::thread::Builder::new().name("git-refresh".into());
            let started = ticker.spawn(move || loop {
                self.tick();
                std::thread::sleep(TICK);
                let mut st = self.lock();
                if st.clients == 0 {
                    st.ticking = false;
                    return;
                }
            });
            st.ticking = started.is_ok();
        }
        Client(self)
    }

    /// One look at the listed repos: which have a reason to run git?
    fn tick(&'static self) {
        let open = (self.open)();
        let now = (self.now)();
        let looks: Vec<_> = {
            let mut st = self.lock();
            st.open = open;
            let State { repos, open, .. } = &mut *st;
            for repo in repos.values_mut() {
                repo.agents.retain(|_, a| now - a.used_at < UNLISTED_MS);
            }
            repos
                .values()
                .filter(|r| !r.agents.is_empty() && !r.busy)
                .map(|r| {
                    let logs: Vec<(u32, String)> = if r.is_open(open) {
                        // The list says when agents printed something, but not as
                        // often as the open repo should be looked at.
                        let logs = r.agents.iter();
                        logs.filter_map(|(pid, a)| Some((*pid, a.log.clone()?)))
                            .collect()
                    } else {
                        Vec::new()
                    };
                    let files = git_files(&r.at, r.upstream.as_deref());
                    (r.at.root.clone(), r.started_at, files, logs)
                })
                .collect()
        };
        // Not under the lock: this reads the disk.
        let seen: Vec<_> = looks
            .into_iter()
            .map(|(root, started_at, files, logs)| {
                let logs: Vec<_> = logs
                    .into_iter()
                    .filter_map(|(pid, log)| Some((pid, mtime_ms(&log)?)))
                    .collect();
                (root, started_at, versions_of(files), logs)
            })
            .collect();
        let mut st = self.lock();
        for (root, started_at, versions, logs) in seen {
            let Some(repo) = st.repos.get_mut(&root) else {
                continue;
            };
            if repo.busy || repo.started_at != started_at {
                continue; // a run started meanwhile, and took newer versions
            }
            for (file, version) in versions {
                // A file looked at for the first time (a new upstream) has not
                // changed yet.
                if *repo.versions.entry(file).or_insert(version) != version {
                    repo.touched = true;
                }
            }
            for (pid, at) in logs {
                if let Some(a) = repo.agents.get_mut(&pid) {
                    a.output_at = a.output_at.max(at);
                }
            }
        }
        if st.clients > 0 {
            self.want_due(&mut st, None);
        }
    }

    /// Queue the repos that are due (all listed ones, or `only` this), and start
    /// what may start.
    fn want_due(&'static self, st: &mut State, only: Option<&Path>) {
        let now = (self.now)();
        let State { repos, open, .. } = &mut *st;
        let mut waiting = 0;
        for (root, repo) in repos.iter_mut() {
            let asked = only.map_or(!repo.agents.is_empty(), |o| o == root);
            if asked && !repo.busy && repo.due(open, now) {
                repo.wanted = true;
            }
            waiting += usize::from(repo.wanted);
        }
        while st.workers < MAX_GITS.min(waiting) {
            let worker = std::thread::Builder::new().name("git-status".into());
            if worker.spawn(move || self.work()).is_err() {
                return; // the next tick tries again
            }
            st.workers += 1;
        }
    }

    /// Run git for one queued repo after the other, until none is left.
    fn work(&self) {
        loop {
            let (root, files) = {
                let mut st = self.lock();
                let State { repos, open, .. } = &mut *st;
                let next = repos.values_mut().filter(|r| r.wanted).min_by_key(|r| {
                    let rank = match (r.is_open(open), r.touched) {
                        (true, _) => 0,
                        (_, true) => 1,
                        _ => 2,
                    };
                    (rank, r.finished_at)
                });
                let Some(repo) = next else {
                    st.workers -= 1;
                    return;
                };
                repo.wanted = false;
                repo.busy = true;
                repo.touched = false;
                repo.started_at = Some((self.now)());
                let files = git_files(&repo.at, repo.upstream.as_deref());
                (repo.at.root.clone(), files)
            };
            let versions = versions_of(files);
            let out = (self.run)(&root);
            let mut st = self.lock();
            let Some(repo) = st.repos.get_mut(&root) else {
                continue;
            };
            repo.busy = false;
            repo.finished_at = Some((self.now)());
            repo.versions = versions;
            let before = repo.val.take();
            match out {
                Some(out) => {
                    repo.val = Some(parse_porcelain_v2(&out));
                    repo.upstream = out
                        .lines()
                        .find_map(|l| l.strip_prefix("# branch.upstream "))
                        .map(str::to_string);
                }
                // A run that failed keeps the last good snapshot and waits its turn
                // like any other, unless the repo is gone (a worktree removed).
                None if repo.at.git_dir.join("HEAD").exists() => repo.val = before.clone(),
                None => {}
            }
            let is_new = repo.val != before;
            if repo.val.is_none() && !repo.at.git_dir.join("HEAD").exists() {
                st.repos.remove(&root);
                st.cwds.retain(|_, c| c.root.as_ref() != Some(&root));
            }
            drop(st);
            if is_new {
                self.changed.send_modify(|n| *n = n.wrapping_add(1));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering::SeqCst};
    use std::sync::Arc;
    use std::time::Instant;

    /// Repos in a temporary directory, a git that only says it ran, and a clock
    /// moved by hand. Agent `i + 1` works in repo `i`.
    struct Fixture {
        dir: tempfile::TempDir,
        roots: Vec<String>,
        git: &'static GitRefresh,
        clock: Arc<AtomicI64>,
        runs: Arc<Mutex<Vec<String>>>,
        open: Arc<Mutex<HashSet<u32>>>,
        out: Arc<Mutex<Option<String>>>,
        boxed: Arc<Mutex<Option<GitInfo>>>,
        held: Arc<AtomicBool>,
        peak: Arc<AtomicUsize>,
    }

    fn fake_repo(root: &Path) {
        std::fs::create_dir_all(root.join(".git/logs")).unwrap();
        std::fs::write(root.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    }

    fn fixture(names: &[&str]) -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let roots = names.iter().map(|n| {
            fake_repo(&dir.path().join(n));
            dir.path().join(n).to_string_lossy().into_owned()
        });
        let roots = roots.collect();
        let clock = Arc::new(AtomicI64::new(1_000_000));
        let runs: Arc<Mutex<Vec<String>>> = Arc::default();
        let open: Arc<Mutex<HashSet<u32>>> = Arc::default();
        let out = Arc::new(Mutex::new(Some("# branch.head main\n".to_string())));
        let boxed: Arc<Mutex<Option<GitInfo>>> = Arc::default();
        let held = Arc::new(AtomicBool::new(false));
        let (now_running, peak) = (AtomicUsize::new(0), Arc::new(AtomicUsize::new(0)));
        let run = {
            let (runs, out, held, peak) = (runs.clone(), out.clone(), held.clone(), peak.clone());
            move |root: &Path| {
                peak.fetch_max(now_running.fetch_add(1, SeqCst) + 1, SeqCst);
                let name = root.file_name().unwrap().to_string_lossy().into_owned();
                runs.lock().unwrap().push(name);
                while held.load(SeqCst) {
                    std::thread::sleep(Duration::from_millis(1));
                }
                now_running.fetch_sub(1, SeqCst);
                out.lock().unwrap().clone()
            }
        };
        let git = Box::leak(Box::new(GitRefresh::new(
            run,
            {
                let boxed = boxed.clone();
                move |_: &Path| boxed.lock().unwrap().clone()
            },
            {
                let open = open.clone();
                move || open.lock().unwrap().clone()
            },
            {
                let clock = clock.clone();
                move || clock.load(SeqCst)
            },
        )));
        Fixture {
            dir,
            roots,
            git,
            clock,
            runs,
            open,
            out,
            boxed,
            held,
            peak,
        }
    }

    impl Fixture {
        fn list(&self, output_at: Option<i64>) -> Vec<Option<GitInfo>> {
            let rows = self.roots.iter().enumerate();
            rows.map(|(i, r)| self.git.ask(r, i as u32 + 1, None, output_at))
                .collect()
        }
        fn wait(&self, what: impl Fn(&State) -> bool) {
            let end = Instant::now() + Duration::from_secs(20);
            while !what(&self.git.lock()) {
                assert!(Instant::now() < end, "timed out");
                std::thread::sleep(Duration::from_millis(1));
            }
        }
        fn settle(&self) {
            self.wait(|st| st.workers == 0);
        }
        /// A list and a look every half second, as with a client connected. The
        /// real ticker is not used, so that time is only the clock's.
        fn pass(&self, ms: i64, printing: bool) {
            self.git.lock().clients = 1;
            for _ in 0..ms / 500 {
                let now = self.clock.fetch_add(500, SeqCst) + 500;
                self.list(printing.then_some(now));
                self.git.tick();
                self.settle();
            }
        }
        fn taken(&self) -> Vec<String> {
            std::mem::take(&mut *self.runs.lock().unwrap())
        }
        fn open(&self, pids: &[u32]) {
            *self.open.lock().unwrap() = pids.iter().copied().collect();
        }
    }

    #[test]
    fn answers_at_once_and_looks_again_as_often_as_the_repo_deserves() {
        let f = fixture(&["a"]);
        assert_eq!(f.list(None), [None]);
        f.settle();
        assert_eq!(f.taken(), ["a"]);
        assert_eq!(
            f.list(None)[0].as_ref().unwrap().branch.as_deref(),
            Some("main")
        );
        f.pass(IDLE_MS - 500, false);
        assert!(f.taken().is_empty());
        f.pass(500, false);
        assert_eq!(f.taken().len(), 1);
        f.pass(ACTIVE_MS * 4, true);
        assert_eq!(f.taken().len(), 4);
        f.pass(IDLE_MS - 500, false); // one last look at what it printed
        assert!(f.taken().len() <= 1);
        f.open(&[1]);
        f.pass(500, false); // the look that sees it is open
        f.taken();
        f.pass(OPEN_MS * 3, false);
        assert_eq!(f.taken().len(), 3);
        f.pass(SOON_MS * 4, true);
        assert_eq!(f.taken().len(), 4);
    }

    #[test]
    fn a_changed_git_file_is_one_reason_to_look_within_a_second() {
        let f = fixture(&["a"]);
        *f.out.lock().unwrap() =
            Some("# branch.head main\n# branch.upstream origin/main\n".to_string());
        f.pass(3_000, false);
        assert_eq!(f.taken().len(), 1, "learning the upstream is no change");
        for file in [
            "HEAD",
            "index",
            "logs/HEAD",
            "FETCH_HEAD",
            "packed-refs",
            "refs/remotes/origin/main",
        ] {
            let file = f.dir.path().join("a/.git").join(file);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, "changed\n").unwrap();
            f.pass(SOON_MS, false);
            assert_eq!(f.taken().len(), 1, "{file:?}");
            f.pass(3_000, false);
            assert!(f.taken().is_empty(), "{file:?}");
        }
    }

    #[test]
    fn output_of_the_open_agent_is_seen_in_its_log() {
        let f = fixture(&["a"]);
        let log = f.dir.path().join("1.log");
        let ask = || f.git.ask(&f.roots[0], 1, log.to_str(), None);
        f.open(&[1]);
        f.git.lock().clients = 1;
        ask();
        f.settle();
        f.git.tick();
        f.taken();
        std::fs::write(&log, "x").unwrap(); // the clock started long before this
        f.clock.fetch_add(SOON_MS, SeqCst);
        f.git.tick();
        f.settle();
        assert_eq!(f.taken(), ["a"]);
    }

    #[test]
    fn two_run_at_once_the_open_one_first() {
        let f = fixture(&["a", "b", "c", "d", "e", "f"]);
        f.open(&[5]);
        f.held.store(true, SeqCst);
        f.git.lock().clients = 1;
        f.git.tick(); // learns what is open
        f.list(None);
        f.wait(|_| f.runs.lock().unwrap().len() == MAX_GITS);
        f.git.tick();
        std::thread::sleep(Duration::from_millis(30));
        let first = f.taken();
        assert_eq!(first.len(), MAX_GITS);
        f.held.store(false, SeqCst);
        f.settle();
        let rest = f.taken();
        assert_eq!(rest.len(), 6 - MAX_GITS);
        assert_eq!(f.peak.load(SeqCst), MAX_GITS);
        let e = first.iter().chain(&rest).position(|r| r == "e").unwrap();
        assert!(e < 4, "{first:?} {rest:?}");
    }

    #[test]
    fn nothing_runs_after_the_last_client_left() {
        let f = fixture(&["a", "b", "c", "d"]);
        f.held.store(true, SeqCst);
        let clients = [f.git.connect(), f.git.connect()];
        f.list(None);
        f.wait(|_| f.runs.lock().unwrap().len() == MAX_GITS);
        drop(clients);
        f.held.store(false, SeqCst);
        f.settle();
        assert_eq!(
            f.taken().len(),
            MAX_GITS,
            "those under way; the queue is dropped"
        );
        f.wait(|st| !st.ticking);
        // And a new client starts it again.
        let client = f.git.connect();
        f.list(None);
        f.wait(|_| f.runs.lock().unwrap().len() >= 2);
        drop(client);
        f.wait(|st| !st.ticking);
    }

    #[test]
    fn a_lone_request_gets_one_look_per_repo() {
        let f = fixture(&["a", "b", "c"]);
        f.list(None);
        f.settle();
        let mut runs = f.taken();
        runs.sort();
        assert_eq!(runs, ["a", "b", "c"]);
        f.clock.fetch_add(IDLE_MS * 3, SeqCst);
        f.git.tick();
        f.settle();
        assert!(f.taken().is_empty());
    }

    #[test]
    fn a_failed_run_keeps_the_snapshot_and_a_removed_repo_does_not() {
        let f = fixture(&["a"]);
        f.pass(500, false);
        *f.out.lock().unwrap() = None;
        f.pass(IDLE_MS, false);
        assert_eq!(f.taken().len(), 2);
        assert!(f.list(None)[0].is_some());
        let changes = f.git.changes();
        std::fs::remove_dir_all(&f.roots[0]).unwrap();
        f.pass(2_000, false);
        assert_eq!(f.list(None), [None]);
        assert!(changes.has_changed().unwrap());
    }

    #[test]
    fn of_a_box_clone_only_the_branch_is_known() {
        let f = fixture(&["a"]);
        f.pass(500, false);
        assert_eq!(f.taken(), ["a"]);
        // From here on it is one. No git runs in it, and the checkout that was
        // there is not shown again, not even between two lists.
        let known = GitInfo {
            branch: Some("ay/box/a".into()),
            ..GitInfo::default()
        };
        *f.boxed.lock().unwrap() = Some(known.clone());
        f.open(&[1]);
        f.pass(IDLE_MS, true);
        assert_eq!(f.list(None), [Some(known)]);
        assert_eq!(f.git.peek(&f.roots[0]), None);
        assert!(f.taken().is_empty());
        // Dropped: what is there now is a repo like any other.
        *f.boxed.lock().unwrap() = None;
        f.pass(1_000, false);
        assert_eq!(f.taken(), ["a"]);
        let shown = f.list(None).remove(0).unwrap();
        assert_eq!(shown.branch.as_deref(), Some("main"));
    }

    #[test]
    fn unasked_repos_are_forgotten_and_new_ones_found() {
        let f = fixture(&["a"]);
        let plain = f.dir.path().join("plain");
        std::fs::create_dir(&plain).unwrap();
        let ask = || f.git.ask(plain.to_str().unwrap(), 9, None, None);
        ask();
        fake_repo(&plain);
        f.list(None);
        f.settle();
        assert_eq!(f.taken(), ["a"]);
        f.clock.fetch_add(IDLE_MS, SeqCst);
        ask();
        f.settle();
        assert!(ask().is_some());
        f.clock.fetch_add(FORGET_MS, SeqCst);
        assert_eq!(f.list(None), [None]);
    }

    #[test]
    fn a_worktree_has_its_git_dir_elsewhere() {
        let dir = tempfile::tempdir().unwrap();
        let at = std::fs::canonicalize(dir.path()).unwrap();
        let at = if cfg!(windows) {
            dir.path().to_path_buf()
        } else {
            at
        };
        let git = |cwd: &Path, args: &[&str]| {
            let id = ["-c", "user.name=a", "-c", "user.email=a@example.com"];
            let mut git = std::process::Command::new("git");
            let ok = git.args(id).args(args).current_dir(cwd).output().unwrap();
            assert!(ok.status.success(), "{ok:?}");
        };
        let (main, side) = (at.join("main"), at.join("side"));
        std::fs::create_dir(&main).unwrap();
        git(&main, &["init", "-q", "-b", "main"]);
        git(&main, &["commit", "-q", "--allow-empty", "-m", "init"]);
        let side_name = side.to_string_lossy().into_owned();
        git(
            &main,
            &["worktree", "add", "-q", "-b", "side", side_name.as_str()],
        );
        std::fs::create_dir(side.join("sub")).unwrap();
        let found = find_repo(side.join("sub").to_str().unwrap()).unwrap();
        assert_eq!(found.root, side);
        let same = |a: &Path, b: &Path| {
            assert_eq!(
                std::fs::canonicalize(a).unwrap(),
                std::fs::canonicalize(b).unwrap()
            )
        };
        same(&found.git_dir, &main.join(".git/worktrees/side"));
        same(&found.common_dir, &main.join(".git"));
        assert_eq!(find_repo(at.join("missing").to_str().unwrap()), None);
    }
}
