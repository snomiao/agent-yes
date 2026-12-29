import { expect, test } from "vitest";
import { XtermProxy } from "./xterm-proxy.ts";

test("retains alternate-screen history flag across split escapes and same-chunk exit", async () => {
  const terminal = new XtermProxy({ writeToPty: () => {} });
  const reader = terminal.readable.getReader();
  try {
    terminal.write("\x1b[?10");
    await reader.read();
    expect(terminal.hasUsedAltScreen).toBe(false);
    terminal.write("49herased frame\x1b[?1049l");
    await reader.read();
    expect(terminal.hasUsedAltScreen).toBe(true);
  } finally {
    reader.releaseLock();
    terminal.dispose();
  }
});

test("idle delivery requires an empty composer and ignores dim suggestions", async () => {
  const terminal = new XtermProxy({ writeToPty: () => {} });
  const reader = terminal.readable.getReader();
  try {
    for (const [screen, empty] of [
      ["loading", false],
      ["› \x1b[2mAsk Codex to do anything\x1b[22m\r\n? for shortcuts", true],
      ["› pending draft\r\n? for shortcuts", false],
      ["› \r\nmore text\r\n? for shortcuts", false],
    ] as const) {
      terminal.write("\x1b[2J\x1b[H" + screen);
      await reader.read();
      expect(terminal.emptyComposer("codex")).toBe(empty);
    }
  } finally {
    reader.releaseLock();
    terminal.dispose();
  }
});

test("OpenCode idle delivery needs the placeholder near its footer", async () => {
  const term = new XtermProxy({ rows: 36, writeToPty: () => {} });
  const reader = term.readable.getReader();
  try {
    for (const [body, expected] of [
      ["┃ Ask anything", true],
      ["┃ started draft", false],
      ["Ask anything" + "\r\n".repeat(12) + "┃ draft", false],
    ] as const) {
      term.write("\x1b[2J\x1b[H" + body + "\r\ntab agents ctrl+p commands");
      await reader.read();
      expect(term.emptyComposer("opencode")).toBe(expected);
    }
  } finally {
    reader.releaseLock();
    term.dispose();
  }
});
