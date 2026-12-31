//! `ay msgs`: what agents sent to each other, from the log in their directories.
//! (`cmdMsgs` in `ts/subcommands.ts`, `ts/messageLog.ts`.)

use super::js::{self, Js, JsObj};
use super::{
    callers, find_agent, hist, json_lines, pad_end, read_args, truncate, wants_help, write_stderr,
    write_stdout, ListOpts, Native, OnlyJs, Shape,
};
use chrono::{Local, TimeZone};
use std::fs;
use std::path::PathBuf;

const SHAPE: Shape = Shape {
    flags: &[
        "--in", "--out", "--json", "--all", "--latest", "--help", "-h",
    ],
    texts: &["--cwd"],
    counts: &["-n"],
};

const HELP: &str = "\
Usage: ay msgs [keyword] [--in|--out] [-n N] [--json]

Options:
      --in      Only received messages
      --out     Only sent messages
  -n            Show the last N messages (default 50)
      --json    Emit raw JSONL records
      --all     Include exited agents
      --latest  Use most recent match when multiple match
      --cwd     Restrict to agents under this dir
  -h, --help    Show help
";

pub fn msgs(args: &[String]) -> Native<i32> {
    let argv = read_args(args, &SHAPE)?;
    if wants_help(args) {
        write_stdout(HELP);
        return Ok(0);
    }
    // Of the agent that is named, else of the one that asks, or of a person.
    let agent = if let Some(keyword) = argv.words.first() {
        let opts = ListOpts {
            all: argv.has("--all"),
            active: false,
            latest: argv.has("--latest"),
            cwd_scope: argv.cwd_scope(),
        };
        match find_agent("msgs", Some(keyword), &opts)? {
            Ok(agent) => Some(agent.record),
            Err(code) => return Ok(code),
        }
    } else {
        let (declared, above) = callers()?;
        declared.or_else(above)
    };
    // `partyMatches`: by the id, which survives a restart, or by the pid.
    let is_owner = |party: Option<&Js>| {
        let Some(agent) = &agent else {
            return matches!(party, Some(Js::Null));
        };
        let of = |key| party.and_then(Js::as_obj).and_then(|it| it.get(key));
        match (agent.agent_id.as_deref(), of("agent_id")) {
            (Some(own), Some(id)) if !own.is_empty() && id.truthy() => id.as_str() == Some(own),
            _ => of("pid").and_then(Js::as_f64) == Some(f64::from(agent.pid)),
        }
    };

    let dir = match &agent {
        Some(agent) => PathBuf::from(&agent.cwd),
        None => std::env::current_dir().map_err(|_| OnlyJs)?,
    };
    let mut messages = Vec::new();
    for (way, party, not_asked) in [("out", "from", "--in"), ("in", "to", "--out")] {
        if argv.has(not_asked) {
            continue;
        }
        let log = dir.join(".agent-yes").join(format!("{way}box.jsonl"));
        for message in json_lines(&fs::read(log).unwrap_or_default())? {
            let Some(at) = message.get("at").and_then(Js::as_f64) else {
                continue;
            };
            if message.get("to").is_some_and(Js::truthy) && is_owner(message.get(party)) {
                messages.push((at, way, message));
            }
        }
    }
    messages.sort_by(|(a, ..), (b, ..)| a.total_cmp(b));
    let count = argv.count("-n").filter(|n| *n > 0).unwrap_or(50);
    let shown = messages.split_off(messages.len().saturating_sub(count));

    if shown.is_empty() && !argv.has("--json") {
        let of = match &agent {
            Some(agent) => format!("pid {} ({})", agent.pid, agent.cli),
            None => "this shell".to_string(),
        };
        write_stderr(&format!("no messages for {of}.\n"));
        return Ok(0);
    }
    let zone = (!argv.has("--json")).then(hist::local_zone).transpose()?;
    let mut out = String::new();
    for (at, way, message) in shown {
        out += &if let Some(zone) = &zone {
            // What others wrote does not steer this terminal.
            let line = format!("{}  {}", clock(zone, at)?, line(way, &message)?);
            line.replace(char::is_control, "")
        } else {
            let mut whole = JsObj::new().with("dir", way);
            whole.spread(message);
            // What JSON leaves as it is of the control characters.
            let mut json = String::new();
            for c in Js::Obj(whole).stringify().chars() {
                match c {
                    '\x7f'..='\u{9f}' => json += &format!("\\u{:04x}", u32::from(c)),
                    _ => json.push(c),
                }
            }
            json
        };
        out.push('\n');
    }
    write_stdout(&out);
    Ok(0)
}

