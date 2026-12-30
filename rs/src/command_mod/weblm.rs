// Local read-only WebLM worker. Only the selected assistant reply or session
// summaries cross the browser boundary. Never forward raw browser diagnostics.
use super::{own_env, unix};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    env,
    ffi::OsString,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use tempfile::NamedTempFile;

type Result<T> = std::result::Result<T, &'static str>;
pub(super) const READER: &str = include_str!("reader.js");
const HELP: &str = "Experimental read-only WebLM module
RECHROME_PROFILE=PROFILE ay weblm claude tail SESSION_ID --json
RECHROME_PROFILE=PROFILE ay weblm claude ls --json
Read existing Claude Code Cloud sessions only (session_... or cse_...).";
const MAX: usize = 2 * 1024 * 1024;

fn valid_id(id: &str) -> bool {
    let Some(rest) = id
        .strip_prefix("session_")
        .or_else(|| id.strip_prefix("cse_"))
    else {
        return false;
    };
    (1..=128).contains(&rest.len())
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        && rest.as_bytes()[0].is_ascii_alphanumeric()
}

fn selected_profile(raw: &str) -> Result<&str> {
    if matches!(raw, "" | "." | "..")
        || raw.len() > 200
        || raw.trim() != raw
        || raw.starts_with('-')
        || raw.chars().any(|c| c.is_control() || "/\\:?#*".contains(c))
    {
        return Err("profile_required");
    }
    Ok(raw)
}

