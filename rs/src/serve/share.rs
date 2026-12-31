// `ayrs serve --webrtc` host peer — Rust port of ts/share.ts. Connects to the
// signaling server as a room host and bridges each browser peer's WebRTC
// DataChannel to the native API handler (serve/api.rs), no HTTP port needed.
//
// Coexistence: the room persists in `~/.agent-yes/.share-room-ayrs` — a
// DIFFERENT file from the TS daemon's `.share-room` — so the Rust host never
// steals the signaling room out from under a running `ay serve --webrtc`.
use super::agent_share::Scope;
use super::api;
use super::e2e;
use anyhow::{anyhow, bail, Context, Result};
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, watch, Mutex};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
use webrtc::data_channel::data_channel_message::DataChannelMessage;
use webrtc::data_channel::RTCDataChannel;
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::RTCPeerConnection;

const SUB: &str = "ay-signal-1";
pub const DEFAULT_SIGHOST: &str = "s.agent-yes.com";
const HOST_HEARTBEAT_MS: u64 = 20_000;
const SIG_REFRESH_MS: u64 = 4 * 60_000;
/// Ceiling on opening the signaling socket (TCP + TLS + WebSocket upgrade +
/// hello) and on any single write to it. The reconnect loop only retries on an
/// `Err`; a handshake that stalls without erroring (an edge proxy that accepts
/// and never answers the upgrade, typically right after a network change) used
/// to park the host outside its room forever — alive, silent, unreachable. The
/// heartbeat can't catch it: it only starts once the socket is open.
#[cfg(not(test))]
const SIG_IO_TIMEOUT: Duration = Duration::from_secs(15);
#[cfg(test)]
const SIG_IO_TIMEOUT: Duration = Duration::from_millis(500);
/// Ceiling on one peer's WebRTC setup / answer handling. webrtc-rs can block
/// indefinitely on its internal locks; without a ceiling a single stuck peer
/// leaks its task and its UDP sockets forever. Generous — this is a crash
/// barrier, not a latency budget.
const PEER_OP_TIMEOUT_MS: u64 = 30_000;
/// Ceiling on tearing one peer down, for the same reason.
const PEER_CLOSE_TIMEOUT_MS: u64 = 10_000;
/// How long a peer may sit between `peer-join` and key-confirmed before it is
/// torn down. This is the leak the two timeouts above do NOT cover: a browser
/// that closes its tab mid-handshake, or vanishes across the 4-minute signaling
/// refresh so no `peer-leave` ever arrives, leaves a peer whose every webrtc-rs
/// call has returned promptly — and whose task then waits in `rx.recv()` for a
/// command that never comes. Its RTCPeerConnection never leaves `New`, so the
/// Failed/Disconnected callback never fires, and `Mailboxes` deliberately
/// outlives signaling sessions, so nothing prunes it. Each such peer keeps its
/// ICE UDP sockets for the life of the process. Measured on one host: 501
/// `peer-join` against 234 `key-confirmed` over the log's lifetime, and a
/// launchd-supervised `ayrs serve` that ran out of file descriptors (256 soft)
/// after ~a day, at which point even DNS lookups failed and the share was dead.
/// A real handshake completes in a few seconds; this is a crash barrier.
const PEER_SETUP_DEADLINE_MS: u64 = 60_000;
const STUN_URL: &str = "stun:stun.l.google.com:19302";

/// Credential lifetime requested from Cloudflare, seconds. Short on purpose:
/// the servers ride in every offer, so any holder of a share link can relay
/// for this long. Keep it short; do not widen it.
const TURN_TTL_SECS: u64 = 3600;

/// Short-lived Cloudflare TURN credentials, minted from a long-term TURN key,
/// so a viewer can RELAY when no direct path exists (symmetric NAT / CGNAT —
/// an office NAT in front of this host is exactly that). Mirrors ts/share.ts
/// `getIceServers`: enabled by `CF_TURN_KEY_ID` + `CF_TURN_API_TOKEN`
/// (Cloudflare dashboard: Realtime → TURN), STUN-only otherwise and on any
/// error, cached until shortly before expiry. Without this the Rust host
/// offered STUN only, so a viewer on another network could reach the
/// signaling server, get the offer, and then time out on ICE.
///
/// Returned as the JSON the offer carries (`[{urls, username, credential}]`);
/// `rtc_ice_servers` turns the same value into the peer-connection config so
/// both sides gather against the same servers.
async fn ice_servers_json() -> Value {
    static CACHE: Mutex<Option<(Value, std::time::Instant)>> = Mutex::const_new(None);
    let key_id = std::env::var("CF_TURN_KEY_ID")
        .ok()
        .filter(|s| !s.is_empty());
    let token = std::env::var("CF_TURN_API_TOKEN")
        .ok()
        .filter(|s| !s.is_empty());
    let (Some(key_id), Some(token)) = (key_id, token) else {
        return json!([{ "urls": STUN_URL }]);
    };
    {
        let cache = CACHE.lock().await;
        if let Some((v, exp)) = cache.as_ref() {
            if *exp > std::time::Instant::now() {
                return v.clone();
            }
        }
    }
    let fetched = tokio::task::spawn_blocking(move || fetch_cloudflare_ice(&key_id, &token))
        .await
        .unwrap_or_else(|e| Err(anyhow!("join: {e}")));
    match fetched {
        Ok(servers) => {
            let exp =
                std::time::Instant::now() + Duration::from_secs(TURN_TTL_SECS.saturating_sub(300)); // refresh ~5 min early
            *CACHE.lock().await = Some((servers.clone(), exp));
            servers
        }
        Err(e) => {
            eprintln!("[ayrs share] Cloudflare TURN credential fetch failed; using STUN only: {e}");
            json!([{ "urls": STUN_URL }])
        }
    }
}

/// POST https://rtc.live.cloudflare.com/v1/turn/keys/<key>/credentials/generate-ice-servers
/// → `{ "iceServers": [ {urls, username, credential}, … ] }`. Blocking (ureq);
/// the caller runs it on the blocking pool.
fn fetch_cloudflare_ice(key_id: &str, token: &str) -> Result<Value> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(5)))
        .build()
        .into();
    let url = format!(
        "https://rtc.live.cloudflare.com/v1/turn/keys/{key_id}/credentials/generate-ice-servers"
    );
    let mut resp = agent
        .post(&url)
        .header("Authorization", &format!("Bearer {token}"))
        .send_json(json!({ "ttl": TURN_TTL_SECS }))
        .context("Cloudflare TURN request")?;
    let body: Value = resp
        .body_mut()
        .read_json()
        .context("Cloudflare TURN response")?;
    match body.get("iceServers") {
        Some(Value::Array(a)) if !a.is_empty() => Ok(Value::Array(a.clone())),
        _ => bail!("Cloudflare TURN response carried no iceServers"),
    }
}

/// The peer-connection form of `ice_servers_json`. Tolerates `urls` as a
/// string or an array (Cloudflare sends an array); drops entries without urls.
fn rtc_ice_servers(v: &Value) -> Vec<RTCIceServer> {
    let mut out = Vec::new();
    for s in v.as_array().into_iter().flatten() {
        let urls: Vec<String> = match s.get("urls") {
            Some(Value::String(u)) => vec![u.clone()],
            Some(Value::Array(a)) => a
                .iter()
                .filter_map(|u| u.as_str().map(String::from))
                .collect(),
            _ => Vec::new(),
        };
        if urls.is_empty() {
            continue;
        }
        out.push(RTCIceServer {
            urls,
            username: s
                .get("username")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            credential: s
                .get("credential")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            ..Default::default()
        });
    }
    if out.is_empty() {
        out.push(RTCIceServer {
            urls: vec![STUN_URL.to_string()],
            ..Default::default()
        });
    }
    out
}
const MAX_ROTATES: u32 = 5;
/// How long to wait between re-checks while parked behind a live room holder.
///
/// The only thing this poll does is one `kill(pid, 0)`, so the cost of a short
/// interval is nil; what sets the floor is the OS supervisor. Under launchd
/// (`KeepAlive = true`) a daemon that exits immediately is relaunched
/// immediately, and the old fail-fast claim turned that into a fork/exec storm:
/// tens of thousands of spawn→refuse→exit cycles, each one a fresh Gatekeeper
/// exec evaluation, which shows up as sustained system-wide CPU burn in
/// `syspolicyd` plus a multi-megabyte error log of the same refusal line.
/// Parking in-process removes the churn entirely, so the interval only trades
/// takeover latency after the holder dies. 5s keeps that handoff well under the
/// signaling server's host-heartbeat window while polling ~12x/min.
const CLAIM_RETRY_INTERVAL: Duration = Duration::from_secs(5);

fn global_dir() -> PathBuf {
    if let Ok(h) = std::env::var("AGENT_YES_HOME") {
        return PathBuf::from(h);
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".agent-yes")
}

fn share_room_path() -> PathBuf {
    global_dir().join(".share-room-ayrs")
}

pub struct RoomUrl {
    pub room: String,
    pub token: String, // "e1.<64hex>"
    pub host: String,
    /// The room's join secret, when the URL is a HOST link
    /// (`webrtc://room:e1.<view>:j1.<join>@host`); see room_member.rs.
    pub join: Option<String>,
}

pub fn format_room_url(room: &RoomUrl) -> String {
    format!("webrtc://{}:{}@{}", room.room, room.token, room.host)
}

/// What a log gets instead of a room link: the room id, without its secret.
fn link_not_logged(room: &str) -> String {
    format!(
        "room {room} (the link carries its secret, so it is not logged; `ay serve status --show` prints it)"
    )
}

// The errors below never echo `s`: it carries the room secret, and they land
// in the service log.
pub fn parse_share_url(s: &str) -> Result<RoomUrl> {
    // webrtc://room:token@host
    let rest = s
        .strip_prefix("webrtc://")
        .ok_or_else(|| anyhow!("bad --webrtc url (want webrtc://room:token@host)"))?;
    let (roomtok, host) = rest
        .rsplit_once('@')
        .ok_or_else(|| anyhow!("bad --webrtc url: missing @host"))?;
    let (room, token) = roomtok
        .split_once(':')
        .ok_or_else(|| anyhow!("bad --webrtc url: missing :token"))?;
    if room.is_empty() || token.is_empty() || host.is_empty() {
        bail!("bad --webrtc url: empty room, token or host");
    }
    let (token, join) = match token.split_once(":j1.") {
        Some((t, j)) => (t, Some(format!("j1.{j}"))),
        None => (token, None),
    };
    Ok(RoomUrl {
        room: room.into(),
        token: token.into(),
        host: host.into(),
        join,
    })
}

pub(super) fn mint_room(host: &str) -> RoomUrl {
    RoomUrl {
        room: format!("r{}", e2e::random_hex(6)),
        token: format!("{}{}", e2e::MARKER, e2e::random_hex(32)),
        host: host.to_string(),
        join: None,
    }
}

fn persist_room(r: &RoomUrl) {
    let _ = std::fs::create_dir_all(global_dir());
    let url = format_room_url(r);
    let _ = std::fs::write(share_room_path(), &url);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(share_room_path(), std::fs::Permissions::from_mode(0o600));
    }
}

pub fn load_or_create_room(sighost: &str) -> RoomUrl {
    if let Ok(url) = std::fs::read_to_string(share_room_path()) {
        if let Ok(r) = parse_share_url(url.trim()) {
            if r.token.starts_with(e2e::MARKER) {
                return r;
            }
        }
    }
    let r = mint_room(sighost);
    persist_room(&r);
    r
}

/// The browser console URL for a room (mirrors ts/share.ts formatShareLink).
pub fn format_share_link(room: &str, s: &str, host: &str) -> String {
    if host == DEFAULT_SIGHOST {
        format!("https://agent-yes.com/w/#{room}:{}{s}", e2e::MARKER)
    } else {
        format!("http://localhost:7778/w/#{room}:{}{s}@{host}", e2e::MARKER)
    }
}

/// Resolve the exact room and browser link an installed service will use.
pub fn resolve_share_urls(url: Option<&str>, sighost: &str) -> Result<(String, String)> {
    let room = match url {
        Some(url) if !url.is_empty() => parse_share_url(url)?,
        _ => load_or_create_room(sighost),
    };
    let (secret, encrypted) = e2e::parse_secret(&room.token)?;
    if !encrypted {
        bail!("refusing to host an unencrypted room");
    }
    let browser_url = format_share_link(&room.room, &secret, &room.host);
    Ok((format_room_url(&room), browser_url))
}

/// `ayrs serve join-secret`: what a worker needs to join this host's room
/// (or the `--webrtc` one) as a member. Minting the secret is what makes the
/// room require it: the running host starts sending it at its next re-hello.
pub fn print_join_secret(url: Option<&str>, sighost: &str) -> Result<()> {
    let room = match url {
        Some(u) if !u.is_empty() => parse_share_url(u)?,
        _ => load_or_create_room(sighost),
    };
    let (secret, encrypted) = e2e::parse_secret(&room.token)?;
    if !encrypted {
        bail!("refusing to share an unencrypted room");
    }
    let j = super::room_member::join_secret_or_mint(&room.room)?;
    // One value for members: the view link with the join secret appended
    // (`…#<room>:e1.<view>:j1.<join>`). Viewers get the plain view link.
    println!(
        "AY_ROOM={}",
        format_share_link(&room.room, &format!("{secret}:{j}"), &room.host)
    );
    eprintln!(
        "Run each member with: AY_NAME=<name> ay serve --webrtc \"$AY_ROOM\" --join\n\
         AY_ROOM above is the HOST link: it lets a machine host in this room, so keep it private.\n\
         Viewers use the view link: {}",
        format_share_link(&room.room, &secret, &room.host)
    );
    Ok(())
}

// ---- per-peer state ----------------------------------------------------------

