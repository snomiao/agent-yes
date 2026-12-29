import type { SpawnSyncReturns } from "node:child_process";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ATTACH_KITTY_KEYBOARD_PUSH,
  createAttachOutputFilter,
  createKittyKeyboardTracker,
  detectAltScreenActive,
  disableStdoutOpost,
  followAttachOutput,
  formatAttachDetachReset,
  formatAttachReplay,
  formatAttachViewport,
} from "./attachOutput.ts";

it("bounds the backlog under a blocked consumer and delivers each byte once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ay-attach-output-"));
  const log = join(dir, "session.raw.log");
  const replayed = Buffer.from("replayed");
  const backlog = Buffer.alloc(2 * 1024 * 1024, 65);
  const appended = Buffer.from("appended during backpressure");
  await writeFile(log, Buffer.concat([replayed, backlog]));
  const received: Buffer[] = [];
  const errors: unknown[] = [];
  let unblock = () => {};
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const stop = followAttachOutput(
    log,
    replayed.length,
    async (chunk) => {
      received.push(Buffer.from(chunk));
      await blocked;
    },
    (error) => errors.push(error),
  );
  try {
    await expect.poll(() => received.length).toBe(1);
    expect(received[0]!.length).toBeLessThanOrEqual(64 * 1024);
    await appendFile(log, appended);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(received).toHaveLength(1);
    unblock();
    const merged = Buffer.concat([backlog, appended]);
    await expect.poll(() => Buffer.concat(received).length).toBe(merged.length);
    expect(Buffer.concat(received).equals(merged)).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    stop();
    unblock();
    await rm(dir, { recursive: true, force: true });
  }
});

describe("createAttachOutputFilter", () => {
  // The agent's ConPTY announcing 119 columns, between UTF-8 text and a cursor
  // move that begins the same way.
  const output = Buffer.from("日本\x1b[8;40;119t語\x1b[8;40H😀");

  it("keeps the agent's window size from resizing the Windows console we print to", () => {
    for (let split = 0; split <= output.length; split++) {
      const toTerminal = createAttachOutputFilter("win32");
      const seen = Buffer.concat([
        toTerminal(output.subarray(0, split)),
        toTerminal(output.subarray(split)),
      ]);
      expect(seen.toString("utf8")).toBe("日本語\x1b[8;40H😀");
    }
  });

  it("passes the agent's bytes through untouched on other platforms", () => {
    expect(createAttachOutputFilter("linux")(output)).toBe(output);
    expect(createAttachOutputFilter("darwin")(output)).toBe(output);
  });
});

it("detects alt-screen even when 1049h was emitted in the log header before the replay tail", () => {
  const head = Buffer.from("startup\x1b[?1049h\x1b[?25l");
  const tail = Buffer.from("\x1b[?2026h\x1b[1;1Hframe\x1b[?2026l");
  expect(detectAltScreenActive(tail, head)).toBe(true);
  expect(detectAltScreenActive(Buffer.concat([tail, Buffer.from("\x1b[?1049l")]), head)).toBe(
    false,
  );
  expect(detectAltScreenActive(tail)).toBe(false);
});

