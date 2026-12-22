import { describe, expect, test } from "vitest";
import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { archiveLog, compactWorkspaceLogs, createSessionLogBase, logOwner } from "./logArchive.ts";

describe("workspace log archives", () => {
  test("timestamp collisions reserve the next millisecond, preserving real start time", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-log-"));
    try {
      const at = Date.UTC(2022, 1, 2, 2, 2, 2);
      const first = createSessionLogBase(dir, 1111, at);
      const second = createSessionLogBase(dir, 2222, at);
      expect(path.basename(first)).toBe("20220202.020202.000Z");
      expect(path.basename(second)).toBe("20220202.020202.001Z");
      expect(JSON.parse(await readFile(`${second}.session.json`, "utf8"))).toEqual({
        version: 1,
        pid: 2222,
        started_at: at,
      });
      expect(await logOwner(`${first}.raw.log`)).toBe(1111);
      expect(await logOwner(path.join(dir, "1111.raw.log"))).toBe(1111);
      await writeFile(path.join(dir, "20220202.020202.002Z.raw.log.gz"), "old archive");
      expect(path.basename(createSessionLogBase(dir, 3333, at))).toBe("20220202.020202.003Z");
      expect(await readFile(path.join(dir, "20220202.020202.002Z.raw.log.gz"), "utf8")).toBe(
        "old archive",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("normal rendering replaces raw; alternate screen keeps an exact gzip replay", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-log-"));
    try {
      const raw = path.join(dir, "1111.raw.log");
      const bytes = Buffer.from("\x1b[?1049hhidden history\x1b[2Jfinal frame\x1b[?1049l");
      await writeFile(raw, bytes);
      const rendered = await archiveLog(raw, "final frame", true);
      expect(gunzipSync(await readFile(`${raw}.gz`))).toEqual(bytes);
      expect(await readFile(rendered, "utf8")).toContain("final frame");
      await expect(stat(raw)).rejects.toThrow();
      const normal = path.join(dir, "2222.raw.log");
      await writeFile(normal, "hello\r\n");
      expect(await readFile(await archiveLog(normal, "hello", false), "utf8")).toBe("hello");
      await expect(stat(`${normal}.gz`)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a failed archive leaves raw bytes intact", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-log-"));
    try {
      const raw = path.join(dir, "1111.raw.log");
      await writeFile(raw, "history");
      await mkdir(`${raw}.gz`);
      await expect(archiveLog(raw, "view", true)).rejects.toThrow();
      expect(await readFile(raw, "utf8")).toBe("history");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("orphan sweep retains live and recent logs", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "ay-log-"));
    try {
      const dir = path.join(cwd, ".agent-yes");
      await mkdir(dir);
      const live = path.join(dir, `${process.pid}.raw.log`);
      await writeFile(live, "live");
      await utimes(live, 0, 0);
      const recent = path.join(dir, "99999999.raw.log");
      await writeFile(recent, "recent");
      expect((await compactWorkspaceLogs(cwd)).files).toBe(0);
      expect(await readFile(live, "utf8")).toBe("live");
      expect(await readFile(recent, "utf8")).toBe("recent");
      await utimes(recent, 0, 0);
      expect((await compactWorkspaceLogs(cwd)).files).toBe(1);
      expect(gunzipSync(await readFile(`${recent}.gz`)).toString()).toBe("recent");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
