/**
 * Composer guard for `ay send`: never type into, append to, or submit a draft
 * someone else left in the target's input box.
 *
 * Why: a terminal shared by a human and by other agents' `ay send` has ONE
 * composer. Observed 2026-10-08: a human had typed "btw how" and paused; a lane's
 * report was pasted after it and Enter submitted both as one turn, so the human's
 * half-written message went out early, fused with the report, and the rest of it
 * was lost. The stdin-activity backoff (isUserTyping) cannot see this: it only
 * knows when the last key was pressed, not whether text is still sitting there.
 *
 * So the send path reads the composer off the rendered screen first. When it
 * holds real input, the message is parked in a per-target file queue and a
 * single detached drainer delivers it once the composer is empty again.
 *
 * Telling a draft from ghost text: Claude Code renders its prompt suggestion
 * (and the "Press up to edit queued messages" hint) with SGR 2 (dim/faint) in the
 * default colour; typed or pasted input is drawn without SGR 2. Measured on the
 * raw PTY log of a live lane: the suggestion frame is `ESC[2mwater the plants
 * ESC[22m` on the prompt row, while typed text on the same row is plain. Colour
 * is not used: typed input is drawn in the default colour, exactly like the
 * ghost, and the user's theme changes the palette but not the SGR 2 attribute.
 * Inverse cells are ignored too: a TUI that paints its own cursor as an inverse
 * block over the first ghost character must not turn a suggestion into a draft.
 */
import { createHash, randomBytes } from "crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "fs/promises";
import path from "path";
import { agentYesHome } from "./agentYesHome.ts";

/** One rendered terminal cell, reduced to what the guard needs. */
export interface ComposerCell {
  ch: string;
  dim: boolean;
  inverse: boolean;
  /** Drawn in a non-default foreground colour (Claude's footer is; typed text is not). */
  colored: boolean;
  /** Drawn in bright black (SGR 90): agy's input-row notices; typed text is not. */
  gray?: boolean;
}

/** A rendered row: its plain text plus per-cell attributes. */
export interface ComposerRow {
  text: string;
  cells: ComposerCell[];
}

export type ComposerState =
  /** Nothing typed: an empty prompt, possibly showing dim ghost text. */
  | { kind: "empty"; ghost: boolean }
  /** Real input is sitting in the composer. `chars` counts the real cells. */
  | {
      kind: "draft";
      chars: number;
      /** The draft is a whole `ay send` envelope with this nonce (see ownEnvelopeNonce). */
      own?: string;
      /** An agy selection list is open under it: Enter would pick from the list. */
      picker?: true;
    }
  /** No composer is visible (menu, trust dialog, unknown CLI screen). */
  | { kind: "unknown"; reason: string }
  /**
   * Text was read under a prompt row, but Claude Code's composer box is not on
   * screen (a dialog, or no box in any window rendered), so it may be an old
   * turn rather than a draft. Parks like a draft; unlike "unknown", which sends.
   * `picker`: an agy selection dialog is open (see AGY_PICKER_HINT_RE), which
   * nothing may press Enter on for the user: Enter would pick its highlighted item.
   */
  | { kind: "hidden"; reason: string; picker?: true };

const PROMPT_RE = /^\s*[❯›»]($|\s)/u;
// agy (Antigravity CLI) draws its input row with a plain ASCII `>`. Only for the
// CLIs listed here: in Claude/Codex transcripts a `> ` row is a markdown quote.
const ASCII_PROMPT_RE = /^\s*[❯›»>]($|\s)/u;
const ASCII_PROMPT_CLIS = new Set(["agy"]);
/** A row with its leading prompt glyph (and the space after it) removed. */
export function stripPromptGlyph(line: string, cli?: string): string {
  return line.replace(cli && ASCII_PROMPT_CLIS.has(cli) ? /^\s*[❯›»>]\s*/u : /^\s*[❯›»]\s*/u, "");
}
/**
 * Known placeholder/hint texts per CLI, matched by text when the screen carries
 * no colour info (TERM=dumb draws no SGR at all, so a gray/dim hint reads as
 * typed input). Only an exact match of the whole input row counts, so a real
 * draft that merely contains the hint is still a draft.
 */
export const KNOWN_COMPOSER_HINTS: Record<string, RegExp[]> = {
  agy: [/^Auto mode: edits & safe commands auto-approved \(shift\+tab to cycle\)$/u],
  claude: [/^Press up to edit queued messages$/u],
};

