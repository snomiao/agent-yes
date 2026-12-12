//! Ask the real terminal where its cursor is without losing keystrokes.
//!
//! crossterm's `cursor::position()` reads the reply through its own event
//! queue, and a key that arrives before the reply stays in that queue, which
//! nothing here drains: the key never reaches the child. This reads the
//! terminal directly instead and hands back every byte that wasn't the reply,
//! so the caller can forward it.

use std::io::Write;
use std::os::fd::RawFd;
use std::time::{Duration, Instant};

/// Writes `ESC[6n` to `out`, then reads `input` (a terminal, switched to raw
/// mode for the duration) until a cursor position report arrives or `timeout`
/// passes. Returns the report as a 0-based `(col, row)`, if one arrived, and
/// every other byte read, in order.
///
/// A report is `ESC[<row>;<col>R`, which is also what a modified F3 sends
/// (`ESC[1;<mod>R`): that key pressed while waiting is taken as the reply.
/// A reply that arrives after `timeout` is not consumed here: whoever reads
/// `input` next gets it, so keep `timeout` above a slow link's round trip.
pub fn query(
    input: RawFd,
    out: &mut impl Write,
    timeout: Duration,
) -> (Option<(u16, u16)>, Vec<u8>) {
    let mut other = Vec::new();
    let Some(saved) = make_raw(input) else {
        return (None, other);
    };
    let deadline = Instant::now() + timeout;
    let mut pos = None;
    if out.write_all(b"\x1b[6n").and_then(|_| out.flush()).is_ok() {
        let mut buf = [0u8; 256];
        while pos.is_none() {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            // Round up so a wait doesn't end just short of the deadline.
            let ms = left.as_nanos().div_ceil(1_000_000) as libc::c_int;
            let ready = wait_readable(input, ms);
            if ready == 0 || (ready < 0 && interrupted()) {
                continue; // timed out (the deadline check decides) or a signal, e.g. SIGWINCH
            }
            if ready < 0 {
                break;
            }
            // SAFETY: reads at most buf.len() bytes into buf.
            let n = unsafe { libc::read(input, buf.as_mut_ptr().cast(), buf.len()) };
            if n < 0 && interrupted() {
                continue;
            }
            if n <= 0 {
                break;
            }
            other.extend_from_slice(&buf[..n as usize]);
            pos = take_report(&mut other);
        }
    }
    // SAFETY: restores the settings make_raw saved for this fd.
    unsafe { libc::tcsetattr(input, libc::TCSANOW, &saved) };
    (pos, other)
}

/// Wait up to `ms` milliseconds for `fd` to become readable: 1 when it is, 0 on
/// timeout, -1 on error (see `errno`).
///
/// `select(2)`, not `poll(2)`: on macOS `poll` does not work on a descriptor
/// opened from `/dev/tty` (it reports POLLNVAL at once, "ready", and the read
/// that follows then blocks with no timeout), and the controlling terminal is
/// exactly what is opened when stdin is a pipe. `select` works on both.
pub fn wait_readable(fd: RawFd, ms: libc::c_int) -> libc::c_int {
    if fd < 0 || fd as usize >= libc::FD_SETSIZE {
        return -1;
    }
    let ms = ms.max(0);
    let mut tv = libc::timeval {
        tv_sec: (ms / 1000) as libc::time_t,
        tv_usec: ((ms % 1000) * 1000) as libc::suseconds_t,
    };
    // SAFETY: one valid descriptor below FD_SETSIZE in a zeroed set; the other
    // sets are null; `tv` outlives the call.
    unsafe {
        let mut set: libc::fd_set = std::mem::zeroed();
        libc::FD_ZERO(&mut set);
        libc::FD_SET(fd, &mut set);
        libc::select(
            fd + 1,
            &mut set,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut tv,
        )
    }
}

fn interrupted() -> bool {
    std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted
}

/// Switch `fd` to raw mode; returns the settings to restore, or None if it
/// isn't a terminal.
fn make_raw(fd: RawFd) -> Option<libc::termios> {
    // SAFETY: termios is plain data that tcgetattr fills in or leaves alone.
    unsafe {
        let mut saved: libc::termios = std::mem::zeroed();
        if libc::tcgetattr(fd, &mut saved) != 0 {
            return None;
        }
        let mut raw = saved;
        libc::cfmakeraw(&mut raw);
        if libc::tcsetattr(fd, libc::TCSANOW, &raw) != 0 {
            return None;
        }
        Some(saved)
    }
}

/// Remove the first complete cursor position report from `buf` and return it
/// as a 0-based `(col, row)`. A partial report is left for the next read.
fn take_report(buf: &mut Vec<u8>) -> Option<(u16, u16)> {
    let mut from = 0;
    while let Some(off) = buf[from..].windows(2).position(|w| w == b"\x1b[") {
        let start = from + off;
        if let Some((row, col, len)) = parse_report(&buf[start + 2..]) {
            buf.drain(start..start + 2 + len);
            return Some((col.saturating_sub(1), row.saturating_sub(1)));
        }
        from = start + 1;
    }
    None
}

