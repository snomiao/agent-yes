//! What `ay ls` and `ay status` read off an agent's rendered screen, as
//! `ts/subcommands.ts`, `ts/needsInput.ts` and `ts/todoParse.ts` read it.
//!
//! `serve/meta.rs` has relatives of these for the daemon's `/api/ls`. They cut
//! by characters, merge the user's own config into the patterns and accept a
//! looser todo anchor; the TypeScript CLI does none of that.

use super::js;
use crate::config_loader::{compile_regex_list, ConfigFile, RegexSource};
use once_cell::sync::Lazy;
use regex::Regex;

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("built-in pattern")
}

/// The `needsInput` / `working` patterns of one CLI, from the shared defaults.
#[derive(Default)]
pub struct Patterns {
    pub needs_input: Vec<Regex>,
    pub working: Vec<Regex>,
}

pub fn patterns(cli: &str) -> Option<Patterns> {
    static DEFAULTS: Lazy<ConfigFile> = Lazy::new(|| {
        serde_yaml::from_str(include_str!("../../default.config.yaml")).unwrap_or_default()
    });
    let raw = DEFAULTS.clis.get(cli)?;
    let compile = |list: &Option<Vec<RegexSource>>| {
        let mut list = list.clone();
        for source in list.iter_mut().flatten() {
            let (RegexSource::Pattern(pattern) | RegexSource::Structured { pattern, .. }) = source;
            // JavaScript's digits are ASCII only.
            *pattern = pattern.replace(r"\d", "[0-9]");
        }
        compile_regex_list(list).ok()
    };
    Some(Patterns {
        needs_input: compile(&raw.needs_input)?,
        working: compile(&raw.working)?,
    })
}

/// `isWorkingScreen`
pub fn is_working(lines: &[String], working: &[Regex]) -> bool {
    let text = lines.join("\n");
    working.iter().any(|p| p.is_match(&text))
}

/// `classifyNeedsInput`: the pending question, cut to 400 UTF-16 units.
pub fn needs_input(lines: &[String], cfg: &Patterns) -> Option<Vec<u16>> {
    static CHROME: Lazy<Regex> = Lazy::new(|| {
        re(
            r"^─+$|(?i:^esc to (?:interrupt|cancel))|\? for shortcuts|(?i:[0-9]+%\s*until auto-compact)",
        )
    });
    if cfg.needs_input.is_empty() || is_working(lines, &cfg.working) {
        return None;
    }
    let text = lines.join("\n");
    if !cfg.needs_input.iter().any(|p| p.is_match(&text)) {
        return None;
    }
    let after_last = lines
        .iter()
        .rposition(|l| cfg.needs_input.iter().any(|p| p.is_match(l)))
        .map_or(0, |i| i + 1);
    let start = after_last.saturating_sub(7);
    let end = (after_last + 5).min(lines.len());
    let block: Vec<&str> = lines[start..end]
        .iter()
        .map(|l| js::trim(l))
        .filter(|l| !l.is_empty() && !CHROME.is_match(l))
        .collect();
    Some(js::head(&block.join(" • "), 400))
}

fn is_chrome(line: &str) -> bool {
    static CHROME: Lazy<Regex> = Lazy::new(|| {
        re(concat!(
            r"^─+$|^\? for shortcuts|(?i:^esc to interrupt)|(?i:[0-9]+%\s*until auto-compact)",
            r"|(?i:^/model\s+)|(?i:^⧉\s+In\s+)|(?i:^●\s+(?:high|medium|low)\s*[·•])",
            r"|(?i:^[·•]\s*[0-9]+\s+(?:left|request))",
        ))
    });
    let s = js::trim(line);
    s.is_empty() || CHROME.is_match(s)
}

fn is_spinner(line: &str) -> bool {
    static SPINNER: Lazy<Regex> =
        Lazy::new(|| re(r"^[^0-9A-Za-z_\s❯>⎿✓✗]\s+[A-Z][0-9A-Za-z_]+[….]"));
    static THINKING: Lazy<Regex> = Lazy::new(|| re(r"(?i)still thinking"));
    SPINNER.is_match(js::trim(line)) || THINKING.is_match(line)
}

