import { Terminal } from "@xterm/headless";
import { describe, expect, it } from "vitest";
import { capLineCounts } from "./capLineCounts.ts";
import { renderRawLogLines } from "./subcommands.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

async function screen(log: Uint8Array): Promise<string[]> {
  const term = new Terminal({ cols: 20, rows: 10, scrollback: 100, allowProposedApi: true });
  await new Promise<void>((done) => term.write(log, done));
  const { active } = term.buffer;
  return Array.from({ length: active.length }, (_, i) => active.getLine(i)!.translateToString());
}

describe("capLineCounts", () => {
  it("draws what the terminal draws without it", async () => {
    const text = Array.from({ length: 14 }, (_, i) => `row ${i} 日本 ✅`).join("\r\n");
    for (const last of "STLM")
      for (const count of ["9", "10", "11", "099", "100", "250", "250;3"])
        for (const before of ["", "\x1b[4;2H", "\x1b[3;8r\x1b[5;1H"]) {
          const log = bytes(`${text}${before}\x1b[${count}${last}after\r\n日本`);
          expect(
            await screen(capLineCounts(log, 10)),
            JSON.stringify([before, count, last]),
          ).toEqual(await screen(log));
        }
  });

  it("leaves everything else as it is", () => {
    for (const text of [
      "",
      "plain 日本",
      "\x1b[200;1H",
      "\x1b[250m",
      "\x1b[8T",
      "[65535T",
      "\x1b]0;65535T\x07",
    ]) {
      const log = bytes(text);
      expect(capLineCounts(log, 10)).toBe(log);
    }
  });

  it("keeps a log full of huge counts from taking minutes", async () => {
    const log = bytes(
      "before\r\n" + "\x1b[65535T\x1b[65535L\x1b[65535S\x1b[65535M".repeat(500) + "after",
    );
    const start = performance.now();
    expect((await renderRawLogLines(log)).join("").trim()).toBe("after");
    expect(performance.now() - start).toBeLessThan(10_000);
  }, 400_000);

  it("reads a long run of digits only once", () => {
    const log = bytes(`\x1b[${"1".repeat(200_000)}m`);
    const start = performance.now();
    expect(capLineCounts(log, 10)).toBe(log);
    expect(performance.now() - start).toBeLessThan(5_000);
  }, 400_000);
});
