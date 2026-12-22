//! Workspace usage monitoring and admission pacing (native Rust, zero Bun spawning).
//!
//! When pacing is off (the default `mode == "off"` or absent `policy.json`),
//! `prepare()` does zero background spawning and zero polling.
//! When pacing is enabled (`"adaptive"` or `"manual"`), `prepare()` runs
//! native in-process collection + pacing wait and starts a single lightweight
//! in-process background thread that exits automatically with this process.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

static WATCH_STARTED: AtomicBool = AtomicBool::new(false);

pub fn cache_agy(cwd: &str, pid: u32, limits: &[crate::quota_wait::UsageLimit]) {
    use sha2::{Digest, Sha256};
    let result = (|| -> anyhow::Result<()> {
        let now = chrono::Utc::now().timestamp_millis();
        let dir = Path::new(cwd).join(".agent-yes/usage/agy");
        std::fs::create_dir_all(&dir)?;
        let id: String = Sha256::digest(format!("agy:{pid}"))
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let target = dir.join(format!("{id}.json"));
        let quotas: Vec<_> = limits.iter().map(|limit| serde_json::json!({
            "name":limit.name,"usedPercent":(100.0-limit.remaining_pct).clamp(0.0,100.0),
            "resetsAt":limit.refresh_secs.map(|secs| now.saturating_add((secs as i64).saturating_mul(1000))),"observedAt":now
        })).collect();
        let snapshot = serde_json::json!({"version":1,"provider":"agy","scope":"native","sessionId":pid.to_string(),"observedAt":now,"collectedAt":now,"source":"usage-panel","tokens":null,"costUsd":null,"quotas":quotas,"partial":false});
        let temp = target.with_extension("tmp");
        std::fs::write(&temp, serde_json::to_vec(&snapshot)?)?;
        std::fs::rename(temp, target)?;
        Ok(())
    })();
    if let Err(error) = result {
        tracing::warn!("Could not cache agy usage: {error}");
    }
}

fn supported(cli: &str) -> bool {
    crate::usage::is_usage_provider(cli)
}

/// Workspace admission pacing is opt-in via `<cwd>/.agent-yes/usage/policy.json`.
/// Missing, unreadable, or `"off"` policies must never stall agent startup.
pub fn pacing_enabled(cwd: &str) -> bool {
    crate::usage::pace::pacing_enabled(Path::new(cwd))
}

fn start_in_process_watch(cwd: PathBuf) {
    if WATCH_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("ay-usage-watch".to_string())
        .spawn(move || {
            let home = crate::usage::store::default_home();
            let index_path = crate::usage::store::usage_dir(&cwd).join("collector-index.json");
            let mut cache = crate::usage::store::CollectorCache::load(&index_path);
            loop {
                std::thread::sleep(Duration::from_secs(30));
                if !crate::usage::pace::pacing_enabled(&cwd) {
                    continue;
                }
                let _ = crate::usage::store::collect_usage_in(&cwd, &home, Some(&mut cache));
                let _ = crate::usage::pace::publish_usage_pace(&cwd);
            }
        });
}

pub fn prepare(cwd: &str, cli: &str) -> anyhow::Result<()> {
    // Strip legacy launcher vars immediately so they never leak into the spawned CLI.
    std::env::remove_var("AGENT_YES_USAGE_RUNTIME");
    std::env::remove_var("AGENT_YES_USAGE_ENTRY");
    if !supported(cli) {
        return Ok(());
    }
    if !pacing_enabled(cwd) {
        // Default mode ("off"): zero background spawning, zero polling.
        return Ok(());
    }
    let cwd_path = PathBuf::from(cwd);
    if let Err(error) = crate::usage::store::collect_usage(&cwd_path) {
        tracing::warn!("Workspace usage collection failed: {error}");
    }
    if let Err(error) = crate::usage::pace::publish_usage_pace(&cwd_path) {
        tracing::warn!("Workspace usage pace publish failed: {error}");
    }
    if let Err(error) = crate::usage::pace::wait_for_usage_pace(&cwd_path, cli) {
        tracing::warn!("Workspace usage pacing wait failed: {error}; continuing startup");
    }
    start_in_process_watch(cwd_path);
    Ok(())
}

