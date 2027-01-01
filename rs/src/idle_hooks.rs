//! `ay on-idle`: session-local, one-shot messages an agent leaves for itself.
//!
//! The CLI side is ts/onIdle.ts. It talks to this wrapper over a private Unix
//! socket (`$AGENT_YES_HOME/idle/<wrapper pid>.sock`): one JSON line in, one
//! JSON line out. The hooks live in this process only. They are never written
//! to disk and go away with the CLI process they were registered for.
//!
//! - [`IdleHooks`] decides *when*: it follows the end of work, the deadlines
//!   and the budgets. Time comes in as an argument, so it is tested without a
//!   PTY.
//! - [`View`] reads the rendered screen: is the CLI working, is a dialog open,
//!   is the input box empty? What it does not recognise counts as "not now".
//! - [`Delivery`] is one message on its way: typed, seen in the input box, then
//!   Enter. `context.rs` does the writing.
//! - [`listen`] is the socket.
//!
//! MIRRORS ts/idleHooks.ts (requests, limits, error texts) and
//! ts/composerGuard.ts (reading the input box).

use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

/// CLIs whose input box is understood well enough to type into unattended.
const CLIS: &[&str] = &["codex", "claude", "agy", "opencode"];
const MAX_HOOKS: usize = 8;
/// Plain-text messages in a row before someone else has to submit something.
const WORK_BUDGET: u8 = 3;
const MAX_DELAY_MS: u64 = 2_592_000_000;
const MAX_MESSAGE_BYTES: usize = 4096;

const TICK: Duration = Duration::from_millis(250);
/// Quiet needed before typing: no input, no change on screen, no work.
const QUIET: Duration = Duration::from_millis(1500);
/// A submission counts as work for this long before its busy marker shows.
pub const ASSUME_WORKING: Duration = Duration::from_secs(10);
/// How long a compaction must sit at the prompt to be over.
const MAINTENANCE_SETTLE: Duration = Duration::from_secs(2);
/// Typing to Enter: a paste needs a moment, a slash command also opens a menu.
const TEXT_SETTLE: Duration = Duration::from_millis(250);
const SLASH_SETTLE: Duration = Duration::from_millis(500);
/// How long typed text may take to show up in the input box.
const ECHO_TIMEOUT: Duration = Duration::from_secs(5);
/// Press Enter again when the text is still in the box after this long.
const ENTER_RETRY: Duration = Duration::from_millis(1500);
const MAX_ENTERS: u8 = 2;
/// A compaction does not start when the idle exit is this close.
pub const EXIT_MARGIN_MS: u64 = 60_000;

#[cfg(unix)]
pub fn supported(cli: &str) -> bool {
    CLIS.contains(&cli)
}

/// CLIs whose end of turn the wrapper can see well enough to publish it (the
/// `activity/<pid>.turn` marker `ay status --wait-idle` reads). Same screens as
/// the idle messages, on every platform: publishing types nothing.
pub fn tracks_turns(cli: &str) -> bool {
    CLIS.contains(&cli)
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub agent_id: String,
    pub op: String,
    pub name: Option<String>,
    pub delay_ms: Option<u64>,
    pub message: Option<String>,
}

pub fn error_reply(error: &str) -> Value {
    json!({ "ok": false, "error": error })
}

fn valid_name(name: &str) -> bool {
    (1..=48).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Whether `message` is a `/compact` this CLI accepts: bare everywhere, with
/// instructions where the CLI takes them inline.
fn is_compact(message: &str, cli: &str) -> bool {
    message == "/compact"
        || (matches!(cli, "claude" | "agy")
            && message
                .strip_prefix("/compact ")
                .is_some_and(|rest| !rest.trim().is_empty()))
}

/// Check a `set` request; the hook it describes.
fn parse_hook(request: Request, cli: &str, now: Instant) -> Result<Hook, &'static str> {
    let name = request
        .name
        .filter(|n| valid_name(n))
        .ok_or("Expected a hook name of 1–48 letters, digits, underscores or hyphens")?;
    let delay_ms = request
        .delay_ms
        .filter(|ms| (1..=MAX_DELAY_MS).contains(ms))
        .ok_or("Duration must be between 1ms and 30d")?;
    let message = request
        .message
        .filter(|m| {
            !m.trim().is_empty()
                && m.len() <= MAX_MESSAGE_BYTES
                && !m
                    .chars()
                    .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
        })
        .ok_or("Expected one line of text up to 4096 bytes without control characters")?;
    let compact = is_compact(&message, cli);
    if !compact && message.trim_start().starts_with(['!', '/']) {
        return Err("Only /compact is supported. Inline instructions require Claude or agy.");
    }
    if name == "all" || compact != (name == "compact") {
        return Err("Reserved hook name (all or compact)");
    }
    Ok(Hook {
        name,
        delay: Duration::from_millis(delay_ms),
        message,
        registered: now,
    })
}

#[derive(Debug, Clone, PartialEq)]
struct Hook {
    name: String,
    delay: Duration,
    message: String,
    registered: Instant,
}

impl Hook {
    /// Maintenance (`/compact`), as opposed to a new turn. `parse_hook`
    /// reserves the name for exactly that.
    fn is_compact(&self) -> bool {
        self.name == "compact"
    }
}

// ---------------------------------------------------------------------------
// Reading the screen
// ---------------------------------------------------------------------------

static RULE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*[─━]{3,}").unwrap());
static CODEX_FOOTER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\s*(?:\? for shortcuts|esc to interrupt|ctrl\+t to|gpt-[^·]*·|⏎ send|\d+% context left)")
        .unwrap()
});
/// The key-hint row under an agy selection list.
static AGY_PICKER_HINT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\s*(?:Keyboard:\s*)?↑/↓\s+Navigate\b.*\benter\s+Select\b").unwrap()
});
/// A focused row of agy's task list: Enter would open it instead of submitting.
static AGY_FOCUSED_TASK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*[>›▸]\s*●(?:\s|$)").unwrap());
static OPENCODE_PLACEHOLDER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*[┃│]?\s*Ask anything\b").unwrap());
static OPENCODE_FOOTER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)tab\s+agents\s+ctrl\+p\s+commands").unwrap());
/// opencode has no `working` marker in default.config.yaml.
static OPENCODE_WORKING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\besc\s+(?:again\s+)?(?:to\s+)?(?:interrupt|cancel|stop)\b").unwrap()
});
static OPENCODE_DIALOG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)permission required|esc to dismiss").unwrap());
/// agy's input-row notice, for a terminal without colours.
const AGY_NOTICE: &str = "Auto mode: edits & safe commands auto-approved (shift+tab to cycle)";

/// What is typed into the CLI's input box.
#[derive(Debug, Clone, PartialEq, Default)]
pub enum Composer {
    /// No input box recognised.
    #[default]
    Unknown,
    /// Nothing typed (a placeholder or suggestion may show).
    Empty,
    Draft {
        text: String,
        first_row: String,
    },
}

impl Composer {
    fn from_typed(text: String, first_row: String) -> Self {
        if text.chars().all(char::is_whitespace) {
            Self::Empty
        } else {
            Self::Draft { text, first_row }
        }
    }
}

/// One look at the rendered screen.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct View {
    pub composer: Composer,
    pub working: bool,
    /// A dialog is waiting for an answer.
    pub menu: bool,
    /// Nothing around the input box would swallow or redirect an Enter.
    pub clear: bool,
    /// Hash of the screen without the footer (which may show a clock).
    body: u64,
}

