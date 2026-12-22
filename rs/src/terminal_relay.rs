//! What the wrapper forwards to the real terminal.
//!
//! The wrapper already answers the child's cursor-position queries from its own
//! virtual terminal, so forwarding them lets the real terminal answer too: the
//! second reply reaches the child as typed text (`R[37;3R…` in a prompt) and
//! costs a round trip. Empty synchronized-output frames draw nothing but still
//! make the real terminal begin and end a sync cycle each time.
use std::borrow::Cow;

const EMPTY_SYNC_FRAME: &str = "\x1b[?2026h\x1b[?2026l";
/// Cursor-position queries (DSR 6 and DECXCPR). The vterm answers both.
const CURSOR_QUERIES: [&str; 2] = ["\x1b[6n", "\x1b[?6n"];

/// The bytes of `chunk` worth relaying to the real terminal. Empty when the
/// whole chunk was relay-only noise.
pub fn for_terminal(chunk: &str) -> Cow<'_, str> {
    if !chunk.contains('\x1b') {
        return Cow::Borrowed(chunk);
    }
    let mut out = Cow::Borrowed(chunk);
    for pat in std::iter::once(EMPTY_SYNC_FRAME).chain(CURSOR_QUERIES) {
        if out.contains(pat) {
            out = Cow::Owned(out.replace(pat, ""));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_text_is_untouched() {
        assert!(matches!(for_terminal("hello"), Cow::Borrowed("hello")));
    }

    #[test]
    fn empty_sync_frames_are_dropped_but_filled_ones_kept() {
        assert_eq!(for_terminal("\x1b[?2026h\x1b[?2026l"), "");
        assert_eq!(
            for_terminal("\x1b[?2026h\x1b[?2026l\x1b[?2026hhi\x1b[?2026l"),
            "\x1b[?2026hhi\x1b[?2026l"
        );
    }

    #[test]
    fn cursor_queries_are_not_relayed_other_escapes_are() {
        assert_eq!(for_terminal("a\x1b[6nb\x1b[?6nc"), "abc");
        assert_eq!(for_terminal("\x1b[31mred\x1b[0m"), "\x1b[31mred\x1b[0m");
        assert_eq!(for_terminal("\x1b[c"), "\x1b[c");
    }
}
