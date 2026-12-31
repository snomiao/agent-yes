//! End-to-end loopback HTTP and `/api/mux` WebSocket tests for directory- and
//! glob-scoped serving (`Scope::Cwd` via `--scope-cwd`, `--perm`, `--token-file`,
//! and `AY_SERVE_TOKEN`).
#![cfg(unix)]

use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Read};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

struct Daemon(Child);
impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn forward<R: Read + Send + 'static>(r: R, tx: mpsc::Sender<String>) {
    std::thread::spawn(move || {
        for line in BufReader::new(r).lines().map_while(Result::ok) {
            if tx.send(line).is_err() {
                break;
            }
        }
    });
}

fn make_fifo(path: &Path) {
    let cpath = std::ffi::CString::new(path.to_str().unwrap()).unwrap();
    // SAFETY: valid NUL-terminated path and standard mode bits.
    let rc = unsafe { libc::mkfifo(cpath.as_ptr(), 0o600) };
    assert_eq!(
        rc,
        0,
        "mkfifo({}) failed: {}",
        path.display(),
        std::io::Error::last_os_error()
    );
}

fn open_fifo_reader(path: &Path) -> fs::File {
    // O_RDWR | O_NONBLOCK keeps a live reader end open so nonblocking writers
    // succeed immediately without ENXIO.
    OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)
        .unwrap()
}

fn drain_nonblocking(file: &mut fs::File) -> String {
    let mut out = Vec::new();
    let mut buf = [0u8; 256];
    loop {
        match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => out.extend_from_slice(&buf[..n]),
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
            Err(e) => panic!("fifo read error: {e}"),
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn http_agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(5)))
        .build()
        .into()
}

fn wait_for_http_port(rx: &mpsc::Receiver<String>) -> (u16, Vec<String>) {
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut lines = Vec::new();
    while Instant::now() < deadline {
        if let Ok(line) = rx.recv_timeout(Duration::from_millis(200)) {
            lines.push(line.clone());
            if let Some(rest) = line.strip_prefix("http://127.0.0.1:") {
                if let Some((port_str, _)) = rest.split_once('/') {
                    if let Ok(port) = port_str.parse::<u16>() {
                        return (port, lines);
                    }
                }
            }
        }
    }
    panic!(
        "timed out waiting for HTTP startup line:\n{}",
        lines.join("\n")
    );
}

fn append_record(pids_path: &Path, rec: &Value) {
    use std::io::Write;
    let mut f = OpenOptions::new()
        .create(true)
        .append(true)
        .open(pids_path)
        .unwrap();
    writeln!(f, "{rec}").unwrap();
}