/// `new Date(at).toLocaleTimeString()`, which is the American way in bun everywhere.
fn clock(zone: &Local, at: f64) -> Native<String> {
    if at.abs() > 8.64e15 {
        return Ok("Invalid Date".to_string());
    }
    let time = zone.timestamp_millis_opt(at as i64).single();
    Ok(time.ok_or(OnlyJs)?.format("%-I:%M:%S %p").to_string())
}

fn line(way: &str, message: &JsObj) -> Native<String> {
    let peer = match way {
        "out" => format!("→ {}", agent_name(message.get("to"))?),
        _ => format!("← {}", sender(message)?),
    };
    let more = |key| message.get(key).filter(|it| it.truthy());
    let mut line = pad_end(&peer, 20);
    if let Some(remote) = more("remote") {
        line += &format!(" (via {})", printed(Some(remote))?);
    }
    if message.get("submission").and_then(Js::as_str) == Some("queued") {
        line += " (QUEUED)";
    } else if let Some(Js::Bool(false)) = message.get("confirmed") {
        line += " (unconfirmed)";
    }
    line += "  ";
    if let Some(kind) = more("kind") {
        line += &format!("[{}] ", printed(Some(kind))?);
    }
    let body = message.get("body").and_then(Js::as_str).ok_or(OnlyJs)?;
    let mut words = String::new();
    for c in body.chars() {
        match js::is_space(c) {
            true if words.ends_with(' ') => {}
            true => words.push(' '),
            false => words.push(c),
        }
    }
    let words = words.replace(char::is_control, "");
    let words: Vec<u16> = words.encode_utf16().collect();
    Ok(line + &truncate(&words, 100))
}

/// `senderLabel`: a person only where that was recorded, not where nothing was.
fn sender(message: &JsObj) -> Native<String> {
    let said = |key| message.get(key).and_then(Js::as_str);
    if message.get("from").is_some_and(Js::truthy) {
        let how = match said("from_via") {
            Some("ancestry") => " (via process tree)",
            Some("env-uncorroborated") => " (UNCORROBORATED)",
            Some("env-unverified") => " (unverified)",
            _ => "",
        };
        return Ok(agent_name(message.get("from"))? + how);
    }
    if let Some(seen) = message.get("sender_observed").filter(|it| it.truthy()) {
        let seen = seen.as_obj().ok_or(OnlyJs)?;
        let of = |key| printed(seen.get(key));
        let (user, host, cwd, pid) = (of("user")?, of("host")?, of("cwd")?, of("pid")?);
        return Ok(format!("unattributed ({user}@{host}:{cwd}#{pid})"));
    }
    let name = match said("origin") {
        Some("shell") => "human",
        Some("wire") => "wire",
        Some("visitor") => "visitor",
        Some("wrapper") => "agent-yes",
        _ if said("kind") == Some("auto-retry") => "agent-yes",
        _ => "unattributed",
    };
    Ok(name.to_string())
}

/// `${party.cli} #${party.pid}`
fn agent_name(party: Option<&Js>) -> Native<String> {
    let party = party.and_then(Js::as_obj).ok_or(OnlyJs)?;
    let (cli, pid) = (printed(party.get("cli"))?, printed(party.get("pid"))?);
    Ok(format!("{cli} #{pid}"))
}

/// `${value}`
fn printed(value: Option<&Js>) -> Native<String> {
    match value {
        Some(Js::Str(text)) => Ok(text.clone()),
        Some(Js::Num(number)) => Ok(js::number(*number)),
        _ => Err(OnlyJs),
    }
}
