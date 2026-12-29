import { spawnSync } from "node:child_process";
import { closeSync, fstatSync, openSync, watch, type Stats } from "node:fs";
import { open } from "node:fs/promises";
import { ConptyModeFilter } from "./conptyModeFilter.ts";
import { ownEnv } from "./ownEnv.ts";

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
 * Push an attach-owned baseline entry onto the Kitty keyboard protocol stack
 * (flags = 0, legacy reporting) so any TUI `CSI = ... u` update or unpopped
 * `CSI > ... u` push is isolated from the invoking terminal's stack.
 */
export const ATTACH_KITTY_KEYBOARD_PUSH = "\x1b[>0u";

export interface KittyKeyboardDepths {
  normal: number;
  alt: number;
  altScreen: boolean;
}

export interface KittyKeyboardTracker {
  feed: (chunk: Uint8Array | string) => void;
  depth: () => number;
  depths: () => KittyKeyboardDepths;
}

/**
 * Track net unpopped Kitty keyboard protocol pushes (`CSI > [flags] u` vs
 * `CSI < [n] u`) per screen buffer (`normal` vs `alternate`, tracked via
 * `CSI ? 1049/1047/47 h/l`) across streamed PTY output chunks, including escape
 * sequences split across chunk boundaries.
 */
export function createKittyKeyboardTracker(
  initialDepth = 0,
  initialAltScreen = false,
): KittyKeyboardTracker {
  const start = Math.max(0, Math.floor(initialDepth));
  let altScreen = initialAltScreen;
  let normalDepth = initialAltScreen ? 0 : start;
  let altDepth = initialAltScreen ? start : 0;
  let state: "idle" | "esc" | "csi" | "push" | "pop" | "priv" = "idle";
  let params = "";

  const feedByte = (b: number) => {
    if (b === 0x1b) {
      state = "esc";
      params = "";
      return;
    }
    switch (state) {
      case "idle":
        return;
      case "esc":
        state = b === 0x5b /* '[' */ ? "csi" : "idle";
        return;
      case "csi":
        if (b === 0x3e /* '>' */) {
          state = "push";
          params = "";
        } else if (b === 0x3c /* '<' */) {
          state = "pop";
          params = "";
        } else if (b === 0x3f /* '?' */) {
          state = "priv";
          params = "";
        } else {
          state = "idle";
        }
        return;
      case "push":
      case "pop":
        if (b >= 0x30 /* '0' */ && b <= 0x39 /* '9' */) {
          if (params.length < 8) params += String.fromCharCode(b);
          return;
        }
        if (b === 0x75 /* 'u' */) {
          if (state === "push") {
            if (altScreen) altDepth += 1;
            else normalDepth += 1;
          } else {
            const count = params ? Math.max(1, Number.parseInt(params, 10)) : 1;
            if (altScreen) altDepth = Math.max(0, altDepth - count);
            else normalDepth = Math.max(0, normalDepth - count);
          }
        }
        state = "idle";
        params = "";
        return;
      case "priv":
        if ((b >= 0x30 /* '0' */ && b <= 0x39) /* '9' */ || b === 0x3b /* ';' */) {
          if (params.length < 32) params += String.fromCharCode(b);
          return;
        }
        if (b === 0x68 /* 'h' */ || b === 0x6c /* 'l' */) {
          for (const part of params.split(";")) {
            if (part === "1049" || part === "1047" || part === "47") {
              altScreen = b === 0x68;
            }
          }
        }
        state = "idle";
        params = "";
        return;
    }
  };

  return {
    feed(chunk: Uint8Array | string) {
      if (typeof chunk === "string") {
        for (let i = 0; i < chunk.length; i++) {
          feedByte(chunk.charCodeAt(i) & 0xff);
        }
      } else {
        for (let i = 0; i < chunk.length; i++) {
          feedByte(chunk[i]!);
        }
      }
    },
    depth: () => (altScreen ? altDepth : normalDepth),
    depths: () => ({ normal: normalDepth, alt: altDepth, altScreen }),
  };
}

export type KittyDetachPops = number | { normal?: number; alt?: number };