it("formats attach replay and detach reset sequences for alt-screen TUIs", () => {
  expect(formatAttachReplay("frame", true, true)).toBe("\x1b[?1049h\x1b[2J\x1b[Hframe");
  expect(formatAttachReplay("frame", true, false)).toBe("\x1b[2J\x1b[Hframe");
  expect(formatAttachReplay("frame", false, true)).toBe("frame\n");

  const altReset = formatAttachDetachReset(true);
  expect(altReset).toContain("\x1b[?1049l");
  expect(altReset).toContain("\x1b[?25h");
  expect(altReset).toContain("\x1b[?1006l");
  expect(altReset).toContain("\x1b[?2004l");
  expect(altReset).toContain("\x1b[>4;0m");
  expect(altReset).not.toContain("\x1b[<u");
  expect(altReset).toContain("\x1b[?7h");

  const normalReset = formatAttachDetachReset(false);
  expect(normalReset).not.toContain("\x1b[?1049l");
  expect(normalReset).toContain("\x1b[?25h");
  expect(normalReset).not.toContain("\x1b[<u");
  expect(normalReset).toContain("\x1b[?7h");

  expect(formatAttachDetachReset(false, 1).split("\x1b[<u").length - 1).toBe(1);
  expect(formatAttachDetachReset(true, 2).split("\x1b[<u").length - 1).toBe(2);
  expect(formatAttachDetachReset(true, 2).indexOf("\x1b[<u")).toBeLessThan(
    formatAttachDetachReset(true, 2).indexOf("\x1b[?1049l"),
  );
  expect(ATTACH_KITTY_KEYBOARD_PUSH).toBe("\x1b[>0u");
});

describe("createKittyKeyboardTracker", () => {
  it("tracks net pushes and pops across split chunks without matching other CSI sequences", () => {
    const tracker = createKittyKeyboardTracker();
    expect(tracker.depth()).toBe(0);

    // Split `CSI > 5 u` across three chunks.
    tracker.feed(Buffer.from("hello\x1b"));
    tracker.feed(Buffer.from("[>5"));
    tracker.feed(Buffer.from("uworld"));
    expect(tracker.depth()).toBe(1);

    // Non-Kitty `CSI > 4 ; 0 m` and `CSI = 5 ; 1 u` do not change stack depth.
    tracker.feed(Buffer.from("\x1b[>4;0m\x1b[=5;1u"));
    expect(tracker.depth()).toBe(1);

    // Push twice more, including omitted flags (`\x1b[>u`).
    tracker.feed(Buffer.from("\x1b[>u\x1b[>1u"));
    expect(tracker.depth()).toBe(3);

    // Split `CSI < 2 u` across chunks -> depth 1.
    tracker.feed(Buffer.from("\x1b["));
    tracker.feed(Buffer.from("<2u"));
    expect(tracker.depth()).toBe(1);

    // Extra pops clamp at 0 and never go negative.
    tracker.feed(Buffer.from("\x1b[<u\x1b[<5u"));
    expect(tracker.depth()).toBe(0);

    // Subsequent push still counts from 0.
    tracker.feed("\x1b[>3u");
    expect(tracker.depth()).toBe(1);
  });

  it("accounts for the attach baseline push so a pre-attach TUI pop does not over-pop on detach", () => {
    const tracker = createKittyKeyboardTracker();
    tracker.feed(ATTACH_KITTY_KEYBOARD_PUSH);
    expect(tracker.depth()).toBe(1);

    // If the TUI emits `CSI < u` while shutting down, it pops our baseline entry -> 0 pops needed on detach.
    tracker.feed("\x1b[<u");
    expect(tracker.depth()).toBe(0);

    // Optional initialDepth initializes the tracker directly.
    const withInitial = createKittyKeyboardTracker(2);
    withInitial.feed("\x1b[<u");
    expect(withInitial.depth()).toBe(1);
  });

  it("tracks normal and alternate screen Kitty stacks separately and avoids popping normal on alt exit", () => {
    // Started on alt-screen with our attach-owned push, then TUI leaves alt-screen.
    const altToNormal = createKittyKeyboardTracker(0, true);
    altToNormal.feed(ATTACH_KITTY_KEYBOARD_PUSH);
    expect(altToNormal.depths()).toEqual({ normal: 0, alt: 1, altScreen: true });

    altToNormal.feed(Buffer.from("\x1b[?104"));
    altToNormal.feed(Buffer.from("9l"));
    expect(altToNormal.depths()).toEqual({ normal: 0, alt: 1, altScreen: false });

    // Detach on normal screen must NOT pop the normal stack with the stale alt push.
    const resetAfterAltExit = formatAttachDetachReset(
      altToNormal.depths().altScreen,
      altToNormal.depths(),
    );
    expect(resetAfterAltExit).not.toContain("\x1b[<u");
    expect(resetAfterAltExit).not.toContain("\x1b[?1049l");

    // Started on normal screen with our attach push, then TUI enters alt-screen and pushes once.
    const normalToAlt = createKittyKeyboardTracker(0, false);
    normalToAlt.feed(ATTACH_KITTY_KEYBOARD_PUSH);
    normalToAlt.feed("\x1b[?1049h\x1b[>5u");
    expect(normalToAlt.depths()).toEqual({ normal: 1, alt: 1, altScreen: true });

    // Detach pops alt stack BEFORE `\x1b[?1049l` and normal stack AFTER `\x1b[?1049l`.
    const resetFromAlt = formatAttachDetachReset(
      normalToAlt.depths().altScreen,
      normalToAlt.depths(),
    );
    const leaveIdx = resetFromAlt.indexOf("\x1b[?1049l");
    expect(leaveIdx).toBeGreaterThan(-1);
    expect(resetFromAlt.slice(0, leaveIdx).split("\x1b[<u").length - 1).toBe(1);
    expect(resetFromAlt.slice(leaveIdx).split("\x1b[<u").length - 1).toBe(1);
  });
});

