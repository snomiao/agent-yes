//! Agent context and main orchestrator

use crate::codex_sessions;
use crate::config::CliConfig;
use crate::idle_hooks::IdleHooks;
use crate::idle_waiter::IdleWaiter;
use crate::log_files::LogWriter;
use crate::messaging::{send_ctrl_c, send_esc, send_text, submit_text, MessageContext};
use crate::pty_spawner::{get_terminal_size, PtyContext};
use crate::queued_immediate::QueuedImmediate;
use crate::ready_manager::ReadyManager;
use crate::subagent_approval::SubagentApproval;
use crate::vterm::VTermProxy;
use anyhow::Result;
use crossterm::terminal;
use std::io::Write;
#[cfg(unix)]
use std::sync::atomic::AtomicBool;
#[cfg(unix)]
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::sync::{mpsc, watch};
use tracing::{debug, error, info, warn};

/// Minimum gap between pattern checks driven by PTY output.
const PATTERN_CHECK_MIN_GAP: Duration = Duration::from_millis(20);

const HEARTBEAT_INTERVAL_MS: u64 = 50; // Check frequently for Enter timing and patterns
                                       // Min gap between "user is typing" activity-file writes. Small enough that the
                                       // badge/backoff sees typing within a fraction of a second, large enough that a
                                       // fast keystroke burst doesn't hammer the filesystem.
const STDIN_ACTIVITY_THROTTLE_MS: u64 = 250;
const FORCE_READY_TIMEOUT_MS: u64 = 10000;
const ENTER_IDLE_WAIT_MS: u64 = 50; // Wait for 50ms idle before sending Enter (reduced from 1000 due to cursor control sequences)
const ENTER_RETRY_1_MS: u64 = 500; // Retry after 500ms if no response
const ENTER_RETRY_2_MS: u64 = 1500; // Retry after 1500ms if no response
const IDLE_SCAN_INTERVAL_MS: u64 = 60000; // Re-scan rendered screen every 60s of idle
                                          // A typingRespond key whose screen hasn't changed after this long was lost
                                          // (e.g. sent before the dialog listened for input) — send it again, at most
                                          // TYPING_RESPOND_MAX_RESENDS times per prompt.
const TYPING_RESPOND_RETRY_MS: u64 = 1000;
const TYPING_RESPOND_MAX_RESENDS: u8 = 3;

// Auto-retry on recoverable API errors (overload / rate-limit / usage-limit):
// type "retry" with exponential backoff instead of giving up.
const RETRY_BASE_SECS: u64 = 8; // first backoff; doubles each consecutive failure

/// After the no-output watchdog sends Esc, how long to wait for the stream to
/// recover before escalating to a forced restart. A working Esc repaints the
/// screen (output → idle resets → stall clears) well within this window.
const STALL_ESC_GRACE_SECS: u64 = 30;
const RETRY_MAX_DELAY_SECS: u64 = 256; // cap per-retry backoff: 8,16,32,…,256 then hold

/// Minimum quiet time (no PTY output, no forwarded stdin — see idle_waiter.ping()
/// call sites) required before a scheduled auto-retry may actually fire, on top
/// of the backoff delay above. The backoff schedule alone can elapse while the
/// user is mid-typing into the prompt; typing "retry" + Enter over that would
/// submit a mangled line. Deliberately short — this only debounces against
/// active typing, not a real excuse to delay recovery.
const RETRY_MIN_IDLE_MS: u64 = 5_000;

// Rapid-Ctrl-C panic gesture: a human escape hatch for an agent wedged on a
// silent stall that ignores forwarded Ctrl-C. Pressing Ctrl-C this many times
// within the window is read as "get me out": the first completed gesture
// Esc-cancels the in-flight request; a second while still stuck forces a restart
// (exit 75 → a --robust parent resumes with --continue).
const PANIC_CTRL_C_COUNT: usize = 5;
const PANIC_CTRL_C_WINDOW_SECS: u64 = 2;
const RETRY_GIVE_UP_SECS: u64 = 8 * 3600; // stop after 8h (claude's usage window is ~5h)

/// What the no-output watchdog should do this tick. Pure decision so it can be
/// unit-tested without a live PTY/vterm.
#[derive(Debug, PartialEq, Eq)]
enum StallAction {
    /// Not stalled (or watchdog disabled): clear any arming.
    Clear,
    /// Stalled and not yet acted on: send Esc to cancel the in-flight request.
    SendEsc,
    /// Esc already sent and the grace window elapsed with no recovery: restart.
    ForceRestart,
    /// Stalled, Esc sent, still inside the grace window: wait.
    Wait,
}

/// Decide the watchdog action from observable state. A live CLI repaints its
/// spinner timer every second (visible output → `idle_secs` stays low), so a
/// `working` screen with `idle_secs >= timeout_secs` means the stream stalled.
/// `esc_sent_elapsed_secs` is `Some(elapsed)` once Esc has been sent this stall.
fn decide_stall_action(
    timeout_secs: u64,
    working: bool,
    idle_secs: u64,
    esc_sent_elapsed_secs: Option<u64>,
    esc_grace_secs: u64,
) -> StallAction {
    if timeout_secs == 0 || !working || idle_secs < timeout_secs {
        return StallAction::Clear;
    }
    match esc_sent_elapsed_secs {
        None => StallAction::SendEsc,
        Some(elapsed) if elapsed >= esc_grace_secs => StallAction::ForceRestart,
        Some(_) => StallAction::Wait,
    }
}

/// Whether the wedge detector trips. Complements the spinner-based stall
/// detector above: some frozen states repaint no `working` marker at all
/// (observed 2026-07: claude wedged mid-"Compacting conversation…" at 0% CPU
/// for days, its screen matching neither `ready` nor `working` nor a
/// needs-input menu). If the screen shows no ready prompt (parked/done), no
/// working spinner (the stall detector's territory), and no interactive menu
/// (a legitimate indefinite wait for a human), then `wedge_timeout_secs` of
/// total PTY silence means the CLI is wedged. 0 disables — the default,
/// enabled per-CLI in default.config.yaml only where the ready markers are
/// trustworthy enough to tell "parked at prompt" from "frozen".
/// Whether a user keystroke is forwarded to the CLI. Before the first `ready`
/// match the stdin gate is closed so stray keys don't land in a half-drawn
/// TUI — but a `needsInput` menu on screen (a login/onboarding picker shown
/// before any prompt) is the CLI explicitly waiting for the user, so keys must
/// reach it instead of being dropped until the force-ready timeout.
fn should_forward_stdin(stdin_ready: bool, auto_yes: bool, menu_on_screen: bool) -> bool {
    stdin_ready || !auto_yes || menu_on_screen
}

fn is_wedged(
    wedge_timeout_secs: u64,
    working: bool,
    ready: bool,
    needs_input: bool,
    idle_secs: u64,
) -> bool {
    wedge_timeout_secs > 0 && !working && !ready && !needs_input && idle_secs >= wedge_timeout_secs
}

#[derive(Debug, PartialEq, Eq)]
enum PanicAction {
    /// Gesture incomplete: fewer than `threshold` presses in the window.
    None,
    /// Gesture complete, first time this stall: Esc-cancel the request.
    Esc,
    /// Gesture complete again while an Esc is still in flight (output hasn't
    /// resumed): escalate to a forced restart.
    ForceKill,
}

/// Decide the rapid-Ctrl-C panic action. `recent` is the number of Ctrl-C
/// presses inside the trailing window; `esc_in_flight` is true once this gesture
/// already sent an Esc that output hasn't recovered from yet.
fn decide_panic_action(recent: usize, threshold: usize, esc_in_flight: bool) -> PanicAction {
    if recent < threshold {
        return PanicAction::None;
    }
    if esc_in_flight {
        PanicAction::ForceKill
    } else {
        PanicAction::Esc
    }
}

/// Exponential backoff (seconds) for the Nth consecutive auto-retry, capped.
fn retry_backoff_secs(streak: u32) -> u64 {
    let shift = streak.min(20); // guard against shift overflow on pathological streaks
    RETRY_BASE_SECS
        .saturating_mul(1u64 << shift)
        .min(RETRY_MAX_DELAY_SECS)
}

/// Whether a scheduled auto-retry may actually fire: the agent must be sitting
/// idle at a ready prompt (not mid-work) AND the terminal must have been quiet
/// for at least `min_idle_ms` — see RETRY_MIN_IDLE_MS.
fn should_fire_retry(working: bool, ready: bool, idle_ms: u64, min_idle_ms: u64) -> bool {
    !working && ready && idle_ms >= min_idle_ms
}

/// Fallback reason when no autoRetry match was captured before firing.
pub(crate) const RETRY_REASON_FALLBACK: &str = "a transient server-side error";

/// All reason strings `classify_retry_reason` can produce — used by the
/// self-trigger guard test in config.rs to prove every possible typed message
/// is inert against every CLI's screen-scrape patterns.
pub(crate) const RETRY_REASONS: [&str; 6] = [
    "the model backend reported it is temporarily busy",
    "the response stream stalled mid-way",
    "the connection dropped mid-response",
    "a usage cap was reached (it may need time to reset)",
    "requests are being throttled by the server",
    RETRY_REASON_FALLBACK,
];

/// Paraphrase the matched recoverable-error banner into a short reason.
///
/// Deliberately NEVER echoes the raw banner wording ("API Error", "Overloaded",
/// "rate limit", …): the built message is typed into the PTY and stays visible
/// in the transcript, where raw wording would re-match the autoRetry patterns —
/// keeping `err` true forever, which blocks the streak reset on recovery. The
/// guard test in config.rs asserts every produced message stays pattern-inert.
pub(crate) fn classify_retry_reason(screen: &str) -> &'static str {
    let s = screen.to_lowercase();
    if s.contains("overload") {
        RETRY_REASONS[0]
    } else if s.contains("stalled") {
        RETRY_REASONS[1]
    } else if s.contains("connection closed") {
        RETRY_REASONS[2]
    } else if s.contains("usage limit") || s.contains("session limit") {
        RETRY_REASONS[3]
    } else if s.contains("rate") && s.contains("limit") {
        RETRY_REASONS[4]
    } else {
        RETRY_REASON_FALLBACK
    }
}

/// Human-readable duration: "45s", "3m20s", "1h04m", "8h".
pub(crate) fn fmt_dur_secs(total: u64) -> String {
    if total < 60 {
        format!("{}s", total)
    } else if total < 3600 {
        let (m, s) = (total / 60, total % 60);
        if s == 0 {
            format!("{}m", m)
        } else {
            format!("{}m{:02}s", m, s)
        }
    } else {
        let (h, m) = (total / 3600, (total % 3600) / 60);
        if m == 0 {
            format!("{}h", h)
        } else {
            format!("{}h{:02}m", h, m)
        }
    }
}

/// The single line typed into the agent's prompt instead of a bare "retry":
/// says WHO is nudging (agent-yes, automated), WHY (paraphrased reason), and
/// the backoff state (attempt #, elapsed, next delay, give-up horizon), plus
/// an explicit "ignore if nothing failed" clause so an agent that already
/// recovered — or is mid-question — doesn't burn a turn asking what "retry"
/// refers to. Must stay one line (it is submitted with a single "\r").
pub(crate) fn build_retry_message(
    attempt: u32,
    reason: &str,
    since_first_secs: u64,
    next_backoff_secs: u64,
) -> String {
    format!(
        "retry [auto-retry #{attempt} by agent-yes: {reason}; first seen {since} ago; \
         if this attempt fails too, the next nudge comes in {next} (giving up after {give_up}). \
         This is an automated recovery nudge - if no request actually failed, ignore it and \
         simply continue your previous task.]",
        since = fmt_dur_secs(since_first_secs),
        next = fmt_dur_secs(next_backoff_secs),
        give_up = fmt_dur_secs(RETRY_GIVE_UP_SECS),
    )
}

/// How long a CLI may take to exit after ay typed its exit command (idle
/// timeout) before ay reaps it: `AGENT_YES_EXIT_GRACE_MS`, default 10 s.
/// `ay box` sets it long enough for a run to hand its work back.
pub fn exit_grace() -> Duration {
    exit_grace_from(std::env::var("AGENT_YES_EXIT_GRACE_MS").ok().as_deref())
}

fn exit_grace_from(v: Option<&str>) -> Duration {
    Duration::from_millis(v.and_then(|s| s.trim().parse().ok()).unwrap_or(10_000))
}

/// Agent context - centralized session state
pub struct AgentContext {
    pub cli: String,
    pub cli_config: CliConfig,
    /// Captured from CLI flags; read by tracing/log filters configured outside
    /// this struct and by call sites that branch on verbose-only diagnostics.
    #[allow(dead_code)]
    pub verbose: bool,
    /// Captured from --robust; the main.rs restart loop reads it directly from
    /// CliArgs rather than going through the context, so this copy is unused
    /// at present but kept for symmetry / future internal consumers.
    #[allow(dead_code)]
    pub robust: bool,
    pub auto_yes_enabled: bool,
    pub is_fatal: bool,
    pub is_user_abort: bool,
    pub should_restart_without_continue: bool,
    codex_update_prompt_seen: bool,
    codex_update_started: bool,
    codex_update_completed: bool,
    codex_session_ui_seen: bool,
    codex_session_summary_seen: bool,

    // State managers
    pub stdin_ready: ReadyManager,
    pub stdin_first_ready: ReadyManager,
    /// A `needsInput` menu is on the rendered screen (see `should_forward_stdin`).
    menu_on_screen: bool,
    pub next_stdout: ReadyManager,
    pub idle_waiter: IdleWaiter,

    // Buffer for pattern matching
    output_buffer: String,
    queued_immediate: QueuedImmediate,
    subagent_approval: SubagentApproval,
    vterm: VTermProxy,
    start_time: Instant,

    // Hash of vterm screen contents at the last typing_respond/enter match.
    // Suppresses re-trigger of one-shot patterns until the screen actually
    // changes (vterm contents() persists, unlike the old append-only buffer).
    last_action_screen_hash: Option<u64>,

    // Hash of vterm screen contents at the last full pattern check. Used to
    // short-circuit check_patterns() entirely when nothing on screen changed
    // — heartbeat_check() can call check_patterns() every 50ms for no_eol
    // CLIs, so re-running all regexes on an unchanged screen is wasteful.
    last_checked_screen_hash: Option<u64>,
    /// When check_patterns last ran from handle_output (see its throttle).
    last_output_check_at: Option<Instant>,

    // typingRespond resend: when the key was sent, on which screen, and how
    // many times it has been resent for that screen (see heartbeat_check).
    typing_sent_at: Option<Instant>,
    typing_screen_hash: Option<u64>,
    typing_resends: u8,

    // Enter key scheduling. `pending_enter_pattern` is the index (in
    // cli_config.enter) of the pattern that scheduled it — re-checked before
    // every Enter of the cycle.
    pending_enter: bool,
    pending_enter_pattern: Option<usize>,
    pending_enter_detected_at: Option<Instant>,
    enter_sent_at: Option<Instant>,
    enter_retry_count: u8,
    // Rendered-screen hash when the last Enter of the cycle was sent. The CLI
    // "responded" only if the screen differs from it — bytes alone don't count:
    // claude's title spinner (OSC 0) streams while a dialog sits unanswered.
    enter_sent_screen_hash: Option<u64>,

    // Auto-retry on recoverable API errors (overload / rate-limit / usage-limit).
    // `streak` doubles the backoff on each consecutive failed retry; `started_at`
    // anchors the 8h give-up window; `next_at` is Some while a retry is scheduled.
    auto_retry_streak: u32,
    auto_retry_started_at: Option<Instant>,
    auto_retry_next_at: Option<Instant>,
    // Paraphrased reason captured when the error banner was matched — folded
    // into the typed retry message so the agent knows why it is being nudged.
    auto_retry_reason: Option<&'static str>,

    // Quota wait (cli_config.quota_wait): rides out an account quota cap by
    // resending the interrupted input on a backoff ladder. See quota_wait.rs.
    quota: crate::quota_wait::QuotaTracker,
    // Heads-ups sent to the task's sender: (reply address, line). Kept so the
    // tests can see them; the real send is a detached `ay send`.
    quota_notices: Vec<(String, String)>,

    // Idle screen scanner - re-checks enter patterns after prolonged idle
    last_idle_scan_at: Option<Instant>,

    // Stdout overflow tracking
    stdout_drop_count: u64,

    // Per-session log file writer
    log_writer: LogWriter,

    // Working directory (for codex session storage)
    cwd: String,

    // Stdin line accumulator for /auto command detection
    stdin_line_buffer: String,

    // Stop scanning for codex session ID after first one is found
    codex_session_found: bool,
    /// Last bytes of the previous PTY chunk, so a session label split across reads still matches.
    codex_label_overlap: String,
    /// Keep profile and Cloud sessions out of the default local history.
    pub codex_session_isolated: bool,
    /// Persists a captured Codex session id (swapped out in tests).
    codex_session_store: fn(&str, &str),
    /// False for noninteractive Codex invocations (`codex exec`, `review`, ...), which
    /// never show the startup updater: skip all startup-update scanning for them.
    pub codex_startup_update_eligible: bool,
    pub control: Option<crate::profile_switch::Control>,
    pub hot: Option<crate::profile_hot::Hot>,
    pub switched: Option<String>,
    pub codex_restart: Option<crate::codex_restart::Restart>,
    pub codex_scope: Option<(std::path::PathBuf, std::path::PathBuf)>,
    pub resumed: Option<crate::codex_restart::Restart>,
    pub resume_ready: bool,

    // True once the session ever switched to the alternate screen buffer.
    // dump_scrollback() reconstructs only the normal buffer, so when this is
    // set the raw log must NOT be replaced by the rendered log on exit.
    used_alt_screen: bool,
    /// The Codex startup picker was drawn with terminal escapes (inline, no alternate
    /// screen, e.g. `--no-alt-screen`): evidence of an interactive TUI, unlike a plain echoed transcript.
    codex_update_ui_styled: bool,

    // When false, stdout is not a TTY (or --no-tty was passed): suppress raw
    // PTY passthrough and emit plain rendered text on exit instead.
    render_plain: bool,
    non_tty_renderer: crate::non_tty_renderer::NonTtyRenderer,

    // No-output watchdog (silent-stream-stall recovery). `stall_esc_sent_at` is
    // set when we Esc-cancel a suspected stall and cleared the moment output
    // resumes; `stall_force_restart` is raised when Esc fails to unstick it, so
    // the run exits non-zero and a `--robust` parent resumes with --continue.
    stall_esc_sent_at: Option<Instant>,
    pub stall_force_restart: bool,

    // Rapid-Ctrl-C panic gesture (human escape hatch, see PANIC_CTRL_C_COUNT).
    // `ctrl_c_times` holds recent Ctrl-C Instants trimmed to the trailing window;
    // `panic_esc_sent_at` arms once the gesture Esc-cancels a wedged request and
    // clears the moment visible output resumes, so a repeat gesture escalates to
    // a forced restart rather than re-sending Esc.
    ctrl_c_times: Vec<Instant>,
    panic_esc_sent_at: Option<Instant>,

    // Our own pid — needed to update this agent's pid_store record (the
    // unresponsive flag) from inside the loop.
    pid: u32,

    // Terminal-title capture (see title_scanner.rs). `latest_title` is what the
    // child CLI most recently set; `written_title`/`title_written_at` throttle
    // the pid_store rewrite (registry writes take the cross-runtime lock, and
    // claude refreshes its title every few seconds — write only on change and
    // at most every TITLE_WRITE_MIN_MS).
    title_scanner: crate::title_scanner::TitleScanner,
    latest_title: Option<String>,
    written_title: Option<String>,
    title_written_at: Option<Instant>,

    // Liveness tracking. `last_stdin_at` is stamped whenever we send a
    // high-signal poke (user/FIFO input, auto-Enter, auto-retry, typing
    // response, idle action); `last_output_at` advances on every PTY chunk.
    // If a poke is followed by no output for `cli_config.unresponsive_timeout_ms`,
    // the poke-based detector trips (see check_responsiveness). Disabled when
    // that timeout is 0.
    last_stdin_at: Option<Instant>,
    last_output_at: Instant,
    // Unified "stuck" liveness. `unresponsive` is the single flag published to
    // the pid_store + webhook; it is the OR of the two detectors' sub-states,
    // edge-triggered in update_unresponsive():
    //   - `poke_unresponsive`: no PTY bytes after a stdin poke (responsiveness).
    //   - `watchdog_stalled`:  the no-output stall watchdog sees a frozen
    //     "working" spinner (stall_watchdog_check) — the same condition that
    //     drives Esc/force-restart recovery, now surfaced on the flag too so a
    //     CLI being actively rescued also reads as stuck in `ay ls`.
    poke_unresponsive: bool,
    watchdog_stalled: bool,
    unresponsive: bool,

    // Scroll-to-bottom nudge (scroll_bottom_check): when the screen was last
    // scanned, and the screen hash right after the last Ctrl+End we sent — no
    // resend until the screen changes, so a key that didn't help isn't spammed.
    scroll_bottom_checked_at: Option<Instant>,
    scroll_bottom_sent_hash: Option<u64>,

    // Shell "typed" prompt (promptArg: typed — bash/cmd/powershell). When set,
    // this command is typed into the interactive session once the shell prompt
    // is first ready, then the session stays live. None for every other CLI
    // (they receive the prompt via argv instead). See run_with_fifo.
    initial_input: Option<String>,
    /// True once the initial prompt/input has been delivered (or none was configured).
    /// Preserved across hot-upgrade `execve()` so the initial prompt is never re-sent.
    init_msg_sent: std::sync::Arc<std::sync::atomic::AtomicBool>,

    // Identity & geometry preserved across hot-upgrade `execve()`.
    cols: u16,
    rows: u16,
    agent_id: Option<String>,
    started_at_ms: i64,
    /// What `activity/<pid>.turn` says now: `Some(idle since)` or `None` for a
    /// running turn; outer `None` until the first write. See `publish_turn`.
    turn_published: Option<Option<Instant>>,
    /// The latest finished idle stretch, unix-ms `(start, end)`.
    turn_last_idle: Option<(u64, u64)>,
    prompt: Option<String>,
    spawner_id: Option<String>,
    spawner_pid: Option<u32>,
    parent_pid: Option<u32>,
    parent_agent_id: Option<String>,
    #[cfg(unix)]
    fifo_keepalive_fd: Option<i32>,
    restored_quota_wait_until_ms: Option<i64>,
    /// Runtime first-line NDJSON auto-detector for every PTY-launched agent.
    ndjson_sniffer: crate::stream::detect::NdjsonSniffer,
    /// Active NDJSON bridge once first-line sniffing promotes this session to stream mode.
    ndjson_bridge: Option<crate::stream::pty_bridge::NdjsonPtyBridge>,

    /// Bracketed-paste state of the input channel (see paste_scan.rs).
    paste_scan: crate::paste_scan::PasteScan,

    /// Piped stdin in message mode (pipe_input.rs): fd 0 is a pipe whose text
    /// goes to the agent as messages, so it is never read as keystrokes. The
    /// user's keys come from `tty` instead; without one the run is pipe-only.
    pipe_mode: bool,
    tty: Option<crate::pipe_input::TtyHandle>,

    /// `AGENT_YES_STDIN=raw` with a piped fd 0: keys that arrive before the
    /// agent is ready wait here instead of being dropped, so
    /// `echo y | AGENT_YES_STDIN=raw ay claude` is not lost to a startup race.
    queue_until_ready: bool,
    queued_input: Vec<u8>,

    /// Messages the agent registered with `ay on-idle` (see idle_hooks.rs).
    idle_hooks: IdleHooks,
    /// Tell typing from terminal chatter for them: FIFO and local terminal.
    idle_input: [StdinReplyTracker; 2],
}

/// The most input held back before the agent is ready.
const QUEUED_INPUT_MAX: usize = 1 << 20;

/// What to write when `data` is forwarded: anything held back earlier comes first, so
/// raw input is never reordered across the not-ready -> ready transition.
fn forward_bytes(queued: &mut Vec<u8>, data: &[u8]) -> Vec<u8> {
    let mut out = std::mem::take(queued);
    out.extend_from_slice(data);
    out
}

/// Is this terminal-input chunk something a person typed? Pure terminal auto-replies
/// (CPR / DA / DSR and OSC colour answers to the TUI's own periodic queries) are
/// protocol noise: stamping them would keep an idle session looking active.
#[cfg(test)]
fn is_human_input(chunk: &[u8]) -> bool {
    StdinReplyTracker::default().is_human(chunk)
}

/// Most bytes of an unfinished reply held back between two stdin reads.
const MAX_PENDING_REPLY: usize = 128;

/// Classifies consecutive stdin reads as human typing or terminal chatter, carrying a
/// small bounded prefix when a read ends in the middle of a reply (`ESC[12;` then
/// `40R`). A bare ESC is never held: it is the Escape key.
#[derive(Default)]
struct StdinReplyTracker {
    pending: Vec<u8>,
}