/**
 * Reset terminal modes that a full-screen TUI (e.g. opencode, agy) may have
 * enabled while attached, pop any attach-owned/unpopped Kitty keyboard stack
 * entries (`kittyPops`), and leave the alternate screen if we entered it.
 */
export function formatAttachDetachReset(
  altScreen: boolean,
  kittyPops: KittyDetachPops = 0,
): string {
  const repeatPop = (count: number | undefined) =>
    "\x1b[<u".repeat(Math.max(0, Math.floor(count ?? 0)));
  const preAltLeavePops =
    typeof kittyPops === "number"
      ? repeatPop(kittyPops)
      : altScreen
        ? repeatPop(kittyPops.alt)
        : repeatPop(kittyPops.normal);
  const postAltLeavePops =
    typeof kittyPops === "number" || !altScreen ? "" : repeatPop(kittyPops.normal);
  const reset =
    "\x1b[?2026l" + // synchronized output off
    "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l" + // mouse tracking off
    "\x1b[?2004l" + // bracketed paste off
    "\x1b[?1004l" + // focus reporting off
    "\x1b[>4;0m" + // modifyOtherKeys off
    preAltLeavePops + // Kitty keyboard protocol pop(s) on active screen
    "\x1b[?7h" + // autowrap (DECAWM) on
    "\x1b[?25h" + // show cursor
    "\x1b[0m"; // reset SGR
  return altScreen ? `${reset}\x1b[?1049l${postAltLeavePops}` : reset;
}

export interface DisableStdoutOpostOptions {
  isTTY?: boolean;
  stdinIsTTY?: boolean;
  platform?: NodeJS.Platform;
  openFdImpl?: (path: string, flags: string) => number;
  closeFdImpl?: (fd: number) => void;
  fstatSyncImpl?: (fd: number) => Pick<Stats, "dev" | "ino" | "rdev">;
  spawnSyncImpl?: typeof spawnSync;
}

const OPOST_ENABLED_RE = /(?:^|\s)opost(?=\s|$)/;

/**
 * Disable POSIX output post-processing (`-opost`) on the attach stdout TTY so
 * raw PTY master bytes pass through untouched.
 *
 * `process.stdin.setRawMode(true)` in Node/Bun leaves `OPOST | ONLCR` enabled
 * on stdout. TUIs that run with `-opost` on their own PTY emit bare `\n`
 * (`0x0A`, `cud1`) to move down one row while keeping column X, followed by
 * relative horizontal cursor moves; an attach TTY with `OPOST | ONLCR` rewrites
 * `\n` -> `\r\n`, snapping cursor X to 0 and scrambling every frame.
 *
 * Returns an idempotent restore callback that re-enables `opost` if (and only
 * if) this call disabled it.
 */
export function disableStdoutOpost(opts: DisableStdoutOpostOptions = {}): () => void {
  const {
    isTTY = Boolean(process.stdout.isTTY),
    stdinIsTTY = Boolean(process.stdin.isTTY),
    platform = process.platform,
    openFdImpl = openSync,
    closeFdImpl = closeSync,
    fstatSyncImpl = fstatSync,
    spawnSyncImpl = spawnSync,
  } = opts;

  const noop = () => {};
  if (platform === "win32" || !isTTY) return noop;

  const runStty = (args: string[], captureStdout: boolean) => {
    // Open a duplicate of fd 1 rather than passing literal `1` in `stdio[0]`,
    // because Bun rejects fd 1/2 in stdio[0] ("stdout and stderr cannot be used
    // for stdin"). Fall back to "inherit" when /dev/fd/1 is unavailable and
    // stdin is attached to the same TTY.
    let dupFd: number | null = null;
    for (const flags of ["r+", "r"]) {
      try {
        dupFd = openFdImpl("/dev/fd/1", flags);
        break;
      } catch {
        /* try next mode or fallback */
      }
    }

    const stdoutMode = captureStdout ? "pipe" : "ignore";
    if (dupFd !== null) {
      try {
        return spawnSyncImpl("stty", args, {
          env: ownEnv(),
          stdio: [dupFd, stdoutMode, "ignore"],
          encoding: "utf8",
        });
      } catch {
        return null;
      } finally {
        try {
          closeFdImpl(dupFd);
        } catch {
          /* ignore */
        }
      }
    }

    if (!stdinIsTTY) return null;
    try {
      const stdinStat = fstatSyncImpl(0);
      const stdoutStat = fstatSyncImpl(1);
      if (
        stdinStat.dev !== stdoutStat.dev ||
        stdinStat.ino !== stdoutStat.ino ||
        stdinStat.rdev !== stdoutStat.rdev
      ) {
        return null;
      }
    } catch {
      return null;
    }
    try {
      return spawnSyncImpl("stty", args, {
        env: ownEnv(),
        stdio: ["inherit", stdoutMode, "ignore"],
        encoding: "utf8",
      });
    } catch {
      return null;
    }
  };

  const probe = runStty(["-a"], true);
  if (!probe || probe.status !== 0 || typeof probe.stdout !== "string") {
    return noop;
  }
  if (!OPOST_ENABLED_RE.test(probe.stdout)) {
    return noop;
  }

  const disabled = runStty(["-opost"], false);
  if (!disabled || disabled.status !== 0) {
    return noop;
  }

  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    runStty(["opost"], false);
  };
}