impl View {
    /// `rows` come from [`agent_yes::vterm::VTermProxy::typed_rows`]. `blocked`
    /// is anything else on screen that must hold a delivery back.
    pub fn read(
        cli: &str,
        rows: &[(String, String)],
        working: bool,
        menu: bool,
        blocked: bool,
    ) -> Self {
        let (composer, clear, body_end) = match cli {
            "opencode" => read_opencode(rows),
            "codex" => read_codex(rows),
            _ => read_boxed(cli, rows),
        };
        let any = |rx: &Regex| cli == "opencode" && rows.iter().any(|(text, _)| rx.is_match(text));
        Self {
            composer,
            working: working || any(&OPENCODE_WORKING),
            menu: menu || any(&OPENCODE_DIALOG),
            clear: clear && !blocked,
            body: {
                use std::hash::{Hash, Hasher};
                let mut hasher = std::collections::hash_map::DefaultHasher::new();
                rows[..body_end]
                    .iter()
                    .for_each(|row| row.0.hash(&mut hasher));
                hasher.finish()
            },
        }
    }

    /// The turn is over: the CLI sits at its input box.
    fn at_prompt(&self) -> bool {
        !self.working && !self.menu && self.composer != Composer::Unknown
    }
}

/// `row` without its prompt glyph, or None when it is not a prompt row.
fn after_glyph<'a>(row: &'a str, glyphs: &[char]) -> Option<&'a str> {
    let rest = row.trim_start().strip_prefix(glyphs)?;
    (rest.is_empty() || rest.starts_with(char::is_whitespace)).then_some(rest)
}

/// The typed text of `rows`, the first of which starts with a prompt glyph.
fn typed_text(rows: &[(String, String)], glyphs: &[char]) -> Composer {
    let first = after_glyph(&rows[0].1, glyphs).unwrap_or(&rows[0].1);
    let first = if first.trim() == AGY_NOTICE {
        ""
    } else {
        first
    };
    let mut text = first.to_string();
    for (_, typed) in &rows[1..] {
        text.push('\n');
        text.push_str(typed);
    }
    Composer::from_typed(text, first.to_string())
}

/// Claude Code and agy draw a rule, the prompt row, more draft rows, a rule.
/// The box is the last one on screen, with only a few footer rows under it.
fn read_boxed(cli: &str, rows: &[(String, String)]) -> (Composer, bool, usize) {
    let agy = cli == "agy";
    let glyphs: &[char] = if agy {
        &['❯', '›', '>']
    } else {
        &['❯', '›']
    };
    let is_rule = |i: usize| RULE.is_match(&rows[i].0);
    // An open agy list marks its highlighted item with the prompt glyph too. It
    // runs from the last rule down to its key-hint row.
    let picker = (0..rows.len())
        .rev()
        .find(|&i| agy && AGY_PICKER_HINT.is_match(&rows[i].0))
        .filter(|&hint| !(hint + 1..rows.len()).any(is_rule))
        .map(|hint| {
            let top = (0..hint).rev().find(|&i| is_rule(i)).map_or(0, |i| i + 1);
            top..hint
        });
    let is_prompt = |i: usize| {
        after_glyph(&rows[i].0, glyphs).is_some()
            && !(agy && AGY_FOCUSED_TASK.is_match(&rows[i].0))
            && !picker.as_ref().is_some_and(|p| p.contains(&i))
    };
    let unknown = (Composer::Unknown, false, rows.len());
    let Some(prompt) = (1..rows.len())
        .rev()
        .find(|&i| is_rule(i - 1) && is_prompt(i))
    else {
        return unknown;
    };
    let Some(close) = (prompt + 1..rows.len()).find(|&i| is_rule(i)) else {
        return unknown;
    };
    let below = close + 1..rows.len();
    let clear = picker.is_none()
        && below
            .clone()
            .filter(|&i| !rows[i].0.trim().is_empty())
            .count()
            <= if agy { 10 } else { 8 }
        && !below
            .clone()
            .any(|i| is_prompt(i) || (agy && AGY_FOCUSED_TASK.is_match(&rows[i].0)))
        && !rows[prompt..close]
            .iter()
            .any(|(text, _)| text.contains("edit queued messages"));
    (typed_text(&rows[prompt..close], glyphs), clear, close)
}

/// Codex draws no box: its input is the last `›` row (`»` at ultra
/// effort) and everything under it up
/// to the footer. Text there that is not recognised as the footer reads as a
/// draft, which only ever holds a message back.
fn read_codex(rows: &[(String, String)]) -> (Composer, bool, usize) {
    let glyphs: &[char] = &['›', '»'];
    let Some(prompt) = (0..rows.len())
        .rev()
        .find(|&i| after_glyph(&rows[i].0, glyphs).is_some())
    else {
        return (Composer::Unknown, false, rows.len());
    };
    let end = (prompt + 1..rows.len())
        .find(|&i| RULE.is_match(&rows[i].0) || CODEX_FOOTER.is_match(&rows[i].0))
        .unwrap_or(rows.len());
    (typed_text(&rows[prompt..end], glyphs), true, end)
}

/// opencode has no prompt glyph. Its placeholder proves the box is empty, if it
/// is in the box: the few rows above the footer (a transcript can quote it).
/// With the footer but no placeholder the box may hold text: a draft.
fn read_opencode(rows: &[(String, String)]) -> (Composer, bool, usize) {
    const BOX_ROWS: usize = 6;
    let footer = rows
        .iter()
        .rposition(|(text, _)| OPENCODE_FOOTER.is_match(text));
    let composer = if footer.is_none() {
        Composer::Unknown
    } else if footer.is_some_and(|f| {
        rows[f.saturating_sub(BOX_ROWS)..f]
            .iter()
            .any(|(text, _)| OPENCODE_PLACEHOLDER.is_match(text))
    }) {
        Composer::Empty
    } else {
        let text = rows
            .iter()
            .map(|(_, typed)| typed.replace('┃', " "))
            .collect::<Vec<_>>()
            .join("\n");
        Composer::Draft {
            first_row: String::new(),
            text,
        }
    };
    (composer, true, rows.len())
}

/// Letters and digits only: what survives wrapping, padding and emoji redraws.
fn letters(text: &str) -> String {
    text.chars().filter(|c| c.is_alphanumeric()).collect()
}

/// Does the input box hold `message`, which was typed into an empty box? Slash
/// commands must be there whole: a lost head would submit the rest as text. For
/// plain text the box may show a paste placeholder, or only the end of it.
fn landed(composer: &Composer, message: &str, cli: &str) -> bool {
    let Composer::Draft { text, first_row } = composer else {
        return false;
    };
    let want = letters(message);
    if message.starts_with('/') {
        return match cli {
            "opencode" => text.contains(message),
            // The command list opens right under the prompt row.
            "codex" => first_row.trim() == message,
            _ => text.trim_start().starts_with('/') && letters(text) == want,
        };
    }
    let compact: String = text.split_whitespace().collect();
    if compact.contains("[Pasted") {
        return true;
    }
    let shown = letters(text);
    if cli == "opencode" {
        return shown.contains(&want);
    }
    shown == want || (shown.chars().count() >= 24 && want.ends_with(&shown))
}

// ---------------------------------------------------------------------------
// When
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq)]
enum Phase {
    Working,
    /// Something was submitted at this instant; no busy marker seen yet.
    Submitted(Instant),
    /// The last work ended at this instant.
    Idle(Instant),
}

/// A `/compact` of ours is running. It is not work: deadlines and the idle exit
/// keep counting from the moment the real work ended.
#[derive(Debug)]
struct Maintenance {
    entered: Instant,
    idle_since: Instant,
    seen_working: bool,
    prompt_since: Option<Instant>,
}

/// One message on its way into the input box.
struct Delivery {
    hook: Hook,
    idle_since: Instant,
    typed_at: Instant,
    entered_at: Option<Instant>,
    enters: u8,
    /// Keeps other writers (`ay send`) out until the Enter is in.
    _lock: agent_yes::cli_control::IpcLock,
}

/// What `context.rs` does next for the delivery in flight.
#[derive(Debug, PartialEq)]
pub enum Step {
    Wait,
    Enter,
    Done,
    /// Give up. `clear`: our text may be in the box and nothing else is, so
    /// empty it again.
    Abandon {
        reason: &'static str,
        clear: bool,
    },
}

