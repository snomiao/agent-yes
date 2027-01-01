//! Opt-in transport for a named local TUI. Each backend owns its login.
//! Never replay a turn or forward old backend responses into a new connection.
use anyhow::{ensure, Context, Result};
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::{mpsc, oneshot},
    time::timeout,
};
use tokio_tungstenite::tungstenite::Message;

#[cfg(windows)]
use tokio::net::TcpListener as Listener;
#[cfg(unix)]
use tokio::net::UnixListener as Listener;
type Change = (PathBuf, oneshot::Sender<&'static str>);
pub struct Hot {
    tx: mpsc::Sender<Change>,
    task: tokio::task::JoinHandle<()>,
    #[cfg(unix)]
    _dir: tempfile::TempDir,
}
impl Drop for Hot {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl Hot {
    pub fn start(
        home: PathBuf,
        cwd: PathBuf,
        args: &mut Vec<String>,
        _config: &mut crate::config::CliConfig,
    ) -> Result<Self> {
        #[cfg(unix)]
        let (dir, listener) = {
            let dir = tempfile::Builder::new()
                .prefix("ay-hot-")
                .tempdir_in("/tmp")?;
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700))?;
            let path = dir.path().join("rpc");
            let listener = Listener::bind(&path)?;
            args.splice(
                0..0,
                ["--remote".into(), format!("unix://{}", path.display())],
            );
            (dir, listener)
        };
        #[cfg(windows)]
        let (listener, secret) = {
            let socket = std::net::TcpListener::bind(("127.0.0.1", 0))?;
            socket.set_nonblocking(true)?;
            let addr = socket.local_addr()?;
            let secret = uuid::Uuid::new_v4().simple().to_string();
            let key = "AY_LOCAL_CODEX_RELAY_TOKEN";
            _config.env.insert(key.into(), secret.clone());
            args.splice(
                0..0,
                [
                    "--remote".into(),
                    format!("ws://{addr}"),
                    "--remote-auth-token-env".into(),
                    key.into(),
                ],
            );
            (Listener::from_std(socket)?, secret)
        };
        let (tx, rx) = mpsc::channel(1);
        let task = tokio::spawn(async move {
            if relay(
                listener,
                home,
                cwd,
                rx,
                #[cfg(windows)]
                secret,
            )
            .await
            .is_err()
            {
                eprintln!(
                    "ay: profile-hot backend disconnected. Check the thread before resuming."
                );
            }
        });
        Ok(Self {
            tx,
            task,
            #[cfg(unix)]
            _dir: dir,
        })
    }
    pub async fn change(&self, home: PathBuf) -> &'static str {
        let (tx, rx) = oneshot::channel();
        if self.tx.send((home, tx)).await.is_err() {
            return "Hot connection unavailable";
        }
        rx.await
            .unwrap_or("Hot connection interrupted. Verify the terminal")
    }
}

// Codex may omit the path over a remote connection. Require one matching
// rollout in the shared date hierarchy, never the most recent file in a cwd.
fn rollout(home: &Path, id: &str) -> Option<PathBuf> {
    use std::io::BufRead;
    let suffix = format!("-{}.jsonl", uuid::Uuid::parse_str(id).ok()?);
    let mut dirs = vec![home.join("sessions").canonicalize().ok()?];
    for _ in 0..3 {
        dirs = dirs
            .into_iter()
            .flat_map(|d| std::fs::read_dir(d).into_iter().flatten().flatten())
            .filter(|e| {
                e.file_type().is_ok_and(|t| t.is_dir())
                    && e.file_name()
                        .to_string_lossy()
                        .bytes()
                        .all(|b| b.is_ascii_digit())
            })
            .map(|e| e.path())
            .collect();
    }
    let mut paths = dirs
        .into_iter()
        .flat_map(|d| std::fs::read_dir(d).into_iter().flatten().flatten())
        .filter(|e| {
            e.file_type().is_ok_and(|t| t.is_file())
                && e.file_name().to_string_lossy().ends_with(&suffix)
        });
    let path = paths.next()?.path();
    if paths.next().is_some() {
        return None;
    }
    let mut lines = std::io::BufReader::new(std::fs::File::open(&path).ok()?).lines();
    let meta: Value = serde_json::from_str(&lines.next()?.ok()?).ok()?;
    (meta["type"] == "session_meta" && meta["payload"]["id"] == id && lines.next()?.is_ok())
        .then_some(path)
}

