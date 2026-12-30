//! Native `ay usage [show|watch|ingest|pace|wait]` CLI command handler.

use std::io::{Read, Write};
use std::path::PathBuf;
use std::time::Duration;

use anyhow::{anyhow, Result};
use chrono::{DateTime, Utc};

use super::pace::{
    publish_usage_pace, read_pace_policy, set_pace_policy, wait_for_usage_pace, PaceMode,
    PacePolicy,
};
use super::store::{
    collect_usage, collect_usage_in, default_home, ingest_usage, now_ms, resolve_path,
    CollectorCache, UsageSnapshot,
};
use super::PROVIDERS;
use crate::cli_read::{write_stderr, Out};

const HELP_TEXT: &str = "\
Usage: ay usage [show|watch|ingest <provider>|pace <adaptive|manual|off>|wait <provider>] [options]
Passive workspace usage cache and admission pacing; never changes in-flight generation.

Options:
      --cwd <dir>              Workspace directory (default: current directory)
      --json                   Output raw JSON snapshots
      --refresh                Force collection before displaying
      --min-interval-ms <ms>   Minimum interval between admissions (for pace)
      --stale-ms <ms>          Quota staleness threshold in ms (for pace)
      --interval <ms>          Poll interval in ms (for watch, default: 30000)
  -h, --help                   Show help
";

#[derive(Debug, Default)]
struct UsageCliArgs {
    help: bool,
    cwd: Option<String>,
    json: bool,
    quiet: bool,
    refresh: bool,
    parent: Option<i64>,
    interval_ms: Option<u64>,
    min_interval_ms: Option<u64>,
    stale_ms: Option<u64>,
    positionals: Vec<String>,
}

fn parse_usage_args(args: &[String]) -> Result<UsageCliArgs> {
    let mut out = UsageCliArgs::default();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        match arg.as_str() {
            "-h" | "--help" => {
                out.help = true;
                i += 1;
            }
            "--json" => {
                out.json = true;
                i += 1;
            }
            "--quiet" => {
                out.quiet = true;
                i += 1;
            }
            "--refresh" => {
                out.refresh = true;
                i += 1;
            }
            "--cwd" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| anyhow!("Missing value for --cwd"))?;
                out.cwd = Some(val.clone());
                i += 2;
            }
            "--parent" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| anyhow!("Invalid monitor parent PID"))?;
                let pid = val
                    .parse::<i64>()
                    .map_err(|_| anyhow!("Invalid monitor parent PID"))?;
                out.parent = Some(pid);
                i += 2;
            }
            "--interval" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| anyhow!("Missing value for --interval"))?;
                let ms = val
                    .parse::<u64>()
                    .map_err(|_| anyhow!("Invalid --interval value: {val}"))?;
                out.interval_ms = Some(ms);
                i += 2;
            }
            "--min-interval-ms" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| anyhow!("Missing value for --min-interval-ms"))?;
                let ms = val
                    .parse::<u64>()
                    .map_err(|_| anyhow!("Invalid usage pacing policy"))?;
                out.min_interval_ms = Some(ms);
                i += 2;
            }
            "--stale-ms" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| anyhow!("Missing value for --stale-ms"))?;
                let ms = val
                    .parse::<u64>()
                    .map_err(|_| anyhow!("Invalid usage pacing policy"))?;
                out.stale_ms = Some(ms);
                i += 2;
            }
            _ if arg.starts_with("--cwd=") => {
                out.cwd = Some(arg["--cwd=".len()..].to_string());
                i += 1;
            }
            _ if arg.starts_with("--parent=") => {
                let val = &arg["--parent=".len()..];
                let pid = val
                    .parse::<i64>()
                    .map_err(|_| anyhow!("Invalid monitor parent PID"))?;
                out.parent = Some(pid);
                i += 1;
            }
            _ if arg.starts_with("--interval=") => {
                let val = &arg["--interval=".len()..];
                let ms = val
                    .parse::<u64>()
                    .map_err(|_| anyhow!("Invalid --interval value: {val}"))?;
                out.interval_ms = Some(ms);
                i += 1;
            }
            _ if arg.starts_with("--min-interval-ms=") => {
                let val = &arg["--min-interval-ms=".len()..];
                let ms = val
                    .parse::<u64>()
                    .map_err(|_| anyhow!("Invalid usage pacing policy"))?;
                out.min_interval_ms = Some(ms);
                i += 1;
            }
            _ if arg.starts_with("--stale-ms=") => {
                let val = &arg["--stale-ms=".len()..];
                let ms = val
                    .parse::<u64>()
                    .map_err(|_| anyhow!("Invalid usage pacing policy"))?;
                out.stale_ms = Some(ms);
                i += 1;
            }
            _ if arg.starts_with('-') => {
                return Err(anyhow!("Unknown argument: {arg}"));
            }
            _ => {
                out.positionals.push(arg.clone());
                i += 1;
            }
        }
    }
    Ok(out)
}

fn parent_alive(pid: Option<i64>) -> bool {
    let Some(pid) = pid else {
        return true;
    };
    #[cfg(unix)]
    {
        let Ok(p) = libc::pid_t::try_from(pid) else {
            return false;
        };
        if p <= 0 {
            return false;
        }
        // SAFETY: signal 0 checks process existence without delivering a signal.
        if unsafe { libc::kill(p, 0) } == 0 {
            return true;
        }
        std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        true
    }
}

fn format_iso(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_else(|| ms.to_string())
}

