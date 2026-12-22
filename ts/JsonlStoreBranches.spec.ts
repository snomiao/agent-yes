import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { JsonlStore } from "./JsonlStore.ts";

// Branch coverage for JsonlStore's slim mode and edge cases. Plain files in a temp dir:
// nothing here depends on POSIX modes, so it behaves the same on Windows.

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "ay-jsonl-branches-"));
  file = path.join(dir, "spool.jsonl");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const slimOpts = {
  slim: { drop: ["body"], derive: (doc: any) => ({ size: String(doc.body ?? "").length }) },
};

describe("JsonlStore branches", () => {
  it("loads a missing file as empty and skips blank lines", async () => {
    const empty = new JsonlStore(file);
    expect((await empty.load()).size).toBe(0);
    await writeFile(file, '\n{"_id":"a","n":1}\n\n   \n{"_id":"b","n":2}\n');
    const store = new JsonlStore(file);
    await store.load();
    expect(store.getAll().map((d) => d._id)).toEqual(["a", "b"]);
    expect(store.deadStats()).toEqual({ lines: 0, bytes: 0, live: 2 });
  });

  it("reads a full record from memory for a plain store, and null for an unknown id", async () => {
    const store = new JsonlStore(file);
    await store.load();
    await store.append({ _id: "a", n: 1 } as any);
    expect((await store.readFull("a"))?.n).toBe(1);
    expect(await store.readFull("missing")).toBeNull();
  });

  it("derives fields and drops the body in slim mode, reading the body back on demand", async () => {
    const store = new JsonlStore(file, slimOpts);
    await store.load();
    await store.append({ _id: "a", body: "hello world" } as any);
    await store.append({ _id: "b" } as any); // no body: derive falls back to ""
    const [a, b] = [store.getAll()[0] as any, store.getAll()[1] as any];
    expect(a.body).toBeUndefined();
    expect(a.size).toBe(11);
    expect(b.size).toBe(0);
    expect((await store.readFull("a"))?.body).toBe("hello world");
    expect(await store.readFull("missing")).toBeNull();
    const stats = store.deadStats();
    expect(stats.live).toBe(2);
    expect(stats.bytes).toBeGreaterThanOrEqual(0);
  });

  it("refuses updateById on a slim store but supports it on a plain one", async () => {
    const slim = new JsonlStore(file, slimOpts);
    await slim.load();
    await expect(slim.updateById("a", { n: 2 } as any)).rejects.toThrow(/not supported on a slim/);
    const plainFile = path.join(dir, "plain.jsonl");
    const plain = new JsonlStore(plainFile);
    await plain.load();
    await plain.append({ _id: "a", n: 1 } as any);
    await plain.updateById("a", { n: 2 } as any);
    expect(((await plain.readFull("a")) as any).n).toBe(2);
  });

  it("compacts a slim store, keeping live records readable and shrinking the file", async () => {
    const store = new JsonlStore(file, slimOpts);
    await store.load();
    for (const id of ["a", "b", "c"]) await store.append({ _id: id, body: `body-${id}` } as any);
    await store.deleteById("b");
    const before = (await readFile(file, "utf8")).split("\n").filter(Boolean).length;
    await store.compact();
    const after = (await readFile(file, "utf8")).split("\n").filter(Boolean).length;
    expect(after).toBeLessThan(before);
    expect((await store.readFull("c"))?.body).toBe("body-c");
    expect(await store.readFull("b")).toBeNull();
    expect(store.deadStats().lines).toBe(0);
  });

  it("compacts a plain store and survives a reload", async () => {
    const store = new JsonlStore(file);
    await store.load();
    await store.append({ _id: "a", n: 1 } as any);
    await store.append({ _id: "a", n: 2 } as any); // supersedes
    await store.compact();
    const reloaded = new JsonlStore(file);
    await reloaded.load();
    expect(reloaded.getAll()).toHaveLength(1);
    expect((reloaded.getAll()[0] as any).n).toBe(2);
  });
});