impl StdinReplyTracker {
    /// True when this chunk contains something a person typed.
    fn is_human(&mut self, chunk: &[u8]) -> bool {
        let mut data = std::mem::take(&mut self.pending);
        data.extend_from_slice(chunk);
        let text = String::from_utf8_lossy(&data);
        if crate::serve::api::is_terminal_reply(&text) {
            return false;
        }
        if let Some(at) = incomplete_reply_tail(&data) {
            let head = String::from_utf8_lossy(&data[..at]);
            if data.len() - at <= MAX_PENDING_REPLY
                && (head.is_empty() || crate::serve::api::is_terminal_reply(&head))
            {
                self.pending = data[at..].to_vec();
                return false;
            }
        }
        true
    }
}

/// Start of an unfinished CSI (`ESC[` + params) or OSC (`ESC]` without BEL / ST) at the end.
fn incomplete_reply_tail(b: &[u8]) -> Option<usize> {
    let at = b.iter().rposition(|&c| c == 0x1b)?;
    match b.get(at + 1)? {
        b'[' if b[at + 2..]
            .iter()
            .all(|c| c.is_ascii_digit() || matches!(c, b';' | b'?' | b'>')) =>
        {
            Some(at)
        }
        b']' if !b[at + 2..].contains(&0x07) && !b[at + 2..].windows(2).any(|w| w == b"\x1b\\") => {
            Some(at)
        }
        _ => None,
    }
}