describe("disableStdoutOpost", () => {
  function fakeSpawnResult(status: number | null, stdout = ""): SpawnSyncReturns<string> {
    return {
      pid: 1234,
      output: [null, stdout, ""],
      stdout,
      stderr: "",
      status,
      signal: null,
    };
  }

  it("disables opost on POSIX when stty reports opost enabled and restores idempotently", () => {
    for (const sttyOutput of [
      "speed 38400 baud;\noflags: opost onlcr -oxtabs -onocr -onlret\n", // BSD/macOS
      "speed 38400 baud; rows 24; columns 80;\nopost -olcuc -ocrnl onlcr -onocr\n", // GNU/Linux
    ]) {
      const calls: Array<{ cmd: string; args: readonly string[]; stdio: unknown }> = [];
      const opened: string[] = [];
      const closed: number[] = [];
      let nextFd = 40;

      const restore = disableStdoutOpost({
        isTTY: true,
        stdinIsTTY: false,
        platform: "darwin",
        openFdImpl: (path) => {
          opened.push(path);
          return nextFd++;
        },
        closeFdImpl: (fd) => {
          closed.push(fd);
        },
        spawnSyncImpl: ((cmd: string, args: readonly string[], options?: { stdio?: unknown }) => {
          calls.push({ cmd, args, stdio: options?.stdio });
          if (args[0] === "-a") return fakeSpawnResult(0, sttyOutput);
          return fakeSpawnResult(0);
        }) as unknown as typeof import("node:child_process").spawnSync,
      });

      expect(calls).toEqual([
        { cmd: "stty", args: ["-a"], stdio: [40, "pipe", "ignore"] },
        { cmd: "stty", args: ["-opost"], stdio: [41, "ignore", "ignore"] },
      ]);
      expect(opened).toEqual(["/dev/fd/1", "/dev/fd/1"]);
      expect(closed).toEqual([40, 41]);

      // Calling restore twice must invoke `stty opost` exactly once.
      restore();
      restore();
      expect(calls).toHaveLength(3);
      expect(calls[2]).toEqual({ cmd: "stty", args: ["opost"], stdio: [42, "ignore", "ignore"] });
      expect(closed).toEqual([40, 41, 42]);
    }
  });

  it("leaves stdout untouched when opost is already disabled", () => {
    const calls: Array<readonly string[]> = [];
    const restore = disableStdoutOpost({
      isTTY: true,
      stdinIsTTY: true,
      platform: "linux",
      openFdImpl: () => 50,
      closeFdImpl: () => {},
      spawnSyncImpl: ((_cmd: string, args: readonly string[]) => {
        calls.push(args);
        return fakeSpawnResult(0, "oflags: -opost onlcr -oxtabs\n");
      }) as unknown as typeof import("node:child_process").spawnSync,
    });

    restore();
    expect(calls).toEqual([["-a"]]);
  });

  it("is a no-op on win32 or when stdout is not a TTY", () => {
    let called = false;
    const spawnSyncImpl = (() => {
      called = true;
      return fakeSpawnResult(0);
    }) as unknown as typeof import("node:child_process").spawnSync;

    disableStdoutOpost({ isTTY: true, platform: "win32", spawnSyncImpl })();
    disableStdoutOpost({ isTTY: false, platform: "darwin", spawnSyncImpl })();
    expect(called).toBe(false);
  });

  it("falls back to inherit when /dev/fd/1 is unavailable and fd 0 and fd 1 share a TTY", () => {
    const calls: Array<{ args: readonly string[]; stdio: unknown }> = [];
    const restore = disableStdoutOpost({
      isTTY: true,
      stdinIsTTY: true,
      platform: "linux",
      openFdImpl: () => {
        throw new Error("ENOENT");
      },
      fstatSyncImpl: () => ({ dev: 10, ino: 42, rdev: 7 }),
      spawnSyncImpl: ((_cmd: string, args: readonly string[], options?: { stdio?: unknown }) => {
        calls.push({ args, stdio: options?.stdio });
        return fakeSpawnResult(0, "opost onlcr\n");
      }) as unknown as typeof import("node:child_process").spawnSync,
    });

    restore();
    expect(calls).toEqual([
      { args: ["-a"], stdio: ["inherit", "pipe", "ignore"] },
      { args: ["-opost"], stdio: ["inherit", "ignore", "ignore"] },
      { args: ["opost"], stdio: ["inherit", "ignore", "ignore"] },
    ]);
  });

  it("refuses inherit fallback when fd 0 and fd 1 are different TTYs or fstat fails", () => {
    let spawned = false;
    const spawnSyncImpl = (() => {
      spawned = true;
      return fakeSpawnResult(0, "opost onlcr\n");
    }) as unknown as typeof import("node:child_process").spawnSync;

    disableStdoutOpost({
      isTTY: true,
      stdinIsTTY: true,
      platform: "linux",
      openFdImpl: () => {
        throw new Error("ENOENT");
      },
      fstatSyncImpl: (fd) =>
        fd === 0 ? { dev: 10, ino: 1, rdev: 7 } : { dev: 10, ino: 2, rdev: 8 },
      spawnSyncImpl,
    })();

    disableStdoutOpost({
      isTTY: true,
      stdinIsTTY: true,
      platform: "linux",
      openFdImpl: () => {
        throw new Error("ENOENT");
      },
      fstatSyncImpl: () => {
        throw new Error("EBADF");
      },
      spawnSyncImpl,
    })();

    expect(spawned).toBe(false);
  });
});

