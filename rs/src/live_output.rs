//! Best-effort cross-process fast path for live PTY output.
//!
//! Agent wrappers append to their durable raw log and then publish the same
//! chunk over a local Unix datagram socket. `ayrs serve` uses the datagrams for
//! live subscribers; the log remains the source for initial replay and recovery.
//!
//! Windows has no Unix datagram sockets, so there the wrapper only rings a
//! doorbell (see `doorbell`): a chunk with no data, which makes the subscriber
//! read the log up to `end_offset` at once instead of at its next poll.
#![allow(dead_code)] // each binary uses one half (publisher vs subscriber)

use std::collections::HashMap;
#[cfg(unix)]
use std::os::unix::net::UnixDatagram as StdUnixDatagram;
#[cfg(unix)]
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

/// `data` is empty when only the new log offset is known (a doorbell ring).
#[derive(Clone, Debug)]
pub struct LiveChunk {
    pub end_offset: u64,
    pub data: Vec<u8>,
}

fn decode_frame(frame: &[u8]) -> Option<(u32, LiveChunk)> {
    if frame.len() < 12 {
        return None;
    }
    let pid = u32::from_be_bytes(frame[0..4].try_into().ok()?);
    let end_offset = u64::from_be_bytes(frame[4..12].try_into().ok()?);
    Some((
        pid,
        LiveChunk {
            end_offset,
            data: frame[12..].to_vec(),
        },
    ))
}

#[cfg(unix)]
fn socket_path() -> Option<PathBuf> {
    crate::log_files::global_dir().map(|p| p.join("live-output.sock"))
}

/// Publish after the matching bytes have been appended to the raw log.
/// Missing/restarting serve daemons are deliberately ignored.
#[cfg(unix)]
pub fn publish(pid: u32, end_offset: u64, data: &[u8]) {
    let Some(path) = socket_path() else { return };
    static SOCK: OnceLock<Option<StdUnixDatagram>> = OnceLock::new();
    let Some(sock) = SOCK.get_or_init(|| StdUnixDatagram::unbound().ok()) else {
        return;
    };
    // Stay below conservative BSD Unix-datagram limits. Each frame carries its
    // exact durable-log end offset, so subscribers can de-duplicate a snapshot.
    const PAYLOAD: usize = 1400;
    let start_offset = end_offset.saturating_sub(data.len() as u64);
    for (i, part) in data.chunks(PAYLOAD).enumerate() {
        let part_end = start_offset + (i * PAYLOAD + part.len()) as u64;
        let mut frame = Vec::with_capacity(12 + part.len());
        frame.extend_from_slice(&pid.to_be_bytes());
        frame.extend_from_slice(&part_end.to_be_bytes());
        frame.extend_from_slice(part);
        let _ = sock.send_to(&frame, &path);
    }
}

#[cfg(not(unix))]
pub fn publish(pid: u32, end_offset: u64, _data: &[u8]) {
    static BELL: OnceLock<Option<doorbell::Ringer>> = OnceLock::new();
    let bell = BELL.get_or_init(|| {
        let dir = crate::log_files::global_dir()?;
        doorbell::Ringer::new(dir.join(doorbell::PORT_FILE))
    });
    if let Some(bell) = bell {
        bell.ring(pid, end_offset);
    }
}

/// "The log grew" notifications over loopback UDP, for platforms without Unix
/// datagram sockets.
///
/// Any local process can bind or send to a loopback port, so a frame never
/// carries terminal output: it is only a pid and a log offset. A ring that
/// reaches the wrong process leaks nothing, and a forged one costs a log read
/// for an agent somebody is already following. Rings may be lost; the
/// subscriber's periodic log read covers that.
#[cfg(any(not(unix), test))]
mod doorbell {
    use super::{decode_frame, LiveChunk};
    use std::net::{Ipv4Addr, UdpSocket};
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    /// Holds the daemon's current port, inside the agent-yes home.
    pub const PORT_FILE: &str = "live-output.port";
    /// How long a wrapper trusts the port it read. A restarted daemon has a new
    /// one; until the next read its viewers are served by the periodic poll.
    const PORT_TTL: Duration = Duration::from_secs(1);

    pub struct Ringer {
        sock: UdpSocket,
        port_file: PathBuf,
        port: Mutex<Option<(Instant, Option<u16>)>>,
    }

