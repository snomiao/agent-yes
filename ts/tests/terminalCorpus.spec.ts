import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { renderRawLogLines } from "../subcommands.ts";
import { CORPUS_FILE, draw, drawAgain, type Drawing } from "./terminalCorpus.ts";

describe("tests/fixtures/terminal.jsonl", () => {
  const committed = readFileSync(CORPUS_FILE, "utf8");

  it("has what xterm.js draws", () => {
    if (committed === drawAgain(committed)) return;
    expect.fail(
      "xterm.js draws other rows now: " +
        "run `bun ts/tests/terminalCorpus.ts`, then the tests of rs/src/terminal.rs",
    );
  });

  it("is drawn by the terminal of `ay cat`, which keeps 50,000 rows", async () => {
    for (const line of committed.trimEnd().split("\n")) {
      const { rows, cols, log } = JSON.parse(line) as Drawing;
      const bytes = Buffer.from(log, "latin1");
      const want = draw({ rows, cols, scrollback: 50_000 }, bytes);
      if (want) expect(await renderRawLogLines(bytes, { rows, cols })).toEqual(want);
    }
    const long = Buffer.from("x\n".repeat(60_000));
    expect(await renderRawLogLines(long, { rows: 50, cols: 200 })).toHaveLength(50_049);
  });

  it("is not commented on by xterm.js", async () => {
    const said = vi.spyOn(console, "error").mockReturnValue();
    expect(await renderRawLogLines(Buffer.from("\x1b_é\x1b\\ok"))).toEqual(["ok"]);
    expect(said).not.toHaveBeenCalled();
    said.mockRestore();
  });
});
