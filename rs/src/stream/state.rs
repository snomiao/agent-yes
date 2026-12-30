//! Stream session state & cumulative cost derivation from `<base>.events.jsonl`.
//!
//! Mirrors `ts/stream/state.ts` and `ts/stream/cost.ts` so Rust `ay ls`,
//! `ay status`, and `ayrs serve` report identical stream state, pending
//! permission/question prompts, and cumulative session cost.

use super::types::{AyEvent, PendingRequest};
use crate::pid_store::PidRecord;
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

const DEFAULT_TAIL_BYTES: u64 = 256 * 1024;
/// No event about the state in so much: it would take too long at every look.
const MOST_TAIL_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct StreamSnapshot {
    /// "active" | "idle" | "needs_input" | "stuck"
    pub state: String,
    pub question: Option<String>,
    pub cost_usd: Option<f64>,
    pub model: Option<String>,
    pub session_id: Option<String>,
    pub pending_req: Option<PendingRequest>,
}

/// Resolve the `.events.jsonl` path corresponding to a `PidRecord`.
pub fn event_file_for(log_file: Option<&str>, cwd: &str, pid: u32) -> PathBuf {
    if let Some(lf) = log_file {
        if let Some(base) = lf
            .strip_suffix(".raw.log")
            .or_else(|| lf.strip_suffix(".log"))
        {
            return PathBuf::from(format!("{base}.events.jsonl"));
        }
    }
    Path::new(cwd)
        .join(".agent-yes")
        .join(format!("{pid}.events.jsonl"))
}

/// Resolve the `.native.jsonl` path corresponding to a `PidRecord`.
pub fn native_file_for(log_file: Option<&str>, cwd: &str, pid: u32) -> PathBuf {
    if let Some(lf) = log_file {
        if let Some(base) = lf
            .strip_suffix(".raw.log")
            .or_else(|| lf.strip_suffix(".log"))
        {
            return PathBuf::from(format!("{base}.native.jsonl"));
        }
    }
    Path::new(cwd)
        .join(".agent-yes")
        .join(format!("{pid}.native.jsonl"))
}

/// Read recent committed `AyEvent`s from the tail of `.events.jsonl`.
/// Drops any incomplete trailing line without `\n`.
pub fn read_events(path: &Path, max_bytes: u64) -> Vec<AyEvent> {
    let Ok(mut file) = File::open(path) else {
        return Vec::new();
    };
    let Ok(meta) = file.metadata() else {
        return Vec::new();
    };
    let size = meta.len();
    if size == 0 {
        return Vec::new();
    }
    let offset = size.saturating_sub(max_bytes);
    if offset > 0 && file.seek(SeekFrom::Start(offset)).is_err() {
        return Vec::new();
    }
    let mut buf = Vec::with_capacity((size - offset) as usize);
    if file.read_to_end(&mut buf).is_err() {
        return Vec::new();
    }
    let mut text = String::from_utf8_lossy(&buf).into_owned();
    if offset > 0 {
        if let Some(nl) = text.find('\n') {
            text = text[nl + 1..].to_string();
        } else {
            return Vec::new();
        }
    }
    // Only process lines terminated by '\n'.
    let committed = match text.rfind('\n') {
        Some(idx) => &text[..idx],
        None => return Vec::new(),
    };
    let mut events = Vec::new();
    for line in committed.split('\n') {
        if line.is_empty() {
            continue;
        }
        if let Ok(ev) = serde_json::from_str::<AyEvent>(line) {
            events.push(ev);
        }
    }
    events
}

/// Fold a slice of `AyEvent`s into a live snapshot.
pub fn snapshot_from_events(events: &[AyEvent]) -> StreamSnapshot {
    let mut snap = StreamSnapshot {
        state: "active".into(),
        ..Default::default()
    };
    for ev in events {
        match ev {
            AyEvent::Session { session_id, model } => {
                snap.session_id = Some(session_id.clone());
                if model.is_some() {
                    snap.model = model.clone();
                }
            }
            AyEvent::TurnStart { .. }
            | AyEvent::Text { .. }
            | AyEvent::ToolCall { .. }
            | AyEvent::ToolResult { .. } => {
                snap.state = "active".into();
                snap.question = None;
                snap.pending_req = None;
            }
            AyEvent::NeedsInput {
                req_id,
                question,
                options,
            } => {
                snap.state = "needs_input".into();
                snap.question = Some(question.clone());
                snap.pending_req = Some(PendingRequest {
                    kind: "input".into(),
                    req_id: req_id.clone(),
                    prompt: question.clone(),
                    tool: None,
                    input: None,
                    options: options.clone().unwrap_or_default(),
                });
            }
            AyEvent::NeedsPermission {
                req_id,
                tool,
                input,
                options,
            } => {
                snap.state = "needs_input".into();
                let desc = format!(
                    "{tool}: {}",
                    serde_json::to_string(input).unwrap_or_default()
                );
                snap.question = Some(desc.clone());
                snap.pending_req = Some(PendingRequest {
                    kind: "permission".into(),
                    req_id: req_id.clone(),
                    prompt: desc,
                    tool: Some(tool.clone()),
                    input: Some(input.clone()),
                    options: options.clone(),
                });
            }
            AyEvent::TurnEnd { cost_usd, .. } => {
                snap.state = "idle".into();
                snap.question = None;
                snap.pending_req = None;
                if cost_usd.is_some() {
                    snap.cost_usd = *cost_usd;
                }
            }
            AyEvent::Error { message, .. } => {
                snap.state = "stuck".into();
                snap.question = Some(message.clone());
                snap.pending_req = None;
            }
            AyEvent::User { .. } | AyEvent::Meta { .. } => {}
        }
    }
    snap
}

