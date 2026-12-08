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
