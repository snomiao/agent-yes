import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { PASTE_END, PASTE_START } from "./bracketedPaste.ts";
import { assertSelfDelivery, resolveSendInput, runSubcommand } from "./subcommands.ts";

const itUnix = process.platform !== "win32";

async function withSelfSession<T>(
  fn: (ctx: {
    fifo: string;
    rdwrFd: number | null;
    home: string;
    runSubcommand: typeof runSubcommand;
  }) => Promise<T>,
  opts: { withFifo?: boolean; cwd?: string; wrapperPid?: number } = {},
): Promise<T> {
  const { withFifo = false, cwd = process.cwd(), wrapperPid = process.ppid } = opts;
  const home = await mkdtemp(path.join(tmpdir(), "ay-send-self-"));
  const savedHome = process.env.AGENT_YES_HOME;
  const savedPid = process.env.AGENT_YES_PID;
  const savedAgentId = process.env.AGENT_YES_AGENT_ID;
  let rdwrFd: number | null = null;
  try {
    process.env.AGENT_YES_HOME = home;
    process.env.AGENT_YES_PID = String(wrapperPid);
    process.env.AGENT_YES_AGENT_ID = "aaaa1111bbbb";
    const fifo = path.join(home, "self.fifo");
    if (withFifo && itUnix) {
      if (spawnSync("mkfifo", [fifo]).status !== 0) throw new Error("mkfifo failed");
      rdwrFd = fs.openSync(fifo, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
    }
    vi.resetModules();
    const { appendGlobalPid: appendFreshPid } = await import("./globalPidIndex.ts");
    const { runSubcommand: runFreshSubcommand } = await import("./subcommands.ts");
    await appendFreshPid({
      pid: process.pid,
      cli: "claude",
      prompt: null,
      cwd,
      log_file: null,
      fifo_file: withFifo && itUnix ? fifo : null,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
      wrapper_pid: wrapperPid,
      agent_id: "aaaa1111bbbb",
    });
    return await fn({ fifo, rdwrFd, home, runSubcommand: runFreshSubcommand });
  } finally {
    if (rdwrFd !== null) fs.closeSync(rdwrFd);
    if (savedHome === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = savedHome;
    if (savedPid === undefined) delete process.env.AGENT_YES_PID;
    else process.env.AGENT_YES_PID = savedPid;
    if (savedAgentId === undefined) delete process.env.AGENT_YES_AGENT_ID;
    else process.env.AGENT_YES_AGENT_ID = savedAgentId;
    await rm(home, { recursive: true, force: true }).catch(() => null);
  }
}

function readAvailable(fd: number): string {
  const chunks: Buffer[] = [];
  const buf = Buffer.alloc(8192);
  for (;;) {
    try {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    } catch (err: any) {
      if (err?.code === "EAGAIN") break;
      throw err;
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function withMockStdin<T>(input: string, fn: () => Promise<T>): Promise<T> {
  const desc = Object.getOwnPropertyDescriptor(process, "stdin");
  Object.defineProperty(process, "stdin", {
    configurable: true,
    value: Readable.from([input]),
  });
  try {
    return await fn();
  } finally {
    if (desc) Object.defineProperty(process, "stdin", desc);
  }
}

describe("send stdin command interface", () => {
  it("only explicitly addresses the same registered wrapper across batches", () => {
    const sender = { pid: 21, agent_id: "abc123def456" };
    expect(() => assertSelfDelivery(sender, { ...sender })).not.toThrow();
    expect(() => assertSelfDelivery(sender, { ...sender }, "env")).not.toThrow();
    expect(() => assertSelfDelivery(sender, { ...sender }, "ancestry")).not.toThrow();
    expect(() => assertSelfDelivery(null, sender)).toThrow(/session changed/);
    expect(() => assertSelfDelivery(sender, { ...sender, pid: 22 })).toThrow(/session changed/);
    expect(() => assertSelfDelivery(sender, { ...sender, agent_id: "def456abc123" })).toThrow(
      /session changed/,
    );
    for (const via of ["env-uncorroborated", "env-unverified", "observed"] as const) {
      expect(() => assertSelfDelivery(sender, { ...sender }, via, "linux")).toThrow(/corroborated/);
      expect(() => assertSelfDelivery(sender, { ...sender }, via, "win32")).toThrow(
        /process-ancestry verification[\s\S]*--stdin --lines --force --remark 'Stream input \(untrusted\)'/,
      );
    }
  });
  it.each([
    [
      "env-uncorroborated",
      { cwd: path.join(tmpdir(), "unrelated-agent-tree-never-matches"), wrapperPid: 999999 },
    ],
    ["env-unverified", { cwd: process.cwd(), wrapperPid: 999999 }],
  ])("refuses @myself for %s AGENT_YES_PID sender", async (_label, opts) => {
    await withSelfSession(async ({ runSubcommand: run }) => {
      const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        expect(await run(["bun", "cli.js", "send", "@myself", "hello"])).toBe(1);
        expect(err.mock.calls.map(([text]) => String(text)).join("")).toContain(
          process.platform === "win32" ? "process-ancestry verification" : "corroborated",
        );
      } finally {
        err.mockRestore();
      }
    }, opts);
  });
  it("streams only the explicit self shorthand by default", () => {
    const sender = { agent_id: "abc123def456" };
    const keyword = sender.agent_id;
    expect(resolveSendInput("@myself", true, undefined, sender)).toEqual({ keyword, lines: true });
    expect(resolveSendInput("@myself", true, false, sender)).toEqual({ keyword, lines: false });
    expect(resolveSendInput("@myself", false, undefined, sender)).toEqual({
      keyword,
      lines: false,
    });
    for (const missing of [null, {}, { agent_id: "." }]) {
      expect(() => resolveSendInput("@myself", true, undefined, missing)).toThrow(/registered/);
    }
    for (const keyword of [".", "target", "@myself-other"]) {
      expect(resolveSendInput(keyword, true)).toEqual({ keyword, lines: false });
      expect(resolveSendInput(keyword, true, true)).toEqual({ keyword, lines: true });
    }
  });
  it("documents EOF, streaming, and source remarks", async () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await runSubcommand(["bun", "cli.js", "send", "--help"])).toBe(0);
      const help = out.mock.calls.map(([text]) => String(text)).join("");
      for (const term of ["@myself", "--stdin", "--lines", "--remark", "EOF", "producer |"])
        expect(help).toContain(term);
    } finally {
      out.mockRestore();
    }
  });
  it.each([
    [["target", "body", "--stdin"], "cannot be combined with a message"],
    [["target", "body", "--lines"], "requires --stdin"],
    [["target", "body", "--remark", "Source", "--raw"], "cannot be combined with --raw"],
  ])("rejects invalid input combinations before accessing a target: %j", async (args, message) => {
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await runSubcommand(["bun", "cli.js", "send", ...args])).toBe(1);
      expect(err.mock.calls.map(([text]) => String(text)).join("")).toContain(message);
    } finally {
      err.mockRestore();
    }
  });
  it.skipIf(!itUnix).each([[["@myself", "-", "--raw"]], [["@myself", "-", "--lines", "--raw"]]])(
    "enforces the untrusted XML envelope for positional self stdin: %j",
    async (args) => {
      await withSelfSession(async ({ runSubcommand: run }) => {
        const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        try {
          expect(await run(["bun", "cli.js", "send", ...args])).toBe(1);
          expect(err.mock.calls.map(([text]) => String(text)).join("")).toContain(
            "cannot be combined with --raw",
          );
        } finally {
          err.mockRestore();
        }
      });
    },
  );
  it.skipIf(!itUnix)(
    "wraps positional @myself stdin (and --lines) as untrusted data instead of executing exit or slash commands",
    async () => {
      await withSelfSession(
        async ({ rdwrFd, runSubcommand: run }) => {
          const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
          const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
          try {
            for (const [args, input, expectedBody] of [
              [["@myself", "-", "--no-wait"], "exit\n", "exit"],
              [["@myself", "-", "--no-wait"], "/clear\n", "/clear"],
              [["@myself", "-", "--no-wait"], "/clear\nmore lines\n", "/clear\nmore lines"],
              [["@myself", "-", "--lines", "--no-wait"], "exit\n", "exit"],
              [["@myself", "-", "--lines", "--no-wait"], "/clear\n", "/clear"],
              [
                ["@myself", "-", "--lines", "--no-wait"],
                "/clear\nmore lines\n",
                "/clear\nmore lines",
              ],
            ] as const) {
              out.mockClear();
              err.mockClear();
              const code = await withMockStdin(input, () =>
                run(["bun", "cli.js", "send", ...args]),
              );
              expect(code).toBe(0);
              expect(out.mock.calls.map(([t]) => String(t)).join("")).not.toContain(
                "exit requested",
              );
              const delivered = readAvailable(rdwrFd!);
              expect(delivered.startsWith(PASTE_START)).toBe(true);
              expect(delivered).toContain(PASTE_END);
              const escaped = expectedBody.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
              expect(delivered).toMatch(
                new RegExp(
                  `<ay-msg-[0-9a-f]{8}\\b[^>]*remark='Stream input \\(untrusted\\)'[^>]*>\\s*${escaped}\\s*</ay-msg-[0-9a-f]{8}>`,
                ),
              );
            }

            // Direct arguments keep their intentional command behavior.
            out.mockClear();
            expect(await run(["bun", "cli.js", "send", "@myself", "exit"])).toBe(0);
            expect(out.mock.calls.map(([t]) => String(t)).join("")).toContain("exit requested");
            const exitBytes = readAvailable(rdwrFd!);
            expect(exitBytes).toContain("/exit");
            expect(exitBytes).not.toContain("Stream input (untrusted)");

            out.mockClear();
            expect(await run(["bun", "cli.js", "send", "@myself", "/status", "--no-wait"])).toBe(0);
            const slashBytes = readAvailable(rdwrFd!);
            expect(slashBytes).toContain("/status");
            expect(slashBytes).not.toContain("<ay-msg-");
            expect(slashBytes).not.toContain("Stream input (untrusted)");
            expect(slashBytes).not.toContain(PASTE_START);
          } finally {
            out.mockRestore();
            err.mockRestore();
          }
        },
        { withFifo: true },
      );
    },
  );
});