impl AgentContext {
    pub fn new(
        cli: String,
        cli_config: CliConfig,
        verbose: bool,
        robust: bool,
        auto_yes_enabled: bool,
        cwd: String,
        pid: u32,
        term_rows: u16,
        term_cols: u16,
        render_plain: bool,
        initial_input: Option<String>,
    ) -> Self {
        let mut idle_hooks = IdleHooks::new(&cli);
        if crate::idle_hooks::tracks_turns(&cli) && !cfg!(test) {
            idle_hooks.track_turns();
        }
        Self {
            cli,
            cli_config,
            verbose,
            robust,
            auto_yes_enabled,
            is_fatal: false,
            is_user_abort: false,
            should_restart_without_continue: false,
            codex_update_prompt_seen: false,
            codex_update_started: false,
            codex_update_completed: false,
            codex_session_ui_seen: false,
            codex_session_summary_seen: false,
            stdin_ready: ReadyManager::new(),
            stdin_first_ready: ReadyManager::new(),
            menu_on_screen: false,
            next_stdout: ReadyManager::new(),
            idle_waiter: IdleWaiter::new(),
            output_buffer: String::new(),
            queued_immediate: QueuedImmediate::default(),
            subagent_approval: SubagentApproval::default(),
            vterm: VTermProxy::new(term_rows, term_cols),
            start_time: Instant::now(),
            typing_sent_at: None,
            typing_screen_hash: None,
            typing_resends: 0,
            pending_enter: false,
            pending_enter_pattern: None,
            pending_enter_detected_at: None,
            enter_sent_at: None,
            enter_retry_count: 0,
            enter_sent_screen_hash: None,
            auto_retry_streak: 0,
            auto_retry_started_at: None,
            auto_retry_next_at: None,
            auto_retry_reason: None,
            quota: crate::quota_wait::QuotaTracker::new(),
            quota_notices: Vec::new(),
            stall_esc_sent_at: None,
            stall_force_restart: false,
            ctrl_c_times: Vec::new(),
            panic_esc_sent_at: None,
            last_idle_scan_at: None,
            stdout_drop_count: 0,
            log_writer: LogWriter::new(pid, &cwd),
            cwd,
            stdin_line_buffer: String::new(),
            codex_session_found: false,
            codex_label_overlap: String::new(),
            codex_session_isolated: false,
            codex_session_store: codex_sessions::store_session,
            codex_startup_update_eligible: true,
            control: None,
            hot: None,
            switched: None,
            codex_restart: None,
            codex_scope: None,
            resumed: None,
            resume_ready: false,
            render_plain,
            non_tty_renderer: crate::non_tty_renderer::NonTtyRenderer::new(),
            last_action_screen_hash: None,
            last_checked_screen_hash: None,
            last_output_check_at: None,
            used_alt_screen: false,
            codex_update_ui_styled: false,
            pid,
            title_scanner: crate::title_scanner::TitleScanner::new(),
            latest_title: None,
            written_title: None,
            title_written_at: None,
            last_stdin_at: None,
            last_output_at: Instant::now(),
            poke_unresponsive: false,
            watchdog_stalled: false,
            unresponsive: false,
            scroll_bottom_checked_at: None,
            scroll_bottom_sent_hash: None,
            init_msg_sent: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(
                initial_input.is_none(),
            )),
            initial_input,
            cols: term_cols,
            rows: term_rows,
            agent_id: None,
            started_at_ms: chrono::Utc::now().timestamp_millis(),
            turn_published: None,
            turn_last_idle: None,
            prompt: None,
            spawner_id: None,
            spawner_pid: None,
            parent_pid: None,
            parent_agent_id: None,
            #[cfg(unix)]
            fifo_keepalive_fd: None,
            restored_quota_wait_until_ms: None,
            ndjson_sniffer: crate::stream::detect::NdjsonSniffer::new(),
            ndjson_bridge: None,
            paste_scan: crate::paste_scan::PasteScan::default(),
            pipe_mode: false,
            tty: None,
            queue_until_ready: false,
            queued_input: Vec::new(),
            idle_hooks,
            idle_input: Default::default(),
        }
    }

    /// Switch to piped-stdin message mode: do not read fd 0; read keystrokes
    /// from `tty` (the controlling terminal) when there is one.
    pub fn set_pipe_input(&mut self, tty: Option<crate::pipe_input::TtyHandle>) {
        self.pipe_mode = true;
        self.tty = tty;
    }

    /// Record agent identity metadata so a `SIGUSR2` hot-upgrade can serialize
    /// it into [`crate::hot_upgrade::HandoffState`].
    pub fn set_identity(
        &mut self,
        agent_id: Option<String>,
        started_at_ms: i64,
        prompt: Option<String>,
        parent_pid: Option<u32>,
        parent_agent_id: Option<String>,
    ) {
        self.idle_hooks.set_agent_id(agent_id.clone());
        self.agent_id = agent_id;
        self.started_at_ms = started_at_ms;
        self.prompt = prompt;
        self.parent_pid = parent_pid;
        self.spawner_pid = parent_pid;
        self.parent_agent_id = parent_agent_id.clone();
        self.spawner_id = parent_agent_id;
    }

    /// Restore runtime state, identity, append-mode log writer, and rehydrated
    /// vterm screen from a [`crate::hot_upgrade::HandoffState`] after `execve()`.
    #[cfg(unix)]
    pub async fn restore_from_handoff(&mut self, state: &crate::hot_upgrade::HandoffState) {
        self.agent_id = state.agent_id.clone();
        self.idle_hooks.set_agent_id(state.agent_id.clone());
        self.started_at_ms = state.started_at;
        self.prompt = state.prompt.clone();
        self.spawner_id = state.spawner_id.clone();
        self.spawner_pid = state.spawner_pid;
        self.parent_pid = state.parent_pid;
        self.parent_agent_id = state.parent_agent_id.clone();
        self.cols = state.cols.max(1);
        self.rows = state.rows.max(1);
        self.auto_yes_enabled = state.auto_yes;
        self.verbose = state.verbose;
        self.render_plain = state.non_tty;
        self.fifo_keepalive_fd = state.fifo_keepalive_fd;
        self.restored_quota_wait_until_ms = state.quota_wait_until_ms;
        self.subagent_approval
            .restore_last_card(state.last_approval_card.clone());

        self.init_msg_sent
            .store(state.init_msg_sent, std::sync::atomic::Ordering::Relaxed);
        if state.init_msg_sent {
            self.initial_input = None;
        }
        if state.is_ready {
            self.stdin_ready.ready().await;
            self.stdin_first_ready.ready().await;
        }

        // Rehydrate vterm at the preserved geometry from the tail of the raw log,
        // then open the same log file in append mode.
        self.vterm = VTermProxy::new(self.rows, self.cols);
        if let Some(ref log_path) = state.log_file {
            let path = std::path::PathBuf::from(log_path);
            if let Ok(mut file) = std::fs::File::open(&path) {
                use std::io::{Read, Seek, SeekFrom};
                const MAX_REHYDRATE_BYTES: u64 = 256 * 1024;
                if let Ok(meta) = file.metadata() {
                    let len = meta.len();
                    if len > MAX_REHYDRATE_BYTES {
                        let _ = file.seek(SeekFrom::End(-(MAX_REHYDRATE_BYTES as i64)));
                    }
                }
                let mut buf = Vec::new();
                if file.read_to_end(&mut buf).is_ok() {
                    self.vterm.process(&buf);
                }
            }
            self.log_writer = LogWriter::open_append(path);
        }
    }

    /// Handle `SIGUSR2` by flushing logs, persisting [`crate::hot_upgrade::HandoffState`],
    /// clearing `FD_CLOEXEC` on the PTY master fd (and FIFO keepalive fd), and
    /// replacing the current process in-place via `execve()`.
    ///
    /// If `execve()` fails, restores `FD_CLOEXEC`, removes the temporary handoff
    /// file, and returns so the wrapper continues running undisturbed.
    #[cfg(unix)]
    async fn handle_sigusr2_hot_upgrade(
        &self,
        pty: &PtyContext,
        timeout_ms: Option<u64>,
        fifo_path: Option<&std::path::Path>,
    ) {
        let Some(master_fd) = pty.master_raw_fd() else {
            warn!("SIGUSR2 hot-upgrade ignored: PTY master has no raw fd");
            return;
        };
        let Some(child_pid) = pty.child.process_id() else {
            warn!("SIGUSR2 hot-upgrade ignored: child has no PID");
            return;
        };
        let exe = match crate::hot_upgrade::resolve_upgrade_exe() {
            Ok(p) => p,
            Err(e) => {
                error!("SIGUSR2 hot-upgrade failed to resolve target exe: {}", e);
                return;
            }
        };

        self.log_writer.flush();

        let quota_wait_until_ms = self
            .quota
            .wait
            .as_ref()
            .map(|w| w.reset_unix_ms)
            .or(self.restored_quota_wait_until_ms);

        let state = crate::hot_upgrade::HandoffState {
            version: crate::hot_upgrade::HANDOFF_STATE_VERSION,
            agent_id: self.agent_id.clone(),
            pid: self.pid,
            wrapper_pid: self.pid,
            child_pid,
            spawner_id: self.spawner_id.clone(),
            spawner_pid: self.spawner_pid,
            parent_pid: self.parent_pid,
            parent_agent_id: self.parent_agent_id.clone(),
            cli: self.cli.clone(),
            cwd: self.cwd.clone(),
            prompt: self.prompt.clone(),
            started_at: self.started_at_ms,
            log_file: self.raw_log_path(),
            fifo_file: fifo_path.map(|p| p.to_string_lossy().to_string()),
            cols: self.cols,
            rows: self.rows,
            init_msg_sent: self
                .init_msg_sent
                .load(std::sync::atomic::Ordering::Relaxed),
            is_ready: self.stdin_ready.is_ready().await,
            last_approval_card: self.subagent_approval.last_card().map(str::to_string),
            quota_wait_until_ms,
            auto_yes: self.auto_yes_enabled,
            idle_exit: timeout_ms,
            verbose: self.verbose,
            non_tty: self.render_plain,
            fifo_keepalive_fd: self.fifo_keepalive_fd,
        };

        let state_path = match crate::hot_upgrade::write_handoff_state(&state) {
            Ok(p) => p,
            Err(e) => {
                error!("SIGUSR2 hot-upgrade failed to write handoff state: {}", e);
                return;
            }
        };

        if let Err(e) = crate::hot_upgrade::clear_cloexec(master_fd) {
            error!(
                "SIGUSR2 hot-upgrade failed to clear FD_CLOEXEC on master_fd {}: {}",
                master_fd, e
            );
            let _ = std::fs::remove_file(&state_path);
            return;
        }
        if let Some(fifo_fd) = self.fifo_keepalive_fd {
            if let Err(e) = crate::hot_upgrade::clear_cloexec(fifo_fd) {
                warn!(
                    "SIGUSR2 hot-upgrade failed to clear FD_CLOEXEC on fifo_fd {}: {}",
                    fifo_fd, e
                );
            }
        }

        info!(
            "SIGUSR2: hot-upgrading in-place via {:?} (pid={}, child_pid={}, master_fd={})",
            exe, self.pid, child_pid, master_fd
        );
        if self.idle_hooks.pending() > 0 {
            // They are never written to disk, the handoff file included.
            warn!(
                "SIGUSR2: {} pending `ay on-idle` message(s) end with this process image",
                self.idle_hooks.pending()
            );
        }

        let err = crate::hot_upgrade::exec_self_handoff(&exe, master_fd, child_pid, &state_path);
        // exec_self_handoff only returns on error: roll back cleanly and keep running.
        error!("SIGUSR2 hot-upgrade execve({:?}) failed: {}", exe, err);
        let _ = crate::hot_upgrade::set_cloexec(master_fd);
        if let Some(fifo_fd) = self.fifo_keepalive_fd {
            let _ = crate::hot_upgrade::set_cloexec(fifo_fd);
        }
        let _ = std::fs::remove_file(&state_path);
    }

    /// The launch prompt, for the quota wait: a cap hit right after start
    /// interrupted it, and its envelope names whom to tell.
    pub fn set_launch_prompt(&mut self, prompt: &str) {
        if self.cli_config.quota_wait {
            self.quota.set_initial_prompt(prompt, Instant::now());
        }
    }

    /// Path to the raw log file for this session (for PID store registration)
    pub fn raw_log_path(&self) -> Option<String> {
        self.log_writer
            .raw_log_path
            .as_ref()
            .map(|p| p.to_string_lossy().to_string())
    }

    /// On exit, render the full scrollback to `<pid>.log` and remove the raw
    /// byte log (which exists only for live tailing). Returns the rendered log
    /// path when it replaced the raw log, so the caller can repoint the pid
    /// index at it. Alternate-screen/empty renders retain a lossless gzip replay.
    pub fn finalize_log(&mut self) -> Option<String> {
        if self.ndjson_bridge.is_some() {
            self.log_writer.flush();
            if let Some(raw) = self.log_writer.raw_log_path.as_ref() {
                let raw_s = raw.to_string_lossy();
                if let Some(base) = raw_s.strip_suffix(".raw.log") {
                    let target = format!("{base}.log");
                    if std::fs::rename(raw, &target).is_ok() {
                        return Some(target);
                    }
                }
                return Some(raw_s.into_owned());
            }
            return None;
        }
        let rendered = if self.used_alt_screen {
            self.non_tty_renderer.finalize(&self.vterm)
        } else {
            self.vterm.dump_scrollback()
        };
        match self.log_writer.finalize(&rendered, self.used_alt_screen) {
            Ok(path) => Some(path.to_string_lossy().to_string()),
            Err(e) => {
                warn!("Failed to archive session log: {}", e);
                None
            }
        }
    }

    /// Run the main agent loop.
    ///
    /// Superseded by `run_with_fifo` for the production path, but kept for
    /// callers that don't want FIFO IPC (e.g. embedded use). Delegates to
    /// `run_with_fifo` with no FIFO path so the two share one main loop.
    #[allow(dead_code)]
    pub async fn run(
        &mut self,
        pty: &mut PtyContext,
        timeout_ms: Option<u64>,
        idle_action: Option<&str>,
    ) -> Result<i32> {
        self.run_with_fifo(pty, timeout_ms, idle_action, None, &mut None)
            .await
    }

    /// Run with optional FIFO input and a terminal reader shared across launches.
    pub async fn run_with_fifo(
        &mut self,
        pty: &mut PtyContext,
        timeout_ms: Option<u64>,
        idle_action: Option<&str>,
        fifo_path: Option<std::path::PathBuf>,
        keyboard: &mut Option<mpsc::Receiver<Vec<u8>>>,
    ) -> Result<i32> {
        // Start the vterm where the real cursor is, so the child's first
        // cursor query gets a true answer (see VTermProxy::seed_cursor). Asked
        // here: after everything the wrapper prints at startup, and before the
        // stdin reader below exists to swallow the terminal's reply. Keys that
        // arrive while waiting are kept in `early_input` and forwarded below.
        // Unix only: it reads the terminal through termios.
        // shortcut: first spawn only, as a restart's old stdin reader may still be blocked in read() and race the reply; re-ask per spawn if restarts misdraw.
        #[cfg(unix)]
        let early_input = {
            static ASKED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
            // The terminal is fd 0, or, when fd 0 is a pipe of messages, the
            // controlling terminal opened for keystrokes (pipe_input.rs): the
            // reply must come back through the handle the key reader will use.
            let query_fd: Option<std::os::fd::RawFd> = if self.pipe_mode {
                use std::os::fd::AsRawFd;
                self.tty.as_ref().map(|t| t.as_raw_fd())
            } else if std::io::IsTerminal::is_terminal(&std::io::stdin()) {
                Some(0)
            } else {
                None
            };
            if let Some(query_fd) = query_fd.filter(|_| {
                !self.render_plain
                    && std::io::IsTerminal::is_terminal(&std::io::stdout())
                    && !ASKED.swap(true, std::sync::atomic::Ordering::Relaxed)
            }) {
                let (pos, keys) = crate::cursor_query::query(
                    query_fd,
                    &mut std::io::stdout(),
                    // crossterm's wait: long enough for a reply over a slow
                    // SSH/VPN link, which would otherwise reach the child late.
                    Duration::from_secs(2),
                );
                if let Some(pos) = pos {
                    self.vterm.seed_cursor(pos);
                }
                crate::cursor_query::chunks(&keys)
            } else {
                Vec::new()
            }
        };
        #[cfg(not(unix))]
        let early_input: Vec<Vec<u8>> = Vec::new();

        let writer = pty.get_writer();

        // Shell "typed" prompt: once the shell prompt is first ready, type the
        // initial command and leave the session interactive. This is how
        // bash/cmd/powershell (promptArg: typed) receive an initial command
        // without `-c`'s run-and-exit, so you can e.g. `ay bash 'claude'` and
        // then keep launching things inside the same shell. Runs in its own
        // task so it never blocks the main loop; writes exactly once.
        if !self
            .init_msg_sent
            .load(std::sync::atomic::Ordering::Relaxed)
        {
            if let Some(input) = self.initial_input.clone() {
                let writer = writer.clone();
                let mut first_ready = self.stdin_first_ready.clone();
                let init_sent = self.init_msg_sent.clone();
                tokio::spawn(async move {
                    first_ready.wait().await;
                    // Small settle so the command lands at the prompt, not mid-banner.
                    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                    if let Ok(mut w) = writer.lock() {
                        let _ = w.write_all(input.as_bytes());
                        let _ = w.write_all(b"\r");
                        let _ = w.flush();
                        init_sent.store(true, std::sync::atomic::Ordering::Relaxed);
                    }
                });
            }
        }

        // Create message context
        let mut msg_ctx = MessageContext::new(
            writer.clone(),
            self.idle_waiter.clone(),
            self.stdin_ready.clone(),
            self.next_stdout.clone(),
        );

        // Spawn background stdout writer — decoupled from main loop so stdout
        // backpressure never blocks pattern matching or agent interaction.
        // The agent keeps running even if nobody reads our stdout.
        // Bounded at ~10MB (1250 × 8KB chunks) — if stdout is stuck, old output
        // is dropped. The agent's operation matters more than display completeness.
        let (stdout_tx, mut stdout_rx) = mpsc::channel::<String>(1250);
        let stdout_handle = tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            let mut stdout = tokio::io::stdout();
            while let Some(first) = stdout_rx.recv().await {
                // Coalesce everything already queued into one write + one
                // flush: on a slow consumer (busy Windows console) a
                // per-chunk flush syscall is what let the backlog grow
                // until the channel filled and output was dropped.
                let mut batch = first;
                while batch.len() < 256 * 1024 {
                    match stdout_rx.try_recv() {
                        Ok(more) => batch.push_str(&more),
                        Err(_) => break,
                    }
                }
                // Best-effort write — if stdout is broken, just stop
                if stdout.write_all(batch.as_bytes()).await.is_err() {
                    break;
                }
                let _ = stdout.flush().await;
            }
        });

        // One reader for the wrapper lifetime. Cancelling a pending Tokio
        // stdin read on each respawn can steal the next iteration's first key.
        // Keep the FIFO separate so IPC and pasted records cannot restart us.
        let mut keys = crate::codex_restart::Keys::default();
        let local_codex = self.cli != "codex-cloud"
            && crate::cli::is_codex_family(&self.cli)
            && (std::io::IsTerminal::is_terminal(&std::io::stdin())
                || (self.pipe_mode && self.tty.is_some()));
        self.queue_until_ready = !self.pipe_mode && crate::pipe_input::raw_pipe_requested();
        let keyboard = keyboard.get_or_insert_with(|| {
            let (stdin_tx, stdin_rx) = mpsc::channel::<Vec<u8>>(100);
            // Keys typed while the cursor query above waited go first, as typed.
            // The channel is empty and holds 100: only some 50 Ctrl+C/Ctrl+Y
            // presses during the wait could overflow it.
            for chunk in early_input {
                let _ = stdin_tx.try_send(chunk);
            }

            if self.pipe_mode {
                // Keystrokes from the controlling terminal, when fd 0 is a pipe that
                // carries messages instead (pipe_input.rs). Same channel as fd 0 would
                // feed, so Ctrl+C, Ctrl+Y, /auto and the typing badge work as usual.
                // Stays alive with `keyboard` across respawns; exits when `stdin_rx` drops.
                #[cfg(unix)]
                if let Some(tty) = self.tty.clone() {
                    let my_pid = std::process::id();
                    let mut last_touch: Option<Instant> = None;
                    let input_stop = Arc::new(AtomicBool::new(false));
                    let mut reply_tracker = StdinReplyTracker::default();
                    crate::pipe_input::spawn_tty_reader(
                        tty,
                        stdin_tx.clone(),
                        input_stop,
                        move |chunk: &[u8]| {
                            // Terminal auto-replies (CPR/DA/OSC colours) are not typing.
                            if !reply_tracker.is_human(chunk) {
                                return;
                            }
                            let now = Instant::now();
                            let due = last_touch.is_none_or(|t| {
                                now.duration_since(t)
                                    >= Duration::from_millis(STDIN_ACTIVITY_THROTTLE_MS)
                            });
                            if due {
                                crate::fifo::touch_stdin_activity(my_pid);
                                last_touch = Some(now);
                            }
                        },
                    );
                }
            } else {
                // Spawn stdin reader task (not in message mode: fd 0 is the pipe).
                tokio::spawn({
                    let stdin_tx = stdin_tx.clone();
                    async move {
                        // Only a human attached to a terminal "types"; a piped/headless
                        // run's stdin is the fed prompt, not interactive input, so don't
                        // let it light the typing badge. FIFO/`ay send` input arrives on
                        // a different reader and is never stamped here.
                        let is_tty = std::io::IsTerminal::is_terminal(&std::io::stdin());
                        let my_pid = std::process::id();
                        let mut last_touch: Option<Instant> = None;
                        let mut reply_tracker = StdinReplyTracker::default();
                        let mut stdin = tokio::io::stdin();
                        let mut buf = [0u8; 1024];
                        loop {
                            match stdin.read(&mut buf).await {
                                Ok(0) => break,
                                Ok(n) => {
                                    if is_tty && reply_tracker.is_human(&buf[..n]) {
                                        // Throttle: the first keystroke after a pause
                                        // stamps immediately (badge lights at once); a
                                        // fast burst coalesces to one write per window.
                                        let now = Instant::now();
                                        let due = last_touch.is_none_or(|t| {
                                            now.duration_since(t)
                                                >= Duration::from_millis(STDIN_ACTIVITY_THROTTLE_MS)
                                        });
                                        if due {
                                            crate::fifo::touch_stdin_activity(my_pid);
                                            last_touch = Some(now);
                                        }
                                    }
                                    if stdin_tx.send(buf[..n].to_vec()).await.is_err() {
                                        break;
                                    }
                                }
                                Err(e) => {
                                    error!("stdin read error: {}", e);
                                    break;
                                }
                            }
                        }
                    }
                });
            }

            stdin_rx
        });
        let (stdin_tx, mut fifo_rx) = mpsc::channel::<Vec<u8>>(100);
        // Spawn FIFO reader thread (if a FIFO was created for this agent).
        // Both readers share the handler below, so /auto
        // detection, Ctrl+C handling, and stdin_ready gating apply identically.
        let fifo_handle: Option<std::thread::JoinHandle<()>> = if let Some(ref path) = fifo_path {
            #[cfg(unix)]
            {
                if let Some(fd) = self.fifo_keepalive_fd {
                    match crate::fifo::spawn_fifo_reader_from_fd(fd, path.clone(), stdin_tx.clone())
                    {
                        Ok(h) => Some(h),
                        Err(e) => {
                            warn!(
                                "Failed to adopt FIFO fd {} at {:?}: {} — reopening",
                                fd, path, e
                            );
                            self.fifo_keepalive_fd = None;
                            match crate::fifo::spawn_fifo_reader_with_fd(
                                path.clone(),
                                stdin_tx.clone(),
                            ) {
                                Ok((h, new_fd)) => {
                                    self.fifo_keepalive_fd = Some(new_fd);
                                    Some(h)
                                }
                                Err(e2) => {
                                    warn!("Failed to open FIFO for reading at {:?}: {}", path, e2);
                                    None
                                }
                            }
                        }
                    }
                } else {
                    match crate::fifo::spawn_fifo_reader_with_fd(path.clone(), stdin_tx.clone()) {
                        Ok((h, fd)) => {
                            self.fifo_keepalive_fd = Some(fd);
                            Some(h)
                        }
                        Err(e) => {
                            warn!("Failed to open FIFO for reading at {:?}: {}", path, e);
                            None
                        }
                    }
                }
            }
            #[cfg(windows)]
            {
                match crate::fifo::spawn_fifo_reader(path.clone(), stdin_tx.clone()) {
                    Ok(h) => Some(h),
                    Err(e) => {
                        warn!("Failed to open FIFO for reading at {:?}: {}", path, e);
                        None
                    }
                }
            }
            #[cfg(not(any(unix, windows)))]
            {
                let _ = path;
                None
            }
        } else {
            None
        };
        // Drop our extra clone so the channel closes once both readers stop.
        drop(stdin_tx);

        // `ay on-idle` requests; without a listener the arm below never fires.
        #[cfg(unix)]
        let (_idle_listener, mut idle_calls) = self.listen_idle_hooks().unzip();
        #[cfg(not(unix))]
        let mut idle_calls: Option<mpsc::Receiver<crate::idle_hooks::Call>> = None;

        // Main loop
        let mut heartbeat = tokio::time::interval(Duration::from_millis(HEARTBEAT_INTERVAL_MS));
        let mut force_ready_sent = false;
        let exit_code: i32;
        // Set when the idle timeout typed the CLI's exit command: the CLI then
        // gets `exit_grace()` to exit by itself (printing its resume hint, a box
        // run handing its work back) before the group is reaped.
        let mut idle_exit_sent: Option<Instant> = None;

        // Save the original Windows mode BEFORE crossterm changes it. Saving
        // after enable_raw_mode would restore LINE/ECHO/PROCESSED as disabled.
        // Windows: enable VT input so keys arrive as VT bytes (Backspace =
        // 0x7f, not 0x08 — which ConPTY would hand to the child as
        // Ctrl+Backspace = delete-word, #349). See enable_vt_input.
        #[cfg(windows)]
        let saved_console_in_mode = crate::pty_spawner::enable_vt_input();
        // Set terminal to raw mode for proper signal handling.
        // Not for a pipe-only run (piped stdin, no terminal to read keys from):
        // raw mode would reach for /dev/tty, and from a background job that
        // stops the whole job.
        let raw_mode_on = !(self.pipe_mode && self.tty.is_none());
        let _raw_mode = raw_mode_on.then(terminal::enable_raw_mode);

        // Watch channel for terminal resize events (SIGWINCH → child PTY).
        // watch semantics: sender never blocks, receiver always sees the latest value.
        // This is correct for PTY resize — only the current size matters, not history.
        let initial_size = get_terminal_size();
        let (resize_tx, mut resize_rx) = watch::channel::<(u16, u16)>(initial_size);

        // Sync PTY to current terminal size immediately — changed() won't fire for the
        // initial value, so any resize that happened between spawn_agent() and here
        // would be silently missed without this explicit call.
        if let Err(e) = pty.resize(initial_size.0, initial_size.1) {
            warn!(
                "Initial PTY resize to {}x{} failed: {}",
                initial_size.0, initial_size.1, e
            );
        }
        crate::pty_spawner::write_current_ptysize(
            std::process::id(),
            initial_size.0,
            initial_size.1,
        );
        // Publish the operator terminal's real size as the `local` cap so `ay serve`
        // negotiation can't let a remote viewer grow the PTY past it (3b). Heartbeated
        // + updated on SIGWINCH below; a headless agent (no console) publishes nothing.
        if let Some((c, r)) = crate::pty_spawner::console_size() {
            crate::pty_spawner::write_local_cap(std::process::id(), c, r);
        }
        // Keep vterm in sync with the same initial size, otherwise vterm
        // could remain stuck at AgentContext::new() dimensions until the
        // first SIGWINCH fires.
        self.vterm.resize(initial_size.1, initial_size.0);

        // Suppress unused-variable warning on platforms with no resize source.
        #[cfg(not(any(unix, windows)))]
        let _ = &resize_tx;

        // Spawn SIGWINCH listener — updates the watch whenever terminal is resized
        #[cfg(unix)]
        let _sigwinch_handle = {
            tokio::spawn(async move {
                use tokio::signal::unix::{signal, SignalKind};
                let mut sig = match signal(SignalKind::window_change()) {
                    Ok(s) => s,
                    Err(e) => {
                        warn!("Failed to register SIGWINCH handler: {}", e);
                        return;
                    }
                };
                let my_pid = std::process::id();
                loop {
                    if sig.recv().await.is_none() {
                        break;
                    }
                    // `ay attach` writes ~/.agent-yes/winsize/<pid> and then
                    // raises SIGWINCH on us, since we have no TTY of our own
                    // when running detached under an orchestrator. Prefer
                    // that over ioctl whenever the file is fresh — falling
                    // back to the local TTY keeps the existing in-terminal
                    // workflow working.
                    let size = crate::pty_spawner::read_external_winsize(my_pid)
                        .unwrap_or_else(|| crate::pty_spawner::console_size().unwrap_or((80, 24)));
                    // Refresh the `local` cap from the REAL console size (independent
                    // of any external winsize applied to the child) so a window resize
                    // updates negotiation immediately.
                    if let Some((c, r)) = crate::pty_spawner::console_size() {
                        crate::pty_spawner::write_local_cap(my_pid, c, r);
                    }
                    if resize_tx.send(size).is_err() {
                        break;
                    }
                }
            })
        };

        // Local-cap heartbeat: keep the operator terminal's size fresh in the shared
        // cap store (short TTL) so negotiation includes it, and it EXPIRES cleanly if
        // the terminal goes away (console_size() → None → remove). Best-effort.
        #[cfg(unix)]
        let _local_cap_handle = {
            let my_pid = std::process::id();
            tokio::spawn(async move {
                let mut tick = tokio::time::interval(Duration::from_secs(5));
                loop {
                    tick.tick().await;
                    match crate::pty_spawner::console_size() {
                        Some((c, r)) => crate::pty_spawner::write_local_cap(my_pid, c, r),
                        None => crate::pty_spawner::remove_local_cap(my_pid),
                    }
                }
            })
        };

        // Windows has no SIGWINCH, so poll instead. Same source priority as the
        // unix handler: an external winsize file (web console / `ay attach`,
        // which can't deliver a signal here) first, then the live console size
        // (a raw cmd-window resize). The resize_rx arm below applies whatever
        // changes. `last` avoids re-sending an unchanged size every tick.
        #[cfg(windows)]
        let _resize_poll_handle = {
            let my_pid = std::process::id();
            let mut last = initial_size;
            tokio::spawn(async move {
                let mut tick = tokio::time::interval(Duration::from_millis(250));
                loop {
                    tick.tick().await;
                    // The run loop dropped resize_rx (agent exiting) — stop
                    // instead of polling forever. The send() below only fires
                    // on a size change, so without this an idle task would
                    // never notice closure, and robust restarts would pile up
                    // orphaned pollers.
                    if resize_tx.is_closed() {
                        break;
                    }
                    // External winsize file (web console / `ay attach`) first,
                    // then the live console. None = no reliable source this
                    // tick (piped/MSYS) -> leave the size untouched.
                    let Some(size) = crate::pty_spawner::read_external_winsize(my_pid)
                        .or_else(crate::pty_spawner::console_size)
                    else {
                        continue;
                    };
                    if size != last {
                        last = size;
                        if resize_tx.send(size).is_err() {
                            break;
                        }
                    }
                }
            })
        };

        // SIGTERM (`kill <pid>`, `ay kill`): stop like Ctrl-C does — forward it to
        // the child, leave the loop so the terminal is restored below, exit 143.
        // Without a handler the default action ends this process with the
        // terminal still raw; the bun launcher used to catch it, but it now
        // execs into this binary and is gone.
        #[cfg(unix)]
        let mut sigterm = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .map_err(|e| warn!("Failed to register SIGTERM handler: {}", e))
            .ok();

        // SIGUSR2: zero-downtime PTY hot-upgrade via in-place `execve()`.
        // Serializes HandoffState, clears FD_CLOEXEC on master_fd (and FIFO
        // keepalive fd), skips exit teardown, and replaces the process image.
        #[cfg(unix)]
        let mut sigusr2 =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::user_defined2())
                .map_err(|e| warn!("Failed to register SIGUSR2 handler: {}", e))
                .ok();

        // Reap promptly without a separate 10 ms polling loop. The existing
        // heartbeat also covers other platforms, missed signals, and children
        // that exited before signal registration.
        #[cfg(unix)]
        let mut sigchld = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::child())
            .map_err(|e| warn!("Failed to register SIGCHLD handler: {}", e))
            .ok();

        loop {
            // Raw-mode input held back before readiness is bounded: while it is full,
            // stop reading the keyboard (the channel applies backpressure) instead of
            // silently dropping what arrives.
            let mut check_child = false;
            let queue_full = self.queue_until_ready && self.queued_input.len() >= QUEUED_INPUT_MAX;
            // An idle message is typed and its Enter is still due. Nothing else may
            // reach the input box in between: keys and `ay send` wait in their
            // channels, in order, for that second or so.
            let idle_delivery = self.idle_hooks.delivering();
            // The Codex ready pattern can also appear in a trust or login
            // menu. Confirm a usable prompt before acknowledging the switch.
            if self.resume_ready
                && self.resumed.as_ref().is_some_and(|r| r.target.is_some())
                && self.switch_prompt_ready().await
            {
                if let Some(target) = self.resumed.as_mut().and_then(|r| r.target.take()) {
                    target
                        .reply("OK Codex resumed with the selected profile")
                        .await;
                }
            }
            tokio::select! {
                Some(target) = crate::profile_switch::next(&mut self.control) => {
                    {
                        if idle_delivery || !self.switch_prompt_ready().await {
                            target.reply("Wait for an idle Codex prompt with no draft").await;
                            continue;
                        }
                        let Some((home,original))=self.codex_scope.as_ref() else {continue};
                        if target.home==*original {
                            target.reply("OK already using that Codex home").await;
                            continue;
                        }
                        if let Some(hot)=&self.hot {
                            let result=hot.change(target.home.clone()).await;
                            if result.starts_with("OK "){
                                self.switched=Some(target.alias.clone());
                                self.cli_config.env.insert("CODEX_HOME".into(),target.home.to_string_lossy().into_owned());
                                self.codex_scope=Some((target.home.clone(),target.home.clone()));
                                crate::pid_store::PidStore::new().update_profile(std::process::id(),&target.alias);
                            }
                            target.reply(result).await;
                            continue;
                        }
                        let Ok(mut request)=crate::codex_restart::Restart::start(home,original) else {
                            target.reply("Cannot prepare Codex restart").await;
                            continue;
                        };
                        request.target=Some(target);
                        self.codex_restart=Some(request);
                        // Codex treats a burst ending in Enter as a pasted draft.
                        {
                            let mut w=writer.lock().map_err(|e|anyhow::anyhow!("Lock: {}",e))?;
                            w.write_all(b"/quit")?;
                            w.flush()?;
                        }
                        tokio::time::sleep(Duration::from_millis(250)).await;
                        let mut w=writer.lock().map_err(|e|anyhow::anyhow!("Lock: {}",e))?;
                        w.write_all(b"\r")?;
                        w.flush()?;
                    }
                }
                // SIGUSR2: in-place hot-upgrade
                Some(()) = async {
                    #[cfg(unix)]
                    { match sigusr2.as_mut() { Some(s) => s.recv().await, None => std::future::pending().await } }
                    #[cfg(not(unix))]
                    { std::future::pending::<Option<()>>().await }
                }, if !idle_delivery => {
                    #[cfg(unix)]
                    {
                        self.handle_sigusr2_hot_upgrade(
                            pty,
                            timeout_ms,
                            fifo_path.as_deref(),
                        )
                        .await;
                    }
                }

                // SIGTERM to this process
                Some(()) = async {
                    #[cfg(unix)]
                    { match sigterm.as_mut() { Some(s) => s.recv().await, None => std::future::pending().await } }
                    #[cfg(not(unix))]
                    { std::future::pending::<Option<()>>().await }
                } => {
                    info!("SIGTERM: stopping the agent");
                    pty.terminate();
                    // Brief grace for the child to exit on its own; the process
                    // group is reaped right after the run loop either way.
                    for _ in 0..10 {
                        if matches!(pty.try_wait(), Ok(Some(_))) { break; }
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                    // An abort, not a crash: --robust must not restart the CLI.
                    self.is_user_abort = true;
                    exit_code = 143;
                    break;
                }

                Some(()) = async {
                    #[cfg(unix)]
                    { match sigchld.as_mut() { Some(s) => s.recv().await, None => std::future::pending().await } }
                    #[cfg(not(unix))]
                    { std::future::pending::<Option<()>>().await }
                } => { check_child = true; }

                // Heartbeat for pattern detection
                _ = heartbeat.tick() => {
                    check_child = true;
                    self.heartbeat_check(&mut msg_ctx).await?;

                    // Input held back before the agent was ready goes in now.
                    if !self.queued_input.is_empty()
                        && should_forward_stdin(
                            self.stdin_ready.is_ready().await,
                            self.auto_yes_enabled,
                            self.menu_on_screen,
                        )
                    {
                        let held = std::mem::take(&mut self.queued_input);
                        {
                            let mut w = writer.lock().map_err(|e| anyhow::anyhow!("Lock: {}", e))?;
                            w.write_all(&held)?;
                            w.flush()?;
                        }
                        self.idle_waiter.ping();
                        self.mark_stdin_sent();
                    }

                    // No-output watchdog escalated: Esc didn't unstick a stalled
                    // stream. Exit non-zero (not fatal/abort) so a --robust parent
                    // restarts the CLI with its --continue restore args.
                    if self.stall_force_restart {
                        warn!("Stall watchdog: exiting run to trigger restart");
                        exit_code = 75; // EX_TEMPFAIL
                        break;
                    }

                    // No point in compacting a session that is about to exit.
                    let now = Instant::now();
                    let idle = self.idle_hooks.exit_idle_ms(self.idle_waiter.idle_time_ms(), now);
                    let compaction = idle_action.is_some()
                        || timeout_ms.is_none_or(|t| {
                            t.saturating_sub(idle) >= crate::idle_hooks::EXIT_MARGIN_MS
                        });
                    self.idle_hooks_tick(&msg_ctx, compaction, now).await?;
                    self.publish_turn();

                    // Force ready after timeout
                    if !force_ready_sent && self.start_time.elapsed().as_millis() > FORCE_READY_TIMEOUT_MS as u128 {
                        if !self.stdin_ready.is_ready().await {
                            debug!("Force ready after timeout");
                            self.stdin_ready.ready().await;
                            self.stdin_first_ready.ready().await;
                            force_ready_sent = true;
                        }
                    }
                }

                // Terminal resize: propagate SIGWINCH to child PTY
                Ok(()) = resize_rx.changed() => {
                    let (cols, rows) = *resize_rx.borrow_and_update();
                    self.cols = cols;
                    self.rows = rows;
                    debug!("SIGWINCH: resizing PTY to {}x{}", cols, rows);
                    if let Err(e) = pty.resize(cols, rows) {
                        warn!("PTY resize to {}x{} failed: {}", cols, rows, e);
                    }
                    self.vterm.resize(rows, cols);
                    crate::pty_spawner::write_current_ptysize(std::process::id(), cols, rows);
                }

                // `ay on-idle` asks to add, list or cancel
                Some((request, reply)) = async {
                    match idle_calls.as_mut() {
                        Some(calls) => calls.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    let answer = if self.ndjson_bridge.is_some() {
                        crate::idle_hooks::error_reply("Idle messages need an interactive session")
                    } else {
                        let view = self.idle_view();
                        self.idle_hooks.handle(request, &view, Instant::now())
                    };
                    let _ = reply.send(answer);
                }

                // Stdin data
                Some((data, local)) = async {
                    tokio::select! {
                        Some(data) = keyboard.recv(), if !queue_full => Some((data, true)),
                        Some(data) = fifo_rx.recv() => Some((data, false)),
                        else => None,
                    }
                }, if !idle_delivery => {
                    if let Some(ref mut bridge) = self.ndjson_bridge {
                        if local {
                            crate::fifo::touch_stdin_activity(self.pid);
                        }
                        let effect = if local {
                            bridge.handle_local_bytes(&data)
                        } else {
                            bridge.handle_fifo_bytes(&data)
                        };
                        match effect {
                            crate::stream::pty_bridge::BridgeInputEffect::Write {
                                pty_bytes,
                                display_ansi,
                            } => {
                                if let Some(ansi) = display_ansi {
                                    let _ = stdout_tx.try_send(ansi);
                                }
                                if let Some(bytes) = pty_bytes {
                                    let mut w = writer.lock().map_err(|e| anyhow::anyhow!("Lock: {}", e))?;
                                    w.write_all(&bytes)?;
                                    w.flush()?;
                                    self.idle_waiter.ping();
                                    self.mark_stdin_sent();
                                }
                            }
                            crate::stream::pty_bridge::BridgeInputEffect::Interrupt {
                                pty_bytes,
                                display_ansi,
                            } => {
                                if let Some(ansi) = display_ansi {
                                    let _ = stdout_tx.try_send(ansi);
                                }
                                if let Some(bytes) = pty_bytes {
                                    let mut w = writer.lock().map_err(|e| anyhow::anyhow!("Lock: {}", e))?;
                                    w.write_all(&bytes)?;
                                    w.flush()?;
                                } else {
                                    send_ctrl_c(&writer)?;
                                }
                                self.idle_waiter.ping();
                            }
                            crate::stream::pty_bridge::BridgeInputEffect::Exit { display_ansi } => {
                                if let Some(ansi) = display_ansi {
                                    let _ = stdout_tx.try_send(ansi);
                                }
                                self.is_user_abort = true;
                                send_ctrl_c(&writer)?;
                                exit_code = 130;
                                break;
                            }
                        }
                        continue;
                    }
                    let data = if local && local_codex {
                        match keys.feed(&data) {
                            Some(bytes) if bytes.is_empty() => continue,
                            Some(bytes) => bytes,
                            None => {
                                self.stdin_line_buffer.clear();
                                if self.codex_restart.is_some() { continue; }
                                let request = self.codex_scope.as_ref().and_then(|(home, original)| crate::codex_restart::Restart::start(home, original).ok());
                                let Some(request) = request else {
                                    eprintln!("\r\nay: /restart cancelled. Check the original CODEX_HOME and restart log permissions. Codex is still running.\r");
                                    continue;
                                };
                                self.codex_restart = Some(request);
                                eprintln!("\r\nay: /restart requested. Waiting for Codex to report its thread UUID.\r");
                                let mut w = writer.lock().map_err(|e| anyhow::anyhow!("Lock: {}", e))?;
                                w.write_all(b"/quit\r")?;
                                w.flush()?;
                                continue;
                            }
                        }
                    } else { data };

                    // Keys count as controls only OUTSIDE a bracketed paste: an
                    // `ay send` message arrives as one paste, and a 0x03, a 0x19
                    // or a `/auto` line inside it is message content (see
                    // paste_scan.rs).
                    let scan = self.paste_scan.scan(&data);
                    if self.idle_input[usize::from(local)].is_human(&data) {
                        let enter = scan.outside.contains(&b'\r');
                        self.idle_hooks.on_input(local, data.len(), enter, Instant::now());
                    }
                    // Check for Ctrl+C
                    if scan.ctrl_c > 0 {
                        // Only abort if stdin not ready (still loading)
                        if !self.stdin_ready.is_ready().await {
                            info!("User aborted: SIGINT");
                            self.is_user_abort = true;
                            send_ctrl_c(&writer)?;
                            exit_code = 130;
                            break;
                        } else {
                            // Record the press(es) and check the rapid-Ctrl-C
                            // panic gesture — a human escape hatch for an agent
                            // wedged on a silent stall that ignores forwarded
                            // Ctrl-C. Count every 0x03 in the chunk: a fast burst
                            // can arrive coalesced in a single read, and one
                            // timestamp per chunk would never reach the threshold.
                            let now = Instant::now();
                            let presses = scan.ctrl_c.max(1);
                            for _ in 0..presses {
                                self.ctrl_c_times.push(now);
                            }
                            let window = Duration::from_secs(PANIC_CTRL_C_WINDOW_SECS);
                            self.ctrl_c_times
                                .retain(|t| now.duration_since(*t) <= window);
                            match decide_panic_action(
                                self.ctrl_c_times.len(),
                                PANIC_CTRL_C_COUNT,
                                self.panic_esc_sent_at.is_some(),
                            ) {
                                PanicAction::None => {
                                    // Forward Ctrl+C to agent — a live TUI redraws
                                    // (e.g. an interrupt prompt), so treat it as a
                                    // liveness poke.
                                    send_ctrl_c(&writer)?;
                                    self.idle_waiter.ping();
                                    self.mark_stdin_sent();
                                }
                                PanicAction::Esc => {
                                    warn!(
                                        "Panic gesture: {}x Ctrl-C in {}s — sending Esc to \
                                         cancel a wedged request (repeat to force restart)",
                                        PANIC_CTRL_C_COUNT, PANIC_CTRL_C_WINDOW_SECS
                                    );
                                    // send_esc (NOT send_text) so we don't reset the
                                    // idle timer; mirrors the no-output watchdog. If
                                    // output resumes, handle_output disarms this.
                                    send_esc(&writer)?;
                                    self.panic_esc_sent_at = Some(now);
                                    self.ctrl_c_times.clear();
                                }
                                PanicAction::ForceKill => {
                                    warn!(
                                        "Panic gesture repeated while still stuck — forcing \
                                         restart (a --robust run resumes with --continue)"
                                    );
                                    // Picked up next heartbeat → exit 75 → restart.
                                    self.stall_force_restart = true;
                                    self.ctrl_c_times.clear();
                                }
                            }
                        }
                    }
                    // Check for Ctrl+Y (toggle auto-yes)
                    else if scan.ctrl_y {
                        self.toggle_auto_yes().await;
                    }
                    // Text input: accumulate line buffer for /auto detection
                    else if let Ok(_text) = String::from_utf8(data.clone()) {
                        // Only what was typed counts toward a `/auto` line; a
                        // pasted message is forwarded but never parsed.
                        let typed = String::from_utf8_lossy(&scan.outside).into_owned();
                        self.stdin_line_buffer.push_str(&typed);
                        let has_enter = typed.contains('\r') || typed.contains('\n');
                        let is_auto_cmd = has_enter && self.stdin_line_buffer.trim() == "/auto";
                        if has_enter && matches!(self.stdin_line_buffer.trim(), "/clear" | "/new") {
                            self.idle_hooks.on_session_reset();
                        }
                        if has_enter {
                            self.stdin_line_buffer.clear();
                        }

                        if is_auto_cmd {
                            self.toggle_auto_yes().await;
                            // Send Ctrl+U to clear the typed /auto from the shell line
                            let mut w = writer.lock().map_err(|e| anyhow::anyhow!("Lock: {}", e))?;
                            w.write_all(b"\x15")?;
                            w.flush()?;
                            continue;
                        }

                        // Forward to PTY if ready
                        if should_forward_stdin(
                            self.stdin_ready.is_ready().await,
                            self.auto_yes_enabled,
                            self.menu_on_screen,
                        ) {
                            {
                                // Held-back raw input goes first: arrival order is kept.
                                let out = forward_bytes(&mut self.queued_input, &data);
                                let mut w = writer.lock().map_err(|e| anyhow::anyhow!("Lock: {}", e))?;
                                w.write_all(&out)?;
                                w.flush()?;
                            }
                            if self.cli_config.quota_wait {
                                self.quota.on_input(&data, Instant::now());
                            }
                            self.idle_waiter.ping();
                            self.mark_stdin_sent();
                        } else if self.queue_until_ready {
                            // Never discarded: once the queue reaches its cap the keyboard
                            // arm stops reading (`queue_full`), so at most this one chunk overshoots.
                            self.queued_input.extend_from_slice(&data);
                        }
                    }
                }

                Some(output) = pty.recv_output() => {
                    self.handle_output(&output, &mut msg_ctx, &stdout_tx).await?;
                }
            }
            if check_child {
                if self
                    .codex_restart
                    .as_ref()
                    .is_some_and(|r| r.requested.elapsed() > Duration::from_secs(15))
                {
                    if let Some(mut request) = self.codex_restart.take() {
                        let _ = request.event("cancelled");
                        eprintln!("\ray: Codex did not exit. Restart cancelled. Clear the input and retry /restart.\r");
                    }
                }
                // Check if process has exited
                if let Ok(Some(status)) = pty.try_wait() {
                    let code = status.exit_code() as i32;
                    if self.codex_restart.is_none() {
                        // SIGCHLD can beat the PTY reader. Bound how long we
                        // accept new bytes from an inherited slave, then finish
                        // recording every queued chunk. A slow render must not
                        // cut off the tail. Restarts have their own drain below.
                        let deadline = tokio::time::Instant::now() + Duration::from_millis(100);
                        while let Some(output) = pty.recv_final_output(deadline).await {
                            self.record_output(&output, &stdout_tx).await;
                        }
                        if status.success() && crate::cli::is_codex_family(&self.cli) {
                            self.codex_update_completed = self.detect_codex_startup_update();
                        }
                    }
                    if self.is_user_abort {
                        exit_code = 130;
                    } else {
                        exit_code = code;
                    }
                    break;
                }

                // Liveness check runs here — after the PTY drain above (so a
                // just-arrived byte clears the stall) and after the exit
                // check (so a clean exit never flashes "unresponsive").
                self.check_responsiveness();

                // A title change that arrived during the write-throttle
                // window flushes here even if the CLI goes quiet after it.
                self.maybe_flush_title();

                // Check for idle timeout
                // (not between an idle message and its Enter: an exit command
                // would be appended to it).
                if let Some(sent) = idle_exit_sent {
                    if sent.elapsed() > exit_grace() {
                        info!(
                            "CLI did not exit within {:?} of the exit command",
                            exit_grace()
                        );
                        exit_code = 0;
                        break;
                    }
                } else if let Some(timeout) = timeout_ms.filter(|_| !self.idle_hooks.delivering()) {
                    let idle = self
                        .idle_hooks
                        .exit_idle_ms(self.idle_waiter.idle_time_ms(), Instant::now());
                    // Log idle time every 2 seconds for debugging
                    if self.start_time.elapsed().as_secs() % 2 == 0 {
                        debug!("Idle time: {}ms / {}ms timeout", idle, timeout);
                    }
                    if idle > timeout {
                        // Check if still working
                        let screen = self.vterm.contents();
                        let is_working =
                            self.cli_config.working.iter().any(|p| p.is_match(&screen));

                        debug!(
                            "Idle check: idle={}ms, timeout={}ms, is_working={}",
                            idle, timeout, is_working
                        );

                        if !is_working {
                            if let Some(action) = idle_action {
                                info!("Idle timeout reached, performing idle action: {}", action);
                                submit_text(&msg_ctx, action).await?;
                                self.idle_waiter.ping();
                                self.mark_stdin_sent();
                                self.idle_hooks.on_own_submission(Instant::now());
                            } else {
                                info!("Idle timeout reached ({}ms > {}ms), exiting", idle, timeout);
                                for cmd in &self.cli_config.exit_command {
                                    submit_text(&msg_ctx, cmd).await?;
                                }
                                idle_exit_sent = Some(Instant::now());
                            }
                        }
                    }
                }
            }
        }

        // The exit status and the final bytes arrive on different threads.
        // Bound the drain in case a descendant inherited the PTY.
        if self.codex_restart.is_some() {
            let _ = tokio::time::timeout(Duration::from_millis(500), async {
                while let Some(chunk) = pty.recv_output().await {
                    self.codex_restart.as_mut().unwrap().observe(&chunk);
                    self.log_writer.write(&chunk);
                    let _ = stdout_tx.send(chunk).await;
                }
            })
            .await;
        }
        // Flush any buffered first-line sniff bytes or active NDJSON bridge state.
        if let Some(decision) = self.ndjson_sniffer.flush_pending() {
            match decision {
                crate::stream::detect::SniffDecision::Ndjson(buf) => {
                    let bridge = self.ndjson_bridge.get_or_insert_with(|| {
                        crate::stream::pty_bridge::NdjsonPtyBridge::start(
                            self.pid,
                            &self.cli,
                            &self.cwd,
                            self.log_writer.raw_log_path.as_ref(),
                            self.render_plain,
                        )
                    });
                    if let Some(disp) = bridge.feed_output(&buf, &self.log_writer) {
                        if self.render_plain {
                            let mut out = std::io::stdout();
                            let _ = out.write_all(disp.as_bytes());
                            let _ = out.flush();
                        } else {
                            let _ = stdout_tx.send(disp).await;
                        }
                    }
                }
                crate::stream::detect::SniffDecision::Passthrough(buf) => {
                    if !self.render_plain {
                        let _ = stdout_tx.send(buf).await;
                    }
                }
                crate::stream::detect::SniffDecision::Pending => {}
            }
        }
        if let Some(ref mut bridge) = self.ndjson_bridge {
            if let Some(disp) = bridge.finish(&self.log_writer) {
                if self.render_plain {
                    let mut out = std::io::stdout();
                    let _ = out.write_all(disp.as_bytes());
                    let _ = out.flush();
                } else {
                    let _ = stdout_tx.send(disp).await;
                }
            }
        }
        // Restore terminal mode
        if raw_mode_on {
            let _ = terminal::disable_raw_mode();
        }
        // disable_raw_mode only ORs crossterm's own bits back — put the input
        // mode back exactly as we found it (clears VT input if we enabled it).
        #[cfg(windows)]
        if let Some(mode) = saved_console_in_mode {
            crate::pty_spawner::restore_console_input_mode(mode);
        }

        // The keyboard reader stays with the wrapper across respawns.
        // FIFO reader thread will exit on its own when the channel closes
        // (we already dropped our extra sender clone). Just join briefly.
        if let Some(h) = fifo_handle {
            // Detach — we can't easily unblock a thread mid-blocking-read, but
            // the kernel cleans up when the process exits. The thread's
            // sender will fail the next send and the loop will exit.
            let _ = h;
        }
        // Drop sender to signal stdout writer to finish, then wait briefly
        drop(stdout_tx);
        let _ = tokio::time::timeout(Duration::from_millis(500), stdout_handle).await;

        // Plain (non-TTY) mode: nothing was forwarded during the run, so emit
        // the final rendered screen now as clean plain text. Writing here
        // (after the raw stdout writer has drained) keeps it from interleaving
        // with anything else.
        if self.render_plain && self.ndjson_bridge.is_none() {
            let rendered = self.non_tty_renderer.finalize(&self.vterm);
            if !rendered.is_empty() {
                use std::io::Write as _;
                let mut out = std::io::stdout();
                let _ = out.write_all(rendered.as_bytes());
                let _ = out.flush();
            }
        }

        // Print final newline
        if self.is_user_abort {
            let signal = if exit_code == 143 {
                "SIGTERM"
            } else {
                "SIGINT"
            };
            eprintln!("\r\nUser aborted: {signal}\r");
        }

        Ok(exit_code)
    }

    /// Record PTY output even after exit, when it is too late to reply to queries.
    /// Returns `false` if the chunk was consumed by the NDJSON sniffer/bridge.
    async fn record_output(&mut self, output: &str, stdout_tx: &mpsc::Sender<String>) -> bool {
        // Liveness: any PTY byte (even pure ANSI/cursor) proves the agent is
        // alive, so stamp the output time first. This is drain time, not arrival
        // time — output queued just before a stdin poke gets stamped as "after"
        // it on the next drain, masking that poke. That, and equal-Instant ties
        // in is_stalled, both bias toward "alive" (under-detect rather than cry
        // wolf), which is the intended conservative behaviour. See
        // check_responsiveness.
        self.last_output_at = Instant::now();

        // Runtime first-line NDJSON auto-detection for EVERY agent.
        // Zero overhead once locked into Passthrough (first non-whitespace byte != '{').
        let output_owned: String;
        let output: &str = match self.ndjson_sniffer.push(output) {
            crate::stream::detect::SniffDecision::Pending => return false,
            crate::stream::detect::SniffDecision::Ndjson(chunk) => {
                let first_time = self.ndjson_bridge.is_none();
                let bridge = self.ndjson_bridge.get_or_insert_with(|| {
                    crate::stream::pty_bridge::NdjsonPtyBridge::start(
                        self.pid,
                        &self.cli,
                        &self.cwd,
                        self.log_writer.raw_log_path.as_ref(),
                        self.render_plain,
                    )
                });
                if first_time {
                    self.stdin_ready.ready().await;
                    self.stdin_first_ready.ready().await;
                }
                if let Some(display) = bridge.feed_output(&chunk, &self.log_writer) {
                    if self.render_plain {
                        let mut out = std::io::stdout();
                        let _ = out.write_all(display.as_bytes());
                        let _ = out.flush();
                    } else {
                        let _ = stdout_tx.try_send(display);
                    }
                }
                self.idle_waiter.ping();
                return false;
            }
            crate::stream::detect::SniffDecision::Passthrough(chunk) => {
                output_owned = chunk;
                &output_owned
            }
        };

        // Track the child's terminal title (OSC 0/2) — the flush to the pid
        // store is throttled separately in maybe_flush_title().
        if let Some(title) = self.title_scanner.feed(output) {
            self.latest_title = Some(title);
        }
        self.maybe_flush_title();

        // Forward raw PTY bytes to stdout only in TTY passthrough mode. In
        // plain (non-TTY) mode we suppress the raw stream and emit rendered
        // text on exit instead — see `non_tty_renderer` and the final flush
        // at the end of `run_with_fifo`.
        //
        // Send to background stdout writer (never blocks main loop).
        // If the channel is full (~10MB buffered), drop the output —
        // agent operation is more important than display completeness.
        if !self.render_plain {
            let relay = crate::terminal_relay::for_terminal(output);
            if relay.is_empty() {
                // Nothing the real terminal needs (an empty sync frame, or a
                // cursor query the vterm already answers).
            } else {
                match stdout_tx.try_send(relay.into_owned()) {
                    Ok(_) => {}
                    Err(mpsc::error::TrySendError::Full(_)) => {
                        self.stdout_drop_count += 1;
                        // Warn on first drop, then every 100 drops to avoid log spam
                        if self.stdout_drop_count == 1 || self.stdout_drop_count % 100 == 0 {
                            // debug, not warn: this is display backpressure, and a
                            // log line here lands in the very terminal that is
                            // too slow to drain, garbling the TUI further.
                            debug!(
                                "stdout channel full, dropped output ({} total drops)",
                                self.stdout_drop_count
                            );
                        }
                    }
                    Err(mpsc::error::TrySendError::Closed(_)) => {
                        // Channel closed, receiver gone — nothing to do
                    }
                }
            }
        }

        // Write to raw log file — except a chunk that is only terminal queries
        // (an idle Claude polls ESC[?6n ~5x/s). It draws nothing, and the vterm
        // below still answers it, but logging it bumps the log mtime that serve
        // and `ay ls` read as "last active". See vterm::is_query_only.
        if !crate::vterm::is_query_only(output.as_bytes()) {
            self.idle_hooks.on_output();
            if let Some(end_offset) = self.log_writer.write(output) {
                crate::live_output::publish(std::process::id(), end_offset, output.as_bytes());
            }
        }

        if let Some(r) = &mut self.codex_restart {
            r.observe(output);
        }
        // Update buffers
        self.output_buffer.push_str(output);

        // Feed raw output to virtual terminal emulator for accurate screen state
        self.vterm.process(output.as_bytes());
        // Latch alt-screen usage so finalize_log knows whether the rendered
        // scrollback can safely stand in for the raw byte log.
        self.used_alt_screen |= self.vterm.used_alt_screen();

        // In plain (non-TTY) mode, let the renderer observe the screen so it
        // can capture alt-screen contents before the agent restores the
        // normal screen on exit.
        self.non_tty_renderer.observe(&self.vterm);

        if crate::cli::is_codex_family(&self.cli)
            && self.codex_startup_update_eligible
            && !self.codex_session_ui_seen
        {
            let screen = self.vterm.contents();
            // The startup picker runs before Codex starts a thread. An update
            // requested from an already-running thread must not replay argv.
            self.codex_session_ui_seen = screen.contains("⏎ send")
                || screen.contains("? for shortcuts")
                || screen.contains("esc to interrupt");
            if !self.codex_session_ui_seen && !self.codex_update_prompt_seen {
                let picker_on_screen =
                    screen.contains("Update available") && screen.contains("Update now");
                // The picker and alternate-screen teardown can arrive in the same
                // PTY read, clearing vterm before we inspect it.
                let picker_in_buffer = !picker_on_screen
                    && (output.contains("\x1b[?1049l")
                        || output.contains("\x1b[?1047l")
                        || output.contains("\x1b[?47l")
                        || self.output_buffer.contains("Update now"))
                    && {
                        let plain = strip_ansi_escapes::strip_str(&self.output_buffer);
                        if plain.contains("⏎ send")
                            || plain.contains("? for shortcuts")
                            || plain.contains("esc to interrupt")
                        {
                            self.codex_session_ui_seen = true;
                            false
                        } else {
                            plain.contains("Update available") && plain.contains("Update now")
                        }
                    };
                self.codex_update_prompt_seen = picker_on_screen || picker_in_buffer;
                if self.codex_update_prompt_seen && !self.codex_update_ui_styled {
                    self.codex_update_ui_styled = picker_drawn_with_escapes(&self.output_buffer);
                }
            }
            if !self.codex_session_ui_seen {
                self.codex_update_started |= self.codex_update_prompt_seen
                    && self.output_buffer.contains("Updating Codex via `");
            }
        }

        // Extract and store the codex session ID (once per session). Lives in the
        // shared path so the post-exit drain captures an ID in the final chunk too.
        if crate::cli::is_codex_family(&self.cli)
            && self.codex_restart.is_none()
            && self.resumed.is_none()
            && !self.codex_session_isolated
            && !self.codex_session_found
        {
            // While the startup updater may be running (picker seen, no session UI yet),
            // package-manager text can carry UUIDs (request ids, temp paths): accept only
            // Codex's own labelled lines, so a skipped update still captures the session.
            let updater_phase = self.codex_update_prompt_seen && !self.codex_session_ui_seen;
            // A noninteractive run (`codex exec`, `review`, ...) prints arbitrary text, UUIDs
            // included: only Codex's own labelled lines may name its session there too.
            let labelled_only = updater_phase || !self.codex_startup_update_eligible;
            let found = if labelled_only {
                // Scan the previous chunk's small overlap plus this whole chunk: the
                // label and its UUID can arrive in separate PTY reads, and a large
                // chunk must not push an early `session id:` out of a fixed tail.
                let window = format!("{}{}", self.codex_label_overlap, output);
                let hit = labelled_codex_session_id(&window);
                let mut from = window.len().saturating_sub(128);
                while !window.is_char_boundary(from) {
                    from += 1;
                }
                self.codex_label_overlap = window[from..].to_string();
                hit
            } else {
                codex_sessions::extract_session_id(output)
            };
            if let Some(session_id) = found {
                (self.codex_session_store)(&self.cwd, &session_id);
                self.codex_session_found = true;
                debug!("Stored codex session ID: {}", session_id);
            }
        }

        // Keep raw output buffer size reasonable
        if self.output_buffer.len() > 100000 {
            if crate::cli::is_codex_family(&self.cli)
                && self.codex_startup_update_eligible
                && !self.codex_session_summary_seen
            {
                let plain = strip_ansi_escapes::strip_str(&self.output_buffer);
                self.codex_session_summary_seen = has_codex_session_summary(&plain);
            }
            debug!(
                "Output buffer truncated (was {} bytes)",
                self.output_buffer.len()
            );
            let split_at = find_char_boundary(&self.output_buffer, 50000);
            self.output_buffer = self.output_buffer.split_off(split_at);
        }
        true
    }

    pub fn completed_codex_startup_update(&self) -> bool {
        self.codex_update_completed
    }

    fn detect_codex_startup_update(&self) -> bool {
        // Only the interactive TUI (alternate screen, or an inline picker drawn with
        // terminal escapes) offers the startup updater; plain-text output can merely mention one.
        if !self.codex_startup_update_eligible
            || !(self.used_alt_screen || self.codex_update_ui_styled)
            || self.codex_session_ui_seen
            || !self.codex_update_started
            || self.codex_session_found
            || self.codex_session_summary_seen
        {
            return false;
        }
        let output = strip_ansi_escapes::strip_str(&self.output_buffer);
        // A thread that was already open reports its exit summary before
        // running the updater, including when it cannot be resumed.
        !has_codex_session_summary(&output)
            && output.trim_end().lines().last().is_some_and(|line| {
                line.trim() == "🎉 Update ran successfully! Please restart Codex."
            })
    }

    /// Handle live PTY output and respond to the agent.
    async fn handle_output(
        &mut self,
        output: &str,
        msg_ctx: &mut MessageContext,
        stdout_tx: &mpsc::Sender<String>,
    ) -> Result<()> {
        if !self.record_output(output, stdout_tx).await {
            if let Some(ref mut bridge) = self.ndjson_bridge {
                if let Some(bytes) = bridge.take_outbound_pty() {
                    if let Ok(mut w) = msg_ctx.writer.lock() {
                        let _ = w.write_all(&bytes);
                        let _ = w.flush();
                    }
                }
            }
            return Ok(());
        }

        // Write back any terminal query responses (DSR, DA) to child process.
        // Lock once and batch all responses to keep them atomic w.r.t. other writers.
        let responses = self.vterm.take_responses();
        if !responses.is_empty() {
            let mut w = msg_ctx
                .writer
                .lock()
                .map_err(|e| anyhow::anyhow!("Lock: {}", e))?;
            for response in responses {
                w.write_all(&response)?;
            }
            w.flush()?;
        }

        // Mark stdout received
        self.next_stdout.ready().await;

        // Only ping activity if there's visible content (not just ANSI codes)
        // This prevents cursor control sequences from resetting the idle timer
        let stripped = strip_ansi_escapes::strip_str(output);
        if !stripped.trim().is_empty() {
            self.idle_waiter.ping();
            // Output resumed → a panic-Esc unstuck the stream. Disarm so the next
            // gesture starts fresh at Esc rather than jumping to force-restart.
            self.panic_esc_sent_at = None;
        }

        // Check patterns. A chatty TUI (codex repaints in hundreds of tiny
        // frames) would otherwise render the whole screen and run every regex
        // per chunk. Within PATTERN_CHECK_MIN_GAP of the last check, defer
        // instead: clearing the checked-hash makes the 50ms heartbeat re-run it.
        let now = Instant::now();
        if self
            .last_output_check_at
            .is_some_and(|t| now.duration_since(t) < PATTERN_CHECK_MIN_GAP)
        {
            self.last_checked_screen_hash = None;
        } else {
            self.last_output_check_at = Some(now);
            self.check_patterns(msg_ctx).await?;
        }

        Ok(())
    }

    /// Heartbeat pattern check (for cursor-based rendering)
    /// No-output watchdog: recover a silently-stalled API stream.
    ///
    /// A live CLI keeps repainting its spinner timer (visible output, so
    /// `idle_waiter` pings ~every second) while it works. If a `working` spinner
    /// is on screen yet no visible output has arrived for `stall_timeout_secs`,
    /// the stream `await` never resolved — the classic silent stall that prints
    /// no error, so the printed-error auto-retry never fires. Recovery escalates:
    ///   1. send Esc to cancel the in-flight request (armed once per stall);
    ///   2. if output still hasn't resumed `STALL_ESC_GRACE_SECS` later, raise
    ///      `stall_force_restart` so the run exits non-zero and a `--robust`
    ///      parent restarts the CLI with its `--continue` restore args.
    /// Clears its arming the instant real output resumes (idle drops below the
    /// threshold) or the spinner leaves the screen.
    async fn stall_watchdog_check(&mut self, msg_ctx: &mut MessageContext) -> Result<()> {
        let timeout = self.cli_config.stall_timeout_secs;
        let screen = self.vterm.contents();
        let working = self.cli_config.working.iter().any(|p| p.is_match(&screen));
        let idle_secs = self.idle_waiter.idle_time_ms() / 1000;
        let esc_elapsed = self.stall_esc_sent_at.map(|t| t.elapsed().as_secs());
        // Wedge detector (see is_wedged): a frozen state that repaints no
        // `working` marker. The extra ready/needs-input screen scans only run
        // once the cheap conditions (enabled, spinner absent, long silence)
        // already hold — never on a routine 50ms heartbeat.
        let wedge_timeout = self.cli_config.wedge_timeout_secs;
        let wedged = wedge_timeout > 0 && !working && idle_secs >= wedge_timeout && {
            let ready = self.cli_config.ready.iter().any(|p| p.is_match(&screen));
            let needs_input = self
                .cli_config
                .needs_input
                .iter()
                .any(|p| p.is_match(&screen));
            is_wedged(wedge_timeout, working, ready, needs_input, idle_secs)
        };
        let action = if wedged {
            // Reuse the stall ladder: `working: true` here just means "tripped".
            decide_stall_action(
                wedge_timeout,
                true,
                idle_secs,
                esc_elapsed,
                STALL_ESC_GRACE_SECS,
            )
        } else {
            decide_stall_action(
                timeout,
                working,
                idle_secs,
                esc_elapsed,
                STALL_ESC_GRACE_SECS,
            )
        };
        let cause = if wedged {
            "no ready prompt, no spinner, no menu"
        } else {
            "working spinner frozen"
        };
        // Any non-Clear action means the "working" spinner is frozen → feed the
        // unified stuck flag. The stuck/recovered webhook is now emitted centrally
        // by update_unresponsive() (this used to fire its own "STUCK" notify); the
        // match below is purely the recovery escalation (Esc → force-restart).
        self.watchdog_stalled = action != StallAction::Clear;
        match action {
            StallAction::Clear => {
                // Healthy, idle-at-prompt, or recovered after an Esc: disarm.
                self.stall_esc_sent_at = None;
            }
            StallAction::SendEsc => {
                warn!(
                    "No-output watchdog: {} with no visible output for {}s (>= {}s) — \
                     stream looks stalled, sending Esc to cancel",
                    cause,
                    idle_secs,
                    if wedged { wedge_timeout } else { timeout }
                );
                // Esc cancels claude's in-flight request; harmless to other CLIs.
                // Use send_esc (NOT send_text) so we don't ping the idle timer —
                // the watchdog needs idle to keep growing to escalate if Esc
                // fails to recover the stream.
                send_esc(&msg_ctx.writer)?;
                self.stall_esc_sent_at = Some(Instant::now());
            }
            StallAction::Wait => {}
            StallAction::ForceRestart => {
                warn!(
                    "No-output watchdog ({}): Esc did not recover the stream after {}s — \
                     forcing restart (a --robust run resumes with --continue)",
                    cause, STALL_ESC_GRACE_SECS
                );
                self.stall_force_restart = true;
            }
        }
        self.update_unresponsive();
        Ok(())
    }

    async fn heartbeat_check(&mut self, msg_ctx: &mut MessageContext) -> Result<()> {
        // Terminal query responses (DSR, DA) are now handled automatically
        // by VTermProxy in handle_output() via vt100 callbacks.

        // No-output watchdog: catch a silently-stalled stream the printed-error
        // auto-retry below can never see (a stall prints nothing).
        self.stall_watchdog_check(msg_ctx).await?;

        // Fullscreen transcript scrolled up while idle: a pending prompt may be
        // off screen (unseen by the human and by our own pattern matching).
        self.scroll_bottom_check(msg_ctx)?;

        // Drive the auto-retry backoff timer. Runs every heartbeat (independent of
        // screen changes) so the delayed "retry" still fires while the agent sits
        // idle on an error banner producing no new output. Arming/reset happens in
        // check_patterns(); here we only fire the scheduled send.
        if let Some(next_at) = self.auto_retry_next_at {
            let now = Instant::now();
            // Give up after the outage window (usage limit resets ~5h; allow 8h).
            if self
                .auto_retry_started_at
                .is_some_and(|s| s.elapsed().as_secs() >= RETRY_GIVE_UP_SECS)
            {
                warn!(
                    "Auto-retry: giving up after {}h with no recovery",
                    RETRY_GIVE_UP_SECS / 3600
                );
                self.auto_retry_next_at = None;
                self.auto_retry_started_at = None;
                self.auto_retry_streak = 0;
            } else if now >= next_at {
                // Re-render the screen to confirm the agent is idle at a prompt —
                // never type "retry" while it's busy (e.g. the CLI's own retry) —
                // and require a few quiet seconds on top of the backoff delay, so
                // a scheduled retry doesn't collide with a line the user is
                // actively typing (see RETRY_MIN_IDLE_MS).
                let screen = self.vterm.contents();
                let working = self.cli_config.working.iter().any(|p| p.is_match(&screen));
                let ready = self.cli_config.ready.iter().any(|p| p.is_match(&screen));
                let idle_ms = self.idle_waiter.idle_time_ms();
                if self.auto_response_excluded(&screen)
                    || !should_fire_retry(working, ready, idle_ms, RETRY_MIN_IDLE_MS)
                    || !crate::usage_monitor::retry_allowed(
                        &self.cwd,
                        &self.cli,
                        self.last_stdin_at
                            .map_or(u64::MAX, |at| at.elapsed().as_millis() as u64),
                    )
                {
                    self.auto_retry_next_at = Some(now + Duration::from_millis(500));
                } else {
                    self.auto_retry_streak = self.auto_retry_streak.saturating_add(1);
                    // Self-schedule the next retry with escalated backoff. Leaving
                    // this None and re-arming from check_patterns would tight-loop
                    // while the error banner stays on screen. check_patterns resets
                    // the streak (cancelling this) once the agent recovers.
                    let next = retry_backoff_secs(self.auto_retry_streak);
                    let reason = self.auto_retry_reason.unwrap_or(RETRY_REASON_FALLBACK);
                    let since = self
                        .auto_retry_started_at
                        .map(|t| t.elapsed().as_secs())
                        .unwrap_or(0);
                    let line = build_retry_message(self.auto_retry_streak, reason, since, next);
                    warn!(
                        "Auto-retry: typing retry nudge (attempt {}, reason: {})",
                        self.auto_retry_streak, reason
                    );
                    self.do_send_retry(msg_ctx, &line)?;
                    self.record_auto_retry_inbox(reason, self.auto_retry_streak, next);
                    self.auto_retry_next_at = Some(now + Duration::from_secs(next));
                }
            }
        }

        if self.cli_config.quota_wait && self.quota.wait.is_some() {
            self.quota_wait_tick(msg_ctx)?;
        }

        // A typingRespond key that changed nothing on screen was lost — e.g. the
        // trust dialog's Down sent before the dialog listened for input. The
        // one-shot suppression would otherwise park the session on that screen
        // forever (the idle rescan only covers `enter`). Re-arm it, bounded.
        if let Some(sent_at) = self.typing_sent_at {
            let now_hash = hash_str(&self.vterm.contents());
            if Some(now_hash) != self.typing_screen_hash {
                self.typing_sent_at = None; // the key took effect
            } else if sent_at.elapsed().as_millis() as u64 >= TYPING_RESPOND_RETRY_MS
                && self.typing_resends < TYPING_RESPOND_MAX_RESENDS
            {
                self.typing_resends += 1;
                debug!(
                    "typingRespond had no visible effect, resending ({}/{})",
                    self.typing_resends, TYPING_RESPOND_MAX_RESENDS
                );
                self.typing_sent_at = None;
                self.last_action_screen_hash = None;
                self.last_checked_screen_hash = None;
            }
        }

        // Check patterns on heartbeat: always for no-EOL CLIs, and once after a
        // pending-Enter cycle ended (end_pending_enter cleared the checked-hash),
        // since a static dialog may emit no output to trigger the usual path.
        if self.cli_config.no_eol || self.last_checked_screen_hash.is_none() {
            self.check_patterns(msg_ctx).await?;
        }

        self.scan_idle_enter(self.idle_waiter.idle_time_ms());

        // Handle pending Enter with idle wait and retry logic
        if self.pending_enter {
            let idle_time = self.idle_waiter.idle_time_ms();
            let now = Instant::now();
            debug!(
                "Pending enter: idle_time={}ms, enter_sent={}",
                idle_time,
                self.enter_sent_at.is_some()
            );

            // Never press Enter on a screen that no longer shows what we
            // scheduled it for. Claude's trust dialog re-mounts with the cursor
            // on "No, exit": an Enter there quits the CLI. Drop the cycle and
            // let check_patterns handle the screen as it is now.
            let due = match self.enter_sent_at {
                None => idle_time >= ENTER_IDLE_WAIT_MS,
                // A retry fires only while the last Enter got no response.
                Some(sent) => {
                    let since = now.duration_since(sent).as_millis() as u64;
                    !self.screen_changed_since_enter()
                        && ((self.enter_retry_count == 0 && since >= ENTER_RETRY_1_MS)
                            || (self.enter_retry_count == 1 && since >= ENTER_RETRY_2_MS))
                }
            };
            if due && !self.enter_target_on_screen() {
                debug!("Enter target left the screen before Enter was sent; dropping it");
                self.end_pending_enter();
                return Ok(());
            }

            // Check if we should send Enter (first time - wait for idle)
            if self.enter_sent_at.is_none() {
                if idle_time >= ENTER_IDLE_WAIT_MS {
                    debug!("Sending Enter after {}ms idle", idle_time);
                    self.do_send_enter(msg_ctx)?;
                    self.enter_sent_at = Some(now);
                    self.next_stdout.unready().await;
                }
            } else if let Some(sent_at) = self.enter_sent_at {
                // Did the Enter land? Judged by the rendered screen, not by
                // bytes arriving: a title-only OSC tick is not an answer.
                if self.screen_changed_since_enter() {
                    // Got response, clear pending state
                    debug!("Got response after Enter, clearing pending state");
                    self.end_pending_enter();
                } else {
                    // No response yet, check for retry
                    let elapsed_since_send = now.duration_since(sent_at).as_millis() as u64;

                    if self.enter_retry_count == 0 && elapsed_since_send >= ENTER_RETRY_1_MS {
                        debug!(
                            "Retry 1: Sending Enter again after {}ms",
                            elapsed_since_send
                        );
                        self.do_send_enter(msg_ctx)?;
                        self.enter_retry_count = 1;
                        self.enter_sent_at = Some(now);
                    } else if self.enter_retry_count == 1 && elapsed_since_send >= ENTER_RETRY_2_MS
                    {
                        debug!(
                            "Retry 2: Sending Enter again after {}ms",
                            elapsed_since_send
                        );
                        self.do_send_enter(msg_ctx)?;
                        // After second retry, just keep waiting
                        self.end_pending_enter();
                        // Still unanswered on an unchanged screen: keep the
                        // per-heartbeat check quiet (no Enter spam), but lift the
                        // one-shot suppression so the 60s idle scan presses again.
                        // Without this the prompt is never retried at all.
                        self.last_checked_screen_hash = Some(hash_str(&self.vterm.contents()));
                        self.last_action_screen_hash = None;
                    }
                }
            }
        }

        Ok(())
    }

    /// End a pending-Enter cycle (answered, or retries exhausted) and make the
    /// CURRENT screen eligible for a full pattern check again.
    ///
    /// While `pending_enter` is set, `check_patterns` records the screen it saw
    /// but its enter branch does nothing — so if the cycle ends without the
    /// screen changing, the short-circuit on `last_checked_screen_hash` means
    /// that screen is never re-examined and a still-matching enter pattern can
    /// only be rescued by the 60s idle scan. Observed on Claude's trust dialog:
    /// the CLI re-mounted the dialog (cursor back to "No") right as our Enter
    /// landed, a second typingRespond Down moved it to "Yes" again, and the
    /// redraw from that Down counted as the "response" to the swallowed Enter —
    /// leaving "❯ Yes, I trust this folder" on screen, unchecked, for a minute.
    fn end_pending_enter(&mut self) {
        self.pending_enter = false;
        self.pending_enter_pattern = None;
        self.pending_enter_detected_at = None;
        self.enter_sent_at = None;
        self.enter_retry_count = 0;
        self.enter_sent_screen_hash = None;
        self.last_checked_screen_hash = None;
    }

    /// Whether the rendered screen differs from the one the last Enter was sent on.
    fn screen_changed_since_enter(&self) -> bool {
        self.enter_sent_screen_hash != Some(hash_str(&self.vterm.contents()))
    }

    /// Recover enter prompts missed by the regular pass after prolonged idle.
    fn scan_idle_enter(&mut self, idle_ms: u64) {
        if !self.auto_yes_enabled || self.pending_enter || idle_ms < IDLE_SCAN_INTERVAL_MS {
            return;
        }
        if self
            .last_idle_scan_at
            .is_some_and(|last| last.elapsed().as_millis() < IDLE_SCAN_INTERVAL_MS.into())
        {
            return;
        }
        self.last_idle_scan_at = Some(Instant::now());

        let buffer = self.vterm.contents();
        let buffer_hash = hash_str(&buffer);
        if self.last_action_screen_hash == Some(buffer_hash) {
            return;
        }

        // A later identical prompt can be handled again after intervening output.
        self.last_action_screen_hash = None;
        if self.auto_response_excluded(&buffer) {
            return;
        }
        for (idx, pattern) in self.cli_config.enter.iter().enumerate() {
            if pattern.is_match(&buffer) {
                debug!("Idle scan: enter pattern matched after {}ms idle", idle_ms);
                self.pending_enter = true;
                self.pending_enter_pattern = Some(idx);
                self.pending_enter_detected_at = Some(Instant::now());
                self.enter_sent_at = None;
                self.enter_retry_count = 0;
                self.last_action_screen_hash = Some(buffer_hash);
                break;
            }
        }
    }

    /// Whether the current screen still shows the prompt that scheduled the
    /// pending Enter (the same `enter` pattern, and nothing in `enterExclude`).
    fn enter_target_on_screen(&self) -> bool {
        let screen = self.vterm.contents();
        let target = self
            .pending_enter_pattern
            .and_then(|i| self.cli_config.enter.get(i));
        !self.auto_response_excluded(&screen) && target.is_some_and(|p| p.is_match(&screen))
    }

    fn auto_response_excluded(&self, screen: &str) -> bool {
        self.cli_config
            .enter_exclude
            .iter()
            .any(|p| p.is_match(screen))
    }

    /// Actually send the Enter key
    fn do_send_enter(&mut self, msg_ctx: &MessageContext) -> Result<()> {
        {
            let mut writer = msg_ctx
                .writer
                .lock()
                .map_err(|e| anyhow::anyhow!("Lock: {}", e))?;
            writer.write_all(b"\r")?;
            writer.flush()?;
        }
        self.enter_sent_screen_hash = Some(hash_str(&self.vterm.contents()));
        self.idle_waiter.ping();
        self.mark_stdin_sent();
        Ok(())
    }

    /// Type "retry" + Enter — the auto-retry response to a recoverable API error.
    fn do_send_retry(&mut self, msg_ctx: &MessageContext, line: &str) -> Result<()> {
        {
            let mut writer = msg_ctx
                .writer
                .lock()
                .map_err(|e| anyhow::anyhow!("Lock: {}", e))?;
            writer.write_all(line.as_bytes())?;
            writer.write_all(b"\r")?;
            writer.flush()?;
        }
        self.idle_waiter.ping();
        self.mark_stdin_sent();
        Ok(())
    }

    /// Perform what the quota tracker asks for on this heartbeat.
    fn quota_wait_tick(&mut self, msg_ctx: &MessageContext) -> Result<()> {
        use crate::quota_wait::QuotaAction;
        let screen = self.vterm.contents();
        let working = self.cli_config.working.iter().any(|p| p.is_match(&screen));
        let ready = self.cli_config.ready.iter().any(|p| p.is_match(&screen))
            && !self
                .cli_config
                .needs_input
                .iter()
                .any(|p| p.is_match(&screen));
        // Starting a command needs both input and output to be quiet. Once
        // /usage is typed, only keyboard activity should postpone its Enter:
        // an idle TUI may keep repainting the prompt and resetting output idle.
        // Keep the same keyboard debounce and prompt/working/menu guards.
        let idle_ms = if self
            .quota
            .wait
            .as_ref()
            .is_some_and(|w| matches!(w.usage, crate::quota_wait::UsagePhase::Typed(_)))
        {
            self.last_stdin_at
                .map_or(0, |at| at.elapsed().as_millis() as u64)
        } else {
            self.idle_waiter.idle_time_ms()
        };
        let at_prompt = should_fire_retry(working, ready, idle_ms, RETRY_MIN_IDLE_MS);
        match self.quota.on_tick(Instant::now(), at_prompt) {
            QuotaAction::None => {}
            QuotaAction::TypeUsage => self.quota_write(msg_ctx, b"/usage")?,
            QuotaAction::EnterUsage => self.quota_write(msg_ctx, b"\r")?,
            QuotaAction::CloseUsage => send_esc(&msg_ctx.writer)?,
            QuotaAction::Notify(line) => self.notify_quota_sender(&line),
            QuotaAction::Resend(bytes) => {
                warn!("Quota wait: resending the interrupted input");
                self.quota_write(msg_ctx, &bytes)?;
            }
            QuotaAction::Recovered => {
                info!("Quota wait: the resend went through, wait over");
                self.publish_quota_wait();
            }
        }
        Ok(())
    }

    fn quota_write(&mut self, msg_ctx: &MessageContext, bytes: &[u8]) -> Result<()> {
        {
            let mut w = msg_ctx
                .writer
                .lock()
                .map_err(|e| anyhow::anyhow!("Lock: {}", e))?;
            w.write_all(bytes)?;
            w.flush()?;
        }
        self.idle_waiter.ping();
        self.mark_stdin_sent();
        Ok(())
    }

    /// Open the `ay on-idle` socket. None (and only that command stops working)
    /// when this CLI is not supported, the agent has no identity to check
    /// requests against, or the socket cannot be created.
    #[cfg(unix)]
    fn listen_idle_hooks(
        &self,
    ) -> Option<(
        crate::idle_hooks::Listener,
        mpsc::Receiver<crate::idle_hooks::Call>,
    )> {
        if !crate::idle_hooks::supported(&self.cli) || self.agent_id.is_none() {
            return None;
        }
        let dir = crate::log_files::global_dir()?.join("idle");
        crate::idle_hooks::listen(&dir, std::process::id())
            .map_err(|e| warn!("`ay on-idle` is unavailable: {}", e))
            .ok()
    }

    /// The rendered screen as the idle messages need to see it.
    fn idle_view(&self) -> crate::idle_hooks::View {
        let screen = self.vterm.contents();
        let any = |patterns: &[regex::Regex]| patterns.iter().any(|p| p.is_match(&screen));
        let config = &self.cli_config;
        let menu = self.subagent_approval.visible
            || any(&config.needs_input)
            || any(&config.enter_exclude)
            || config.typing_respond.values().any(|p| any(p))
            // opencode's permission dialogs are only listed as auto-answered.
            || (self.cli == "opencode" && any(&config.enter));
        crate::idle_hooks::View::read(
            &self.cli,
            &self.vterm.typed_rows(self.cli == "agy"),
            any(&config.working),
            menu,
            any(&config.scrolled_up),
        )
    }

    /// Something the wrapper itself has going on with this prompt comes first:
    /// a retry, a quota wait, a dialog it is answering, a restart.
    async fn idle_hooks_blocked(&self) -> bool {
        !self.auto_yes_enabled || self.prompt_blocked().await
    }

    async fn switch_prompt_ready(&self) -> bool {
        let view = self.idle_view();
        !self.prompt_blocked().await
            && !view.working
            && !view.menu
            && view.clear
            && matches!(view.composer, crate::idle_hooks::Composer::Empty)
            && self.stdin_line_buffer.is_empty()
    }

    async fn prompt_blocked(&self) -> bool {
        !self.stdin_ready.is_ready().await
            || self.ndjson_bridge.is_some()
            || self.auto_retry_next_at.is_some()
            || self.quota.wait.is_some()
            || self
                .restored_quota_wait_until_ms
                .is_some_and(|until| until > chrono::Utc::now().timestamp_millis())
            || self.pending_enter
            || self.typing_sent_at.is_some()
            || self.codex_restart.is_some()
            || self.stall_force_restart
            || self.unresponsive
            || !self.queued_input.is_empty()
    }

    /// One heartbeat for the `ay on-idle` messages (idle_hooks.rs): follow the
    /// end of work, type a message that is due, see it land, press Enter.
    /// `compaction` is false while a `/compact` is not worth starting.
    async fn idle_hooks_tick(
        &mut self,
        msg_ctx: &MessageContext,
        compaction: bool,
        now: Instant,
    ) -> Result<()> {
        use crate::idle_hooks::Step;
        if !self.idle_hooks.wants_tick(now) {
            return Ok(());
        }
        let view = self.idle_view();
        if self.idle_hooks.delivering() {
            let work = self.idle_hooks.delivering_work();
            let name = self.idle_hooks.delivery_name().to_string();
            match self.idle_hooks.step(&view, now) {
                Step::Wait => {}
                Step::Enter => self.idle_hooks_write(msg_ctx, b"\r", work)?,
                Step::Done => info!("on-idle: sent {:?}", name),
                Step::Abandon { reason, clear } => {
                    warn!("on-idle: gave up on {:?}: {}", name, reason);
                    if clear {
                        // Ctrl+U: the box was empty before we typed into it.
                        self.idle_hooks_write(msg_ctx, b"\x15", false)?;
                    }
                }
            }
            return Ok(());
        }
        self.idle_hooks.observe(&view, now);
        let Some(index) = self.idle_hooks.ready(&view, compaction, now) else {
            return Ok(());
        };
        if self.idle_hooks_blocked().await {
            return Ok(());
        }
        // The same lock `ay send` holds from its look at the input box to its
        // Enter. Messages it has parked go first.
        let lock = if cfg!(test) {
            Some(crate::cli_control::IpcLock::none())
        } else if crate::cli_control::has_parked_messages(self.pid) {
            None
        } else {
            crate::cli_control::try_ipc_lock(self.pid)
        };
        let Some(lock) = lock else {
            return Ok(());
        };
        let idle_ms = self.idle_waiter.idle_time_ms();
        let bytes = self.idle_hooks.begin(index, lock, idle_ms, now);
        let work = self.idle_hooks.delivering_work();
        info!("on-idle: typing {:?}", self.idle_hooks.delivery_name());
        self.idle_hooks_write(msg_ctx, &bytes, work)
    }

    /// Write `activity/<pid>.turn` when the turn starts or ends, for `ay status`
    /// (`--wait-idle` above all). Change-gated: steady state writes nothing.
    ///
    /// Right after start-up the CLI's first prompt is not the end of a turn: a
    /// prompt given on its command line has not shown its busy marker yet. So
    /// until a turn was seen, or for as long as a submission may take to show
    /// one, this says "working" and readers fall back to the log's quiet time.
    fn publish_turn(&mut self) {
        if !crate::idle_hooks::tracks_turns(&self.cli) || cfg!(test) {
            return;
        }
        let now = Instant::now();
        let idle = self.idle_hooks.idle_since().filter(|_| {
            self.idle_hooks.seen_work()
                || self.start_time.elapsed() >= crate::idle_hooks::ASSUME_WORKING
        });
        if self.turn_published == Some(idle) {
            return;
        }
        let unix_now = chrono::Utc::now().timestamp_millis().max(0) as u64;
        let unix = |at: Instant| {
            unix_now.saturating_sub(now.saturating_duration_since(at).as_millis() as u64)
        };
        if let (Some(Some(start)), None) = (self.turn_published, idle) {
            self.turn_last_idle = Some((unix(start), unix_now));
        }
        let state = crate::fifo::TurnState {
            idle: idle.is_some(),
            since_ms: idle.map_or(unix_now, unix),
            last_idle: self.turn_last_idle,
        };
        crate::fifo::write_turn_state(self.pid, self.agent_id.as_deref(), &state);
        self.turn_published = Some(idle);
    }

    /// `work`: this starts a turn, so it is activity like any other input.
    /// Maintenance must not look like that (see `exit_idle_ms`).
    fn idle_hooks_write(
        &mut self,
        msg_ctx: &MessageContext,
        bytes: &[u8],
        work: bool,
    ) -> Result<()> {
        {
            let mut w = msg_ctx
                .writer
                .lock()
                .map_err(|e| anyhow::anyhow!("Lock: {}", e))?;
            w.write_all(bytes)?;
            w.flush()?;
        }
        if work {
            if self.cli_config.quota_wait {
                self.quota.on_input(bytes, Instant::now());
            }
            if !cfg!(test) {
                crate::fifo::touch_input_activity(self.pid);
            }
            self.idle_waiter.ping();
            self.mark_stdin_sent();
        }
        Ok(())
    }

    /// Mirror the tracker's wait into this agent's pid record (`ay ls`).
    fn publish_quota_wait(&self) {
        let rec = self
            .quota
            .wait
            .as_ref()
            .map(|w| crate::pid_store::QuotaWaitRecord {
                until: w.reset_unix_ms,
                next_at: w.next_unix_ms,
                attempt: w.attempt,
            });
        crate::pid_store::PidStore::new().set_quota_wait(self.pid, rec);
    }

    /// Tell the agent that handed out the task when to expect this one back:
    /// a detached `ay send` to the latest envelope's reply address, sent as
    /// this agent (AGENT_YES_PID = our wrapper pid). Best-effort.
    fn notify_quota_sender(&mut self, line: &str) {
        let Some(to) = self.quota.reply_to.clone() else {
            info!("Quota wait: no reply address seen, nobody to tell");
            return;
        };
        info!("Quota wait: telling {} — {}", to, line);
        self.quota_notices.push((to.clone(), line.to_string()));
        if cfg!(test) {
            return;
        }
        let launcher = std::env::var("AGENT_YES_JS_CLI")
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "ay".to_string());
        // Never one that the project has put on PATH.
        let path = std::env::var_os("PATH").unwrap_or_default();
        let mut cmd = std::process::Command::new(&launcher);
        let spawned = agent_yes::own_env::self_env(cmd.current_dir(&self.cwd))
            .env("PATH", agent_yes::own_env::own_path(&path))
            .args(["send", &to, line])
            .env("AGENT_YES_PID", std::process::id().to_string())
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
        match spawned {
            // Reap it off-thread so it never lingers as a zombie.
            Ok(mut child) => {
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
            }
            Err(e) => warn!("Quota wait: could not run `{} send`: {}", launcher, e),
        }
    }

    /// Best-effort structured record of the nudge into this agent's own
    /// `<cwd>/.agent-yes/inbox.jsonl` (schema mirrors ts/messageLog.ts
    /// MessageRecord, kind "auto-retry"), so `ay msgs` / the console can show
    /// why and how often an agent got poked. Never fails or blocks the send;
    /// compaction is left to the TS appenders (these entries are rare —
    /// bounded by the backoff ladder and the 8h give-up window).
    fn record_auto_retry_inbox(&self, reason: &str, attempt: u32, next_backoff_secs: u64) {
        let dir = std::path::Path::new(&self.cwd).join(".agent-yes");
        if std::fs::create_dir_all(&dir).is_err() {
            return;
        }
        let at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let record = serde_json::json!({
            "at": at,
            "from": serde_json::Value::Null,
            "to": { "pid": std::process::id(), "cli": self.cli, "cwd": self.cwd },
            "kind": "auto-retry",
            "body": format!(
                "{} (attempt {}, next backoff {})",
                reason,
                attempt,
                fmt_dur_secs(next_backoff_secs)
            ),
            "wrapped": false,
        });
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("inbox.jsonl"))
        {
            use std::io::Write as _;
            let _ = writeln!(f, "{}", record);
        }
    }

    /// Stamp the last-stdin time — marks a "poke" whose response (any PTY
    /// output) the liveness check waits for. Reset by output advancing
    /// `last_output_at` past this instant. See check_responsiveness.
    fn mark_stdin_sent(&mut self) {
        self.last_stdin_at = Some(Instant::now());
    }

    /// Poke-based liveness detector: the agent looks stuck when we sent a poke
    /// (`last_stdin_at`) that no PTY output has answered
    /// (`last_output_at < last_stdin_at`) for at least the configured window.
    /// Updates this detector's sub-state and republishes the unified flag. No-op
    /// when the timeout is 0 (this detector disabled for the CLI) — the other
    /// detector can still publish.
    /// Publish the latest captured terminal title to the pid store. Change-
    /// gated AND rate-limited: registry writes take the cross-runtime lock and
    /// rewrite the file, while claude retitles every few seconds — steady state
    /// must cost zero writes, and a burst of retitles collapses to one write
    /// per window (the tick loop calls this again, so the final title always
    /// lands within the window).
    fn maybe_flush_title(&mut self) {
        const TITLE_WRITE_MIN_MS: u64 = 2_000;
        let Some(latest) = self.latest_title.clone() else {
            return;
        };
        if self.written_title.as_deref() == Some(latest.as_str()) {
            return;
        }
        if let Some(at) = self.title_written_at {
            if at.elapsed().as_millis() < TITLE_WRITE_MIN_MS as u128 {
                return;
            }
        }
        crate::pid_store::PidStore::new().update_title(self.pid, &latest);
        self.written_title = Some(latest);
        self.title_written_at = Some(Instant::now());
    }

    fn check_responsiveness(&mut self) {
        let timeout_ms = self.cli_config.unresponsive_timeout_ms;
        if timeout_ms == 0 {
            return;
        }
        self.poke_unresponsive = is_stalled(
            self.last_stdin_at,
            self.last_output_at,
            Instant::now(),
            Duration::from_millis(timeout_ms),
        );
        self.update_unresponsive();
    }

    /// Publish the unified `unresponsive` liveness flag — the agent is stuck when
    /// EITHER detector trips: the post-stdin responsiveness check
    /// (`poke_unresponsive`) or the no-output stall watchdog (`watchdog_stalled`,
    /// the same frozen-spinner condition that drives Esc/force-restart recovery).
    /// Edge-triggered: writes the pid_store flag + fires the webhook only on a
    /// true change, so a stuck agent notifies once and recovery notifies once,
    /// regardless of which detector caused the transition.
    fn update_unresponsive(&mut self) {
        let stuck = is_stuck(self.poke_unresponsive, self.watchdog_stalled);
        if stuck == self.unresponsive {
            return;
        }
        self.unresponsive = stuck;
        crate::pid_store::PidStore::new().set_unresponsive(self.pid, stuck);
        if stuck {
            warn!("Agent unresponsive: no PTY output while expecting it");
            crate::webhook::notify("UNRESPONSIVE", "no output — agent looks stuck", &self.cwd);
        } else {
            info!("Agent responsive again after a stall");
            crate::webhook::notify("RUNNING", "responsive again", &self.cwd);
        }
    }

    /// Bring a scrolled-up fullscreen transcript back to the bottom. claude's
    /// fullscreen mode can be scrolled (wheel / PgUp) away from the live end,
    /// hiding a yes/no menu that appears meanwhile. When the screen shows the
    /// CLI's `scrolledUp` marker and nothing has happened for
    /// AGENT_YES_SCROLL_BOTTOM_IDLE_SECS (default 300, 0 disables), send Ctrl+End
    /// once. CLIs without a `scrolledUp` marker are never touched.
    fn scroll_bottom_check(&mut self, msg_ctx: &MessageContext) -> Result<()> {
        if self.cli_config.scrolled_up.is_empty() {
            return Ok(());
        }
        let limit = scroll_bottom_idle_secs();
        if limit == 0 {
            return Ok(());
        }
        if self
            .scroll_bottom_checked_at
            .is_some_and(|t| t.elapsed() < SCROLL_BOTTOM_SCAN_EVERY)
        {
            return Ok(());
        }
        self.scroll_bottom_checked_at = Some(Instant::now());
        let screen = self.vterm.contents();
        let scrolled_up = self
            .cli_config
            .scrolled_up
            .iter()
            .any(|p| p.is_match(&screen));
        let hash = hash_str(&screen);
        // Dedupe only applies to one uninterrupted scrolled-up episode.
        self.scroll_bottom_sent_hash =
            retain_scroll_bottom_sent(scrolled_up, self.scroll_bottom_sent_hash);
        if !should_scroll_bottom(
            scrolled_up,
            self.idle_waiter.idle_time_ms(),
            limit * 1000,
            hash,
            self.scroll_bottom_sent_hash,
        ) {
            return Ok(());
        }
        info!("Transcript scrolled up while idle; sending Ctrl+End to show the latest screen");
        {
            let mut writer = msg_ctx
                .writer
                .lock()
                .map_err(|e| anyhow::anyhow!("Lock: {}", e))?;
            writer.write_all(CTRL_END)?;
            writer.flush()?;
        }
        // Not an idle_waiter ping: this is housekeeping, not activity, and must
        // not reset the idle clocks other checks (auto-retry, exit-on-idle) use.
        self.scroll_bottom_sent_hash = Some(hash);
        Ok(())
    }

    async fn toggle_auto_yes(&mut self) {
        self.auto_yes_enabled = !self.auto_yes_enabled;
        if self.auto_yes_enabled {
            eprintln!("\r\n[auto-yes: ON]\r");
        } else {
            eprintln!("\r\n[auto-yes: OFF]\r");
            self.stdin_ready.ready().await;
        }
    }

    /// Check patterns and respond accordingly
    async fn check_patterns(&mut self, msg_ctx: &mut MessageContext) -> Result<()> {
        // Use vterm rendered screen for pattern matching (correctly handles cursor movement, clearing, etc.)
        let buffer = self.vterm.contents();
        let blocked = self
            .cli_config
            .needs_input
            .iter()
            .any(|rx| rx.is_match(&buffer));
        self.menu_on_screen = blocked;
        let excluded = self.auto_response_excluded(&buffer);
        let approval = if self.cli == "agy" {
            self.subagent_approval
                .next(&buffer, self.auto_yes_enabled, blocked)
        } else {
            None
        };
        let queued = self.queued_immediate.next(
            &self.cli,
            &buffer,
            self.auto_yes_enabled,
            blocked || excluded || (self.cli == "agy" && self.subagent_approval.visible),
        );
        if let Some(shortcut) = approval.or(queued) {
            {
                let mut writer = msg_ctx
                    .writer
                    .lock()
                    .map_err(|e| anyhow::anyhow!("Lock: {e}"))?;
                writer.write_all(shortcut)?;
                writer.flush()?;
            }
            self.idle_waiter.ping();
            self.mark_stdin_sent();
        }

        // Short-circuit if screen contents are byte-identical to the last
        // check. Sticky state (is_fatal, ready, pending_enter) cannot transition
        // without a screen change, and one-shot patterns are already suppressed
        // via last_action_screen_hash, so re-running all regexes is pure waste.
        let buffer_hash = hash_str(&buffer);
        if self.last_checked_screen_hash == Some(buffer_hash) {
            return Ok(());
        }
        self.last_checked_screen_hash = Some(buffer_hash);

        if self.cli_config.quota_wait {
            use crate::quota_wait::ScreenEvent;
            let now_ms = chrono::Utc::now().timestamp_millis();
            match self.quota.on_screen(&buffer, Instant::now(), now_ms) {
                ScreenEvent::None => {}
                ScreenEvent::Started => {
                    let w = self.quota.wait.as_ref();
                    warn!(
                        "Quota wait: cap hit, expected back at {} — resending with backoff",
                        w.map(|w| crate::quota_wait::local_hhmm(w.reset_unix_ms))
                            .unwrap_or_default()
                    );
                    self.publish_quota_wait();
                }
                ScreenEvent::Failed => {
                    let w = self.quota.wait.as_ref();
                    warn!(
                        "Quota wait: resend hit the cap again (attempt {})",
                        w.map(|w| w.attempt).unwrap_or(0)
                    );
                    self.publish_quota_wait();
                }
                ScreenEvent::UsageRead => {
                    self.publish_quota_wait();
                    if let Some(wait) = self.quota.wait.as_ref() {
                        crate::usage_monitor::cache_agy(&self.cwd, self.pid, &wait.limits);
                    }
                }
            }
        }

        // Auto-retry on recoverable API errors (overload / rate-limit / usage-
        // limit). Evaluated BEFORE fatal so these don't kill the session. We only
        // arm/reset the backoff state here; the actual (back-off-timed) "retry"
        // send happens in heartbeat_check() once the agent is idle at its prompt.
        if !self.cli_config.auto_retry.is_empty() {
            let err = self
                .cli_config
                .auto_retry
                .iter()
                .any(|p| p.is_match(&buffer));
            let ready_now = self.cli_config.ready.iter().any(|p| p.is_match(&buffer));
            if err && ready_now {
                // Remember WHY (paraphrased — see classify_retry_reason) so the
                // typed message can explain itself. Refresh on every match: the
                // banner may change across attempts (e.g. overload → 5xx).
                self.auto_retry_reason = Some(classify_retry_reason(&buffer));
                // Error banner is up AND the agent is back at its prompt: schedule
                // the next retry unless one is already counting down.
                if self.auto_retry_next_at.is_none() {
                    if self.auto_retry_started_at.is_none() {
                        self.auto_retry_started_at = Some(Instant::now());
                    }
                    let delay = retry_backoff_secs(self.auto_retry_streak);
                    self.auto_retry_next_at = Some(Instant::now() + Duration::from_secs(delay));
                    warn!(
                        "Auto-retry armed: recoverable error detected, retrying in {}s (attempt {})",
                        delay,
                        self.auto_retry_streak + 1
                    );
                }
            } else if ready_now && !err && self.auto_retry_started_at.is_some() {
                // Back at a clean prompt with no error → recovered (whether from our
                // retry or the CLI's own). Reset the backoff ladder and cancel any
                // pending retry.
                debug!("Auto-retry: recovered, resetting backoff ladder");
                self.auto_retry_streak = 0;
                self.auto_retry_started_at = None;
                self.auto_retry_next_at = None;
            }
        }

        // Check fatal patterns first (only if not already matched)
        if !self.is_fatal {
            for pattern in &self.cli_config.fatal {
                if pattern.is_match(&buffer) {
                    error!("Fatal pattern matched: {}", pattern);
                    self.is_fatal = true;
                    return Ok(());
                }
            }
        }

        // Check restart-without-continue patterns (only if not already matched)
        if !self.should_restart_without_continue {
            for pattern in &self.cli_config.restart_without_continue {
                if pattern.is_match(&buffer) {
                    warn!("Restart without continue pattern matched");
                    self.should_restart_without_continue = true;
                    break;
                }
            }
        }

        // Check ready patterns
        for pattern in &self.cli_config.ready {
            if pattern.is_match(&buffer) {
                if let Some(r) = self.resumed.as_mut().filter(|_| !self.resume_ready) {
                    self.resume_ready = true;
                    let _ = r.event("ready");
                }
                if !self.stdin_ready.is_ready().await {
                    debug!("Ready pattern matched");
                    self.stdin_ready.ready().await;
                    self.stdin_first_ready.ready().await;
                }
                break;
            }
        }

        if !self.auto_yes_enabled {
            return Ok(());
        }

        // One-shot pattern suppression: if the screen hasn't changed since
        // the last typing_respond/enter match, skip those checks. Without
        // this, vterm.contents() persists matched prompts and would
        // re-trigger every time check_patterns() runs.
        if self.last_action_screen_hash == Some(buffer_hash) {
            return Ok(());
        }
        // Screen has diverged from the last handled action — clear the
        // suppression so that if an identical prompt later reappears (after
        // any intervening output), one-shot patterns can fire again.
        self.last_action_screen_hash = None;

        // Leave manual-choice screens to the user.
        if self.auto_response_excluded(&buffer) {
            return Ok(());
        }

        // Check typing response patterns
        for (response, patterns) in &self.cli_config.typing_respond {
            for pattern in patterns {
                if pattern.is_match(&buffer) {
                    debug!("Typing response pattern matched, sending: {:?}", response);
                    // A new screen starts a fresh resend budget; the same screen
                    // again is a resend (heartbeat_check re-armed it).
                    if self.typing_screen_hash != Some(buffer_hash) {
                        self.typing_resends = 0;
                    }
                    self.typing_screen_hash = Some(buffer_hash);
                    self.typing_sent_at = Some(Instant::now());
                    send_text(msg_ctx, response).await?;
                    self.mark_stdin_sent();
                    self.output_buffer.clear();
                    self.last_action_screen_hash = Some(buffer_hash);
                    return Ok(());
                }
            }
        }

        // Check enter patterns
        for (idx, pattern) in self.cli_config.enter.iter().enumerate() {
            if pattern.is_match(&buffer) {
                if !self.pending_enter {
                    debug!("Enter pattern matched, scheduling Enter after idle");
                    self.pending_enter = true;
                    self.pending_enter_pattern = Some(idx);
                    self.pending_enter_detected_at = Some(Instant::now());
                    self.enter_sent_at = None;
                    self.enter_retry_count = 0;
                    self.output_buffer.clear();
                    self.last_action_screen_hash = Some(buffer_hash);
                }
                return Ok(());
            }
        }

        Ok(())
    }
}

