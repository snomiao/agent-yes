import { describe, expect, it } from "vitest";
import {
  readPidLine,
  spawnHiddenDetached,
  type LauncherChild,
  type LauncherSpawnOptions,
} from "./spawnHiddenDetached.ts";

/** A stream that yields `chunks`, then ends (or stays open with `hang`). */
function streamOf(chunks: string[], hang = false): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const s of chunks) c.enqueue(enc.encode(s));
      if (!hang) c.close();
    },
  });
}

interface Call {
  argv: string[];
  opts: LauncherSpawnOptions;
}

/** A fake spawn whose children behave per `script[i]` for the i-th call. */
function fakeSpawn(script: { pid: number; stdout?: string[]; hang?: boolean; code?: number }[]) {
  const calls: Call[] = [];
  const killed: number[] = [];
  const spawn = (argv: string[], opts: LauncherSpawnOptions): LauncherChild => {
    const s = script[calls.length]!;
    calls.push({ argv, opts });
    // A hung launcher only exits once it is killed.
    let onKill = () => {};
    const exited = s.hang
      ? new Promise<number>((r) => (onKill = () => r(1)))
      : Promise.resolve(s.code ?? 0);
    return {
      pid: s.pid,
      stdout: opts.stdout === "pipe" ? streamOf(s.stdout ?? [], s.hang) : undefined,
      exited,
      kill: () => {
        killed.push(s.pid);
        onKill();
      },
      unref: () => {},
    };
  };
  return { spawn, calls, killed };
}

const LAUNCHER = "C:\\bin\\ay-spawn-hidden.exe";
const ARGV = ["C:\\bin\\ay.exe", "claude", "--", "hello"];

describe("spawnHiddenDetached", () => {
  it("starts the agent with --detach and returns the pid the launcher printed", async () => {
    const f = fakeSpawn([{ pid: 1111, stdout: ["2222\n"] }]);
    const warnings: string[] = [];
    const r = await spawnHiddenDetached(LAUNCHER, ARGV, {
      cwd: "/repo/alpha",
      spawn: f.spawn,
      warn: (m) => void warnings.push(m),
    });
    expect(r.pid).toBe(2222);
    expect(r.detached).toBe(true);
    expect(r.inJob).toBe(false);
    expect(warnings).toEqual([]);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.argv).toEqual([LAUNCHER, "--detach", ...ARGV]);
    expect(f.calls[0]!.opts.stdout).toBe("pipe");
    expect(f.calls[0]!.opts.cwd).toBe("/repo/alpha");
  });

  it("warns when the daemon's job kept the agent (in-job)", async () => {
    const f = fakeSpawn([{ pid: 1111, stdout: ["2222 in-job\n"] }]);
    const warnings: string[] = [];
    const r = await spawnHiddenDetached(LAUNCHER, ARGV, {
      cwd: "/repo/alpha",
      spawn: f.spawn,
      warn: (m) => void warnings.push(m),
    });
    expect(r.pid).toBe(2222);
    expect(r.inJob).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/forbids breakaway/);
  });

  it("passes the handshake window as --wait-ms", async () => {
    const f = fakeSpawn([{ pid: 1111, stdout: ["2222\n"] }]);
    await spawnHiddenDetached(LAUNCHER, ARGV, { cwd: "/repo/alpha", waitMs: 5000, spawn: f.spawn });
    expect(f.calls[0]!.argv).toEqual([LAUNCHER, "--detach", "--wait-ms=5000", ...ARGV]);
  });

  it("falls back to the old invocation when the launcher predates --detach", async () => {
    // An old launcher runs "--detach" as the program, fails, exits 3, prints nothing.
    const f = fakeSpawn([
      { pid: 1111, code: 3 },
      { pid: 3333, code: 0 },
    ]);
    let stderrCalls = 0;
    const warnings: string[] = [];
    const r = await spawnHiddenDetached(LAUNCHER, ARGV, {
      cwd: "/repo/alpha",
      env: { A: "1" },
      stderr: () => `stderr-${++stderrCalls}`,
      spawn: f.spawn,
      warn: (m) => void warnings.push(m),
    });
    expect(r.detached).toBe(false);
    expect(r.inJob).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/predates --detach/);
    expect(r.pid).toBe(3333);
    expect(f.calls).toHaveLength(2);
    expect(f.calls[1]!.argv).toEqual([LAUNCHER, ...ARGV]);
    expect(f.calls[1]!.opts.stdout).toBe("ignore");
    expect(f.calls[1]!.opts.env).toEqual({ A: "1" });
    // Each attempt gets its own stderr target, so the fallback can reset it.
    expect(f.calls.map((c) => c.opts.stderr)).toEqual(["stderr-1", "stderr-2"]);
  });

  it("never starts a second agent when the launcher exited 0 without a pid", async () => {
    // e.g. its pid write failed: the agent is already running.
    const f = fakeSpawn([{ pid: 1111, code: 0 }]);
    const warnings: string[] = [];
    const r = await spawnHiddenDetached(LAUNCHER, ARGV, {
      cwd: "/repo/alpha",
      spawn: f.spawn,
      warn: (m) => void warnings.push(m),
    });
    expect(f.calls).toHaveLength(1);
    expect(r.pid).toBe(1111);
    expect(warnings[0]).toMatch(/reported no pid/);
  });

  it("kills a launcher that never reports a pid, then falls back", async () => {
    const f = fakeSpawn([
      { pid: 1111, hang: true },
      { pid: 3333, code: 0 },
    ]);
    const r = await spawnHiddenDetached(LAUNCHER, ARGV, {
      cwd: "/repo/alpha",
      pidTimeoutMs: 20,
      spawn: f.spawn,
      warn: () => {},
    });
    expect(f.killed).toEqual([1111]);
    expect(r.detached).toBe(false);
    expect(r.pid).toBe(3333);
  });
});

describe("readPidLine", () => {
  it("joins a pid split across chunks and ignores what follows the line", async () => {
    expect(await readPidLine(streamOf(["12", "34\r", "\nnoise"], true), 1000)).toEqual({
      pid: 1234,
      inJob: false,
    });
    expect(await readPidLine(streamOf(["1234 in-job\r\n"]), 1000)).toEqual({
      pid: 1234,
      inJob: true,
    });
  });

  it("rejects output that isn't a pid", async () => {
    expect(await readPidLine(streamOf(["CreateProcessW failed (2)\n"]), 1000)).toBeUndefined();
    expect(await readPidLine(streamOf(["0\n"]), 1000)).toBeUndefined();
    expect(await readPidLine(streamOf(["1234 other\n"]), 1000)).toBeUndefined();
    expect(await readPidLine(streamOf([]), 1000)).toBeUndefined();
    expect(await readPidLine(undefined, 1000)).toBeUndefined();
  });

  it("gives up at the deadline instead of waiting for EOF", async () => {
    const t0 = Date.now();
    expect(await readPidLine(streamOf(["12"], true), 30)).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
