//! Workspace usage monitoring is shared with the JS collectors. A worker lives
//! only as long as this wrapper; the cache and pacing policy remain in the cwd.
use std::path::Path;
use std::process::{Command, Stdio};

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
    matches!(cli, "claude" | "codex" | "gemini")
}

/// Workspace admission pacing is opt-in via `<cwd>/.agent-yes/usage/policy.json`.
/// Missing, unreadable, or `"off"` policies must never stall agent startup.
fn pacing_enabled(cwd: &str) -> bool {
    let path = Path::new(cwd)
        .join(".agent-yes")
        .join("usage")
        .join("policy.json");
    let Ok(bytes) = std::fs::read(path) else {
        return false;
    };
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return false;
    };
    matches!(value["mode"].as_str(), Some("adaptive" | "manual"))
}

pub fn prepare(cwd: &str, cli: &str) -> anyhow::Result<()> {
    // Strip launcher vars immediately so they never leak into the spawned CLI.
    let runtime = std::env::var("AGENT_YES_USAGE_RUNTIME").ok();
    let entry = std::env::var("AGENT_YES_USAGE_ENTRY").ok();
    std::env::remove_var("AGENT_YES_USAGE_RUNTIME");
    std::env::remove_var("AGENT_YES_USAGE_ENTRY");
    if !supported(cli) {
        return Ok(());
    }
    // Supplied by the JS launcher, including detached and exec-replaced runs.
    // A standalone native binary has no JS collectors to invoke.
    let (Some(runtime), Some(entry)) = (runtime, entry) else {
        return Ok(());
    };
    let command = || {
        let mut cmd = Command::new(&runtime);
        cmd.arg(&entry)
            .arg("usage")
            .current_dir(cwd)
            .stdin(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        cmd
    };
    if let Err(error) = command()
        .args([
            "watch",
            "--quiet",
            "--cwd",
            cwd,
            "--parent",
            &std::process::id().to_string(),
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        tracing::warn!("Could not start workspace usage watch: {error}");
    }
    if pacing_enabled(cwd) {
        match command()
            .args(["wait", cli, "--cwd", cwd])
            .stdout(Stdio::null())
            .status()
        {
            Ok(status) if status.success() => {}
            Ok(status) => tracing::warn!(
                "Workspace usage pacing check exited with {status}; continuing startup"
            ),
            Err(error) => {
                tracing::warn!("Workspace usage pacing check failed to launch: {error}");
            }
        }
    }
    Ok(())
}

pub fn retry_allowed(cwd: &str, cli: &str, since_input_ms: u64) -> bool {
    if !supported(cli) {
        return true;
    }
    let path = Path::new(cwd)
        .join(".agent-yes")
        .join("usage")
        .join(format!("runtime-{cli}.json"));
    let Some(value) = std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
    else {
        return true;
    };
    let now = chrono::Utc::now().timestamp_millis();
    if value["validUntil"].as_i64().unwrap_or(0) <= now {
        return true;
    }
    value["notBefore"].as_i64().unwrap_or(0) <= now
        && since_input_ms >= value["minIntervalMs"].as_u64().unwrap_or(0)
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
    fn prepare_returns_ok_when_unsupported_or_env_missing() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempdir().unwrap();
        let cwd = dir.path().to_str().unwrap();
        std::env::set_var("AGENT_YES_USAGE_RUNTIME", "bun");
        std::env::set_var("AGENT_YES_USAGE_ENTRY", "dist/agent-yes.js");
        assert!(prepare(cwd, "bash").is_ok());
        assert!(std::env::var_os("AGENT_YES_USAGE_RUNTIME").is_none());
        assert!(std::env::var_os("AGENT_YES_USAGE_ENTRY").is_none());
        assert!(prepare(cwd, "codex").is_ok());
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

    #[test]
    fn prepare_skips_blocking_when_pacing_disabled_and_is_nonfatal_on_launch_error() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempdir().unwrap();
        let cwd = dir.path().to_str().unwrap();

        std::env::set_var(
            "AGENT_YES_USAGE_RUNTIME",
            "nonexistent-ay-usage-runtime-bin",
        );
        std::env::set_var("AGENT_YES_USAGE_ENTRY", "dist/agent-yes.js");
        assert!(prepare(cwd, "codex").is_ok());

        let usage_dir = dir.path().join(".agent-yes/usage");
        fs::create_dir_all(&usage_dir).unwrap();
        fs::write(usage_dir.join("policy.json"), r#"{"mode":"adaptive"}"#).unwrap();
        std::env::set_var(
            "AGENT_YES_USAGE_RUNTIME",
            "nonexistent-ay-usage-runtime-bin",
        );
        std::env::set_var("AGENT_YES_USAGE_ENTRY", "dist/agent-yes.js");
        assert!(prepare(cwd, "codex").is_ok());
    }
}