/// Pure liveness decision: the agent is stalled when we sent a poke
/// (`last_stdin_at`) that no PTY output has answered (`last_output_at` predates
/// the poke) for at least `timeout`. Extracted from `check_responsiveness` so
/// the time arithmetic can be unit-tested without a real PTY.
fn is_stalled(
    last_stdin_at: Option<Instant>,
    last_output_at: Instant,
    now: Instant,
    timeout: Duration,
) -> bool {
    match last_stdin_at {
        Some(sent) => last_output_at < sent && now.saturating_duration_since(sent) >= timeout,
        None => false,
    }
}

/// xterm Ctrl+End (CSI 1;5F) — claude's `scroll:bottom`.
const CTRL_END: &[u8] = b"\x1b[1;5F";
const SCROLL_BOTTOM_IDLE_DEFAULT_SECS: u64 = 300;

/// The nudge dedupe only holds for one uninterrupted scrolled-up episode.
fn retain_scroll_bottom_sent(scrolled_up: bool, last_sent: Option<u64>) -> Option<u64> {
    if scrolled_up {
        last_sent
    } else {
        None
    }
}

fn scroll_bottom_idle_secs() -> u64 {
    std::env::var("AGENT_YES_SCROLL_BOTTOM_IDLE_SECS")
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or(SCROLL_BOTTOM_IDLE_DEFAULT_SECS)
}

