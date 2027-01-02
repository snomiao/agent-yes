/**
 * Where an agent's input box is among the rows of its terminal.
 * (`find_input_box_top` in rs/src/cli_read.rs, and `find_input_box` in cli_read/rows.rs.)
 */

const BOXED_SEARCH_ROWS = 40;
const PROMPT_SEARCH_ROWS = 20;

const COMPOSER_TOP_RULE_RE = /^\s*(?:[╭┌])?[─━]{3,}/u;
const COMPOSER_PROMPT_ROW_RE = /^\s*(?:│\s*)?[❯›»>](?:$|\s(.*)$)/u;
/** Below a rule: Claude shows `!` for a shell command, and others an arrow. A hint has two blanks. */
const BOXED_PROMPT_ROW_RE = /^\s?(?:│\s*)?[!→](?:$|\s)/u;
const COMPOSER_END_RULE_RE = /^\s*(?:[╰└])?[─━]{3,}/u;
/** What is below a prompt: more of its text, or a hint. */
const BELOW_PROMPT_RE = /^(?: {2}|\s*$)/u;
const SUBAGENT_BULLET_RE = /^[●○◉◎✓✔✗✘✕✖◐◑◒◓◆◇▪▫\u2800-\u28FF]/u;

function isComposerTopRule(line: string): boolean {
  return COMPOSER_TOP_RULE_RE.test(line);
}

function isComposerPromptRow(line: string): boolean {
  const m = COMPOSER_PROMPT_ROW_RE.exec(line);
  if (!m) return false;
  const after = (m[1] ?? "").trimStart();
  if (!after) return true;
  return !SUBAGENT_BULLET_RE.test(after);
}

export function findInputBoxTop(lines: readonly string[]): number | null {
  let bottom = lines.length;
  while (bottom > 0 && lines[bottom - 1]!.trim() === "") bottom--;
  if (bottom === 0) return null;

  // 1. Boxed composer (agy / claude / gemini): last top-border rule directly
  //    above a prompt row (`>` / `❯` / `›`, excluding subagent rows like `> ● ...`).
  if (bottom >= 2) {
    const searchStart = Math.max(0, bottom - BOXED_SEARCH_ROWS);
    for (let i = bottom - 2; i >= searchStart; i--) {
      const isPrompt =
        isComposerPromptRow(lines[i + 1]!) || BOXED_PROMPT_ROW_RE.test(lines[i + 1]!);
      if (isComposerTopRule(lines[i]!) && isPrompt) {
        return i;
      }
    }
  }

  // 2. Standalone unboxed prompt row (e.g. codex `›` or plain `❯`/`>`)
  //    in the bottom region.
  const searchStart = Math.max(0, bottom - PROMPT_SEARCH_ROWS);
  for (let i = bottom - 1; i >= searchStart; i--) {
    if (isComposerPromptRow(lines[i]!)) {
      return i;
    }
  }

  return null;
}

/** The row of the terminal's cursor, and whether it can be seen. */
export interface Cursor {
  row: number;
  isShown: boolean;
}

/** From the row `top` to before `end`, with the hints below it. */
export interface InputBox {
  top: number;
  end: number;
}

/**
 * The input box of an agent, if it has one. While it reads there, all that is below is no
 * output either. When the cursor is shown elsewhere, or there is none in a text that
 * an agent has left, it does not read any more, and there can be output below.
 */
export function findInputBox(
  lines: readonly string[],
  cursor: Cursor | null,
  isCodex: boolean,
): InputBox | null {
  const top = findInputBoxTop(lines);
  if (top === null) return null;
  const box = { top, end: lines.length };
  if (isComposerTopRule(lines[top]!)) {
    const rule = lines.findIndex((line, at) => at > top + 1 && COMPOSER_END_RULE_RE.test(line));
    const last = rule < 0 ? lines.length - 1 : rule;
    const isRead = cursor && (!cursor.isShown || (cursor.row >= top && cursor.row <= last));
    if (isRead) return box;
    const after = lines.findIndex((line, at) => at > last && !BELOW_PROMPT_RE.test(line));
    return after < 0 ? box : { top, end: after };
  }
  // A `>` by itself can be any row, and that of a shell stays above what its command
  // prints. The messages of a user look like the prompt of codex.
  if (!isCodex) return cursor?.row === top ? box : null;
  const last = cursor?.isShown ? cursor.row : lines.length - 1;
  const isPrompt = lines.slice(top + 1, last + 1).every((line) => BELOW_PROMPT_RE.test(line));
  return last >= top && isPrompt ? box : null;
}
