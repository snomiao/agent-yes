import { afterEach, describe, it, expect, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { IdleHooks, validateIdleRequest, type IdleRequest } from "./idleHooks.ts";
import { callIdle, listenIdle } from "./idleSocket.ts";
import { cmdOnIdle, parseIdle } from "./onIdle.ts";
import type { GlobalPidRecord } from "./globalPidIndex.ts";

const set = (name = "ci", message = "Check CI", delayMs = 1000) =>
  ({ op: "set", name, message, delayMs }) as const;
const list = { op: "list" } as const;
const compact = set("compact", "/compact");
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("on-idle", () => {
  it("registers during work and times from the last stop, including autonomous turns", () => {
    const q = new IdleHooks("test", "codex");
    q.observe(true, 0);
    expect(q.request(set(), 100)).toMatchObject({ hooks: [{ remainingMs: null }] });
    expect(q.due(5000)).toBeUndefined();
    q.observe(false, 5000);
    q.observe(true, 5800);
    q.observe(false, 7000);
    q.observe(false, 7500);
    expect(q.due(7999)).toBeUndefined();
    const due = q.due(8000)!;
    expect(q.consume(due, 8000)).toBe(true);
    q.observe(false, 9000);
    expect(q.due(30000)).toBeUndefined();
    expect(q.request(list)).toEqual({ ok: true, hooks: [] });
  });
  it("serializes deadlines and respects replacement and cancellation under the send lock", () => {
    const q = new IdleHooks("test", "agy");
    q.request(set("late", "review", 5000), 0);
    q.request(set(), 0);
    const stale = q.due(6000)!;
    expect(stale.name).toBe("ci");
    q.request(set("ci", "new", 1), 6000);
    expect(q.consume(stale, 6001)).toBe(false);
    const first = q.due(6001)!;
    expect(first.name).toBe("late");
    q.request({ op: "cancel", name: "late" });
    expect(q.consume(first, 6001)).toBe(false);
    expect(q.due(6001)?.message).toBe("new");
    expect(q.request({ op: "cancel", name: "all" })).toEqual({ ok: true, hooks: [] });
    expect(() => q.request({ op: "cancel", name: "ci" })).toThrow(/Unknown/);
  });
  it("bounds the queue without blocking replacement", () => {
    const q = new IdleHooks("test", "claude");
    for (let i = 0; i < 8; i++) q.request(set("slot" + i));
    expect(() => q.request(set())).toThrow(/eight/);
    expect(() => q.request(set("slot0"))).not.toThrow();
  });
  it("cannot replenish the chain by observing its own work or by scrolling", () => {
    const q = new IdleHooks("test", "codex");
    for (let i = 0; i < 3; i++) {
      q.observe(false, 0);
      q.request(set(), 0);
      expect(q.consume(q.due(1000)!, 1000)).toBe(true);
    }
    expect(() => q.request(set())).toThrow(/budget/);
    q.observe(false, 0);
    q.request(compact, 0);
    expect(q.consume(q.due(1000)!, 1000)).toBe(true);
    q.observe(true, 40000);
    q.observe(false, 50000);
    expect(() => q.request(compact)).toThrow(/budget/);
    q.submitted();
    expect(() => q.request(compact)).not.toThrow();
    expect(() => q.request(set())).not.toThrow();
  });
  it("parses named, default, maintenance and cancellation requests", () => {
    expect(parseIdle(["1s", "--name", "ci", "Check", "CI"]).request).toEqual(set());
    expect(parseIdle(["1s", "/compact"]).request).toEqual(compact);
    expect(parseIdle(["--json"]).request).toEqual(list);
    expect(parseIdle(["--cancel", "all"]).request).toEqual({ op: "cancel", name: "all" });
    expect(parseIdle(["1s", "check"]).request).toEqual(set("default", "check"));
    expect(() => parseIdle(["--cancel", "all", "extra"])).toThrow();
    expect(() => parseIdle(["5m"])).toThrow();
    expect(() => parseIdle(["--target", "other"])).toThrow();
  });
  it("checks the runner and payload on both sides", () => {
    for (const request of [
      set("all"),
      set("compact"),
      set("a/b"),
      set("ci", ""),
      set("ci", "x\r"),
      set("ci", "x\n"),
      set("ci", "\x1b"),
      set("ci", " /clear"),
      set("ci", " !test"),
      set("ci", "a".repeat(4097)),
      set("ci", "x", 0),
      set("ci", "x", 2592000001),
      parseIdle(["oops", "hello"]).request,
      { op: "invalid" } as unknown as IdleRequest,
    ]) {
      expect(() => validateIdleRequest(request, "claude")).toThrow();
    }
    expect(() => validateIdleRequest(compact, "bash")).toThrow();
    const hint = set("compact", "/compact Keep test names");
    for (const cli of ["claude", "agy"]) expect(() => validateIdleRequest(hint, cli)).not.toThrow();
    for (const cli of ["opencode", "codex"]) expect(() => validateIdleRequest(hint, cli)).toThrow();
  });
  it("rejects unsupported platforms or unverified identity", async () => {
    vi.stubEnv("AGENT_YES_PID", undefined);
    await expect(cmdOnIdle([], async () => ({ agent: null, via: "observed" }))).rejects.toThrow(
      process.platform === "win32" ? /Unix runner/ : /verified/,
    );
  });
  it.skipIf(process.platform === "win32")(
    "round trips the command over a private session socket",
    async () => {
      const home = await mkdtemp(path.join(tmpdir(), "ay-idle-"));
      vi.stubEnv("AGENT_YES_HOME", home);
      const q = new IdleHooks("test", "codex");
      const close = await listenIdle(() => q);
      const identify = async () => ({
        agent: { wrapper_pid: process.pid, agent_id: "test", cli: "codex" } as GlobalPidRecord,
        via: "ancestry" as const,
      });
      const out = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        expect(await cmdOnIdle(["1s", "--name", "ci", "Check CI"], identify)).toBe(0);
        expect(await cmdOnIdle(["--json"], identify)).toBe(0);
        expect(JSON.parse(out.mock.calls.at(-1)![0])).toMatchObject({
          ok: true,
          hooks: [{ name: "ci" }],
        });
        expect(await callIdle(process.pid, "old", list)).toMatchObject({ ok: false });
        expect(await callIdle(process.pid, "test", set("bad", "!no"))).toMatchObject({ ok: false });
        expect(await cmdOnIdle(["--cancel", "all"], identify)).toBe(0);
        expect(await cmdOnIdle([], identify)).toBe(0);
        expect(out).toHaveBeenCalledWith("No pending idle messages.");
      } finally {
        close();
        await rm(home, { recursive: true, force: true });
      }
    },
  );
});
