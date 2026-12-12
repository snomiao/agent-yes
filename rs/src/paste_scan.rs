//! Bracketed-paste awareness for the keystroke path.
//!
//! `ay send` writes a message into the agent's FIFO as one bracketed paste
//! (`ESC[200~ … ESC[201~`), and the wrapper's input loop reads that FIFO through
//! the same channel as the user's keys. A 0x03, a 0x19 or a `/auto` line inside
//! a paste is message content, not the user pressing Ctrl+C or Ctrl+Y: without
//! this a message could abort or reconfigure the agent it is meant to inform.

/// Tracks bracketed-paste state across input chunks, so text inside a paste is
/// never read as a control key.
#[derive(Debug, Default)]
pub struct PasteScan {
    in_paste: bool,
    matched: usize,
}

/// What [`PasteScan::scan`] found outside any paste.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Scan {
    pub ctrl_c: usize,
    pub ctrl_y: bool,
    /// The bytes outside a paste, in order: what a typed line is made of.
    pub outside: Vec<u8>,
}

const PASTE_START: &[u8] = b"\x1b[200~";
const PASTE_END: &[u8] = b"\x1b[201~";

impl PasteScan {
    pub fn scan(&mut self, data: &[u8]) -> Scan {
        let mut out = Scan::default();
        for &b in data {
            let was_in_paste = self.in_paste;
            let marker = if self.in_paste {
                PASTE_END
            } else {
                PASTE_START
            };
            if b == marker[self.matched] {
                self.matched += 1;
                if self.matched == marker.len() {
                    self.in_paste = !self.in_paste;
                    self.matched = 0;
                }
            } else {
                self.matched = usize::from(b == marker[0]);
            }
            if was_in_paste {
                continue;
            }
            match b {
                0x03 => out.ctrl_c += 1,
                0x19 => out.ctrl_y = true,
                _ => {}
            }
            out.outside.push(b);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_keys_are_controls() {
        let mut scan = PasteScan::default();
        let found = scan.scan(b"ab\x03\x03c\x19");
        assert_eq!(found.ctrl_c, 2);
        assert!(found.ctrl_y);
        assert_eq!(found.outside, b"ab\x03\x03c\x19");
    }

    #[test]
    fn controls_inside_a_paste_are_content() {
        let mut scan = PasteScan::default();
        let found = scan.scan(b"\x1b[200~x\x03y\x19\n/auto\n\x1b[201~\r");
        assert_eq!(found.ctrl_c, 0);
        assert!(!found.ctrl_y);
        // Outside: the start marker and the submit after the paste; the paste
        // itself (end marker included) is content.
        assert_eq!(found.outside, b"\x1b[200~\r");
    }

    #[test]
    fn a_control_after_the_paste_counts_again() {
        let mut scan = PasteScan::default();
        let found = scan.scan(b"\x1b[200~\x03\x1b[201~\x03");
        assert_eq!(found.ctrl_c, 1);
    }

    #[test]
    fn paste_state_survives_chunk_boundaries() {
        let mut scan = PasteScan::default();
        // The start marker split in two, content over three chunks, the end marker split.
        assert_eq!(scan.scan(b"\x1b[20").ctrl_c, 0);
        assert_eq!(scan.scan(b"0~a\x03").ctrl_c, 0);
        assert_eq!(scan.scan(b"b\x03\x1b[2").ctrl_c, 0);
        assert_eq!(scan.scan(b"01~\x03").ctrl_c, 1);
    }

    #[test]
    fn a_marker_that_never_completes_opens_nothing() {
        let mut scan = PasteScan::default();
        let found = scan.scan(b"\x1b[200x\x03\x1b\x1b[200~\x03\x1b[201~");
        // The first Ctrl+C is outside (the marker broke off); the second is inside.
        assert_eq!(found.ctrl_c, 1);
    }

    #[test]
    fn a_second_start_marker_inside_a_paste_does_not_nest() {
        let mut scan = PasteScan::default();
        let found = scan.scan(b"\x1b[200~\x1b[200~\x03\x1b[201~\x03");
        assert_eq!(found.ctrl_c, 1);
    }
}
