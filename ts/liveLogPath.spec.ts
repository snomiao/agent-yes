import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, open, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  liveLogExpectedPath,
  openVerifiedLiveLog,
  resolveLiveLogPath,
  withLiveLogPath,
} from "./liveLogPath.ts";
import { eventFile } from "./stream/state.ts";

// Symlink creation needs privileges on some Windows hosts; skip only there.
const canSymlink = (() => {
  const d = mkdtempSync(path.join(tmpdir(), "ay-livelog-probe-"));
  try {
    symlinkSync(path.join(d, "target"), path.join(d, "link"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
})();

const dirs: string[] = [];
const tmp = async () => {
  const d = await mkdtemp(path.join(tmpdir(), "ay-livelog-"));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("resolveLiveLogPath", () => {
  it("returns the recorded path when it exists", async () => {
    const d = await tmp();
    const log = path.join(d, "123.raw.log");
    await writeFile(log, "x");
    expect(await resolveLiveLogPath(log, [123], path.join(d, "proc"))).toBe(log);
  });

  it.skipIf(!canSymlink)("finds the writer's descriptor when the path was unlinked", async () => {
    const d = await tmp();
    const log = path.join(d, "123.raw.log");
    const fdDir = path.join(d, "proc", "123", "fd");
    await mkdir(fdDir, { recursive: true });
    await symlink("/dev/null", path.join(fdDir, "1"));
    await symlink(`${log} (deleted)`, path.join(fdDir, "12"));
    expect(await resolveLiveLogPath(log, [null, 123], path.join(d, "proc"))).toBe(
      path.join(fdDir, "12"),
    );
  });

  it.skipIf(!canSymlink)(
    "prefers the deleted writer descriptor over a recreated pathname",
    async () => {
      const d = await tmp();
      const log = path.join(d, "123.raw.log");
      const fdDir = path.join(d, "proc", "123", "fd");
      await mkdir(fdDir, { recursive: true });
      await writeFile(log, "replacement");
      await symlink(`${log} (deleted)`, path.join(fdDir, "12"));
      expect(await resolveLiveLogPath(log, [123], path.join(d, "proc"))).toBe(
        path.join(fdDir, "12"),
      );
      expect(await resolveLiveLogPath(log, [124], path.join(d, "proc"))).toBe(log);
    },
  );

  it("returns null when neither the path nor a descriptor exists", async () => {
    const d = await tmp();
    expect(await resolveLiveLogPath(path.join(d, "9.raw.log"), [9], path.join(d, "proc"))).toBe(
      null,
    );
    expect(await resolveLiveLogPath(null, [9])).toBe(null);
  });

  it.skipIf(!canSymlink)(
    "leaves stream records untouched so eventFile() keeps the original log suffix",
    async () => {
      const d = await tmp();
      const log = path.join(d, "123.raw.log");
      const fdDir = path.join(d, "proc", "123", "fd");
      await mkdir(fdDir, { recursive: true });
      await symlink(`${log} (deleted)`, path.join(fdDir, "12"));
      const rec = await withLiveLogPath(
        { pid: 123, cwd: d, mode: "stream", log_file: log },
        path.join(d, "proc"),
      );
      expect(rec.log_file).toBe(log);
      expect(eventFile(rec)).toBe(path.join(d, "123.events.jsonl"));
    },
  );

  it.skipIf(!canSymlink)(
    "opens and verifies a recovered proc fd by link target and inode, failing closed on reuse or missing expected path",
    async () => {
      const d = await tmp();
      const log = path.join(d, "123.raw.log");
      const other = path.join(d, "other.txt");
      await writeFile(log, "real-log");
      await writeFile(other, "unrelated");
      const fdDir = path.join(d, "proc", "123", "fd");
      const fdLink = path.join(fdDir, "12");
      await mkdir(fdDir, { recursive: true });
      await symlink(log, fdLink);

      // Fails closed when no expected log path is supplied for a proc fd path.
      expect(await openVerifiedLiveLog(fdLink)).toBe(null);

      // Verified open succeeds and reads from the pinned FileHandle.
      const fh = await openVerifiedLiveLog(fdLink, log);
      expect(fh).not.toBe(null);
      try {
        expect(await fh!.readFile("utf8")).toBe("real-log");
      } finally {
        await fh!.close();
      }

      // Per-record WeakMap preserves expected log path from withLiveLogPath.
      await unlink(log);
      await unlink(fdLink);
      await symlink(`${log} (deleted)`, fdLink);
      const rec = await withLiveLogPath({ pid: 123, log_file: log }, path.join(d, "proc"));
      expect(rec.log_file).toBe(fdLink);
      expect(liveLogExpectedPath(rec)).toBe(log);

      // Simulate the writer closing fd 12 and reusing it for an unrelated file.
      await unlink(fdLink);
      await symlink(other, fdLink);
      expect(await openVerifiedLiveLog(rec.log_file, liveLogExpectedPath(rec))).toBe(null);

      // Simulate fd 12 closing completely.
      await unlink(fdLink);
      expect(await openVerifiedLiveLog(fdLink, log)).toBe(null);

      // Regular non-proc paths open directly without requiring proc verification.
      const regularFh = await openVerifiedLiveLog(other);
      expect(regularFh).not.toBe(null);
      try {
        expect(await regularFh!.readFile("utf8")).toBe("unrelated");
      } finally {
        await regularFh!.close();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not block on a reused proc fd pointing at a writerless FIFO and rejects non-regular files",
    async () => {
      const d = await tmp();
      const fifo = path.join(d, "123.raw.log");
      if (spawnSync("mkfifo", [fifo]).status !== 0) return;
      const fdDir = path.join(d, "proc", "123", "fd");
      const fdLink = path.join(fdDir, "12");
      await mkdir(fdDir, { recursive: true });
      await symlink(fifo, fdLink);

      // Even when the symlink target and inode match, a writerless FIFO must
      // open non-blockingly and be rejected by the regular-file check.
      expect(await openVerifiedLiveLog(fdLink, fifo)).toBe(null);

      // Direct non-proc writerless FIFO paths and directories must also fail
      // non-blockingly without hanging composer/screen reads.
      expect(await openVerifiedLiveLog(fifo)).toBe(null);
      expect(await openVerifiedLiveLog(d)).toBe(null);
    },
  );

  it.skipIf(process.platform !== "linux")(
    "reads an unlinked log through this process's real /proc fd",
    async () => {
      const d = await tmp();
      const log = path.join(d, `${process.pid}.raw.log`);
      const fh = await open(log, "a");
      try {
        await fh.write("before ");
        await unlink(log);
        await fh.write("after-unlink");
        const rec = await withLiveLogPath({ pid: process.pid, log_file: log });
        expect(rec.log_file).toMatch(/^\/proc\/\d+\/fd\/\d+$/);
        const verified = await openVerifiedLiveLog(rec.log_file, liveLogExpectedPath(rec));
        expect(verified).not.toBe(null);
        try {
          expect(await verified!.readFile("utf8")).toBe("before after-unlink");
        } finally {
          await verified!.close();
        }
      } finally {
        await fh.close();
      }
    },
  );
});
