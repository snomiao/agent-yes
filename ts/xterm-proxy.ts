import { classifyComposer, rowsFromXterm } from "./composerGuard.ts";
import xterm from "@xterm/headless";
const { Terminal } = xterm;
import { logger } from "./logger.ts";

/**
 * XtermProxy wraps @xterm/headless to act as a full xterm terminal emulator
 * between a PTY process and downstream consumers.
 *
 * It automatically responds to ALL terminal queries (DSR, DA, OSC, etc.)
 * by piping xterm's onData responses back to the PTY — so the spawned
 * process never blocks waiting for a terminal reply, even in non-TTY
 * environments or when the real terminal is backgrounded.
 */
export class XtermProxy {
  hasUsedAltScreen = false;
  private term: InstanceType<typeof Terminal>;
  private writeToPty: (data: string) => void;
  private readableController: ReadableStreamDefaultController<string> | null = null;

  /** Downstream readable — passthrough of PTY output for sflow pipeline */
  readonly readable: ReadableStream<string>;

  constructor(opts: { cols?: number; rows?: number; writeToPty: (data: string) => void }) {
    const cols = opts.cols ?? 80;
    const rows = opts.rows ?? 24;
    this.writeToPty = opts.writeToPty;

    this.term = new Terminal({
      cols,
      rows,
      allowProposedApi: true,
      scrollback: 10000,
    });
    this.term.buffer.onBufferChange((buffer) => {
      this.hasUsedAltScreen ||= buffer.type === "alternate";
    });

    // xterm internally generates responses to terminal queries (DSR, DA, etc.)
    // and fires them via onData. Pipe those back to the PTY stdin.
    this.term.onData((data) => {
      logger.debug("xterm-proxy|onData response", data);
      this.writeToPty(data);
    });

    // Create a ReadableStream for downstream consumption (sflow pipeline)
    this.readable = new ReadableStream<string>({
      start: (controller) => {
        this.readableController = controller;
      },
    });
  }

  /**
   * Feed PTY output into the xterm emulator.
   * - xterm processes escape sequences and updates internal state
   * - Terminal queries (ESC[6n, ESC[c, etc.) trigger onData → writeToPty
   * - Raw data is pushed to readable for downstream consumption
   */
  write(data: string): void {
    // Feed to xterm for state tracking and query auto-response first.
    // xterm.write() is buffered/async, so only emit to downstream once the
    // terminal state has been updated for this chunk.
    this.term.write(data, () => {
      try {
        this.readableController?.enqueue(data);
      } catch {
        // Stream already closed/canceled — ignore
      }
    });
  }

  /** Get cursor position from xterm's buffer state */
  getCursorPosition(): { row: number; col: number } {
    const buf = this.term.buffer.active;
    // xterm uses 0-based; terminal-render used 0-based too
    return { row: buf.cursorY, col: buf.cursorX };
  }

  /**
   * Get the last N lines of rendered terminal content (plain text, no ANSI).
   * Equivalent to terminal-render's tail(n).
   */
  tail(n: number): string {
    const buf = this.term.buffer.active;
    const totalLines = buf.length;
    const startLine = Math.max(0, totalLines - n);
    const lines: string[] = [];
    for (let i = startLine; i < totalLines; i++) {
      const line = buf.getLine(i);
      lines.push(line ? line.translateToString(true) : "");
    }
    // Trim trailing empty lines
    while (lines.length > 1 && lines[lines.length - 1] === "") {
      lines.pop();
    }
    return lines.join("\n");
  }

  visibleScreen(): string {
    return this.tail(this.term.rows);
  }

  /**
   * Render the full terminal buffer as plain text.
   * Equivalent to terminal-render's render().
   */
  render(): string {
    const buf = this.term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      lines.push(line ? line.translateToString(true) : "");
    }
    // Trim trailing empty lines
    while (lines.length > 1 && lines[lines.length - 1] === "") {
      lines.pop();
    }
    return lines.join("\n");
  }

  emptyComposer(cli: string) {
    if (cli === "opencode") {
      // OpenCode has no prompt glyph. Match the placeholder just above the
      // footer, even when the rest of the viewport consists of blank rows.
      const bottom = this.visibleScreen().split("\n").slice(-8).join("\n");
      return (
        /^\s*[┃│]?\s*Ask anything\b/m.test(bottom) &&
        /tab\s+agents\s+ctrl\+p\s+commands/i.test(bottom)
      );
    }
    return (
      classifyComposer(rowsFromXterm(this.term, this.term.rows, "viewport"), cli).kind === "empty"
    );
  }

  /** Resize the virtual terminal */
  resize(cols: number, rows: number): void {
    this.term.resize(cols, rows);
  }

  /** Clean up resources */
  dispose(): void {
    if (this.readableController) {
      try {
        this.readableController.close();
      } catch {
        // Already closed
      }
      this.readableController = null;
    }
    this.term.dispose();
  }
}