pub struct IdleHooks {
    agent_id: Option<String>,
    cli: String,
    hooks: Vec<Hook>,
    phase: Phase,
    budget: u8,
    compacted: bool,
    maintenance: Option<Maintenance>,
    delivery: Option<Delivery>,
    /// When the idle exit's clock really started, while our own maintenance has
    /// made the screen look active.
    exit_anchor: Option<Instant>,
    last_input: Option<Instant>,
    typed_since_enter: bool,
    body: Option<(u64, Instant)>,
    last_tick: Option<Instant>,
    /// Follow the end of work even with no hooks, for `ay status`.
    turns: bool,
    /// Output arrived since the screen was last looked at for that.
    screen_moved: bool,
    /// A turn was seen to run (busy marker or a submission). Until then the
    /// first prompt on screen may only be the CLI starting up.
    seen_work: bool,
}

impl IdleHooks {
    pub fn new(cli: &str) -> Self {
        Self {
            agent_id: None,
            cli: cli.to_string(),
            hooks: Vec::new(),
            phase: Phase::Working,
            budget: WORK_BUDGET,
            compacted: false,
            maintenance: None,
            delivery: None,
            exit_anchor: None,
            last_input: None,
            typed_since_enter: false,
            body: None,
            last_tick: None,
            turns: false,
            screen_moved: false,
            seen_work: false,
        }
    }

    /// Keep following the end of work while no hooks are set, so the wrapper
    /// can publish it. The screen is only looked at after it changed (or while
    /// a submission has not shown its busy marker yet): an idle agent pays
    /// nothing.
    pub fn track_turns(&mut self) {
        self.turns = true;
    }

    /// The CLI wrote output: there may be a new screen to look at.
    pub fn on_output(&mut self) {
        self.screen_moved = true;
    }

    /// Since when the CLI has sat at its prompt with its turn over; None while
    /// a turn runs. Our own message or `/compact` in flight counts as work.
    pub fn idle_since(&self) -> Option<Instant> {
        match self.phase {
            Phase::Idle(since) if self.delivery.is_none() && self.maintenance.is_none() => {
                Some(since)
            }
            _ => None,
        }
    }

    /// Whether a turn has been seen to run since this wrapper started.
    pub fn seen_work(&self) -> bool {
        self.seen_work
    }

    pub fn set_agent_id(&mut self, agent_id: Option<String>) {
        self.agent_id = agent_id;
    }

    #[cfg(any(unix, test))]
    pub fn pending(&self) -> usize {
        self.hooks.len()
    }

    // -- requests -----------------------------------------------------------

    pub fn handle(&mut self, request: Request, view: &View, now: Instant) -> Value {
        match self.apply(request, view, now) {
            Ok(()) => json!({ "ok": true, "hooks": self.list(now) }),
            Err(error) => error_reply(error),
        }
    }

