//! A raw Ctrl+K action bound to a visible subagent approval card.
use regex::Regex;
use std::sync::LazyLock;

static HEADING: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^┃\s+.+ needs approval for \S").unwrap());
static FOOTER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:┃\s*)?ctrl\+k approve(?: · alt\+j manage)?$").unwrap());

fn approval_card(screen: &str) -> Option<String> {
    let lines: Vec<_> = screen.lines().map(str::trim).collect();
    for (i, line) in lines.iter().enumerate() {
        if !HEADING.is_match(line) {
            continue;
        }
        for j in i + 1..lines.len() {
            if HEADING.is_match(lines[j]) {
                break;
            }
            if FOOTER.is_match(lines[j]) {
                return Some(lines[i..=j].join("\n"));
            }
        }
    }
    None
}

#[derive(Default)]
pub struct SubagentApproval {
    last_card: Option<String>,
    pub visible: bool,
}

impl SubagentApproval {
    #[cfg(unix)]
    pub fn last_card(&self) -> Option<&str> {
        self.last_card.as_deref()
    }

    #[cfg(unix)]
    pub fn restore_last_card(&mut self, card: Option<String>) {
        self.last_card = card;
    }

    pub fn next(&mut self, screen: &str, enabled: bool, blocked: bool) -> Option<&'static [u8]> {
        let card = approval_card(screen);
        self.visible = card.is_some();
        if card.is_none() {
            self.last_card = None;
        }
        let card = card?;
        if !enabled || blocked || self.last_card.as_ref() == Some(&card) {
            return None;
        }
        self.last_card = Some(card);
        Some(b"\x0b")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn approves_tall_multiline_card_once_and_ignores_redraws() {
        let mut lines = vec![
            "┃ worker needs approval for Bash".to_string(),
            "┃ ● Bash(gh pr create --title \"example\" --body \"$(cat <<'EOF'".to_string(),
        ];
        for i in 1..=33 {
            lines.push(format!("┃   line {i} of body"));
        }
        lines.push("┃ EOF".to_string());
        lines.push("┃ )\")".to_string());
        lines.push("┃ ctrl+k approve · alt+j manage".to_string());
        let tall_card = lines.join("\n");

        let mut action = SubagentApproval::default();
        assert_eq!(
            action.next(&tall_card, true, false),
            Some(b"\x0b".as_slice())
        );
        assert!(action.visible);
        assert_eq!(
            action.next(&format!("Running 2s\n{tall_card}"), true, false),
            None
        );
        assert_eq!(
            action.next(&format!("Running 3s\n{tall_card}"), true, false),
            None
        );
        assert_eq!(action.next("> ", true, false), None);
        assert!(!action.visible);
        assert_eq!(
            action.next(&tall_card, true, false),
            Some(b"\x0b".as_slice())
        );
    }

    #[test]
    fn pairs_each_heading_with_its_own_footer() {
        let screen = [
            "┃ old-worker needs approval for Bash",
            "┃ ● Bash(echo old)",
            "┃ new-worker needs approval for Bash",
            "┃ ● Bash(echo new)",
            "┃ ctrl+k approve · alt+j manage",
        ]
        .join("\n");

        let mut action = SubagentApproval::default();
        assert_eq!(action.next(&screen, true, false), Some(b"\x0b".as_slice()));
        let updated = screen.replace("echo old", "echo older");
        assert_eq!(action.next(&updated, true, false), None);
    }
}