fn clipped(line: &str) -> Vec<u16> {
    if js::len(line) <= 80 {
        return line.encode_utf16().collect();
    }
    let mut out = js::head(line, 79);
    out.push('…' as u16);
    out
}

/// `extractActivityFromLines`: one line about what the agent is doing.
pub fn activity(lines: &[String]) -> Option<Vec<u16>> {
    static VERB: Lazy<Regex> = Lazy::new(|| re(r"^.\s+([0-9A-Za-z_]+[^(]*)(?:\s*\(|$)"));
    static STATUS_DOT: Lazy<Regex> =
        Lazy::new(|| re(r"^[^0-9A-Za-z_\s❯>]\s+[A-Z][0-9A-Za-z_]+[….]"));

    let clean: Vec<&str> = lines
        .iter()
        .map(String::as_str)
        .filter(|l| !is_chrome(l))
        .collect();
    let last_prompt = clean.iter().rposition(|l| js::trim(l).starts_with('❯'));
    let last_spinner = clean.iter().rposition(|l| is_spinner(js::trim(l)));

    // A prompt below the last spinner: the agent is waiting for input.
    if last_prompt > last_spinner {
        let row = js::trim(clean[last_prompt?]);
        let text = js::trim(&row['❯'.len_utf8()..]);
        return (!text.is_empty()).then(|| format!("» {text}").encode_utf16().collect());
    }

    if let Some(line) = clean.iter().find(|l| is_spinner(l)) {
        let what = match VERB.captures(js::trim(line)) {
            Some(m) => format!("✳ {}", js::trim(&m[1])),
            None => "thinking…".to_string(),
        };
        return Some(what.encode_utf16().collect());
    }

    // `✻` just finished: the nearest row above it that says something.
    let cooked = clean.iter().position(|l| {
        let mut chars = js::trim(l).chars();
        chars.next() == Some('✻') && chars.next().is_some_and(char::is_whitespace)
    });
    if let Some(at) = cooked {
        let near = clean[at.saturating_sub(8)..at]
            .iter()
            .rev()
            .map(|l| js::trim(l))
            .find(|l| !l.starts_with(['✻', '✢', '⧉', '❯']));
        if let Some(line) = near {
            return Some(clipped(line));
        }
    }

    clean
        .iter()
        .rev()
        .map(|l| js::trim(l))
        .find(|l| !l.starts_with(['─', '●', '○', '◉', '⧉']) && !STATUS_DOT.is_match(l))
        .map(clipped)
}

const ANCHOR: char = '⎿';

#[derive(PartialEq, Clone, Copy)]
enum Marker {
    Done,
    Open,
}

fn marker_glyph(c: char) -> Option<Marker> {
    match c {
        '✔' | '☑' | '✓' | '☒' => Some(Marker::Done),
        '◼' | '◻' | '☐' => Some(Marker::Open),
        _ => None,
    }
}

fn marker_of(line: &str) -> Option<Marker> {
    let s = js::trim(line);
    let s = s.strip_prefix(ANCHOR).map_or(s, js::trim);
    marker_glyph(s.chars().next()?)
}

/// `mayHoldTaskBlock`: spares most logs the replay of a 256 KB window.
pub fn may_hold_tasks(raw: &[u8]) -> bool {
    static REPEAT: Lazy<Regex> = Lazy::new(|| re(r"\x1b\[[0-9;]*b"));
    let text = String::from_utf8_lossy(raw);
    if !text.contains(ANCHOR) {
        return false;
    }
    let wanted = if REPEAT.is_match(&text) { 1 } else { 2 };
    text.chars()
        .filter(|c| marker_glyph(*c).is_some())
        .take(wanted)
        .count()
        == wanted
}

