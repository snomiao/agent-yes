//! File-based process lock — prevents concurrent agent-yes runs in the same directory.
//! Lock file: `$AGENT_YES_HOME/running.lock.json` or `~/.agent-yes/running.lock.json`

use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tracing::{debug, info, warn};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Task {
    pid: u32,
    cwd: String,
    #[serde(alias = "git_root")]
    git_root: Option<String>,
    #[serde(rename = "task", alias = "prompt")]
    prompt: Option<String>,
    status: String, // "running"
    #[serde(alias = "started_at")]
    started_at: i64,
    #[serde(default)]
    locked_at: i64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct LockFile {
    tasks: Vec<Task>,
}

pub struct RunningLock {
    path: PathBuf,
    pid: u32,
    cwd: String,
}

impl RunningLock {
    pub fn new(cwd: &str) -> Self {
        Self {
            path: lock_path(),
            pid: std::process::id(),
            cwd: cwd.to_string(),
        }
    }

    /// Acquire lock. Polls every 2s if another agent holds it for the same git root/cwd.
    pub async fn acquire(&self, prompt: Option<&str>) -> Result<()> {
        let git_root = get_git_root(&self.cwd);
        let key = git_root.as_deref().unwrap_or(&self.cwd);
        let mut waited_secs = 0;
        loop {
            let blocker = {
                // A metadata lock still busy after acquire_lock's retry budget
                // means a slow peer, not a fatal error: wait and retry instead
                // of aborting the agent launch.
                let Ok(_guard) = self.guard() else {
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    continue;
                };
                let mut queue = self.read()?;
                queue
                    .tasks
                    .retain(|t| crate::pid_store::is_process_alive(t.pid));
                let legacy = match legacy_path().filter(|p| p != &self.path) {
                    Some(path) => read_queue(&path)?,
                    None => LockFile::default(),
                };
                let blocker = queue.tasks.iter().chain(&legacy.tasks).find(|t| {
                    t.pid != self.pid
                        && t.status == "running"
                        && t.git_root.as_deref().unwrap_or(&t.cwd) == key
                        && crate::pid_store::is_process_alive(t.pid)
                });
                if let Some(task) = blocker {
                    task.pid
                } else {
                    let now = chrono::Utc::now().timestamp_millis();
                    queue.tasks.retain(|t| t.pid != self.pid);
                    queue.tasks.push(Task {
                        pid: self.pid,
                        cwd: self.cwd.clone(),
                        git_root: git_root.clone(),
                        prompt: Some(prompt.unwrap_or_default().chars().take(100).collect()),
                        status: "running".into(),
                        started_at: now,
                        locked_at: now,
                    });
                    self.write(&queue)?;
                    debug!("Lock acquired (PID {})", self.pid);
                    return Ok(());
                }
            };
            if waited_secs == 0 {
                eprintln!(
                    "[agent-yes] Waiting for lock held by PID {} (press Ctrl+C to abort)",
                    blocker
                );
            } else if waited_secs % 30 == 0 {
                info!(
                    "Still waiting for lock after {}s (PID {})",
                    waited_secs, blocker
                );
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
            waited_secs += 2;
        }
    }

    fn guard(&self) -> Result<crate::pid_store::RegistryLock> {
        crate::pid_store::acquire_lock(&self.path)
            .ok_or_else(|| anyhow::anyhow!("queue metadata lock is busy"))
    }

    pub fn release(&self) {
        let result = (|| -> Result<()> {
            let _guard = self.guard()?;
            let mut queue = self.read()?;
            queue
                .tasks
                .retain(|t| t.pid != self.pid && crate::pid_store::is_process_alive(t.pid));
            self.write(&queue)
        })();
        if let Err(e) = result {
            warn!("RunningLock: release failed: {}", e);
        }
    }

    fn read(&self) -> Result<LockFile> {
        read_queue(&self.path)
    }

    fn write(&self, lock: &LockFile) -> Result<()> {
        if let Some(parent) = self.path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let tmp = self.path.with_extension("tmp");
        fs::write(&tmp, serde_json::to_string_pretty(lock)?)?;
        fs::rename(&tmp, &self.path)?;
        Ok(())
    }
}

impl Drop for RunningLock {
    fn drop(&mut self) {
        self.release();
    }
}

fn read_queue(path: &Path) -> Result<LockFile> {
    match fs::read(path) {
        // A corrupt queue file must not block every future launch: treat it as
        // empty (the next write replaces it), as both runtimes did before.
        Ok(bytes) => Ok(serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            warn!(
                "RunningLock: ignoring unreadable queue {}: {}",
                path.display(),
                e
            );
            LockFile::default()
        })),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(LockFile::default()),
        Err(e) => Err(e.into()),
    }
}

