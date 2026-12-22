import { describe, expect, it } from "vitest";
import { createAttachResizeController } from "./attachResize.ts";

function makeHarness(overrides: Partial<Parameters<typeof createAttachResizeController>[0]> = {}) {
  const stderr: string[] = [];
  const writes: Array<{ filePath: string; data: string }> = [];
  const removals: string[] = [];
  const kills: Array<{ pid: number; signal?: NodeJS.Signals | number }> = [];
  const fetches: Array<{ url: string; init?: RequestInit }> = [];
  const timers = new Map<number, () => void>();
  let nextTimerId = 1;
  let currentTime = 1_000_000;
  let size = { cols: 80, rows: 24 };

  let fetchBehavior: (url: string, init?: RequestInit) => Promise<Response> = async () =>
    new Response("ok", { status: 200 });

  const controller = createAttachResizeController({
    pid: 1111,
    winsizePath: "/tmp/ay-test-winsize/1111",
    daemonBase: "http://127.0.0.1:43123",
    daemonToken: "test-token",
    capViewer: "attach:2222",
    verbose: false,
    getSize: () => size,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      fetches.push({ url, init });
      return await fetchBehavior(url, init);
    }) as typeof fetch,
    writeFileImpl: async (filePath, data) => {
      writes.push({ filePath, data });
    },
    rmImpl: async (filePath) => {
      removals.push(filePath);
    },
    killImpl: (pid, signal) => {
      kills.push({ pid, signal });
      return true;
    },
    writeStderr: (chunk) => {
      stderr.push(chunk);
      return true;
    },
    now: () => currentTime,
    platform: "linux",
    setIntervalImpl: ((fn: () => void) => {
      const id = nextTimerId++;
      timers.set(id, fn);
      return id as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval,
    clearIntervalImpl: ((id: ReturnType<typeof setInterval>) => {
      timers.delete(id as unknown as number);
    }) as typeof clearInterval,
    sleep: async () => {},
    ...overrides,
  });

  const tickHeartbeat = async (advanceMs = 5000) => {
    currentTime += advanceMs;
    for (const fn of Array.from(timers.values())) {
      fn();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  };

  return {
    controller,
    stderr,
    writes,
    removals,
    kills,
    fetches,
    timers,
    setSize: (next: { cols: number; rows: number }) => {
      size = next;
    },
    setFetchBehavior: (fn: (url: string, init?: RequestInit) => Promise<Response>) => {
      fetchBehavior = fn;
    },
    tickHeartbeat,
  };
}

describe("createAttachResizeController", () => {
  it("stays silent on stderr in cap mode across initial resize and heartbeats", async () => {
    const h = makeHarness({ verbose: false });
    h.controller.logMode();
    await h.controller.sendResize();
    h.controller.startHeartbeat();

    for (let i = 0; i < 5; i++) {
      await h.tickHeartbeat(5000);
    }

    expect(h.fetches).toHaveLength(6);
    expect(h.fetches.every((f) => f.url.includes("/api/resize/1111"))).toBe(true);
    expect(h.stderr).toEqual([]);
  });

  it("stays silent on stderr in direct mode across initial write and resizes", async () => {
    const h = makeHarness({ daemonBase: null, verbose: false });
    h.controller.logMode();
    await h.controller.sendResize();

    h.setSize({ cols: 100, rows: 30 });
    await h.controller.sendResize();

    expect(h.writes).toEqual([
      { filePath: "/tmp/ay-test-winsize/1111", data: "80 24 1000000\n" },
      { filePath: "/tmp/ay-test-winsize/1111", data: "100 30 1000000\n" },
    ]);
    expect(h.kills).toEqual([
      { pid: 1111, signal: "SIGWINCH" },
      { pid: 1111, signal: "SIGWINCH" },
    ]);
    expect(h.stderr).toEqual([]);
  });

  it("deduplicates unchanged heartbeat logs in verbose mode and logs size changes", async () => {
    const h = makeHarness({ verbose: true });
    h.controller.logMode();
    await h.controller.sendResize();
    h.controller.startHeartbeat();

    await h.tickHeartbeat(5000);
    await h.tickHeartbeat(5000);

    h.setSize({ cols: 120, rows: 40 });
    await h.tickHeartbeat(5000);

    expect(h.stderr).toEqual([
      "[ay-attach] pid=1111 daemon=http://127.0.0.1:43123 token=yes mode=cap\n",
      "[api/resize] pid=1111 80x24 src=ay-attach-cap\n",
      "[api/resize] pid=1111 120x40 src=ay-attach-cap\n",
    ]);
  });

  it("keeps refreshing winsize timestamp after mid-session cap-to-direct fallback", async () => {
    const h = makeHarness({ verbose: false });
    await h.controller.sendResize();
    expect(h.controller.isCapMode()).toBe(true);
    h.controller.startHeartbeat();

    h.setFetchBehavior(async () => {
      throw new Error("daemon offline");
    });

    // Heartbeat falls back from cap to direct and sends SIGWINCH once.
    await h.tickHeartbeat(5000);
    expect(h.controller.isCapMode()).toBe(false);
    expect(h.writes).toEqual([{ filePath: "/tmp/ay-test-winsize/1111", data: "80 24 1005000\n" }]);
    expect(h.kills).toEqual([{ pid: 1111, signal: "SIGWINCH" }]);

    // +5s: under the 10s direct refresh threshold -> no extra write yet.
    await h.tickHeartbeat(5000);
    expect(h.writes).toHaveLength(1);

    // +5s (10s since fallback write): refreshes timestamp without SIGWINCH.
    await h.tickHeartbeat(5000);
    expect(h.writes).toEqual([
      { filePath: "/tmp/ay-test-winsize/1111", data: "80 24 1005000\n" },
      { filePath: "/tmp/ay-test-winsize/1111", data: "80 24 1015000\n" },
    ]);
    expect(h.kills).toEqual([{ pid: 1111, signal: "SIGWINCH" }]);
    expect(h.stderr).toEqual([]);
  });

  it("withdraw stops heartbeat, cleans direct winsize file, and notifies daemon presence", async () => {
    const h = makeHarness({ daemonBase: "http://127.0.0.1:43123" });
    await h.controller.sendResize();
    h.controller.startHeartbeat();
    expect(h.timers.size).toBe(1);

    // Force fallback to direct mode so withdraw cleans both winsizePath and presence.
    h.setFetchBehavior(async () => {
      throw new Error("daemon offline");
    });
    await h.tickHeartbeat(5000);

    h.setFetchBehavior(async () => new Response("ok", { status: 200 }));
    await h.controller.withdraw();

    expect(h.timers.size).toBe(0);
    expect(h.removals).toEqual(["/tmp/ay-test-winsize/1111"]);
    expect(h.kills).toEqual([
      { pid: 1111, signal: "SIGWINCH" },
      { pid: 1111, signal: "SIGWINCH" },
    ]);
    const lastFetch = h.fetches.at(-1);
    expect(lastFetch?.url).toContain("/api/presence?token=test-token");
    expect(lastFetch?.init?.body).toBe(JSON.stringify({ viewer: "attach:2222", agent: 1111 }));
  });

  it("nudges cols - 1 -> cols in direct mode on Unix so identical-size attaches trigger a repaint", async () => {
    const sleeps: number[] = [];
    const h = makeHarness({
      daemonBase: null,
      platform: "linux",
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    await h.controller.nudgeForRedraw();
    await h.controller.sendResize();

    expect(sleeps).toEqual([40]);
    expect(h.writes).toEqual([
      { filePath: "/tmp/ay-test-winsize/1111", data: "79 24 1000000\n" },
      { filePath: "/tmp/ay-test-winsize/1111", data: "80 24 1000000\n" },
    ]);
    expect(h.kills).toEqual([
      { pid: 1111, signal: "SIGWINCH" },
      { pid: 1111, signal: "SIGWINCH" },
    ]);
  });

  it("nudges cols - 1 -> cols with force:true in cap mode before registering the cap", async () => {
    const sleeps: number[] = [];
    const h = makeHarness({
      platform: "darwin",
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    await h.controller.nudgeForRedraw();
    await h.controller.sendResize();

    expect(sleeps).toEqual([40]);
    expect(h.fetches.map((f) => JSON.parse(String(f.init?.body)))).toEqual([
      { cols: 79, rows: 24, viewer: "attach:2222", force: true },
      { cols: 80, rows: 24, viewer: "attach:2222", force: true },
      { cols: 80, rows: 24, viewer: "attach:2222" },
    ]);
    expect(h.writes).toEqual([]);
  });

  it("uses 400ms nudge delay on win32 and falls back to direct writes if daemon is offline", async () => {
    const sleeps: number[] = [];
    const h = makeHarness({
      platform: "win32",
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    h.setFetchBehavior(async () => {
      throw new Error("daemon offline");
    });

    await h.controller.nudgeForRedraw();
    await h.controller.sendResize();

    expect(h.controller.isCapMode()).toBe(false);
    expect(sleeps).toEqual([400]);
    expect(h.writes).toEqual([
      { filePath: "/tmp/ay-test-winsize/1111", data: "79 24 1000000\n" },
      { filePath: "/tmp/ay-test-winsize/1111", data: "80 24 1000000\n" },
    ]);
  });

  it("skips nudge when cols < 2 or rows < 1", async () => {
    const sleeps: number[] = [];
    const h = makeHarness({
      daemonBase: null,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    h.setSize({ cols: 1, rows: 24 });
    await h.controller.nudgeForRedraw();
    h.setSize({ cols: 80, rows: 0 });
    await h.controller.nudgeForRedraw();

    expect(sleeps).toEqual([]);
    expect(h.writes).toEqual([]);
    expect(h.kills).toEqual([]);
  });
});
