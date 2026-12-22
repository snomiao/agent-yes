//! End-to-end integration tests for Rust-first NDJSON stream mode:
//! 1. Pipe-backed `run_stream` with Claude-style bidirectional NDJSON,
//!    receipt-confirmed `send_stream_blocking`, permission `ay_answer`, and
//!    `.events.jsonl` / `.native.jsonl` / `.log` artifacts.
//! 2. Runtime first-line NDJSON auto-sniffing in the real `agent-yes` binary
//!    for an arbitrary shell/agent emitting JSON lines without `--stream`.
//! 3. `serve::api` `/api/events/:kw` SSE replay + stream-aware `/api/send` +
//!    `/api/ls` metadata (`mode: "stream"`, `cost_usd`, `pending_req`).

#[cfg(unix)]
mod unix_tests {
    use agent_yes::pid_store::PidRecord;
    use agent_yes::stream::detect::plan_stream_launch;
    use agent_yes::stream::runner::{run_stream, StreamRunConfig};
    use agent_yes::stream::send::{send_stream_blocking, StreamSendRequest};
    use agent_yes::stream::state::{event_file_for, read_stream_snapshot};
    use std::collections::HashMap;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;
    use std::time::Duration;
    use tempfile::tempdir;

    fn read_pids(home: &std::path::Path) -> Vec<PidRecord> {
        let Ok(text) = std::fs::read_to_string(home.join("pids.jsonl")) else {
            return Vec::new();
        };
        let mut by_pid = std::collections::HashMap::<u32, PidRecord>::new();
        for line in text.lines() {
            if let Ok(r) = serde_json::from_str::<PidRecord>(line) {
                by_pid.insert(r.pid, r);
            }
        }
        by_pid.into_values().collect()
    }