/// Whether an event says what the agent does now.
fn says_state(event: &AyEvent) -> bool {
    !matches!(
        event,
        AyEvent::Session { .. } | AyEvent::User { .. } | AyEvent::Meta { .. }
    )
}

/// The events at the end of the file, from the last one that says what the
/// agent does at the latest. That one can be longer than the usual window, or
/// have any number of queued messages after it.
fn latest_events(path: &Path) -> Vec<AyEvent> {
    let most = std::fs::metadata(path).map_or(0, |m| m.len().min(MOST_TAIL_BYTES));
    let mut window = DEFAULT_TAIL_BYTES;
    loop {
        let events = read_events(path, window);
        if window >= most || events.iter().any(says_state) {
            return events;
        }
        window *= 4;
    }
}

/// Read the latest stream snapshot for a `PidRecord`, falling back to a full
/// cost scan if the tail window had no `turn_end.costUsd`.
pub fn read_stream_snapshot(record: &PidRecord) -> StreamSnapshot {
    let path = event_file_for(record.log_file.as_deref(), &record.cwd, record.pid);
    let events = latest_events(&path);
    let mut snap = snapshot_from_events(&events);
    if snap.cost_usd.is_none() {
        snap.cost_usd = scan_latest_cost(&path);
    }
    snap
}

/// Scan `.events.jsonl` in bounded chunks for the latest reported `costUsd`
/// when the 256 KiB tail window did not contain a `turn_end` event.
fn scan_latest_cost(path: &Path) -> Option<f64> {
    let Ok(file) = File::open(path) else {
        return None;
    };
    let reader = std::io::BufReader::new(file);
    use std::io::BufRead;
    let mut latest = None;
    for line in reader.lines().map_while(Result::ok) {
        if !line.contains("\"costUsd\"") {
            continue;
        }
        if let Ok(AyEvent::TurnEnd {
            cost_usd: Some(c), ..
        }) = serde_json::from_str::<AyEvent>(&line)
        {
            latest = Some(c);
        }
    }
    latest
}

/// Check whether a `PidRecord` is a stream session (either explicitly marked
/// `mode: "stream"` or having a fresh `.events.jsonl` sidecar).
pub fn is_stream_record(record: &PidRecord) -> bool {
    if record.mode.as_deref() == Some("stream") {
        return true;
    }
    let path = event_file_for(record.log_file.as_deref(), &record.cwd, record.pid);
    if let Ok(meta) = std::fs::metadata(&path) {
        if let Ok(mtime) = meta.modified() {
            let mtime_ms = mtime
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            return mtime_ms >= record.started_at - 1000;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `ay send --answer` takes the request from here.
    #[test]
    fn a_question_of_any_length_is_found_whatever_was_queued_after_it() {
        let dir = tempfile::tempdir().unwrap();
        let record: PidRecord = serde_json::from_value(serde_json::json!({
            "pid": 1111, "cli": "claude", "cwd": "/repo/alpha", "status": "active",
            "started_at": 0, "log_file": dir.path().join("1111.raw.log"),
        }))
        .unwrap();
        let line = |event: serde_json::Value| format!("{event}\n");
        let ask = |command: &str| {
            line(serde_json::json!({
                "type": "needs_permission", "reqId": "req-one", "tool": "Bash",
                "input": { "command": command }, "options": [],
            }))
        };
        let long = "x".repeat(300 * 1024);
        let queued = line(serde_json::json!({ "type": "user", "id": "queued", "text": long }));
        let events = dir.path().join("1111.events.jsonl");
        for (command, after) in [(&*long, 0), ("ls", 5)] {
            std::fs::write(&events, ask(command) + &queued.repeat(after)).unwrap();
            let snap = read_stream_snapshot(&record);
            assert_eq!(snap.state, "needs_input");
            assert_eq!(snap.pending_req.unwrap().req_id, "req-one");
            let question = format!("Bash: {{\"command\":\"{command}\"}}");
            assert!(snap.question == Some(question));
        }
        // None, or too far back.
        for before in [String::new(), ask("ls")] {
            std::fs::write(&events, before + &queued.repeat(60)).unwrap();
            assert_eq!(read_stream_snapshot(&record).state, "active");
        }
    }
}