describe("formatAttachViewport", () => {
  it("preserves SGR styles, RGB colors, wide CJK glyphs, and exact cursor position", async () => {
    const { Terminal } = await import("@xterm/headless");
    const term = new Terminal({ cols: 20, rows: 5, scrollback: 0, allowProposedApi: true });
    try {
      const input = "\x1b[1;31mBOLD\x1b[0m \x1b[38;2;10;20;30;48;5;236m界\x1b[0m\x1b[3;6Hprompt> ";
      await new Promise<void>((done) => term.write(input, done));

      const formatted = formatAttachViewport(term);
      expect(formatted.startsWith("\x1b[?7h\x1b[0m")).toBe(true);
      expect(formatted.endsWith("\x1b[3;14H")).toBe(true);

      const replayTerm = new Terminal({ cols: 20, rows: 5, scrollback: 0, allowProposedApi: true });
      try {
        await new Promise<void>((done) => replayTerm.write(formatted, done));
        const buf = replayTerm.buffer.active;
        const c0 = buf.getLine(0)?.getCell(0);
        expect(c0?.getChars()).toBe("B");
        expect(Boolean(c0?.isBold())).toBe(true);
        expect(c0?.getFgColor()).toBe(1);

        const cjk = buf.getLine(0)?.getCell(5);
        expect(cjk?.getChars()).toBe("界");
        expect(cjk?.getWidth()).toBe(2);
        expect(cjk?.isFgRGB()).toBe(true);
        expect(cjk?.getFgColor()).toBe((10 << 16) | (20 << 8) | 30);
        expect(cjk?.isBgPalette()).toBe(true);
        expect(cjk?.getBgColor()).toBe(236);

        expect(buf.getLine(2)?.translateToString(true)).toBe("     prompt> ");
        expect([buf.cursorX, buf.cursorY]).toEqual([13, 2]);
      } finally {
        replayTerm.dispose();
      }
    } finally {
      term.dispose();
    }
  });

  it("clamps cells, right-edge wide glyphs, and cursor to a smaller alt-screen viewport", async () => {
    const { Terminal } = await import("@xterm/headless");
    const term = new Terminal({ cols: 20, rows: 6, scrollback: 0, allowProposedApi: true });
    try {
      // Alternate-screen stays anchored at row 0. Place a wide CJK char starting
      // at col 9 (0-based 9..10) so it straddles a 10-column viewport right edge,
      // plus text on row 6 and cursor at (18, 5).
      const input = "\x1b[?1049h\x1b[1;1H123456789界\x1b[6;1HBOTTOM\x1b[6;19H";
      await new Promise<void>((done) => term.write(input, done));

      const formatted = formatAttachViewport(term, { cols: 10, rows: 3 });
      // Cursor must be clamped inside the 10x3 viewport (1-based: row 3, col 10).
      expect(formatted.endsWith("\x1b[3;10H")).toBe(true);

      const smallTerm = new Terminal({ cols: 10, rows: 3, scrollback: 0, allowProposedApi: true });
      try {
        await new Promise<void>((done) => smallTerm.write(formatted, done));
        const buf = smallTerm.buffer.active;
        // Row 0 has "123456789" and did NOT wrap the wide char onto row 1.
        expect(buf.getLine(0)?.translateToString(true)).toBe("123456789");
        expect(buf.getLine(1)?.translateToString(true)).toBe("");
        expect(buf.getLine(2)?.translateToString(true)).toBe("");
        expect([buf.cursorX, buf.cursorY]).toEqual([9, 2]);
      } finally {
        smallTerm.dispose();
      }
    } finally {
      term.dispose();
    }
  });

  it("preserves recent bottom rows on a 50-row normal-screen session viewed in 24 rows", async () => {
    const { Terminal } = await import("@xterm/headless");
    const term = new Terminal({ cols: 40, rows: 50, scrollback: 0, allowProposedApi: true });
    try {
      const lines = Array.from({ length: 49 }, (_, i) => `row-${i}\r\n`).join("") + "prompt> ";
      await new Promise<void>((done) => term.write(lines, done));

      const formatted = formatAttachViewport(term, { cols: 40, rows: 24 });
      const smallTerm = new Terminal({ cols: 40, rows: 24, scrollback: 0, allowProposedApi: true });
      try {
        await new Promise<void>((done) => smallTerm.write(formatted, done));
        const buf = smallTerm.buffer.active;
        expect(buf.getLine(0)?.translateToString(true)).toBe("row-26");
        expect(buf.getLine(22)?.translateToString(true)).toBe("row-48");
        expect(buf.getLine(23)?.translateToString(true)).toBe("prompt> ");
        expect([buf.cursorX, buf.cursorY]).toEqual([8, 23]);
      } finally {
        smallTerm.dispose();
      }
    } finally {
      term.dispose();
    }
  });

  it("keeps the cursor row visible when normal-screen has a lower footer", async () => {
    const { Terminal } = await import("@xterm/headless");
    const term = new Terminal({ cols: 30, rows: 8, scrollback: 0, allowProposedApi: true });
    try {
      const input = "\x1b[1;1HTOP\x1b[2;1HCURSOR-ROW\x1b[8;1HFOOTER\x1b[2;5H";
      await new Promise<void>((done) => term.write(input, done));

      const formatted = formatAttachViewport(term, { cols: 30, rows: 4 });
      const smallTerm = new Terminal({ cols: 30, rows: 4, scrollback: 0, allowProposedApi: true });
      try {
        await new Promise<void>((done) => smallTerm.write(formatted, done));
        const buf = smallTerm.buffer.active;
        // rowOffset = 1 keeps cursor row (original row 1) at viewport row 0.
        expect(buf.getLine(0)?.translateToString(true)).toBe("CURSOR-ROW");
        expect([buf.cursorX, buf.cursorY]).toEqual([4, 0]);
      } finally {
        smallTerm.dispose();
      }
    } finally {
      term.dispose();
    }
  });

  it("restores DECAWM off when the replayed app disabled autowrap", async () => {
    const { Terminal } = await import("@xterm/headless");
    const size = { cols: 6, rows: 3 };
    const raw = "\x1b[?7l123456";
    const live = "78";

    const orig = new Terminal({ ...size, scrollback: 0, allowProposedApi: true });
    try {
      await new Promise<void>((done) => orig.write(raw, done));
      expect(orig.modes.wraparoundMode).toBe(false);

      const formatted = formatAttachViewport(orig, size);
      expect(formatted.endsWith("\x1b[?7l")).toBe(true);

      await new Promise<void>((done) => orig.write(live, done));

      const replayed = new Terminal({ ...size, scrollback: 0, allowProposedApi: true });
      try {
        await new Promise<void>((done) => replayed.write(formatted, done));
        expect(replayed.modes.wraparoundMode).toBe(false);
        await new Promise<void>((done) => replayed.write(live, done));

        expect(replayed.buffer.active.getLine(0)?.translateToString(true)).toBe(
          orig.buffer.active.getLine(0)?.translateToString(true),
        );
        expect(replayed.buffer.active.getLine(0)?.translateToString(true)).toBe("123458");
        expect(replayed.buffer.active.getLine(1)?.translateToString(true)).toBe("");
      } finally {
        replayed.dispose();
      }
    } finally {
      orig.dispose();
    }
  });

  it("parks past column 80 via CUP when replaying a right-margin cursor into a wider viewport", async () => {
    const { Terminal } = await import("@xterm/headless");
    const term = new Terminal({ cols: 80, rows: 4, scrollback: 0, allowProposedApi: true });
    try {
      await new Promise<void>((done) => term.write("A".repeat(80), done));
      expect(term.buffer.active.cursorX).toBe(80);

      // Physical viewport is wider (120 cols) than the agent's 80-col PTY:
      // CUP parks at 1-based column 81 (`cursorX === 80`) so the next live
      // printable byte appends after column 80 instead of overwriting it.
      const formatted = formatAttachViewport(term, { cols: 120, rows: 4 });
      expect(formatted.endsWith("\x1b[1;81H")).toBe(true);

      const wideTerm = new Terminal({ cols: 120, rows: 4, scrollback: 0, allowProposedApi: true });
      try {
        await new Promise<void>((done) => wideTerm.write(formatted, done));
        expect(wideTerm.buffer.active.cursorX).toBe(80);
        expect(wideTerm.buffer.active.cursorY).toBe(0);

        await new Promise<void>((done) => wideTerm.write("Z", done));
        expect(wideTerm.buffer.active.getLine(0)?.translateToString(true)).toBe(
          `${"A".repeat(80)}Z`,
        );
        expect(wideTerm.buffer.active.cursorX).toBe(81);
      } finally {
        wideTerm.dispose();
      }
    } finally {
      term.dispose();
    }
  });
});