struct Peer {
    pc: Arc<RTCPeerConnection>,
    /// Sealed-frame sender task input: (flags, envelope). Sealing is serialized
    /// by the single sender task so wire order == counter order.
    out_tx: mpsc::UnboundedSender<(u8, Value)>,
    /// Raw offer SDP as sent to the browser (transcript-hash input).
    offer_sdp: String,
    /// In-flight request tasks by envelope id, for {t:"abort"}.
    reqs: HashMap<String, tokio::task::JoinHandle<()>>,
    crypto: Option<Arc<PeerCrypto>>,
    recv: e2e::RecvState,
    my_nonce: String,
    confirmed_in: bool,
    confirmed_out: bool,
    confirmed: bool,
    relay: RelayState,
}

/// The signaling relay (AGENT_YES_SIGNAL_RELAY=1 on both ends; off by
/// default): when no data channel comes up, the viewer sends the same sealed
/// frames over the signaling socket as `{type:"relay", to, data}`, and once
/// one arrives this peer answers the same way. The signaling server only sees
/// ciphertext, but every frame passes through it (and wakes its Durable
/// Object), so it is the last resort for hosts no direct path reaches.
#[derive(Default)]
struct RelayState {
    /// Frames go over signaling instead of the data channel.
    on: Arc<std::sync::atomic::AtomicBool>,
    /// Our confirm nonce went out (on data-channel open, or first relay frame).
    nonce_sent: Arc<std::sync::atomic::AtomicBool>,
    /// The peer's inbound frame queue, for relayed frames.
    in_tx: Option<mpsc::UnboundedSender<Vec<u8>>>,
}

pub fn signal_relay_enabled() -> bool {
    matches!(
        std::env::var("AGENT_YES_SIGNAL_RELAY")
            .as_deref()
            .map(str::trim),
        Ok("1") | Ok("true") | Ok("yes")
    )
}

struct PeerCrypto {
    keys: e2e::DirKeys,
    th: [u8; 32],
}

type Peers = Arc<Mutex<HashMap<String, Peer>>>;

/// One peer's serialized work queue. The signaling loop only ever *sends* these
/// — it never awaits WebRTC work itself (see `dispatch_signal`).
enum PeerCmd {
    /// Build the RTCPeerConnection and send the offer (`peer-join`).
    Start,
    /// Apply the browser's answer SDP and derive the direction keys.
    Answer(String),
    /// Trickle-ICE candidate from the browser.
    Candidate(Box<RTCIceCandidateInit>),
}

/// Per-peer command channels, keyed by peer id. Lives in `run_share` (NOT in
/// `connect_once`) so peer tasks survive the 4-minute signaling refresh.
///
/// LOCK RULE: this mutex is held for map operations only — insert, get+clone,
/// remove — and NEVER across a WebRTC await. That invariant is what keeps the
/// signaling loop unwedgeable: every path that touches it completes promptly.
type Mailboxes = Arc<Mutex<HashMap<String, mpsc::UnboundedSender<PeerCmd>>>>;

/// Messages from callbacks/tasks back to the signaling writer.
enum SigOut {
    Send(String),
}

pub struct ShareConfig {
    pub url: Option<String>,
    pub sighost: String,
    /// Host `url`'s room as one more member next to its other hosts, which
    /// takes the room's join secret (see room_member.rs).
    pub join: bool,
    /// The serve token, loaded once by the caller for every transport
    /// (`api::load_or_create_token`), so the room host and the HTTP server
    /// never hold different tokens.
    pub api_token: String,
    /// Token file backing `api_token`, when file-backed (None for inline
    /// `--token` / `AY_SERVE_TOKEN`). Watched during room claim waits so a
    /// rotated file exits promptly.
    pub token_file: Option<PathBuf>,
}

/// Path of the advisory lock recording which pid is hosting a given room.
fn room_lock_path(room: &str) -> std::path::PathBuf {
    global_dir().join(format!(".share-host-{room}.pid"))
}

/// Result of one non-blocking attempt at the room's advisory lock.
#[derive(Debug, PartialEq, Eq)]
enum ClaimOutcome {
    /// The lock file now records our pid; we are the room's host.
    Claimed,
    /// A different, still-live pid holds the room. Carries the holder so the
    /// caller can wait on it without re-parsing an error string.
    HeldBy(i32),
}

/// Two `ayrs` hosts in the same signaling room both answer every `peer-join`,
/// so each viewer's answer reaches the host that did *not* originate the offer
/// and blows up with "invalid proposed signaling state transition from stable".
/// Nothing recovers from that — the room just stops accepting viewers — so
/// never start a second host on a room that's already working.
///
/// This is the whole invariant, and none of the wrappers below relax it: they
/// only differ in what happens *after* a refusal (bail vs. park and retry).
fn try_claim_room_at(path: &std::path::Path) -> ClaimOutcome {
    if let Ok(txt) = std::fs::read_to_string(path) {
        if let Some(holder) = LockHolder::parse(&txt) {
            if holder.pid != std::process::id() as i32 && holder.is_running() {
                return ClaimOutcome::HeldBy(holder.pid);
            }
        }
    }
    if let Some(p) = path.parent() {
        std::fs::create_dir_all(p).ok();
    }
    std::fs::write(path, LockHolder::me().render()).ok();
    ClaimOutcome::Claimed
}

/// Who wrote a room lock file. The pid stays alone on the first line (the TS
/// `ay serve status` reads just that); the lines after it say which process it
/// was, because a bare pid outlives its meaning when ~/.agent-yes is a volume
/// that a recreated container mounts again. The new container numbers its
/// processes from 1, so the old holder's pid is often some unrelated process
/// there, or a thread of the new host itself, which `kill(pid, 0)` also
/// accepts. Either way the new host waited on a holder that was long gone.
#[derive(Debug, PartialEq, Eq)]
struct LockHolder {
    pid: i32,
    /// gethostname(); a container's is its own.
    host: Option<String>,
    /// Linux: boot id + start time of the process, which no later process
    /// with the same pid shares.
    start: Option<String>,
}

impl LockHolder {
    fn me() -> Self {
        let pid = std::process::id() as i32;
        LockHolder {
            pid,
            host: Some(crate::identity::raw_hostname()).filter(|h| !h.is_empty()),
            start: process_start(pid),
        }
    }

    fn render(&self) -> String {
        let mut s = self.pid.to_string();
        if let Some(h) = &self.host {
            s += &format!("\nhost={h}");
        }
        if let Some(t) = &self.start {
            s += &format!("\nstart={t}");
        }
        s + "\n"
    }

    /// Also reads the old format, a bare pid.
    fn parse(txt: &str) -> Option<Self> {
        let mut lines = txt.lines();
        let pid = lines
            .next()?
            .trim()
            .parse::<i32>()
            .ok()
            .filter(|p| *p > 0)?;
        let mut h = LockHolder {
            pid,
            host: None,
            start: None,
        };
        for l in lines {
            match l.split_once('=') {
                Some(("host", v)) => h.host = Some(v.to_string()),
                Some(("start", v)) => h.start = Some(v.to_string()),
                _ => {}
            }
        }
        Some(h)
    }

    /// Whether the process that wrote the lock still runs. A lock from another
    /// host name was written in another container or machine, whose pids mean
    /// nothing here.
    fn is_running(&self) -> bool {
        if self
            .host
            .as_ref()
            .is_some_and(|h| *h != crate::identity::raw_hostname())
        {
            return false;
        }
        if cfg!(target_os = "linux") {
            // A pid that is not a process (thread group leader) here, or one
            // that started at another time, is not the holder.
            let Some(now) = process_start(self.pid) else {
                return false;
            };
            if self.start.as_ref().is_some_and(|t| *t != now) {
                return false;
            }
        }
        crate::pid_store::is_process_alive(self.pid as u32)
    }
}

/// Linux: "<boot id>:<start time in clock ticks>" for a running process, None
/// when `pid` is not one (gone, or a thread of some process). Elsewhere None.
fn process_start(pid: i32) -> Option<String> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    let tgid = status
        .lines()
        .find_map(|l| l.strip_prefix("Tgid:"))?
        .trim()
        .parse::<i32>()
        .ok()?;
    if tgid != pid {
        return None;
    }
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // Field 22 (starttime); the command name in field 2 may hold spaces, so
    // count from the closing parenthesis.
    let start = stat.rsplit_once(')')?.1.split_whitespace().nth(19)?;
    let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").unwrap_or_default();
    Some(format!("{}:{start}", boot.trim()))
}

fn held_by_error(pid: i32, room: &str) -> anyhow::Error {
    anyhow!(
        "another ayrs host (pid {pid}) is already serving room {room}\n\
         running two hosts in one room breaks WebRTC answering for every viewer.\n\
         stop it first (`ay serve uninstall` removes a legacy scheduled-task or\n\
         service host too; or kill {pid}), or host a different room."
    )
}

/// Fail-fast claim: refuse immediately if the room is held by a live pid.
/// For callers that must not block (see the rotation path in `run_share`).
fn claim_room_at(path: &std::path::Path, room: &str) -> Result<()> {
    match try_claim_room_at(path) {
        ClaimOutcome::Claimed => Ok(()),
        ClaimOutcome::HeldBy(pid) => Err(held_by_error(pid, room)),
    }
}

/// Parking claim: wait for the incumbent host to go away, then take over.
///
/// Returning an error here would hand control back to the OS supervisor, which
/// (launchd `KeepAlive = true`, and equivalently under the other managers) just
/// relaunches us — spawn, refuse, exit, repeat, forever. That fork/exec storm is
/// far more damaging than the wait it was avoiding, so the daemon startup path
/// parks in-process instead: the invariant is still "exactly one host per room",
/// we simply queue for it rather than thrashing on it.
///
/// The banner is printed ONCE per distinct holder, not once per poll — the
/// per-attempt log line is precisely what grew the daemon's stderr log into
/// millions of identical rows.
///
/// Interruptibility: this awaits `tokio::time::sleep`, so a foreground run stays
/// killable with Ctrl-C under SIGINT's default disposition. Deliberately NOT a
/// `select!` on `tokio::signal::ctrl_c()` — awaiting that installs a
/// process-wide handler that outlives this loop and would silently make Ctrl-C
/// a no-op for the rest of the daemon's life (the `ayrs` binary installs no
/// signal handler of its own; see `rs/src/bin/ayrs.rs`).
async fn claim_room_blocking_at(
    path: &std::path::Path,
    room: &str,
    interval: Duration,
    still_current: &dyn Fn() -> Result<()>,
) -> Result<()> {
    let mut announced: Option<i32> = None;
    loop {
        match try_claim_room_at(path) {
            ClaimOutcome::Claimed => {
                if announced.is_some() {
                    eprintln!("[ayrs share] room {room} released — taking over as host");
                }
                return Ok(());
            }
            ClaimOutcome::HeldBy(pid) => {
                if announced != Some(pid) {
                    announced = Some(pid);
                    eprintln!(
                        "[ayrs share] {}\nwaiting for pid {pid} to exit (re-checking every {}s); \
                         this message is not repeated.",
                        held_by_error(pid, room),
                        interval.as_secs().max(1)
                    );
                }
                // With --port the HTTP server already serves this process's
                // token while it waits: stop as soon as that goes stale.
                still_current()?;
                tokio::time::sleep(interval).await;
            }
        }
    }
}

/// Daemon startup claim on the real lock path, with the production interval.
/// While it waits, a rotated serve token ends the wait with an error (see
/// TokenWatch) whenever `token_file` is file-backed.
async fn claim_room_blocking(
    room: &str,
    api_token: &str,
    token_file: Option<&std::path::Path>,
) -> Result<()> {
    match token_file {
        Some(path) => {
            let watch = TokenWatch::new(api_token, path.to_path_buf());
            let still_current = || watch.poll();
            claim_room_blocking_at(
                &room_lock_path(room),
                room,
                CLAIM_RETRY_INTERVAL,
                &still_current,
            )
            .await
        }
        None => {
            let always_ok = || Ok(());
            claim_room_blocking_at(
                &room_lock_path(room),
                room,
                CLAIM_RETRY_INTERVAL,
                &always_ok,
            )
            .await
        }
    }
}

const TOKEN_RESTART: &str =
    "exiting so that a restart loads the current token into both the HTTP server and the room host";

/// What the serve token file says about `loaded`, the token this process's
/// HTTP server already serves. Read-only: it never mints.
enum TokenState {
    Same,
    /// Changed or removed: the token was rotated.
    Rotated(anyhow::Error),
    /// Not proof of a rotation (a transient Windows sharing violation, say).
    Unreadable(std::io::Error),
}

fn token_state(loaded: &str, path: &std::path::Path) -> TokenState {
    match std::fs::read_to_string(path) {
        Ok(token) if token.trim() == loaded => TokenState::Same,
        Ok(_) => TokenState::Rotated(anyhow!(
            "the serve token in {} changed while waiting to host the room; {TOKEN_RESTART}",
            path.display()
        )),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => TokenState::Rotated(anyhow!(
            "the serve token file {} was removed (rotated) while waiting to host the room; \
             {TOKEN_RESTART}",
            path.display()
        )),
        Err(e) => TokenState::Unreadable(e),
    }
}

fn token_unreadable(path: &std::path::Path, e: std::io::Error) -> anyhow::Error {
    anyhow!(
        "the serve token file {} could not be read: {e}; {TOKEN_RESTART}",
        path.display()
    )
}

/// The token check on every poll of the claim wait: hosting with the old
/// token while the file holds a new one would answer every client with 401.
/// One unreadable read is let pass; two in a row end the wait.
struct TokenWatch<'a> {
    loaded: &'a str,
    path: PathBuf,
    unreadable: std::cell::Cell<u32>,
}

impl<'a> TokenWatch<'a> {
    fn new(loaded: &'a str, path: PathBuf) -> Self {
        TokenWatch {
            loaded,
            path,
            unreadable: std::cell::Cell::new(0),
        }
    }

