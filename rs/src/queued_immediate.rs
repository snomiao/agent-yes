//! One raw queued-message shortcut per advertised hint, independent of spinner redraws.
//!
//! - `agy`: `▸ … (alt+m to send immediately)` → Alt+M (`\x1bm`).
//! - `claude` / `glm`: `ctrl+x ctrl+s to send now` (or `ctrl+enter to send now`) → Ctrl+X Ctrl+S (`\x18\x13`).
use regex::Regex;
use std::sync::LazyLock;

static AGY_HINT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^▸[^\r\n]*\(alt\+m to send immediately\)$").unwrap());
static CLAUDE_HINT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:ctrl\+x ctrl\+s|ctrl\+enter) to send now$").unwrap());

#[derive(Default)]
pub struct QueuedImmediate {
    last_hint: Option<String>,
}

impl QueuedImmediate {
    pub fn next(
        &mut self,
        cli: &str,
        screen: &str,
        enabled: bool,
        blocked: bool,
    ) -> Option<&'static [u8]> {
        let (pattern, shortcut): (&Regex, &'static [u8]) = match cli {
            "agy" => (&AGY_HINT, b"\x1bm"),
            "claude" | "glm" => (&CLAUDE_HINT, b"\x18\x13"),
            _ => {
                self.last_hint = None;
                return None;
            }
        };
        let hint = screen
            .lines()
            .map(str::trim)
            .find(|line| pattern.is_match(line));
        if hint.is_none() {
            self.last_hint = None;
        }
        let hint = hint?;
        if !enabled || blocked || self.last_hint.as_deref() == Some(hint) {
            return None;
        }
        self.last_hint = Some(hint.to_owned());
        Some(shortcut)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sends_once_per_hint_without_enter_or_cancellation() {
        let mut action = QueuedImmediate::default();
        let hint = "  ▸ synthetic message (alt+m to send immediately)";
        assert_eq!(action.next("agy", hint, true, false), Some(&b"\x1bm"[..]));
        assert_eq!(
            action.next("agy", &format!("Running 2s\n{hint}"), true, false),
            None
        );
        assert_eq!(action.next("agy", "> ", true, false), None);
        assert_eq!(action.next("agy", hint, true, false), Some(&b"\x1bm"[..]));
    }

    #[test]
    fn respects_manual_mode_and_permission_prompts() {
        let mut action = QueuedImmediate::default();
        let hint = "▸ synthetic message (Alt+M to send immediately)";
        assert_eq!(action.next("agy", hint, false, false), None);
        assert_eq!(action.next("agy", hint, true, true), None);
        assert_eq!(action.next("agy", hint, true, false), Some(&b"\x1bm"[..]));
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
            "  ctrl+x ctrl+s to send now",
        ] {
            assert_eq!(action.next("agy", screen, true, false), None);
        }
    }

    #[test]
    fn claude_sends_ctrl_x_ctrl_s_once_per_hint_despite_spinner_redraws() {
        for cli in ["claude", "glm"] {
            let mut action = QueuedImmediate::default();
            let screen = [
                "  synthetic queued message",
                "  ctrl+x ctrl+s to send now",
                "✻ Working… (5s)",
                "────────",
                "❯ Press up to edit queued messages",
                "────────",
            ]
            .join("\n");
            assert_eq!(
                action.next(cli, &screen, true, false),
                Some(&b"\x18\x13"[..])
            );
            assert_eq!(
                action.next(cli, &screen.replace("(5s)", "(6s)"), true, false),
                None
            );
            assert_eq!(action.next(cli, "❯ ", true, false), None);
            assert_eq!(
                action.next(cli, "  Ctrl+X Ctrl+S to send now", true, false),
                Some(&b"\x18\x13"[..])
            );
            assert_eq!(action.next(cli, "❯ ", true, false), None);
            assert_eq!(
                action.next(cli, "  ctrl+enter to send now", true, false),
                Some(&b"\x18\x13"[..])
            );
        }
    }

    #[test]
    fn claude_respects_manual_mode_and_blocked_prompts() {
        let mut action = QueuedImmediate::default();
        let hint = "  ctrl+x ctrl+s to send now";
        assert_eq!(action.next("claude", hint, false, false), None);
        assert_eq!(action.next("claude", hint, true, true), None);
        assert_eq!(
            action.next("claude", hint, true, false),
            Some(&b"\x18\x13"[..])
        );
    }

    #[test]
    fn claude_ignores_prose_diffs_and_other_cli_hints() {
        let mut action = QueuedImmediate::default();
        for screen in [
            "Press up to edit queued messages",
            "ctrl+x ctrl+s",
            "Press ctrl+x ctrl+s to send now",
            "> explain ctrl+x ctrl+s to send now",
            "Documentation: ctrl+x ctrl+s to send now",
            "ctrl+x ctrl+s to send now quoted suffix",
            "+  ctrl+x ctrl+s to send now",
            "\"  ctrl+x ctrl+s to send now\",",
            "▸ synthetic message (alt+m to send immediately)",
        ] {
            assert_eq!(action.next("claude", screen, true, false), None);
        }
        assert_eq!(
            action.next("codex", "  ctrl+x ctrl+s to send now", true, false),
            None
        );
    }
}
