// needs_input classification (ts/needsInput.ts), shared by the serve daemon's
// /api/ls (rs/src/serve/meta.rs re-exports it) and the native `ay ls --json`
// path (rs/src/ls_native.rs), so both read a menu off the screen identically.

use once_cell::sync::Lazy;
use regex::Regex;

static RE_HR: Lazy<Regex> = Lazy::new(|| Regex::new(r"^─+$").unwrap());
static RE_ESC: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^esc to (interrupt|cancel)").unwrap());
static RE_SHORTCUTS: Lazy<Regex> = Lazy::new(|| Regex::new(r"\? for shortcuts").unwrap());
static RE_COMPACT: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)\d+%\s*until auto-compact").unwrap());

fn is_chrome_line(s: &str) -> bool {
    let t = s.trim();
    t.is_empty()
        || RE_HR.is_match(t)
        || RE_ESC.is_match(t)
        || RE_SHORTCUTS.is_match(t)
        || RE_COMPACT.is_match(t)
}

/// Returns the pending question when the screen shows an unresolved selection
/// menu, else None. `working` short-circuits: a spinner means real work is
/// happening, so a menu lingering in the scrollback doesn't count.
pub fn classify_needs_input(
    lines: &[String],
    needs_input: &[Regex],
    working: &[Regex],
) -> Option<String> {
    if needs_input.is_empty() {
        return None;
    }
    let text = lines.join("\n");
    if working.iter().any(|re| re.is_match(&text)) {
        return None;
    }
    if !needs_input.iter().any(|re| re.is_match(&text)) {
        return None;
    }
    // Anchor on the LAST line carrying a menu-cursor match, then take a little
    // context above (the question) and below (the options).
    let last = lines
        .iter()
        .enumerate()
        .filter(|(_, l)| needs_input.iter().any(|re| re.is_match(l)))
        .map(|(i, _)| i)
        .next_back()?;
    let start = last.saturating_sub(6);
    let end = (last + 6).min(lines.len());
    let block: Vec<&str> = lines[start..end]
        .iter()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty() && !is_chrome_line(l))
        .collect();
    let joined = block.join(" • ");
    // 400 CHARS (not bytes) — the TS slice is UTF-16-ish but char-truncation is
    // the closest safe equivalent and never splits a multibyte glyph.
    Some(joined.chars().take(400).collect())
}

/// Whether the rendered screen shows a `working` busy marker (ts/needsInput.ts
/// isWorkingScreen) — the `stuck` check pairs it with a long-silent log.
pub fn is_working_screen(lines: &[String], working: &[Regex]) -> bool {
    if working.is_empty() {
        return false;
    }
    let text = lines.join("\n");
    working.iter().any(|re| re.is_match(&text))
}
