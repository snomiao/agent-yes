/**
 * Is this /api/send payload PURELY terminal auto-reply chatter — the responses
 * a viewer's xterm generates to the agent TUI's protocol queries (Cursor
 * Position Report incl. the DECXCPR `?`-prefixed form, Device Attributes,
 * Device Status Report) — rather than a keystroke?
 *
 * Used by the serve daemon to keep such writes out of `last_stdin_at`, so a
 * redraw/resize (or a TUI polling `ESC[?6n` every render) can't pin the
 * console's stdin-flash + stdin age at "just typed".
 *
 * Anchored over ONE-OR-MORE replies: a burst of queries (e.g. tail replay on
 * viewer attach) is answered in a single onData chunk, so several replies
 * arrive concatenated in one payload. Real typing — including arrow keys like
 * `ESC[A` — never matches any alternative.
 */
export const isTerminalReply = (s: string): boolean =>
  /^(?:\x1b\[(?:\??\d+(?:;\d+)*R|\?[\d;]*c|>[\d;]*c|\d*n))+$/.test(s);

/**
 * Is this payload nothing but replies a terminal sends UNPROMPTED BY ANY PERSON —
 * answers to queries the application itself made?
 *
 * Deliberately NARROWER than `isTerminalReply`, even though it also covers OSC
 * colour replies, because the two answer different questions. `isTerminalReply`
 * decides whether to refresh `last_stdin_at`; being wrong there mislabels a
 * console as "just typed". This one decides whether a byte is stored in the
 * message log at all; being wrong here DELETES SOMETHING A PERSON DID. Where a
 * shape is ambiguous, this predicate declines.
 *
 * Two families that `isTerminalReply` accepts are excluded for exactly that
 * reason, and the exclusions are measurements, not caution:
 *
 *  - PLAIN CPR `ESC[<n>;<n>R`. xterm's modified F3 is `ESC[1;<mod>R` — the same
 *    shape. "Only the final byte separates an input from a reply" is false: `R`
 *    ends both. Measured over 128,827 stored rows, plain CPR appears ONCE while
 *    the `?`-prefixed DECXCPR form — which no key can produce — appears 46,693
 *    times. Keeping plain CPR buys one row and costs a real keypress.
 *  - SGR MOUSE `ESC[<b;x;yM|m`. `M` is press/wheel/motion and `m` is release, so
 *    a person clicking a button inside a TUI emits the same bytes as the pointer
 *    drifting across it. 36,616 rows, the second largest family — and no shape
 *    separates the deliberate click from the drift. A discriminator has to come
 *    from the producer, which is the only place the intent is known.
 */
export const isUnpromptedTerminalReply = (s: string): boolean =>
  /^(?:\x1b\[(?:\?\d+(?:;\d+)*R|\?[\d;]*c|>[\d;]*c|\d*n)|\x1b\](?:10|11|12|4;\d+);rgb:[0-9a-fA-F]{1,4}(?:\/[0-9a-fA-F]{1,4})*(?:\x1b\\|\x07))+$/.test(
    s,
  );

/**
 * Should /api/send discard this write instead of putting it on the agent's FIFO?
 *
 * Yes for a `raw` payload that is purely unambiguous CPR / DA / DSR replies. The agent's
 * wrapper already answers those queries itself (ts/xterm-proxy.ts, rs/src/vterm.rs),
 * so each attached console viewer's xterm answering too only adds duplicate or
 * late replies. A late `ESC[<r>;<c>R` that the TUI is no longer waiting for can
 * be split by its escape-timeout parser and leave a stray `R` in the input box.
 * Plain CPR shares its encoding with modified F3 keys. Preserve those bytes
 * unless the producer can identify them as replies. Only `raw` writes qualify.
 */
export const isRedundantViewerReply = (raw: boolean, s: string): boolean =>
  raw && isTerminalReply(s) && isUnpromptedTerminalReply(s);

/**
 * Is this PTY OUTPUT chunk nothing but terminal QUERIES — requests the agent's
 * TUI makes of its terminal (cursor position incl. DECXCPR `ESC[?6n`, device
 * status, device attributes, XTVERSION, the kitty keyboard query, DECRQM, OSC
 * colour queries) — with nothing that draws?
 *
 * The runtime skips such chunks when appending to the raw log. They change
 * nothing on screen, so the replay is identical, and the wrapper still answers
 * them (ts/xterm-proxy.ts). Logging them broke the fleet's activity clock: the
 * log's mtime is what serve's `last_active_at` / active-idle status and `ay ls`
 * read, and an idle Claude Code polls `ESC[?6n` about five times a second, so
 * every idle Claude read as "active, 0s ago".
 *
 * Strict by design, mirroring rs/src/vterm.rs `is_query_only`: look-alikes that
 * SET state (`ESC[>4;2n` XTMODKEYS, `ESC[>1u` kitty push, `ESC[2 q` cursor
 * style) don't match, and any text, SGR, cursor move or split sequence makes
 * the chunk real output.
 */
export const isTerminalQueryOnly = (s: string): boolean =>
  /^(?:\x1b\[(?:\??\d*n|[>=]?0?c|>0?q|\?u|\??\d+\$p)|\x1b\](?:1\d|4;\d+);\?(?:\x07|\x1b\\))+$/.test(
    s,
  );

const CSI_REPLY = String.raw`\x1b\[(?:\??\d+(?:;\d+)*R|\?[\d;]*c|>[\d;]*c|\d*n)`;
const OSC_REPLY = String.raw`\x1b\](?:10|11|12|4;\d+);rgb:[0-9a-fA-F]{1,4}(?:\/[0-9a-fA-F]{1,4})*(?:\x1b\\|\x07)`;
const REPLY_CHATTER_RE = new RegExp(`^(?:${CSI_REPLY}|${OSC_REPLY})+$`);

/**
 * Is this chunk nothing but terminal auto-replies of EITHER family (CSI reports and
 * OSC colour replies), in any order and mix? A terminal answers a burst of queries in
 * one chunk, so `ESC[12;40R` + `ESC]11;rgb:…BEL` can arrive together. Mirrors Rust
 * `is_terminal_reply`.
 */
export const isTerminalReplyChatter = (s: string): boolean => REPLY_CHATTER_RE.test(s);

/** Most bytes of an unfinished reply held back between two stdin reads. */
export const MAX_PENDING_REPLY = 128;

// An unfinished CSI (`ESC[` + params) or OSC (`ESC]` … without BEL / ST) at the very end.
// oxlint-disable-next-line no-control-regex -- matching ESC is the point
const INCOMPLETE_REPLY_TAIL_RE = /(?:\x1b\[[\d;?>]*|\x1b\](?:(?!\x07|\x1b\\)[^])*)$/;

/**
 * Classifies consecutive stdin reads as human typing or terminal chatter, carrying a
 * small bounded prefix when a read ends in the middle of a reply (`ESC[12;` then
 * `40R`). A bare ESC is never held: it is the Escape key.
 */
export class StdinReplyTracker {
  private pending = "";
  /** True when this chunk contains something a person typed. */
  isHuman(chunk: string): boolean {
    const text = this.pending + chunk;
    this.pending = "";
    if (isTerminalReplyChatter(text)) return false;
    const m = INCOMPLETE_REPLY_TAIL_RE.exec(text);
    if (m && m[0].length <= MAX_PENDING_REPLY) {
      const head = text.slice(0, m.index);
      if (head === "" || isTerminalReplyChatter(head)) {
        this.pending = m[0];
        return false;
      }
    }
    return true;
  }
}

/**
 * Does a daemon write count as meaningful input (stamps `.input` / last_stdin_at)?
 * Not when it is purely terminal auto-replies: cursor/DA/DSR reports, or OSC colour
 * replies (`ESC]11;rgb:…BEL`), which an xterm answers without any person typing.
 * The write itself is never discarded here; this only decides the activity stamp.
 */
export const isMeaningfulSendInput = (s: string): boolean =>
  !isTerminalReply(s) && !isUnpromptedTerminalReply(s) && !isTerminalReplyChatter(s);