/// Pure decision for scroll_bottom_check: scrolled up, idle long enough, and
/// the screen isn't the very one we already sent Ctrl+End to.
fn should_scroll_bottom(
    scrolled_up: bool,
    idle_ms: u64,
    limit_ms: u64,
    screen_hash: u64,
    last_sent_hash: Option<u64>,
) -> bool {
    scrolled_up && idle_ms >= limit_ms && last_sent_hash != Some(screen_hash)
}

const SCROLL_BOTTOM_SCAN_EVERY: Duration = Duration::from_secs(5);
/// The unified "stuck" liveness state: the agent is unresponsive when EITHER
/// detector trips — the post-stdin responsiveness check (`poke_unresponsive`) or
/// the no-output stall watchdog's frozen spinner (`watchdog_stalled`). A free fn
/// so the combine rule is unit-testable; see update_unresponsive.
fn is_stuck(poke_unresponsive: bool, watchdog_stalled: bool) -> bool {
    poke_unresponsive || watchdog_stalled
}

/// Hash a string with the default hasher — used to detect screen state changes.
fn hash_str(s: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    s.hash(&mut hasher);
    hasher.finish()
}

/// Whether ANSI-stripped Codex output contains an existing-session exit summary.
/// A session id on one of Codex's own lines (`codex resume <uuid>`, `Session ID: <uuid>`).
fn labelled_codex_session_id(output: &str) -> Option<String> {
    strip_ansi_escapes::strip_str(output)
        .lines()
        .find_map(|line| {
            let lower = line.to_ascii_lowercase();
            // Only the text AFTER the label can name the session: an unrelated UUID
            // earlier on the line (`<request-id>\rcodex resume <session-id>`) must not win.
            let after = ["codex resume ", "session id:"]
                .iter()
                .filter_map(|label| lower.find(label).map(|i| i + label.len()))
                .min()?;
            // The id must follow the label directly (after optional separators), so a
            // later unrelated UUID on the same line (`codex resume --last failed;
            // request-id: <uuid>`) is never mistaken for the session.
            let rest = line[after..].trim_start_matches(|c: char| {
                c.is_whitespace() || matches!(c, ':' | '"' | '\'' | '`')
            });
            codex_sessions::extract_session_id(rest.get(..36)?)
        })
}