struct Server {
    child: Child,
    input: ChildStdin,
    output: Lines<BufReader<ChildStdout>>,
}
impl Server {
    fn start(home: &Path, cwd: &Path) -> Result<Self> {
        ensure!(home.canonicalize()? == home, "Codex home moved");
        let mut child = Command::from(agent_yes::own_env::own_env(std::process::Command::new(
            "codex",
        )))
        .args(["app-server", "--listen", "stdio://"])
        .env("CODEX_HOME", home)
        .env("AGENT_YES_PID", std::process::id().to_string())
        .env_remove("CODEX_THREAD_ID")
        .current_dir(cwd)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
        let input = child.stdin.take().unwrap();
        let output = BufReader::new(child.stdout.take().unwrap()).lines();
        Ok(Self {
            child,
            input,
            output,
        })
    }
    async fn send(&mut self, value: &Value) -> Result<()> {
        let mut buf = serde_json::to_vec(value)?;
        buf.push(b'\n');
        self.input.write_all(&buf).await?;
        Ok(())
    }
    async fn rpc(&mut self, req: &Value) -> Result<Value> {
        self.send(req).await?;
        loop {
            let line = self.output.next_line().await?.context("Backend stopped")?;
            let msg: Value = serde_json::from_str(&line)?;
            if msg.get("id").is_none() {
                continue;
            }
            ensure!(
                msg["id"] == req["id"] && msg.get("result").is_some(),
                "Backend rejected request"
            );
            return Ok(msg["result"].clone());
        }
    }
    async fn initialized(home: &Path, cwd: &Path, init: &Value) -> Result<Self> {
        let mut server = Self::start(home, cwd)?;
        server.rpc(init).await?;
        server
            .send(&json!({"method":"initialized","params":{}}))
            .await?;
        Ok(server)
    }
    async fn resume(&mut self, id: &str, path: &Path) -> Result<()> {
        // Let Codex restore the thread's cwd. The wrapper may have started in
        // another directory, for instance when using --cd or resume --all.
        let result = self
            .rpc(&json!({
                "id":"ay-resume", "method":"thread/resume",
                "params":{"threadId":id,"path":path,"excludeTurns":true}
            }))
            .await?;
        ensure!(
            result["thread"]["id"] == id && result["thread"]["status"]["type"] == "idle",
            "Thread not idle"
        );
        Ok(())
    }
    async fn stop(mut self) -> Result<()> {
        drop(self.input);
        if timeout(Duration::from_secs(3), self.child.wait())
            .await
            .is_err()
        {
            self.child.kill().await?;
        }
        Ok(())
    }
}

#[derive(Default)]
struct State {
    init: Value,
    thread: Option<String>,
    multiple_threads: bool,
    busy: bool,
    calls: HashMap<String, String>,
    approvals: std::collections::HashSet<String>,
}
impl State {
    fn switchable_thread(&self) -> Option<&str> {
        self.thread.as_deref().filter(|_| {
            !self.multiple_threads
                && !self.busy
                && self.calls.is_empty()
                && self.approvals.is_empty()
        })
    }

    fn client(&mut self, msg: &Value) {
        let Some(id) = msg.get("id").map(Value::to_string) else {
            return;
        };
        if let Some(method) = msg["method"].as_str() {
            if method == "initialize" {
                self.init = msg.clone();
            }
            self.calls.insert(id, method.into());
        } else {
            self.approvals.remove(&id);
        }
    }
    fn backend(&mut self, msg: &Value) {
        if let Some(id) = msg.get("id").map(Value::to_string) {
            if msg.get("method").is_some() {
                self.approvals.insert(id);
                return;
            }
            if let Some(method) = self.calls.remove(&id) {
                if matches!(
                    method.as_str(),
                    "thread/start" | "thread/resume" | "thread/fork"
                ) {
                    let thread = &msg["result"]["thread"];
                    if thread["ephemeral"] == true {
                        return;
                    }
                    let Some(next) = thread["id"].as_str() else {
                        return;
                    };
                    // A second persistent thread can be active in the same
                    // backend. Replacing it would interrupt the other thread.
                    if self.thread.as_deref().is_some_and(|old| old != next) {
                        self.multiple_threads = true;
                        return;
                    }
                    self.thread = Some(next.to_owned());
                    self.busy = thread["status"]["type"] != "idle";
                }
            }
        }
        let params = &msg["params"];
        if params["threadId"].as_str() != self.thread.as_deref() {
            return;
        }
        match msg["method"].as_str() {
            Some("turn/started") => self.busy = true,
            Some("thread/status/changed") => self.busy = params["status"]["type"] != "idle",
            Some("turn/completed") => self.busy = false,
            Some("thread/closed") => self.thread = None,
            _ => {}
        }
    }
}

