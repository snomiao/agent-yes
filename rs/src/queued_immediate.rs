//! One raw Alt+M per advertised queued-message hint, independent of spinner redraws.
use regex::Regex;
use std::sync::LazyLock;

static HINT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^▸[^\r\n]*\(alt\+m to send immediately\)$").unwrap());

#[derive(Default)]
pub struct QueuedImmediate {
    last_hint: Option<String>,
}

impl QueuedImmediate {
    pub fn next(&mut self, screen: &str, enabled: bool, blocked: bool) -> Option<&'static [u8]> {
        let hint = screen
            .lines()
            .map(str::trim)
            .find(|line| HINT.is_match(line));
        if hint.is_none() {
            self.last_hint = None;
        }
        let hint = hint?;
        if !enabled || blocked || self.last_hint.as_deref() == Some(hint) {
            return None;
        }
        self.last_hint = Some(hint.to_owned());
        Some(b"\x1bm")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sends_once_per_hint_without_enter_or_cancellation() {
        let mut action = QueuedImmediate::default();
        let hint = "  ▸ synthetic message (alt+m to send immediately)";
        assert_eq!(action.next(hint, true, false), Some(&b"\x1bm"[..]));
        assert_eq!(
            action.next(&format!("Running 2s\n{hint}"), true, false),
            None
        );
        assert_eq!(action.next("> ", true, false), None);
        assert_eq!(action.next(hint, true, false), Some(&b"\x1bm"[..]));
    }

    #[test]
    fn respects_manual_mode_and_permission_prompts() {
        let mut action = QueuedImmediate::default();
        let hint = "▸ synthetic message (Alt+M to send immediately)";
        assert_eq!(action.next(hint, false, false), None);
        assert_eq!(action.next(hint, true, true), None);
        assert_eq!(action.next(hint, true, false), Some(&b"\x1bm"[..]));
    }

    #[test]
    fn ignores_composer_prose_and_unrelated_queue_notices() {
        let mut action = QueuedImmediate::default();
        for screen in [
            "Press up to edit queued messages",
            "Alt+M to send immediately",
            "> explain (alt+m to send immediately)",
            "Documentation: ▸ synthetic message (alt+m to send immediately)",
            "▸ synthetic message (alt+m to send immediately) quoted suffix",
        ] {
            assert_eq!(action.next(screen, true, false), None);
        }
    }
}
