import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { existsSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A parked message delivered by `ay send-drain` must advance the idle clock the
// same way a direct send does: stamp activity/<pid>.input, never the human .stdin.

let testHome: string;
vi.mock("os", async () => ({
  ...(await vi.importActual<typeof import("os")>("os")),
  homedir: () => testHome,
}));

let savedAyHome: string | undefined;
beforeEach(async () => {
  testHome = await mkdtemp(path.join(tmpdir(), "ay-drain-stamp-"));
  savedAyHome = process.env.AGENT_YES_HOME;
  process.env.AGENT_YES_HOME = path.join(testHome, ".agent-yes");
  vi.resetModules();
});
afterEach(async () => {
  if (savedAyHome === undefined) delete process.env.AGENT_YES_HOME;
  else process.env.AGENT_YES_HOME = savedAyHome;
  await rm(testHome, { recursive: true, force: true });
});

const RULE = `\x1b[90m${"─".repeat(60)}\x1b[0m`;
const at = (row: number, text: string) => `\x1b[${row};1H\x1b[2K${text}`;
// A full-height Claude-style screen whose input box is empty.
const EMPTY_COMPOSER = (() => {
  const screen: string[] = [];
  for (let i = 0; i < 38; i++) screen.push(`● step ${i}: lorem ipsum`);
  screen.push("❯ please summarise the plan");
  for (let i = 0; i < 7; i++) screen.push(`  answer line ${i}`);
  screen.push(RULE, "❯ ", RULE, "\x1b[90m  ? for shortcuts\x1b[0m");
  return "\x1b[2J" + screen.map((t, i) => at(i + 1, t)).join("") + "\x1b[48;3H";
})();

describe("send-drain input stamping", () => {
  // Unix-only: `writeToIpc` delivers through `net.connect(<named pipe>)` on Windows,
  // so the regular file this test uses as a stand-in FIFO can never accept the
  // delivery there and `send-drain` exits 1. Faking a Windows named-pipe server is
  // out of scope here. (Inferred from the code path; not reproduced on Windows.)
  it.skipIf(process.platform === "win32")(
    "stamps .input (not .stdin) when a parked message is delivered",
    async () => {
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      const { enqueuePending } = await import("./composerGuard.ts");
      const { runSubcommand } = await import("./subcommands.ts");
      const { inputActivityFile } = await import("./stdinActivity.ts");

      const log = path.join(testHome, "agent.log");
      const fifo = path.join(testHome, "agent.fifo");
      await writeFile(log, EMPTY_COMPOSER);
      await writeFile(fifo, "");
      const pid = process.pid;
      await appendGlobalPid({
        pid,
        cli: "claude",
        prompt: null,
        cwd: testHome,
        log_file: log,
        fifo_file: fifo,
        status: "active",
        exit_code: null,
        exit_reason: null,
        started_at: Date.now(),
      });
      await enqueuePending({
        queuedAt: Date.now(),
        pid,
        fifoPath: fifo,
        fullBody: "parked hello",
        trailing: "",
        identity: "parked hello",
        record: { body: "parked hello" },
      });

      const code = await runSubcommand(["bun", "cli.js", "send-drain", String(pid)]);
      expect(code).toBe(0);
      expect(await readFile(fifo, "utf-8")).toContain("parked hello");
      expect(existsSync(inputActivityFile(pid))).toBe(true);
      expect(existsSync(path.join(path.dirname(inputActivityFile(pid)), `${pid}.stdin`))).toBe(
        false,
      );
    },
    30_000,
  );
});
