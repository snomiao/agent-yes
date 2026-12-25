//! Stream-session `ay send`, interrupt, and permission/question answer helpers.
//!
//! Writes structured NDJSON envelopes into the target agent's FIFO and, for
//! receipt-capable protocols (Claude `--replay-user-messages`), waits for the
//! echoed `user` UUID in `<base>.events.jsonl`. Never retries on timeout.

use super::parser::NdjsonParser;
use super::state::event_file_for;
use super::types::{AyEvent, StreamProtocol};
use crate::pid_store::PidRecord;
use serde_json::json;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::time::{Duration, Instant};
use uuid::Uuid;

const MAX_STREAM_MESSAGE_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone)]
pub struct StreamSendRequest {
    pub text: Option<String>,
    pub interrupt: bool,
    pub steer: bool,
    pub answer: Option<(String, String)>, // (req_id, choice)
    pub timeout_ms: u64,
    pub wait_receipt: bool,
}

impl Default for StreamSendRequest {
    fn default() -> Self {
        Self {
            text: None,
            interrupt: false,
            steer: false,
            answer: None,
            timeout_ms: 30_000,
            wait_receipt: true,
        }
    }
}

/// Write a raw byte payload atomically to the target FIFO.
pub fn write_fifo_payload(fifo_path: &str, payload: &[u8]) -> Result<(), String> {
    if payload.len() > MAX_STREAM_MESSAGE_BYTES {
        return Err("ay send: stream message exceeds 1 MiB".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(fifo_path)
            .map_err(|e| format!("cannot open stream FIFO {fifo_path}: {e}"))?;
        f.write_all(payload)
            .map_err(|e| format!("failed to write stream FIFO {fifo_path}: {e}"))?;
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .open(fifo_path)
            .map_err(|e| format!("cannot open stream pipe {fifo_path}: {e}"))?;
        f.write_all(payload)
            .map_err(|e| format!("failed to write stream pipe {fifo_path}: {e}"))?;
        Ok(())
    }
}

/// Build the FIFO payload for a stream send / interrupt / answer request.
/// Returns `(optional_receipt_id, wire_payload)`.
pub fn build_fifo_payload(
    record: &PidRecord,
    req: &StreamSendRequest,
) -> Result<(Option<String>, String), String> {
    let protocol = StreamProtocol::from_cli_hint(&record.cli);
    let mut payload = String::new();
    let mut receipt_id: Option<String> = None;

    if let Some((ref req_id, ref choice)) = req.answer {
        payload.push_str(&format!(
            "{}\n",
            json!({
                "type": "ay_answer",
                "reqId": req_id,
                "choice": choice,
            })
        ));
    }

    if req.interrupt {
        match protocol {
            StreamProtocol::Claude => {
                payload.push_str(&NdjsonParser::encode_interrupt(protocol).unwrap_or_default());
            }
            _ => payload.push_str(&format!("{}\n", json!({ "type": "ay_interrupt" }))),
        }
    }

    if let Some(ref text) = req.text {
        if !text.is_empty() {
            let id = Uuid::new_v4().to_string();
            // The runner reads one envelope for every harness and re-encodes it to the
            // child's native wire format, so never send the harness's own format here.
            if req.steer {
                payload.push_str(&format!(
                    "{}\n",
                    json!({
                        "type": "user",
                        "uuid": id,
                        "steer": true,
                        "message": { "role": "user", "content": text },
                    })
                ));
                if matches!(protocol, StreamProtocol::Claude) {
                    receipt_id = Some(id);
                }
            } else {
                let (msg_id, wire) =
                    NdjsonParser::encode_user_message(StreamProtocol::Claude, text, Some(&id));
                payload.push_str(&wire);
                if matches!(protocol, StreamProtocol::Claude) {
                    receipt_id = Some(msg_id);
                }
            }
        }
    }

    if payload.is_empty() {
        return Err("ay send: empty stream payload".into());
    }
    if payload.len() > MAX_STREAM_MESSAGE_BYTES {
        return Err("ay send: stream message exceeds 1 MiB".into());
    }
    Ok((receipt_id, payload))
}

/// Send a message / interrupt / permission answer to a running stream session.
/// Returns the message UUID (when a user message was sent) once confirmed.
pub fn send_stream_blocking(
    record: &PidRecord,
    req: &StreamSendRequest,
) -> Result<Option<String>, String> {
    let fifo = record
        .fifo_file
        .as_deref()
        .ok_or_else(|| format!("ay send: pid {} has no writable stream FIFO", record.pid))?;
    let (receipt_id, payload) = build_fifo_payload(record, req)?;

    let events_path = event_file_for(record.log_file.as_deref(), &record.cwd, record.pid);
    let start_offset = std::fs::metadata(&events_path)
        .map(|m| m.len())
        .unwrap_or(0);

    write_fifo_payload(fifo, payload.as_bytes())?;
    // Meaningful input: stamp the shared marker so idle clocks agree.
    crate::fifo::touch_input_activity(record.pid);

    if !req.wait_receipt {
        return Ok(receipt_id);
    }
    let Some(expected_id) = receipt_id else {
        return Ok(None);
    };

    wait_for_user_receipt(&events_path, start_offset, &expected_id, req.timeout_ms)?;
    Ok(Some(expected_id))
}

/// Tail `<base>.events.jsonl` from `start_offset` until `{ "type": "user", "id": expected_id }`.
pub fn wait_for_user_receipt(
    events_path: &std::path::Path,
    mut offset: u64,
    expected_id: &str,
    timeout_ms: u64,
) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut pending = String::new();
    while Instant::now() < deadline {
        if let Ok(mut file) = File::open(events_path) {
            if let Ok(meta) = file.metadata() {
                let size = meta.len();
                if size < offset {
                    return Err(
                        "ay send: stream event log was truncated; delivery is unknown, do not resend automatically"
                            .into(),
                    );
                }
                if size > offset && file.seek(SeekFrom::Start(offset)).is_ok() {
                    let to_read = (size - offset).min(256 * 1024) as usize;
                    let mut buf = vec![0u8; to_read];
                    if let Ok(n) = file.read(&mut buf) {
                        offset += n as u64;
                        pending.push_str(&String::from_utf8_lossy(&buf[..n]));
                        while let Some(nl) = pending.find('\n') {
                            let line = pending[..nl].to_string();
                            pending.drain(..=nl);
                            if let Ok(AyEvent::User { id, .. }) =
                                serde_json::from_str::<AyEvent>(&line)
                            {
                                if id == expected_id {
                                    return Ok(());
                                }
                            }
                        }
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    Err(format!(
        "ay send: no replay receipt for {expected_id}; delivery is unknown, do not resend automatically"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every harness gets the envelopes the stream runner's FIFO loop accepts.
    #[test]
    fn fifo_payload_uses_runner_envelopes_for_every_harness() {
        for cli in ["claude", "codex", "pi", "agy"] {
            let record: PidRecord = serde_json::from_value(json!({
                "pid": 1111, "cli": cli, "prompt": null, "cwd": "/repo/alpha",
                "log_file": null, "fifo_file": null, "status": "active",
                "exit_code": null, "exit_reason": null, "started_at": 0, "updated_at": 0,
            }))
            .unwrap();
            let req = StreamSendRequest {
                text: Some("hello".into()),
                interrupt: true,
                steer: true,
                answer: None,
                timeout_ms: 0,
                wait_receipt: false,
            };
            let (receipt, payload) = build_fifo_payload(&record, &req).unwrap();
            let lines: Vec<serde_json::Value> = payload
                .lines()
                .map(|l| serde_json::from_str(l).unwrap())
                .collect();
            let interrupt = if cli == "claude" {
                "control_request"
            } else {
                "ay_interrupt"
            };
            assert_eq!(lines[0]["type"], interrupt, "{cli}");
            assert_eq!(lines[1]["type"], "user", "{cli}");
            assert_eq!(lines[1]["steer"], true, "{cli}");
            assert_eq!(lines[1]["message"]["content"], "hello", "{cli}");
            // Only Claude replays the message as a receipt.
            assert_eq!(receipt.is_some(), cli == "claude", "{cli}");
        }
    }
}
