import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { PidStore } from "./pidStore";
import { rm, readFile } from "fs/promises";
import path from "path";

const isWindows = process.platform === "win32";
const TEST_DIR = isWindows
  ? path.join(process.env.TEMP || "C:\\Temp", "pidstore-test-" + process.pid)
  : "/tmp/pidstore-test-" + process.pid;

describe("PidStore", () => {
  let store: PidStore;
  // Isolate the cross-runtime global pid index too — without this, the
  // synthetic pid=12345 records leak into the user's real
  // ~/.agent-yes/pids.jsonl via the mirror writer wired into PidStore.
  const GLOBAL_TEST_DIR = path.join(TEST_DIR, "global");
  let originalAgentYesHome: string | undefined;

  beforeEach(async () => {
    try {
      await rm(TEST_DIR, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures (e.g. Windows lock files from previous test)
    }
    originalAgentYesHome = process.env.AGENT_YES_HOME;
    process.env.AGENT_YES_HOME = GLOBAL_TEST_DIR;
    store = new PidStore(TEST_DIR);
    await store.init();
  });

  afterEach(async () => {
    await store.close();
    if (originalAgentYesHome === undefined) {
      delete process.env.AGENT_YES_HOME;
    } else {
      process.env.AGENT_YES_HOME = originalAgentYesHome;
    }
    try {
      await rm(TEST_DIR, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  });

  describe("registerProcess", () => {
    it("should register a new process", async () => {
      const rec = await store.registerProcess({
        pid: 12345,
        cli: "claude",
        args: ["--yes"],
        prompt: "hello",
        cwd: "/tmp",
      });

      expect(rec.pid).toBe(12345);
      expect(rec.cli).toBe("claude");
      expect(rec.args).toBe(JSON.stringify(["--yes"]));
      expect(rec.prompt).toBe("hello");
      expect(rec.cwd).toBe("/tmp");
      expect(rec.status).toBe("active");
      expect(rec.exitReason).toBe("");
      expect(rec.startedAt).toBeTypeOf("number");
      expect(rec._id).toBeTypeOf("string");
    });

    it("updateTitle stores the latest terminal title and dedupes", async () => {
      await store.registerProcess({
        pid: 12346,
        cli: "claude",
        args: [],
        cwd: "/tmp",
      });
      await store.updateTitle(12346, "✳ fixing tests");
      let rec = store.getAllRecords().find((r) => r.pid === 12346);
      expect(rec?.title).toBe("✳ fixing tests");
      await store.updateTitle(12346, "✳ fixing tests"); // unchanged — no-op
      await store.updateTitle(12346, "done");
      rec = store.getAllRecords().find((r) => r.pid === 12346);
      expect(rec?.title).toBe("done");
    });

    it("should upsert when registering same pid", async () => {
      await store.registerProcess({
        pid: 12345,
        cli: "claude",
        args: ["--yes"],
        cwd: "/tmp",
      });

      const rec = await store.registerProcess({
        pid: 12345,
        cli: "codex",
        args: ["--full-auto"],
        cwd: "/home",
      });

      expect(rec.pid).toBe(12345);
      expect(rec.cli).toBe("codex");
      expect(rec.args).toBe(JSON.stringify(["--full-auto"]));
      expect(rec.cwd).toBe("/home");
      expect(rec.status).toBe("active");

      const all = store.getAllRecords();
      expect(all.filter((r) => r.pid === 12345)).toHaveLength(1);
    });

    it("should register multiple processes", async () => {
      await store.registerProcess({ pid: 100, cli: "a", args: [], cwd: "/tmp" });
      await store.registerProcess({ pid: 200, cli: "b", args: [], cwd: "/tmp" });
      await store.registerProcess({ pid: 300, cli: "c", args: [], cwd: "/tmp" });

      const all = store.getAllRecords();
      expect(all).toHaveLength(3);
      expect(all.map((r) => r.pid).sort()).toEqual([100, 200, 300]);
    });

    it("should set logFile and fifoFile paths", async () => {
      const rec = await store.registerProcess({
        pid: 42,
        cli: "test",
        args: [],
        cwd: "/tmp",
      });

      // The index points at the raw log during the run (repointed to the
      // rendered <pid>.log on clean exit via markRendered).
      expect(path.basename(rec.logFile)).toMatch(/^\d{8}\.\d{6}\.\d{3}Z\.raw\.log$/);
      if (isWindows) {
        expect(rec.fifoFile).toContain("agent-yes-42");
      } else {
        expect(rec.fifoFile).toContain("42.stdin");
      }
    });
  });

  describe("updateStatus", () => {
    it("should update status to idle", async () => {
      await store.registerProcess({ pid: 111, cli: "test", args: [], cwd: "/tmp" });
      await store.updateStatus(111, "idle");

      const all = store.getAllRecords();
      const rec = all.find((r) => r.pid === 111);
      expect(rec?.status).toBe("idle");
    });

    it("should update status to exited with exit reason and code", async () => {
      await store.registerProcess({ pid: 222, cli: "test", args: [], cwd: "/tmp" });
      await store.updateStatus(222, "exited", { exitReason: "crash", exitCode: 1 });

      const all = store.getAllRecords();
      const rec = all.find((r) => r.pid === 222);
      expect(rec?.status).toBe("exited");
      expect(rec?.exitReason).toBe("crash");
      expect(rec?.exitCode).toBe(1);
    });

    it("should no-op when updating non-existent pid", async () => {
      await store.updateStatus(999888, "exited");
      // Should not throw and records should be unchanged
      expect(store.getAllRecords()).toHaveLength(0);
    });

    it("should update status without extra params", async () => {
      await store.registerProcess({ pid: 333, cli: "test", args: [], cwd: "/tmp" });
      await store.updateStatus(333, "idle");
      const rec = store.getAllRecords().find((r) => r.pid === 333);
      expect(rec?.status).toBe("idle");
      expect(rec?.exitReason).toBe("");
    });

    describe("writes only on change", () => {
      const storeFile = () => path.join(TEST_DIR, ".agent-yes", "pid-records.jsonl");
      const globalFile = () => path.join(GLOBAL_TEST_DIR, "pids.jsonl");
      // The project store is awaited, but the global mirror is fire-and-forget:
      // an earlier test's mirror write can land after beforeEach wiped the dir
      // (seen on slow Windows CI), so count only this test's pid there.
      let pid = 0;
      const lines = async (file: string, onlyPid = false) =>
        (await readFile(file, "utf-8").catch(() => "")).split("\n").filter((l) => {
          if (!l.trim()) return false;
          if (!onlyPid) return true;
          try {
            return JSON.parse(l)?.pid === pid;
          } catch {
            return false;
          }
        }).length;
      // [project store, global index] line counts: one line per append.
      const counts = async () => [await lines(storeFile()), await lines(globalFile(), true)];
      // The global mirror is fire-and-forget (behind a file lock), so poll until
      // both files reach `want`, then hold a quiet window so a stray late append
      // would still show up in the count.
      const expectCounts = async (want: number[]) => {
        for (let i = 0; i < 60 && String(await counts()) !== String(want); i++)
          await new Promise((r) => setTimeout(r, 50));
        await new Promise((r) => setTimeout(r, 300));
        expect(await counts()).toEqual(want);
      };

      it("appends N identical updateStatus('active') calls once, to both files", async () => {
        pid = 4441;
        await store.registerProcess({ pid: 4441, cli: "test", args: [], cwd: "/tmp" });
        await expectCounts([1, 1]);
        for (let i = 0; i < 10; i++) await store.updateStatus(4441, "active");
        await expectCounts([2, 2]);
      });

      it("appends an overlapping burst once (the per-chunk caller doesn't await)", async () => {
        pid = 4442;
        await store.registerProcess({ pid: 4442, cli: "test", args: [], cwd: "/tmp" });
        await expectCounts([1, 1]);
        await Promise.all(Array.from({ length: 10 }, () => store.updateStatus(4442, "active")));
        await expectCounts([2, 2]);
      });

      it("still writes every transition: active -> idle -> active", async () => {
        pid = 4443;
        await store.registerProcess({ pid: 4443, cli: "test", args: [], cwd: "/tmp" });
        await expectCounts([1, 1]);
        await store.updateStatus(4443, "active");
        await expectCounts([2, 2]);
        await store.updateStatus(4443, "idle");
        await expectCounts([3, 3]);
        await store.updateStatus(4443, "active");
        await expectCounts([4, 4]);
        expect(store.getAllRecords().find((r) => r.pid === 4443)?.status).toBe("active");
      });

      it("writes an exit again when it gains a reason or code", async () => {
        pid = 4444;
        await store.registerProcess({ pid: 4444, cli: "test", args: [], cwd: "/tmp" });
        await expectCounts([1, 1]);
        await store.updateStatus(4444, "exited");
        await expectCounts([2, 2]);
        await store.updateStatus(4444, "exited", { exitReason: "crash", exitCode: 1 });
        await expectCounts([3, 3]);
        const rec = store.getAllRecords().find((r) => r.pid === 4444);
        expect(rec?.exitReason).toBe("crash");
        expect(rec?.exitCode).toBe(1);
      });

      it("re-registering a pid forgets its last status write", async () => {
        pid = 4445;
        await store.registerProcess({ pid: 4445, cli: "test", args: [], cwd: "/tmp" });
        await expectCounts([1, 1]);
        await store.updateStatus(4445, "active");
        await expectCounts([2, 2]);
        await store.registerProcess({ pid: 4445, cli: "test", args: [], cwd: "/tmp" });
        await expectCounts([3, 3]);
        await store.updateStatus(4445, "active");
        await expectCounts([4, 4]);
      });
    });
  });

  describe("getAllRecords", () => {
    it("should return empty array when no records", () => {
      const all = store.getAllRecords();
      expect(all).toEqual([]);
    });

    it("should return all records", async () => {
      await store.registerProcess({ pid: 1, cli: "a", args: [], cwd: "/tmp" });
      await store.registerProcess({ pid: 2, cli: "b", args: [], cwd: "/tmp" });

      const all = store.getAllRecords();
      expect(all).toHaveLength(2);
    });
  });

  describe("cleanStaleRecords", () => {
    it("should mark non-alive processes as exited", async () => {
      await store.registerProcess({ pid: 9999999, cli: "ghost", args: [], cwd: "/tmp" });

      await store.cleanStaleRecords();

      const all = store.getAllRecords();
      const rec = all.find((r) => r.pid === 9999999);
      expect(rec?.status).toBe("exited");
      expect(rec?.exitReason).toBe("stale-cleanup");
    });

    it("should keep processes whose kill(pid, 0) fails with EPERM and evict other errors", async () => {
      await store.registerProcess({ pid: 2222, cli: "claude", args: [], cwd: "/repo/alpha" });
      await store.registerProcess({ pid: 3333, cli: "codex", args: [], cwd: "/repo/alpha" });
      await store.registerProcess({ pid: 4444, cli: "claude", args: [], cwd: "/repo/alpha" });
      const spy = vi.spyOn(process, "kill").mockImplementation((pid, sig) => {
        if (sig === 0) {
          if (pid === 2222) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          if (pid === 3333) throw new Error("plain error without code");
          if (pid === 4444) throw null;
        }
        return true;
      });
      try {
        await store.cleanStaleRecords();
      } finally {
        spy.mockRestore();
      }
      const byPid = new Map(store.getAllRecords().map((r) => [r.pid, r.status]));
      expect(byPid.get(2222)).toBe("active");
      expect(byPid.get(3333)).toBe("exited");
      expect(byPid.get(4444)).toBe("exited");
    });
  });

  describe("findActiveFifo", () => {
    it("should return null when no active records", async () => {
      await store.close();
      const fifo = await PidStore.findActiveFifo(TEST_DIR);
      expect(fifo).toBeNull();
      store = new PidStore(TEST_DIR);
      await store.init();
    });

    it("should return fifo of most recent non-exited process", async () => {
      const fifoTestDir = TEST_DIR + "-fifo";
      try {
        await rm(fifoTestDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failures (e.g. Windows lock files)
      }

      const fifoStore = new PidStore(fifoTestDir);
      await fifoStore.init();
      await fifoStore.registerProcess({ pid: process.pid, cli: "self", args: [], cwd: "/tmp" });
      await fifoStore.close();

      const fifo = await PidStore.findActiveFifo(fifoTestDir);
      expect(fifo).toBeTypeOf("string");
      if (isWindows) {
        expect(fifo!).toContain(`agent-yes-${process.pid}`);
      } else {
        expect(fifo!).toContain(`${process.pid}.stdin`);
      }

      try {
        await rm(fifoTestDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failures
      }
    });
  });

  describe("persistence", () => {
    it("should persist and reload data across close/reopen", async () => {
      await store.registerProcess({ pid: 12345, cli: "claude", args: ["--yes"], cwd: "/tmp" });
      await store.updateStatus(12345, "idle");
      await store.close();

      // Reopen
      store = new PidStore(TEST_DIR);
      await store.init();
      // stale cleanup will mark pid 12345 as exited since it doesn't exist
      // so just check it was loaded
      const all = store.getAllRecords();
      expect(all).toHaveLength(1);
      expect(all[0]!.pid).toBe(12345);
      expect(all[0]!.cli).toBe("claude");
    });
  });

  describe("paths", () => {
    it("getLogDir should return correct path", () => {
      expect(store.getLogDir()).toBe(path.resolve(TEST_DIR, ".agent-yes", "logs"));
    });

    it("getFifoPath should return correct path", () => {
      const fifo = store.getFifoPath(42);
      if (isWindows) {
        expect(fifo).toBe(`\\\\.\\pipe\\agent-yes-42`);
      } else {
        // FIFO lives under the global home root (AGENT_YES_HOME), not the
        // project dir — ephemeral IPC is intentionally not colocated with logs.
        expect(fifo).toBe(path.resolve(GLOBAL_TEST_DIR, "fifo", "42.stdin"));
      }
    });

    it("raw/rendered/store paths resolve under the project store dir", () => {
      expect(store.getStoreDir()).toBe(path.resolve(TEST_DIR, ".agent-yes"));
      const raw = store.getRawLogPath(42);
      expect(path.dirname(raw)).toBe(path.resolve(TEST_DIR, ".agent-yes"));
      expect(path.basename(raw)).toMatch(/^\d{8}\.\d{6}\.\d{3}Z\.raw\.log$/);
      expect(store.getRenderedLogPath(42)).toBe(raw.replace(/\.raw\.log$/, ".log"));
    });
  });

  describe("markRendered", () => {
    it("repoints the record's logFile to the rendered path", async () => {
      await store.registerProcess({ pid: 51, cli: "claude", args: [], cwd: "/tmp" });
      const rendered = store.getRenderedLogPath(51);
      await store.markRendered(51, rendered);

      const rec = store.getAllRecords().find((r) => r.pid === 51);
      expect(rec?.logFile).toBe(rendered);
    });

    it("is a no-op for an unknown pid", async () => {
      await expect(store.markRendered(999123, "/whatever/999123.log")).resolves.toBeUndefined();
    });
  });

  describe("gitignore", () => {
    it("should create .gitignore in store dir", async () => {
      const gitignorePath = path.join(TEST_DIR, ".agent-yes", ".gitignore");
      const content = await readFile(gitignorePath, "utf-8");
      expect(content).toContain("*.jsonl");
      expect(content).toContain("logs/");
    });
  });

  describe("JSONL file format", () => {
    it("should store data as human-readable JSONL", async () => {
      await store.registerProcess({ pid: 1111, cli: "test-cli", args: ["--flag"], cwd: "/tmp" });
      await store.updateStatus(1111, "idle");

      const jsonlPath = path.join(TEST_DIR, ".agent-yes", "pid-records.jsonl");
      const content = await readFile(jsonlPath, "utf-8");
      const lines = content.trim().split("\n");

      // Should have 2 lines: initial insert + status update
      expect(lines).toHaveLength(2);

      // Each line should be valid JSON
      const doc1 = JSON.parse(lines[0]!);
      expect(doc1.pid).toBe(1111);
      expect(doc1.cli).toBe("test-cli");
      expect(doc1.status).toBe("active");

      const doc2 = JSON.parse(lines[1]!);
      expect(doc2.status).toBe("idle");
      expect(doc2._id).toBe(doc1._id);
    });

    it("should compact on close (deduplicate)", async () => {
      await store.registerProcess({ pid: 2222, cli: "test", args: [], cwd: "/tmp" });
      await store.updateStatus(2222, "idle");
      await store.updateStatus(2222, "active");
      await store.updateStatus(2222, "exited", { exitReason: "done", exitCode: 0 });

      const jsonlPath = path.join(TEST_DIR, ".agent-yes", "pid-records.jsonl");

      // Before compact: 4 lines (1 insert + 3 updates)
      const before = (await readFile(jsonlPath, "utf-8")).trim().split("\n");
      expect(before).toHaveLength(4);

      await store.close();

      // After compact: 1 line (deduplicated)
      const after = (await readFile(jsonlPath, "utf-8")).trim().split("\n");
      expect(after).toHaveLength(1);

      const doc = JSON.parse(after[0]!);
      expect(doc.pid).toBe(2222);
      expect(doc.status).toBe("exited");
      expect(doc.exitReason).toBe("done");
      expect(doc.exitCode).toBe(0);

      // Re-init for afterEach
      store = new PidStore(TEST_DIR);
      await store.init();
    });

    it("should handle crash recovery: skip partial last line", async () => {
      await store.registerProcess({ pid: 3333, cli: "test", args: [], cwd: "/tmp" });
      await store.close();

      // Simulate crash: append a partial line
      const jsonlPath = path.join(TEST_DIR, ".agent-yes", "pid-records.jsonl");
      const { appendFile } = await import("fs/promises");
      await appendFile(jsonlPath, '{"_id":"corrupt","pid":9999\n');

      // Reopen should skip the corrupt line
      store = new PidStore(TEST_DIR);
      await store.init();
      const all = store.getAllRecords();
      expect(all).toHaveLength(1);
      expect(all[0]!.pid).toBe(3333);
    });
  });
});
