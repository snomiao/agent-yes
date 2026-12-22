import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { JsonlStore } from "./JsonlStore";
import { PidStore } from "./pidStore";
import {
  appendGlobalPid,
  maybeCompactGlobalPids,
  pruneOldLogs,
  updateGlobalPidStatus,
} from "./globalPidIndex";

vi.mock("./globalPidIndex", () => ({
  appendGlobalPid: vi.fn(),
  maybeCompactGlobalPids: vi.fn(),
  pruneOldLogs: vi.fn(),
  updateGlobalPidStatus: vi.fn(),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function microtasks() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

describe("PidStore close", () => {
  let directory: string;
  let store: PidStore;

  beforeEach(async () => {
    vi.mocked(appendGlobalPid).mockResolvedValue(undefined);
    vi.mocked(maybeCompactGlobalPids).mockResolvedValue(undefined);
    vi.mocked(pruneOldLogs).mockResolvedValue(0);
    vi.mocked(updateGlobalPidStatus).mockResolvedValue(undefined);
    // Isolate the close barrier from unrelated disk scheduling.
    vi.spyOn(JsonlStore.prototype, "compact").mockResolvedValue(undefined);
    directory = await mkdtemp(path.join(tmpdir(), "pid-store-close-"));
    store = new PidStore(directory);
    await store.init();
  });

  afterEach(async () => {
    await store.close();
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  for (const operation of ["registration", "status", "title", "rendered log"] as const) {
    it(`drains the ${operation} mirror before close returns`, async () => {
      await store.registerProcess({ pid: 1111, cli: "test", args: [], cwd: "/repo/alpha" });
      await microtasks();
      const pending = deferred<void>();
      if (operation === "registration") {
        vi.mocked(appendGlobalPid).mockReturnValueOnce(pending.promise);
        await store.registerProcess({ pid: 2222, cli: "test", args: [], cwd: "/repo/alpha" });
      } else {
        vi.mocked(updateGlobalPidStatus).mockReturnValueOnce(pending.promise);
        if (operation === "status") await store.updateStatus(1111, "idle");
        if (operation === "title") await store.updateTitle(1111, "test task");
        if (operation === "rendered log")
          await store.markRendered(1111, "/repo/alpha/rendered.log");
      }
      let closed = false;
      const closing = store.close().then(() => {
        closed = true;
      });
      try {
        await microtasks();
        expect(closed).toBe(false);
      } finally {
        pending.resolve();
        await closing;
      }
      expect(closed).toBe(true);
    });
  }

  it("also drains compaction chained after the registration mirror", async () => {
    const pending = deferred<void>();
    vi.mocked(maybeCompactGlobalPids).mockReturnValueOnce(pending.promise);
    await store.registerProcess({ pid: 1111, cli: "test", args: [], cwd: "/repo/alpha" });
    await microtasks();
    let closed = false;
    const closing = store.close().then(() => {
      closed = true;
    });
    try {
      await microtasks();
      expect(closed).toBe(false);
    } finally {
      pending.resolve();
      await closing;
    }
  });

  it("drains startup log pruning without blocking init", async () => {
    const pending = deferred<number>();
    vi.mocked(pruneOldLogs).mockReturnValueOnce(pending.promise);
    await store.init();
    let closed = false;
    const closing = store.close().then(() => {
      closed = true;
    });
    try {
      await microtasks();
      expect(closed).toBe(false);
    } finally {
      pending.resolve(0);
      await closing;
    }
  });

  it("keeps background failures best effort when closing", async () => {
    vi.mocked(appendGlobalPid).mockRejectedValueOnce(new Error("synthetic write failure"));
    await store.registerProcess({ pid: 1111, cli: "test", args: [], cwd: "/repo/alpha" });
    await expect(store.close()).resolves.toBeUndefined();
  });
});
