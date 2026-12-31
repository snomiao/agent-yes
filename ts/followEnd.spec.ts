import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runSubcommand } from "./subcommands.ts";

/**
 * A whole screen with an input box, as an agent draws it: the cursor never passes a
 * row.
 */
function screen(...rows: string[]): string {
  const rule = "──────────";
  const all = [...rows, rule, "❯ ", rule];
  const drawn = all.map((row, at) => `\x1b[${at + 1};1H\x1b[K${row}`);
  return `\x1b[?25l${drawn.join("")}\x1b[?25h`;
}

describe.skipIf(process.platform === "win32")("the end of `ay tail --until`", () => {
  let dir: string;
  let log: string;
  let agent: ChildProcess;
  let out = "";

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "ay-follow-end-"));
    vi.stubEnv("AGENT_YES_HOME", dir);
    log = path.join(dir, "a.raw.log");
    writeFileSync(log, "old\r\n");
    agent = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)"], { stdio: "ignore" });
    const record = { pid: agent.pid, cli: "claude", cwd: dir, log_file: log, status: "active" };
    writeFileSync(
      path.join(dir, "pids.jsonl"),
      JSON.stringify({ ...record, started_at: Date.now() }) + "\n",
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    agent.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });

  /** The exit code to be, once the command waits. */
  async function wait(...options: string[]): Promise<{ code: Promise<number | null> }> {
    out = "";
    vi.spyOn(process.stdout, "write").mockImplementation((text) => {
      out += text;
      return true;
    });
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const argv = ["bun", "ay", "tail", `${agent.pid}`, "--until", "DONE", ...options];
    const code = runSubcommand(argv);
    await vi.waitFor(() => expect(stderr.mock.calls.join("")).toContain("waiting for"));
    return { code };
  }

  it("sees what an agent printed last, however much it was", async () => {
    const { code } = await wait("-q");
    appendFileSync(log, "a\r\n".repeat(400_000) + "DONE\r\n");
    agent.kill("SIGKILL");
    expect(await code).toBe(0);
  }, 120_000);

  // A log can grow faster than it is drawn, so there may be much left of it when the
  // wait ends.
  it.each([
    { end: "its time is up in between", isGone: false },
    { end: "its time is up after the agent's end", isGone: true },
  ])(
    "prints whole rows, each once and in order, when $end",
    async ({ isGone }) => {
      const { code } = await wait("--timeout", "2s");
      const start = Date.now();
      const all = 3_000_000;
      const write = (from: number, end: number) => {
        for (let at = from; at < end; at += 100_000)
          appendFileSync(
            log,
            Array.from({ length: 100_000 }, (_, i) => `row ${at + i}\r\n`).join(""),
          );
      };
      write(0, 400_000);
      if (isGone) agent.kill("SIGKILL");
      await sleep(200);
      write(400_000, all);
      const ended = await code;
      // Two seconds, and one for what it had begun to read.
      expect(Date.now() - start).toBeLessThan(8_000);
      const printed = out.split("\n").filter((row) => row.startsWith("row"));
      expect(printed.length).toBeGreaterThan(100);
      // A fast machine is done before the time is up.
      expect(ended).toBe(isGone && printed.length === all ? 1 : 2);
      expect(printed.findIndex((row, i) => row !== `row ${i}`)).toBe(-1);
    },
    120_000,
  );

  it("finds a row on the screen of an agent that draws", async () => {
    writeFileSync(log, "\x1b[?1049h" + screen("● Read a file"));
    const { code } = await wait("-q");
    // It is typed there, and that is no answer.
    appendFileSync(log, "\x1b[3;1H❯ is it DONE?");
    await sleep(2_000);
    for (const text of ["● All", "● All is", "● All is DONE"]) {
      appendFileSync(log, screen("● Read a file", "", text));
      await sleep(100);
    }
    expect(await code).toBe(0);
    expect(out).toBe("● All is DONE\n");
  }, 60_000);

  it("does not take for new what is drawn again for another size", async () => {
    const sizes = path.join(dir, "ptysize");
    mkdirSync(sizes);
    writeFileSync(path.join(sizes, `${agent.pid}`), "40 10");
    const old = ["one row that is longer than", "the other size has room for"];
    writeFileSync(log, screen("first", ...old));
    const { code } = await wait();
    out = "";
    writeFileSync(path.join(sizes, `${agent.pid}`), "80 12");
    appendFileSync(log, "\x1b[2J" + screen("first", old.join(" "), "a new one"));
    await vi.waitFor(() => expect(out).toContain("a new one"), 10_000);
    appendFileSync(log, screen("first", old.join(" "), "a new one", "DONE"));
    expect(await code).toBe(0);
    expect(out).toBe("a new one\nDONE\n");
  }, 60_000);

  it("takes no row for new that is drawn again when its time is up", async () => {
    const old = Array.from({ length: 12_000 }, (_, i) => `row ${i} DONE\r\n`).join("");
    writeFileSync(log, old);
    const { code } = await wait("--timeout", "1s");
    const before = out;
    // It cannot be through with all of them by then.
    appendFileSync(log, `\x1b[2J\x1b[3J\x1b[H${old}`.repeat(100));
    expect(await code).toBe(2);
    expect(
      out
        .slice(before.length)
        .match(/^row.*$/gm)
        ?.slice(0, 3),
    ).toBeUndefined();
  }, 120_000);

  it("finds the end of a row in the final log, when it has seen it begin", async () => {
    const { code } = await wait();
    appendFileSync(log, "first\r\nall is");
    await vi.waitFor(() => expect(out).toContain("first\n"), 10_000);
    writeFileSync(path.join(dir, "a.log"), "old\nfirst\nall is DONE\n");
    rmSync(log);
    agent.kill("SIGKILL");
    expect(await code).toBe(0);
    expect(out).toMatch(/\nfirst\nall is DONE\n+$/);
  }, 60_000);
});