// Existing TS runs finish in their original queue after an upgrade.
fn legacy_path() -> Option<PathBuf> {
    let home = std::env::var_os("CLAUDE_YES_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            if std::env::var_os("AGENT_YES_HOME").is_some() {
                None
            } else {
                dirs::home_dir()
            }
        })?;
    Some(home.join(".claude-yes").join("running.lock.json"))
}

fn lock_path() -> PathBuf {
    crate::log_files::global_dir()
        .unwrap_or_else(|| PathBuf::from(".agent-yes"))
        .join("running.lock.json")
}

fn get_git_root(cwd: &str) -> Option<String> {
    // Scrub inherited GIT_* repo-locating vars so `git` resolves the repo from
    // `cwd` only. Otherwise, running inside a git hook (where these vars are
    // exported) hijacks the lookup and returns the hook's repo or the cwd
    // itself instead of the requested directory's true toplevel.
    crate::own_env::own_env(&mut std::process::Command::new("git"))
        .args(["rev-parse", "--show-toplevel"])
        .current_dir(cwd)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_COMMON_DIR")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_lock(dir: &std::path::Path) -> RunningLock {
        RunningLock {
            path: dir.join("running.lock.json"),
            pid: std::process::id(),
            cwd: "/tmp/test".to_string(),
        }
    }

    #[test]
    fn test_read_empty() {
        let dir = tempfile::tempdir().unwrap();
        let lock = test_lock(dir.path());
        let file = lock.read().unwrap();
        assert!(file.tasks.is_empty());
    }

    #[test]
    fn test_write_and_read() {
        let dir = tempfile::tempdir().unwrap();
        let lock = test_lock(dir.path());
        let data = LockFile {
            tasks: vec![Task {
                pid: 42,
                cwd: "/tmp".into(),
                git_root: Some("/repo".into()),
                prompt: Some("test".into()),
                status: "running".into(),
                started_at: 1000,
                locked_at: 1000,
            }],
        };
        lock.write(&data).unwrap();
        let loaded = lock.read().unwrap();
        assert_eq!(loaded.tasks.len(), 1);
        assert_eq!(loaded.tasks[0].pid, 42);
        assert_eq!(loaded.tasks[0].cwd, "/tmp");
        assert_eq!(loaded.tasks[0].git_root, Some("/repo".into()));
    }

    #[tokio::test]
    async fn test_acquire_and_release() {
        let dir = tempfile::tempdir().unwrap();
        let lock = test_lock(dir.path());
        lock.acquire(Some("hello")).await.unwrap();
        let file = lock.read().unwrap();
        assert_eq!(file.tasks.len(), 1);
        assert_eq!(file.tasks[0].status, "running");
        lock.release();
        let file = lock.read().unwrap();
        assert!(file.tasks.is_empty());
    }

    #[test]
    fn test_clean_stale_removes_dead_pids() {
        let dir = tempfile::tempdir().unwrap();
        let lock = test_lock(dir.path());
        let data = LockFile {
            tasks: vec![Task {
                pid: 999999, // almost certainly dead
                cwd: "/tmp".into(),
                git_root: None,
                prompt: None,
                status: "running".into(),
                started_at: 0,
                locked_at: 0,
            }],
        };
        lock.write(&data).unwrap();
        lock.release();
        let file = lock.read().unwrap();
        assert!(file.tasks.is_empty());
    }

    #[test]
    fn test_drop_releases_lock() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("running.lock.json");
        {
            let lock = RunningLock {
                path: path.clone(),
                pid: std::process::id(),
                cwd: "/tmp".into(),
            };
            let data = LockFile {
                tasks: vec![Task {
                    pid: std::process::id(),
                    cwd: "/tmp".into(),
                    git_root: None,
                    prompt: None,
                    status: "running".into(),
                    started_at: 0,
                    locked_at: 0,
                }],
            };
            lock.write(&data).unwrap();
        } // drop here
        let content = fs::read_to_string(&path).unwrap();
        let file: LockFile = serde_json::from_str(&content).unwrap();
        assert!(file.tasks.is_empty());
    }

    #[test]
    fn test_get_git_root_in_repo() {
        // We're in a git repo, so this should return something
        let root = get_git_root(".");
        assert!(root.is_some());
    }

    #[test]
    fn test_get_git_root_outside_repo() {
        let root = get_git_root("/");
        assert!(root.is_none());
    }

    #[tokio::test]
    async fn test_acquire_with_stale_blocker() {
        let dir = tempfile::tempdir().unwrap();
        let lock = test_lock(dir.path());
        // Write a stale lock from a dead PID
        let data = LockFile {
            tasks: vec![Task {
                pid: 999999, // dead PID
                cwd: "/tmp/test".into(),
                git_root: None,
                prompt: None,
                status: "running".into(),
                started_at: 0,
                locked_at: 0,
            }],
        };
        lock.write(&data).unwrap();
        // acquire should clean stale and succeed immediately
        lock.acquire(Some("test")).await.unwrap();
        let file = lock.read().unwrap();
        assert_eq!(file.tasks.len(), 1);
        assert_eq!(file.tasks[0].pid, std::process::id());
    }

    #[test]
    fn test_new_uses_current_pid() {
        let lock = RunningLock::new("/tmp");
        assert_eq!(lock.pid, std::process::id());
        assert_eq!(lock.cwd, "/tmp");
    }

    #[tokio::test]
    async fn running_ts_task_blocks_another_runtime_until_release() {
        let dir = tempfile::tempdir().unwrap();
        let mut lock = test_lock(dir.path());
        let row = serde_json::json!({"tasks":[{
            "pid": std::process::id(), "cwd": lock.cwd, "task":"example", "status":"running",
            "startedAt":10, "lockedAt":10
        }]});
        fs::write(&lock.path, row.to_string()).unwrap();
        lock.pid = 123456789;
        assert!(
            tokio::time::timeout(Duration::from_millis(50), lock.acquire(None))
                .await
                .is_err()
        );
        assert_eq!(lock.read().unwrap().tasks[0].pid, std::process::id());
        fs::write(&lock.path, r#"{"tasks":[]}"#).unwrap();
        lock.acquire(None).await.unwrap();
        assert_eq!(lock.read().unwrap().tasks[0].pid, lock.pid);
    }

    #[test]
    fn corrupt_queue_file_reads_as_empty() {
        let dir = tempfile::tempdir().unwrap();
        let lock = test_lock(dir.path());
        fs::write(&lock.path, "{not json").unwrap();
        assert!(lock.read().unwrap().tasks.is_empty());
    }

    #[test]
    fn both_queue_record_formats_round_trip() {
        let old = r#"{"pid":1111,"cwd":"/repo","git_root":"/repo","prompt":"hello","status":"running","started_at":42}"#;
        let row: Task = serde_json::from_str(old).unwrap();
        let json = serde_json::to_value(row).unwrap();
        assert_eq!(json["gitRoot"], "/repo");
        assert_eq!(json["task"], "hello");
        assert_eq!(json["startedAt"], 42);
        assert!(json.get("lockedAt").is_some());
    }

    #[test]
    fn test_lock_path_fn() {
        let path = lock_path();
        assert!(path.ends_with("running.lock.json"));
    }
}
