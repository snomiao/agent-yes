import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { JsonlStore } from "./JsonlStore";
import { appendFile, rm, readFile, writeFile, mkdir } from "fs/promises";
import path from "path";
import os from "os";

const TEST_DIR = path.join(os.tmpdir(), "jsonlstore-test-" + process.pid);
const TEST_FILE = path.join(TEST_DIR, "test.jsonl");

describe("JsonlStore", () => {
  let store: JsonlStore;

  beforeEach(async () => {
    try {
      await rm(TEST_DIR, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures (e.g. Windows lock files from previous test)
    }
    await mkdir(TEST_DIR, { recursive: true });
    store = new JsonlStore(TEST_FILE);
  });

  afterEach(async () => {
    try {
      await rm(TEST_DIR, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  });

  describe("load", () => {
    it("should return empty map for new file", async () => {
      const docs = await store.load();
      expect(docs.size).toBe(0);
    });

    it("should load existing JSONL data", async () => {
      await writeFile(TEST_FILE, '{"_id":"1","name":"Alice"}\n{"_id":"2","name":"Bob"}\n');
      const docs = await store.load();
      expect(docs.size).toBe(2);
      expect(docs.get("1")).toEqual({ _id: "1", name: "Alice" });
    });

    it("should merge duplicate IDs (last wins)", async () => {
      await writeFile(
        TEST_FILE,
        '{"_id":"1","name":"Alice","age":30}\n{"_id":"1","name":"Alice Updated"}\n',
      );
      const docs = await store.load();
      expect(docs.size).toBe(1);
      expect(docs.get("1")).toEqual({ _id: "1", name: "Alice Updated", age: 30 });
    });

    it("should handle $$deleted tombstones", async () => {
      await writeFile(TEST_FILE, '{"_id":"1","name":"Alice"}\n{"_id":"1","$$deleted":true}\n');
      const docs = await store.load();
      expect(docs.size).toBe(0);
    });

    it("should skip lines without _id", async () => {
      await writeFile(TEST_FILE, '{"name":"no id"}\n{"_id":"1","name":"valid"}\n');
      const docs = await store.load();
      expect(docs.size).toBe(1);
    });

    it("should skip corrupt lines gracefully", async () => {
      await writeFile(
        TEST_FILE,
        '{"_id":"1","name":"ok"}\n{corrupt json\n{"_id":"2","name":"also ok"}\n',
      );
      const docs = await store.load();
      expect(docs.size).toBe(2);
    });

    it("should recover from temp file when main file missing", async () => {
      const tempFile = TEST_FILE + "~";
      await writeFile(tempFile, '{"_id":"1","name":"recovered"}\n');
      const docs = await store.load();
      expect(docs.size).toBe(1);
      expect(docs.get("1")!.name).toBe("recovered");
    });
  });

  describe("getAll / getById / find / findOne", () => {
    beforeEach(async () => {
      await writeFile(
        TEST_FILE,
        '{"_id":"1","name":"Alice","age":30}\n{"_id":"2","name":"Bob","age":25}\n{"_id":"3","name":"Charlie","age":35}\n',
      );
      await store.load();
    });

    it("getAll returns all documents", () => {
      expect(store.getAll()).toHaveLength(3);
    });

    it("getById returns correct doc", () => {
      expect(store.getById("2")).toEqual({ _id: "2", name: "Bob", age: 25 });
    });

    it("getById returns undefined for missing id", () => {
      expect(store.getById("999")).toBeUndefined();
    });

    it("find returns matching docs", () => {
      const result = store.find((d) => d.age > 28);
      expect(result).toHaveLength(2);
    });

    it("findOne returns first match", () => {
      const result = store.findOne((d) => d.age > 28);
      expect(result).toBeDefined();
      expect(result!.age).toBeGreaterThan(28);
    });

    it("findOne returns undefined when no match", () => {
      expect(store.findOne((d) => d.age > 100)).toBeUndefined();
    });
  });

  describe("append", () => {
    it("should append and return doc with generated id", async () => {
      await store.load();
      const doc = await store.append({ name: "test" } as any);
      expect(doc._id).toBeDefined();
      expect(doc.name).toBe("test");
      expect(store.getAll()).toHaveLength(1);
    });

    it("should append with provided _id", async () => {
      await store.load();
      const doc = await store.append({ _id: "custom-id", name: "test" } as any);
      expect(doc._id).toBe("custom-id");
    });

    it("should merge with existing doc of same _id", async () => {
      await store.load();
      await store.append({ _id: "x", name: "first", value: 1 } as any);
      await store.append({ _id: "x", name: "second" } as any);
      const doc = store.getById("x")!;
      expect(doc.name).toBe("second");
      expect(doc.value).toBe(1);
    });
  });

  describe("updateById", () => {
    it("should update existing doc", async () => {
      await store.load();
      await store.append({ _id: "u1", name: "original", status: "active" } as any);
      await store.updateById("u1", { status: "done" });
      expect(store.getById("u1")!.status).toBe("done");
      expect(store.getById("u1")!.name).toBe("original");
    });

    it("should no-op for non-existent id", async () => {
      await store.load();
      await store.updateById("nonexistent", { status: "done" });
      expect(store.getAll()).toHaveLength(0);
    });
  });

  describe("deleteById", () => {
    it("should remove doc from memory and write tombstone", async () => {
      await store.load();
      await store.append({ _id: "d1", name: "to delete" } as any);
      expect(store.getAll()).toHaveLength(1);

      await store.deleteById("d1");
      expect(store.getAll()).toHaveLength(0);
      expect(store.getById("d1")).toBeUndefined();

      // Tombstone should be written to file
      const content = await readFile(TEST_FILE, "utf-8");
      expect(content).toContain('"$$deleted":true');
    });
  });

  describe("append after a partial write", () => {
    it("isolates an unterminated tail so the retried record stays readable", async () => {
      await store.load();
      await store.append({ _id: "a", name: "first" } as any);
      // A previous append died midway (disk full): partial JSON, no newline.
      await writeFile(TEST_FILE, (await readFile(TEST_FILE, "utf-8")) + '{"_id":"b","name":"hal');
      await store.append({ _id: "b", name: "retried" } as any);
      const reloaded = new JsonlStore(TEST_FILE);
      const docs = await reloaded.load();
      expect(docs.get("a")?.name).toBe("first");
      expect(docs.get("b")?.name).toBe("retried");
    });

    it.each([
      ["an update", (s: JsonlStore) => s.updateById("a", { name: "second" }), ["second"]],
      ["a deletion", (s: JsonlStore) => s.deleteById("a"), []],
    ])("does so before %s, which would be lost as well", async (_, change, names) => {
      await store.append({ _id: "a", name: "first" });
      await appendFile(TEST_FILE, '{"_id":"b","na');
      await change(store);
      const again = await new JsonlStore(TEST_FILE).load();
      expect([...again.values()].map((doc) => doc.name)).toEqual(names);
    });
  });

  describe("append tail inspection", () => {
    // POSIX permission bits only: Windows ignores chmod, so open(..., "r") still succeeds.
    it.skipIf(process.platform === "win32")(
      "propagates a non-ENOENT tail-inspection failure without truncating the store",
      async () => {
        await store.load();
        await store.append({ _id: "p1", name: "precious" } as any);
        const before = await readFile(TEST_FILE, "utf-8");
        const { chmod } = await import("fs/promises");
        // Unreadable file: open(..., "r") fails with EACCES (skipped when running as root).
        await chmod(TEST_FILE, 0o200);
        try {
          if (process.getuid?.() === 0) return;
          await expect(store.append({ _id: "p2", name: "more" } as any)).rejects.toThrow();
        } finally {
          await chmod(TEST_FILE, 0o600);
        }
        expect(await readFile(TEST_FILE, "utf-8")).toBe(before);
      },
    );
  });

  describe("an unterminated final record", () => {
    it("indexes it with its real length, so readFull and compaction never read past EOF", async () => {
      const slimOpts = { slim: { drop: ["body"] } };
      // A complete line, then a valid record whose newline never landed.
      await writeFile(
        TEST_FILE,
        '{"_id":"a","body":"first"}\n{"_id":"b","body":"last without newline"}',
      );
      const slim = new JsonlStore(TEST_FILE, slimOpts);
      await slim.load();
      expect((await slim.readFull("b"))?.body).toBe("last without newline");
      const doc = slim.getById("b") as any;
      const size = (await readFile(TEST_FILE)).length;
      // The record ends exactly at EOF: no phantom newline byte counted.
      expect(doc._off + doc._len).toBe(size);
      // Compaction copies each record by its byte range: a +1 would be a short read.
      await slim.compact();
      const reloaded = new JsonlStore(TEST_FILE, slimOpts);
      await reloaded.load();
      expect((await reloaded.readFull("a"))?.body).toBe("first");
      expect((await reloaded.readFull("b"))?.body).toBe("last without newline");
    });
  });

  describe("slim readFull across another process's compaction", () => {
    it("rebuilds its index after the file was replaced, never reading another record's bytes", async () => {
      const slimOpts = { slim: { drop: ["body"] } };
      const writer = new JsonlStore(TEST_FILE, slimOpts);
      await writer.load();
      for (const name of ["a", "b", "c"])
        await writer.append({ _id: name, body: `body-of-${name}-${"x".repeat(40)}` } as any);

      const reader = new JsonlStore(TEST_FILE, slimOpts);
      await reader.load();
      expect((await reader.readFull("c"))?.body).toContain("body-of-c");

      // Another process prunes `a` and compacts: every offset moves, the inode changes.
      await writer.deleteById("a");
      await writer.compact();
      await writer.deleteById("b");
      await writer.compact();

      expect((await reader.readFull("c"))?.body).toContain("body-of-c");
      expect(await reader.readFull("b")).toBeNull(); // pruned meanwhile
      expect(await reader.readFull("a")).toBeNull();
    });
  });

  describe("slim readFull fails closed", () => {
    it("refuses a record whose offset now holds another record (same inode, rewritten in place)", async () => {
      const slimOpts = { slim: { drop: ["body"] } };
      const store = new JsonlStore(TEST_FILE, slimOpts);
      await store.load();
      for (const name of ["a", "b"])
        await store.append({ _id: name, body: `body-of-${name}-${"x".repeat(40)}` } as any);
      const reader = new JsonlStore(TEST_FILE, slimOpts);
      await reader.load();
      // Rewrite the SAME file in place (same inode) so `b`'s offset points at other bytes.
      const lines = (await readFile(TEST_FILE, "utf-8")).trim().split("\n");
      const swapped = [lines[1]!, lines[0]!].join("\n") + "\n";
      await writeFile(TEST_FILE, swapped);
      // The index is rebuilt and the right record comes back, never `a`'s bytes.
      const healed = new JsonlStore(TEST_FILE, slimOpts);
      await healed.load();
      await writeFile(TEST_FILE, lines.join("\n") + "\n");
      await healed.load();
      await writeFile(TEST_FILE, swapped);
      expect((await healed.readFull("b"))?._id).toBe("b");
      // If the rebuild cannot fix it (here: reloading is a no-op), it fails closed
      // instead of returning the wrong record.
      await writeFile(TEST_FILE, lines.join("\n") + "\n");
      await reader.load();
      await writeFile(TEST_FILE, swapped);
      (reader as any).load = async () => (reader as any).docs;
      await expect(reader.readFull("b")).rejects.toThrow(/offset|replaced/);
    });
  });

  describe("slim offsets with a truncated multibyte character", () => {
    it("keeps exact byte offsets for every later line after an interrupted append", async () => {
      const slimOpts = { slim: { drop: ["body"] } };
      const first = JSON.stringify({ _id: "a", body: "body-of-a" });
      const last = JSON.stringify({ _id: "z", body: "body-of-z" });
      // An append interrupted inside "é" (0xc3 0xa9) leaves a lone 0xc3, then the next
      // writer starts a fresh line.
      const torn = Buffer.concat([Buffer.from('{"_id":"t","body":"caf'), Buffer.from([0xc3])]);
      await writeFile(
        TEST_FILE,
        Buffer.concat([Buffer.from(first + "\n"), torn, Buffer.from("\n" + last + "\n")]),
      );
      const store = new JsonlStore(TEST_FILE, slimOpts);
      await store.load();
      expect(store.getById("t")).toBeUndefined(); // the torn line is skipped, not mis-parsed
      expect((await store.readFull("z"))?.body).toBe("body-of-z");
      expect((await store.readFull("a"))?.body).toBe("body-of-a");
    });

    it("reads a record whose line is split across read chunks and holds multibyte text", async () => {
      const slimOpts = { slim: { drop: ["body"] } };
      const big = "é日本語".repeat(40_000); // well past one 64 KiB stream chunk
      const w = new JsonlStore(TEST_FILE, slimOpts);
      await w.load();
      await w.append({ _id: "big", body: big } as any);
      await w.append({ _id: "after", body: "tail" } as any);
      const r = new JsonlStore(TEST_FILE, slimOpts);
      await r.load();
      expect((await r.readFull("big"))?.body).toBe(big);
      expect((await r.readFull("after"))?.body).toBe("tail");
    });

    it("counts a CRLF line's carriage return, so later offsets stay exact", async () => {
      const slimOpts = { slim: { drop: ["body"] } };
      const a = JSON.stringify({ _id: "a", body: "body-of-a" });
      const b = JSON.stringify({ _id: "b", body: "body-of-b" });
      await writeFile(TEST_FILE, `${a}\r\n${b}\n`);
      const store = new JsonlStore(TEST_FILE, slimOpts);
      await store.load();
      expect((await store.readFull("b"))?.body).toBe("body-of-b");
    });
  });

  describe("slim readFull after a same-inode rewrite", () => {
    const slimOpts = { slim: { drop: ["body"] } };
    const seed = async () => {
      const writer = new JsonlStore(TEST_FILE, slimOpts);
      await writer.load();
      for (const name of ["a", "b", "c"])
        await writer.append({ _id: name, body: `body-of-${name}-${"x".repeat(40)}` } as any);
      const reader = new JsonlStore(TEST_FILE, slimOpts);
      await reader.load();
      const lines = (await readFile(TEST_FILE, "utf-8")).trim().split("\n");
      return { reader, lines };
    };

    it("recovers when the file shrank in place (same inode) and the record shifted", async () => {
      const { reader, lines } = await seed();
      // writeFile truncates and rewrites the SAME inode: `c` moved up, its old offset is past EOF.
      await writeFile(TEST_FILE, lines[2]! + "\n");
      expect((await reader.readFull("c"))?.body).toContain("body-of-c");
    });

    it("reads a record pruned by a same-inode rewrite as null", async () => {
      const { reader, lines } = await seed();
      await writeFile(TEST_FILE, lines[2]! + "\n");
      expect(await reader.readFull("a")).toBeNull();
    });

    it("treats unparseable bytes at the offset as stale and reloads", async () => {
      const { reader, lines } = await seed();
      // Same size, garbage where `b` was: the parse fails, so the index is rebuilt.
      const garbled = [lines[0]!, "x".repeat(lines[1]!.length), lines[2]!].join("\n") + "\n";
      await writeFile(TEST_FILE, garbled);
      expect(await reader.readFull("b")).toBeNull(); // the garbled line is not a record
      expect((await reader.readFull("c"))?._id).toBe("c");
    });

    it("fails closed when reloading cannot fix a same-inode shrink", async () => {
      const { reader, lines } = await seed();
      await writeFile(TEST_FILE, lines[2]! + "\n");
      (reader as any).load = async () => (reader as any).docs;
      await expect(reader.readFull("a")).rejects.toThrow(/offset/);
    });
  });

  describe("compact", () => {
    it("should deduplicate entries", async () => {
      await store.load();
      await store.append({ _id: "c1", name: "v1" } as any);
      await store.updateById("c1", { name: "v2" });
      await store.updateById("c1", { name: "v3" });

      // Before compact: 3 lines
      const before = (await readFile(TEST_FILE, "utf-8")).trim().split("\n");
      expect(before).toHaveLength(3);

      await store.compact();

      // After compact: 1 line
      const after = (await readFile(TEST_FILE, "utf-8")).trim().split("\n");
      expect(after).toHaveLength(1);
      expect(JSON.parse(after[0]!).name).toBe("v3");
    });

    // POSIX permission bits only: Windows ignores chmod on directories, and root the bits.
    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "keeps the live file intact and rethrows when the compaction write fails",
      async () => {
        await store.load();
        await store.append({ _id: "k1", name: "keep" } as any);
        await store.append({ _id: "k2", name: "me" } as any);
        const before = await readFile(TEST_FILE, "utf-8");
        // Make the directory read-only so creating the temp file fails.
        const { chmod } = await import("fs/promises");
        await chmod(TEST_DIR, 0o500);
        try {
          await expect(store.compact()).rejects.toThrow();
        } finally {
          await chmod(TEST_DIR, 0o700);
        }
        expect(await readFile(TEST_FILE, "utf-8")).toBe(before);
      },
    );

    it("rethrows and cleans up its temp file when the final rename fails (any platform)", async () => {
      await store.load();
      await store.append({ _id: "r1", name: "x" } as any);
      // Swap the live file for a directory: renaming a file onto it fails with
      // EISDIR/EPERM on POSIX and Windows alike, without relying on chmod.
      const { readdir } = await import("fs/promises");
      await rm(TEST_FILE);
      await mkdir(TEST_FILE);
      await expect(store.compact()).rejects.toThrow();
      const leftovers = (await readdir(TEST_DIR)).filter((n) => n.endsWith(".tmp"));
      expect(leftovers).toEqual([]);
    });

    it("never removes another writer's temp files when the lock cannot be acquired", async () => {
      await store.load();
      await store.append({ _id: "l1", name: "x" } as any);
      const foreign = `${TEST_FILE}.4242.1.other.tmp`;
      const legacy = TEST_FILE + "~";
      await writeFile(foreign, "partial");
      await writeFile(legacy, "partial");
      const { lock } = await import("proper-lockfile");
      const lockfilePath = TEST_FILE + ".lock";
      const release = await lock(lockfilePath, { realpath: false, lockfilePath });
      try {
        await expect(store.compact()).rejects.toThrow();
      } finally {
        await release();
      }
      expect(await readFile(foreign, "utf-8")).toBe("partial");
      expect(await readFile(legacy, "utf-8")).toBe("partial");
    });

    it("should handle empty store", async () => {
      await store.load();
      await store.compact();
      const content = await readFile(TEST_FILE, "utf-8");
      expect(content).toBe("");
    });
  });
});
