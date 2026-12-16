import { watch } from "node:fs";
import { open } from "node:fs/promises";

const CHUNK_BYTES = 64 * 1024;

// CSI sequences that enter / leave the alternate screen buffer.
const ALT_SCREEN_RE = /\x1b\[\?(?:1049|1047|47)([hl])/g;

/**
 * Determine whether the wrapped TUI is currently in the alternate screen buffer.
 * Pass `head` (e.g. the first few KB of the log) when `tail` was sliced from
 * mid-file, because TUIs like opencode emit `\x1b[?1049h` once at startup.
 */
export function detectAltScreenActive(tail: Uint8Array, head?: Uint8Array): boolean {
  let active = false;
  const scan = (buf: Uint8Array) => {
    const text = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString("latin1");
    ALT_SCREEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ALT_SCREEN_RE.exec(text)) !== null) {
      active = match[1] === "h";
    }
  };
  if (head && head.length > 0) scan(head);
  if (tail.length > 0) scan(tail);
  return active;
}

/**
 * Format the initial attach replay for stdout. On a TTY, enter the alternate
 * screen when the agent uses it, clear and home the cursor so attach banners
 * never bleed into TUI rows, and omit the trailing newline that would scroll
 * row 1 off.
 */
export function formatAttachReplay(replay: string, isTTY: boolean, altScreen: boolean): string {
  if (isTTY) {
    const prefix = altScreen ? "\x1b[?1049h\x1b[2J\x1b[H" : "\x1b[2J\x1b[H";
    return `${prefix}${replay}`;
  }
  if (!replay) return "";
  return replay.endsWith("\n") ? replay : `${replay}\n`;
}

/**
 * Reset terminal modes that a full-screen TUI (e.g. opencode) may have enabled
 * while attached, and leave the alternate screen if we entered it.
 */
export function formatAttachDetachReset(altScreen: boolean): string {
  const reset =
    "\x1b[?2026l" + // synchronized output off
    "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l" + // mouse tracking off
    "\x1b[?2004l" + // bracketed paste off
    "\x1b[?1004l" + // focus reporting off
    "\x1b[>4;0m" + // modifyOtherKeys off
    "\x1b[?25h" + // show cursor
    "\x1b[0m"; // reset SGR
  return altScreen ? `${reset}\x1b[?1049l` : reset;
}

/** Keep unread output on disk until the previous chunk has flushed. */
export function followAttachOutput(
  logPath: string,
  startOffset: number,
  write: (chunk: Buffer) => Promise<void>,
  onOutputError: (error: unknown) => void,
): () => void {
  let offset = startOffset;
  let reading = false;
  let pending = false;
  let stopped = false;

  async function pump() {
    if (stopped) return;
    if (reading) {
      pending = true;
      return;
    }
    reading = true;
    try {
      do {
        pending = false;
        const file = await open(logPath, "r");
        try {
          const { size } = await file.stat();
          if (size < offset) offset = 0;
          if (size === offset || stopped) continue;
          const buffer = Buffer.allocUnsafe(Math.min(size - offset, CHUNK_BYTES));
          while (!stopped && offset < size) {
            const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
            if (stopped || bytesRead === 0) break;
            try {
              // The callback must settle before this buffer can be reused.
              await write(buffer.subarray(0, bytesRead));
            } catch (error) {
              if (!stopped) onOutputError(error);
              break;
            }
            offset += bytesRead;
          }
        } finally {
          await file.close();
        }
      } while (pending && !stopped);
    } catch {
      // The file can be temporarily unavailable. Retry on the next poll.
    } finally {
      reading = false;
    }
  }

  const watcher = watch(logPath, () => void pump());
  const timer = setInterval(() => void pump(), 100);
  void pump();
  return () => {
    stopped = true;
    clearInterval(timer);
    watcher.close();
  };
}
