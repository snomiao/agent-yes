//! The `ayrs` daemon's HTTP API: output stream, input, and size negotiation.

use std::{
    io::{BufRead, BufReader},
    sync::mpsc::{self, Receiver, RecvTimeoutError, Sender},
    thread,
    time::Duration,
};

use serde_json::{json, Value};

pub type Error = Box<dyn std::error::Error + Send + Sync>;

/// Something the network threads have to tell the window.
#[derive(Debug)]
pub enum Event {
    /// The stream (re)started; this replaces everything on screen.
    Snapshot(String),
    Output(String),
    /// The size the daemon settled on for this agent's terminal.
    Size(u16, u16),
    /// Trouble to show in the title, or `None` once it is over.
    Trouble(Option<String>),
}

#[derive(Clone)]
pub struct Client {
    http: ureq::Agent,
    base: String,
    token: String,
}

impl Client {
    pub fn new(base: &str, token: &str) -> Self {
        let http = ureq::Agent::config_builder()
            .no_delay(true)
            // Loopback traffic must not be sent to a proxy, least of all the token.
            .proxy(None)
            .timeout_connect(Some(Duration::from_secs(5)))
            // The daemon pings idle streams every 15 s.
            .timeout_per_read(Some(Duration::from_secs(45)))
            .build()
            .new_agent();
        Self {
            http,
            base: base.trim_end_matches('/').into(),
            token: format!("Bearer {token}"),
        }
    }

    fn get(&self, path: &str) -> Result<ureq::Body, Error> {
        let url = format!("{}{path}", self.base);
        Ok(self
            .http
            .get(url)
            .header("authorization", &self.token)
            .call()?
            .into_body())
    }

    fn get_json(&self, path: &str) -> Result<Value, Error> {
        Ok(serde_json::from_reader(self.get(path)?.as_reader())?)
    }

    fn post(&self, path: &str, body: &Value) -> Result<(), Error> {
        self.http
            .post(format!("{}{path}", self.base))
            .header("authorization", &self.token)
            .header("content-type", "application/json")
            .send(body.to_string())?
            .into_body()
            // Read to the end so the connection can be reused.
            .read_to_string()?;
        Ok(())
    }

    pub fn agents(&self) -> Result<Vec<Value>, Error> {
        Ok(self
            .get_json("/api/ls")?
            .as_array()
            .cloned()
            .unwrap_or_default())
    }

    /// The agent's pid and terminal size, for a pid or keyword.
    pub fn size(&self, agent: &str) -> Result<(u32, Option<(u16, u16)>), Error> {
        let v = self.get_json(&format!("/api/size/{}", escape(agent)))?;
        let pid = v["pid"].as_u64().ok_or("the daemon sent no pid")? as u32;
        let dim = |k: &str| {
            v[k].as_u64()
                .and_then(|n| u16::try_from(n).ok())
                .filter(|&n| n > 0)
        };
        Ok((pid, dim("cols").zip(dim("rows"))))
    }
}