    impl Ringer {
        pub fn new(port_file: PathBuf) -> Option<Self> {
            let sock = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).ok()?;
            // The PTY loop calls `ring`; it must never wait for a daemon.
            sock.set_nonblocking(true).ok()?;
            Some(Self {
                sock,
                port_file,
                port: Mutex::new(None),
            })
        }

        fn port(&self) -> Option<u16> {
            let mut cached = self.port.lock().ok()?;
            if let Some((read_at, port)) = *cached {
                if read_at.elapsed() < PORT_TTL {
                    return port;
                }
            }
            let port = std::fs::read_to_string(&self.port_file)
                .ok()
                .and_then(|s| s.trim().parse().ok());
            *cached = Some((Instant::now(), port));
            port
        }

        pub fn ring(&self, pid: u32, end_offset: u64) {
            let Some(port) = self.port() else { return };
            let mut frame = [0u8; 12];
            frame[..4].copy_from_slice(&pid.to_be_bytes());
            frame[4..].copy_from_slice(&end_offset.to_be_bytes());
            let _ = self.sock.send_to(&frame, (Ipv4Addr::LOCALHOST, port));
        }
    }

    /// Bind a port, advertise it in `port_file`, and pass every ring on.
    pub fn listen(
        port_file: &Path,
        on_ring: impl Fn(u32, LiveChunk) + Send + 'static,
    ) -> std::io::Result<()> {
        let sock = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0))?;
        sock.set_nonblocking(true)?;
        let port = sock.local_addr()?.port();
        let sock = tokio::net::UdpSocket::from_std(sock)?;
        if let Some(parent) = port_file.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(port_file, port.to_string())?;
        tokio::spawn(async move {
            let mut buf = [0u8; 64];
            loop {
                match sock.recv(&mut buf).await {
                    // Exactly a header: a ring has no payload to trust.
                    Ok(12) => {
                        if let Some((pid, chunk)) = decode_frame(&buf[..12]) {
                            on_ring(pid, chunk);
                        }
                    }
                    Ok(_) => {}
                    // Windows fails the read (WSAEMSGSIZE) for an oversized
                    // stray packet, which must not end the listener.
                    Err(_) => tokio::time::sleep(Duration::from_millis(10)).await,
                }
            }
        });
        Ok(())
    }
}

type Hub = Mutex<HashMap<u32, tokio::sync::broadcast::Sender<LiveChunk>>>;

fn hub() -> &'static Hub {
    static HUB: OnceLock<Hub> = OnceLock::new();
    HUB.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Hand a datagram to the agent's subscribers. The hub holds a channel only
/// while someone follows that agent: a channel nobody listens to is dropped
/// here, and a datagram for an agent nobody follows creates nothing. (Every
/// pid that ever published used to keep a 256-slot channel for the life of
/// the daemon.)
fn dispatch(hub: &Hub, pid: u32, chunk: LiveChunk) {
    let mut h = hub.lock().expect("live output hub poisoned");
    let Some(tx) = h.get(&pid) else { return };
    if tx.send(chunk).is_err() {
        // Err means no receiver is left.
        h.remove(&pid);
    }
}

/// A receiver for the agent's datagrams. Subscribing under the hub lock means
/// `dispatch` can never drop a channel between its creation and this
/// receiver. Channels whose followers have all gone are swept here too, so an
/// agent that stopped printing does not keep its channel either.
fn subscribe_in(hub: &Hub, pid: u32) -> tokio::sync::broadcast::Receiver<LiveChunk> {
    let mut h = hub.lock().expect("live output hub poisoned");
    h.retain(|_, tx| tx.receiver_count() > 0);
    h.entry(pid)
        .or_insert_with(|| tokio::sync::broadcast::channel(256).0)
        .subscribe()
}

/// Start the daemon-side socket once and subscribe to one agent's output.
#[cfg(unix)]
pub fn subscribe(pid: u32) -> tokio::sync::broadcast::Receiver<LiveChunk> {
    static STARTED: OnceLock<()> = OnceLock::new();
    STARTED.get_or_init(|| {
        let Some(path) = socket_path() else { return };
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::remove_file(&path);
        let Ok(sock) = StdUnixDatagram::bind(&path) else {
            return;
        };
        let _ = sock.set_nonblocking(true);
        let Ok(sock) = tokio::net::UnixDatagram::from_std(sock) else {
            return;
        };
        tokio::spawn(async move {
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                let Ok(n) = sock.recv(&mut buf).await else {
                    break;
                };
                let Some((pid, chunk)) = decode_frame(&buf[..n]) else {
                    continue;
                };
                dispatch(hub(), pid, chunk);
            }
        });
    });
    subscribe_in(hub(), pid)
}