/** Is this prompt-row text (glyph already stripped) a known hint of this CLI? */
export function isKnownComposerHint(text: string, cli?: string): boolean {
  const t = text.trim();
  return !!cli && t !== "" && (KNOWN_COMPOSER_HINTS[cli] ?? []).some((re) => re.test(t));
}
/** The input-row matcher for a CLI (see ASCII_PROMPT_CLIS). */
export function promptRe(cli?: string): RegExp {
  return cli && ASCII_PROMPT_CLIS.has(cli) ? ASCII_PROMPT_RE : PROMPT_RE;
}
// Same chrome inspectSubmission stops at: the separator rule under the box and
// the Claude/Codex footer rows.
const SEPARATOR_RE = /^\s*[─━]{3,}/u;
const BARE_RULE_RE = /^\s+[─━]{3,}\s*$/u;
// Terminal chrome is an UNINDENTED rule; an indented or labelled one (`  ─── section`)
// is a line of the draft itself.
const CHROME_RULE_RE = /^[─━]{3,}/u;
const FOOTER_RE =
  /^\s*(?:·\s*)?(?:[←→] .*agents|\? for shortcuts|esc to interrupt|ctrl\+t to|GPT-[^·]*·|gpt-[^·]*·|⏵⏵|⏸|⏎ send|\d+% context left)/iu;
