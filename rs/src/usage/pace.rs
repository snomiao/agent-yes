//! Workspace admission pacing policy, runtime bridge files, and cross-process
//! reservation claiming. Mirrors `ts/usagePace.ts` 1:1.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::time::Duration;

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::store::{
    atomic_write_json, default_home, now_ms, provider_root, provider_scope, read_usage, usage_dir,
    FileLock, QuotaWindow, UsageSnapshot,
};
use super::{is_usage_provider, PROVIDERS};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PaceMode {
    Adaptive,
    Manual,
    Off,
}

impl PaceMode {
    pub fn parse(s: &str) -> Result<Self> {
        match s {
            "adaptive" => Ok(Self::Adaptive),
            "manual" => Ok(Self::Manual),
            "off" => Ok(Self::Off),
            _ => Err(anyhow!("Invalid usage pacing policy")),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PacePolicy {
    pub mode: PaceMode,
    pub min_interval_ms: u64,
    pub stale_ms: u64,
}

pub const DEFAULT_PACE: PacePolicy = PacePolicy {
    mode: PaceMode::Off,
    min_interval_ms: 0,
    stale_ms: 300_000,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaceDecision {
    pub wait_ms: i64,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimePaceState {
    pub valid_until: i64,
    pub not_before: i64,
    pub min_interval_ms: u64,
}

pub fn validate_policy(policy: &PacePolicy) -> Result<()> {
    if policy.min_interval_ms > 86_400_000
        || policy.stale_ms < 1_000
        || policy.stale_ms > 86_400_000
    {
        return Err(anyhow!("Invalid usage pacing policy"));
    }
    Ok(())
}

pub fn read_pace_policy(cwd: &Path) -> Result<PacePolicy> {
    let path = usage_dir(cwd).join("policy.json");
    let bytes = match fs::read(&path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(DEFAULT_PACE),
        Err(e) => return Err(e.into()),
    };
    let policy: PacePolicy =
        serde_json::from_slice(&bytes).map_err(|_| anyhow!("Invalid usage pacing policy"))?;
    validate_policy(&policy)?;
    Ok(policy)
}

/// Opt-in check: missing, unreadable, or `"off"` policies return `false`.
pub fn pacing_enabled(cwd: &Path) -> bool {
    let path = usage_dir(cwd).join("policy.json");
    let Ok(bytes) = fs::read(path) else {
        return false;
    };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return false;
    };
    matches!(value["mode"].as_str(), Some("adaptive" | "manual"))
}

pub fn set_pace_policy(cwd: &Path, policy: &PacePolicy) -> Result<()> {
    validate_policy(policy)?;
    let path = usage_dir(cwd).join("policy.json");
    atomic_write_json(&path, policy, false)
}

/// Session tokens are never treated as account quota. Latest window wins.
pub fn pace_decision(
    policy: &PacePolicy,
    snapshots: &[UsageSnapshot],
    now: i64,
    last_at: i64,
) -> PaceDecision {
    if policy.mode == PaceMode::Off {
        return PaceDecision {
            wait_ms: 0,
            reason: "pacing disabled".to_string(),
        };
    }
    let mut interval = policy.min_interval_ms as i64;
    let mut not_before: i64 = 0;
    let mut reason = "configured minimum interval".to_string();
    let stale_ms = policy.stale_ms as i64;

    if policy.mode == PaceMode::Adaptive {
        let mut windows: BTreeMap<&str, &QuotaWindow> = BTreeMap::new();
        for snapshot in snapshots {
            for window in &snapshot.quotas {
                if window.observed_at > now + 30_000
                    || now - window.observed_at > stale_ms
                    || !window.used_percent.is_finite()
                    || window.used_percent < 0.0
                    || window.used_percent > 100.0
                {
                    continue;
                }
                if let Some(resets_at) = window.resets_at {
                    if resets_at <= now {
                        continue;
                    }
                }
                let replace = windows
                    .get(window.name.as_str())
                    .map(|prev| prev.observed_at < window.observed_at)
                    .unwrap_or(true);
                if replace {
                    windows.insert(window.name.as_str(), window);
                }
            }
        }
        for window in windows.values() {
            let used = window.used_percent;
            let delay: i64 = if used >= 95.0 {
                60_000
            } else if used >= 90.0 {
                30_000
            } else if used >= 80.0 {
                5_000
            } else {
                0
            };
            if delay > interval {
                interval = delay;
                reason = format!("{}: {:.1}% used", window.name, used);
            }
            if used >= 100.0 {
                let reset_bound = window.resets_at.unwrap_or(window.observed_at + 60_000);
                let stale_bound = window.observed_at + stale_ms + 1;
                not_before = not_before.max(reset_bound.min(stale_bound));
                reason = format!("{}: quota exhausted", window.name);
            }
        }
    }

    let wait_ms = 0i64.max(not_before - now).max(last_at + interval - now);
    PaceDecision { wait_ms, reason }
}

/// Small, expiring bridge (`runtime-<provider>.json`, 65s TTL) for native retry loops.
pub fn publish_usage_pace(cwd: &Path) -> Result<()> {
    let policy = read_pace_policy(cwd)?;
    let all = read_usage(cwd);
    let now = now_ms();
    let dir = usage_dir(cwd);
    if !dir.exists() && all.is_empty() && policy.min_interval_ms == 0 {
        return Ok(());
    }
    fs::create_dir_all(&dir)?;
    let home = default_home();

    for provider in PROVIDERS {
        let root = provider_root(provider, &home);
        let scope = provider_scope(provider, &root);
        let snapshots: Vec<UsageSnapshot> = all
            .iter()
            .filter(|s| s.provider == *provider && s.scope == scope)
            .cloned()
            .collect();
        let decision = pace_decision(&policy, &snapshots, now, 0);

        let capped: Vec<UsageSnapshot> = snapshots
            .iter()
            .map(|s| {
                let mut copy = s.clone();
                for q in &mut copy.quotas {
                    q.used_percent = q.used_percent.min(99.99);
                }
                copy
            })
            .collect();
        let interval = pace_decision(&policy, &capped, now, now).wait_ms.max(0) as u64;

        let state = RuntimePaceState {
            valid_until: now + 65_000,
            not_before: now + decision.wait_ms,
            min_interval_ms: interval,
        };
        let target = dir.join(format!("runtime-{provider}.json"));
        atomic_write_json(&target, &state, false)?;
    }
    Ok(())
}

/// Atomically admit one start/send across all agents using this provider in `cwd`.
pub fn claim_usage_pace(cwd: &Path, cli: &str, now: i64) -> Result<PaceDecision> {
    if !is_usage_provider(cli) {
        return Ok(PaceDecision {
            wait_ms: 0,
            reason: "provider not monitored".to_string(),
        });
    }
    let dir = usage_dir(cwd);
    if !dir.exists() {
        return Ok(PaceDecision {
            wait_ms: 0,
            reason: "no pacing active".to_string(),
        });
    }
    let home = default_home();
    let root = provider_root(cli, &home);
    let scope = provider_scope(cli, &root);
    fs::create_dir_all(&dir)?;
    let file = dir.join(format!("pace-{cli}-{scope}.json"));
    let lock_path = dir.join(format!("pace-{cli}-{scope}.lock"));
    let _guard = FileLock::acquire_with_retry(&lock_path, 5, Duration::from_millis(20))?;

    let policy = read_pace_policy(cwd)?;
    let last_at = fs::read(&file)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v.get("lastAt").and_then(Value::as_i64))
        .map(|t| t.min(now))
        .unwrap_or(0);

    let snapshots: Vec<UsageSnapshot> = read_usage(cwd)
        .into_iter()
        .filter(|s| s.provider == cli && s.scope == scope)
        .collect();
    let decision = pace_decision(&policy, &snapshots, now, last_at);
    if decision.wait_ms == 0 && policy.mode != PaceMode::Off {
        atomic_write_json(&file, &serde_json::json!({ "lastAt": now }), false)?;
    }
    Ok(decision)
}

pub fn wait_for_usage_pace(cwd: &Path, cli: &str) -> Result<()> {
    if !is_usage_provider(cli) {
        return Ok(());
    }
    let policy = read_pace_policy(cwd).unwrap_or(DEFAULT_PACE);
    if policy.mode == PaceMode::Off {
        return Ok(());
    }
    let mut reported = false;
    loop {
        let result = claim_usage_pace(cwd, cli, now_ms())?;
        if result.wait_ms <= 0 {
            return Ok(());
        }
        if !reported {
            eprintln!(
                "[agent-yes] usage pace: {}; delaying new work",
                result.reason
            );
            reported = true;
        }
        let sleep_ms = result.wait_ms.min(1_000) as u64;
        std::thread::sleep(Duration::from_millis(sleep_ms));
    }
}

pub fn retry_allowed_at(cwd: &Path, cli: &str, since_input_ms: u64, now: i64) -> bool {
    if !is_usage_provider(cli) {
        return true;
    }
    let path = usage_dir(cwd).join(format!("runtime-{cli}.json"));
    let Some(value) = fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
    else {
        return true;
    };
    if value["validUntil"].as_i64().unwrap_or(0) <= now {
        return true;
    }
    value["notBefore"].as_i64().unwrap_or(0) <= now
        && since_input_ms >= value["minIntervalMs"].as_u64().unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::usage::store::ingest_usage;
    use serde_json::json;
    use tempfile::tempdir;

    const ADAPTIVE: PacePolicy = PacePolicy {
        mode: PaceMode::Adaptive,
        min_interval_ms: 0,
        stale_ms: 300_000,
    };

    fn snap(at: i64, pct: f64, reset: Option<i64>) -> UsageSnapshot {
        UsageSnapshot {
            version: 1,
            provider: "codex".to_string(),
            scope: "test".to_string(),
            session_id: "a".to_string(),
            observed_at: at,
            collected_at: at,
            source: "test".to_string(),
            fingerprint: None,
            tokens: None,
            cost_usd: None,
            quotas: vec![QuotaWindow {
                name: "primary".to_string(),
                used_percent: pct,
                resets_at: reset,
                observed_at: at,
            }],
            partial: false,
        }
    }

    #[test]
    fn pace_decision_thresholds_and_exhaustion() {
        assert_eq!(
            pace_decision(
                &ADAPTIVE,
                &[snap(100_000, 95.0, Some(200_000))],
                100_000,
                99_000
            )
            .wait_ms,
            59_000
        );
        assert_eq!(
            pace_decision(
                &ADAPTIVE,
                &[snap(100_000, 79.0, Some(200_000))],
                100_000,
                99_000
            )
            .wait_ms,
            0
        );
        assert_eq!(
            pace_decision(
                &ADAPTIVE,
                &[snap(100_000, 100.0, Some(200_000))],
                100_000,
                0
            )
            .wait_ms,
            100_000
        );
        assert_eq!(
            pace_decision(
                &ADAPTIVE,
                &[snap(100_000, 100.0, Some(200_000))],
                200_001,
                0
            )
            .wait_ms,
            0
        );
        assert_eq!(
            pace_decision(
                &ADAPTIVE,
                &[snap(100_000, 100.0, Some(900_000))],
                500_001,
                0
            )
            .wait_ms,
            0
        );
        // Newest window replaces older exhausted observation
        assert_eq!(
            pace_decision(
                &ADAPTIVE,
                &[
                    snap(100_000, 100.0, Some(900_000)),
                    snap(101_000, 10.0, Some(900_000))
                ],
                102_000,
                0
            )
            .wait_ms,
            0
        );
        // Manual interval & off
        assert_eq!(
            pace_decision(
                &PacePolicy {
                    mode: PaceMode::Manual,
                    min_interval_ms: 1000,
                    stale_ms: 300_000,
                },
                &[],
                10_000,
                9_500
            )
            .wait_ms,
            500
        );
        assert_eq!(
            pace_decision(
                &DEFAULT_PACE,
                &[snap(10_000, 100.0, Some(900_000))],
                10_000,
                9_999
            )
            .wait_ms,
            0
        );
    }

    #[test]
    fn publish_usage_pace_and_retry_allowed() {
        let dir = tempdir().unwrap();
        let cwd = dir.path();
        assert!(retry_allowed_at(cwd, "bash", 0, now_ms()));
        assert!(retry_allowed_at(cwd, "codex", 0, now_ms()));

        set_pace_policy(
            cwd,
            &PacePolicy {
                mode: PaceMode::Adaptive,
                min_interval_ms: 2000,
                stale_ms: 300_000,
            },
        )
        .unwrap();

        let reset_secs = (now_ms() + 60_000) / 1000;
        ingest_usage(
            cwd,
            "codex",
            json!({
                "type": "event_msg",
                "timestamp": chrono::Utc::now().to_rfc3339(),
                "payload": {
                    "type": "token_count",
                    "rate_limits": {
                        "primary": {"used_percent": 100, "resets_at": reset_secs}
                    }
                }
            }),
        )
        .unwrap();
        publish_usage_pace(cwd).unwrap();

        let now = now_ms();
        assert!(!retry_allowed_at(cwd, "codex", 5000, now));
        assert!(retry_allowed_at(cwd, "codex", 5000, now + 120_000));

        set_pace_policy(
            cwd,
            &PacePolicy {
                mode: PaceMode::Manual,
                min_interval_ms: 2000,
                stale_ms: 300_000,
            },
        )
        .unwrap();
        publish_usage_pace(cwd).unwrap();
        let after = now_ms();
        assert!(!retry_allowed_at(cwd, "codex", 500, after));
        assert!(retry_allowed_at(cwd, "codex", 2500, after));
    }
}