fn parse<'a>(args: &[&'a str]) -> Result<Option<&'a str>> {
    let args = args.strip_suffix(&["--json"]).unwrap_or(args);
    match args {
        ["claude", "ls"] => Ok(None),
        ["claude", "tail", id] if valid_id(id) => Ok(Some(id)),
        ["claude", "tail", _] => Err("invalid_session_id"),
        _ => Err("usage"),
    }
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "snake_case")]
enum Status {
    Working,
    Idle,
    NeedsInput,
    Unknown,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Session {
    id: String,
    title: String,
    status: Status,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply {
    ok: bool,
    id: String,
    status: Status,
    text: String,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Listing {
    ok: bool,
    sessions: Vec<Session>,
}

fn decode(output: &[u8], expected: Option<&str>) -> Result<Value> {
    let mut result: Value = serde_json::from_slice(output).map_err(|_| "invalid_receipt")?;
    if result["isError"] == true || !result["error"].is_null() {
        return Err("browser_failed");
    }
    result = result.get_mut("result").ok_or("invalid_receipt")?.take();
    for _ in 0..2 {
        let Some(s) = result.as_str() else { break };
        result = serde_json::from_str(s).map_err(|_| "invalid_receipt")?;
    }
    if result["ok"] == false {
        return Err(match result["error"].as_str() {
            Some("login") => "login",
            Some("not_found") => "not_found",
            Some("ambiguous_tab") => "ambiguous_tab",
            Some("wrong_session") => "wrong_session",
            Some("no_reply") => "no_reply",
            Some("ambiguous_reply") => "ambiguous_reply",
            Some("conflicting_sessions") => "conflicting_sessions",
            Some("not_ready") => "not_ready",
            Some("navigation_failed") => "navigation_failed",
            Some("too_large") => "too_large",
            _ => "browser_failed",
        });
    }
    if let Some(id) = expected {
        let r: Reply = serde_json::from_value(result).map_err(|_| "invalid_receipt")?;
        if !r.ok || r.id != id {
            return Err("wrong_session");
        }
        if r.text.trim().is_empty() {
            return Err("no_reply");
        }
        Ok(json!(r))
    } else {
        let l: Listing = serde_json::from_value(result).map_err(|_| "invalid_receipt")?;
        let mut ids = HashSet::new();
        if !l.ok
            || l.sessions
                .iter()
                .any(|s| !valid_id(&s.id) || s.title.trim().is_empty() || !ids.insert(&s.id))
        {
            return Err("invalid_receipt");
        }
        Ok(json!(l))
    }
}

struct Browser<'a> {
    binary: PathBuf,
    home: &'a Path,
    profile: &'a str,
    key: String,
}
impl Browser<'_> {
    fn run(&self, args: &[&str], capture: bool) -> Result<Vec<u8>> {
        let mut child = own_env::own_env(&mut Command::new(&self.binary))
            .current_dir(self.home)
            .env_remove("RECHROME_URL")
            .env_remove("RECH_ON")
            .env_remove("PLAYWRIGHT_MCP_PROFILE_DIRECTORY")
            .env("RECHROME_UPDATES", "off")
            .env("RECH_IDENTITY", "cwd")
            .args(["--on", "here", "--profile", self.profile, &self.key])
            .args(args)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(if capture {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .spawn()
            .map_err(|_| "rech_unavailable")?;
        let reader = child.stdout.take().map(|out| {
            thread::spawn(move || {
                let mut data = vec![];
                out.take((MAX + 1) as u64)
                    .read_to_end(&mut data)
                    .map(|_| data)
            })
        });
        let end = Instant::now() + Duration::from_secs(72);
        loop {
            if let Some(status) = child.try_wait().map_err(|_| "browser_failed")? {
                if !status.success() {
                    return Err("browser_failed");
                }
                break;
            }
            if Instant::now() >= end {
                let _ = child.kill();
                let _ = child.wait();
                return Err("browser_timeout");
            }
            thread::sleep(Duration::from_millis(40));
        }
        let Some(reader) = reader else {
            return Ok(vec![]);
        };
        while !reader.is_finished() {
            if Instant::now() >= end {
                return Err("browser_timeout");
            }
            thread::sleep(Duration::from_millis(20));
        }
        let bytes = reader
            .join()
            .map_err(|_| "invalid_receipt")?
            .map_err(|_| "invalid_receipt")?;
        if bytes.len() > MAX {
            return Err("too_large");
        }
        Ok(bytes)
    }
}

fn read_cloud(home: &Path, script: &str, args: &[&str]) -> Result<Value> {
    let id = parse(args)?;
    let requested = own_env::own_var("RECHROME_PROFILE")
        .and_then(|p| p.into_string().ok())
        .ok_or("profile_required")?;
    let profile = selected_profile(&requested)?;
    let path = own_env::own_var("PATH").ok_or("rech_unavailable")?;
    let binary = env::split_paths(&own_env::own_path(&path))
        .filter(|dir| dir.is_absolute())
        .map(|d| d.join("rech"))
        .find(|p| p.is_file())
        .ok_or("rech_unavailable")?;
    let digest = hex::encode(Sha256::digest(format!("{profile}\0{}", id.unwrap_or(""))));
    let key = format!("weblm-claude-{}", &digest[..20]);
    let lock = unix::open(&home.join(format!("{key}.lock")), true).map_err(|_| "lock_error")?;
    lock.try_lock().map_err(|_| "read_in_progress")?;
    let browser = Browser {
        binary,
        home,
        profile,
        key: format!("-s={key}"),
    };
    // No URL on open. A URL here can replace the active page in a reused tab.
    browser.run(&["open", "--bg"], false)?;
    let mut file = NamedTempFile::new_in(home).map_err(|_| "script_unavailable")?;
    let source = script.replacen("__SESSION__", &json!(id).to_string(), 1);
    file.write_all(source.as_bytes())
        .and_then(|_| file.flush())
        .map_err(|_| "script_unavailable")?;
    let filename = file.path().to_str().ok_or("script_unavailable")?;
    let bytes = browser.run(
        &[
            "run-code",
            "--filename",
            filename,
            "--wait",
            "none",
            "--json",
        ],
        true,
    )?;
    decode(&bytes, id)
}

pub(super) fn run(home: &Path, file: std::fs::File, args: &[OsString]) -> anyhow::Result<i32> {
    let mut source = String::new();
    file.take(1024 * 1024 + 1).read_to_string(&mut source)?;
    anyhow::ensure!(source.len() <= 1024 * 1024, "oversized WebLM reader");
    let (_, program) = source
        .split_once("export default ")
        .ok_or_else(|| anyhow::anyhow!("invalid WebLM reader, use ay mod update weblm"))?;
    anyhow::ensure!(
        program.matches("__SESSION__").count() == 1,
        "invalid WebLM reader"
    );
    let script = program.trim_end().trim_end_matches(';');
    let words = args
        .iter()
        .map(|arg| arg.to_str())
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| anyhow::anyhow!("WebLM expects UTF-8 arguments"))?;
    let args = words.as_slice();
    match args {
        ["--version"] => {
            println!("weblm experimental (ay {})", env!("CARGO_PKG_VERSION"));
            return Ok(0);
        }
        [] | ["--help" | "help"] | ["claude"] | ["claude", "--help" | "help"] => {
            println!("{HELP}");
            return Ok(0);
        }
        _ => (),
    }
    Ok(match read_cloud(home, script, args) {
        Ok(value) => {
            println!("{value}");
            0
        }
        Err(error) => {
            println!("{}", json!({"ok":false,"error":error}));
            2
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn arguments() {
        for id in ["session_01Foo", "cse_2-b_a"] {
            assert_eq!(parse(&["claude", "tail", id, "--json"]), Ok(Some(id)));
        }
        assert_eq!(parse(&["claude", "ls", "--json"]), Ok(None));
        for id in [
            "session_",
            "cse_../",
            "session_0/something",
            "session_A#x",
            "session_A?x=1",
            "session_é",
            "Session_1",
            "--all",
            "https://claude.ai/code/session_A",
        ] {
            assert!(parse(&["claude", "tail", id]).is_err());
        }
        for p in ["", ".", "..", " --help", "--on", "x:y", "name\n", "../../a"] {
            assert!(selected_profile(p).is_err());
        }
        assert!(selected_profile("Profile 1").is_ok());
        assert!(parse(&["claude", "send", "session_A"]).is_err());
    }
    #[test]
    fn exact_receipt() {
        let good = json!({"ok":true,"id":"cse_A","status":"needs_input","text":"a\nb"});
        for raw in [
            good.clone(),
            json!(good.to_string()),
            json!(json!(good.to_string()).to_string()),
        ] {
            let body = json!({"result":raw}).to_string();
            assert_eq!(decode(body.as_bytes(), Some("cse_A")), Ok(good.clone()));
            assert_eq!(decode(body.as_bytes(), Some("cse_a")), Err("wrong_session"));
        }
    }
    #[test]
    fn reject_extra_or_unknown() {
        for bad in [
            json!({"ok":true,"id":"cse_A","status":"other","text":"content"}),
            json!({"ok":true,"id":"cse_A","status":"idle","text":"content","debug":"hidden"}),
            json!({"ok":false,"error":"private browser message"}),
        ] {
            let response = json!({"result":bad}).to_string();
            assert!(decode(response.as_bytes(), Some("cse_A")).is_err());
        }
    }
}
