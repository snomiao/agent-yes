import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";
import { PASTE_END } from "./bracketedPaste.ts";

let testHome: string;
vi.mock("os", async () => ({
  ...(await vi.importActual<typeof import("os")>("os")),
  homedir: () => testHome,
}));

let savedHome: string | undefined;
let savedPid: string | undefined;
const heldFds: number[] = [];
beforeEach(async () => {
  testHome = await mkdtemp(path.join(tmpdir(), "ay-source-"));
  savedHome = process.env.AGENT_YES_HOME;
  savedPid = process.env.AGENT_YES_PID;
  process.env.AGENT_YES_HOME = path.join(testHome, ".agent-yes");
  delete process.env.AGENT_YES_PID;
  vi.resetModules();
});
afterEach(async () => {
  if (savedHome === undefined) delete process.env.AGENT_YES_HOME;
  else process.env.AGENT_YES_HOME = savedHome;
  if (savedPid !== undefined) process.env.AGENT_YES_PID = savedPid;
  for (const fd of heldFds.splice(0)) fs.closeSync(fd);
  await rm(testHome, { recursive: true, force: true }).catch(() => null);
});

const run = async (args: string[]) => {
  const { runSubcommand } = await import("./subcommands.ts");
  return runSubcommand(["bun", "cli.js", "send", ...args]);
};
const capture = (stream: NodeJS.WriteStream) => {
  const chunks: string[] = [];
  const original = stream.write.bind(stream);
  (stream as any).write = (s: unknown) => (chunks.push(String(s)), true);
  return { text: () => chunks.join(""), restore: () => ((stream as any).write = original) };
};

describe("ay send --source (text piped in by `producer | ay <cli>`)", () => {
  it("is documented in the send help", async () => {
    const out = capture(process.stdout);
    try {
      expect(await run(["--help"])).toBe(0);
      expect(out.text()).toContain("--source");
    } finally {
      out.restore();
    }
  });

  it("rejects an empty label and a --raw combination before touching any target", async () => {
    const err = capture(process.stderr);
    try {
      expect(await run(["target", "body", "--source", ""])).toBe(1);
      expect(err.text()).toContain("--source needs a label");
      expect(await run(["target", "body", "--source", "stdin", "--raw"])).toBe(1);
      expect(err.text()).toContain("cannot be combined with --raw");
    } finally {
      err.restore();
    }
  });

  const unix = process.platform === "linux" || process.platform === "darwin";
  it.skipIf(!unix)(
    "sends the piped lines as shell-origin envelopes: no ancestry, sanitised, truncated, never deduped",
    async () => {
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      const fifo = path.join(testHome, "agent.fifo");
      if (spawnSync("mkfifo", [fifo]).status !== 0) return; // no mkfifo: nothing to test
      const reader = fs.openSync(fifo, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
      heldFds.push(reader);
      // The "agent" is this very test process, so without --source the process
      // tree would label the text as the agent's own words (and the self-send
      // guard would refuse it).
      await appendGlobalPid({
        pid: process.pid,
        cli: "claude",
        prompt: null,
        cwd: process.cwd(),
        log_file: null,
        fifo_file: fifo,
        status: "active",
        exit_code: null,
        exit_reason: null,
        started_at: Date.now() - 60_000,
      });

      const stdin = new PassThrough();
      const original = Object.getOwnPropertyDescriptor(process, "stdin")!;
      Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
      const err = capture(process.stderr);
      const out = capture(process.stdout);
      let code: number | null;
      try {
        const sent = run([
          String(process.pid),
          "--stdin",
          "--lines",
          "--source",
          "stdin",
          "--no-wait",
        ]);
        stdin.write("alpha\r\n");
        stdin.write("evil \x1b[201~ \x00 text\n");
        stdin.write("L".repeat(3000) + "\n");
        stdin.write("alpha\r\n"); // the same line again: a duplicate, still delivered
        stdin.end();
        code = await sent;
      } finally {
        Object.defineProperty(process, "stdin", original);
        err.restore();
        out.restore();
      }
      expect(code, err.text()).toBe(0);

      const buf = Buffer.alloc(1 << 16);
      let received = "";
      for (;;) {
        let n = 0;
        try {
          n = fs.readSync(reader, buf, 0, buf.length, null);
        } catch {
          break;
        }
        if (!n) break;
        received += buf.subarray(0, n).toString();
      }
      expect(received).toContain(`from="shell `);
      expect(received).toContain("remark='Source: stdin'");
      expect(received).not.toContain("via process-tree");
      expect(received).not.toContain("claude #");
      expect(received).toContain("evil \\x1b[201~ \\x00 text");
      expect(received).toMatch(/L+\.\.\.\[\+\d+ chars truncated\]/);
      // Each message is exactly one paste: the only paste-end markers are ours.
      const messages = received.split(PASTE_END).length - 1;
      expect(messages).toBeGreaterThanOrEqual(1);
      expect(received.match(/<ay-msg-[0-9a-f]{8} /g)?.length).toBe(messages);
      // Not deduplicated: both copies of "alpha" were delivered.
      expect(received.match(/alpha/g)?.length).toBe(2);
    },
    30000,
  );
});