/// Whether the startup picker in the raw output was drawn with terminal escapes
/// (an escape byte just before, or between, "Update available" and "Update now").
fn picker_drawn_with_escapes(raw: &str) -> bool {
    // Styling can sit between the words (`Update \x1b[1mavailable`), so match the
    // heading across spaces and CSI sequences instead of as one contiguous string.
    let mut search = 0;
    while let Some(i) = raw[search..].find("Update") {
        let start = search + i;
        search = start + "Update".len();
        let mut rest = &raw[search..];
        loop {
            if let Some(t) = rest.strip_prefix(' ') {
                rest = t;
            } else if let Some(t) = rest.strip_prefix("\x1b[") {
                let n = t
                    .find(|c: char| ('\u{40}'..='\u{7e}').contains(&c))
                    .map_or(t.len(), |k| k + 1);
                rest = &t[n..];
            } else {
                break;
            }
        }
        if !rest.starts_with("available") {
            continue;
        }
        let end = rest.find("Update now").map_or(raw.len(), |k| {
            raw.len() - rest.len() + k + "Update now".len()
        });
        let mut from = start.saturating_sub(8);
        while !raw.is_char_boundary(from) {
            from -= 1;
        }
        return raw[from..end].contains('\x1b');
    }
    false
}

fn has_codex_session_summary(plain: &str) -> bool {
    plain.lines().map(str::trim).any(|line| {
        [
            "To continue this session",
            "To reconnect, run:",
            "Session ID:",
            "Token usage:",
        ]
        .iter()
        .any(|prefix| line.starts_with(prefix))
    })
}

/// Find the nearest char boundary at or after `at`, so split_off won't panic on multi-byte UTF-8.
fn find_char_boundary(s: &str, at: usize) -> usize {
    if at >= s.len() {
        return s.len();
    }
    let mut pos = at;
    while !s.is_char_boundary(pos) {
        pos += 1;
    }
    pos
}

#[cfg(test)]
mod tests {

    #[test]
    fn exit_grace_defaults_to_ten_seconds_and_reads_the_env_value() {
        use super::exit_grace_from;
        use std::time::Duration;
        assert_eq!(exit_grace_from(None), Duration::from_secs(10));
        assert_eq!(exit_grace_from(Some("600000")), Duration::from_secs(600));
        assert_eq!(exit_grace_from(Some(" 0 ")), Duration::ZERO);
        assert_eq!(exit_grace_from(Some("soon")), Duration::from_secs(10));
    }

    #[test]
    fn scroll_bottom_fires_only_when_scrolled_up_and_idle() {
        use super::should_scroll_bottom;
        let limit = 300_000;
        assert!(should_scroll_bottom(true, limit, limit, 1, None));
        assert!(!should_scroll_bottom(false, limit, limit, 1, None));
        assert!(!should_scroll_bottom(true, limit - 1, limit, 1, None));
        // Same screen we already nudged: don't repeat; a changed screen may retry.
        assert!(!should_scroll_bottom(true, limit, limit, 1, Some(1)));
        assert!(should_scroll_bottom(true, limit, limit, 2, Some(1)));
    }

    #[test]
    fn scroll_bottom_dedupe_clears_when_marker_leaves_screen() {
        use super::{retain_scroll_bottom_sent, should_scroll_bottom};
        assert_eq!(retain_scroll_bottom_sent(true, Some(7)), Some(7));
        assert_eq!(retain_scroll_bottom_sent(false, Some(7)), None);
        let limit = 300_000;
        assert!(should_scroll_bottom(
            true,
            limit,
            limit,
            7,
            retain_scroll_bottom_sent(false, Some(7))
        ));
    }

    #[test]
    fn claude_scrolled_up_marker_matches_fullscreen_hint() {
        let cfg = crate::config::get_cli_config("claude").unwrap();
        let hint = "  126                     Jump to bottom (ctrl+End) ↓";
        assert!(cfg.scrolled_up.iter().any(|p| p.is_match(hint)));
        assert!(!cfg.scrolled_up.iter().any(|p| p.is_match("❯ 1. yes")));
    }

    use super::*;

    // ---- trust-dialog auto-accept race -----------------------------------
    // Claude's folder-trust dialog first draws with the cursor on "Yes", then
    // re-mounts with it on "No, exit" (seen in real raw logs). The auto-answer
    // is a typingRespond Down on "❯ No, exit" + an enter on "❯ Yes, I trust".
    // These drive the real claude config through handle_output/heartbeat_check
    // with a capture writer standing in for the PTY.

    #[derive(Clone, Default)]
    struct Capture(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);
    impl Write for Capture {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(b);
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    impl Capture {
        fn take(&self) -> String {
            String::from_utf8_lossy(&std::mem::take(&mut *self.0.lock().unwrap())).into_owned()
        }
    }

    const DOWN: &str = "\u{1b}[B";

    fn trust_frame(cursor_on_yes: bool) -> String {
        let (no, yes) = if cursor_on_yes {
            (" ", "❯")
        } else {
            ("❯", " ")
        };
        format!(
            "\u{1b}[2J\u{1b}[H Do you trust the files in this folder?\r\n\r\n /repo/alpha/tree/feat-x\r\n\r\n {no} No, exit\r\n {yes} Yes, I trust this folder\r\n\r\n Enter to confirm · Esc to cancel"
        )
    }

    struct Harness {
        ctx: AgentContext,
        msg: MessageContext,
        out: Capture,
        tx: mpsc::Sender<String>,
        _rx: mpsc::Receiver<String>,
        _dir: tempfile::TempDir,
    }

    impl Harness {
        fn new() -> Self {
            Self::with_cli("claude")
        }
        fn with_cli(cli: &str) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let ctx = AgentContext::new(
                cli.into(),
                crate::config::get_cli_config(cli).unwrap(),
                false,
                false,
                true,
                dir.path().to_string_lossy().into_owned(),
                1111,
                24,
                80,
                true,
                None,
            );
            let out = Capture::default();
            let writer: std::sync::Arc<std::sync::Mutex<Box<dyn Write + Send>>> =
                std::sync::Arc::new(std::sync::Mutex::new(Box::new(out.clone())));
            let msg = MessageContext::new(
                writer,
                ctx.idle_waiter.clone(),
                ctx.stdin_ready.clone(),
                ctx.next_stdout.clone(),
            );
            let (tx, rx) = mpsc::channel(64);
            Self {
                ctx,
                msg,
                out,
                tx,
                _rx: rx,
                _dir: dir,
            }
        }
        async fn output(&mut self, frame: &str) {
            self.ctx
                .handle_output(frame, &mut self.msg, &self.tx)
                .await
                .unwrap();
        }
        /// A frame that comes a while after the one before.
        async fn screen(&mut self, frame: &str) {
            self.ctx.last_output_check_at = None;
            self.output(frame).await;
        }
        /// Let `ms` pass, then run one heartbeat (what the main loop does).
        async fn tick(&mut self, ms: u64) {
            tokio::time::sleep(Duration::from_millis(ms)).await;
            self.ctx.heartbeat_check(&mut self.msg).await.unwrap();
        }
    }

    // ---- `ay on-idle` ------------------------------------------------------
    // The real per-CLI configs, with the clock passed in.

    const CLAUDE_FOOTER: &str = "  ? for shortcuts";
    const CODEX_FOOTER: &str = "  gpt-5.5 high · /repo/alpha";

    /// A whole frame: transcript line, input box holding `typed`, footer.
    fn idle_frame(cli: &str, above: &str, typed: &str) -> String {
        let rule = "─".repeat(40);
        match cli {
            "codex" => format!("\x1b[2J\x1b[H{above}\r\n\r\n› {typed}\r\n\r\n{CODEX_FOOTER}"),
            _ => {
                let glyph = if cli == "agy" { ">" } else { "❯" };
                format!(
                    "\x1b[2J\x1b[H{above}\r\n{rule}\r\n{glyph} {typed}\r\n{rule}\r\n{CLAUDE_FOOTER}"
                )
            }
        }
    }

    struct IdleRig {
        h: Harness,
        cli: &'static str,
        t0: Instant,
    }

    impl IdleRig {
        async fn new(cli: &'static str) -> Self {
            let mut h = Harness::with_cli(cli);
            h.ctx.set_identity(Some("a1".into()), 0, None, None, None);
            h.screen(&idle_frame(cli, "• done", "")).await;
            assert!(h.ctx.stdin_ready.is_ready().await, "{cli} is ready");
            h.out.take();
            Self {
                h,
                cli,
                t0: Instant::now(),
            }
        }
        fn set(&mut self, name: &str, message: &str, delay_ms: u64, at_ms: u64) {
            let request = serde_json::from_value(serde_json::json!({
                "agentId": "a1", "op": "set", "name": name, "message": message, "delayMs": delay_ms,
            }))
            .unwrap();
            let view = self.h.ctx.idle_view();
            let now = self.t0 + Duration::from_millis(at_ms);
            let reply = self.h.ctx.idle_hooks.handle(request, &view, now);
            assert_eq!(reply["ok"], true, "{reply}");
        }
        async fn show(&mut self, above: &str, typed: &str) {
            let frame = idle_frame(self.cli, above, typed);
            self.h.screen(&frame).await;
        }
        /// Ticks every 50ms from `from` to `to`; what was written to the PTY.
        async fn run(&mut self, from: u64, to: u64) -> String {
            for ms in (from..=to).step_by(50) {
                let now = self.t0 + Duration::from_millis(ms);
                let ctx = &mut self.h.ctx;
                ctx.idle_hooks_tick(&self.h.msg, true, now).await.unwrap();
            }
            self.h.out.take()
        }
    }