    fn apply(&mut self, request: Request, view: &View, now: Instant) -> Result<(), &'static str> {
        if self.agent_id.as_deref() != Some(request.agent_id.as_str()) {
            return Err("Agent session changed");
        }
        // Nobody watched the screen while there was nothing to wait for.
        if self.delivery.is_none() {
            self.observe(view, now);
        }
        match request.op.as_str() {
            "list" => {}
            "cancel" => {
                let name = request.name.unwrap_or_default();
                let before = self.hooks.len();
                self.hooks.retain(|h| name != "all" && h.name != name);
                if name != "all" && self.hooks.len() == before {
                    return Err("Unknown idle message");
                }
            }
            "set" => {
                let hook = parse_hook(request, &self.cli, now)?;
                let slot = self.hooks.iter().position(|h| h.name == hook.name);
                if slot.is_none() && self.hooks.len() >= MAX_HOOKS {
                    return Err("Limit of eight idle messages reached");
                }
                if self.exhausted(&hook) {
                    return Err("Idle budget exhausted until the next external submission");
                }
                match slot {
                    Some(i) => self.hooks[i] = hook,
                    None => self.hooks.push(hook),
                }
            }
            _ => return Err("Invalid operation"),
        }
        Ok(())
    }

    fn list(&self, now: Instant) -> Vec<Value> {
        self.hooks
            .iter()
            .map(|h| {
                let left = self
                    .deadline(h)
                    .map(|at| at.saturating_duration_since(now).as_micros().div_ceil(1000) as u64);
                json!({
                    "name": h.name,
                    "delayMs": h.delay.as_millis() as u64,
                    "message": h.message,
                    "remainingMs": left,
                })
            })
            .collect()
    }

    /// One compaction and [`WORK_BUDGET`] messages per external submission.
    fn exhausted(&self, hook: &Hook) -> bool {
        if hook.is_compact() {
            self.compacted
        } else {
            self.budget == 0
        }
    }

    /// None while the hook is waiting for work to end.
    fn deadline(&self, hook: &Hook) -> Option<Instant> {
        match self.phase {
            Phase::Idle(since) if !self.exhausted(hook) => {
                Some(since.max(hook.registered) + hook.delay)
            }
            _ => None,
        }
    }

    // -- what happened ------------------------------------------------------

    /// `len` bytes from the user's terminal (`local`) or from the FIFO were
    /// forwarded; `enter` when they hold an Enter outside a paste. A bare Enter
    /// through the FIFO only presses a button, it submits nothing new.
    pub fn on_input(&mut self, local: bool, len: usize, enter: bool, now: Instant) {
        self.last_input = Some(now);
        self.exit_anchor = None;
        let submitted = enter && (local || self.typed_since_enter || len > 1);
        self.typed_since_enter = !enter;
        if submitted {
            self.seen_work = true;
            self.budget = WORK_BUDGET;
            self.compacted = false;
            self.maintenance = None;
            self.phase = Phase::Submitted(now);
        }
    }

    /// The wrapper submitted something itself (`--idle-action`): a new turn, but
    /// nobody outside asked for it, so the budgets stay.
    pub fn on_own_submission(&mut self, now: Instant) {
        self.seen_work = true;
        self.exit_anchor = None;
        self.maintenance = None;
        self.phase = Phase::Submitted(now);
    }

    /// `/clear` or `/new`: the messages were written for the old conversation.
    pub fn on_session_reset(&mut self) {
        self.hooks.clear();
    }

    /// Is there anything to watch the screen for on this heartbeat?
    pub fn wants_tick(&mut self, now: Instant) -> bool {
        if self.delivery.is_some() {
            return true;
        }
        // Only the turn is followed: look again when the screen moved, or when a
        // submission may have ended without ever showing its busy marker.
        let turn = self.turns
            && (self.screen_moved
                || matches!(self.phase, Phase::Submitted(_))
                || self.last_tick.is_none());
        if self.hooks.is_empty()
            && self.maintenance.is_none()
            && self.exit_anchor.is_none()
            && !turn
        {
            return false;
        }
        let due = self
            .last_tick
            .is_none_or(|at| now.saturating_duration_since(at) >= TICK);
        if due {
            self.last_tick = Some(now);
            self.screen_moved = false;
        }
        due
    }

    pub fn observe(&mut self, view: &View, now: Instant) {
        if self.body.map(|(hash, _)| hash) != Some(view.body) {
            self.body = Some((view.body, now));
        }
        if let Some(m) = self.maintenance.as_mut() {
            m.seen_working |= view.working;
            if !view.at_prompt() {
                m.prompt_since = None;
                return;
            }
            let since = *m.prompt_since.get_or_insert(now);
            let started =
                m.seen_working || now.saturating_duration_since(m.entered) >= ASSUME_WORKING;
            if started && now.saturating_duration_since(since) >= MAINTENANCE_SETTLE {
                self.phase = Phase::Idle(m.idle_since);
                self.maintenance = None;
            }
            return;
        }
        if view.working {
            self.seen_work = true;
            self.phase = Phase::Working;
            self.exit_anchor = None;
        } else if view.at_prompt() {
            match self.phase {
                Phase::Working => self.phase = Phase::Idle(now),
                // Too fast for its busy marker to be seen: it ended about then.
                Phase::Submitted(at) if now.saturating_duration_since(at) >= ASSUME_WORKING => {
                    self.phase = Phase::Idle(at);
                }
                _ => {}
            }
        }
    }

    /// Idle time as the idle exit should see it: our own maintenance does not
    /// restart its clock.
    pub fn exit_idle_ms(&self, idle_ms: u64, now: Instant) -> u64 {
        self.exit_anchor.map_or(idle_ms, |at| {
            idle_ms.max(now.saturating_duration_since(at).as_millis() as u64)
        })
    }

    // -- delivery -----------------------------------------------------------

    /// A message is being typed: hold every other writer back.
    pub fn delivering(&self) -> bool {
        self.delivery.is_some()
    }

    /// The first message that may be typed right now, if any.
    pub fn ready(&self, view: &View, compaction: bool, now: Instant) -> Option<usize> {
        let quiet =
            |at: Option<Instant>| at.is_none_or(|at| now.saturating_duration_since(at) >= QUIET);
        let Phase::Idle(since) = self.phase else {
            return None;
        };
        if self.delivery.is_some()
            || !view.at_prompt()
            || view.composer != Composer::Empty
            || !view.clear
            || !quiet(Some(since))
            || !quiet(self.last_input)
            || !quiet(self.body.map(|(_, at)| at))
        {
            return None;
        }
        self.hooks
            .iter()
            .enumerate()
            .filter(|(_, h)| compaction || !h.is_compact())
            .filter_map(|(i, h)| Some((self.deadline(h).filter(|at| *at <= now)?, i)))
            .min()
            .map(|(_, i)| i)
    }

    /// Take hook `index` off the list and return the bytes to type (no Enter).
    /// It is gone from here on: a delivery that fails is not repeated.
    pub fn begin(
        &mut self,
        index: usize,
        lock: agent_yes::cli_control::IpcLock,
        idle_ms: u64,
        now: Instant,
    ) -> Vec<u8> {
        let hook = self.hooks.remove(index);
        let idle_since = match self.phase {
            Phase::Idle(since) => since,
            _ => now,
        };
        if hook.is_compact() {
            let idle = Duration::from_millis(self.exit_idle_ms(idle_ms, now));
            self.exit_anchor = Some(now.checked_sub(idle).unwrap_or(now));
        } else {
            self.exit_anchor = None;
        }
        self.phase = Phase::Working;
        // A slash command must be typed to be recognised. Everything else goes
        // in as one paste where the CLI is known to take one: the same choice as
        // `bracketedPaste` in default.config.yaml.
        let payload = if hook.is_compact() || self.cli == "opencode" {
            hook.message.clone().into_bytes()
        } else {
            format!("\x1b[200~{}\x1b[201~", hook.message).into_bytes()
        };
        self.delivery = Some(Delivery {
            hook,
            idle_since,
            typed_at: now,
            entered_at: None,
            enters: 0,
            _lock: lock,
        });
        payload
    }

    /// Whether the delivery in flight is a new turn rather than maintenance.
    pub fn delivering_work(&self) -> bool {
        self.delivery.as_ref().is_some_and(|d| !d.hook.is_compact())
    }

    /// Name of the message in flight, for the log.
    pub fn delivery_name(&self) -> &str {
        self.delivery.as_ref().map_or("", |d| d.hook.name.as_str())
    }

    /// Move the delivery in flight along. The caller performs the step.
    pub fn step(&mut self, view: &View, now: Instant) -> Step {
        let Some(d) = self.delivery.as_mut() else {
            return Step::Done;
        };
        let landed = landed(&view.composer, &d.hook.message, &self.cli);
        let Some(entered_at) = d.entered_at else {
            let waited = now.saturating_duration_since(d.typed_at);
            let settle = if d.hook.is_compact() {
                SLASH_SETTLE
            } else {
                TEXT_SETTLE
            };
            // A dialog or a turn that opened meanwhile owns the next Enter. Our
            // own text can look like a menu ("1. ..."), so it goes first.
            if !landed && view.menu {
                return self.abandon("a dialog opened", false);
            }
            if view.working {
                return self.abandon("the agent started working", landed);
            }
            if waited >= ECHO_TIMEOUT {
                return self.abandon("it did not show up in the input box", !view.menu);
            }
            if !landed || waited < settle {
                return Step::Wait;
            }
            d.entered_at = Some(now);
            d.enters = 1;
            if d.hook.is_compact() {
                self.compacted = true;
            } else {
                self.budget = self.budget.saturating_sub(1);
            }
            return Step::Enter;
        };
        let waited = now.saturating_duration_since(entered_at);
        // opencode's input box cannot be told from its transcript, so its Enter
        // is not checked and never repeated.
        let submitted = view.working || !landed || self.cli == "opencode";
        if !submitted && waited < ENTER_RETRY {
            return Step::Wait;
        }
        if !submitted && d.enters < MAX_ENTERS && !view.menu {
            d.entered_at = Some(now);
            d.enters += 1;
            return Step::Enter;
        }
        let Some(d) = self.delivery.take() else {
            return Step::Done;
        };
        if d.hook.is_compact() {
            self.maintenance = Some(Maintenance {
                entered: now,
                idle_since: d.idle_since,
                seen_working: view.working,
                prompt_since: None,
            });
        } else {
            self.phase = Phase::Submitted(now);
        }
        Step::Done
    }

    fn abandon(&mut self, reason: &'static str, clear: bool) -> Step {
        if let Some(d) = self.delivery.take() {
            self.phase = Phase::Idle(d.idle_since);
        }
        Step::Abandon { reason, clear }
    }
}

// ---------------------------------------------------------------------------
// The socket
// ---------------------------------------------------------------------------

/// A request and where its reply goes.
pub type Call = (Request, tokio::sync::oneshot::Sender<Value>);

#[cfg(unix)]
pub use socket::{listen, Listener};