    fn poll(&self) -> Result<()> {
        match token_state(self.loaded, &self.path) {
            TokenState::Same => {
                self.unreadable.set(0);
                Ok(())
            }
            TokenState::Rotated(e) => Err(e),
            TokenState::Unreadable(e) => {
                self.unreadable.set(self.unreadable.get() + 1);
                if self.unreadable.get() >= 2 {
                    Err(token_unreadable(&self.path, e))
                } else {
                    Ok(())
                }
            }
        }
    }
}

/// Err unless the serve token file still holds `loaded`. Checked once more
/// after the claim; an unreadable file is retried briefly without blocking
/// the runtime.
async fn ensure_token_unchanged(loaded: &str, path: &std::path::Path) -> Result<()> {
    let mut retries = 3;
    loop {
        match token_state(loaded, path) {
            TokenState::Same => return Ok(()),
            TokenState::Rotated(e) => return Err(e),
            TokenState::Unreadable(_) if retries > 0 => {
                retries -= 1;
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            TokenState::Unreadable(e) => return Err(token_unreadable(path, e)),
        }
    }
}

#[cfg(test)]
mod claim_tests {
    use super::*;

    #[tokio::test]
    async fn a_token_rotated_while_waiting_for_the_room_stops_the_host() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".serve-token");
        std::fs::write(&path, "synthetic-token-a\n").unwrap();
        ensure_token_unchanged("synthetic-token-a", &path)
            .await
            .unwrap();
        std::fs::write(&path, "synthetic-token-b").unwrap();
        let error = ensure_token_unchanged("synthetic-token-a", &path)
            .await
            .unwrap_err();
        assert!(
            error.to_string().contains("changed while waiting"),
            "{error}"
        );
        std::fs::remove_file(&path).unwrap();
        let error = ensure_token_unchanged("synthetic-token-a", &path)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("was removed"), "{error}");
        // Read-only: a missing file is not minted.
        assert!(!path.exists());
        // Unreadable (a directory where the file should be): retried, then
        // reported as such rather than as a rotation.
        std::fs::create_dir(&path).unwrap();
        let error = ensure_token_unchanged("synthetic-token-a", &path)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("could not be read"), "{error}");
    }

    #[test]
    fn the_wait_lets_one_unreadable_read_pass_but_not_two() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".serve-token");
        std::fs::write(&path, "synthetic-token-a").unwrap();
        let watch = TokenWatch::new("synthetic-token-a", path.clone());
        watch.poll().unwrap();
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap(); // unreadable, but not removed
        watch.poll().unwrap();
        std::fs::remove_dir(&path).unwrap();
        std::fs::write(&path, "synthetic-token-a").unwrap();
        watch.poll().unwrap(); // a good read resets the count
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        watch.poll().unwrap();
        let error = watch.poll().unwrap_err();
        assert!(error.to_string().contains("could not be read"), "{error}");
        // A rotation ends it at once.
        let rotated = TokenWatch::new("synthetic-token-a", dir.path().join("missing"));
        let error = rotated.poll().unwrap_err();
        assert!(error.to_string().contains("was removed"), "{error}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_parked_claim_stops_when_the_token_is_rotated() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("lock.pid");
        let token = dir.path().join(".serve-token");
        std::fs::write(&token, "synthetic-token-a").unwrap();
        // A live holder the claim would otherwise wait on for 30 s.
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        std::fs::write(&p, child.id().to_string()).unwrap();
        let rotate = {
            let token = token.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(100));
                std::fs::write(&token, "synthetic-token-b").unwrap();
            })
        };
        let watch = TokenWatch::new("synthetic-token-a", token.clone());
        let still_current = || watch.poll();
        let error = tokio::time::timeout(
            Duration::from_secs(10),
            claim_room_blocking_at(&p, "r1", Duration::from_millis(25), &still_current),
        )
        .await
        .expect("a rotated token must end the wait")
        .unwrap_err();
        let _ = child.kill();
        let _ = child.wait();
        rotate.join().unwrap();
        assert!(
            error.to_string().contains("changed while waiting"),
            "{error}"
        );
        // The live holder keeps the room.
        assert_eq!(held_pid(&p), child.id() as i32);
    }

    fn held_pid(p: &std::path::Path) -> i32 {
        LockHolder::parse(&std::fs::read_to_string(p).unwrap())
            .unwrap()
            .pid
    }

    #[test]
    fn the_lock_names_its_process_and_reads_the_old_format() {
        let me = LockHolder::me();
        assert_eq!(LockHolder::parse(&me.render()), Some(me));
        assert_eq!(
            LockHolder::parse("1111\n"),
            Some(LockHolder {
                pid: 1111,
                host: None,
                start: None
            })
        );
        assert_eq!(LockHolder::parse("not a pid"), None);
    }

    /// A recreated container that mounts the same ~/.agent-yes: the pid in
    /// the lock is alive here, but it is not the process that wrote it.
    #[test]
    fn a_live_pid_from_another_container_does_not_hold_the_room() {
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let pid = child.id() as i32;
        let elsewhere = LockHolder {
            pid,
            host: Some("old-container-1111".into()),
            start: None,
        };
        let here = LockHolder {
            pid,
            host: Some(crate::identity::raw_hostname()),
            start: process_start(pid),
        };
        let restarted = LockHolder {
            pid,
            host: here.host.clone(),
            start: Some("boot:1".into()),
        };
        let results = (
            elsewhere.is_running(),
            here.is_running(),
            restarted.is_running(),
        );
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!(results.0, false);
        assert_eq!(results.1, true);
        // Start times are only known on Linux.
        assert_eq!(results.2, !cfg!(target_os = "linux"));
    }

    /// The case that kept a fresh container's host waiting: the old pid is
    /// now one of this process's own threads.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_thread_id_is_not_a_holder() {
        let (tx, rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
        let t = std::thread::spawn(move || {
            tx.send(unsafe { libc::gettid() }).unwrap();
            let _ = done_rx.recv();
        });
        let tid = rx.recv().unwrap();
        assert!(crate::pid_store::is_process_alive(tid as u32));
        let holder = LockHolder {
            pid: tid,
            host: None,
            start: None,
        };
        let running = holder.is_running();
        done_tx.send(()).unwrap();
        t.join().unwrap();
        assert!(!running);
    }

    #[test]
    fn the_join_room_comes_from_the_env_in_either_spelling() {
        let v = format!("e1.{}", "ab".repeat(32));
        let j = format!("j1.{}", "cd".repeat(32));
        let w = format!("webrtc://r1:{v}@s.agent-yes.com");
        let env = |pairs: Vec<(&'static str, String)>| {
            move |k: &str| pairs.iter().find(|(n, _)| *n == k).map(|(_, v)| v.clone())
        };
        assert_eq!(room_url_from_env(env(vec![])).unwrap(), None);
        assert_eq!(
            room_url_from_env(env(vec![("AY_ROOM_URL", w.clone())])).unwrap(),
            Some(w.clone())
        );
        // AY_ROOM_URL wins; AY_ROOM may be the https host link join-secret prints.
        let host_link = format!("https://agent-yes.com/w/#r2:{v}:{j}");
        assert_eq!(
            room_url_from_env(env(vec![
                ("AY_ROOM", host_link.clone()),
                ("AY_ROOM_URL", w.clone())
            ]))
            .unwrap(),
            Some(w)
        );
        let u = room_url_from_env(env(vec![("AY_ROOM", host_link)]))
            .unwrap()
            .unwrap();
        let r = parse_share_url(&u).unwrap();
        assert_eq!(
            (r.room.as_str(), r.token.as_str(), r.host.as_str()),
            ("r2", v.as_str(), DEFAULT_SIGHOST)
        );
        assert_eq!(r.join.as_deref(), Some(j.as_str()));
        let dev = format!("http://localhost:7778/w/#r3:{v}@s.example");
        let r = parse_share_url(
            &room_url_from_env(env(vec![("AY_ROOM", dev)]))
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(r.host, "s.example");
        assert!(room_url_from_env(env(vec![("AY_ROOM_URL", "nope".into())])).is_err());
    }

    #[test]
    fn a_new_fleet_token_is_two_env_lines_in_the_expected_shapes() {
        let out = format_new_fleet_token(DEFAULT_SIGHOST).unwrap();
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines.len(), 2);
        let url = lines[0].strip_prefix("AY_ROOM_URL=").unwrap();
        let r = parse_share_url(url).unwrap();
        assert!(r.room.len() == 13 && r.room.starts_with('r'));
        assert!(r.room[1..].bytes().all(|b| b.is_ascii_hexdigit()));
        assert!(e2e::parse_secret(&r.token).unwrap().1);
        assert_eq!(r.host, DEFAULT_SIGHOST);
        assert!(r.join.is_none());
        let j = lines[1].strip_prefix("AY_JOIN_SECRET=").unwrap();
        assert!(e2e::derive_host_token(j, &r.room, &r.host).is_ok());
        assert_ne!(out, format_new_fleet_token(DEFAULT_SIGHOST).unwrap());
    }

    #[test]
    fn fleet_token_hosts_are_safe_unquoted_shell_values() {
        for host in [
            "s.example",
            "localhost:7778",
            "127.0.0.1:3478",
            "[::1]:7778",
            "s.example.",
        ] {
            let out = format_new_fleet_token(host).expect("valid signaling host");
            let url = out
                .lines()
                .next()
                .unwrap()
                .strip_prefix("AY_ROOM_URL=")
                .unwrap();
            assert_eq!(parse_share_url(url).unwrap().host, host);
        }
        for host in [
            "",
            "s.example space",
            "s.example;echo",
            "$(echo)",
            "s.example\n",
            "https://s.example",
            "s.example/path",
            "user@s.example",
            "s.example:0",
            "s.example:65536",
            "s.example:",
            "[invalid]:7778",
            "-bad.example",
            "s..example",
        ] {
            assert!(
                format_new_fleet_token(host).is_err(),
                "unsafe signaling host accepted"
            );
        }
    }

    #[test]
    fn a_host_link_carries_the_join_secret_apart_from_the_view_token() {
        let v = format!("e1.{}", "ab".repeat(32));
        let j = format!("j1.{}", "cd".repeat(32));
        let r = parse_share_url(&format!("webrtc://r1:{v}:{j}@s.example")).unwrap();
        assert_eq!(
            (r.token.as_str(), r.join.as_deref()),
            (v.as_str(), Some(j.as_str()))
        );
        let r = parse_share_url(&format!("webrtc://r1:{v}@s.example")).unwrap();
        assert_eq!((r.token.as_str(), r.join), (v.as_str(), None));
    }

    #[test]
    fn neither_a_parse_error_nor_the_logged_line_carries_the_secret() {
        let v = format!("e1.{}", "ab".repeat(32));
        for bad in [
            format!("https://agent-yes.com/w/#r1:{v}"),
            format!("webrtc://:{v}@s.example"),
            format!("webrtc://r1:{v}@"),
        ] {
            let err = format!("{:#}", parse_share_url(&bad).err().expect("must not parse"));
            assert!(!err.contains(&v), "{err}");
        }
        let logged = link_not_logged("r1");
        assert!(logged.starts_with("room r1 "), "{logged}");
        assert!(!logged.contains("e1."), "{logged}");
    }

    #[test]
    fn claims_a_free_room_and_records_our_pid() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("lock.pid");
        claim_room_at(&p, "r1").unwrap();
        assert_eq!(held_pid(&p), std::process::id() as i32);
    }

    #[test]
    fn takes_over_a_room_held_by_a_dead_pid() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("lock.pid");
        // pid 1 is alive but is not us; use an implausibly high dead pid instead.
        std::fs::write(&p, "4194303").unwrap();
        claim_room_at(&p, "r1").unwrap();
        assert_eq!(held_pid(&p), std::process::id() as i32);
    }

    #[test]
    fn refuses_a_room_held_by_a_live_pid() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("lock.pid");
        // A real live process that isn't us (pid 1 is unusable: kill(1,0) is
        // EPERM for a normal user, which reads as "dead").
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        std::fs::write(&p, child.id().to_string()).unwrap();
        let err = claim_room_at(&p, "r1").unwrap_err().to_string();
        let _ = child.kill();
        assert!(err.contains("already serving room r1"), "{err}");
    }

    #[test]
    fn reclaiming_our_own_room_is_a_no_op() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("lock.pid");
        claim_room_at(&p, "r1").unwrap();
        claim_room_at(&p, "r1").unwrap();
    }

    #[tokio::test]
    async fn blocking_claim_returns_immediately_for_a_free_room() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("lock.pid");
        // A free room must not sleep even once, so a tiny timeout is a real
        // assertion here rather than just a CI guard.
        tokio::time::timeout(
            Duration::from_secs(5),
            claim_room_blocking_at(&p, "r1", Duration::from_secs(3600), &|| Ok(())),
        )
        .await
        .expect("free room must not park")
        .unwrap();
        assert_eq!(held_pid(&p), std::process::id() as i32);
    }

    #[tokio::test]
    async fn blocking_claim_parks_then_takes_over_when_the_holder_exits() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("lock.pid");
        // Same live-process trick as `refuses_a_room_held_by_a_live_pid`: a real
        // short-lived child, never pid 1 (kill(1,0) is EPERM for a normal user,
        // which reads as "dead" and would make this test vacuous).
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        std::fs::write(&p, child.id().to_string()).unwrap();

        // The reap is load-bearing: a killed-but-unwaited child stays a zombie,
        // and `kill(zombie, 0)` keeps returning 0 — i.e. "alive" — so without
        // `wait()` the park loop would spin forever.
        let holder = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            let _ = child.kill();
            let _ = child.wait();
        });

        // Injected interval keeps the test at ~0.1s of real time; the outer
        // timeout turns any regression into a fast failure instead of a hung CI.
        tokio::time::timeout(
            Duration::from_secs(10),
            claim_room_blocking_at(&p, "r1", Duration::from_millis(25), &|| Ok(())),
        )
        .await
        .expect("park must take over once the holder exits")
        .unwrap();

        holder.join().unwrap();
        assert_eq!(held_pid(&p), std::process::id() as i32);
    }

    #[test]
    fn fail_fast_and_parking_claims_disagree_on_a_live_holder() {
        // The rotation call site depends on the fail-fast wrapper staying
        // fail-fast: same lock file, same live holder, but it returns an error
        // where `claim_room_blocking_at` would park. (It is a plain sync `fn`,
        // so "does not block" is enforced by its type, not by a timeout.)
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("lock.pid");
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        std::fs::write(&p, child.id().to_string()).unwrap();
        let err = claim_room_at(&p, "r1").unwrap_err().to_string();
        assert_eq!(
            try_claim_room_at(&p),
            ClaimOutcome::HeldBy(child.id() as i32)
        );
        let _ = child.kill();
        let _ = child.wait();
        assert!(err.contains("already serving room r1"), "{err}");
    }
}