fn escape(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b'.' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Follows the agent's raw output, reconnecting for as long as `emit` returns true.
pub fn follow(client: Client, pid: u32, emit: impl Fn(Event) -> bool + Send + 'static) {
    thread::spawn(move || {
        let mut wait = Duration::from_millis(250);
        loop {
            let why = match client.get(&format!("/api/tail/{pid}?raw=1")) {
                Ok(body) => {
                    if !emit(Event::Trouble(None)) {
                        return;
                    }
                    wait = Duration::from_millis(250);
                    match read_events(BufReader::with_capacity(1 << 16, body.into_reader()), &emit)
                    {
                        Ok(true) => "stream ended".to_string(),
                        Ok(false) => return,
                        Err(e) => e.to_string(),
                    }
                }
                Err(e) => e.to_string(),
            };
            if !emit(Event::Trouble(Some(format!("reconnecting: {why}")))) {
                return;
            }
            thread::sleep(wait);
            wait = (wait * 2).min(Duration::from_secs(5));
        }
    });
}

/// Parses `data: "<json string>"` events. Returns false when `emit` declined one.
fn read_events(mut from: impl BufRead, emit: &impl Fn(Event) -> bool) -> Result<bool, Error> {
    let mut line = Vec::new();
    let mut first = true;
    loop {
        line.clear();
        if from.read_until(b'\n', &mut line)? == 0 {
            return Ok(true);
        }
        let Some(data) = line.strip_prefix(b"data:") else {
            continue;
        }; // ping or blank
        let text: String = serde_json::from_slice(data)?;
        let event = if first {
            Event::Snapshot(text)
        } else {
            Event::Output(text)
        };
        first = false;
        if !emit(event) {
            return Ok(false);
        }
    }
}

/// Sends keystrokes one request at a time, so they cannot overtake each other.
/// Whatever is typed while a request is in flight goes out together in the next.
pub fn typist(
    client: Client,
    pid: u32,
    emit: impl Fn(Event) -> bool + Send + 'static,
) -> Sender<String> {
    let (tx, rx) = mpsc::channel::<String>();
    thread::spawn(move || {
        let mut failed = false;
        while let Ok(mut msg) = rx.recv() {
            msg.extend(rx.try_iter());
            let body =
                json!({ "keyword": pid.to_string(), "msg": msg, "code": "none", "raw": true });
            // Not retried: the agent may have received it, and typing twice is
            // worse than showing that a key was lost.
            let result = client.post("/api/send", &body);
            if failed || result.is_err() {
                emit(Event::Trouble(
                    result
                        .as_ref()
                        .err()
                        .map(|e| format!("input not sent: {e}")),
                ));
            }
            failed = result.is_err();
        }
    });
    tx
}

/// Tells the daemon how much room this window has and watches the size it picks
/// (the smallest viewer wins). Dropping the sender withdraws our claim.
pub struct Sizer {
    tx: Option<Sender<(u16, u16)>>,
    done: Option<thread::JoinHandle<()>>,
}

impl Sizer {
    pub fn start(client: Client, pid: u32, emit: impl Fn(Event) -> bool + Send + 'static) -> Self {
        let (tx, rx) = mpsc::channel();
        let done = thread::spawn(move || negotiate(&client, pid, &rx, &emit));
        Self {
            tx: Some(tx),
            done: Some(done),
        }
    }

    pub fn room(&self, cols: u16, rows: u16) {
        if let Some(tx) = &self.tx {
            let _ = tx.send((cols, rows));
        }
    }
}

impl Drop for Sizer {
    fn drop(&mut self) {
        self.tx = None;
        if let Some(t) = self.done.take() {
            let _ = t.join();
        }
    }
}

fn negotiate(client: &Client, pid: u32, rx: &Receiver<(u16, u16)>, emit: &impl Fn(Event) -> bool) {
    let viewer = format!("native-{}", std::process::id());
    let path = "/api/presence";
    let (mut room, mut size) = (None, None);
    let mut tick = 0u32;
    loop {
        let changed = match rx.recv_timeout(Duration::from_millis(500)) {
            Ok(new) => {
                let new = Some(rx.try_iter().last().unwrap_or(new));
                std::mem::replace(&mut room, new) != new
            }
            Err(RecvTimeoutError::Timeout) => false,
            Err(RecvTimeoutError::Disconnected) => break,
        };
        // A claim expires after 12 s without a refresh.
        if let Some((cols, rows)) = room.filter(|_| changed || tick.is_multiple_of(8)) {
            let cap = json!({ "cols": cols, "rows": rows });
            let _ = client.post(
                path,
                &json!({ "viewer": viewer, "agent": pid, "cols": cols, "rows": rows, "cap": cap }),
            );
        }
        tick += 1;
        if let Ok((_, Some(new))) = client.size(&pid.to_string()) {
            if size.replace(new) != Some(new) && !emit(Event::Size(new.0, new.1)) {
                break;
            }
        }
    }
    if room.is_some() {
        let _ = client.post(path, &json!({ "viewer": viewer, "agent": null }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn stream_starts_with_a_snapshot_and_skips_pings() {
        let got = RefCell::new(Vec::new());
        let sse = b"data: \"old\\u001b[0m\"\n\n: ping\n\ndata: \"\\u65e5\\r\\n\"\n\n";
        let more = read_events(&sse[..], &|e| {
            got.borrow_mut().push(format!("{e:?}"));
            true
        });
        assert!(more.unwrap());
        assert_eq!(
            *got.borrow(),
            [r#"Snapshot("old\u{1b}[0m")"#, r#"Output("日\r\n")"#]
        );
    }

    #[test]
    fn keywords_are_escaped_in_paths() {
        assert_eq!(escape("a b/c?日"), "a%20b%2Fc%3F%E6%97%A5");
    }
}