#[cfg(unix)]
mod socket {
    use super::{error_reply, Call, Request};
    use std::io;
    use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt};
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{UnixListener, UnixStream};
    use tokio::sync::{mpsc, oneshot, Semaphore};

    const MAX_REQUEST_BYTES: usize = 16_384;
    const MAX_CONNECTIONS: usize = 8;
    /// One connection's lifetime, the wait for the wrapper's answer included.
    const TIMEOUT: Duration = Duration::from_secs(3);

    /// The open socket. Dropping it closes the socket and removes its file.
    pub struct Listener {
        path: PathBuf,
        task: tokio::task::JoinHandle<()>,
    }

    impl Drop for Listener {
        fn drop(&mut self) {
            self.task.abort();
            let _ = std::fs::remove_file(&self.path);
        }
    }

    /// Listen on `<dir>/<pid>.sock`. Requests arrive on the returned channel.
    pub fn listen(dir: &Path, pid: u32) -> io::Result<(Listener, mpsc::Receiver<Call>)> {
        if let Some(parent) = dir.parent() {
            std::fs::create_dir_all(parent)?;
        }
        match std::fs::DirBuilder::new().mode(0o700).create(dir) {
            Err(e) if e.kind() != io::ErrorKind::AlreadyExists => return Err(e),
            _ => {}
        }
        // Being able to open the socket is the permission to use it.
        let meta = std::fs::symlink_metadata(dir)?;
        // SAFETY: geteuid has no preconditions and cannot fail.
        let me = unsafe { libc::geteuid() };
        if !meta.is_dir() || meta.uid() != me || meta.mode() & 0o077 != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Idle socket directory must be private",
            ));
        }
        remove_stale(dir, pid);
        let path = dir.join(format!("{pid}.sock"));
        let listener = UnixListener::bind(&path)?;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        let (tx, rx) = mpsc::channel(MAX_CONNECTIONS);
        let task = tokio::spawn(accept(listener, tx));
        Ok((Listener { path, task }, rx))
    }

    /// Remove our own leftover (an earlier CLI process of this wrapper, a hot
    /// upgrade) and those of wrappers that were killed.
    fn remove_stale(dir: &Path, own: u32) {
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = entry.path();
            let pid = path
                .file_name()
                .and_then(|n| n.to_str())
                .and_then(|n| n.strip_suffix(".sock"))
                .and_then(|n| n.parse::<u32>().ok());
            let stale = pid.is_some_and(|p| p == own || !agent_yes::pid_store::is_process_alive(p));
            if stale && entry.file_type().is_ok_and(|t| t.is_socket()) {
                let _ = std::fs::remove_file(path);
            }
        }
    }

    async fn accept(listener: UnixListener, tx: mpsc::Sender<Call>) {
        let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            };
            let Ok(slot) = slots.clone().try_acquire_owned() else {
                continue; // Busy: the client sees the connection close.
            };
            let tx = tx.clone();
            tokio::spawn(async move {
                let _slot = slot;
                let _ = tokio::time::timeout(TIMEOUT, serve(stream, tx)).await;
            });
        }
    }

    async fn serve(mut stream: UnixStream, tx: mpsc::Sender<Call>) -> io::Result<()> {
        let mut line = Vec::new();
        let mut buf = [0u8; 4096];
        // Read an over-long line to its end too, without keeping it: closing on
        // a client that is still writing would hide the reply from it.
        let mut length = 0;
        loop {
            let n = stream.read(&mut buf).await?;
            if n == 0 {
                return Ok(());
            }
            let end = buf[..n].iter().position(|b| *b == b'\n');
            let part = &buf[..end.unwrap_or(n)];
            length += part.len();
            if length < MAX_REQUEST_BYTES {
                line.extend_from_slice(part);
            }
            if end.is_some() {
                break;
            }
        }
        let reply = if length >= MAX_REQUEST_BYTES {
            error_reply("Request too large")
        } else {
            match serde_json::from_slice::<Request>(&line) {
                Err(_) => error_reply("Invalid request"),
                Ok(request) => {
                    let (reply_tx, reply_rx) = oneshot::channel();
                    let sent = tx.send((request, reply_tx)).await.is_ok();
                    match reply_rx.await {
                        Ok(reply) if sent => reply,
                        _ => error_reply("Agent session changed"),
                    }
                }
            }
        };
        stream.write_all(format!("{reply}\n").as_bytes()).await?;
        stream.shutdown().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_yes::vterm::VTermProxy;

    const RULE_ROW: &str = "────────────────────";

    fn view(cli: &str, screen: &str) -> View {
        let mut vt = VTermProxy::new(24, 80);
        vt.process(screen.replace('\n', "\r\n").as_bytes());
        View::read(cli, &vt.typed_rows(cli == "agy"), false, false, false)
    }

    fn boxed(glyph: &str, content: &str, below: &str) -> String {
        format!("● done\n{RULE_ROW}\n{glyph} {content}\n{RULE_ROW}\n{below}")
    }

    fn idle_screen() -> View {
        view("claude", &boxed("❯", "", "  ? for shortcuts"))
    }

    fn working() -> View {
        View {
            working: true,
            ..idle_screen()
        }
    }

    fn typed(message: &str) -> View {
        view("claude", &boxed("❯", message, "  ? for shortcuts"))
    }

    fn at(t0: Instant, ms: u64) -> Instant {
        t0 + Duration::from_millis(ms)
    }

    fn free_lock() -> agent_yes::cli_control::IpcLock {
        agent_yes::cli_control::IpcLock::none()
    }

    fn hooks() -> IdleHooks {
        hooks_for("claude")
    }

    fn hooks_for(cli: &str) -> IdleHooks {
        let mut hooks = IdleHooks::new(cli);
        hooks.set_agent_id(Some("a1".into()));
        hooks
    }

    fn request(json: Value) -> Request {
        serde_json::from_value(json).unwrap()
    }

    fn set(name: &str, message: &str, delay_ms: u64) -> Request {
        request(json!({
            "agentId": "a1", "op": "set", "name": name, "message": message, "delayMs": delay_ms,
        }))
    }

    fn list() -> Request {
        request(json!({ "agentId": "a1", "op": "list" }))
    }

    fn cancel(name: &str) -> Request {
        request(json!({ "agentId": "a1", "op": "cancel", "name": name }))
    }

    fn error(reply: &Value) -> &str {
        assert_eq!(reply["ok"], false, "{reply}");
        reply["error"].as_str().unwrap()
    }

    /// Watch an unchanged screen until `ms`; the hook that may be typed then.
    fn ready_at(h: &mut IdleHooks, t0: Instant, ms: u64) -> Option<String> {
        h.observe(&idle_screen(), at(t0, ms));
        h.ready(&idle_screen(), true, at(t0, ms))
            .map(|i| h.hooks[i].name.clone())
    }

    /// Type, echo, Enter, box empty again. Returns the bytes typed.
    fn deliver(h: &mut IdleHooks, t0: Instant, ms: u64) -> String {
        let i = h.ready(&idle_screen(), true, at(t0, ms)).expect("ready");
        let message = h.hooks[i].message.clone();
        let bytes = h.begin(i, free_lock(), 0, at(t0, ms));
        assert_eq!(h.step(&idle_screen(), at(t0, ms + 100)), Step::Wait);
        assert_eq!(h.step(&typed(&message), at(t0, ms + 600)), Step::Enter);
        assert_eq!(h.step(&idle_screen(), at(t0, ms + 700)), Step::Done);
        String::from_utf8(bytes).unwrap()
    }

    // -- requests -----------------------------------------------------------

    #[test]
    fn requests_are_checked_like_the_cli_checks_them() {
        let t0 = Instant::now();
        let mut h = hooks();
        for (name, message, delay) in [
            ("all", "x", 1),
            ("compact", "x", 1),
            ("ci", "/compact", 1),
            ("a/b", "x", 1),
            ("", "x", 1),
            ("ci", "", 1),
            ("ci", "  ", 1),
            ("ci", "x\r", 1),
            ("ci", "x\ny", 1),
            ("ci", "x\u{1b}", 1),
            ("ci", "x\u{2028}y", 1),
            ("ci", " /clear", 1),
            ("ci", "/model", 1),
            ("ci", " !test", 1),
            ("compact", "/compacted", 1),
            ("ci", "x", 0),
            ("ci", "x", 2_592_000_001),
        ] {
            let reply = h.handle(set(name, message, delay), &idle_screen(), t0);
            assert_eq!(reply["ok"], false, "{name:?} {message:?} {delay}");
        }
        let long = "a".repeat(4097);
        assert_eq!(
            h.handle(set("ci", &long, 1), &idle_screen(), t0)["ok"],
            false
        );
        assert_eq!(h.pending(), 0);
        assert_eq!(
            h.handle(set("ci", &long[1..], 1), &idle_screen(), t0)["ok"],
            true
        );

        let hint = "/compact Keep test names";
        for (cli, ok) in [
            ("claude", true),
            ("agy", true),
            ("codex", false),
            ("opencode", false),
        ] {
            let reply = hooks_for(cli).handle(set("compact", hint, 1), &idle_screen(), t0);
            assert_eq!(reply["ok"], ok, "{cli}");
        }
        let other = request(json!({ "agentId": "old", "op": "list" }));
        assert_eq!(
            error(&h.handle(other, &idle_screen(), t0)),
            "Agent session changed"
        );
        let bad = request(json!({ "agentId": "a1", "op": "exec" }));
        assert_eq!(
            error(&h.handle(bad, &idle_screen(), t0)),
            "Invalid operation"
        );
        // Without an identity nothing matches, not even an empty one.
        let mut anonymous = IdleHooks::new("claude");
        let empty = request(json!({ "agentId": "", "op": "list" }));
        assert_eq!(anonymous.handle(empty, &idle_screen(), t0)["ok"], false);
    }

    #[test]
    fn slots_are_bounded_replaced_and_cancelled_by_name() {
        let t0 = Instant::now();
        let mut h = hooks();
        for i in 0..8 {
            let reply = h.handle(set(&format!("s{i}"), "x", 1000), &idle_screen(), t0);
            assert_eq!(reply["ok"], true);
        }
        let ninth = h.handle(set("s8", "x", 1000), &idle_screen(), t0);
        assert!(error(&ninth).contains("eight"));
        let replaced = h.handle(set("s0", "new", 5000), &idle_screen(), at(t0, 400));
        assert_eq!(
            replaced["hooks"][0],
            json!({ "name": "s0", "delayMs": 5000, "message": "new", "remainingMs": 5000 })
        );
        assert_eq!(replaced["hooks"][1]["remainingMs"], 600);
        let left = h.handle(cancel("s1"), &idle_screen(), at(t0, 400));
        assert_eq!(left["hooks"].as_array().unwrap().len(), 7);
        let again = h.handle(cancel("s1"), &idle_screen(), at(t0, 400));
        assert_eq!(error(&again), "Unknown idle message");
        let none = h.handle(cancel("all"), &idle_screen(), at(t0, 400));
        assert_eq!(none, json!({ "ok": true, "hooks": [] }));
    }

    // -- when ---------------------------------------------------------------

    #[test]
    fn a_hook_set_during_work_counts_from_the_end_of_the_last_work() {
        let t0 = Instant::now();
        let mut h = hooks();
        let reply = h.handle(set("ci", "Check CI", 5000), &working(), t0);
        assert_eq!(reply["hooks"][0]["remainingMs"], Value::Null);
        // Work ends, starts again before the deadline, ends again.
        assert_eq!(ready_at(&mut h, t0, 60_000), None);
        h.observe(&working(), at(t0, 64_000));
        assert_eq!(ready_at(&mut h, t0, 70_000), None);
        assert_eq!(ready_at(&mut h, t0, 74_900), None);
        let reply = h.handle(list(), &idle_screen(), at(t0, 74_900));
        assert_eq!(reply["hooks"][0]["remainingMs"], 100);
        assert_eq!(ready_at(&mut h, t0, 75_000).as_deref(), Some("ci"));
        // Due but blocked: it waits, it does not go negative.
        let reply = h.handle(list(), &idle_screen(), at(t0, 99_000));
        assert_eq!(reply["hooks"][0]["remainingMs"], 0);
    }

    #[test]
    fn a_dialog_or_an_unknown_screen_is_not_the_end_of_work() {
        let t0 = Instant::now();
        let mut h = hooks();
        h.handle(set("ci", "x", 1), &working(), t0);
        let menu = View {
            menu: true,
            ..idle_screen()
        };
        h.observe(&menu, at(t0, 1000));
        h.observe(&View::default(), at(t0, 2000));
        let reply = h.handle(list(), &menu, at(t0, 3000));
        assert_eq!(reply["hooks"][0]["remainingMs"], Value::Null);
    }

    #[test]
    fn nothing_is_typed_until_input_and_screen_are_quiet() {
        let t0 = Instant::now();
        let mut h = hooks();
        h.handle(set("ci", "x", 1), &idle_screen(), t0);
        // A one-frame gap in the busy marker is not idle time.
        assert_eq!(ready_at(&mut h, t0, 1000), None);
        assert_eq!(ready_at(&mut h, t0, 1500).as_deref(), Some("ci"));
        h.on_input(true, 1, false, at(t0, 2000));
        assert_eq!(ready_at(&mut h, t0, 3000), None);
        assert_eq!(ready_at(&mut h, t0, 3500).as_deref(), Some("ci"));
        // An unknown spinner keeps changing the screen above the input box.
        for i in 0..8 {
            let spinning = view(
                "claude",
                &format!("✻ Busy {i}\n{}", boxed("❯", "", "  ? for shortcuts")),
            );
            let now = at(t0, 4000 + i * 1000);
            h.observe(&spinning, now);
            assert_eq!(h.ready(&spinning, true, now), None);
        }
        // A clock in the footer does not.
        let mut found = None;
        for i in 0..4 {
            let clock = view("claude", &boxed("❯", "", &format!("  12:00:0{i}")));
            let now = at(t0, 20_000 + i * 1000);
            h.observe(&clock, now);
            found = h.ready(&clock, true, now);
        }
        assert_eq!(found, Some(0));
        // A draft, a dialog or work holds it back however long it is due.
        for blocked in [
            typed("half a thought"),
            working(),
            View {
                menu: true,
                ..idle_screen()
            },
            View {
                clear: false,
                ..idle_screen()
            },
        ] {
            assert_eq!(h.ready(&blocked, true, at(t0, 90_000)), None);
        }
    }

    #[test]
    fn three_messages_then_someone_else_must_speak() {
        let t0 = Instant::now();
        let mut h = hooks();
        for round in 0..3u64 {
            let base = round * 100_000;
            h.observe(&idle_screen(), at(t0, base));
            let reply = h.handle(set("go", "go on", 1), &idle_screen(), at(t0, base));
            assert_eq!(reply["ok"], true, "round {round}");
            assert_eq!(ready_at(&mut h, t0, base + 20_000).as_deref(), Some("go"));
            assert_eq!(
                deliver(&mut h, t0, base + 20_000),
                "\x1b[200~go on\x1b[201~"
            );
            // Its own turn does not earn new budget.
            h.observe(&working(), at(t0, base + 21_000));
            h.observe(&idle_screen(), at(t0, base + 50_000));
        }
        let reply = h.handle(set("go", "go on", 1), &idle_screen(), at(t0, 400_000));
        assert!(error(&reply).contains("budget"));
        // A bare Enter through the FIFO (`ay submit`) is not a message.
        h.on_input(false, 1, true, at(t0, 400_000));
        let reply = h.handle(set("go", "go on", 1), &idle_screen(), at(t0, 400_000));
        assert_eq!(reply["ok"], false);
        // `ay send`: the paste, then its Enter.
        h.on_input(false, 40, false, at(t0, 401_000));
        h.on_input(false, 1, true, at(t0, 401_300));
        let reply = h.handle(set("go", "go on", 1), &idle_screen(), at(t0, 401_400));
        assert_eq!(reply["ok"], true);
        assert_eq!(
            reply["hooks"][0]["remainingMs"],
            Value::Null,
            "that turn is starting"
        );
    }

    #[test]
    fn one_compaction_per_submission_that_is_not_work() {
        let t0 = Instant::now();
        let mut h = hooks();
        h.handle(set("compact", "/compact", 5000), &idle_screen(), t0);
        h.handle(set("later", "Check CI", 60_000), &idle_screen(), t0);
        assert_eq!(ready_at(&mut h, t0, 5000).as_deref(), Some("compact"));
        assert_eq!(deliver(&mut h, t0, 5000), "/compact", "typed, never pasted");
        h.observe(&working(), at(t0, 6000));
        h.observe(&idle_screen(), at(t0, 30_000));
        let during = h.handle(list(), &idle_screen(), at(t0, 30_500));
        assert_eq!(during["hooks"][0]["remainingMs"], Value::Null);
        // Over: the other message still counts from the original idle start.
        h.observe(&idle_screen(), at(t0, 33_000));
        let after = h.handle(list(), &idle_screen(), at(t0, 33_000));
        assert_eq!(after["hooks"][0]["remainingMs"], 27_000);
        let again = h.handle(
            set("compact", "/compact", 1),
            &idle_screen(),
            at(t0, 34_000),
        );
        assert!(error(&again).contains("budget"));
        h.on_input(true, 1, true, at(t0, 35_000));
        let again = h.handle(
            set("compact", "/compact", 1),
            &idle_screen(),
            at(t0, 35_100),
        );
        assert_eq!(again["ok"], true);
    }

    #[test]
    fn the_end_of_a_turn_is_followed_without_hooks_when_asked() {
        let t0 = Instant::now();
        let mut h = hooks();
        h.track_turns();
        assert!(h.wants_tick(t0), "looks once at the start");
        h.observe(&working(), t0);
        assert!(h.seen_work());
        assert_eq!(h.idle_since(), None, "a turn runs");
        assert!(!h.wants_tick(at(t0, 1000)), "nothing moved on screen");
        h.on_output();
        assert!(h.wants_tick(at(t0, 1300)), "the screen moved");
        h.observe(&idle_screen(), at(t0, 1300));
        h.on_output();
        assert!(!h.wants_tick(at(t0, 1400)), "at most one look a tick");
        assert!(
            h.wants_tick(at(t0, 1600)),
            "later output still gets its look"
        );
        h.observe(&idle_screen(), at(t0, 1600));
        assert_eq!(h.idle_since(), Some(at(t0, 1300)), "the turn is over");
        assert!(!h.wants_tick(at(t0, 5000)), "an idle agent costs nothing");

        // A submission that never shows a busy marker is watched until it
        // counts as over, without any output.
        h.on_input(false, 12, true, at(t0, 6000));
        assert_eq!(h.idle_since(), None);
        assert!(h.wants_tick(at(t0, 16_500)));
        h.observe(&idle_screen(), at(t0, 16_500));
        assert_eq!(h.idle_since(), Some(at(t0, 6000)));
    }

    #[test]
    fn turns_are_not_followed_unless_asked() {
        let t0 = Instant::now();
        let mut h = hooks();
        h.on_output();
        assert!(!h.wants_tick(t0));
        assert!(
            !h.seen_work(),
            "the start-up prompt is not the end of a turn"
        );
        h.observe(&idle_screen(), t0);
        assert_eq!(h.idle_since(), Some(t0));
        assert!(!h.seen_work());
    }

    #[test]
    fn our_own_message_in_flight_is_work() {
        let t0 = Instant::now();
        let mut h = hooks();
        h.handle(set("next", "go on", 1000), &idle_screen(), t0);
        h.observe(&working(), at(t0, 100));
        h.observe(&idle_screen(), at(t0, 200));
        assert_eq!(h.idle_since(), Some(at(t0, 200)));
        let i = h.ready(&idle_screen(), true, at(t0, 2000)).expect("due");
        h.begin(i, free_lock(), 0, at(t0, 2000));
        assert_eq!(h.idle_since(), None, "typing our message");
    }

    #[test]
    fn maintenance_does_not_move_the_idle_exit() {
        let t0 = Instant::now();
        let mut h = hooks();
        assert_eq!(h.exit_idle_ms(7, t0), 7);
        h.handle(set("compact", "/compact", 1), &idle_screen(), t0);
        h.observe(&idle_screen(), at(t0, 2000));
        // Idle for 20s so far; the compaction's own output resets that clock.
        h.begin(0, free_lock(), 20_000, at(t0, 2000));
        h.step(&typed("/compact"), at(t0, 2500));
        h.step(&idle_screen(), at(t0, 2600));
        h.observe(&working(), at(t0, 3000));
        assert_eq!(h.exit_idle_ms(0, at(t0, 12_000)), 30_000);
        h.observe(&idle_screen(), at(t0, 20_000));
        h.observe(&idle_screen(), at(t0, 23_000));
        assert_eq!(h.exit_idle_ms(0, at(t0, 23_000)), 41_000);
        assert!(h.wants_tick(at(t0, 23_000)), "keeps watching for real work");
        h.observe(&working(), at(t0, 24_000));
        assert_eq!(h.exit_idle_ms(0, at(t0, 24_000)), 0);
        assert!(!h.wants_tick(at(t0, 25_000)));
    }

    #[test]
    fn a_compaction_can_be_held_back_for_the_exit_without_blocking_a_message() {
        let t0 = Instant::now();
        let mut h = hooks();
        h.handle(set("compact", "/compact", 1), &idle_screen(), t0);
        h.handle(set("ci", "x", 100), &idle_screen(), t0);
        h.observe(&idle_screen(), at(t0, 2000));
        assert_eq!(h.ready(&idle_screen(), true, at(t0, 2000)), Some(0));
        assert_eq!(h.ready(&idle_screen(), false, at(t0, 2000)), Some(1));
    }

    // -- delivery -----------------------------------------------------------

    fn started(message: &str) -> (IdleHooks, Instant) {
        let t0 = Instant::now();
        let mut h = hooks();
        let name = if message.starts_with('/') {
            "compact"
        } else {
            "ci"
        };
        h.handle(set(name, message, 1), &idle_screen(), t0);
        h.observe(&idle_screen(), at(t0, 2000));
        h.begin(0, free_lock(), 0, t0);
        (h, t0)
    }

    #[test]
    fn enter_only_follows_text_that_arrived_and_is_retried_once() {
        let (mut h, t0) = started("Check CI");
        assert_eq!(h.pending(), 0, "consumed before it is typed");
        assert_eq!(h.step(&idle_screen(), at(t0, 1000)), Step::Wait);
        assert_eq!(h.step(&typed("Check"), at(t0, 1100)), Step::Wait);
        assert_eq!(h.step(&typed("Check CI"), at(t0, 1200)), Step::Enter);
        assert_eq!(h.step(&typed("Check CI"), at(t0, 1300)), Step::Wait);
        assert_eq!(h.step(&typed("Check CI"), at(t0, 2700)), Step::Enter);
        assert_eq!(h.step(&typed("Check CI"), at(t0, 4300)), Step::Done);
        assert!(!h.delivering());
    }

    #[test]
    fn a_dialog_or_a_new_turn_never_gets_the_enter() {
        let menu = View {
            menu: true,
            composer: Composer::Unknown,
            ..Default::default()
        };
        let (mut h, t0) = started("Check CI");
        assert_eq!(
            h.step(&menu, at(t0, 100)),
            Step::Abandon {
                reason: "a dialog opened",
                clear: false
            }
        );
        let (mut h, t0) = started("Check CI");
        let busy = View {
            working: true,
            ..typed("Check CI")
        };
        assert!(matches!(
            h.step(&busy, at(t0, 400)),
            Step::Abandon { clear: true, .. }
        ));
        // Never shown: given up on, and the budget is not spent.
        let (mut h, t0) = started("Check CI");
        assert!(matches!(
            h.step(&typed("something else"), at(t0, 5000)),
            Step::Abandon { clear: true, .. }
        ));
        assert_eq!(h.budget, WORK_BUDGET);
        // Entered, then a dialog: the second Enter is not sent into it.
        let (mut h, t0) = started("Check CI");
        assert_eq!(h.step(&typed("Check CI"), at(t0, 400)), Step::Enter);
        assert_eq!(h.step(&menu, at(t0, 2500)), Step::Done);
    }

    #[test]
    fn a_slash_command_must_be_there_whole() {
        let (mut h, t0) = started("/compact Keep test names");
        assert_eq!(h.step(&typed("Keep test names"), at(t0, 900)), Step::Wait);
        assert_eq!(h.step(&typed("/compact Keep"), at(t0, 950)), Step::Wait);
        assert_eq!(
            h.step(&typed("/compact Keep test names"), at(t0, 999)),
            Step::Enter
        );
        let long = "one two three four five six seven eight nine ten eleven twelve";
        let tail = |t: &str| typed(t).composer;
        assert!(landed(
            &tail("seven eight nine ten eleven twelve"),
            long,
            "claude"
        ));
        assert!(
            !landed(&tail("ten eleven twelve"), long, "claude"),
            "too short to tell"
        );
        assert!(landed(&tail("[Pasted text #1 +2 lines]"), long, "claude"));
        assert!(landed(&tail("✅ ok"), "✅ ok", "claude"));
    }

    // -- reading the screen -------------------------------------------------

    fn empty_and_clear(cli: &str, screen: &str) -> bool {
        let v = view(cli, screen);
        v.composer == Composer::Empty && v.clear
    }

    #[test]
    fn claude_input_box() {
        let ghost = "\x1b[7mw\x1b[27m\x1b[2mater the plants\x1b[22m";
        assert!(empty_and_clear(
            "claude",
            &boxed("❯", "", "  ? for shortcuts")
        ));
        assert!(empty_and_clear("claude", &boxed("❯", ghost, "")));
        assert!(!empty_and_clear("claude", &boxed("❯", "btw how", "")));
        assert!(!empty_and_clear(
            "claude",
            &boxed("❯", "\n\n  second paragraph", "")
        ));
        // Queued messages, a prompt under the box, a box left open, no box.
        let queued = "\x1b[2mPress up to edit queued messages\x1b[22m";
        assert!(!empty_and_clear("claude", &boxed("❯", queued, "")));
        assert!(!empty_and_clear(
            "claude",
            &boxed("❯", "", "❯ 1. Yes\n  2. No")
        ));
        assert!(!empty_and_clear("claude", &format!("{RULE_ROW}\n❯ \n")));
        assert!(!empty_and_clear("claude", "❯ \n"));
        assert!(!empty_and_clear(
            "claude",
            &boxed("❯", "", &"row\n".repeat(9))
        ));
    }

    #[test]
    fn agy_input_box() {
        let notice = format!("\x1b[90m{AGY_NOTICE}\x1b[0m");
        assert!(empty_and_clear("agy", &boxed(">", "", "  ? for shortcuts")));
        assert!(empty_and_clear("agy", &boxed(">", &notice, "")));
        assert!(
            empty_and_clear("agy", &boxed(">", AGY_NOTICE, "")),
            "without colours"
        );
        assert!(!empty_and_clear("agy", &boxed(">", "draft", "")));
        // A focused task row would take the Enter.
        assert!(empty_and_clear(
            "agy",
            &boxed(">", "", "  ● Agent(self: Worker)")
        ));
        assert!(!empty_and_clear(
            "agy",
            &boxed(">", "", "> ● Agent(self: Worker)")
        ));
        // The command list opens under the box; its marked item is not the box.
        let hint = "↑/↓ Navigate · enter Select · tab Complete";
        let list = format!("> /compact   Compact the context\n  /config\n{hint}");
        let v = view("agy", &boxed(">", "/compact", &list));
        assert!(!v.clear);
        assert!(landed(&v.composer, "/compact", "agy"));
        assert!(!empty_and_clear("agy", &boxed(">", "", &list)));
    }

    #[test]
    fn codex_input_row() {
        let hint = "\x1b[2mAsk Codex to do anything\x1b[22m";
        let footer = "  gpt-5.5 high · /repo/alpha";
        let screen =
            |content: &str| format!("› earlier message\n\n• done\n\n› {content}\n\n{footer}");
        assert!(empty_and_clear("codex", &screen(hint)));
        assert!(empty_and_clear("codex", &screen("")));
        assert!(!empty_and_clear("codex", &screen("draft")));
        assert!(!empty_and_clear("codex", &screen("\n  second line")));
        assert!(!empty_and_clear("codex", "• no prompt\n"));
        // At ultra effort the same row starts with `»`.
        let ultra = |content: &str| screen(content).replace('›', "»");
        assert!(empty_and_clear("codex", &ultra(hint)));
        assert!(!empty_and_clear("codex", &ultra("draft")));
        // The command list under the prompt row does not hide the command.
        let list = format!("› /compact\n\n  /compact  summarize the conversation\n{footer}");
        assert!(landed(&view("codex", &list).composer, "/compact", "codex"));
        let partial = format!("› /comp\n\n  /compact  summarize the conversation\n{footer}");
        assert!(!landed(
            &view("codex", &partial).composer,
            "/compact",
            "codex"
        ));
    }

    #[test]
    fn opencode_screen() {
        let footer = "  tab agents  ctrl+p commands";
        let empty = format!("┃\n┃  Ask anything... \"Fix a TODO\"\n┃\n{footer}");
        assert!(empty_and_clear("opencode", &empty));
        assert!(!empty_and_clear(
            "opencode",
            &format!("┃  a draft containing Ask anything\n{footer}")
        ));
        // Quoted in the transcript, with a draft in the box.
        let quoted = format!("Ask anything...\n{}┃  a draft\n┃\n{footer}", "\n".repeat(6));
        assert!(!empty_and_clear("opencode", &quoted));
        assert_eq!(
            view("opencode", "┃  Ask anything...\n").composer,
            Composer::Unknown
        );
        let busy = view(
            "opencode",
            &format!("┃  Ask anything...\n esc interrupt {footer}"),
        );
        assert!(busy.working);
        assert!(view("opencode", &format!("△ Permission required\n{footer}")).menu);
        let wrapped = format!("┃  Check the\n┃  CI results\n{footer}");
        assert!(landed(
            &view("opencode", &wrapped).composer,
            "Check the CI results",
            "opencode"
        ));
    }

    // -- socket -------------------------------------------------------------

    #[cfg(unix)]
    async fn ask(path: &std::path::Path, bytes: &[u8]) -> Value {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut stream = tokio::net::UnixStream::connect(path).await.unwrap();
        stream.write_all(bytes).await.unwrap();
        let mut reply = String::new();
        stream.read_to_string(&mut reply).await.unwrap();
        assert!(reply.ends_with('\n'));
        serde_json::from_str(&reply).unwrap()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_socket_is_private_and_answers_one_line_per_connection() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join("idle");
        let (listener, mut calls) = listen(&dir, 1111).unwrap();
        let path = dir.join("1111.sock");
        let mode = |p: &std::path::Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode(&dir), mode(&path)), (0o700, 0o600));
        tokio::spawn(async move {
            let mut h = hooks();
            while let Some((request, reply)) = calls.recv().await {
                let _ = reply.send(h.handle(request, &idle_screen(), Instant::now()));
            }
        });
        let set = b"{\"agentId\":\"a1\",\"op\":\"set\",\"name\":\"ci\",\"delayMs\":9000,\"message\":\"Check CI\"}\n";
        assert_eq!(ask(&path, set).await["hooks"][0]["name"], "ci");
        let list = b"{\"agentId\":\"a1\",\"op\":\"list\"}\n";
        assert_eq!(ask(&path, list).await["hooks"][0]["message"], "Check CI");
        assert_eq!(error(&ask(&path, b"nonsense\n").await), "Invalid request");
        let float = b"{\"agentId\":\"a1\",\"op\":\"set\",\"name\":\"ci\",\"delayMs\":1.5,\"message\":\"x\"}\n";
        assert_eq!(error(&ask(&path, float).await), "Invalid request");
        let mut long = vec![b' '; 16_384];
        long.push(b'\n');
        assert_eq!(error(&ask(&path, &long).await), "Request too large");
        drop(listener);
        assert!(!path.exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stale_sockets_are_replaced_and_an_open_directory_is_refused() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join("idle");
        let (first, _calls) = listen(&dir, 1111).unwrap();
        // A hot upgrade never drops its listener: the file is still there.
        std::mem::forget(first);
        let dead = dir.join("4194303.sock");
        drop(std::os::unix::net::UnixListener::bind(&dead).unwrap());
        std::fs::write(dir.join("2222.sock"), "not a socket").unwrap();
        let (_second, _calls) = listen(&dir, 1111).unwrap();
        assert!(!dead.exists());
        assert!(dir.join("2222.sock").exists());

        let open = home.path().join("open");
        std::fs::create_dir(&open).unwrap();
        std::fs::set_permissions(&open, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(listen(&open, 1111).is_err());
        // A path too long for a socket is an error, not a panic.
        assert!(listen(&home.path().join("x".repeat(120)), 1111).is_err());
    }
}