async fn relay(
    listener: Listener,
    mut home: PathBuf,
    cwd: PathBuf,
    mut changes: mpsc::Receiver<Change>,
    #[cfg(windows)] secret: String,
) -> Result<()> {
    #[cfg(unix)]
    let mut ws = tokio_tungstenite::accept_async(listener.accept().await?.0).await?;
    #[cfg(windows)]
    let mut ws = loop {
        use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
        let socket = listener.accept().await?.0;
        let check = |req: &Request, res: Response| {
            if req
                .headers()
                .get("authorization")
                .is_some_and(|v| v.as_bytes() == format!("Bearer {secret}").as_bytes())
            {
                Ok(res)
            } else {
                Err(tokio_tungstenite::tungstenite::http::Response::builder()
                    .status(401)
                    .body(None)
                    .unwrap())
            }
        };
        if let Ok(Ok(ws)) = timeout(
            Duration::from_secs(3),
            tokio_tungstenite::accept_hdr_async(socket, check),
        )
        .await
        {
            break ws;
        }
    };
    drop(listener);
    let mut server = Server::start(&home, &cwd)?;
    let mut state = State::default();
    let limit = Duration::from_secs(8);
    loop {
        tokio::select! {
            msg=ws.next()=>match msg.transpose()?{
                Some(Message::Text(text))=>{
                    let value:Value=serde_json::from_str(&text)?;
                    state.client(&value);
                    server.send(&value).await?;
                }
                None|Some(Message::Close(_))=>return Ok(()),
                Some(Message::Ping(_))=>ws.flush().await?,
                _=>{}
            },
            line=server.output.next_line()=>{
                let line=line?.context("Codex stopped")?;
                state.backend(&serde_json::from_str(&line)?);
                ws.send(Message::text(line)).await?;
            },
            Some((next,reply))=changes.recv()=>{
                if state.multiple_threads {
                    let _=reply.send("Multiple threads in this backend. Resume the desired thread in a separate terminal");
                    continue;
                }
                let Some(thread)=state.switchable_thread() else {
                    let _=reply.send("Wait for a saved idle thread with no pending requests");
                    continue;
                };
                let Ok(Ok(mut candidate))=timeout(limit,Server::initialized(&next,&cwd,&state.init)).await else{
                    let _=reply.send("Target backend failed to initialize. Original backend retained");
                    continue;
                };
                let Some(path)=rollout(&next,thread) else {
                    let _=reply.send("Wait for a saved idle thread with a shared rollout");
                    continue;
                };
                server.stop().await?;
                if !matches!(timeout(limit,candidate.resume(thread,&path)).await,Ok(Ok(()))){
                    candidate.stop().await?;
                    server=timeout(limit,Server::initialized(&home,&cwd,&state.init)).await??;
                    timeout(limit,server.resume(thread,&path)).await??;
                    let _=reply.send("Target resume failed. Original backend restored");
                    continue;
                }
                server=candidate;
                home=next;
                let _=reply.send("OK switched Codex backend without restarting the TUI");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn start(state: &mut State, id: &str, ephemeral: bool) {
        state.client(&json!({"id":1, "method":"thread/start"}));
        state.backend(&json!({"id":1, "result":{"thread":{
            "id":id,"ephemeral":ephemeral,"status":{"type":"idle"}
        }}}));
    }

    #[test]
    fn reject_switch_with_two_persistent_threads() {
        let mut state = State::default();
        start(&mut state, "first", false);
        state.backend(&json!({"method":"turn/started","params":{"threadId":"first"}}));
        start(&mut state, "second", false);
        assert!(state.switchable_thread().is_none());
        state.backend(&json!({"method":"turn/completed","params":{"threadId":"first"}}));
        assert!(state.switchable_thread().is_none());
    }

    #[test]
    fn ephemeral_titles_do_not_replace_the_interactive_thread() {
        let mut state = State::default();
        start(&mut state, "first", false);
        start(&mut state, "title", true);
        assert_eq!(state.switchable_thread(), Some("first"));
        state.backend(&json!({"id":2,"method":"item/commandExecution/requestApproval"}));
        assert!(state.switchable_thread().is_none());
        state.client(&json!({"id":2,"result":{}}));
        assert_eq!(state.switchable_thread(), Some("first"));
    }
}
