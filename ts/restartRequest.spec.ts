import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearRestartRequest,
  isDescendantOf,
  readRestartRequest,
  restartLaunchEnv,
  restartRequestPath,
  supportsInPlaceRestart,
  waitForInPlaceRestart,
  writeRestartRequest,
  type RestartRequest,
} from "./restartRequest.ts";

describe("restart request marker", () => {
  let home: string;
  const prevHome = process.env.AGENT_YES_HOME;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "ay-restart-req-"));
    process.env.AGENT_YES_HOME = home;
  });
  afterEach(async () => {
    if (prevHome === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  it("round-trips at the path the Rust wrapper reads", async () => {
    expect(restartRequestPath(1111)).toBe(path.join(home, "restart", "1111.json"));
    expect(await readRestartRequest(1111)).toBeNull();
    const req: RestartRequest = { state: "requested", requested_at: 1, fresh: false, args: null };
    await writeRestartRequest(1111, req);
    expect(await readRestartRequest(1111)).toEqual(req);
    await clearRestartRequest(1111);
    expect(await readRestartRequest(1111)).toBeNull();
    await clearRestartRequest(1111); // idempotent
  });
});

describe("supportsInPlaceRestart", () => {
  it("accepts the Rust wrapper (pid === wrapper_pid) only", () => {
    expect(supportsInPlaceRestart({ pid: 1111, wrapper_pid: 1111 })).toBe(true);
    expect(supportsInPlaceRestart({ pid: 1111 })).toBe(true);
    // TS runtime: the record pid is the CLI child, the wrapper is another process.
    expect(supportsInPlaceRestart({ pid: 2222, wrapper_pid: 1111 })).toBe(false);
    expect(supportsInPlaceRestart({ pid: 1111, wrapper_pid: 1111, mode: "stream" })).toBe(false);
  });
});

describe("waitForInPlaceRestart", () => {
  // A scripted wrapper: each read returns the next state; time advances by the
  // poll interval on every sleep.
  function harness(states: Array<RestartRequest["state"] | null>, aliveUntil = Infinity) {
    let t = 0;
    let reads = 0;
    let forced = 0;
    const deps = {
      read: async () => {
        const st = states[Math.min(reads++, states.length - 1)];
        return st ? ({ state: st, requested_at: 0, fresh: false } as RestartRequest) : null;
      },
      wrapperAlive: () => reads <= aliveUntil,
      sleep: async (n: number) => {
        t += n;
      },
      now: () => t,
      forceExit: async () => {
        forced++;
      },
      consumeTimeoutMs: 1000,
      forceGraceMs: 500,
      readyTimeoutMs: 2000,
      pollMs: 100,
    };
    return { deps, forced: () => forced };
  }

  it("returns ready once the wrapper respawned and marked ready", async () => {
    const h = harness(["requested", "requested", "respawning", "respawning", "ready"]);
    expect(await waitForInPlaceRestart(h.deps)).toBe("ready");
    expect(h.forced()).toBe(0);
  });

  it("reports wrapper-exited when the wrapper dies instead (old binary / TS wrapper)", async () => {
    const h = harness(["requested"], 3);
    expect(await waitForInPlaceRestart(h.deps)).toBe("wrapper-exited");
  });

  it("force-exits the CLI once, then gives up if it still never exits", async () => {
    const h = harness(["requested"]);
    expect(await waitForInPlaceRestart(h.deps)).toBe("not-consumed");
    expect(h.forced()).toBe(1);
  });

  it("a force-exit that works still ends ready", async () => {
    const states: Array<RestartRequest["state"]> = [
      ...Array<RestartRequest["state"]>(12).fill("requested"),
      "respawning",
      "ready",
    ];
    const h = harness(states);
    expect(await waitForInPlaceRestart(h.deps)).toBe("ready");
    expect(h.forced()).toBe(1);
  });

  it("times out as not-ready when the respawned CLI never gets ready", async () => {
    const h = harness(["requested", "respawning"]);
    expect(await waitForInPlaceRestart(h.deps)).toBe("not-ready");
  });
});

describe("restartLaunchEnv (parent self-link)", () => {
  const alive = () => true;

  it("drops the caller's parent link — a self-restart must not parent itself", () => {
    // The caller is the target agent's own shell: AGENT_YES_PID is the target's
    // wrapper pid. Inherited, the relaunch would record it as its parent.
    const env = restartLaunchEnv(
      { PATH: "/bin", AGENT_YES_PID: "1111", AGENT_YES_PARENT_PID: "1111", AGENT_YES_CLI: "x" },
      { pid: 1111, wrapper_pid: 1111, parent_pid: null, agent_id: "abc123def456" },
      alive,
    );
    expect(env.AGENT_YES_PID).toBeUndefined();
    expect(env.AGENT_YES_PARENT_PID).toBeUndefined();
    expect(env.AGENT_YES_CLI).toBeUndefined();
    expect(env.PATH).toBe("/bin");
    // The agent id carry-over is kept.
    expect(env.AGENT_YES_AGENT_ID).toBe("abc123def456");
  });

  it("restores the target's own parent when it is still alive", () => {
    const rec = { pid: 2222, wrapper_pid: 2222, parent_pid: 1111, agent_id: null };
    expect(restartLaunchEnv({ AGENT_YES_PID: "2222" }, rec, alive).AGENT_YES_PID).toBe("1111");
    expect(restartLaunchEnv({ AGENT_YES_PID: "2222" }, rec, () => false).AGENT_YES_PID).toBe(
      undefined,
    );
    // A record that (wrongly) names itself as parent is not repeated.
    const selfParent = { pid: 2222, wrapper_pid: 2222, parent_pid: 2222 };
    expect(restartLaunchEnv({}, selfParent, alive).AGENT_YES_PID).toBeUndefined();
  });

  it("does not mutate the base env", () => {
    const base = { AGENT_YES_PID: "1111" };
    restartLaunchEnv(base, { pid: 1111 }, alive);
    expect(base.AGENT_YES_PID).toBe("1111");
  });
});

describe("isDescendantOf (self-restart detection)", () => {
  // wrapper 1111 -> cli 1112 -> shell 1113 -> ay restart 1114; 3333 is unrelated.
  const table = new Map([
    [1111, { ppid: 1, ageSecs: 100 }],
    [1112, { ppid: 1111, ageSecs: 90 }],
    [1113, { ppid: 1112, ageSecs: 10 }],
    [1114, { ppid: 1113, ageSecs: 1 }],
    [3333, { ppid: 1, ageSecs: 5 }],
  ]);
  const read = async () => table;

  it("is true for a caller inside the target agent's tree", async () => {
    expect(await isDescendantOf(1114, [1111], read)).toBe(true);
    expect(await isDescendantOf(1114, [9999, 1112], read)).toBe(true);
  });

  it("is false for an unrelated caller, the target itself, or no targets", async () => {
    expect(await isDescendantOf(3333, [1111], read)).toBe(false);
    expect(await isDescendantOf(1111, [1111], read)).toBe(false);
    expect(await isDescendantOf(1114, [null, undefined], read)).toBe(false);
  });
});