// Claude Code's status footer often LEADS with other `·`-separated segments
// ("1 shell · esc to interrupt · ← 2 agents · ↓ to manage", "PR #12 · 2 shells ·
// ← for agents · …", "shell, 1 monitor · …"), and ink's partial redraws can leave
// it garbled ("1       · esc to …", "↓ t…"). Unmatched, the whole row was
// counted as a 20-40 char draft and every send to an idle lane was parked. So a
// row is also the footer when any later segment is one of its fixed hints, or
// when only the mode label's "(shift+tab to cycle)" tail survived the redraw.
// Unanchored, that could also match a draft line that happens to contain
// "· esc to interrupt", so the draft check only accepts it on a row drawn
// entirely in colour, as the footer is — typed input is in the default colour.
const FOOTER_SEGMENT_RE = /·\s*(?:[←→] .*agents?|↓ |esc to interrupt)|\(shift\+tab to /u;

// agy lists running subagents and background tasks below the composer's bottom
// rule (`  ● Agent(self: Worker) ...`). When ArrowDown focuses a row, agy marks
// it with a leading `>` (`> ● Agent(self: Worker) ...`) — which must not be
// confused with the `>` input prompt row, and must be unfocused before Enter.
const AGY_FOCUSED_SUBAGENT_RE = /^\s*[>›▸]\s*●(?:\s|$)/u;
const AGY_VIEWER_BACK_RE = /\besc\s+back\b/i;
const AGY_VIEWER_ACTION_RE = /\bshift\+k\s+kill\b|↑\/↓\s+scroll\b/i;

// agy's selection pickers mark the highlighted item with a leading `>` as well:
// the completion list it opens under the composer's bottom rule while a `/…`
// command is typed (`> Model X (Medium)   model-x-medium`), and full dialogs
// such as the one a bare `/model` opens. Both end with a key-hint row
// (`↑/↓ Navigate · enter Select · tab Complete`, `Keyboard: ↑/↓ Navigate
// ←/→ Effort  enter Select  esc Go Back`). Read as the input row, that item hid
// the typed command from submission confirmation, so every slash command sent
// to agy was reported NOT SUBMITTED although agy had run it. Anchored at the
// row start so a draft that merely quotes the hint is not taken for one.
const AGY_PICKER_HINT_RE = /^\s*(?:Keyboard:\s*)?↑\/↓\s+Navigate\b.*\benter\s+Select\b/iu;

/**
 * The rows of an open agy picker as `[from, to)`: from under the last rule
 * above its key-hint row down to that row. Null when no picker is open. A
 * picker opened by typing sits under the composer box, so the box's own prompt
 * row stays outside the span. agy hides its task list while a picker is open,
 * so only the footer follows the hint row: a hint-like row with a rule under
 * it is text inside a box (a draft quoting the hint), not a picker.
 */
function agyPickerSpan(texts: string[]): [number, number] | null {
  const hint = texts.findLastIndex((t) => AGY_PICKER_HINT_RE.test(t));
  if (hint < 0 || texts.some((t, i) => i > hint && SEPARATOR_RE.test(t))) return null;
  const rule = texts.findLastIndex((t, i) => i < hint && SEPARATOR_RE.test(t));
  return [rule + 1, hint];
}

function isPromptRow(line: string, cli?: string): boolean {
  return promptRe(cli).test(line) && !(cli === "agy" && AGY_FOCUSED_SUBAGENT_RE.test(line));
}

/** Tests row `i` of `texts` for a prompt row, never an item of an open agy picker. */
function promptRowTest(texts: string[], cli?: string): (i: number) => boolean {
  const picker = cli === "agy" ? agyPickerSpan(texts) : null;
  return (i) => isPromptRow(texts[i]!, cli) && !(picker && i >= picker[0] && i < picker[1]);
}

/**
 * The composer's prompt row among plain-text rows (oldest first), or -1.
 * Claude Code boxes its composer, so the prompt is the row directly under the
 * LAST rule that has a prompt row under it — a `›`/`❯` that merely starts a
 * line of a multi-line draft is inside the box, not a second prompt. Without
 * any box (Codex) it is the last prompt-looking row. Shared by the draft check
 * and by submission confirmation, so both agree on where history ends.
 */
export function composerPromptRow(texts: string[], cli?: string): number {
  const isPrompt = promptRowTest(texts, cli);
  for (let i = texts.length - 2; i >= 0; i--) {
    if (SEPARATOR_RE.test(texts[i]!) && isPrompt(i + 1)) return i + 1;
  }
  return texts.findLastIndex((_, i) => isPrompt(i));
}

/**
 * The rows whose text tells an edited draft from an untouched one. A boxed
 * composer (Claude, agy) is covered from its prompt row, or the bottom 8 rows
 * if that reaches further up. An unboxed one (Codex) has no rule to bound it:
 * walk up from the prompt row through the contiguous non-blank, non-rule draft
 * block (a tall draft, `›`-prefixed continuation lines included) and over blank
 * rows (and unprefixed middle paragraphs) up to the draft's `›`-led first paragraph, so streaming output or a finished
 * turn above a blank separator never perturbs the fingerprint. With no prompt
 * row on screen, every row counts.
 */
export function composerFingerprintRows(texts: string[], cli?: string): string[] {
  const promptIdx = composerPromptRow(texts, cli);
  if (promptIdx < 0) return texts;
  if (cli && BOXED_COMPOSER_CLIS.has(cli))
    return texts.slice(Math.min(promptIdx, Math.max(0, texts.length - 8)));
  // A gap is a blank row or a bare rule (`  ───`): a draft may contain either, so
  // both are climbed over (tentatively, like unprefixed paragraphs below).
  const blank = (i: number) => texts[i]!.trim() === "" || BARE_RULE_RE.test(texts[i]!);
  const paragraphTop = (from: number) => {
    let t = from;
    while (t > 0 && !blank(t - 1) && !CHROME_RULE_RE.test(texts[t - 1]!)) t--;
    return t;
  };
  let top = paragraphTop(promptIdx);
  // A multi-paragraph draft has blank lines inside it, and its middle paragraphs
  // need not start with a prompt glyph. Climb over blank rows through ordinary
  // paragraphs, but only commit to them once a prompt-led paragraph (the draft's
  // first line) is reached: unprefixed text with no prompt above it is output,
  // not draft. Turn output (`•` bullets at column 0; a draft's own bullets sit
  // indented under the prompt), rules and chrome end the climb.
  let probe = top;
  let ambiguous = false;
  for (;;) {
    let b = probe;
    while (b > 0 && blank(b - 1)) b--;
    if (b === probe || b === 0) break;
    const t = paragraphTop(b - 1);
    const para = texts.slice(t, b);
    // Footer-like text inside a draft paragraph (an indented `  ? for shortcuts`
    // quoted in the draft) is content; only a paragraph made purely of chrome is.
    // Genuine chrome starts in column 0; an indented footer-like line is ambiguous
    // (quoted draft text), so it is climbed over and the bottom-8 window kept below.
    const pureChrome = para.every((r) => /^\S/u.test(r) && FOOTER_RE.test(r));
    if (para.some((r) => /^[•◦]/u.test(r) || CHROME_RULE_RE.test(r)) || pureChrome) break;
    if (para.some((r) => FOOTER_RE.test(r))) ambiguous = true;
    probe = t;
    if (isPromptRow(texts[t]!, cli)) top = t;
  }
  // The computed draft boundary itself: streaming status above a short draft near
  // the bottom must never be pulled into the fingerprint.
  // ...except when the boundary was ambiguous: then keep the bottom-8 window too.
  return texts.slice(ambiguous ? Math.min(top, Math.max(0, texts.length - 8)) : top);
}

/**
 * Is `agy` currently inside the subagent detail overlay (no composer box on
 * screen, footer showing `esc back` with `shift+k kill` or `↑/↓ scroll`)?
 */
export function isAgySubagentViewer(rows: string[]): boolean {
  if (composerBoxed(rows, "agy", true)) return false;
  const footer = rows
    .filter((t) => t.trim())
    .slice(-6)
    .join("\n");
  return AGY_VIEWER_BACK_RE.test(footer) && AGY_VIEWER_ACTION_RE.test(footer);
}

/**
 * Does an `agy` screen currently focus a subagent or background-task row below
 * the composer box (e.g. `> ● Agent(self: Worker) ...`)? When focused, Enter
 * opens the subagent detail viewer instead of submitting the prompt.
 */
export function hasAgyFocusedSubagentRow(rows: string[]): boolean {
  const prompt = composerPromptRow(rows, "agy");
  if (prompt >= 0) {
    const close = rows.findIndex((t, i) => i > prompt && SEPARATOR_RE.test(t));
    if (close < 0) return false;
    return rows.slice(close + 1).some((t) => AGY_FOCUSED_SUBAGENT_RE.test(t));
  }
  if (isAgySubagentViewer(rows)) return false;
  const tail = rows.filter((t) => t.trim()).slice(-(MAX_ROWS_BELOW_AGY_BOX + 2));
  return tail.some((t) => AGY_FOCUSED_SUBAGENT_RE.test(t));
}

/**
 * The nonce of an `ay send` envelope sitting whole in the input box — its
 * `<ay-msg NONCE …` header on the prompt row and its `</ay-msg NONCE>` closer as
 * the last text above the footer — or null. That is ay's own message whose Enter
 * was swallowed, not someone's draft, however many rows it spans.
 */
export function ownEnvelopeNonce(texts: string[], cli?: string): string | null {
  const prompt = composerPromptRow(texts, cli);
  if (prompt < 0) return null;
  const header = stripPromptGlyph(texts[prompt]!, cli);
  const tagged = /^<(ay-(?:remote-)?msg-([0-9a-f]{8}))\s/.exec(header);
  const xml = /^<(ay-(?:remote-)?msg) id="([0-9a-f]{8})"/.exec(header);
  const nonce = tagged?.[2] ?? xml?.[2] ?? /^<ay-msg ([0-9a-f]{8}) /.exec(header)?.[1];
  if (!nonce) return null;
  const close = texts.findLastIndex(
    (t, i) =>
      i > prompt &&
      (tagged
        ? t.trim() === `</${tagged[1]}>`
        : xml
          ? t.trim() === `</${xml[1]}>` && texts[i - 1]?.trim() === `<!-- ay-end id="${nonce}" -->`
          : t.trim() === `</ay-msg ${nonce}>`),
  );
  if (close < 0) return null;
  const below = texts.slice(close + 1).filter((t) => t.trim());
  const isPrompt = promptRowTest(texts, cli);
  if (below.length > MAX_ROWS_BELOW_AGY_BOX || texts.some((_, i) => i > close && isPrompt(i)))
    return null;
  return nonce;
}

/**
 * Is Claude Code's composer box the bottom of the screen: a rule directly above a
 * prompt row, at most a few draft rows (none of them another prompt) up to the
 * rule or footer that closes the box, and below that nothing but a few footer
 * rows? A box a partial redraw left open does not count: what is under its
 * prompt cannot be told from history, so the caller looks further back. When it is not, composerPromptRow either fell back to the last
 * prompt-looking row (on a Claude screen, possibly an old turn in the transcript)
 * or found a box that history has since been drawn under, so it is a stale one.
 * A real draft longer than MAX_DRAFT_ROWS fails too and reads "hidden", which
 * parks the send just as a draft does.
 */
export function composerBoxed(texts: string[], cli?: string, needRule = true): boolean {
  const prompt = composerPromptRow(texts, cli);
  if (prompt < 0) return false;
  // Codex draws no rule above its composer; its footer under the prompt row is
  // what shows the live composer rather than an echoed `›` message in history.
  if (needRule && (prompt < 1 || !SEPARATOR_RE.test(texts[prompt - 1]!))) return false;
  const nonBlank = (rows: string[]) => rows.filter((t) => t.trim());
  const close = texts.findIndex((t, i) => i > prompt && isComposerChrome(t));
  if (close < 0) return false;
  // agy's box is closed by a rule and has its task list (a few rows, a rule) and
  // footer under it. Its past turns are drawn as a rule over a `> …` row too, so
  // a box closed only by the footer is an old turn left above a partial redraw.
  const agy = cli === "agy";
  if (agy && !SEPARATOR_RE.test(texts[close]!)) return false;
  const inside = nonBlank(texts.slice(prompt + 1, close));
  const below = nonBlank(texts.slice(close + 1));
  const isPrompt = promptRowTest(texts, cli);
  return (
    inside.length <= MAX_DRAFT_ROWS &&
    below.length <= (agy ? MAX_ROWS_BELOW_AGY_BOX : MAX_ROWS_BELOW_BOX) &&
    !texts.some((_, i) => i > prompt && i !== close && isPrompt(i))
  );
}

/** Draft rows under the prompt row, before the box is read as stale (see above). */
const MAX_DRAFT_ROWS = 8;
/** Footer rows Claude Code draws under its composer box (mode, hints, agents, notices). */
const MAX_ROWS_BELOW_BOX = 4;
/** agy: its task list (up to ~5 rows and a "↓ N more" row), a rule, the footer. */
const MAX_ROWS_BELOW_AGY_BOX = 10;
/** CLIs whose composer box has a rule above its prompt row (composerBoxed's needRule). */
export const BOXED_COMPOSER_CLIS = new Set(["claude", "agy"]);

/**
 * CLIs whose input box the composer reader understands (a `❯`/`›` prompt row, see
 * promptRe): for these an `unknown` reading is suspect (a half-redrawn screen), so a
 * drain must see a positive `empty`. Every OTHER CLI (opencode, cursor, grok, ...) has
 * no readable composer: `unknown` is its normal reading, and a parked message may
 * release on the CLI's verified ready marker once no blocking dialog shows.
 */
const SUPPORTED_COMPOSER_CLIS = new Set([
  "claude",
  "glm",
  "codex",
  "codex-cloud",
  "codex-ds",
  "codex-ds-direct",
  "gemini",
  "agy",
]);

/** Does the composer reader support this CLI's input box (see SUPPORTED_COMPOSER_CLIS)? */
export function hasSupportedComposer(cli: string): boolean {
  return SUPPORTED_COMPOSER_CLIS.has(cli);
}

/**
 * Is this row composer chrome (a rule or a Claude/Codex footer) — the end of the
 * input? Pass the row's `cells` when known: the loose footer match then also
 * requires every visible cell to be coloured, so a typed line is never cut off.
 */
export function isComposerChrome(text: string, cells?: ComposerCell[]): boolean {
  if (SEPARATOR_RE.test(text) || FOOTER_RE.test(text)) return true;
  if (!FOOTER_SEGMENT_RE.test(text)) return false;
  return !cells || cells.every((c) => !c.ch.trim() || c.ch === "\u00a0" || c.colored);
}

/**
 * Classify the composer from rendered rows (oldest first, screen bottom last).
 *
 * Claude Code draws the composer as a box: a rule, the prompt row, any further
 * draft rows, a rule. The box is found by its TOP rule (the last rule directly
 * followed by a prompt row) and runs to the next rule, so a draft line that
 * itself starts with `›`/`❯`, or a blank line inside a multi-line draft, stays
 * inside it. When the bottom rule is not on screen (a partial redraw in the
 * replayed tail) the box ends at the footer instead.
 *
 * Without a top rule (Codex) the composer is the last prompt row plus every row
 * under it up to a rule or the footer (Codex's `⏎ send` hints / `% context
 * left` row) — blank rows included, so a multi-line draft with a blank line in
 * it is not cut short and read as empty (codex review). Any other non-dim text
 * down there counts as a draft: parking a message is recoverable, typing into a
 * draft is not. A draft whose own line starts with a prompt glyph can still be
 * misread there.
 */
export function classifyComposer(rows: ComposerRow[], cli?: string): ComposerState {
  const texts = rows.map((r) => r.text);
  const prompt = composerPromptRow(texts, cli);
  // An agy picker is open now when it is drawn below the input row (or no input
  // row is left); one above it is history. Text sent while it is open lands in
  // the picker: a dialog's search field takes it and its Enter picks an item,
  // so the message is lost and the dialog answered (a bare `/model` switched
  // models this way).
  const span = cli === "agy" ? agyPickerSpan(texts) : null;
  const picker = span !== null && span[1] > prompt;
  if (prompt < 0) {
    if (picker)
      return { kind: "hidden", reason: "a selection dialog covers its input box", picker: true };
    return { kind: "unknown", reason: "no prompt row on screen" };
  }
  const agyGhost = cli === "agy";
  let real = 0;
  let ghost = false;
  for (let i = prompt; i < rows.length; i++) {
    const row = rows[i]!;
    if (i > prompt) {
      if (isComposerChrome(row.text, row.cells)) break;
      if (!row.text.trim()) continue;
    }
    let cells = row.cells;
    if (i === prompt) {
      // Skip the indentation and the prompt glyph itself.
      let glyph = cells.findIndex((c) => c.ch.trim() !== "");
      if (glyph >= 0 && !promptRe(cli).test(cells[glyph]!.ch)) glyph = -1;
      cells = glyph >= 0 ? cells.slice(glyph + 1) : cells;
    }
    // No colour info (TERM=dumb): fall back to the CLI's known hint texts.
    if (i === prompt && isKnownComposerHint(stripPromptGlyph(row.text, cli), cli)) {
      ghost = true;
      continue;
    }
    for (const c of cells) {
      if (!c.ch.trim() || c.ch === "\u00a0") continue;
      if (c.inverse) continue;
      // agy writes its mode notice ("Auto mode: … (shift+tab to cycle)") into the
      // empty input row in gray, where Claude/Codex use dim ghost text.
      if (c.dim || (c.gray && agyGhost)) ghost = true;
      else real++;
    }
  }
  if (real > 0)
    return picker ? { kind: "draft", chars: real, picker } : { kind: "draft", chars: real };
  // agy keeps its empty input box drawn above a dialog such as the model list a
  // bare `/model` opens. Its completion list needs typed text, so a picker under
  // an empty box is a dialog.
  if (picker)
    return { kind: "hidden", reason: "a selection dialog is open under its input box", picker };
  return { kind: "empty", ghost };
}

type XtermLike = {
  buffer: {
    active: {
      length: number;
      baseY: number;
      getLine(i: number):
        | {
            length: number;
            translateToString(trim: boolean): string;
            getCell(x: number):
              | {
                  getChars(): string;
                  isDim(): number;
                  isInverse(): number;
                  isFgDefault(): boolean;
                  isFgPalette(): boolean;
                  getFgColor(): number;
                  getWidth(): number;
                }
              | undefined;
          }
        | undefined;
    };
  };
};

/**
 * Read the bottom `n` rows of an xterm buffer as ComposerRows. With
 * `fromContent`, count them up from the last non-blank row (as `ay tail`
 * does). Use `"viewport"` to trim trailing blanks and exclude scrollback.
 */
export function rowsFromXterm(
  term: XtermLike,
  n: number,
  fromContent: boolean | "viewport" = false,
): ComposerRow[] {
  const active = term.buffer.active;
  const blank = (i: number) => !active.getLine(i)?.translateToString(true).trim();
  const first = fromContent === "viewport" ? active.baseY : 0;
  let end = active.length;
  if (fromContent) while (end > first && blank(end - 1)) end--;
  const rows: ComposerRow[] = [];
  for (let i = Math.max(first, end - n); i < end; i++) {
    const line = active.getLine(i);
    if (!line) {
      rows.push({ text: "", cells: [] });
      continue;
    }
    const cells: ComposerCell[] = [];
    for (let x = 0; x < line.length; x++) {
      const c = line.getCell(x);
      if (!c || c.getWidth() === 0) continue; // trailing half of a wide char
      cells.push({
        ch: c.getChars() || " ",
        dim: c.isDim() !== 0,
        inverse: c.isInverse() !== 0,
        colored: !c.isFgDefault(),
        gray: c.isFgPalette() && c.getFgColor() === 8,
      });
    }
    rows.push({ text: line.translateToString(true), cells });
  }
  while (rows.length && rows[rows.length - 1]!.text.trim() === "") rows.pop();
  return rows;
}

// ---------------------------------------------------------------------------
// Pending queue: one JSON file per parked message, under
// <AGENT_YES_HOME>/pending/<pid>/, delivered oldest first by one drainer.
// ---------------------------------------------------------------------------

/** Everything the drainer needs to deliver and to record a parked message. */
export interface PendingSend {
  id: string;
  queuedAt: number;
  pid: number;
  fifoPath: string;
  /** Exactly what cmdSend would have written (envelope + paste framing). */
  fullBody: string;
  trailing: string;
  /** Explicitly cancel a running turn before delivery once the draft is clear. */
  interrupt?: boolean;
  /** Submit-confirm identity (`<ay-msg nonce` or the raw body). */
  identity: string;
  /** The mailbox record to append once the outcome is known. */
  record: Record<string, unknown>;
  /** Private route batch receipt, written only after this parked send is delivered. */
  webhookRouteReceipt?: { routeId: string; batchId: string };
  /** False for `ay send --lines` batches: a stream may legitimately repeat a
   *  batch verbatim, so the drainer must not drop it as a resend. */
  dedupe?: boolean;
  /** Parked because the target sat at a permission/confirmation prompt (not a
   *  draft or hidden composer). Lets the drainer release it for CLIs whose normal
   *  composer is unrecognized (`unknown`) once the prompt clears. */
  parkedAtPrompt?: boolean;
  /** Nonce of the message an `ay reply` answers: scopes the drainer's resend dedupe
   *  so identical replies to different messages are both delivered. */
  replyNonce?: string;
  /** Identity of the exact session the message was addressed to (a reply): the
   *  drainer refuses delivery if the pid now belongs to a different session. */
  expected?: { agentId?: string | null; startedAt?: number | null };
}

/**
 * Whether the drainer may deliver a parked message given the composer reading.
 * Only a positive `empty` reading releases it, except a message parked at a prompt
 * for a CLI whose composer is `unknown`: it would otherwise wait forever, so it is
 * released once the prompt is gone.
 */
export function drainMayDeliver(
  composerKind: string,
  parkedAtPrompt: boolean | undefined,
  promptStillShown: boolean,
): boolean {
  // `promptStillShown` is only supplied (true) for a prompt-parked message whose reading
  // cannot be trusted alone: an `empty` reading of a composerless CLI can be a stray
  // `›` + separator in the transcript while a dialog is still open.
  if (composerKind === "empty") return !(parkedAtPrompt && promptStillShown);
  return composerKind === "unknown" && Boolean(parkedAtPrompt) && !promptStillShown;
}

/** Whether any message already parked for `pid` was parked at a prompt. A send that
 *  queues behind it inherits the flag, so it drains once the prompt clears too. */
export async function pendingParkedAtPrompt(pid: number): Promise<boolean> {
  for (const name of await listPending(pid)) {
    if ((await readPending(pid, name))?.parkedAtPrompt) return true;
  }
  return false;
}

/**
 * A message parked at a prompt makes every message queued before it wait for that prompt
 * too: an earlier head parked for another reason (a draft) must not drain into the prompt
 * once the composer reads empty. Marks them `parkedAtPrompt`, so they release on the same
 * terms. Call under the input lock (the drainer claims files under it), so a rewrite can
 * never resurrect a message that was just taken.
 */
export async function markPendingParkedAtPrompt(pid: number): Promise<void> {
  for (const name of await listPending(pid)) {
    const msg = await readPending(pid, name);
    if (!msg || msg.parkedAtPrompt) continue;
    const dir = pendingDir(pid);
    const tmp = path.join(dir, `.${name}.tmp`);
    await writeFile(tmp, JSON.stringify({ ...msg, parkedAtPrompt: true }), { mode: 0o600 });
    await rename(tmp, path.join(dir, name));
  }
}

/** How long a parked message waits for the composer before it is given up. */
export const PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function pendingDir(pid: number): string {
  return path.join(agentYesHome(), "pending", String(pid));
}

export async function listPending(pid: number): Promise<string[]> {
  const names = await readdir(pendingDir(pid)).catch(() => [] as string[]);
  return names.filter((n) => n.endsWith(".json")).sort();
}

export async function enqueuePending(p: Omit<PendingSend, "id">): Promise<PendingSend> {
  const dir = pendingDir(p.pid);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // Sortable name keeps delivery in send order: zero-padded ms, then a sequence
  // number for messages parked in the same millisecond (a streamed --lines
  // producer can park several back to back; the random suffix alone would order
  // those by chance), then random. Callers enqueue under the input lock, so the
  // directory listing below is stable.
  const ms = String(p.queuedAt).padStart(15, "0");
  let seq = 0;
  for (const name of await listPending(p.pid)) {
    const m = /^(\d{15})-(\d{4})-/.exec(name);
    if (m?.[1] === ms) seq = Math.max(seq, Number(m[2]) + 1);
  }
  const id = `${ms}-${String(seq).padStart(4, "0")}-${randomBytes(4).toString("hex")}`;
  const full: PendingSend = { ...p, id };
  const tmp = path.join(dir, `.${id}.tmp`);
  await writeFile(tmp, JSON.stringify(full), { mode: 0o600 });
  await rename(tmp, path.join(dir, `${id}.json`));
  return full;
}

export async function readPending(pid: number, name: string): Promise<PendingSend | null> {
  const raw = await readFile(path.join(pendingDir(pid), name), "utf-8").catch(() => null);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as PendingSend;
  } catch {
    return null;
  }
}