/// Env names a `--join` host reads its room link from when `--webrtc` has no
/// value, so the link (it carries the view secret) stays out of argv / `ps`.
/// `AY_ROOM_URL` (what `ay serve join-secret --new` prints) wins over
/// `AY_ROOM` (the host link `ay serve join-secret` prints).
pub const ROOM_ENV: &[&str] = &["AY_ROOM_URL", "AY_ROOM"];

/// The room link from the environment (see [`ROOM_ENV`]), normalized to
/// `webrtc://room:e1.<view>[:j1.<join>]@host`.
pub fn room_url_from_env(get: impl Fn(&str) -> Option<String>) -> Result<Option<String>> {
    for k in ROOM_ENV {
        let Some(v) = get(k)
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
        else {
            continue;
        };
        return match normalize_room_link(&v) {
            Some(u) => Ok(Some(u)),
            None => bail!("{k} is not a room link (want webrtc://<room>:e1.<view>@<host>)"),
        };
    }
    Ok(None)
}

/// `webrtc://…` as-is, a console link `https://agent-yes.com/w/#room:e1.…`
/// / `http://localhost:7778/w/#room:e1.…@host`, or a `/room/#room=…&s=…` link
/// turned into `webrtc://…`.
pub fn normalize_room_link(v: &str) -> Option<String> {
    if v.starts_with("webrtc://") {
        return parse_share_url(v).ok().map(|_| v.to_string());
    }
    if let Some((base, frag)) = v.split_once("/w/#") {
        let (roomtok, host) = match frag.rsplit_once('@') {
            Some((rt, h)) => (rt, h.to_string()),
            None if base == "https://agent-yes.com" => (frag, DEFAULT_SIGHOST.to_string()),
            None => return None,
        };
        let u = format!("webrtc://{roomtok}@{host}");
        return parse_share_url(&u).ok().map(|_| u);
    }
    if v.starts_with("https://") || v.starts_with("http://") {
        if let Some((_, frag)) = v.split_once('#') {
            let frag = frag.strip_prefix('?').unwrap_or(frag);
            if frag.contains('=') && (frag.starts_with("room=") || frag.contains("&room=")) {
                let mut room = None;
                let mut s = None;
                let mut j = None;
                let mut sig = None;
                for pair in frag.split('&') {
                    if let Some((k, val)) = pair.split_once('=') {
                        match k {
                            "room" if !val.is_empty() => room = Some(val),
                            "s" if !val.is_empty() => s = Some(val),
                            "j" if !val.is_empty() => j = Some(val),
                            "sig" if !val.is_empty() => sig = Some(val),
                            _ => {}
                        }
                    }
                }
                if let (Some(room), Some(s)) = (room, s) {
                    let host = sig.unwrap_or(DEFAULT_SIGHOST);
                    let u = match j {
                        Some(join) => format!("webrtc://{room}:{s}:{join}@{host}"),
                        None => format!("webrtc://{room}:{s}@{host}"),
                    };
                    return parse_share_url(&u).ok().map(|_| u);
                }
            }
        }
    }
    None
}

