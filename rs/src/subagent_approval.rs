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
        for j in i + 1..lines.len().min(i + 17) {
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