/// Start the daemon-side doorbell once and subscribe to one agent's rings.
#[cfg(not(unix))]
pub fn subscribe(pid: u32) -> tokio::sync::broadcast::Receiver<LiveChunk> {
    static STARTED: OnceLock<()> = OnceLock::new();
    STARTED.get_or_init(|| {
        if let Some(dir) = crate::log_files::global_dir() {
            let _ = doorbell::listen(&dir.join(doorbell::PORT_FILE), |pid, chunk| {
                dispatch(hub(), pid, chunk)
            });
        }
    });
    subscribe_in(hub(), pid)
}

/// Deliver a chunk as the transport would.
#[cfg(test)]
pub fn inject(pid: u32, chunk: LiveChunk) {
    dispatch(hub(), pid, chunk);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn doorbell_rings_reach_the_listener_and_survive_its_restart() {
        let dir = tempfile::tempdir().unwrap();
        let port_file = dir.path().join("home").join(doorbell::PORT_FILE);
        let bell = doorbell::Ringer::new(port_file.clone()).unwrap();
        bell.ring(1111, 1); // no daemon yet: ignored

        // The second round is a restarted daemon on a new port.
        for _ in 0..2 {
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
            doorbell::listen(&port_file, move |pid, chunk| {
                let _ = tx.send((pid, chunk));
            })
            .unwrap();
            // A stray packet that is not a bare header is not a ring.
            let port: u16 = std::fs::read_to_string(&port_file)
                .unwrap()
                .parse()
                .unwrap();
            let stray = std::net::UdpSocket::bind(("127.0.0.1", 0)).unwrap();
            stray
                .send_to(b"0123456789abcdef", ("127.0.0.1", port))
                .unwrap();
            // The wrapper may hold the old answer for up to its TTL.
            let (pid, chunk) = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                loop {
                    bell.ring(1111, 42);
                    let wait = std::time::Duration::from_millis(50);
                    if let Ok(Some(got)) = tokio::time::timeout(wait, rx.recv()).await {
                        break got;
                    }
                }
            })
            .await
            .unwrap();
            assert_eq!((pid, chunk.end_offset), (1111, 42));
            assert!(chunk.data.is_empty());
        }
    }

    #[test]
    fn hub_keeps_channels_only_while_followed() {
        let hub: Hub = Mutex::new(HashMap::new());
        let chunk = |end: u64| LiveChunk {
            end_offset: end,
            data: b"x".to_vec(),
        };
        // Nobody follows pid 1111: its output creates nothing.
        dispatch(&hub, 1111, chunk(1));
        assert!(hub.lock().unwrap().is_empty());

        let mut rx = subscribe_in(&hub, 2222);
        dispatch(&hub, 2222, chunk(1));
        assert_eq!(rx.try_recv().unwrap().end_offset, 1);
        assert_eq!(hub.lock().unwrap().len(), 1);

        // The follower leaves: the next datagram drops the channel.
        drop(rx);
        dispatch(&hub, 2222, chunk(2));
        assert!(hub.lock().unwrap().is_empty());

        // A follower that left an agent which then went quiet is swept by the
        // next subscribe, to any agent.
        drop(subscribe_in(&hub, 3333));
        let _rx = subscribe_in(&hub, 4444);
        let h = hub.lock().unwrap();
        assert!(!h.contains_key(&3333));
        assert!(h.contains_key(&4444));
    }

    #[test]
    fn frame_round_trip() {
        let mut frame = Vec::new();
        frame.extend_from_slice(&42u32.to_be_bytes());
        frame.extend_from_slice(&1234u64.to_be_bytes());
        frame.extend_from_slice(b"hello");
        let (pid, chunk) = decode_frame(&frame).unwrap();
        assert_eq!(pid, 42);
        assert_eq!(chunk.end_offset, 1234);
        assert_eq!(chunk.data, b"hello");
        assert!(decode_frame(&frame[..11]).is_none());
    }
}