/// `ayrs serve join-secret --new`: a fresh room link and join secret for a
/// fleet that shares one room with no creator. Writes nothing: every member
/// (this machine included) gets both from its environment.
fn validate_signaling_host(host: &str) -> Result<()> {
    let invalid =
        || anyhow!("invalid signaling host: use a hostname or IP address with an optional port");
    let (name, port) = if let Some(bracketed) = host.strip_prefix('[') {
        let (address, rest) = bracketed.split_once(']').ok_or_else(invalid)?;
        address
            .parse::<std::net::Ipv6Addr>()
            .map_err(|_| invalid())?;
        let port = if rest.is_empty() {
            None
        } else {
            Some(rest.strip_prefix(':').ok_or_else(invalid)?)
        };
        (None, port)
    } else {
        let (name, port) = host
            .split_once(':')
            .map_or((host, None), |(name, port)| (name, Some(port)));
        (Some(name), port)
    };
    if let Some(name) = name {
        let name = name.strip_suffix('.').unwrap_or(name);
        if name.is_empty()
            || name.len() > 253
            || name.split('.').any(|label| {
                label.is_empty()
                    || label.len() > 63
                    || !label.starts_with(|c: char| c.is_ascii_alphanumeric())
                    || !label.ends_with(|c: char| c.is_ascii_alphanumeric())
                    || !label
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
        {
            return Err(invalid());
        }
    }
    if let Some(port) = port {
        if !port.bytes().all(|b| b.is_ascii_digit())
            || port.parse::<u16>().ok().filter(|p| *p != 0).is_none()
        {
            return Err(invalid());
        }
    }
    Ok(())
}

pub fn format_new_fleet_token(sighost: &str) -> Result<String> {
    validate_signaling_host(sighost)?;
    let room = mint_room(sighost);
    Ok(format!(
        "AY_ROOM_URL={}\nAY_JOIN_SECRET={}\n",
        format_room_url(&room),
        e2e::mint_join_secret()
    ))
}

pub async fn run_share(mut cfg: ShareConfig) -> Result<()> {
    if cfg.join && cfg.url.is_none() {
        cfg.url = room_url_from_env(|k| std::env::var(k).ok())?;
    }
    let explicit = cfg.url.is_some();
    if cfg.join && !explicit {
        bail!(
            "--join needs the room's link: --webrtc <link> --join, or set AY_ROOM_URL \
             (`ay serve join-secret --new` mints one)"
        );
    }
    let mut room = match &cfg.url {
        Some(u) => parse_share_url(u)?,
        None => load_or_create_room(&cfg.sighost),
    };
    let (s, v2) = e2e::parse_secret(&room.token)?;
    if !v2 {
        bail!(
            "refusing to host an unencrypted room — delete ~/.agent-yes/.share-room-ayrs to rotate"
        );
    }
    let mut secret = s;
    // Startup claim → PARK. This is the path the OS supervisor re-runs, so
    // exiting here is what produced the relaunch storm. Waiting costs nothing:
    // the room is already being served correctly by the incumbent, and we take
    // over the moment it dies.
    claim_room_blocking(&room.room, &cfg.api_token, cfg.token_file.as_deref()).await?;
    let api_token = std::mem::take(&mut cfg.api_token);
    if let Some(ref token_file) = cfg.token_file {
        ensure_token_unchanged(&api_token, token_file).await?;
    }

    let peers: Peers = Arc::new(Mutex::new(HashMap::new()));
    // Outlives connect_once so a peer keeps its serialized task across the
    // 4-minute signaling refresh.
    let mailboxes: Mailboxes = Arc::new(Mutex::new(HashMap::new()));
    let mut rotates = 0u32;

    let link = format_share_link(&room.room, &secret, &room.host);
    eprintln!("[ayrs share] room {} via {}", room.room, room.host);
    println!(
        "{}",
        super::secret_line(
            &link,
            &link_not_logged(&room.room),
            super::stdout_is_terminal()
        )
    );
    // Fails here, before any signaling, when --join has no join secret.
    let me = super::room_member::for_room(&room.room, &room.host, cfg.join, room.join.as_deref())?;
    eprintln!(
        "[ayrs share] hosting as member h-{} ({}){}",
        me.host_id,
        me.name,
        if me.host_token.is_some() {
            ", with a join secret"
        } else {
            ""
        }
    );
    if let Some(line) = super::ice_net::init().await? {
        eprintln!("[ayrs share] {line}");
    }
    // Say once, up front, when only a relay or a published port can reach
    // this host; otherwise every viewer just times out on ICE with nothing in
    // this log.
    tokio::spawn(async {
        match tokio::task::spawn_blocking(super::nat_probe::probe).await {
            Ok(Ok(kind)) => {
                let configured = super::ice_net::is_configured();
                if let Some(w) = super::nat_probe::startup_warning(&kind, configured) {
                    eprintln!("[ayrs share] WARNING: {w}");
                }
            }
            Ok(Err(e)) => eprintln!("[ayrs share] NAT check skipped: {e:#}"),
            Err(_) => {}
        }
    });

    // The master room never cancels; the dummy sender stays alive for the loop.
    let (_cancel_tx, cancel_rx) = watch::channel(false);
    let scope = Arc::new(Scope::Full);
    loop {
        // Re-read every time: `ayrs serve join-secret` may have just minted
        // the secret, and a rotated room has none.
        let member =
            super::room_member::for_room(&room.room, &room.host, cfg.join, room.join.as_deref())?;
        match connect_once(
            &room,
            &secret,
            &api_token,
            Some(&member),
            peers.clone(),
            mailboxes.clone(),
            scope.clone(),
            cancel_rx.clone(),
        )
        .await
        {
            Ok(SessionEnd::Refresh) => {
                // periodic re-hello (see ts/share.ts SIG_REFRESH_MS rationale)
                continue;
            }
            Ok(SessionEnd::Rejected) => {
                if cfg.join {
                    bail!(
                        "room {} rejected this host (1008): the join secret does not match the room's, \
                         or the view link is wrong",
                        room.room
                    );
                }
                if explicit || rotates >= MAX_ROTATES {
                    bail!("room rejected by signaling server (1008) — delete ~/.agent-yes/.share-room-ayrs to rotate");
                }
                rotates += 1;
                room = mint_room(&room.host);
                secret = e2e::parse_secret(&room.token)?.0;
                persist_room(&room);
                // Rotation claim → FAIL FAST. `mint_room` just generated a
                // fresh random room id, so a live foreign holder here is a
                // collision or a bug, not the normal "the box already has a
                // host" case; parking would wait on something that will never
                // be released and hide the fault. Bailing does not resurrect
                // the relaunch storm either: `persist_room` above already
                // wrote the new room, so the supervisor's relaunch loads it
                // and lands on the PARKING startup claim instead.
                claim_room_at(&room_lock_path(&room.room), &room.room)?;
                let link = format_share_link(&room.room, &secret, &room.host);
                eprintln!(
                    "[ayrs share] room rotated: {}",
                    super::secret_line(
                        &link,
                        &link_not_logged(&room.room),
                        super::stderr_is_terminal()
                    )
                );
            }
            Ok(SessionEnd::Cancelled) => unreachable!("master room has no canceller"),
            Ok(SessionEnd::Dropped) => {
                tokio::time::sleep(Duration::from_millis(1000)).await;
            }
            Err(e) => {
                // The held-peer count is the gauge for the fd leak this loop
                // is most likely to be reporting: a `getaddrinfo` failure with
                // DNS otherwise fine means the process is out of descriptors.
                let held = peers.lock().await.len();
                eprintln!("[ayrs share] signaling error: {e:#} ({held} peers held)");
                tokio::time::sleep(Duration::from_millis(2000)).await;
            }
        }
    }
}

/// Resolve a room for a scoped (`Scope::Cwd`) WebRTC session: accept an
/// explicit room URL or mint a fresh unpersisted room, never reading or
/// writing master `.share-room-ayrs`.
fn resolve_scoped_room(url: Option<&str>, sighost: &str) -> Result<(RoomUrl, String)> {
    let room = match url {
        Some(u) if !u.is_empty() => parse_share_url(u)?,
        _ => mint_room(sighost),
    };
    let (secret, v2) = e2e::parse_secret(&room.token)?;
    if !v2 {
        bail!("refusing to host an unencrypted room");
    }
    Ok((room, secret))
}

/// Host a standalone scoped WebRTC room (`ay serve --webrtc --scope-cwd ...`).
/// Never touches master `.share-room-ayrs`, room claim locks, or `.serve-token`.
pub async fn run_scoped_share(
    mut url: Option<String>,
    sighost: String,
    join: bool,
    scope: Arc<Scope>,
) -> Result<()> {
    if join && url.is_none() {
        url = room_url_from_env(|k| std::env::var(k).ok())?;
    }
    if join && url.is_none() {
        bail!(
            "--join needs the room's link: --webrtc <link> --join, or set AY_ROOM_URL \
             (`ay serve join-secret --new` mints one)"
        );
    }
    let (room, secret) = resolve_scoped_room(url.as_deref(), &sighost)?;
    let member = if join {
        Some(super::room_member::for_room(
            &room.room,
            &room.host,
            true,
            room.join.as_deref(),
        )?)
    } else {
        None
    };

    let link = format_share_link(&room.room, &secret, &room.host);
    eprintln!("[ayrs share] scoped room {} via {}", room.room, room.host);
    println!(
        "{}",
        super::secret_line(
            &link,
            &link_not_logged(&room.room),
            super::stdout_is_terminal()
        )
    );
    if let Some(ref me) = member {
        eprintln!(
            "[ayrs share] hosting scoped member h-{} ({}){}",
            me.host_id,
            me.name,
            if me.host_token.is_some() {
                ", with a join secret"
            } else {
                ""
            }
        );
    }
    if let Some(line) = super::ice_net::init().await? {
        eprintln!("[ayrs share] {line}");
    }

    let (_cancel_tx, cancel_rx) = watch::channel(false);
    let peers: Peers = Arc::new(Mutex::new(HashMap::new()));
    let mailboxes: Mailboxes = Arc::new(Mutex::new(HashMap::new()));
    loop {
        match connect_once(
            &room,
            &secret,
            "",
            member.as_ref(),
            peers.clone(),
            mailboxes.clone(),
            scope.clone(),
            cancel_rx.clone(),
        )
        .await
        {
            Ok(SessionEnd::Refresh) => continue,
            Ok(SessionEnd::Cancelled) => return Ok(()),
            Ok(SessionEnd::Rejected) => {
                bail!(
                    "scoped room {} rejected by signaling server (1008)",
                    room.room
                );
            }
            Ok(SessionEnd::Dropped) => {
                tokio::time::sleep(Duration::from_millis(1000)).await;
            }
            Err(e) => {
                eprintln!("[ayrs share] scoped signaling error: {e:#}");
                tokio::time::sleep(Duration::from_millis(2000)).await;
            }
        }
    }
}

/// One scoped-share room (ts/agentShare.ts createScopedShare's startShare call):
/// fresh unpersisted room, no claim lock, no rotation — a 1008 reject is fatal
/// for the share rather than rotated, since the link was already handed out.
/// Runs until `cancel` flips (revoke / TTL expiry), then closes every peer so
/// browsers see an immediate DataChannel close.
pub async fn run_scoped_session(
    room: String,
    secret: String,
    sighost: String,
    scope: Arc<Scope>,
    mut cancel: watch::Receiver<bool>,
) {
    let room = RoomUrl {
        room,
        token: String::new(), // auth derives from the secret; token is unused here
        host: sighost,
        join: None,
    };
    let peers: Peers = Arc::new(Mutex::new(HashMap::new()));
    let mailboxes: Mailboxes = Arc::new(Mutex::new(HashMap::new()));
    loop {
        if *cancel.borrow() {
            break;
        }
        match connect_once(
            &room,
            &secret,
            "",
            None,
            peers.clone(),
            mailboxes.clone(),
            scope.clone(),
            cancel.clone(),
        )
        .await
        {
            Ok(SessionEnd::Refresh) => continue,
            Ok(SessionEnd::Cancelled) => break,
            Ok(SessionEnd::Rejected) => {
                eprintln!("[ayrs share] scoped room {} rejected by signaling server — share is dead until revoked/re-minted", room.room);
                break;
            }
            Ok(SessionEnd::Dropped) => {
                tokio::select! {
                    _ = cancel.changed() => {}
                    _ = tokio::time::sleep(Duration::from_millis(1000)) => {}
                }
            }
            Err(e) => {
                eprintln!("[ayrs share] scoped signaling error: {e:#}");
                tokio::select! {
                    _ = cancel.changed() => {}
                    _ = tokio::time::sleep(Duration::from_millis(2000)) => {}
                }
            }
        }
    }
    // Dropping every mailbox ends each peer task, which closes its own peer
    // connection; the sweep below is the backstop for a peer whose task had
    // already exited. Both halves are idempotent.
    mailboxes.lock().await.clear();
    let ids: Vec<String> = peers.lock().await.keys().cloned().collect();
    for id in ids {
        close_peer(&peers, &id).await;
    }
}

enum SessionEnd {
    Refresh,
    Rejected,
    Dropped,
    Cancelled,
}

async fn connect_once(
    room: &RoomUrl,
    secret: &str,
    api_token: &str,
    member: Option<&super::room_member::Member>,
    peers: Peers,
    mailboxes: Mailboxes,
    scope: Arc<Scope>,
    mut cancel: watch::Receiver<bool>,
) -> Result<SessionEnd> {
    let scheme = if room.host.starts_with("localhost") || room.host.starts_with("127.") {
        "ws"
    } else {
        "wss"
    };
    let url = format!("{scheme}://{}/{}", room.host, room.room);
    let mut req = url.clone().into_client_request()?;
    req.headers_mut().insert(
        "Sec-WebSocket-Protocol",
        SUB.parse().expect("static subprotocol header"),
    );
    let (ws, _resp) = tokio::time::timeout(SIG_IO_TIMEOUT, tokio_tungstenite::connect_async(req))
        .await
        .map_err(|_| anyhow!("timed out after {SIG_IO_TIMEOUT:?}"))
        .context("ws connect")?
        .context("ws connect")?;
    let (mut sink, mut stream) = ws.split();

    let auth_token = e2e::derive_auth_token(secret, &room.room, &room.host)?;
    let mut hello = json!({"type": "hello", "role": "host", "v": 2, "ver": env!("CARGO_PKG_VERSION"), "token": auth_token});
    if let Some(m) = member {
        // One member of a room that may have several hosts. A signaling
        // server without multi-host rooms ignores these fields.
        hello["multi"] = json!(true);
        hello["hostId"] = json!(m.host_id);
        hello["name"] = json!(m.name);
        if let Some(t) = &m.host_token {
            hello["hostToken"] = json!(t);
        }
    }
    tokio::time::timeout(
        SIG_IO_TIMEOUT,
        sink.send(Message::Text(hello.to_string().into())),
    )
    .await
    .map_err(|_| anyhow!("timed out after {SIG_IO_TIMEOUT:?}"))
    .context("hello")??;

    // signaling writer fan-in: peer tasks (ICE candidates, offers) → socket
    let (sig_tx, mut sig_rx) = mpsc::unbounded_channel::<SigOut>();

    let mut hb = tokio::time::interval(Duration::from_millis(HOST_HEARTBEAT_MS));
    hb.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let refresh = tokio::time::sleep(Duration::from_millis(SIG_REFRESH_MS));
    tokio::pin!(refresh);
    let mut last_recv = std::time::Instant::now();

    loop {
        tokio::select! {
            _ = cancel.changed() => {
                if *cancel.borrow() {
                    let _ = tokio::time::timeout(SIG_IO_TIMEOUT, sink.close()).await;
                    return Ok(SessionEnd::Cancelled);
                }
            }
            _ = &mut refresh => {
                let _ = tokio::time::timeout(SIG_IO_TIMEOUT, sink.close()).await;
                return Ok(SessionEnd::Refresh);
            }
            _ = hb.tick() => {
                if last_recv.elapsed() > Duration::from_millis(HOST_HEARTBEAT_MS * 2 + 5000) {
                    let _ = tokio::time::timeout(SIG_IO_TIMEOUT, sink.close()).await;
                    return Ok(SessionEnd::Dropped);
                }
                // A write that never drains (full send buffer, peer gone
                // silent) would block this select — and the dead-socket check
                // above with it — so a stuck write ends the session too.
                let ping = Message::Text(json!({"type":"ping"}).to_string().into());
                if tokio::time::timeout(SIG_IO_TIMEOUT, sink.send(ping)).await.is_err() {
                    return Ok(SessionEnd::Dropped);
                }
            }
            Some(out) = sig_rx.recv() => {
                match out {
                    SigOut::Send(text) => {
                        let msg = Message::Text(text.into());
                        if tokio::time::timeout(SIG_IO_TIMEOUT, sink.send(msg)).await.is_err() {
                            return Ok(SessionEnd::Dropped);
                        }
                    }
                }
            }
            msg = stream.next() => {
                let Some(msg) = msg else { return Ok(SessionEnd::Dropped) };
                let msg = match msg {
                    Ok(m) => m,
                    Err(_) => return Ok(SessionEnd::Dropped),
                };
                last_recv = std::time::Instant::now();
                match msg {
                    Message::Close(frame) => {
                        let code = frame.as_ref().map(|f| u16::from(f.code));
                        if code == Some(1008) {
                            return Ok(SessionEnd::Rejected);
                        }
                        if code == Some(4000) {
                            // Another process said hello with our host id.
                            eprintln!("[ayrs share] signaling: replaced by a newer connection of this host id");
                        }
                        return Ok(SessionEnd::Dropped);
                    }
                    Message::Text(t) => {
                        let Ok(m) = serde_json::from_str::<Value>(&t) else { continue };
                        dispatch_signal(
                            m,
                            &peers,
                            &mailboxes,
                            secret,
                            api_token,
                            &sig_tx,
                            &scope,
                        )
                        .await;
                    }
                    _ => {}
                }
            }
        }
    }
}

/// Route one signaling message to the peer it belongs to — and nothing else.
///
/// This runs INSIDE `connect_once`'s `tokio::select!`, alongside the heartbeat,
/// the dead-socket detector, the periodic refresh and (via the loop above it)
/// reconnection. Every one of those recovery mechanisms is starved for as long
/// as this function is awaiting, so it must never await anything of unbounded
/// duration. It previously awaited `start_peer` / `on_answer` / `close_peer`
/// directly — all of which await into webrtc-rs, which can block indefinitely on
/// its internal locks. One such block deafened the host permanently: peer-joins
/// piled up unread in the socket's receive queue (measured: 6875 bytes) while
/// the heartbeat that was supposed to notice the dead session never ran again.
///
/// So: per-peer work goes to that peer's own task via `PeerCmd`, and the sends
/// are non-blocking. A peer that wedges now wedges only itself.
async fn dispatch_signal(
    m: Value,
    peers: &Peers,
    mailboxes: &Mailboxes,
    secret: &str,
    api_token: &str,
    sig_tx: &mpsc::UnboundedSender<SigOut>,
    scope: &Arc<Scope>,
) {
    match m.get("type").and_then(|t| t.as_str()) {
        Some("pong") | Some("welcome") => {}
        Some("peer-join") => {
            let Some(peer_id) = m.get("peer").map(value_to_id) else {
                return;
            };
            let tx = {
                let mut map = mailboxes.lock().await;
                if map.contains_key(&peer_id) {
                    return; // duplicate join for a peer we're already serving
                }
                let (tx, rx) = mpsc::unbounded_channel();
                map.insert(peer_id.clone(), tx.clone());
                spawn_peer_task(
                    peer_id.clone(),
                    rx,
                    peers.clone(),
                    mailboxes.clone(),
                    secret.to_string(),
                    api_token.to_string(),
                    sig_tx.clone(),
                    scope.clone(),
                );
                tx
            };
            eprintln!("[ayrs share] peer-join {peer_id}");
            let _ = tx.send(PeerCmd::Start);
        }
        Some("answer") => {
            let Some(from) = m.get("from").map(value_to_id) else {
                return;
            };
            let sdp = m
                .get("sdp")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_string();
            send_cmd(mailboxes, &from, PeerCmd::Answer(sdp)).await;
        }
        Some("candidate") => {
            let Some(from) = m.get("from").map(value_to_id) else {
                return;
            };
            let Some(cand) = m.get("candidate") else {
                return;
            };
            let init: RTCIceCandidateInit = match serde_json::from_value(cand.clone()) {
                Ok(c) => c,
                Err(_) => return,
            };
            send_cmd(mailboxes, &from, PeerCmd::Candidate(Box::new(init))).await;
        }
        Some("peer-leave") => {
            if let Some(peer) = m.get("peer").map(value_to_id) {
                request_close(mailboxes, &peer).await;
            }
        }
        Some("relay") if signal_relay_enabled() => {
            let Some(from) = m.get("from").map(value_to_id) else {
                return;
            };
            use base64::Engine;
            let Some(frame) = m
                .get("data")
                .and_then(|d| d.as_str())
                .and_then(|d| base64::engine::general_purpose::STANDARD.decode(d).ok())
            else {
                return;
            };
            on_relay_frame(peers, &from, frame).await;
        }
        _ => {}
    }
}

/// A sealed frame the viewer relayed over signaling: switch the peer to the
/// relay (replies go the same way) and feed it to the peer's receiver.
async fn on_relay_frame(peers: &Peers, peer_id: &str, frame: Vec<u8>) {
    use std::sync::atomic::Ordering::SeqCst;
    let mut map = peers.lock().await;
    let Some(p) = map.get_mut(peer_id) else {
        return;
    };
    if !p.relay.on.swap(true, SeqCst) {
        eprintln!("[ayrs share] peer {peer_id}: no direct path, using the signaling relay");
    }
    if !p.relay.nonce_sent.swap(true, SeqCst) {
        let nonce = p.my_nonce.clone();
        let _ = p
            .out_tx
            .send((e2e::FLAG_CONFIRM, json!({"t":"confirm","nonce":nonce})));
    }
    if let Some(tx) = &p.relay.in_tx {
        let _ = tx.send(frame);
    }
}

/// Hand one command to a peer's task. Unbounded send → never blocks.
async fn send_cmd(mailboxes: &Mailboxes, peer_id: &str, cmd: PeerCmd) {
    let tx = mailboxes.lock().await.get(peer_id).cloned();
    if let Some(tx) = tx {
        let _ = tx.send(cmd);
    }
}

/// Ask a peer to tear down. Dropping the mailbox closes the command channel,
/// which ends that peer's task, and the task itself performs the actual
/// `close()`. Nothing outside the peer task ever closes an RTCPeerConnection —
/// that is what keeps `close()` off webrtc-rs callback stacks (see `close_peer`).
async fn request_close(mailboxes: &Mailboxes, peer_id: &str) {
    mailboxes.lock().await.remove(peer_id);
}

#[cfg(test)]
mod dispatch_tests {
    use super::*;

    /// A mailbox whose receiver is never drained — stands in for a peer stuck
    /// inside webrtc-rs. The receiver is returned so the channel stays open.
    fn wedged_peer(id: &str) -> (Mailboxes, mpsc::UnboundedReceiver<PeerCmd>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut map = HashMap::new();
        map.insert(id.to_string(), tx);
        (Arc::new(Mutex::new(map)), rx)
    }

    fn empty_peers() -> Peers {
        Arc::new(Mutex::new(HashMap::new()))
    }

    /// The property the wedge cost us: routing a signaling message must never
    /// wait on the peer it is routed to. Before the mailbox split, `answer`
    /// awaited `set_remote_description` right here in the signaling `select!`,
    /// so one peer blocking inside webrtc-rs stopped the heartbeat, the
    /// dead-socket detector and reconnection for every other peer too.
    #[tokio::test]
    async fn routing_never_waits_on_the_peer_it_routes_to() {
        let (mailboxes, _rx) = wedged_peer("stuck");
        let peers = empty_peers();
        let (sig_tx, _sig_rx) = mpsc::unbounded_channel();
        let scope = Arc::new(Scope::Full);

        for msg in [
            json!({"type":"answer","from":"stuck","sdp":"v=0\r\n"}),
            json!({"type":"candidate","from":"stuck","candidate":{"candidate":"","sdpMid":"0"}}),
            json!({"type":"peer-leave","peer":"stuck"}),
        ] {
            tokio::time::timeout(
                Duration::from_secs(5),
                dispatch_signal(
                    msg.clone(),
                    &peers,
                    &mailboxes,
                    "secret",
                    "token",
                    &sig_tx,
                    &scope,
                ),
            )
            .await
            .unwrap_or_else(|_| panic!("dispatch blocked on a wedged peer: {msg}"));
        }
    }

    /// Commands reach a peer in signaling order. This is what a bare
    /// `tokio::spawn` per message would lose — an answer could then be applied
    /// before the offer that produced it, or a candidate before the answer.
    #[tokio::test]
    async fn commands_keep_their_signaling_order() {
        let (mailboxes, mut rx) = wedged_peer("p");
        let peers = empty_peers();
        let (sig_tx, _sig_rx) = mpsc::unbounded_channel();
        let scope = Arc::new(Scope::Full);

        dispatch_signal(
            json!({"type":"answer","from":"p","sdp":"SDP-1"}),
            &peers,
            &mailboxes,
            "secret",
            "token",
            &sig_tx,
            &scope,
        )
        .await;
        dispatch_signal(
            json!({"type":"candidate","from":"p","candidate":{"candidate":"c","sdpMid":"0"}}),
            &peers,
            &mailboxes,
            "secret",
            "token",
            &sig_tx,
            &scope,
        )
        .await;

        match rx.recv().await {
            Some(PeerCmd::Answer(sdp)) => assert_eq!(sdp, "SDP-1"),
            _ => panic!("expected the answer first"),
        }
        assert!(matches!(rx.recv().await, Some(PeerCmd::Candidate(_))));
    }

    /// `peer-leave` drops the mailbox, which is what ends the peer's task — and
    /// it must not run the close itself (that is the callback-stack trap).
    #[tokio::test]
    async fn leaving_drops_the_mailbox() {
        let (mailboxes, _rx) = wedged_peer("gone");
        let peers = empty_peers();
        let (sig_tx, _sig_rx) = mpsc::unbounded_channel();
        let scope = Arc::new(Scope::Full);

        dispatch_signal(
            json!({"type":"peer-leave","peer":"gone"}),
            &peers,
            &mailboxes,
            "secret",
            "token",
            &sig_tx,
            &scope,
        )
        .await;
        assert!(mailboxes.lock().await.is_empty());
    }

    /// A duplicate `peer-join` must not spawn a second task for the same peer —
    /// two tasks racing one RTCPeerConnection is how the signaling state machine
    /// gets into "invalid proposed signaling state transition from stable".
    #[tokio::test]
    async fn a_duplicate_join_is_ignored() {
        let (mailboxes, _rx) = wedged_peer("dup");
        let peers = empty_peers();
        let (sig_tx, _sig_rx) = mpsc::unbounded_channel();
        let scope = Arc::new(Scope::Full);

        dispatch_signal(
            json!({"type":"peer-join","peer":"dup"}),
            &peers,
            &mailboxes,
            "secret",
            "token",
            &sig_tx,
            &scope,
        )
        .await;
        assert_eq!(mailboxes.lock().await.len(), 1);
    }

    /// A peer whose handshake never completes must not live forever. This is
    /// the browser that closed its tab between `peer-join` and its answer, or
    /// that vanished across a signaling refresh so no `peer-leave` ever came:
    /// no command fails, no state-change callback fires, and before the
    /// deadline the task simply waited in `rx.recv()` holding its ICE sockets.
    #[tokio::test]
    async fn an_unconfirmed_peer_is_torn_down_at_the_setup_deadline() {
        let peers = empty_peers();
        let mailboxes: Mailboxes = Arc::new(Mutex::new(HashMap::new()));
        let (tx, rx) = mpsc::unbounded_channel();
        mailboxes
            .lock()
            .await
            .insert("ghost".to_string(), tx.clone());
        let (sig_tx, _sig_rx) = mpsc::unbounded_channel();
        spawn_peer_task_with_deadline(
            "ghost".to_string(),
            rx,
            peers,
            mailboxes.clone(),
            "secret".to_string(),
            "token".to_string(),
            sig_tx,
            Arc::new(Scope::Full),
            Duration::from_millis(50),
        );
        // `tx` is deliberately kept alive: the mailbox must be removed by the
        // deadline, not by the channel closing.
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !mailboxes.lock().await.is_empty() {
            assert!(
                std::time::Instant::now() < deadline,
                "unconfirmed peer was not torn down at its setup deadline"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        drop(tx);
    }

    /// A viewer candidate that arrives before the viewer's answer is held and
    /// added once the answer is set, instead of failing the peer ("remote
    /// description is not set"), which is what the CLI viewer up to 1.302.x
    /// always sent first.
    #[tokio::test]
    async fn a_candidate_before_the_answer_waits_for_it() {
        let peers = empty_peers();
        let mailboxes: Mailboxes = Arc::new(Mutex::new(HashMap::new()));
        let (tx, rx) = mpsc::unbounded_channel();
        mailboxes
            .lock()
            .await
            .insert("early".to_string(), tx.clone());
        let (sig_tx, mut sig_rx) = mpsc::unbounded_channel();
        spawn_peer_task_with_deadline(
            "early".to_string(),
            rx,
            peers.clone(),
            mailboxes.clone(),
            "ab".repeat(32), // a well-formed share secret (synthetic)
            "token".to_string(),
            sig_tx,
            Arc::new(Scope::Full),
            Duration::from_secs(60),
        );
        tx.send(PeerCmd::Start).unwrap();
        let offer = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Some(SigOut::Send(text)) = sig_rx.recv().await {
                    let m: Value = serde_json::from_str(&text).unwrap();
                    if m["type"] == "offer" {
                        return m["sdp"].as_str().unwrap().to_string();
                    }
                }
            }
        })
        .await
        .expect("no offer");

        tx.send(PeerCmd::Candidate(Box::new(RTCIceCandidateInit {
            candidate: "candidate:1 1 udp 2130706431 192.0.2.1 50000 typ host".into(),
            sdp_mid: Some("0".into()),
            sdp_mline_index: Some(0),
            ..Default::default()
        })))
        .unwrap();

        let viewer = webrtc::api::APIBuilder::new()
            .build()
            .new_peer_connection(RTCConfiguration::default())
            .await
            .unwrap();
        viewer
            .set_remote_description(RTCSessionDescription::offer(offer).unwrap())
            .await
            .unwrap();
        let answer = viewer.create_answer(None).await.unwrap();
        tx.send(PeerCmd::Answer(answer.sdp)).unwrap();

        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            let pc = peers.lock().await.get("early").map(|p| p.pc.clone());
            let pc = pc.expect("the early candidate killed the peer");
            if pc.remote_description().await.is_some() {
                break;
            }
            assert!(std::time::Instant::now() < deadline, "answer never applied");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(
            mailboxes.lock().await.contains_key("early"),
            "the held candidate failed the peer once the answer was set"
        );
        viewer.close().await.ok();
        close_peer(&peers, "early").await;
    }

    /// The control: the deadline is a check, not a kill switch. A peer that
    /// HAS confirmed by the time it fires keeps its task and its mailbox.
    #[tokio::test]
    async fn a_confirmed_peer_survives_the_setup_deadline() {
        let peers = empty_peers();
        let mailboxes: Mailboxes = Arc::new(Mutex::new(HashMap::new()));
        let (tx, rx) = mpsc::unbounded_channel();
        mailboxes
            .lock()
            .await
            .insert("live".to_string(), tx.clone());
        let (sig_tx, _sig_rx) = mpsc::unbounded_channel();
        let (out_tx, _out_rx) = mpsc::unbounded_channel();
        let pc = webrtc::api::APIBuilder::new()
            .build()
            .new_peer_connection(RTCConfiguration::default())
            .await
            .expect("offline RTCPeerConnection");
        peers.lock().await.insert(
            "live".to_string(),
            Peer {
                pc: Arc::new(pc),
                out_tx,
                offer_sdp: String::new(),
                reqs: HashMap::new(),
                crypto: None,
                recv: e2e::RecvState { last_seen: None },
                my_nonce: String::new(),
                confirmed_in: true,
                confirmed_out: true,
                confirmed: true,
                relay: RelayState::default(),
            },
        );
        spawn_peer_task_with_deadline(
            "live".to_string(),
            rx,
            peers.clone(),
            mailboxes.clone(),
            "secret".to_string(),
            "token".to_string(),
            sig_tx,
            Arc::new(Scope::Full),
            Duration::from_millis(50),
        );
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(
            mailboxes.lock().await.len(),
            1,
            "confirmed peer was torn down"
        );
        // Ending the channel is what tears it down, as before.
        drop(tx);
        mailboxes.lock().await.clear();
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        while peers.lock().await.contains_key("live") {
            assert!(
                std::time::Instant::now() < deadline,
                "peer not closed after leave"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// `start_peer` now registers the connection before it builds the offer, so
    /// a setup that stalls is still reachable by `close_peer`. The normal path
    /// must be unchanged by that: the registered peer ends up holding the offer
    /// it sent, and exactly one offer goes out on signaling.
    #[tokio::test]
    async fn a_started_peer_is_registered_with_the_offer_it_sent() {
        let peers = empty_peers();
        let mailboxes: Mailboxes = Arc::new(Mutex::new(HashMap::new()));
        let (sig_tx, mut sig_rx) = mpsc::unbounded_channel();
        tokio::time::timeout(
            Duration::from_secs(10),
            start_peer(
                "fresh".to_string(),
                "token",
                &peers,
                &mailboxes,
                &sig_tx,
                Arc::new(Scope::Full),
            ),
        )
        .await
        .expect("start_peer stalled")
        .expect("offline start_peer");

        // Trickle-ICE candidates share this channel and may land before the
        // offer, so look at everything that went out, not just the first frame.
        let mut offers = Vec::new();
        while let Ok(SigOut::Send(text)) = sig_rx.try_recv() {
            let m: Value = serde_json::from_str(&text).unwrap();
            if m["type"] == "offer" {
                offers.push(m);
            }
        }
        assert_eq!(
            offers.len(),
            1,
            "expected exactly one offer, got {offers:?}"
        );
        assert_eq!(offers[0]["to"], "fresh");
        let offer_sdp = offers[0]["sdp"].as_str().unwrap_or("").to_string();
        assert!(
            offer_sdp.contains("v=0"),
            "offer is not an SDP: {offer_sdp:?}"
        );

        {
            let map = peers.lock().await;
            let p = map.get("fresh").expect("peer not registered");
            assert_eq!(
                p.offer_sdp, offer_sdp,
                "registered peer holds a different offer"
            );
            assert!(!p.confirmed);
        }
        // And it is closable through the ordinary path.
        close_peer(&peers, "fresh").await;
        assert!(!peers.lock().await.contains_key("fresh"));
    }
}

/// One peer's serialized worker. Commands are processed strictly in arrival
/// order, so the offer is always sent before the answer is applied and
/// candidates never overtake the remote description — the ordering guarantee a
/// bare `tokio::spawn` per signaling message would have thrown away.
#[allow(clippy::too_many_arguments)]
fn spawn_peer_task(
    peer_id: String,
    rx: mpsc::UnboundedReceiver<PeerCmd>,
    peers: Peers,
    mailboxes: Mailboxes,
    secret: String,
    api_token: String,
    sig_tx: mpsc::UnboundedSender<SigOut>,
    scope: Arc<Scope>,
) {
    spawn_peer_task_with_deadline(
        peer_id,
        rx,
        peers,
        mailboxes,
        secret,
        api_token,
        sig_tx,
        scope,
        Duration::from_millis(PEER_SETUP_DEADLINE_MS),
    );
}

/// `spawn_peer_task` with the setup deadline injectable, so a test can watch a
/// peer that never completes its handshake get torn down without waiting a
/// minute for it.
#[allow(clippy::too_many_arguments)]
fn spawn_peer_task_with_deadline(
    peer_id: String,
    mut rx: mpsc::UnboundedReceiver<PeerCmd>,
    peers: Peers,
    mailboxes: Mailboxes,
    secret: String,
    api_token: String,
    sig_tx: mpsc::UnboundedSender<SigOut>,
    scope: Arc<Scope>,
    setup_deadline: Duration,
) {
    tokio::spawn(async move {
        // Armed from the moment the peer joins; checked, not tracked — when it
        // fires, a peer that has key-confirmed is left alone and the timer is
        // disarmed, anything else is torn down. See PEER_SETUP_DEADLINE_MS.
        let deadline = tokio::time::sleep(setup_deadline);
        tokio::pin!(deadline);
        let mut deadline_armed = true;
        // Viewer candidates that arrived before its answer. The CLI viewer
        // (ts/webrtcRemote.ts, up to 1.302.x) sent them first: its
        // setLocalDescription fires onicecandidate before the answer goes
        // out. Adding one then fails with "remote description is not set",
        // which used to kill the peer, so every CLI viewer timed out.
        let mut early: Vec<RTCIceCandidateInit> = Vec::new();
        loop {
            let cmd = tokio::select! {
                cmd = rx.recv() => match cmd {
                    Some(cmd) => cmd,
                    None => break, // peer-leave / connection died
                },
                _ = &mut deadline, if deadline_armed => {
                    deadline_armed = false;
                    let confirmed = peers
                        .lock()
                        .await
                        .get(&peer_id)
                        .map(|p| p.confirmed)
                        .unwrap_or(false);
                    if confirmed {
                        continue;
                    }
                    eprintln!(
                        "[ayrs share] peer {peer_id} never completed its handshake within {}ms — closing it",
                        setup_deadline.as_millis()
                    );
                    break;
                }
            };
            // Every webrtc-rs call gets a ceiling: a stuck one must kill its own
            // peer, not linger holding sockets and a task forever.
            let timeout = Duration::from_millis(PEER_OP_TIMEOUT_MS);
            let outcome: Result<()> = match cmd {
                PeerCmd::Start => {
                    match tokio::time::timeout(
                        timeout,
                        start_peer(
                            peer_id.clone(),
                            &api_token,
                            &peers,
                            &mailboxes,
                            &sig_tx,
                            scope.clone(),
                        ),
                    )
                    .await
                    {
                        Ok(r) => r,
                        Err(_) => Err(anyhow!("setup timed out after {PEER_OP_TIMEOUT_MS}ms")),
                    }
                }
                PeerCmd::Answer(sdp) => {
                    match tokio::time::timeout(timeout, on_answer(&peer_id, sdp, &secret, &peers))
                        .await
                    {
                        Ok(Ok(())) => {
                            add_candidates(&peers, &peer_id, std::mem::take(&mut early), timeout)
                                .await
                        }
                        Ok(r) => r,
                        Err(_) => Err(anyhow!("answer timed out after {PEER_OP_TIMEOUT_MS}ms")),
                    }
                }
                PeerCmd::Candidate(init) => {
                    let pc = peers.lock().await.get(&peer_id).map(|p| p.pc.clone());
                    let answered = match pc {
                        Some(pc) => pc.remote_description().await.is_some(),
                        None => true, // gone: add_candidates skips it
                    };
                    if answered {
                        add_candidates(&peers, &peer_id, vec![*init], timeout).await
                    } else {
                        early.push(*init);
                        Ok(())
                    }
                }
            };
            if let Err(e) = outcome {
                eprintln!("[ayrs share] peer {peer_id} failed: {e:#}");
                break;
            }
        }
        // Channel closed (peer-leave / connection died), a command failed, or
        // the setup deadline passed without a confirmed handshake.
        close_peer(&peers, &peer_id).await;
        mailboxes.lock().await.remove(&peer_id);
    });
}

pub(super) fn value_to_id(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// Tear one peer down. ONLY the peer's own task may call this.
///
/// `RTCPeerConnection::close()` must never run on a webrtc-rs callback stack.
/// webrtc-rs invokes our handlers while holding the handler's `Mutex`
/// (`do_peer_connection_state_change`: `let mut f = handler.lock().await;
/// f(cs).await;`), and `close()` re-locks that same non-reentrant mutex on its
/// way out (step #11 → `update_connection_state`). Closing from inside a state
/// change handler is therefore a guaranteed self-deadlock: the task hangs
/// forever holding the handler lock, and the peer's ICE sockets are never
/// released. Callbacks call `request_close` instead, which only drops a channel.
async fn close_peer(peers: &Peers, peer_id: &str) {
    let removed = peers.lock().await.remove(peer_id);
    if let Some(p) = removed {
        for (_, h) in p.reqs {
            h.abort();
        }
        // Bounded wait, but the close itself is detached. Dropping a slow
        // `close()` future mid-way used to be how a wedged close was handled —
        // and it freed nothing: webrtc-rs's internal tasks hold their own Arcs
        // to the connection, so an abandoned RTCPeerConnection kept its ICE UDP
        // sockets for the life of the process. Let the close run to completion
        // on its own task; only this caller stops waiting for it.
        let pc = p.pc;
        let id = peer_id.to_string();
        let close = tokio::spawn(async move {
            if let Err(e) = pc.close().await {
                eprintln!("[ayrs share] peer {id} close failed: {e}");
            }
        });
        if tokio::time::timeout(Duration::from_millis(PEER_CLOSE_TIMEOUT_MS), close)
            .await
            .is_err()
        {
            eprintln!(
                "[ayrs share] peer {peer_id} close still running after {PEER_CLOSE_TIMEOUT_MS}ms — left to finish in the background"
            );
        }
    }
}

async fn start_peer(
    peer_id: String,
    api_token: &str,
    peers: &Peers,
    mailboxes: &Mailboxes,
    sig_tx: &mpsc::UnboundedSender<SigOut>,
    scope: Arc<Scope>,
) -> Result<()> {
    let api = super::ice_net::api().await?;
    // STUN, plus Cloudflare TURN relay when configured — the same servers the
    // offer hands the viewer below, so both ends gather against one set.
    let ice_servers = ice_servers_json().await;
    let config = RTCConfiguration {
        ice_servers: rtc_ice_servers(&ice_servers),
        ..Default::default()
    };
    let pc = Arc::new(api.new_peer_connection(config).await?);

    // sealed-frame sender task input: (flags, envelope) → seal in order → dc.send
    let (out_tx, out_rx) = mpsc::unbounded_channel::<(u8, Value)>();
    // inbound frames (data channel, or the signaling relay) → per-peer handler
    let (in_tx, in_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    let relay = RelayState {
        in_tx: Some(in_tx.clone()),
        ..Default::default()
    };
    let relay_on = relay.on.clone();
    let nonce_sent = relay.nonce_sent.clone();

    // Register the connection BEFORE any further webrtc-rs await. The caller
    // bounds this whole function with PEER_OP_TIMEOUT and tears the peer down
    // via `close_peer` afterwards — which can only close what it finds in
    // `peers`. With the insert at the end (after create_offer /
    // set_local_description), a setup that timed out or errored part-way had
    // already bound its ICE sockets but was never registered, so nothing ever
    // closed it. `offer_sdp` is filled in once the offer exists; nothing reads
    // it before the browser's answer, which can only follow the offer.
    peers.lock().await.insert(
        peer_id.clone(),
        Peer {
            pc: pc.clone(),
            out_tx,
            offer_sdp: String::new(),
            reqs: HashMap::new(),
            crypto: None,
            recv: e2e::RecvState { last_seen: None },
            my_nonce: e2e::random_hex(16),
            confirmed_in: false,
            confirmed_out: false,
            confirmed: false,
            relay,
        },
    );

    // trickle ICE → signaling writer
    {
        let sig_tx = sig_tx.clone();
        let peer_id = peer_id.clone();
        pc.on_ice_candidate(Box::new(move |c| {
            let sig_tx = sig_tx.clone();
            let peer_id = peer_id.clone();
            Box::pin(async move {
                if let Some(c) = c {
                    if let Ok(init) = c.to_json() {
                        if let Ok(cand) = serde_json::to_value(&init) {
                            // Extra advertised addresses (AGENT_YES_ICE_PUBLIC_IPS
                            // beyond the first per family) ride as copies.
                            for extra in super::ice_net::extra_candidates(&init.candidate) {
                                let mut copy = cand.clone();
                                copy["candidate"] = json!(extra);
                                let _ = sig_tx.send(SigOut::Send(
                                    json!({"type":"candidate","to":peer_id,"candidate":copy})
                                        .to_string(),
                                ));
                            }
                            let _ = sig_tx.send(SigOut::Send(
                                json!({"type":"candidate","to":peer_id,"candidate":cand})
                                    .to_string(),
                            ));
                        }
                    }
                }
            })
        }));
    }

    // dead-peer cleanup. This handler runs with webrtc-rs holding the
    // state-change handler mutex, so it must NOT close the peer connection here
    // — close() re-locks that mutex and deadlocks (see close_peer). Drop the
    // mailbox instead; the peer's own task does the closing once it is off this
    // stack.
    {
        let mailboxes2 = mailboxes.clone();
        let peer_id = peer_id.clone();
        let relay_on = relay_on.clone();
        pc.on_peer_connection_state_change(Box::new(move |st| {
            let mailboxes2 = mailboxes2.clone();
            let peer_id = peer_id.clone();
            let relayed = relay_on.load(std::sync::atomic::Ordering::SeqCst);
            Box::pin(async move {
                // A relayed peer never had (or no longer needs) the ICE path.
                if relayed {
                    return;
                }
                if matches!(
                    st,
                    RTCPeerConnectionState::Failed
                        | RTCPeerConnectionState::Closed
                        | RTCPeerConnectionState::Disconnected
                ) {
                    request_close(&mailboxes2, &peer_id).await;
                }
            })
        }));
    }

    let dc = pc.create_data_channel("api", None).await?;

    // sealed-frame sender task (its input channel was created with the peer)
    spawn_sender(
        dc.clone(),
        out_rx,
        peers.clone(),
        mailboxes.clone(),
        peer_id.clone(),
        relay_on.clone(),
        sig_tx.clone(),
    );

    {
        let in_tx = in_tx.clone();
        dc.on_message(Box::new(move |msg: DataChannelMessage| {
            let in_tx = in_tx.clone();
            Box::pin(async move {
                if !msg.is_string {
                    let _ = in_tx.send(msg.data.to_vec());
                }
            })
        }));
    }
    spawn_receiver(
        peers.clone(),
        mailboxes.clone(),
        peer_id.clone(),
        in_rx,
        api_token.to_string(),
        scope,
    );

    // on open: start the mandatory key-confirmation handshake.
    //
    // The handler itself only sends the nonce and returns. The confirm deadline
    // used to be a `sleep` in this very callback, which pinned the data
    // channel's on_open handler mutex for the whole timeout and then closed the
    // peer from a callback stack — the same re-entrancy trap as the state-change
    // handler. It runs as its own task now.
    {
        let peers2 = peers.clone();
        let mailboxes2 = mailboxes.clone();
        let peer_id2 = peer_id.clone();
        let nonce_sent = nonce_sent.clone();
        dc.on_open(Box::new(move || {
            let peers2 = peers2.clone();
            let mailboxes2 = mailboxes2.clone();
            let peer_id2 = peer_id2.clone();
            let first = !nonce_sent.swap(true, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async move {
                // Already confirming over the signaling relay.
                if !first {
                    return;
                }
                {
                    let mut map = peers2.lock().await;
                    if let Some(p) = map.get_mut(&peer_id2) {
                        let nonce = p.my_nonce.clone();
                        let _ = p
                            .out_tx
                            .send((e2e::FLAG_CONFIRM, json!({"t":"confirm","nonce":nonce})));
                    }
                }
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(e2e::CONFIRM_TIMEOUT_MS)).await;
                    let confirmed = peers2
                        .lock()
                        .await
                        .get(&peer_id2)
                        .map(|p| p.confirmed)
                        .unwrap_or(true);
                    if !confirmed {
                        request_close(&mailboxes2, &peer_id2).await;
                    }
                });
            })
        }));
    }

    let offer = pc.create_offer(None).await?;
    let offer_sdp = offer.sdp.clone();
    pc.set_local_description(offer).await?;

    // The peer was torn down while we were setting up (leave / deadline).
    // Don't send an offer for a connection that is already being closed.
    match peers.lock().await.get_mut(&peer_id) {
        Some(p) => p.offer_sdp = offer_sdp.clone(),
        None => return Ok(()),
    }

    let mut offer = json!({"type":"offer","to":peer_id,"sdp":offer_sdp,"iceServers":ice_servers});
    if signal_relay_enabled() {
        offer["relay"] = json!(true);
    }
    let _ = sig_tx.send(SigOut::Send(offer.to_string()));
    Ok(())
}

#[cfg(test)]
mod ice_tests {
    use super::*;

    #[test]
    fn rtc_ice_servers_accepts_cloudflare_shape_and_falls_back_to_stun() {
        let cf = json!([
            { "urls": ["stun:stun.cloudflare.com:3478", "turn:turn.cloudflare.com:3478?transport=udp"],
              "username": "u1", "credential": "c1" },
            { "urls": "stun:stun.l.google.com:19302" },
            { "username": "no-urls" }
        ]);
        let servers = rtc_ice_servers(&cf);
        assert_eq!(servers.len(), 2);
        assert_eq!(servers[0].urls.len(), 2);
        assert_eq!(servers[0].username, "u1");
        assert_eq!(servers[0].credential, "c1");
        assert_eq!(
            servers[1].urls,
            vec!["stun:stun.l.google.com:19302".to_string()]
        );
        assert!(servers[1].username.is_empty());

        let empty = rtc_ice_servers(&json!([]));
        assert_eq!(empty.len(), 1);
        assert_eq!(empty[0].urls, vec![STUN_URL.to_string()]);
        let garbage = rtc_ice_servers(&json!({"not": "an array"}));
        assert_eq!(garbage[0].urls, vec![STUN_URL.to_string()]);
    }

    #[tokio::test]
    async fn without_turn_env_the_offer_carries_stun_only() {
        // The cache is keyed on nothing env-specific, so clear the vars first;
        // this test must not depend on the developer's shell.
        std::env::remove_var("CF_TURN_KEY_ID");
        std::env::remove_var("CF_TURN_API_TOKEN");
        let v = ice_servers_json().await;
        assert_eq!(v, json!([{ "urls": STUN_URL }]));
    }
}

/// Adds viewer candidates to a peer; none for a peer that already went away.
async fn add_candidates(
    peers: &Peers,
    peer_id: &str,
    inits: Vec<RTCIceCandidateInit>,
    timeout: Duration,
) -> Result<()> {
    let Some(pc) = peers.lock().await.get(peer_id).map(|p| p.pc.clone()) else {
        return Ok(());
    };
    for init in inits {
        match tokio::time::timeout(timeout, pc.add_ice_candidate(init)).await {
            Ok(r) => r.map_err(|e| anyhow!(e))?,
            Err(_) => bail!("add_ice_candidate timed out"),
        }
    }
    Ok(())
}

async fn on_answer(peer_id: &str, sdp: String, secret: &str, peers: &Peers) -> Result<()> {
    let (pc, offer_sdp) = {
        let map = peers.lock().await;
        let p = map.get(peer_id).ok_or_else(|| anyhow!("unknown peer"))?;
        if p.offer_sdp.is_empty() {
            bail!("answer arrived before the offer was sent");
        }
        (p.pc.clone(), p.offer_sdp.clone())
    };
    let answer = RTCSessionDescription::answer(sdp.clone())?;
    pc.set_remote_description(answer).await?;
    // Host's offer is local, the browser's answer is remote.
    let th = e2e::compute_transcript_hash(&offer_sdp, &sdp)?;
    let keys = e2e::derive_dir_keys(secret, &th)?;
    let mut map = peers.lock().await;
    if let Some(p) = map.get_mut(peer_id) {
        p.crypto = Some(Arc::new(PeerCrypto { keys, th }));
    }
    Ok(())
}

/// The sealing sender: owns the send counter so wire order == counter order.
fn spawn_sender(
    dc: Arc<RTCDataChannel>,
    mut out_rx: mpsc::UnboundedReceiver<(u8, Value)>,
    peers: Peers,
    mailboxes: Mailboxes,
    peer_id: String,
    relay_on: Arc<std::sync::atomic::AtomicBool>,
    sig_tx: mpsc::UnboundedSender<SigOut>,
) {
    tokio::spawn(async move {
        let mut send = e2e::SendState { send_ctr: 0 };
        while let Some((flags, env)) = out_rx.recv().await {
            let crypto = {
                let map = peers.lock().await;
                match map.get(&peer_id).and_then(|p| p.crypto.clone()) {
                    Some(c) => c,
                    None => continue, // keys not derived yet — drop (mirrors TS guard)
                }
            };
            let plaintext = env.to_string().into_bytes();
            let frame = match e2e::seal(&crypto.keys.h2c, &mut send, flags, &crypto.th, &plaintext)
            {
                Ok(f) => f,
                Err(_) => {
                    request_close(&mailboxes, &peer_id).await; // counter overflow — fail closed
                    return;
                }
            };
            if relay_on.load(std::sync::atomic::Ordering::SeqCst) {
                use base64::Engine;
                let data = base64::engine::general_purpose::STANDARD.encode(&frame);
                let _ = sig_tx.send(SigOut::Send(
                    json!({"type":"relay","to":peer_id,"data":data}).to_string(),
                ));
            } else if dc.send(&frame.into()).await.is_err() {
                // peer vanished mid-send; dropping the frame is correct
            }
        }
    });
}

/// The decrypting receiver: opens frames in arrival order (replay counter),
/// runs the confirm handshake, then dispatches req/abort envelopes.
fn spawn_receiver(
    peers: Peers,
    mailboxes: Mailboxes,
    peer_id: String,
    mut in_rx: mpsc::UnboundedReceiver<Vec<u8>>,
    api_token: String,
    scope: Arc<Scope>,
) {
    tokio::spawn(async move {
        while let Some(frame) = in_rx.recv().await {
            let crypto = {
                let map = peers.lock().await;
                match map.get(&peer_id).and_then(|p| p.crypto.clone()) {
                    Some(c) => c,
                    None => {
                        request_close(&mailboxes, &peer_id).await;
                        return;
                    }
                }
            };
            let opened = {
                let mut map = peers.lock().await;
                let Some(p) = map.get_mut(&peer_id) else {
                    return;
                };
                match e2e::open(&crypto.keys.c2h, &frame, &crypto.th, &mut p.recv) {
                    Ok(o) => o,
                    Err(_) => {
                        drop(map);
                        request_close(&mailboxes, &peer_id).await; // fail closed
                        return;
                    }
                }
            };
            let Ok(env) = serde_json::from_slice::<Value>(&opened.plaintext) else {
                request_close(&mailboxes, &peer_id).await;
                return;
            };
            let t = env.get("t").and_then(|t| t.as_str()).unwrap_or("");
            let confirmed = {
                let map = peers.lock().await;
                map.get(&peer_id).map(|p| p.confirmed).unwrap_or(false)
            };
            if !confirmed {
                if t != "confirm" {
                    request_close(&mailboxes, &peer_id).await;
                    return;
                }
                let mut map = peers.lock().await;
                let Some(p) = map.get_mut(&peer_id) else {
                    return;
                };
                if let Some(nonce) = env.get("nonce").and_then(|n| n.as_str()) {
                    if !p.confirmed_out {
                        let my = p.my_nonce.clone();
                        let _ = p.out_tx.send((
                            e2e::FLAG_CONFIRM,
                            json!({"t":"confirm","nonce":my,"echo":nonce}),
                        ));
                        p.confirmed_out = true;
                    }
                }
                if env.get("echo").and_then(|e| e.as_str()) == Some(p.my_nonce.as_str()) {
                    p.confirmed_in = true;
                }
                if p.confirmed_in && p.confirmed_out {
                    p.confirmed = true;
                    eprintln!("[ayrs share] peer {peer_id} key-confirmed");
                }
                continue;
            }
            match t {
                "confirm" => {} // stray confirm after handshake — ignore
                "stdin" => {
                    // Fast path for interactive terminal input. The receiver
                    // loop is serialized, so writes preserve DataChannel order
                    // without spawning one Tokio task per key. Keep the scoped
                    // API boundary: read-only/agent-scoped shares must enforce
                    // exactly the same permissions as POST /api/send.
                    let seq = env.get("seq").and_then(Value::as_u64).unwrap_or(0);
                    let pid = env.get("pid").and_then(Value::as_str).unwrap_or("");
                    let msg = env.get("msg").and_then(Value::as_str).unwrap_or("");
                    let body = json!({"keyword": pid, "msg": msg, "code": "none"}).to_string();
                    let res =
                        super::agent_share::scoped_handle(&scope, "POST", "/api/send", &body).await;
                    let mut ack = json!({"t":"stdin_ack","seq":seq,"status":res.status});
                    if !(200..300).contains(&res.status) {
                        if let api::Body::Full(bytes) = res.body {
                            ack["error"] = Value::String(
                                String::from_utf8_lossy(&bytes).chars().take(256).collect(),
                            );
                        }
                    }
                    let out_tx = {
                        let map = peers.lock().await;
                        match map.get(&peer_id) {
                            Some(p) => p.out_tx.clone(),
                            None => return,
                        }
                    };
                    let _ = out_tx.send((0, ack));
                }
                "abort" => {
                    if let Some(id) = env.get("id").and_then(|i| i.as_str()) {
                        let mut map = peers.lock().await;
                        if let Some(p) = map.get_mut(&peer_id) {
                            if let Some(h) = p.reqs.remove(id) {
                                h.abort();
                            }
                        }
                    }
                }
                "req" => {
                    let id = env.get("id").map(value_to_id).unwrap_or_default();
                    if std::env::var("AYRS_SHARE_LOG").is_ok() {
                        eprintln!(
                            "[ayrs share] req {} {}",
                            env.get("method").and_then(|m| m.as_str()).unwrap_or("GET"),
                            env.get("path").and_then(|p| p.as_str()).unwrap_or("/"),
                        );
                    }
                    let method = env
                        .get("method")
                        .and_then(|m| m.as_str())
                        .unwrap_or("GET")
                        .to_string();
                    let path = env
                        .get("path")
                        .and_then(|p| p.as_str())
                        .unwrap_or("/")
                        .to_string();
                    let body = env
                        .get("body")
                        .and_then(|b| b.as_str())
                        .unwrap_or("")
                        .to_string();
                    let trace_span = request_trace_span(&env);
                    let out_tx = {
                        let map = peers.lock().await;
                        match map.get(&peer_id) {
                            Some(p) => p.out_tx.clone(),
                            None => return,
                        }
                    };
                    let _ = api_token; // auth is implicit: the bridge IS the local API
                    let peers2 = peers.clone();
                    let peer_id2 = peer_id.clone();
                    let id2 = id.clone();
                    let scope2 = scope.clone();
                    let handle = tokio::spawn(async move {
                        serve_request(out_tx, id2.clone(), method, path, body, trace_span, scope2)
                            .await;
                        // done — drop our own abort registration
                        let mut map = peers2.lock().await;
                        if let Some(p) = map.get_mut(&peer_id2) {
                            p.reqs.remove(&id2);
                        }
                    });
                    let mut map = peers.lock().await;
                    if let Some(p) = map.get_mut(&peer_id) {
                        p.reqs.insert(id, handle);
                    } else {
                        handle.abort();
                    }
                }
                _ => {}
            }
        }
    });
}

/// Run one bridged request against the native API and stream the response back
/// as {t:"res"} / {t:"data"} / {t:"end"} envelopes.
async fn serve_request(
    out_tx: mpsc::UnboundedSender<(u8, Value)>,
    id: String,
    method: String,
    path: String,
    body: String,
    trace: Option<String>,
    scope: Arc<Scope>,
) {
    let request_started = std::time::Instant::now();
    let res = super::agent_share::scoped_handle(&scope, &method, &path, &body).await;
    let host_api_ms = request_started.elapsed().as_secs_f64() * 1000.0;
    let trace_for = |seq: u64| {
        trace.as_ref().map(|span| {
            json!({
                "span": span,
                "seq": seq,
                "hostQueuedMs": unix_time_ms(),
                "hostApiMs": host_api_ms,
            })
        })
    };
    let _ = out_tx.send((
        0,
        json!({"t":"res","id":id,"status":res.status,"ct":res.content_type}),
    ));
    let mut seq: u64 = 0;
    let send_text = |text: &str, seq: &mut u64| -> bool {
        // Slice to MAX_CHUNK units; receiver reassembles by seq-order concat.
        let mut rest = text;
        while !rest.is_empty() {
            let mut end = rest.len().min(e2e::MAX_CHUNK);
            while !rest.is_char_boundary(end) {
                end -= 1;
            }
            let (chunk, tail) = rest.split_at(end);
            let trace = trace_for(*seq);
            let mut envelope = json!({"t":"data","id":id,"seq":*seq,"chunk":chunk});
            if let Some(trace) = trace {
                envelope["trace"] = trace;
            }
            if out_tx.send((0, envelope)).is_err() {
                return false;
            }
            *seq += 1;
            rest = tail;
        }
        true
    };
    match res.body {
        api::Body::Full(bytes) => {
            let text = String::from_utf8_lossy(&bytes);
            if !text.is_empty() {
                send_text(&text, &mut seq);
            }
        }
        api::Body::Stream(mut rx) => {
            while let Some(chunk) = rx.recv().await {
                let text = String::from_utf8_lossy(&chunk);
                if !send_text(&text, &mut seq) {
                    return;
                }
            }
        }
    }
    let _ = out_tx.send((0, json!({"t":"end","id":id,"seq":seq})));
}

fn unix_time_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

fn request_trace_span(env: &Value) -> Option<String> {
    env.get("trace")
        .and_then(|t| t.get("span"))
        .and_then(|s| s.as_str())
        .filter(|s| s.len() <= 96)
        .map(str::to_owned)
}

#[cfg(test)]
mod latency_trace_tests {
    use super::*;

    #[test]
    fn trace_span_is_bounded_and_optional() {
        assert_eq!(
            request_trace_span(&json!({"trace":{"span":"room:42"}})).as_deref(),
            Some("room:42")
        );
        assert_eq!(request_trace_span(&json!({})), None);
        assert_eq!(
            request_trace_span(&json!({"trace":{"span":"x".repeat(97)}})),
            None
        );
    }
}

#[cfg(test)]
mod signaling_tests {
    use super::*;

    /// A signaling endpoint that accepts the TCP connection, swallows the
    /// upgrade request and never answers it — what a half-dead edge proxy looks
    /// like from the host. Returns its `host:port`.
    async fn silent_sighost() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((sock, _)) = listener.accept().await {
                held.push(sock); // keep it open, never write a byte
            }
        });
        addr.to_string()
    }

    /// The deaf-host failure: the reconnect loop only retries on an `Err`, so a
    /// handshake that never completes (and never errors) parked the host
    /// outside its room forever — alive, silent, and unreachable.
    #[tokio::test]
    async fn a_stalled_handshake_errors_instead_of_hanging() {
        let room = RoomUrl {
            room: "rtest".into(),
            token: String::new(),
            host: silent_sighost().await,
            join: None,
        };
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let outcome = tokio::time::timeout(
            Duration::from_secs(5),
            connect_once(
                &room,
                "00".repeat(32).as_str(),
                "",
                None,
                Arc::new(Mutex::new(HashMap::new())),
                Arc::new(Mutex::new(HashMap::new())),
                Arc::new(Scope::Full),
                cancel_rx,
            ),
        )
        .await
        .expect("connect_once hung on a handshake that never completes");
        assert!(
            outcome.is_err(),
            "a stalled handshake must surface as an error"
        );
    }

    #[test]
    fn scoped_room_resolution_never_reads_or_writes_master_room_file() {
        let _env_guard = crate::log_files::ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let prev = std::env::var_os("AGENT_YES_HOME");
        std::env::set_var("AGENT_YES_HOME", dir.path());

        let master = dir.path().join(".share-room-ayrs");
        assert!(!master.exists());

        // Mint fresh unpersisted room when no URL is given.
        let (minted, secret) = resolve_scoped_room(None, "sig.example.com").unwrap();
        assert_eq!(minted.host, "sig.example.com");
        assert_eq!(secret.len(), 64);
        assert!(
            !master.exists(),
            "scoped room must not persist .share-room-ayrs"
        );

        // Even when a master room file exists, scoped mode ignores it and mints fresh.
        let master_url = format!("webrtc://rmaster:e1.{}@sig.example.com", "aa".repeat(32));
        std::fs::write(&master, &master_url).unwrap();
        let (minted2, _) = resolve_scoped_room(None, "sig.example.com").unwrap();
        assert_ne!(minted2.room, "rmaster");
        assert_eq!(std::fs::read_to_string(&master).unwrap(), master_url);

        // Explicit room URL is accepted verbatim without touching master file.
        let explicit_url = format!("webrtc://rscoped:e1.{}@sig.example.com", "bb".repeat(32));
        let (explicit, exp_secret) =
            resolve_scoped_room(Some(&explicit_url), "sig.example.com").unwrap();
        assert_eq!(explicit.room, "rscoped");
        assert_eq!(exp_secret, "bb".repeat(32));
        assert_eq!(std::fs::read_to_string(&master).unwrap(), master_url);

        match prev {
            Some(v) => std::env::set_var("AGENT_YES_HOME", v),
            None => std::env::remove_var("AGENT_YES_HOME"),
        }
    }
}
