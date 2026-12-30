//! Native command for the manager's Codex Cloud relay. It never looks up
//! browser profiles, calls WebLM or loads a second command module.
use serde_json::{json, Value};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::{env, ffi::OsStr, process::Command};

const HELP: &str = "ay codex-cloud [-- TASK]
ay --profile=QUERY codex-cloud [-- TASK]
ay codex-cloud resume THREAD_ID
ay codex-cloud exec [--json] -- TASK
ay codex-cloud profiles [list | show QUERY | usage | --help]
ay codex-cloud ls [--json]
ay codex-cloud tail | status | attach RELAY_ID
ay codex-cloud send RELAY_ID MESSAGE

Launch uses the native Codex Cloud terminal. Listing and control use live local
relay IDs. A --profile after the CLI name selects a native Codex configuration.
Use -- before a literal task that begins with a command word.";

fn manager() -> Result<Command, &'static str> {
    let mut cmd = crate::own_env::own_env(Command::new(
        env::current_exe().map_err(|_| "cannot identify ay host")?,
    ));
    cmd.env("AGENT_YES_NO_UPDATE", "1");
    Ok(cmd)
}

fn relay_id(id: &str) -> bool {
    (12..=32).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_hexdigit())
}
fn label(s: &str) -> bool {
    (1..=48).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn select(records: &[Value]) -> Vec<Value> {
    records
        .iter()
        .filter(|r| {
            r["cli"] == "codex-cloud"
                && r["agent_id"].as_str().is_some_and(relay_id)
                && r["status"] != "exited"
                && r["state"] != "stopped"
                && r["pid"].as_u64().is_some_and(|n| n > 0)
        })
        .map(|r| {
            let status = r["state"]
                .as_str()
                .or(r["status"].as_str())
                .filter(|s| label(s))
                .unwrap_or("unknown");
            json!({
                "cli": "codex-cloud",
                "agent_id": r["agent_id"],
                "pid": r["pid"],
                "status": status,
                "profile": r["codex_profile"].as_str().filter(|s| label(s))
            })
        })
        .collect()
}
fn relays() -> Result<Vec<Value>, &'static str> {
    let out = manager()?
        .args(["ls", "codex-cloud", "--local", "--json"])
        .output()
        .map_err(|_| "unable to list local relays")?;
    if !out.status.success() {
        return Err("local relay listing failed");
    }
    let rows: Vec<Value> =
        serde_json::from_slice(&out.stdout).map_err(|_| "invalid relay listing")?;
    Ok(select(&rows))
}

pub(crate) fn run(args: &[&OsStr]) -> Result<(), &'static str> {
    let first = args.first().and_then(|s| s.to_str());
    let rest = args.get(1..).unwrap_or_default();
    let mut cmd = manager()?;
    match first {
        Some("--help" | "-h" | "help") => {
            println!("{HELP}");
            return Ok(());
        }
        Some("--version") => {
            println!("codex-cloud {}", env!("CARGO_PKG_VERSION"));
            return Ok(());
        }
        Some("ls" | "list") => {
            let as_json = rest.len() == 1 && rest[0] == "--json";
            if !rest.is_empty() && !as_json {
                return Err("use ls [--json]");
            }
            let rows = relays()?;
            if as_json {
                println!("{}", Value::Array(rows))
            } else if rows.is_empty() {
                println!("No active Codex Cloud relays")
            } else {
                for r in rows {
                    println!(
                        "{}  codex-cloud  {}  {}  pid {}",
                        r["agent_id"].as_str().unwrap_or_default(),
                        r["profile"].as_str().unwrap_or("current"),
                        r["status"].as_str().unwrap_or("unknown"),
                        r["pid"]
                    );
                }
            }
            return Ok(());
        }
        Some("profiles") => {
            cmd.args(["auth", "profiles", "codex"]).args(rest);
        }
        Some("tail" | "send" | "attach" | "status") => {
            let id = rest
                .first()
                .and_then(|s| s.to_str())
                .filter(|s| relay_id(s))
                .ok_or("use the full relay ID from ay codex-cloud ls")?;
            if relays()?.iter().filter(|r| r["agent_id"] == id).count() != 1 {
                return Err("expected one active Codex Cloud relay");
            }
            if first == Some("send") {
                if rest.len() != 2 || rest[1].is_empty() {
                    return Err("use send RELAY_ID MESSAGE");
                }
                cmd.args(["send", id, "--raw", "--"]).arg(rest[1]);
            } else {
                cmd.args(args);
            }
        }
        Some("--") if !rest.is_empty() => {
            // The manager scans for --version and runtime flags before parsing
            // an agent launch. Keep literal task words out of that scan.
            let mut prompt = std::ffi::OsString::from("--prompt=");
            for (i, word) in rest.iter().enumerate() {
                if i > 0 {
                    prompt.push(" ");
                }
                prompt.push(word);
            }
            cmd.arg("--cli=codex-cloud").arg(prompt);
        }
        _ => {
            // The explicit selector belongs to the manager, even when this module
            // is registered. Preserve the exact argument boundary and terminal.
            cmd.arg("--cli=codex-cloud").args(args);
        }
    }
    #[cfg(unix)]
    let _error = cmd.exec();
    #[cfg(not(unix))]
    if let Ok(status) = cmd.status() {
        std::process::exit(status.code().unwrap_or(1));
    }
    Err("could not start the ay host")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn listing_filters_stopped_agents_and_private_fields() {
        let r = json!({"cli":"codex-cloud","agent_id":"abcdef012345","pid":1234,"state":"idle","prompt":"private"});
        let mut rows = vec![r.clone()];
        for (field, value) in [
            ("cli", "codex"),
            ("cli", "other"),
            ("status", "exited"),
            ("state", "stopped"),
            ("agent_id", "1234"),
        ] {
            let mut bad = r.clone();
            bad[field] = json!(value);
            rows.push(bad)
        }
        let result = select(&rows);
        assert_eq!(result.len(), 1);
        assert!(result[0].get("prompt").is_none());
    }
}