fn print_snapshots(snapshots: &[UsageSnapshot], json: bool, stale_ms: u64) -> Result<()> {
    if json {
        writeln!(Out, "{}", serde_json::to_string_pretty(snapshots)?)?;
        return Ok(());
    }
    if snapshots.is_empty() {
        writeln!(Out, "No usage observations for this workspace yet.")?;
        return Ok(());
    }
    let now = now_ms();
    let stale_i64 = stale_ms as i64;
    for s in snapshots {
        let tokens_str = s
            .tokens
            .as_ref()
            .map(|t| t.total.to_string())
            .unwrap_or_else(|| "unknown".to_string());
        let partial_str = if s.partial { " (partial)" } else { "" };
        let quota_str = if s.quotas.is_empty() {
            "unknown".to_string()
        } else {
            s.quotas
                .iter()
                .map(|q| {
                    let stale = if now - q.observed_at > stale_i64 {
                        " (stale)"
                    } else {
                        ""
                    };
                    format!("{} {:.1}% used{}", q.name, q.used_percent, stale)
                })
                .collect::<Vec<_>>()
                .join(", ")
        };
        writeln!(
            Out,
            "{} {}: tokens={}{}; quota={}; observed={}",
            s.provider,
            s.session_id,
            tokens_str,
            partial_str,
            quota_str,
            format_iso(s.observed_at)
        )?;
    }
    Ok(())
}

pub fn run_usage(args: &[String]) -> i32 {
    match run_usage_inner(args) {
        Ok(code) => code,
        // Whoever read it has seen enough.
        Err(err) if is_broken_pipe(&err) => 0,
        Err(err) => {
            write_stderr(&format!("ay usage: {err}\n"));
            1
        }
    }
}

fn is_broken_pipe(err: &anyhow::Error) -> bool {
    let error = err.downcast_ref::<std::io::Error>();
    error.is_some_and(|error| error.kind() == std::io::ErrorKind::BrokenPipe)
}

fn run_usage_inner(args: &[String]) -> Result<i32> {
    let parsed = parse_usage_args(args)?;
    if parsed.help {
        write!(Out, "{HELP_TEXT}")?;
        return Ok(0);
    }
    let cwd = match &parsed.cwd {
        Some(c) => resolve_path(&PathBuf::from(c)),
        None => std::env::current_dir()?,
    };
    let verb = parsed
        .positionals
        .first()
        .map(String::as_str)
        .unwrap_or("show");
    let second = parsed.positionals.get(1).map(String::as_str).unwrap_or("");

    if verb == "pace" {
        if second.is_empty() {
            let policy = read_pace_policy(&cwd)?;
            writeln!(Out, "{}", serde_json::to_string_pretty(&policy)?)?;
            return Ok(0);
        }
        let current = read_pace_policy(&cwd)?;
        let next = PacePolicy {
            mode: PaceMode::parse(second)?,
            min_interval_ms: parsed.min_interval_ms.unwrap_or(current.min_interval_ms),
            stale_ms: parsed.stale_ms.unwrap_or(current.stale_ms),
        };
        set_pace_policy(&cwd, &next)?;
        publish_usage_pace(&cwd)?;
        let saved = read_pace_policy(&cwd)?;
        writeln!(Out, "{}", serde_json::to_string_pretty(&saved)?)?;
        return Ok(0);
    }

    if verb == "ingest" || verb == "wait" {
        if !PROVIDERS.contains(&second) {
            return Err(anyhow!("Provider must be claude, codex, or gemini"));
        }
        if verb == "wait" {
            let policy = read_pace_policy(&cwd)?;
            if policy.mode == PaceMode::Off {
                return Ok(0);
            }
            let _ = collect_usage(&cwd)?;
            publish_usage_pace(&cwd)?;
            wait_for_usage_pace(&cwd, second)?;
            return Ok(0);
        }
        // ingest: read stdin up to 1 MiB
        let mut buf = Vec::new();
        let mut stdin = std::io::stdin().take(1_048_577);
        stdin.read_to_end(&mut buf)?;
        if buf.len() > 1_048_576 {
            return Err(anyhow!("Usage input exceeds 1 MiB"));
        }
        let value: serde_json::Value = serde_json::from_slice(&buf)?;
        let result = ingest_usage(&cwd, second, value)?;
        publish_usage_pace(&cwd)?;
        if !parsed.quiet {
            writeln!(Out, "{}", serde_json::to_string_pretty(&result)?)?;
        }
        return Ok(0);
    }

    if verb != "show" && verb != "watch" {
        return Err(anyhow!("Unknown usage action: {verb}"));
    }
    if let Some(pid) = parsed.parent {
        if pid <= 0 {
            return Err(anyhow!("Invalid monitor parent PID"));
        }
    }

    let home = default_home();
    let mut cache =
        CollectorCache::load(&super::store::usage_dir(&cwd).join("collector-index.json"));
    let interval_ms = parsed.interval_ms.unwrap_or(30_000).max(1_000);

    loop {
        let snapshots = collect_usage_in(&cwd, &home, Some(&mut cache))?;
        publish_usage_pace(&cwd)?;
        if !parsed.quiet {
            let policy = read_pace_policy(&cwd)?;
            print_snapshots(&snapshots, parsed.json, policy.stale_ms)?;
        }
        if verb != "watch" || !parent_alive(parsed.parent) {
            return Ok(0);
        }
        let steps = (interval_ms / 1_000).max(1);
        for _ in 0..steps {
            std::thread::sleep(Duration::from_secs(1));
            if !parent_alive(parsed.parent) {
                let _ = collect_usage_in(&cwd, &home, Some(&mut cache));
                return Ok(0);
            }
        }
    }
}
