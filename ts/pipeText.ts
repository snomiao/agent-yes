/**
 * Text handling for piped input: the decoder (UTF-8, CRLF), the control-character
 * sanitiser and line truncation. Kept free of other imports so `sendStdin.ts`
 * and `subcommands.ts` can use it without a cycle. Re-exported by `pipeInput.ts`.
 */
import { StringDecoder } from "node:string_decoder";

// ---------------------------------------------------------------------------
// Envelope text: decoding, sanitising, truncation (shared by every path)
// ---------------------------------------------------------------------------

/** Length in UTF-16 code units — the unit `SEND_BODY_MAX_CHARS` is counted in. */
export const utf16Length = (text: string): number => text.length;

/**
 * Replace control characters that could reach the agent's terminal with a
 * visible escape (`\x1b`). Kept: `\n` and `\t`. Replaced: the other C0
 * controls (NUL, ESC, backspace, …), DEL, and the C1 range U+0080-U+009F.
 *
 * Why: piped text is untrusted. An `ESC[201~` inside it would end the
 * bracketed paste that carries it (everything after would arrive as live
 * keystrokes), and a NUL breaks an argv. Applied before XML escaping, so the
 * envelope sees only printable text.
 */
export function sanitizeControls(text: string): string {
  return text.replace(
    // oxlint-disable-next-line no-control-regex -- intentional: this is the control-character filter
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g,
    (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`,
  );
}

/**
 * Incremental text decoder for a piped stream: UTF-8 across chunk boundaries
 * (invalid bytes become U+FFFD), CRLF and lone CR become LF (also when the CR
 * and the LF arrive in different chunks), then {@link sanitizeControls}.
 */
export class StdinTextDecoder {
  private readonly utf8 = new StringDecoder("utf8");
  private lastWasCr = false;

  write(chunk: Uint8Array | string): string {
    return this.normalise(typeof chunk === "string" ? chunk : this.utf8.write(Buffer.from(chunk)));
  }

  end(): string {
    return this.normalise(this.utf8.end());
  }

  private normalise(text: string): string {
    if (!text) return "";
    let out = text;
    if (this.lastWasCr && out.startsWith("\n")) out = out.slice(1);
    this.lastWasCr = out.endsWith("\r");
    return sanitizeControls(out.replace(/\r\n?/g, "\n"));
  }
}

/** Decode a raw byte stream into sanitised text chunks. */
export async function* decodeStdin(
  source: AsyncIterable<Uint8Array | string>,
): AsyncGenerator<string> {
  const decoder = new StdinTextDecoder();
  for await (const chunk of source) {
    const text = decoder.write(chunk);
    if (text) yield text;
  }
  const tail = decoder.end();
  if (tail) yield tail;
}

/**
 * Cut `line` until `fits` accepts it, ending in `...[+N chars truncated]` where
 * N counts the removed UTF-16 units (plus `alreadyDropped`, for a line whose
 * head was already discarded). The trailing `\n` is kept and a surrogate pair is
 * never split. A line that fits is returned unchanged.
 *
 * `fits` is the caller's whole-message check (envelope and escaping included),
 * so the result transmits within the limit. Returns "" when not even the marker
 * fits.
 */
export function truncateToFit(
  line: string,
  fits: (body: string) => boolean,
  alreadyDropped = 0,
): string {
  if (alreadyDropped === 0 && fits(line)) return line;
  const newline = line.endsWith("\n") ? "\n" : "";
  const core = newline ? line.slice(0, -1) : line;
  const keep = truncationKeep(core, newline, fits, alreadyDropped);
  if (keep < 0) return "";
  return truncationText(core, keep, newline, alreadyDropped);
}

const truncationText = (core: string, keep: number, newline: string, alreadyDropped: number) =>
  `${core.slice(0, keep)}...[+${core.length - keep + alreadyDropped} chars truncated]${newline}`;

/**
 * How many leading UTF-16 units of `core` survive {@link truncateToFit}
 * (binary search, then shrink until the whole message fits); -1 when not even
 * the marker fits.
 */
export function truncationKeep(
  core: string,
  newline: string,
  fits: (body: string) => boolean,
  alreadyDropped = 0,
): number {
  const safe = (keep: number) => {
    // Never end the kept part on the first half of a surrogate pair.
    if (keep > 0 && keep < core.length) {
      const code = core.charCodeAt(keep - 1);
      if (code >= 0xd800 && code <= 0xdbff) return keep - 1;
    }
    return keep;
  };
  const ok = (keep: number) => fits(truncationText(core, keep, newline, alreadyDropped));
  let low = 0;
  let high = core.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (ok(safe(mid))) low = mid;
    else high = mid - 1;
  }
  let keep = safe(low);
  while (keep > 0 && !ok(keep)) keep = safe(keep - 1);
  return ok(keep) ? keep : -1;
}