/// Split keys read during the query into the chunks the stdin loop expects:
/// it acts on a chunk holding Ctrl+C (0x03) or Ctrl+Y (0x19) and drops the
/// rest of it, so each of those gets a chunk of its own.
pub fn chunks(keys: &[u8]) -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    for part in keys.split_inclusive(|&b| b == 0x03 || b == 0x19) {
        match part.split_last() {
            Some((&c, text)) if c == 0x03 || c == 0x19 => {
                if !text.is_empty() {
                    out.push(text.to_vec());
                }
                out.push(vec![c]);
            }
            _ => out.push(part.to_vec()),
        }
    }
    out
}

/// `<row>;<col>R` at the start of `s`, as (row, col, bytes used).
fn parse_report(s: &[u8]) -> Option<(u16, u16, usize)> {
    let end = s.iter().position(|&b| !(b.is_ascii_digit() || b == b';'))?;
    if s[end] != b'R' {
        return None;
    }
    let (row, col) = std::str::from_utf8(&s[..end]).ok()?.split_once(';')?;
    Some((row.parse().ok()?, col.parse().ok()?, end + 1))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use std::io::Read;
    use std::os::fd::{AsRawFd, FromRawFd};

    /// A pseudo-terminal pair: (the terminal's side, the program's side).
    fn pty() -> (File, File) {
        let (mut master, mut slave) = (0, 0);
        // SAFETY: out-params only; null name/termios/winsize are allowed.
        let r = unsafe {
            libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        assert_eq!(r, 0, "openpty failed");
        // SAFETY: openpty just returned these two fds, owned by nobody else.
        unsafe { (File::from_raw_fd(master), File::from_raw_fd(slave)) }
    }

    /// Plays the terminal: waits for the query, then writes each chunk.
    fn terminal(mut master: File, chunks: Vec<&'static [u8]>) -> std::thread::JoinHandle<()> {
        std::thread::spawn(move || {
            let mut q = [0u8; 4];
            master.read_exact(&mut q).unwrap();
            assert_eq!(&q, b"\x1b[6n");
            for chunk in chunks {
                master.write_all(chunk).unwrap();
                std::thread::sleep(Duration::from_millis(50));
            }
            // Keep the terminal side open until the query is over.
            std::thread::sleep(Duration::from_millis(500));
        })
    }

    #[test]
    fn key_before_the_reply_is_kept() {
        let (master, slave) = pty();
        // A key, then the reply split across two reads.
        let term = terminal(master, vec![b"x\x1b[4;", b"1R"]);
        let (pos, other) = query(
            slave.as_raw_fd(),
            &mut slave.try_clone().unwrap(),
            Duration::from_secs(5),
        );
        assert_eq!(pos, Some((0, 3)));
        assert_eq!(other, b"x");
        term.join().unwrap();
    }

    #[test]
    fn keys_are_kept_when_the_terminal_never_answers() {
        let (master, slave) = pty();
        let term = terminal(master, vec![b"ab", b"\x1b[A"]); // keys and an arrow, no reply
        let started = Instant::now();
        let (pos, other) = query(
            slave.as_raw_fd(),
            &mut slave.try_clone().unwrap(),
            Duration::from_millis(300),
        );
        assert_eq!(pos, None);
        assert_eq!(other, b"ab\x1b[A");
        assert!(started.elapsed() >= Duration::from_millis(300));
        term.join().unwrap();
    }

    #[test]
    fn wait_readable_times_out_then_sees_data() {
        let (mut master, slave) = pty();
        let started = Instant::now();
        assert_eq!(wait_readable(slave.as_raw_fd(), 150), 0);
        assert!(started.elapsed() >= Duration::from_millis(140));
        // A cooked terminal makes a whole line readable, not a single key.
        master.write_all(b"k\n").unwrap();
        assert_eq!(wait_readable(slave.as_raw_fd(), 2000), 1);
        assert_eq!(wait_readable(-1, 10), -1);
    }

    #[test]
    fn not_a_terminal_returns_at_once() {
        let (pos, other) = query(-1, &mut Vec::new(), Duration::from_secs(5));
        assert_eq!((pos, other), (None, Vec::new()));
    }

    #[test]
    fn chunks_give_ctrl_c_and_ctrl_y_their_own_chunk() {
        assert_eq!(
            chunks(b"ab\x03cd\x19\x19e"),
            vec![
                b"ab".to_vec(),
                vec![0x03],
                b"cd".to_vec(),
                vec![0x19],
                vec![0x19],
                b"e".to_vec()
            ]
        );
        assert_eq!(chunks(b"plain"), vec![b"plain".to_vec()]);
        assert!(chunks(b"").is_empty());
    }

    #[test]
    fn take_report_leaves_other_sequences() {
        let mut buf = b"\x1b[A\x1b[12;40Rq".to_vec();
        assert_eq!(take_report(&mut buf), Some((39, 11)));
        assert_eq!(buf, b"\x1b[Aq");
        let mut partial = b"\x1b[12;4".to_vec();
        assert_eq!(take_report(&mut partial), None);
        assert_eq!(partial, b"\x1b[12;4");
    }
}