    #[tokio::test]
    async fn idle_message_is_pasted_then_entered_on_every_prompt_style() {
        for cli in ["claude", "codex", "agy"] {
            let mut rig = IdleRig::new(cli).await;
            rig.set("ci", "Check CI", 5000, 0);
            assert_eq!(rig.run(0, 4950).await, "", "{cli}: not yet");
            let typed = rig.run(5000, 5000).await;
            assert_eq!(typed, "\x1b[200~Check CI\x1b[201~", "{cli}");
            assert!(rig.h.ctx.idle_hooks.delivering());
            assert_eq!(rig.run(5050, 6000).await, "", "{cli}: not echoed yet");
            rig.show("• done", "Check CI").await;
            assert_eq!(rig.run(6050, 6050).await, "\r", "{cli}");
            rig.show("• Working (0s • esc to interrupt) esc to cancel", "")
                .await;
            assert_eq!(rig.run(6100, 9000).await, "", "{cli}: one Enter");
            assert!(!rig.h.ctx.idle_hooks.delivering());
            assert_eq!(rig.h.ctx.idle_hooks.pending(), 0);
        }
    }

    #[tokio::test]
    async fn idle_compaction_is_typed_and_leaves_the_exit_clock_alone() {
        for cli in ["claude", "codex", "agy"] {
            let mut rig = IdleRig::new(cli).await;
            rig.h.ctx.idle_waiter.advance(60_000);
            rig.set("compact", "/compact", 2000, 0);
            assert_eq!(rig.run(0, 2000).await, "/compact", "{cli}");
            rig.show("• done", "/compact").await;
            assert_eq!(rig.run(2050, 2500).await, "\r", "{cli}");
            // The echo and the compaction are visible output.
            assert!(rig.h.ctx.idle_waiter.idle_time_ms() < 60_000);
            let now = rig.t0 + Duration::from_millis(2500);
            let idle = rig.h.ctx.idle_waiter.idle_time_ms();
            assert!(rig.h.ctx.idle_hooks.exit_idle_ms(idle, now) >= 60_000);
        }
    }

    #[tokio::test]
    async fn idle_message_waits_for_drafts_menus_and_retries() {
        let mut rig = IdleRig::new("claude").await;
        rig.set("ci", "Check CI", 1, 0);
        rig.show("• done", "btw how").await;
        assert_eq!(rig.run(0, 5000).await, "", "a draft");
        rig.h
            .screen("\x1b[2J\x1b[HProceed?\r\n❯ 2. No\r\n  1. Maybe")
            .await;
        assert_eq!(rig.run(5050, 9000).await, "", "a menu");
        rig.show("• done", "").await;
        rig.h.ctx.auto_retry_next_at = Some(Instant::now());
        assert_eq!(rig.run(9050, 13_000).await, "", "a retry is scheduled");
        rig.h.ctx.auto_retry_next_at = None;
        rig.h.ctx.pending_enter = true;
        assert_eq!(rig.run(13_050, 14_000).await, "", "an Enter is due");
        rig.h.ctx.pending_enter = false;
        assert_eq!(
            rig.run(14_050, 14_300).await,
            "\x1b[200~Check CI\x1b[201~",
            "nothing in the way any more"
        );
        // It never shows up: the box is emptied and no Enter is pressed.
        assert_eq!(rig.run(14_350, 20_000).await, "\x15");
        assert!(!rig.h.ctx.idle_hooks.delivering());
    }

    #[tokio::test]
    async fn idle_message_restarts_its_delay_when_the_agent_works_again() {
        let mut rig = IdleRig::new("codex").await;
        rig.show("• Working (3s • esc to interrupt)", "").await;
        rig.set("ci", "Check CI", 5000, 0);
        assert_eq!(rig.run(0, 20_000).await, "");
        rig.show("• done", "").await;
        assert_eq!(rig.run(20_050, 24_000).await, "");
        rig.show("• Working (1s • esc to interrupt)", "").await;
        assert_eq!(rig.run(24_050, 30_000).await, "");
        rig.show("• done again", "").await;
        assert_eq!(rig.run(30_050, 35_000).await, "");
        assert_eq!(rig.run(35_050, 35_550).await, "\x1b[200~Check CI\x1b[201~");
    }

    fn quota_frame(id: &str) -> String {
        format!(
            "\u{1b}[2J\u{1b}[H\u{26a0} Individual quota reached. Please upgrade your subscription to increase your\r\n\r\nlimits. Resets in 4m56s.\r\n\r\nError ID: {id}\r\n\r\n> "
        )
    }

    #[tokio::test]
    async fn quota_banner_starts_a_wait_only_where_configured() {
        let mut agy = Harness::with_cli("agy");
        agy.ctx
            .set_launch_prompt("<ay-msg 1a2b3c4d from x \u{2014} reply: ay send 0123abcd \"...\">\nbuild it\n</ay-msg 1a2b3c4d>");
        agy.screen(&quota_frame("id-1")).await;
        let w = agy.ctx.quota.wait.as_ref().expect("agy waits out the cap");
        assert_eq!(w.attempt, 0);
        assert!(w.resend.ends_with(b"</ay-msg 1a2b3c4d>\r"));
        assert_eq!(agy.ctx.quota.reply_to.as_deref(), Some("0123abcd"));
        // The banner staying on screen is the same failure, not a new one.
        agy.screen(&quota_frame("id-1")).await;
        assert_eq!(agy.ctx.quota.wait.as_ref().unwrap().attempt, 0);

        let mut claude = Harness::new();
        claude.screen(&quota_frame("id-1")).await;
        assert!(claude.ctx.quota.wait.is_none());
    }

    #[tokio::test]
    async fn quota_usage_enter_survives_prompt_redraws() {
        let mut h = Harness::with_cli("agy");
        h.screen(&quota_frame("id-1")).await;
        h.ctx.idle_waiter.advance(RETRY_MIN_IDLE_MS);
        h.ctx.quota_wait_tick(&h.msg).unwrap();
        assert_eq!(h.out.take(), "/usage");

        let typed_at = Instant::now() - Duration::from_millis(RETRY_MIN_IDLE_MS + 1);
        h.ctx.quota.wait.as_mut().unwrap().usage = crate::quota_wait::UsagePhase::Typed(typed_at);
        h.ctx.last_stdin_at = Some(typed_at);
        for frame in [
            "\x1b[2J\x1b[H> /usage\r\nesc to cancel\r\n? for shortcuts",
            "\x1b[2J\x1b[H> 2. Ask first\r\n? for shortcuts",
            "\x1b[2J\x1b[HLoading",
        ] {
            h.screen(frame).await;
            h.ctx.quota_wait_tick(&h.msg).unwrap();
            assert_eq!(h.out.take(), "", "must still honor the screen guards");
        }
        // An idle TUI can repaint its prompt/footer without new keyboard input.
        // Each visible repaint resets the output idle clock.
        h.screen("\x1b[2J\x1b[H> /usage\r\n? for shortcuts").await;
        h.ctx.last_stdin_at = Some(Instant::now());
        h.ctx.quota_wait_tick(&h.msg).unwrap();
        assert_eq!(
            h.out.take(),
            "",
            "recent keyboard input still postpones Enter"
        );
        h.ctx.last_stdin_at = Some(typed_at);
        h.ctx.quota_wait_tick(&h.msg).unwrap();
        assert_eq!(h.out.take(), "\r");
    }

    #[tokio::test]
    async fn subagent_approval_writes_only_ctrl_k_once_per_card() {
        let mut h = Harness::new();
        h.ctx.cli = "agy".into();
        h.ctx.cli_config = crate::config::get_cli_config("agy").unwrap();
        let card = "\x1b[2J\x1b[HRunning\r\n┃ worker needs approval for Bash\r\n┃ Bash(echo sample)\r\n┃ ctrl+k approve · alt+j manage\r\n> ";
        h.screen(card).await;
        assert_eq!(h.out.take(), "\x0b");
        h.screen("\x1b[HRunning 2s").await;
        h.tick(1200).await;
        assert_eq!(h.out.take(), "", "no Enter or repeated approval");
        h.screen("\x1b[2J\x1b[H> ").await;
        h.tick(30).await;
        h.screen(card).await;
        assert_eq!(h.out.take(), "\x0b");
    }

    #[tokio::test]
    async fn subagent_approval_respects_manual_mode_and_competing_menu() {
        let mut h = Harness::new();
        h.ctx.cli = "agy".into();
        h.ctx.cli_config = crate::config::get_cli_config("agy").unwrap();
        h.ctx.auto_yes_enabled = false;
        let card = "\x1b[2J\x1b[H┃ worker needs approval for Bash\r\n┃ Bash(echo sample)\r\n┃ ctrl+k approve";
        h.screen(card).await;
        assert_eq!(h.out.take(), "");
        h.ctx.auto_yes_enabled = true;
        h.screen(&format!("{card}\r\n> 2. No")).await;
        assert_eq!(h.out.take(), "");
    }

    #[tokio::test]
    async fn subagent_approval_ignores_standalone_footer() {
        let mut h = Harness::new();
        h.ctx.cli = "agy".into();
        h.ctx.cli_config = crate::config::get_cli_config("agy").unwrap();
        h.screen("\x1b[2J\x1b[H┃ ctrl+k approve").await;
        assert_eq!(h.out.take(), "");
    }

    #[tokio::test]
    async fn queued_immediate_writes_only_alt_m_despite_spinner_redraws() {
        let mut h = Harness::new();
        h.ctx.cli = "agy".into();
        h.ctx.cli_config = crate::config::get_cli_config("agy").unwrap();
        let frame = "\u{1b}[2J\u{1b}[HRunning command...\r\n▸ synthetic message (alt+m to send immediately)\r\n> ";
        h.screen(frame).await;
        assert_eq!(h.out.take(), "\u{1b}m");
        h.screen("\u{1b}[HRunning command... 2s").await;
        h.tick(1200).await;
        assert_eq!(h.out.take(), "", "neither Enter nor repeated Alt+M is sent");
        h.screen("\u{1b}[2J\u{1b}[H> ").await;
        h.tick(30).await;
        h.screen(frame).await;
        assert_eq!(h.out.take(), "\u{1b}m");
    }

    #[tokio::test]
    async fn queued_immediate_respects_manual_mode_and_permission_menu() {
        let mut h = Harness::new();
        h.ctx.cli = "agy".into();
        h.ctx.cli_config = crate::config::get_cli_config("agy").unwrap();
        h.ctx.auto_yes_enabled = false;
        h.screen("\u{1b}[2J\u{1b}[H▸ synthetic message (alt+m to send immediately)")
            .await;
        assert_eq!(h.out.take(), "");
        h.ctx.auto_yes_enabled = true;
        h.screen("\u{1b}[2J\u{1b}[H> 2. No\r\n▸ synthetic message (alt+m to send immediately)")
            .await;
        h.tick(30).await;
        assert_eq!(h.out.take(), "");
    }

    #[tokio::test]
    async fn claude_queued_immediate_writes_only_ctrl_x_ctrl_s_despite_spinner_redraws() {
        for cli in ["claude", "glm"] {
            let mut h = Harness::with_cli(cli);
            let frame = "\u{1b}[2J\u{1b}[H  synthetic queued message\r\n  ctrl+x ctrl+s to send now\r\n✻ Working… (5s)\r\n────────\r\n❯ Press up to edit queued messages\r\n────────";
            h.screen(frame).await;
            assert_eq!(
                h.out.take(),
                "\x18\x13",
                "writes raw Ctrl+X Ctrl+S for {cli}"
            );
            h.screen("\u{1b}[3;1H✻ Working… (6s)").await;
            h.tick(1200).await;
            assert_eq!(
                h.out.take(),
                "",
                "neither Enter nor repeated Ctrl+X Ctrl+S is sent for {cli}"
            );
            h.screen("\u{1b}[2J\u{1b}[H❯ ").await;
            h.tick(30).await;
            h.screen(frame).await;
            assert_eq!(
                h.out.take(),
                "\x18\x13",
                "re-arms after the queue hint clears for {cli}"
            );
        }
    }

    #[tokio::test]
    async fn claude_queued_immediate_respects_manual_mode_and_menus() {
        let mut h = Harness::new();
        h.ctx.auto_yes_enabled = false;
        h.screen("\u{1b}[2J\u{1b}[H  ctrl+x ctrl+s to send now\r\n✻ Working… (5s)")
            .await;
        h.tick(30).await;
        assert_eq!(h.out.take(), "");

        h.ctx.auto_yes_enabled = true;
        h.screen("\u{1b}[2J\u{1b}[H  ctrl+x ctrl+s to send now\r\n❯ 1. Yes, allow once\r\n  2. No")
            .await;
        h.tick(30).await;
        assert_eq!(h.out.take(), "", "suppressed while permission menu is open");

        h.screen(
            "\u{1b}[2J\u{1b}[H  ctrl+x ctrl+s to send now\r\n❯ 1. Yes, proceed\r\n  2. Chat about this",
        )
        .await;
        h.tick(30).await;
        assert_eq!(h.out.take(), "", "suppressed while question menu is open");

        h.screen("\u{1b}[2J\u{1b}[H  ctrl+x ctrl+s to send now\r\n✻ Working… (6s)")
            .await;
        h.tick(30).await;
        assert_eq!(h.out.take(), "\x18\x13", "fires once menu clears");
    }

    #[tokio::test]
    async fn claude_queued_immediate_ignores_agy_hint_and_prose() {
        let mut h = Harness::new();
        h.screen("\u{1b}[2J\u{1b}[H▸ synthetic message (alt+m to send immediately)")
            .await;
        h.tick(30).await;
        assert_eq!(h.out.take(), "");
        h.screen("\u{1b}[2J\u{1b}[HPress ctrl+x ctrl+s to send now\r\n❯ ")
            .await;
        h.tick(30).await;
        assert_eq!(h.out.take(), "");
    }

    #[tokio::test]
    async fn manual_question_blocks_initial_delayed_and_idle_auto_enter() {
        const PERMISSION: &str = "\x1b[2J\x1b[H❯ 1. Yes, allow once\r\n  2. No";
        const QUESTION: &str = "\x1b[2J\x1b[H❯ 1. Yes, proceed\r\n  2. Later\r\n  3. Type something.\r\n  4. Chat about this";
        let mut h = Harness::new();

        h.screen(QUESTION).await;
        assert!(!h.ctx.pending_enter);
        h.ctx.scan_idle_enter(IDLE_SCAN_INTERVAL_MS);
        assert!(!h.ctx.pending_enter, "idle scan must honor the exclusion");
        assert_eq!(h.out.take(), "");

        h.screen(PERMISSION).await;
        assert!(
            h.ctx.pending_enter,
            "ordinary permissions still auto-confirm"
        );
        h.screen(QUESTION).await;
        h.tick(600).await;
        assert!(!h.ctx.pending_enter);
        assert_eq!(h.out.take(), "", "a queued Enter must not pick an answer");
    }

    #[tokio::test]
    async fn a_frame_right_after_another_waits_for_the_next_heartbeat() {
        let mut h = Harness::new();
        h.output("One moment").await;
        // However long that took, the next one comes right after it.
        h.ctx.last_output_check_at = Some(Instant::now() + Duration::from_secs(60));
        h.output(&trust_frame(false)).await;
        assert_eq!(h.out.take(), "");
        h.tick(0).await;
        assert_eq!(h.out.take(), DOWN);
    }

    #[tokio::test]
    async fn trust_dialog_enter_never_lands_on_no_exit() {
        let mut h = Harness::new();
        h.screen(&trust_frame(true)).await; // first mount: cursor on Yes → Enter scheduled
        h.screen(&trust_frame(false)).await; // re-mount: cursor back on "No, exit"
        assert_eq!(h.out.take(), DOWN, "Down is sent for the re-mounted dialog");
        // The Down hasn't been rendered yet (or was lost): the screen still says
        // "❯ No, exit". Pressing Enter now would pick "No, exit" and quit claude.
        for _ in 0..4 {
            h.tick(600).await;
            let sent = h.out.take();
            assert!(
                !sent.contains('\r'),
                "Enter sent while cursor on No: {sent:?}"
            );
        }
    }

    #[tokio::test]
    async fn onboarding_quoted_theme_does_not_type_enter() {
        for cli in ["claude", "glm"] {
            let mut h = Harness::new();
            h.ctx.cli = cli.into();
            h.ctx.cli_config = crate::config::get_cli_config(cli).unwrap();
            h.screen("\u{1b}[2J\u{1b}[HThe example shows ❯ ✔ Auto (match terminal) when selected.\r\n\r\n❯ ")
                .await;
            h.tick(100).await;
            assert_eq!(
                h.out.take(),
                "",
                "quoted theme must not inject input for {cli}"
            );
        }
    }

    #[tokio::test]
    async fn onboarding_live_theme_still_types_enter() {
        for cli in ["claude", "glm"] {
            let mut h = Harness::new();
            h.ctx.cli = cli.into();
            h.ctx.cli_config = crate::config::get_cli_config(cli).unwrap();
            h.screen("\u{1b}[2J\u{1b}[HChoose the text style that looks best with your terminal\r\n ❯ ✔ Auto (match terminal)\r\n   Dark mode")
                .await;
            h.tick(100).await;
            assert_eq!(
                h.out.take(),
                "\r",
                "live theme must accept its default for {cli}"
            );
        }
    }

    #[tokio::test]
    async fn trust_dialog_observed_sequence_is_accepted_once() {
        // The sequence real raw logs show: mount on Yes, re-mount on No, our
        // Down renders, cursor back on Yes → exactly one Enter.
        let mut h = Harness::new();
        h.screen(&trust_frame(true)).await;
        h.screen(&trust_frame(false)).await;
        assert_eq!(h.out.take(), DOWN);
        h.screen(&trust_frame(true)).await;
        h.tick(100).await;
        assert_eq!(h.out.take(), "\r");
        // the dialog closes; nothing else is typed
        h.screen("\u{1b}[2J\u{1b}[H> \r\n? for shortcuts").await;
        h.tick(2000).await;
        assert_eq!(h.out.take(), "");
    }

    #[tokio::test]
    async fn trust_dialog_lost_down_is_resent_then_accepted() {
        let mut h = Harness::new();
        // Mounted straight onto "No, exit"; the Down arrives before the dialog
        // listens and is lost — the screen never changes.
        h.screen(&trust_frame(false)).await;
        assert_eq!(h.out.take(), DOWN);
        h.tick(1200).await;
        assert_eq!(
            h.out.take(),
            DOWN,
            "a Down with no visible effect is resent"
        );
        // This one lands: cursor on Yes → Enter after the idle wait.
        h.screen(&trust_frame(true)).await;
        h.tick(100).await;
        assert_eq!(h.out.take(), "\r");
    }

    fn permission_frame() -> String {
        "\u{1b}[2J\u{1b}[H Bash command\r\n Do you want to proceed?\r\n ❯ 1. Yes\r\n   2. No"
            .to_string()
    }

    /// Claude's window-title spinner (OSC 0): output bytes that change nothing
    /// on the rendered screen.
    const TITLE_TICK: &str = "\u{1b}]0;◐ form\u{7}";

    #[tokio::test]
    async fn swallowed_enter_is_retried_despite_title_only_output() {
        // The first Enter arrives before the permission dialog listens for
        // input, and the only output afterwards is the title spinner. Judged by
        // bytes alone that counts as "the CLI responded": the cycle ends and the
        // one-shot suppression keeps the unchanged prompt from being pressed
        // again, parking the session on "❯ 1. Yes".
        let mut h = Harness::new();
        h.screen(&permission_frame()).await;
        h.tick(100).await;
        assert_eq!(h.out.take(), "\r", "first Enter after the idle wait");
        h.screen(TITLE_TICK).await; // swallowed: screen unchanged
        let mut enters = 0;
        for _ in 0..4 {
            h.tick(600).await;
            enters += h.out.take().matches('\r').count();
        }
        assert!(enters >= 1, "a swallowed Enter must be retried");
    }

    #[tokio::test]
    async fn answered_prompt_is_not_pressed_again() {
        let mut h = Harness::new();
        h.screen(&permission_frame()).await;
        h.tick(100).await;
        assert_eq!(h.out.take(), "\r");
        // The dialog closes: the screen really changes.
        h.screen("\u{1b}[2J\u{1b}[H● Running…").await;
        for _ in 0..4 {
            h.tick(600).await;
            assert_eq!(h.out.take(), "", "no Enter once the prompt is answered");
        }
    }

    /// Drive a permission prompt through the first Enter and both retries on
    /// an unchanged screen. Returns once the cycle has ended.
    async fn exhaust_enter_retries(h: &mut Harness) {
        h.screen(&permission_frame()).await;
        h.tick(100).await;
        assert_eq!(h.out.take(), "\r", "first Enter after the idle wait");
        h.screen(TITLE_TICK).await; // swallowed: screen unchanged
        h.tick(ENTER_RETRY_1_MS + 100).await;
        h.tick(ENTER_RETRY_2_MS + 100).await;
        assert_eq!(
            h.out.take(),
            "\r\r",
            "both retries fire, then the cycle ends"
        );
        assert!(!h.ctx.pending_enter);
    }

    #[tokio::test]
    async fn exhausted_retries_rearm_the_idle_scan() {
        let mut h = Harness::new();
        exhaust_enter_retries(&mut h).await;
        // Between retries and the idle scan the heartbeat stays quiet: the
        // unchanged prompt is not hammered every 50ms.
        for _ in 0..3 {
            h.tick(100).await;
            assert_eq!(h.out.take(), "", "no Enter spam after the retries");
        }
        // The idle scan is due. The screen still shows the prompt, and the
        // exhausted cycle lifted the one-shot suppression, so it is pressed
        // again instead of being parked for good.
        h.ctx.idle_waiter.advance(IDLE_SCAN_INTERVAL_MS);
        h.tick(10).await;
        assert_eq!(
            h.out.take(),
            "\r",
            "idle scan presses the unanswered prompt again"
        );
        // A new retry cycle runs from here on.
        assert!(h.ctx.pending_enter);
    }

    #[tokio::test]
    async fn idle_scan_stays_suppressed_without_the_rearm() {
        // Control for the test above: with the suppression still pointing at
        // the current screen (as before the re-arm), the idle scan skips it.
        let mut h = Harness::new();
        exhaust_enter_retries(&mut h).await;
        h.ctx.last_action_screen_hash = Some(hash_str(&h.ctx.vterm.contents()));
        h.ctx.idle_waiter.advance(IDLE_SCAN_INTERVAL_MS);
        h.tick(10).await;
        assert_eq!(h.out.take(), "", "suppressed screen is not pressed");
        assert!(!h.ctx.pending_enter);
    }

    #[tokio::test]
    async fn typing_respond_resend_is_bounded() {
        let mut h = Harness::new();
        h.screen(&trust_frame(false)).await;
        let mut downs = h.out.take().matches(DOWN).count();
        for _ in 0..8 {
            h.tick(1200).await;
            downs += h.out.take().matches(DOWN).count();
        }
        assert_eq!(downs, 1 + TYPING_RESPOND_MAX_RESENDS as usize);
    }

    #[test]
    fn raw_input_order_is_kept_across_the_readiness_transition() {
        let mut queued = b"first ".to_vec();
        // The agent became ready between heartbeats; a new chunk arrives first.
        let out = forward_bytes(&mut queued, b"second");
        assert_eq!(out, b"first second");
        assert!(queued.is_empty());
        // Nothing held back: the chunk passes through unchanged.
        assert_eq!(forward_bytes(&mut queued, b"third"), b"third");
    }

    #[test]
    fn test_stdin_reaches_a_menu_shown_before_first_ready() {
        // Startup, auto-yes on, no ready prompt yet: keys are held back...
        assert!(!should_forward_stdin(false, true, false));
        // ...unless a needs-input menu (e.g. a login picker) is waiting for them.
        assert!(should_forward_stdin(false, true, true));
        // Unchanged paths: ready gate open, or auto-yes off.
        assert!(should_forward_stdin(true, true, false));
        assert!(should_forward_stdin(false, false, false));
    }

    #[test]
    fn test_agy_login_menu_is_needs_input_not_enter() {
        // agy's first-run login picker (signed out): keys must get through, and
        // auto-yes must never pick a sign-in method by itself.
        let cfg = crate::config::get_cli_config("agy").unwrap();
        let screen = " Welcome to the Antigravity CLI. You are currently not signed in.\n\n Select login method:\n > 1. Google OAuth\n   2. Use a Google Cloud project\n\n ↑/↓ Navigate · enter Select";
        assert!(cfg.needs_input.iter().any(|rx| rx.is_match(screen)));
        assert!(!cfg.enter.iter().any(|rx| rx.is_match(screen)));
    }