    fn write_exec_script(dir: &std::path::Path, name: &str, body: &str) -> PathBuf {
        let p = dir.join(name);
        std::fs::write(&p, body).unwrap();
        let mut perms = std::fs::metadata(&p).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&p, perms).unwrap();
        p
    }

    #[tokio::test]
    async fn pipe_stream_runner_handles_bidirectional_send_and_permission_answer() {
        let tmp = tempdir().unwrap();
        let home = tmp.path().join("ay-home");
        let cwd = tmp.path().join("work");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&cwd).unwrap();

        // Mock Claude-compatible NDJSON agent:
        // 1. Emits system/init + permission control_request
        // 2. Waits for control_response on stdin, emits tool_result + turn_end with cost
        // 3. Waits for a user message on stdin, echoes user receipt + assistant text + turn_end, then exits 0.
        let mock_cli = write_exec_script(
            tmp.path(),
            "mock-claude.sh",
            r#"#!/bin/sh
printf '{"type":"system","subtype":"init","session_id":"sess-test-1","model":"claude-test"}\n'
printf '{"type":"control_request","request_id":"perm-42","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"echo hi"}}}\n'
read -r line1
beh=$(printf '%s' "$line1" | sed -n 's/.*"behavior":"\([^"]*\)".*/\1/p')
printf '{"type":"assistant","message":{"content":[{"type":"text","text":"got-perm:%s"}]}}\n' "$beh"
printf '{"type":"result","total_cost_usd":0.0125,"usage":{"input_tokens":10,"output_tokens":5},"stop_reason":"end_turn"}\n'
read -r line2
uuid=$(printf '%s' "$line2" | sed -n 's/.*"uuid":"\([^"]*\)".*/\1/p')
printf '{"type":"user","uuid":"%s","message":{"role":"user","content":"follow-up"}}\n' "$uuid"
printf '{"type":"assistant","message":{"content":[{"type":"text","text":"done-followup"}]}}\n'
printf '{"type":"result","total_cost_usd":0.0250,"usage":{"input_tokens":20,"output_tokens":10},"stop_reason":"end_turn"}\n'
"#,
        );

        // Point AGENT_YES_HOME at our isolated tempdir for this test.
        let prev_home = std::env::var("AGENT_YES_HOME").ok();
        std::env::set_var("AGENT_YES_HOME", &home);

        let plan = plan_stream_launch("claude", &[], None, true).expect("plan");
        let cfg = StreamRunConfig {
            plan,
            cwd: cwd.to_string_lossy().into_owned(),
            binary: Some(mock_cli.to_string_lossy().into_owned()),
            extra_env: HashMap::new(),
            permissions: None,
            no_tty: true,
            force_tty: false,
        };

        let runner = tokio::spawn(async move { run_stream(cfg).await });

        // Wait until the agent registers in pids.jsonl and emits needs_permission.
        let mut rec = None;
        for _ in 0..100 {
            if let Some(found) = read_pids(&home)
                .into_iter()
                .find(|r| r.mode.as_deref() == Some("stream"))
            {
                let snap = read_stream_snapshot(&found);
                if snap.state == "needs_input" && snap.pending_req.is_some() {
                    rec = Some(found);
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        let rec = rec.expect("stream agent did not surface needs_permission in time");
        let snap1 = read_stream_snapshot(&rec);
        assert_eq!(snap1.pending_req.as_ref().unwrap().req_id, "perm-42");

        // Send permission approval via stream IPC.
        let allow_req = StreamSendRequest {
            text: None,
            interrupt: false,
            answer: Some(("perm-42".into(), "allow".into())),
            timeout_ms: 5000,
            wait_receipt: false,
        };
        send_stream_blocking(&rec, &allow_req).expect("send allow");

        // Wait until turn 1 finishes (idle + cost 0.0125).
        let mut saw_idle = false;
        for _ in 0..100 {
            let snap = read_stream_snapshot(&rec);
            if snap.state == "idle" && snap.cost_usd == Some(0.0125) {
                saw_idle = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        assert!(saw_idle, "agent did not transition to idle after allow");

        // Send follow-up user message and wait for UUID replay receipt.
        let msg_req = StreamSendRequest {
            text: Some("follow-up".into()),
            interrupt: false,
            answer: None,
            timeout_ms: 5000,
            wait_receipt: true,
        };
        let receipt = tokio::task::spawn_blocking({
            let rec = rec.clone();
            move || send_stream_blocking(&rec, &msg_req)
        })
        .await
        .unwrap()
        .expect("send follow-up with receipt");
        assert!(receipt.is_some());

        let code = runner.await.unwrap().expect("runner exit");
        assert_eq!(code, 0);

        let events_path = event_file_for(rec.log_file.as_deref(), &rec.cwd, rec.pid);
        let events_text = std::fs::read_to_string(&events_path).unwrap();
        assert!(
            events_text.contains("got-perm:\\\"behavior\\\":\\\"allow\\\"")
                || events_text.contains("allow")
        );
        assert!(events_text.contains("done-followup"));
        assert!(events_text.contains("0.025"));

        if let Some(prev) = prev_home {
            std::env::set_var("AGENT_YES_HOME", prev);
        } else {
            std::env::remove_var("AGENT_YES_HOME");
        }
    }

    #[test]
    fn runtime_first_line_auto_detects_ndjson_on_any_agent_without_stream_flag() {
        let tmp = tempdir().unwrap();
        let home = tmp.path().join("ay-home");
        let cwd = tmp.path().join("work");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&cwd).unwrap();

        let bin = env!("CARGO_BIN_EXE_agent-yes");
        // Launch bash (NO --stream flag!) emitting Codex-shaped NDJSON on line 1.
        let out = std::process::Command::new(bin)
            .current_dir(&cwd)
            .env("AGENT_YES_HOME", &home)
            .args([
                "--cli=bash",
                "--no-tty",
                "--robust=false",
                "--",
                "-c",
                r#"printf '{"type":"thread.started","thread_id":"th-auto-1"}\n{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"auto-detected-hello"}}\n{"type":"turn.completed","usage":{"input_tokens":12,"output_tokens":7}}\n'"#,
            ])
            .output()
            .expect("run agent-yes");

        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            out.status.success(),
            "exit={:?}\nstdout={stdout}\nstderr={stderr}",
            out.status
        );
        assert!(
            stdout.contains("auto-detected-hello"),
            "expected rendered assistant text in stdout, got: {stdout}"
        );
        assert!(
            stdout.contains("12 in / 7 out"),
            "expected usage summary in stdout, got: {stdout}"
        );

        // Verify pids.jsonl was automatically promoted to mode: "stream" and .events.jsonl was written.
        let records = read_pids(&home);
        let rec = records
            .iter()
            .find(|r| r.cli == "bash")
            .expect("bash record in pids.jsonl");
        assert_eq!(rec.mode.as_deref(), Some("stream"));

        let events_path = event_file_for(rec.log_file.as_deref(), &rec.cwd, rec.pid);
        let events_text = std::fs::read_to_string(&events_path)
            .expect(".events.jsonl should exist for auto-detected NDJSON agent");
        assert!(events_text.contains("th-auto-1"));
        assert!(events_text.contains("auto-detected-hello"));
    }

    #[test]
    fn wasmi_adapter_discovered_and_used_automatically_on_custom_ndjson_agent() {
        let tmp = tempdir().unwrap();
        let home = tmp.path().join("ay-home");
        let cwd = tmp.path().join("work");
        let adapters_dir = tmp.path().join("adapters");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::create_dir_all(&adapters_dir).unwrap();

        // Compile a custom Wasm adapter (ABI v1) via `wat` and drop it into AGENT_YES_ADAPTERS_DIR.
        let wasm_bytes = wat::parse_str(
            r#"
(module
  (memory (export "memory") 1)
  (global $bump (mut i32) (i32.const 1024))
  (data (i32.const 16) "custom-wat")
  (data (i32.const 64) "[{\"type\":\"text\",\"text\":\"decoded-by-wasmi\"}]")

  (func (export "ay_abi_version") (result i32) i32.const 1)
  (func (export "ay_name") (result i64)
    (i64.or (i64.shl (i64.const 16) (i64.const 32)) (i64.const 10)))
  (func (export "ay_alloc") (param $len i32) (result i32)
    (local $p i32)
    (local.set $p (global.get $bump))
    (global.set $bump (i32.add (local.get $p) (local.get $len)))
    (local.get $p))
  (func (export "ay_detect") (param $cp i32) (param $cl i32) (param $lp i32) (param $ll i32) (result i32)
    (i32.const 95))
  (func (export "ay_parse_line") (param $p i32) (param $l i32) (result i64)
    (i64.or (i64.shl (i64.const 64) (i64.const 32)) (i64.const 43)))
)
"#,
        )
        .expect("compile wat");
        std::fs::write(adapters_dir.join("custom.wasm"), &wasm_bytes).unwrap();

        let bin = env!("CARGO_BIN_EXE_agent-yes");
        let out = std::process::Command::new(bin)
            .current_dir(&cwd)
            .env("AGENT_YES_HOME", &home)
            .env("AGENT_YES_ADAPTERS_DIR", &adapters_dir)
            .args([
                "--cli=bash",
                "--no-tty",
                "--robust=false",
                "--",
                "-c",
                r#"printf '{"custom_proto":1,"opaque":"xyz"}\n'"#,
            ])
            .output()
            .expect("run agent-yes with wasmi adapter");

        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            out.status.success(),
            "exit={:?}\nstdout={stdout}\nstderr={stderr}",
            out.status
        );
        assert!(
            stdout.contains("assistant: decoded-by-wasmi"),
            "expected wasmi-decoded output, got: {stdout}"
        );

        let records = read_pids(&home);
        let rec = records
            .iter()
            .find(|r| r.cli == "bash")
            .expect("bash record");
        assert_eq!(rec.mode.as_deref(), Some("stream"));
        let events_path = event_file_for(rec.log_file.as_deref(), &rec.cwd, rec.pid);
        let events_text = std::fs::read_to_string(&events_path).unwrap();
        assert!(events_text.contains("decoded-by-wasmi"));
    }
}