/**
 * What this terminal gets to see of the agent's live output. A wrapper older than
 * the filter leaves its ConPTY's own announcements in the log, and the Windows
 * console we print to acts on them: the size of our redraw nudge shrinks it, we
 * report that shrunken size as ours, and the agent never gets the real one back.
 * Elsewhere the sequence can be the program's own request, so every byte passes
 * through untouched.
 * A sequence that is still unfinished at the very end stays behind on purpose:
 * printed, it would swallow the first characters of what the shell prints next.
 */
export function createAttachOutputFilter(
  platform: NodeJS.Platform = process.platform,
): (chunk: Buffer) => Buffer {
  if (platform !== "win32") return (chunk) => chunk;
  const filter = new ConptyModeFilter();
  // latin1 maps each byte to one character and back, so UTF-8 split between two
  // chunks survives the round trip.
  return (chunk) => Buffer.from(filter.feed(chunk.toString("latin1")), "latin1");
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
            const { bytesRead } = await file.read(
              buffer,
              0,
              Math.min(buffer.length, size - offset),
              offset,
            );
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

type Cell = import("@xterm/headless").IBufferCell;

function cellStyle(cell: Cell): string {
  if (cell.isAttributeDefault()) return "\x1b[0m";
  const codes = [0];
  if (cell.isBold()) codes.push(1);
  if (cell.isDim()) codes.push(2);
  if (cell.isItalic()) codes.push(3);
  if (cell.isUnderline()) codes.push(4);
  if (cell.isBlink()) codes.push(5);
  if (cell.isInverse()) codes.push(7);
  if (cell.isInvisible()) codes.push(8);
  if (cell.isStrikethrough()) codes.push(9);
  if (cell.isOverline()) codes.push(53);
  const pushColor = (channel: number, value: number, rgb: boolean, palette: boolean) => {
    if (rgb) codes.push(channel, 2, (value >> 16) & 255, (value >> 8) & 255, value & 255);
    else if (palette) codes.push(channel, 5, value);
  };
  pushColor(38, cell.getFgColor(), cell.isFgRGB(), cell.isFgPalette());
  pushColor(48, cell.getBgColor(), cell.isBgRGB(), cell.isBgPalette());
  return `\x1b[${codes.join(";")}m`;
}

/**
 * Paint only the visible cells of an `@xterm/headless` terminal snapshot with
 * explicit cursor addressing (`CUP`) and SGR attributes, then restore the
 * application's exact cursor coordinates so live incremental writes resume in
 * place. Never replays raw control sequences from the log.
 *
 * When `viewport` is smaller than `term`, cells and cursor coordinates are
 * clamped to the attaching terminal's bounds so painting never wraps or scrolls.
 */
export function formatAttachViewport(
  term: import("@xterm/headless").Terminal,
  viewport?: { cols?: number; rows?: number },
): string {
  const screen = term.buffer.active;
  const cell = screen.getNullCell();
  const maxRows =
    viewport?.rows && viewport.rows > 0
      ? Math.min(term.rows, Math.floor(viewport.rows))
      : term.rows;
  const viewportCols = viewport?.cols && viewport.cols > 0 ? Math.floor(viewport.cols) : term.cols;
  const maxCols = Math.min(term.cols, viewportCols);

  // On normal-screen buffers taller than the attaching viewport, shift the
  // painted window downward to preserve recent content while keeping the
  // cursor row visible. Alternate-screen TUIs remain anchored at row 0.
  let rowOffset = 0;
  if (screen.type !== "alternate" && term.rows > maxRows) {
    let lastContentRow = 0;
    for (let row = term.rows - 1; row >= 0; row--) {
      const line = screen.getLine(screen.baseY + row);
      if (!line) continue;
      let hasContent = false;
      for (let x = 0; x < term.cols; x++) {
        if (!line.getCell(x, cell)) continue;
        if (cell.getChars() || !cell.isAttributeDefault()) {
          hasContent = true;
          break;
        }
      }
      if (hasContent) {
        lastContentRow = row;
        break;
      }
    }
    const minOffset = Math.max(0, screen.cursorY - maxRows + 1);
    const desiredOffset = Math.max(minOffset, lastContentRow - maxRows + 1);
    rowOffset = Math.min(screen.cursorY, Math.min(term.rows - maxRows, desiredOffset));
  }

  // Ensure autowrap is enabled and SGR is reset before painting.
  let output = "\x1b[?7h\x1b[0m";
  let style = "\x1b[0m";
  for (let y = 0; y < maxRows; y++) {
    const line = screen.getLine(screen.baseY + rowOffset + y);
    if (!line) continue;
    let next = -1;
    for (let x = 0; x < maxCols; x++) {
      if (!line.getCell(x, cell)) continue;
      const width = cell.getWidth();
      if (!width || x + width > maxCols) continue;
      const chars = cell.getChars();
      if (!chars && cell.isAttributeDefault()) continue;
      if (x !== next) output += `\x1b[${y + 1};${x + 1}H`;
      const sgr = cellStyle(cell);
      if (style !== sgr) output += sgr;
      style = sgr;
      output += chars || " ";
      next = x + width;
    }
  }
  const cursorY = Math.min(Math.max(screen.cursorY - rowOffset, 0), Math.max(maxRows - 1, 0));
  const wraparound = term.modes.wraparoundMode;
  const curAttr = (term as unknown as { _core?: { _inputHandler?: { _curAttrData?: Cell } } })._core
    ?._inputHandler?._curAttrData;
  const finalSgr =
    curAttr && typeof curAttr.isAttributeDefault === "function" ? cellStyle(curAttr) : "\x1b[0m";

  // Preserve pending autowrap (xenl) when DECAWM is enabled, the attaching
  // terminal's physical width matches term.cols (so writing the rightmost cell
  // actually enters hardware pending-wrap rather than advancing to col+1), and
  // the cursor sits past the rightmost column.
  const hasPendingWrap =
    wraparound &&
    maxCols > 0 &&
    screen.cursorX >= term.cols &&
    viewportCols === term.cols &&
    screen.cursorY >= rowOffset &&
    screen.cursorY < rowOffset + maxRows;
  if (hasPendingWrap) {
    const cursorLine = screen.getLine(screen.baseY + screen.cursorY);
    if (cursorLine && cursorLine.getCell(maxCols - 1, cell)) {
      let startX = maxCols - 1;
      if (cell.getWidth() === 0 && maxCols >= 2 && cursorLine.getCell(maxCols - 2, cell)) {
        startX = maxCols - 2;
      }
      if (cell.getWidth() > 0 && startX + cell.getWidth() === maxCols) {
        output += `\x1b[${cursorY + 1};${startX + 1}H`;
        const sgr = cellStyle(cell);
        if (style !== sgr) output += sgr;
        style = sgr;
        output += cell.getChars() || " ";
        if (style !== finalSgr) output += finalSgr;
        return output;
      }
    }
  }

  const cursorX = Math.min(Math.max(screen.cursorX, 0), Math.max(viewportCols - 1, 0));
  if (style !== finalSgr) output += finalSgr;
  output += `\x1b[${cursorY + 1};${cursorX + 1}H`;
  if (!wraparound) output += "\x1b[?7l";
  return output;
}