/**
 * Take a parked message off the queue BEFORE writing it. Delivery is therefore
 * at most once: a drainer that dies mid-write loses the message (it is still in
 * the sender's outbox as queued) rather than pasting it a second time into
 * whatever the composer holds next. Returns false when another process took it.
 */
export async function claimPending(pid: number, name: string): Promise<boolean> {
  try {
    await rm(path.join(pendingDir(pid), name));
    return true;
  } catch {
    return false;
  }
}

/** Move a message the drainer gave up on out of the queue, keeping it on disk. */
export async function retirePending(pid: number, name: string, why: string): Promise<void> {
  const dir = path.join(pendingDir(pid), "undelivered");
  await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {});
  await rename(path.join(pendingDir(pid), name), path.join(dir, name)).catch(() => {});
  await writeFile(path.join(dir, `${name}.why`), `${why}\n`, { mode: 0o600 }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Duplicate suppression at the sink. With the guard, rc=4 QUEUED is common, and
// a lane that reads it as "failed" resends the same report (observed
// live: one lane → another twice, 6 s apart). The target keeps a tiny
// ledger of what agents recently sent it — sender, body HASH, time, outcome;
// never the body — read and written under the same input lock as the paste,
// so a resend racing the original still sees it.
// ---------------------------------------------------------------------------

/** An identical body from the same sender within this window is a resend. */
export const DUPLICATE_WINDOW_MS = 60_000;

export interface RecentSend {
  at: number;
  sender: string;
  hash: string;
  outcome: "sent" | "queued" | "unconfirmed";
}

export function recentSendsPath(pid: number): string {
  return path.join(agentYesHome(), "pending", `${pid}.recent.jsonl`);
}

/** Who sent it, for dedupe purposes: an agent's stable id (or pid). A person at
 *  a shell (no agent) is never deduped — typing "continue" twice is deliberate. */
export function senderKey(
  from: { agent_id?: string | null; pid?: number | null } | null | undefined,
): string | null {
  if (!from) return null;
  if (from.agent_id) return `a:${from.agent_id}`;
  return typeof from.pid === "number" ? `p:${from.pid}` : null;
}

/**
 * The dedupe lane for one send. A reply passes the nonce of the message it
 * answers, so a retry of the same reply is still dropped while the same text
 * answering a DIFFERENT message is delivered.
 */
/** Canonical form of a reply nonce, so `ABCDEF12` and `abcdef12` share one lane. */
export function normalizeReplyNonce(nonce: string): string {
  return nonce.toLowerCase();
}

export function dedupeLaneKey(
  from: { agent_id?: string | null; pid?: number | null } | null | undefined,
  replyNonce?: string,
): string | null {
  const key = senderKey(from);
  return key && replyNonce ? `${key}|reply:${replyNonce}` : key;
}

export function bodyHash(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

async function readRecent(pid: number): Promise<RecentSend[]> {
  const raw = await readFile(recentSendsPath(pid), "utf-8").catch(() => "");
  const out: RecentSend[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as RecentSend);
    } catch {
      /* torn line */
    }
  }
  return out;
}