pub fn retry_allowed(cwd: &str, cli: &str, since_input_ms: u64) -> bool {
    let now = chrono::Utc::now().timestamp_millis();
    crate::usage::pace::retry_allowed_at(Path::new(cwd), cli, since_input_ms, now)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::quota_wait::UsageLimit;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn cache_agy_writes_clamped_snapshot() {
        let dir = tempdir().unwrap();
        let cwd = dir.path().to_str().unwrap();
        cache_agy(
            cwd,
            4242,
            &[
                UsageLimit {
                    name: "Weekly".to_string(),
                    remaining_pct: -5.0,
                    refresh_secs: Some(60),
                },
                UsageLimit {
                    name: "Five Hour".to_string(),
                    remaining_pct: 120.0,
                    refresh_secs: None,
                },
            ],
        );
        let entries: Vec<_> = fs::read_dir(dir.path().join(".agent-yes/usage/agy"))
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert_eq!(entries.len(), 1);
        let value: serde_json::Value =
            serde_json::from_slice(&fs::read(entries[0].path()).unwrap()).unwrap();
        assert_eq!(value["provider"], "agy");
        assert_eq!(value["quotas"][0]["usedPercent"], 100.0);
        assert!(value["quotas"][0]["resetsAt"].is_i64());
        assert_eq!(value["quotas"][1]["usedPercent"], 0.0);
        assert!(value["quotas"][1]["resetsAt"].is_null());
    }

    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn prepare_strips_env_and_does_nothing_when_pacing_disabled() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempdir().unwrap();
        let cwd = dir.path().to_str().unwrap();
        std::env::set_var("AGENT_YES_USAGE_RUNTIME", "bun");
        std::env::set_var("AGENT_YES_USAGE_ENTRY", "dist/agent-yes.js");
        assert!(prepare(cwd, "bash").is_ok());
        assert!(std::env::var_os("AGENT_YES_USAGE_RUNTIME").is_none());
        assert!(std::env::var_os("AGENT_YES_USAGE_ENTRY").is_none());

        // With pacing disabled (default), prepare() must not create .agent-yes/usage or spawn anything.
        assert!(prepare(cwd, "codex").is_ok());
        assert!(!dir.path().join(".agent-yes/usage").exists());
    }

    #[test]
    fn retry_allowed_enforces_runtime_gate() {
        let dir = tempdir().unwrap();
        let cwd = dir.path().to_str().unwrap();
        assert!(retry_allowed(cwd, "bash", 0));
        assert!(retry_allowed(cwd, "codex", 0));

        let usage_dir = dir.path().join(".agent-yes/usage");
        fs::create_dir_all(&usage_dir).unwrap();
        let target = usage_dir.join("runtime-codex.json");
        let now = chrono::Utc::now().timestamp_millis();

        fs::write(
            &target,
            serde_json::json!({
                "validUntil": now - 1000,
                "notBefore": now + 60_000,
                "minIntervalMs": 60_000,
            })
            .to_string(),
        )
        .unwrap();
        assert!(retry_allowed(cwd, "codex", 0));

        fs::write(
            &target,
            serde_json::json!({
                "validUntil": now + 60_000,
                "notBefore": now - 1000,
                "minIntervalMs": 1000,
            })
            .to_string(),
        )
        .unwrap();
        assert!(retry_allowed(cwd, "codex", 2000));
        assert!(!retry_allowed(cwd, "codex", 500));

        fs::write(
            &target,
            serde_json::json!({
                "validUntil": now + 60_000,
                "notBefore": now + 10_000,
                "minIntervalMs": 0,
            })
            .to_string(),
        )
        .unwrap();
        assert!(!retry_allowed(cwd, "codex", 5000));
    }

    #[test]
    fn pacing_enabled_is_opt_in() {
        let dir = tempdir().unwrap();
        let cwd = dir.path().to_str().unwrap();
        assert!(!pacing_enabled(cwd));

        let usage_dir = dir.path().join(".agent-yes/usage");
        fs::create_dir_all(&usage_dir).unwrap();
        let policy = usage_dir.join("policy.json");

        fs::write(&policy, "{not json").unwrap();
        assert!(!pacing_enabled(cwd));

        fs::write(&policy, r#"{"mode":"off"}"#).unwrap();
        assert!(!pacing_enabled(cwd));

        fs::write(&policy, r#"{"mode":"adaptive"}"#).unwrap();
        assert!(pacing_enabled(cwd));

        fs::write(&policy, r#"{"mode":"manual"}"#).unwrap();
        assert!(pacing_enabled(cwd));
    }
}