/// `parseTaskCounts`: `(done, total)` of the most recent todo block.
pub fn task_counts(lines: &[String]) -> Option<(usize, usize)> {
    let mut best = None;
    let mut i = 0;
    while i < lines.len() {
        let run: Vec<Marker> = lines[i..].iter().map_while(|l| marker_of(l)).collect();
        if run.is_empty() {
            i += 1;
            continue;
        }
        let bare_above = i > 0
            && js::trim(&lines[i - 1])
                .strip_prefix(ANCHOR)
                .is_some_and(|rest| js::trim(rest).is_empty());
        if run.len() >= 2 && (bare_above || lines[i].contains(ANCHOR)) {
            let done = run.iter().filter(|m| **m == Marker::Done).count();
            best = Some((done, run.len()));
        }
        i += run.len();
    }
    best
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows(lines: &[&str]) -> Vec<String> {
        lines.iter().map(|s| (*s).to_string()).collect()
    }

    fn seen(lines: &[&str]) -> Option<String> {
        activity(&rows(lines)).map(|u| js::printed(&u))
    }

    #[test]
    fn activity_reads_the_screen_as_typescript_does() {
        // A spinner says what it is doing, without its timing.
        assert_eq!(
            seen(&["hello", "✻ Baking… (12s · esc to interrupt)"]).as_deref(),
            Some("✳ Baking…")
        );
        // A prompt below it means the agent waits: a draft, or nothing.
        assert_eq!(
            seen(&["✻ Baking… (1s)", "❯ my draft"]).as_deref(),
            Some("» my draft")
        );
        assert_eq!(seen(&["✻ Baking… (1s)", "❯"]), None);
        // Otherwise the last row that is not chrome or a status dot.
        assert_eq!(
            seen(&[
                "all 12 tests passed",
                "● Bash(ls)",
                "────",
                "? for shortcuts"
            ])
            .as_deref(),
            Some("all 12 tests passed")
        );
        assert_eq!(
            seen(&["result row", "✻ Worked for 2m"]).as_deref(),
            Some("result row")
        );
        assert_eq!(seen(&["", "  "]), None);
        let long = seen(&["あ".repeat(100).as_str()]).unwrap();
        assert_eq!(js::len(&long), 80);
        assert!(long.ends_with('…'));
    }

    #[test]
    fn a_menu_needs_input_unless_the_agent_is_working() {
        let claude = patterns("claude").expect("claude is a known CLI");
        let menu = rows(&["Do you want to proceed?", "❯ 1. Yes", "  2. No"]);
        assert_eq!(
            needs_input(&menu, &claude)
                .map(|q| js::printed(&q))
                .as_deref(),
            Some("Do you want to proceed? • ❯ 1. Yes • 2. No")
        );
        let mut busy = menu;
        busy.push("✻ Baking… (3s · esc to interrupt)".to_string());
        assert_eq!(needs_input(&busy, &claude), None);
        assert!(is_working(&busy, &claude.working));
        assert!(patterns("no-such-cli").is_none());
        assert_eq!(needs_input(&rows(&["❯ ٣. Yes"]), &claude), None);
    }

    #[test]
    fn a_todo_block_needs_a_bare_anchor_above_or_one_on_its_first_row() {
        assert_eq!(
            task_counts(&rows(&["⎿  ☒ a", "   ◼ b", "   ◻ c"])),
            Some((1, 3))
        );
        assert_eq!(task_counts(&rows(&["⎿", "☒ a", "◻ b"])), Some((1, 2)));
        // A tool result header is not an anchor for the check marks below it.
        assert_eq!(task_counts(&rows(&["⎿  RUN v3", "✓ a", "✓ b"])), None);
        assert_eq!(task_counts(&rows(&["☒ a", "⎿ ◻ b"])), None);
        assert!(may_hold_tasks("⎿ ☒ a ◻".as_bytes()));
        assert!(!may_hold_tasks("⎿ ☒ a".as_bytes()));
        assert!(may_hold_tasks("⎿ ☒\x1b[3b".as_bytes()));
    }
}