/** The earlier identical send this one repeats, or null. Call under the input lock. */
export async function findRecentDuplicate(
  pid: number,
  sender: string,
  body: string,
  now = Date.now(),
): Promise<RecentSend | null> {
  const hash = bodyHash(body);
  const hits = (await readRecent(pid)).filter(
    (r) =>
      r.sender === sender &&
      r.hash === hash &&
      now - r.at >= 0 &&
      now - r.at <= DUPLICATE_WINDOW_MS,
  );
  return hits.at(-1) ?? null;
}

/** Note a send (before it is typed or parked) and drop entries past the window. */
export async function noteRecentSend(
  pid: number,
  sender: string,
  body: string,
  outcome: RecentSend["outcome"],
  now = Date.now(),
): Promise<void> {
  const kept = (await readRecent(pid)).filter((r) => now - r.at <= DUPLICATE_WINDOW_MS);
  kept.push({ at: now, sender, hash: bodyHash(body), outcome });
  const file = recentSendsPath(pid);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, kept.map((r) => JSON.stringify(r)).join("\n") + "\n", { mode: 0o600 });
  await rename(tmp, file);
}

/** What `ay send` prints when a send exits 4, so no caller reads it as a failure. */
export function queuedReceipt(kind: "parked" | "cli-queued" | "duplicate", detail: string): string {
  switch (kind) {
    case "parked":
      return `ay send: nothing was typed — ${detail}. The message is parked and will be delivered once the input box is empty and nobody is typing. Queued, do not resend.`;
    case "cli-queued":
      return `ay send: the target accepted it into its own queue (${detail}); it runs after the current turn. Queued, do not resend.`;
    case "duplicate":
      return `ay send: not resent — ${detail}. Do not resend.`;
  }
}