    #[test]
    fn test_is_wedged_trips_only_in_the_no_marker_state() {
        // The real wedge: no ready, no spinner, no menu, long silence.
        assert!(is_wedged(1800, false, false, false, 1800));
        assert!(is_wedged(1800, false, false, false, 9999));
        // Not yet silent long enough.
        assert!(!is_wedged(1800, false, false, false, 1799));
        // Disabled (the default for CLIs without trustworthy ready markers).
        assert!(!is_wedged(0, false, false, false, 99999));
        // Working spinner on screen — the stall detector's territory.
        assert!(!is_wedged(1800, true, false, false, 9999));
        // Parked at a ready prompt (idle/done) — a legitimate forever-wait.
        assert!(!is_wedged(1800, false, true, false, 9999));
        // Blocked on an interactive menu — waiting for a human, not wedged.
        assert!(!is_wedged(1800, false, false, true, 9999));
    }

    #[test]
    fn test_retry_backoff_secs_doubles_then_caps() {
        // 8, 16, 32, 64, 128, 256 …
        assert_eq!(retry_backoff_secs(0), 8);
        assert_eq!(retry_backoff_secs(1), 16);
        assert_eq!(retry_backoff_secs(2), 32);
        assert_eq!(retry_backoff_secs(3), 64);
        assert_eq!(retry_backoff_secs(4), 128);
        assert_eq!(retry_backoff_secs(5), 256);
        // capped at RETRY_MAX_DELAY_SECS, and no shift overflow for large streaks
        assert_eq!(retry_backoff_secs(6), 256);
        assert_eq!(retry_backoff_secs(50), 256);
    }

    #[test]
    fn test_classify_retry_reason_maps_banners_to_inert_paraphrases() {
        assert_eq!(
            classify_retry_reason("● API Error: 529 Overloaded"),
            RETRY_REASONS[0]
        );
        assert_eq!(
            classify_retry_reason("API Error: Response stalled mid-stream."),
            RETRY_REASONS[1]
        );
        assert_eq!(
            classify_retry_reason("API Error: Connection closed mid-response."),
            RETRY_REASONS[2]
        );
        assert_eq!(
            classify_retry_reason("Claude usage limit reached"),
            RETRY_REASONS[3]
        );
        assert_eq!(
            classify_retry_reason("You are being rate-limited"),
            RETRY_REASONS[4]
        );
        assert_eq!(
            classify_retry_reason("API Error: 503 Service Unavailable"),
            RETRY_REASON_FALLBACK
        );
    }

    #[test]
    fn test_fmt_dur_secs() {
        assert_eq!(fmt_dur_secs(0), "0s");
        assert_eq!(fmt_dur_secs(45), "45s");
        assert_eq!(fmt_dur_secs(60), "1m");
        assert_eq!(fmt_dur_secs(200), "3m20s");
        assert_eq!(fmt_dur_secs(3600), "1h");
        assert_eq!(fmt_dur_secs(3900), "1h05m");
        assert_eq!(fmt_dur_secs(8 * 3600), "8h");
    }

    #[test]
    fn test_build_retry_message_is_one_line_with_context() {
        let msg = build_retry_message(3, RETRY_REASONS[0], 45, 64);
        assert!(!msg.contains('\n'), "must be a single line: {msg}");
        assert!(
            msg.starts_with("retry ["),
            "keeps the imperative first: {msg}"
        );
        assert!(msg.contains("#3"));
        assert!(msg.contains("45s ago"));
        assert!(msg.contains("in 1m04s"));
        assert!(msg.contains("giving up after 8h"));
        assert!(
            msg.contains("ignore it"),
            "needs the ignore-if-recovered clause"
        );
    }

    #[test]
    fn test_should_fire_retry_requires_ready_not_working_and_quiet() {
        // Busy — never fire even if otherwise ready and quiet.
        assert!(!should_fire_retry(true, true, 10_000, 5_000));
        // Not at a recognized ready prompt — don't fire.
        assert!(!should_fire_retry(false, false, 10_000, 5_000));
        // Ready and idle, but the quiet window hasn't elapsed yet (user may
        // still be mid-typing) — defer.
        assert!(!should_fire_retry(false, true, 4_999, 5_000));
        // Ready, idle, and past the quiet window — fire.
        assert!(should_fire_retry(false, true, 5_000, 5_000));
        assert!(should_fire_retry(false, true, 10_000, 5_000));
    }

    #[test]
    fn test_stall_disabled_when_timeout_zero() {
        // timeout 0 always clears, even if it otherwise looks stalled.
        assert_eq!(
            decide_stall_action(0, true, 9999, None, 30),
            StallAction::Clear
        );
    }

    #[test]
    fn test_stall_not_working_clears() {
        // No spinner on screen → never a stall, regardless of idle time.
        assert_eq!(
            decide_stall_action(300, false, 9999, None, 30),
            StallAction::Clear
        );
    }

    #[test]
    fn test_panic_below_threshold_is_none() {
        // 4 presses in the window → gesture incomplete, forward as normal.
        assert_eq!(decide_panic_action(4, 5, false), PanicAction::None);
    }

    #[test]
    fn test_panic_at_threshold_sends_esc() {
        // 5th press completes the gesture, no Esc yet → Esc-cancel.
        assert_eq!(decide_panic_action(5, 5, false), PanicAction::Esc);
    }

    #[test]
    fn test_panic_repeat_while_esc_in_flight_force_kills() {
        // Gesture repeats while a prior Esc hasn't recovered → force restart.
        assert_eq!(decide_panic_action(5, 5, true), PanicAction::ForceKill);
    }

    #[test]
    fn test_panic_below_threshold_ignores_esc_state() {
        // An armed Esc doesn't lower the bar: still need a full gesture.
        assert_eq!(decide_panic_action(4, 5, true), PanicAction::None);
    }

    #[test]
    fn test_stall_working_but_recent_output_clears() {
        // Spinner up but output flowed within the window → healthy.
        assert_eq!(
            decide_stall_action(300, true, 299, None, 30),
            StallAction::Clear
        );
    }

    #[test]
    fn test_stall_trips_to_esc_at_threshold() {
        // Spinner up, no output for >= timeout, Esc not yet sent → send Esc.
        assert_eq!(
            decide_stall_action(300, true, 300, None, 30),
            StallAction::SendEsc
        );
    }

    #[test]
    fn test_stall_waits_during_esc_grace() {
        // Esc sent 10s ago, grace 30s → keep waiting for recovery.
        assert_eq!(
            decide_stall_action(300, true, 360, Some(10), 30),
            StallAction::Wait
        );
    }

    #[test]
    fn test_stall_escalates_after_grace() {
        // Esc sent, grace elapsed, still stalled → force restart.
        assert_eq!(
            decide_stall_action(300, true, 400, Some(30), 30),
            StallAction::ForceRestart
        );
    }

    #[test]
    fn test_stall_recovers_after_esc_clears_arming() {
        // Esc worked: output resumed (idle dropped below timeout) → Clear, which
        // disarms stall_esc_sent_at so a later stall re-sends Esc fresh.
        assert_eq!(
            decide_stall_action(300, true, 5, Some(10), 30),
            StallAction::Clear
        );
    }

    #[test]
    fn test_is_stalled_no_poke() {
        // Never sent stdin → never stalled, regardless of output age.
        let now = Instant::now();
        let old = now.checked_sub(Duration::from_secs(60)).unwrap();
        assert!(!is_stalled(None, old, now, Duration::from_secs(3)));
    }

    #[test]
    fn test_is_stalled_poke_then_output() {
        // Output arrived AFTER the poke → responsive (twitched back).
        let now = Instant::now();
        let sent = now.checked_sub(Duration::from_secs(10)).unwrap();
        let output_after = now.checked_sub(Duration::from_secs(5)).unwrap();
        assert!(!is_stalled(
            Some(sent),
            output_after,
            now,
            Duration::from_secs(3)
        ));
    }

    #[test]
    fn test_is_stalled_poke_then_silence() {
        // Poked 10s ago, last output predates the poke, timeout 3s → stalled.
        let now = Instant::now();
        let sent = now.checked_sub(Duration::from_secs(10)).unwrap();
        let output_before = now.checked_sub(Duration::from_secs(12)).unwrap();
        assert!(is_stalled(
            Some(sent),
            output_before,
            now,
            Duration::from_secs(3)
        ));
    }

    #[test]
    fn test_is_stalled_within_window() {
        // Poked 1s ago with no output yet, but 3s window hasn't elapsed → not yet.
        let now = Instant::now();
        let sent = now.checked_sub(Duration::from_secs(1)).unwrap();
        let output_before = now.checked_sub(Duration::from_secs(2)).unwrap();
        assert!(!is_stalled(
            Some(sent),
            output_before,
            now,
            Duration::from_secs(3)
        ));
    }

    #[test]
    fn test_unified_stuck_is_or_of_detectors() {
        // update_unresponsive publishes is_stuck(poke, watchdog): either detector
        // alone trips the unified flag; only when neither holds is it clear.
        assert!(!is_stuck(false, false));
        assert!(is_stuck(true, false)); // poke-based responsiveness check tripped
        assert!(is_stuck(false, true)); // no-output stall watchdog tripped
        assert!(is_stuck(true, true));
    }

    #[test]
    fn test_watchdog_stalled_maps_every_non_clear_action() {
        // stall_watchdog_check feeds the unified flag via
        // `watchdog_stalled = action != StallAction::Clear`: a frozen spinner reads
        // as stuck whether we're about to Esc, waiting out the grace, or forcing a
        // restart; only Clear (healthy / recovered / idle-at-prompt) is not stuck.
        let grace = 30;
        // Clear cases → not stuck.
        assert_eq!(
            decide_stall_action(300, false, 999, None, grace),
            StallAction::Clear
        );
        assert_eq!(
            decide_stall_action(300, true, 5, Some(10), grace),
            StallAction::Clear
        );
        // Every recovery state → stuck (non-Clear).
        for action in [
            decide_stall_action(300, true, 300, None, grace), // SendEsc
            decide_stall_action(300, true, 360, Some(10), grace), // Wait
            decide_stall_action(300, true, 400, Some(30), grace), // ForceRestart
        ] {
            assert_ne!(action, StallAction::Clear);
            assert!(is_stuck(false, action != StallAction::Clear));
        }
    }

    #[test]
    fn test_find_char_boundary_ascii() {
        let s = "hello world";
        assert_eq!(find_char_boundary(s, 5), 5);
    }

    #[test]
    fn test_find_char_boundary_multibyte_exact() {
        // 门 is 3 bytes in UTF-8: E9 97 A8
        let s = "门";
        assert_eq!(find_char_boundary(s, 0), 0); // start of char
        assert_eq!(find_char_boundary(s, 3), 3); // end of char = len
    }

    #[test]
    fn test_find_char_boundary_multibyte_mid() {
        // "a门b" = [61, E9, 97, A8, 62]
        let s = "a门b";
        assert_eq!(find_char_boundary(s, 1), 1); // start of 门
        assert_eq!(find_char_boundary(s, 2), 4); // mid 门 -> skip to b
        assert_eq!(find_char_boundary(s, 3), 4); // mid 门 -> skip to b
        assert_eq!(find_char_boundary(s, 4), 4); // start of b
    }

    #[test]
    fn test_find_char_boundary_beyond_len() {
        let s = "hello";
        assert_eq!(find_char_boundary(s, 100), 5);
    }

    #[test]
    fn test_find_char_boundary_emoji() {
        // 🦀 is 4 bytes in UTF-8
        let s = "a🦀b";
        assert_eq!(find_char_boundary(s, 1), 1); // start of 🦀
        assert_eq!(find_char_boundary(s, 2), 5); // mid 🦀 -> skip to b
        assert_eq!(find_char_boundary(s, 3), 5);
        assert_eq!(find_char_boundary(s, 4), 5);
        assert_eq!(find_char_boundary(s, 5), 5); // start of b
    }

    #[test]
    fn test_split_off_with_find_char_boundary() {
        // Simulate the buffer truncation with Chinese characters
        let mut buf = String::new();
        for _ in 0..20000 {
            buf.push('门'); // 3 bytes each = 60000 bytes
        }
        let split_at = find_char_boundary(&buf, 50000);
        // Should not panic
        let tail = buf.split_off(split_at);
        assert!(!tail.is_empty());
        // split_at should be on a char boundary (multiple of 3 for 门)
        assert_eq!(split_at % 3, 0);
    }

    #[test]
    fn terminal_auto_replies_are_not_human_input() {
        for reply in [
            &b"\x1b[0n"[..],
            b"\x1b[12;40R",
            b"\x1b]11;rgb:ffff/ffff/ffff\x07",
            b"\x1b]10;rgb:0/0/0\x1b\\",
        ] {
            assert!(!is_human_input(reply), "{reply:?}");
        }
        for typed in [&b"ls\r"[..], b"\x1b[A", b"y", b"\x1b]0;title\x07"] {
            assert!(is_human_input(typed), "{typed:?}");
        }
    }

    #[test]
    fn mixed_csi_and_osc_replies_in_one_chunk_are_not_human_input() {
        assert!(!is_human_input(
            b"\x1b[12;40R\x1b]11;rgb:ffff/ffff/ffff\x07"
        ));
        assert!(is_human_input(
            b"\x1b[12;40R\x1b]11;rgb:ffff/ffff/ffff\x07y"
        ));
    }

    #[test]
    fn replies_split_across_reads_are_not_human_input() {
        let mut t = StdinReplyTracker::default();
        assert!(!t.is_human(b"\x1b[12;"));
        assert!(!t.is_human(b"40R"));
        assert!(t.is_human(b"a"), "nothing is held back afterwards");

        let mut t = StdinReplyTracker::default();
        assert!(!t.is_human(b"\x1b[12;40R\x1b]11;rgb:ff"));
        assert!(!t.is_human(b"ff/ffff/ffff\x07"));

        // Normal text after a held prefix flushes it as typing.
        let mut t = StdinReplyTracker::default();
        assert!(!t.is_human(b"\x1b[12;"));
        assert!(t.is_human(b"hello"));

        // A bare Escape and a complete key sequence are never held.
        let mut t = StdinReplyTracker::default();
        assert!(t.is_human(b"\x1b"));
        assert!(t.is_human(b"\x1b[A"));

        // The held prefix is bounded.
        let mut t = StdinReplyTracker::default();
        let mut long = b"\x1b]11;".to_vec();
        long.extend(std::iter::repeat_n(b'a', 200));
        assert!(t.is_human(&long));
    }

    use std::sync::Mutex;
    static STORED: Mutex<Vec<String>> = Mutex::new(Vec::new());
    fn record_store(_cwd: &str, id: &str) {
        STORED.lock().unwrap().push(id.to_string());
    }

    const UPDATE_TRANSCRIPT: &str = "\x1b[?1049h\x1b[1mUpdate available\x1b[0m\r\n1. Update now\r\n2. Skip\r\n\x1b[?1049l\r\nUpdating Codex via `test package manager`...\r\n\u{1f389} Update ran successfully! Please restart Codex.\r\n";

    #[tokio::test]
    async fn post_exit_drain_captures_the_codex_session_id() {
        let mut h = Harness::with_cli("codex");
        h.ctx.codex_session_store = record_store;
        // The same call the exit drain makes: record_output, not handle_output.
        h.ctx
            .record_output("resume 123e4567-e89b-42d3-a456-426614174000\r\n", &h.tx)
            .await;
        assert!(h.ctx.codex_session_found);
        assert_eq!(
            STORED.lock().unwrap().as_slice(),
            ["123e4567-e89b-42d3-a456-426614174000"]
        );
    }

    #[tokio::test]
    async fn noninteractive_codex_skips_startup_update_detection() {
        let mut interactive = Harness::with_cli("codex");
        interactive
            .ctx
            .record_output(UPDATE_TRANSCRIPT, &interactive.tx)
            .await;
        assert!(interactive.ctx.detect_codex_startup_update());

        let mut exec = Harness::with_cli("codex");
        exec.ctx.codex_startup_update_eligible = false;
        exec.ctx.record_output(UPDATE_TRANSCRIPT, &exec.tx).await;
        assert!(!exec.ctx.detect_codex_startup_update());
        assert!(!exec.ctx.codex_update_prompt_seen && !exec.ctx.codex_update_started);
    }

    #[tokio::test]
    async fn explicit_codex_update_never_restarts() {
        // Eligibility exactly as main.rs derives it for `codex update`.
        let mut h = Harness::with_cli("codex");
        h.ctx.codex_startup_update_eligible =
            !crate::is_noninteractive_codex_invocation("codex", &["update".to_string()]);
        assert!(!h.ctx.codex_startup_update_eligible);
        h.ctx.record_output(UPDATE_TRANSCRIPT, &h.tx).await;
        assert!(!h.ctx.detect_codex_startup_update());
        assert!(!h.ctx.completed_codex_startup_update());
    }

    #[test]
    fn labelled_session_id_must_directly_follow_the_label() {
        assert_eq!(
            labelled_codex_session_id(
                "codex resume --last failed; request-id: 12345678-1234-4123-8123-123456789abc"
            ),
            None
        );
        for line in [
            "codex resume 12345678-1234-4123-8123-123456789abc",
            "Session ID: 12345678-1234-4123-8123-123456789abc",
            "session id: \"12345678-1234-4123-8123-123456789abc\"",
        ] {
            assert_eq!(
                labelled_codex_session_id(line).as_deref(),
                Some("12345678-1234-4123-8123-123456789abc"),
                "{line}"
            );
        }
    }

    static STORED_UPDATER: Mutex<Vec<String>> = Mutex::new(Vec::new());
    fn record_store_updater(_cwd: &str, id: &str) {
        STORED_UPDATER.lock().unwrap().push(id.to_string());
    }

    #[tokio::test]
    async fn updater_uuids_are_not_codex_sessions() {
        let mut h = Harness::with_cli("codex");
        h.ctx.codex_session_store = record_store_updater;
        let transcript = "\x1b[?1049h\x1b[1mUpdate available\x1b[0m\r\n1. Update now\r\n2. Skip\r\n\x1b[?1049l\r\nUpdating Codex via `test package manager`...\r\nrequest-id: 12345678-1234-4123-8123-123456789abc\r\n\u{1f389} Update ran successfully! Please restart Codex.\r\n";
        h.ctx.record_output(transcript, &h.tx).await;
        assert!(!h.ctx.codex_session_found);
        assert!(STORED_UPDATER.lock().unwrap().is_empty());
        // The startup-update restart still triggers.
        assert!(h.ctx.detect_codex_startup_update());
    }

    // One capture sink per test: tests run in parallel, so none may share state.
    macro_rules! store_probe {
        ($stored:ident, $record:ident) => {
            static $stored: Mutex<Vec<String>> = Mutex::new(Vec::new());
            fn $record(_cwd: &str, id: &str) {
                $stored.lock().unwrap().push(id.to_string());
            }
        };
    }
    store_probe!(STORED_RESUME, record_store_resume);
    store_probe!(STORED_SPLIT, record_store_split);
    store_probe!(STORED_LARGE, record_store_large);
    store_probe!(STORED_REQUEST, record_store_request);
    store_probe!(STORED_EXEC, record_store_exec);

    #[tokio::test]
    async fn a_request_uuid_before_the_label_is_not_the_session() {
        let mut h = Harness::with_cli("codex");
        h.ctx.codex_session_store = record_store_request;
        h.ctx
            .record_output(
                "\x1b[?1049h\x1b[1mUpdate available\x1b[0m\r\n1. Update now\r\n2. Skip\r\n",
                &h.tx,
            )
            .await;
        h.ctx
            .record_output(
                "\x1b[?1049l\r\n12345678-1234-4123-8123-123456789abc\rcodex resume 123e4567-e89b-42d3-a456-426614174333\r\n",
                &h.tx,
            )
            .await;
        assert_eq!(
            STORED_REQUEST.lock().unwrap().as_slice(),
            ["123e4567-e89b-42d3-a456-426614174333"]
        );
    }

    #[test]
    fn picker_escapes_are_detected_between_the_heading_words() {
        assert!(picker_drawn_with_escapes(
            "Update \x1b[1mavailable\x1b[0m\r\n1. Update now\r\n"
        ));
        assert!(picker_drawn_with_escapes(
            "\x1b[1mUpdate available\x1b[0m\r\n1. Update now\r\n"
        ));
        assert!(!picker_drawn_with_escapes(
            "Update available\r\n1. Update now\r\n"
        ));
    }

    #[tokio::test]
    async fn inline_startup_update_picker_triggers_restart() {
        let mut h = Harness::with_cli("codex");
        // `--no-alt-screen`: styled picker, no \x1b[?1049h.
        let transcript = "\x1b[1mUpdate available\x1b[0m\r\n1. Update now\r\n2. Skip\r\n\x1b[2K\r\nUpdating Codex via `test package manager`...\r\n\u{1f389} Update ran successfully! Please restart Codex.\r\n";
        h.ctx.record_output(transcript, &h.tx).await;
        assert!(!h.ctx.used_alt_screen);
        assert!(h.ctx.detect_codex_startup_update());
        // A plain echoed transcript (no escapes) is still rejected.
        let mut plain = Harness::with_cli("codex");
        plain
            .ctx
            .record_output(&strip_ansi_escapes::strip_str(transcript), &plain.tx)
            .await;
        assert!(!plain.ctx.detect_codex_startup_update());
    }

    #[tokio::test]
    async fn skipped_update_still_captures_the_resume_session() {
        let mut h = Harness::with_cli("codex");
        h.ctx.codex_session_store = record_store_resume;
        h.ctx
            .record_output(
                "\x1b[?1049h\x1b[1mUpdate available\x1b[0m\r\n1. Update now\r\n2. Skip\r\n",
                &h.tx,
            )
            .await;
        assert!(h.ctx.codex_update_prompt_seen);
        // User skips; Codex exits with its resume hint before any session-UI string.
        h.ctx
            .record_output(
                "\x1b[?1049l\r\nTo continue this session, run codex resume 123e4567-e89b-42d3-a456-426614174111\r\n",
                &h.tx,
            )
            .await;
        assert_eq!(
            STORED_RESUME.lock().unwrap().as_slice(),
            ["123e4567-e89b-42d3-a456-426614174111"]
        );
    }
    #[tokio::test]
    async fn skipped_update_still_captures_the_resume_session_across_split_reads() {
        let mut h = Harness::with_cli("codex");
        h.ctx.codex_session_store = record_store_split;
        h.ctx
            .record_output(
                "\x1b[?1049h\x1b[1mUpdate available\x1b[0m\r\n1. Update now\r\n2. Skip\r\n",
                &h.tx,
            )
            .await;
        assert!(h.ctx.codex_update_prompt_seen);
        // The hint is split between two PTY reads: label first, UUID second.
        h.ctx
            .record_output(
                "\x1b[?1049l\r\nTo continue this session, run codex resume ",
                &h.tx,
            )
            .await;
        assert!(STORED_SPLIT.lock().unwrap().is_empty());
        h.ctx
            .record_output("123e4567-e89b-42d3-a456-426614174222\r\n", &h.tx)
            .await;
        assert_eq!(
            STORED_SPLIT.lock().unwrap().as_slice(),
            ["123e4567-e89b-42d3-a456-426614174222"]
        );
    }

    #[tokio::test]
    async fn noninteractive_runs_only_persist_labelled_session_ids() {
        let mut h = Harness::with_cli("codex");
        h.ctx.codex_startup_update_eligible = false;
        h.ctx.codex_session_store = record_store_exec;
        // The final (post-exit drained) plain text carries an unrelated bare UUID.
        h.ctx
            .record_output("result: 12345678-1234-4123-8123-123456789abc\r\n", &h.tx)
            .await;
        assert!(!h.ctx.codex_session_found);
        assert!(STORED_EXEC.lock().unwrap().is_empty());
        // Codex's own resume hint still counts.
        h.ctx
            .record_output(
                "codex resume 123e4567-e89b-42d3-a456-426614174444\r\n",
                &h.tx,
            )
            .await;
        assert_eq!(
            STORED_EXEC.lock().unwrap().as_slice(),
            ["123e4567-e89b-42d3-a456-426614174444"]
        );
    }
    #[tokio::test]
    async fn labelled_session_id_at_the_start_of_a_large_chunk_is_captured() {
        let mut h = Harness::with_cli("codex");
        h.ctx.codex_session_store = record_store_large;
        h.ctx
            .record_output(
                "\x1b[?1049h\x1b[1mUpdate available\x1b[0m\r\n1. Update now\r\n2. Skip\r\n",
                &h.tx,
            )
            .await;
        let chunk = format!(
            "\x1b[?1049l\r\nsession id: 123e4567-e89b-42d3-a456-426614174333\r\n{}",
            "x".repeat(2000)
        );
        h.ctx.record_output(&chunk, &h.tx).await;
        assert_eq!(
            STORED_LARGE.lock().unwrap().as_slice(),
            ["123e4567-e89b-42d3-a456-426614174333"]
        );
    }
}
