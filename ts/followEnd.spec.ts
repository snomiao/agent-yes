import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runSubcommand } from "./subcommands.ts";

// A log can grow faster than it is drawn, so there may be much left of it when
// the wait ends.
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

  it("prints every row once and in order when its time is up in between", async () => {
    const { code } = await wait("--timeout", "1s");
    const rows = Array.from({ length: 600_000 }, (_, i) => `row ${i}`);
    const text = rows.map((row) => row + "\r\n");
    appendFileSync(log, text.slice(0, 400_000).join(""));
    await sleep(200);
    appendFileSync(log, text.slice(400_000).join(""));
    expect(await code).toBe(2);
    const printed = out.split("\n").filter((row) => row.startsWith("row"));
    printed.pop(); // where it stopped
    expect(printed.length).toBeGreaterThan(100);
    expect(printed.findIndex((row, i) => row !== rows[i])).toBe(-1);
  }, 120_000);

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