#[test]
fn scope_cwd_enforces_http_mux_symlinks_future_agents_and_isolation() {
    let tmp = tempfile::tempdir().unwrap();
    let state = tmp.path().join(".agent-yes");
    fs::create_dir_all(&state).unwrap();

    // Directory layout:
    // - acme/tree/*  (ChildrenOf pattern)
    // - beta/app     (Prefix pattern)
    // - acme/tree    (base dir itself -> must NOT match tree/*)
    // - acme/tree-other/wt1 (sibling prefix collision -> must NOT match)
    // - outside/secret (out-of-scope)
    // - acme/tree/evil -> symlink to outside/secret (symlink escape -> must NOT match)
    let tree_dir = tmp.path().join("acme").join("tree");
    let wt1_dir = tree_dir.join("wt1");
    let tree_other_wt = tmp.path().join("acme").join("tree-other").join("wt1");
    let beta_dir = tmp.path().join("beta").join("app");
    let outside_dir = tmp.path().join("outside").join("secret");
    for d in [&wt1_dir, &tree_other_wt, &beta_dir, &outside_dir] {
        fs::create_dir_all(d).unwrap();
    }
    let evil_symlink = tree_dir.join("evil");
    std::os::unix::fs::symlink(&outside_dir, &evil_symlink).unwrap();

    // Synthetic logs and FIFOs.
    let wt1_log = tmp.path().join("wt1.raw.log");
    let beta_log = tmp.path().join("beta.raw.log");
    let outside_log = tmp.path().join("outside.raw.log");
    fs::write(&wt1_log, "IN_SCOPE_WT1_OUTPUT\r\n").unwrap();
    fs::write(&beta_log, "IN_SCOPE_BETA_OUTPUT\r\n").unwrap();
    fs::write(&outside_log, "TOP_SECRET_OUTSIDE_OUTPUT\r\n").unwrap();

    let wt1_fifo = tmp.path().join("wt1.fifo");
    let outside_fifo = tmp.path().join("outside.fifo");
    make_fifo(&wt1_fifo);
    make_fifo(&outside_fifo);
    let mut wt1_fifo_rx = open_fifo_reader(&wt1_fifo);
    let mut outside_fifo_rx = open_fifo_reader(&outside_fifo);

    let pids_path = state.join("pids.jsonl");
    // In-scope (older started_at, cli=claude)
    append_record(
        &pids_path,
        &json!({
            "pid": 910101u32,
            "cli": "claude",
            "cwd": wt1_dir.to_string_lossy(),
            "prompt": "work on wt1",
            "log_file": wt1_log.to_string_lossy(),
            "fifo_file": wt1_fifo.to_string_lossy(),
            "status": "active",
            "started_at": 1_700_000_001_000i64,
            "agent_id": "aaaa00001111"
        }),
    );
    // In-scope via second --scope-cwd Prefix pattern
    append_record(
        &pids_path,
        &json!({
            "pid": 910102u32,
            "cli": "codex",
            "cwd": beta_dir.to_string_lossy(),
            "prompt": "work on beta",
            "log_file": beta_log.to_string_lossy(),
            "status": "active",
            "started_at": 1_700_000_002_000i64,
            "agent_id": "aaaa00002222"
        }),
    );
    // Out-of-scope: base directory itself (must NOT match tree/*)
    append_record(
        &pids_path,
        &json!({
            "pid": 910201u32,
            "cli": "claude",
            "cwd": tree_dir.to_string_lossy(),
            "log_file": outside_log.to_string_lossy(),
            "status": "active",
            "started_at": 1_700_000_003_000i64,
            "agent_id": "bbbb00001111"
        }),
    );
    // Out-of-scope: prefix collision (acme/tree-other/wt1)
    append_record(
        &pids_path,
        &json!({
            "pid": 910202u32,
            "cli": "claude",
            "cwd": tree_other_wt.to_string_lossy(),
            "log_file": outside_log.to_string_lossy(),
            "status": "active",
            "started_at": 1_700_000_004_000i64,
            "agent_id": "bbbb00002222"
        }),
    );
    // Out-of-scope: symlink escape (acme/tree/evil -> outside/secret)
    append_record(
        &pids_path,
        &json!({
            "pid": 910203u32,
            "cli": "claude",
            "cwd": evil_symlink.to_string_lossy(),
            "log_file": outside_log.to_string_lossy(),
            "status": "active",
            "started_at": 1_700_000_005_000i64,
            "agent_id": "bbbb00003333"
        }),
    );
    // Out-of-scope: NEWER claude agent in outside/secret (tests keyword ambiguity isolation!)
    append_record(
        &pids_path,
        &json!({
            "pid": 910204u32,
            "cli": "claude",
            "cwd": outside_dir.to_string_lossy(),
            "prompt": "secret outside lane",
            "log_file": outside_log.to_string_lossy(),
            "fifo_file": outside_fifo.to_string_lossy(),
            "status": "active",
            "started_at": 1_700_000_099_000i64,
            "agent_id": "bbbb00004444"
        }),
    );

    let token_file = tmp.path().join("tokens").join("scoped-rw.token");
    let tree_glob = format!("{}/*", tree_dir.display());
    let beta_prefix = beta_dir.to_string_lossy().into_owned();

    let mut rw_daemon = Daemon(
        Command::new(env!("CARGO_BIN_EXE_ayrs"))
            .args([
                "serve",
                "--port",
                "0",
                "--scope-cwd",
                &tree_glob,
                "--scope-cwd",
                &beta_prefix,
                "--perm",
                "rw",
                "--token-file",
                token_file.to_str().unwrap(),
            ])
            .env("HOME", tmp.path())
            .env("AGENT_YES_HOME", &state)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let (tx, rx) = mpsc::channel();
    forward(rw_daemon.0.stdout.take().unwrap(), tx.clone());
    forward(rw_daemon.0.stderr.take().unwrap(), tx);
    let (port, startup_lines) = wait_for_http_port(&rx);

    // Token file was created atomically with 0600 permissions; master files untouched.
    let token = fs::read_to_string(&token_file).unwrap().trim().to_string();
    assert_eq!(token.len(), 48);
    assert_eq!(
        fs::metadata(&token_file).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert!(!state.join(".serve-token").exists());
    assert!(!state.join(".share-room-ayrs").exists());
    assert!(!state.join(".serve-heartbeat").exists());
    assert!(!state.join(".ayrs-serve.receipt").exists());

    let startup_out = startup_lines.join("\n");
    assert!(
        !startup_out.contains(&token),
        "token leaked:\n{startup_out}"
    );
    assert!(
        !startup_out.contains(".serve-token"),
        "master token path mentioned:\n{startup_out}"
    );
    assert!(
        startup_out.contains(&token_file.display().to_string()),
        "custom token file hint missing:\n{startup_out}"
    );

    let agent = http_agent();
    let base = format!("http://127.0.0.1:{port}");
    let auth = format!("Bearer {token}");

    // 1. Auth gate
    let unauth = agent.get(&format!("{base}/api/ls")).call().unwrap();
    assert_eq!(unauth.status().as_u16(), 401);
    let bad_auth = agent
        .get(&format!("{base}/api/ls"))
        .header("Authorization", "Bearer wrong-token")
        .call()
        .unwrap();
    assert_eq!(bad_auth.status().as_u16(), 401);

    // 2. Safe metadata routes
    let mut ver_res = agent
        .get(&format!("{base}/api/version"))
        .header("Authorization", &auth)
        .call()
        .unwrap();
    assert_eq!(ver_res.status().as_u16(), 200);
    let ver: Value = ver_res.body_mut().read_json().unwrap();
    assert_eq!(ver["sendTargetGuard"], true);

    let mut whoami_res = agent
        .get(&format!("{base}/api/whoami"))
        .header("Authorization", &auth)
        .call()
        .unwrap();
    assert_eq!(whoami_res.status().as_u16(), 200);
    let whoami: Value = whoami_res.body_mut().read_json().unwrap();
    assert_eq!(whoami["share"]["scope"], "cwd");
    assert_eq!(whoami["share"]["perm"], "rw");
    assert_eq!(whoami["share"]["readonly"], false);
    assert_eq!(whoami["share"]["patterns"], json!([tree_glob, beta_prefix]));

    let mut host_res = agent
        .get(&format!("{base}/api/host"))
        .header("Authorization", &auth)
        .call()
        .unwrap();
    assert_eq!(host_res.status().as_u16(), 200);
    let host: Value = host_res.body_mut().read_json().unwrap();
    assert_eq!(host["caps"]["send"], true);
    assert_eq!(host["caps"]["kill"], false);
    assert_eq!(host["caps"]["spawn"], false);
    assert!(host.get("resources").is_none());
    assert!(host.get("mem").is_none());

    // 3. /api/ls returns ONLY in-scope agents (no base, no tree-other, no symlink escape, no outside)
    let mut ls_res = agent
        .get(&format!("{base}/api/ls"))
        .header("Authorization", &auth)
        .call()
        .unwrap();
    assert_eq!(ls_res.status().as_u16(), 200);
    let ls_rows: Vec<Value> = ls_res.body_mut().read_json().unwrap();
    let mut pids: Vec<u64> = ls_rows.iter().map(|r| r["pid"].as_u64().unwrap()).collect();
    pids.sort();
    assert_eq!(pids, vec![910101, 910102], "unexpected rows: {ls_rows:?}");

    // 4. Future agent dynamically added to pids.jsonl matching tree/* appears immediately
    let future_wt = tree_dir.join("future-wt");
    append_record(
        &pids_path,
        &json!({
            "pid": 910103u32,
            "cli": "codex",
            "cwd": future_wt.to_string_lossy(),
            "status": "active",
            "started_at": 1_700_000_100_000i64,
            "agent_id": "aaaa00003333"
        }),
    );
    let mut ls_res2 = agent
        .get(&format!("{base}/api/ls"))
        .header("Authorization", &auth)
        .call()
        .unwrap();
    assert_eq!(ls_res2.status().as_u16(), 200);
    let ls_rows2: Vec<Value> = ls_res2.body_mut().read_json().unwrap();
    let mut pids2: Vec<u64> = ls_rows2
        .iter()
        .map(|r| r["pid"].as_u64().unwrap())
        .collect();
    pids2.sort();
    assert_eq!(pids2, vec![910101, 910102, 910103]);

    // 5. Per-agent reads, keyword ambiguity isolation, and uniform 403 (zero existence oracle)
    // Keyword "claude" matches BOTH older in-scope 910101 AND newer out-of-scope 910204:
    // scope-first filtering MUST resolve strictly to 910101.
    let mut st_res = agent
        .get(&format!("{base}/api/status/claude"))
        .header("Authorization", &auth)
        .call()
        .unwrap();
    assert_eq!(st_res.status().as_u16(), 200);
    let st: Value = st_res.body_mut().read_json().unwrap();
    assert_eq!(st["pid"], 910101);

    let mut rd_res = agent
        .get(&format!("{base}/api/read/claude"))
        .header("Authorization", &auth)
        .call()
        .unwrap();
    assert_eq!(rd_res.status().as_u16(), 200);
    let rd_text = rd_res.body_mut().read_to_string().unwrap();
    assert!(rd_text.contains("IN_SCOPE_WT1_OUTPUT"), "{rd_text}");
    assert!(!rd_text.contains("TOP_SECRET_OUTSIDE_OUTPUT"), "{rd_text}");

    // Out-of-scope PIDs and nonexistent keywords return identical 403 "agent not shared".
    for kw in ["910201", "910202", "910203", "910204", "no-such-agent"] {
        for route in [
            format!("/api/status/{kw}"),
            format!("/api/read/{kw}"),
            format!("/api/size/{kw}"),
            format!("/api/tail/{kw}"),
            format!("/api/events/{kw}"),
        ] {
            let mut res = agent
                .get(&format!("{base}{route}"))
                .header("Authorization", &auth)
                .call()
                .unwrap();
            assert_eq!(res.status().as_u16(), 403, "{route}");
            assert_eq!(
                res.body_mut().read_to_string().unwrap(),
                "agent not shared",
                "{route}"
            );
        }
    }

    // 6. POST /api/send writes FIFO for in-scope (even via ambiguous keyword "claude")
    // and rejects out-of-scope with 403.
    let mut send_ok = agent
        .post(&format!("{base}/api/send"))
        .header("Authorization", &auth)
        .send_json(json!({
            "keyword": "claude",
            "msg": "ping-wt1",
            "code": "none"
        }))
        .unwrap();
    assert_eq!(send_ok.status().as_u16(), 200);
    let send_body: Value = send_ok.body_mut().read_json().unwrap();
    assert_eq!(send_body["pid"], 910101);
    assert_eq!(drain_nonblocking(&mut wt1_fifo_rx), "ping-wt1");
    assert_eq!(drain_nonblocking(&mut outside_fifo_rx), "");

    let mut send_deny = agent
        .post(&format!("{base}/api/send"))
        .header("Authorization", &auth)
        .send_json(json!({
            "keyword": "910204",
            "msg": "must-not-deliver",
            "code": "none"
        }))
        .unwrap();
    assert_eq!(send_deny.status().as_u16(), 403);
    assert_eq!(
        send_deny.body_mut().read_to_string().unwrap(),
        "agent not shared"
    );
    assert_eq!(drain_nonblocking(&mut outside_fifo_rx), "");

    // 7. POST /api/presence allows in-scope pid and denies out-of-scope pid
    let pres_deny = agent
        .post(&format!("{base}/api/presence"))
        .header("Authorization", &auth)
        .send_json(json!({"viewer": "alice", "agent": 910204}))
        .unwrap();
    assert_eq!(pres_deny.status().as_u16(), 403);
    let pres_ok = agent
        .post(&format!("{base}/api/presence"))
        .header("Authorization", &auth)
        .send_json(json!({"viewer": "alice", "agent": 910101}))
        .unwrap();
    assert_eq!(pres_ok.status().as_u16(), 204);

    // 8. Admin and sensitive routes all 403
    for (method, route) in [
        ("POST", "/api/kill"),
        ("POST", "/api/restart"),
        ("POST", "/api/spawn"),
        ("POST", "/api/share"),
        ("GET", "/api/shares"),
        ("DELETE", "/api/share/s1"),
        ("POST", "/api/expose"),
        ("GET", "/api/exposes"),
        ("DELETE", "/api/expose/3000"),
        ("GET", "/api/notes"),
        ("GET", "/api/spawn-config"),
        ("GET", "/api/graph"),
        ("GET", "/api/edges"),
        ("GET", "/api/search?q=SECRET"),
        ("GET", "/api/ws"),
        ("GET", "/api/widget/list"),
        ("GET", "/api/schedule-summary"),
        ("POST", "/api/perf-beacon"),
    ] {
        let res = match method {
            "GET" => agent
                .get(&format!("{base}{route}"))
                .header("Authorization", &auth)
                .call()
                .unwrap(),
            "POST" => agent
                .post(&format!("{base}{route}"))
                .header("Authorization", &auth)
                .send_json(json!({}))
                .unwrap(),
            "DELETE" => agent
                .delete(&format!("{base}{route}"))
                .header("Authorization", &auth)
                .call()
                .unwrap(),
            _ => unreachable!(),
        };
        assert_eq!(res.status().as_u16(), 403, "{method} {route}");
    }

    // 9. /api/mux WebSocket enforces identical scoping
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        // Bad token rejected at upgrade
        let bad_url = format!("ws://127.0.0.1:{port}/api/mux?token=wrong");
        assert!(tokio_tungstenite::connect_async(&bad_url).await.is_err());

        let url = format!("ws://127.0.0.1:{port}/api/mux?token={token}");
        let (mut ws, _) = tokio_tungstenite::connect_async(&url)
            .await
            .expect("mux connect");

        async fn mux_call(
            ws: &mut tokio_tungstenite::WebSocketStream<
                tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
            >,
            req: Value,
        ) -> Value {
            use tokio_tungstenite::tungstenite::Message;
            ws.send(Message::Text(req.to_string().into()))
                .await
                .unwrap();
            let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
                .await
                .expect("mux timeout")
                .unwrap()
                .unwrap();
            let Message::Text(raw) = msg else {
                panic!("expected text mux reply")
            };
            serde_json::from_str(&raw).unwrap()
        }

        let ls_reply = mux_call(
            &mut ws,
            json!({"id": 1, "method": "GET", "path": "/api/ls"}),
        )
        .await;
        assert_eq!(ls_reply["status"], 200);
        let rows: Vec<Value> = serde_json::from_str(ls_reply["text"].as_str().unwrap()).unwrap();
        let mut mpids: Vec<u64> = rows.iter().map(|r| r["pid"].as_u64().unwrap()).collect();
        mpids.sort();
        assert_eq!(mpids, vec![910101, 910102, 910103]);

        let rd_ok = mux_call(
            &mut ws,
            json!({"id": 2, "method": "GET", "path": "/api/read/910101"}),
        )
        .await;
        assert_eq!(rd_ok["status"], 200);
        assert!(rd_ok["text"]
            .as_str()
            .unwrap()
            .contains("IN_SCOPE_WT1_OUTPUT"));

        let rd_deny = mux_call(
            &mut ws,
            json!({"id": 3, "method": "GET", "path": "/api/read/910204"}),
        )
        .await;
        assert_eq!(rd_deny["status"], 403);
        assert_eq!(rd_deny["text"], "agent not shared");

        let kill_deny = mux_call(
            &mut ws,
            json!({"id": 4, "method": "POST", "path": "/api/kill", "body": {"keyword": "910101"}}),
        )
        .await;
        assert_eq!(kill_deny["status"], 403);

        let send_mux_ok = mux_call(
            &mut ws,
            json!({
                "id": 5,
                "method": "POST",
                "path": "/api/send",
                "body": {"keyword": "910101", "msg": "via-mux", "code": "none"}
            }),
        )
        .await;
        assert_eq!(send_mux_ok["status"], 200);

        let send_mux_deny = mux_call(
            &mut ws,
            json!({
                "id": 6,
                "method": "POST",
                "path": "/api/send",
                "body": {"keyword": "910204", "msg": "nope", "code": "none"}
            }),
        )
        .await;
        assert_eq!(send_mux_deny["status"], 403);
    });
    assert_eq!(drain_nonblocking(&mut wt1_fifo_rx), "via-mux");
    assert_eq!(drain_nonblocking(&mut outside_fifo_rx), "");

    drop(rw_daemon);

    // 10. Read-only mode (`--perm r`, default) via AY_SERVE_TOKEN denies POST /api/send
    let mut ro_daemon = Daemon(
        Command::new(env!("CARGO_BIN_EXE_ayrs"))
            .args(["serve", "--port", "0", "--scope-cwd", &tree_glob])
            .env("HOME", tmp.path())
            .env("AGENT_YES_HOME", &state)
            .env("AY_SERVE_TOKEN", "synthetic-env-ro-token")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let (ro_tx, ro_rx) = mpsc::channel();
    forward(ro_daemon.0.stdout.take().unwrap(), ro_tx.clone());
    forward(ro_daemon.0.stderr.take().unwrap(), ro_tx);
    let (ro_port, ro_lines) = wait_for_http_port(&ro_rx);
    let ro_out = ro_lines.join("\n");
    assert!(!ro_out.contains("synthetic-env-ro-token"), "{ro_out}");
    assert!(!ro_out.contains(".serve-token"), "{ro_out}");

    let ro_base = format!("http://127.0.0.1:{ro_port}");
    let ro_auth = "Bearer synthetic-env-ro-token";
    let mut ro_host = agent
        .get(&format!("{ro_base}/api/host"))
        .header("Authorization", ro_auth)
        .call()
        .unwrap();
    assert_eq!(ro_host.status().as_u16(), 200);
    let ro_host_json: Value = ro_host.body_mut().read_json().unwrap();
    assert_eq!(ro_host_json["caps"]["send"], false);

    let ro_send = agent
        .post(&format!("{ro_base}/api/send"))
        .header("Authorization", ro_auth)
        .send_json(json!({"keyword": "910101", "msg": "blocked", "code": "none"}))
        .unwrap();
    assert_eq!(ro_send.status().as_u16(), 403);
    assert_eq!(drain_nonblocking(&mut wt1_fifo_rx), "");

    let ro_resize = agent
        .post(&format!("{ro_base}/api/resize/910101"))
        .header("Authorization", ro_auth)
        .send_json(json!({"cols": 100, "rows": 30}))
        .unwrap();
    assert_eq!(ro_resize.status().as_u16(), 403);

    // Confirm /api/ls/subscribe initial SSE snapshot contains only in-scope agents.
    let sse_res = agent
        .get(&format!("{ro_base}/api/ls/subscribe"))
        .header("Authorization", ro_auth)
        .call()
        .unwrap();
    assert_eq!(sse_res.status().as_u16(), 200);
    let mut sse_reader = BufReader::new(sse_res.into_body().into_reader());
    let mut first_data_line = String::new();
    loop {
        first_data_line.clear();
        let n = sse_reader.read_line(&mut first_data_line).unwrap();
        assert!(n > 0, "SSE closed before snapshot");
        if first_data_line.starts_with("data: ") {
            break;
        }
    }
    let snap: Value = serde_json::from_str(first_data_line.trim_start_matches("data: ")).unwrap();
    assert_eq!(snap["full"], true);
    let mut sse_pids: Vec<u64> = snap["upsert"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["pid"].as_u64().unwrap())
        .collect();
    sse_pids.sort();
    // ro_daemon is scoped only to tree/* (NOT beta/app), so only 910101 and 910103 appear!
    assert_eq!(sse_pids, vec![910101, 910103]);
    assert!(!first_data_line.contains("TOP_SECRET_OUTSIDE_OUTPUT"));

    drop(ro_daemon);

    // 11. Fail-closed CLI check: scoped HTTP without any token source refuses master .serve-token.
    let fail = Command::new(env!("CARGO_BIN_EXE_ayrs"))
        .args(["serve", "--port", "0", "--scope-cwd", &tree_glob])
        .env("HOME", tmp.path())
        .env("AGENT_YES_HOME", &state)
        .env_remove("AY_SERVE_TOKEN")
        .output()
        .unwrap();
    assert!(!fail.status.success());
    let stderr = String::from_utf8_lossy(&fail.stderr);
    assert!(
        stderr.contains("refusing to reuse master .serve-token"),
        "{stderr}"
    );
    assert!(!state.join(".serve-token").exists());

    // 12. Verify `agent-yes serve` (main binary) dispatches natively with `--scope-cwd`.
    let ay_fail = Command::new(env!("CARGO_BIN_EXE_agent-yes"))
        .args(["serve", "--port", "0", "--scope-cwd", &tree_glob])
        .env("HOME", tmp.path())
        .env("AGENT_YES_HOME", &state)
        .env_remove("AY_SERVE_TOKEN")
        .output()
        .unwrap();
    assert!(!ay_fail.status.success());
    let ay_stderr = String::from_utf8_lossy(&ay_fail.stderr);
    assert!(
        ay_stderr.contains("refusing to reuse master .serve-token"),
        "{ay_stderr}"
    );
}
