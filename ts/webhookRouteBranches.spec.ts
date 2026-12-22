import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  parseWebhookRouteReceipt,
  readWebhookRouteReceipt,
  removeWebhookRouteReceipt,
  sweepWebhookRouteReceipts,
  writeWebhookRouteReceipt,
} from "./webhookRouteReceipt.ts";
import {
  WebhookRouteStore,
  assertWebhookRouteId,
  webhookPointer,
  webhookRouteDir,
  webhookRouteId,
  type WebhookRouteConfig,
} from "./webhookRouteStore.ts";

// Branch coverage for the durable webhook route files. Everything here is path- and
// content-based: no POSIX modes, no symlinks, nothing that differs on Windows.

let root: string;
let savedHome: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ay-webhook-branches-"));
  savedHome = process.env.AGENT_YES_HOME;
  process.env.AGENT_YES_HOME = root;
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env.AGENT_YES_HOME;
  else process.env.AGENT_YES_HOME = savedHome;
  await rm(root, { recursive: true, force: true });
});

const config: WebhookRouteConfig = {
  selector: "wh_example1234567890",
  target: "test-lane",
  wake: true,
  apiUrl: "https://example.test",
  filters: {},
};
const open = () => WebhookRouteStore.open(webhookRouteId(config));
const ev = (over: Record<string, unknown> = {}) =>
  ({ kind: "pr", action: "opened", repo: "example/repo", number: 7, ...over }) as never;

describe("webhook route receipts", () => {
  it("rejects malformed receipt handles", () => {
    for (const bad of ["", "route", "route:", ":batch", "a:b:c", "ro/ute:batch", "route:ba tch"])
      expect(() => parseWebhookRouteReceipt(bad)).toThrow(/invalid internal webhook route receipt/);
    expect(parseWebhookRouteReceipt("route_1:batch-2")).toEqual({
      routeId: "route_1",
      batchId: "batch-2",
    });
  });

  it("round-trips a receipt and reads missing, corrupt and mismatched files as null", async () => {
    const ref = { routeId: "route1", batchId: "batch1" };
    expect(await readWebhookRouteReceipt(ref)).toBeNull(); // missing
    await writeWebhookRouteReceipt(ref);
    expect(await readWebhookRouteReceipt(ref)).toMatchObject(ref);
    const file = path.join(root, "webhooks", "route1", "receipts", "batch1.json");
    await writeFile(file, "{not json");
    expect(await readWebhookRouteReceipt(ref)).toBeNull(); // corrupt
    await writeFile(file, JSON.stringify({ ...ref, batchId: "other", deliveredAt: 1 }));
    expect(await readWebhookRouteReceipt(ref)).toBeNull(); // another batch
    await writeFile(file, JSON.stringify({ ...ref, deliveredAt: "soon" }));
    expect(await readWebhookRouteReceipt(ref)).toBeNull(); // no numeric timestamp
  });

  it("removes a receipt, tolerates a missing one, and rethrows other errors", async () => {
    const ref = { routeId: "route2", batchId: "batch2" };
    await removeWebhookRouteReceipt(ref); // missing is fine
    await writeWebhookRouteReceipt(ref);
    await removeWebhookRouteReceipt(ref);
    expect(await readWebhookRouteReceipt(ref)).toBeNull();
    // A directory where the receipt should be is not ENOENT: it must surface.
    const dir = path.join(root, "webhooks", "route2", "receipts", "batch3.json");
    await mkdir(dir, { recursive: true });
    await expect(
      removeWebhookRouteReceipt({ routeId: "route2", batchId: "batch3" }),
    ).rejects.toBeTruthy();
  });

  it("sweeps stale receipts but keeps the active batch and its temp files", async () => {
    expect(await sweepWebhookRouteReceipts("nothing-here")).toBe(0);
    for (const batchId of ["keep", "stale1", "stale2"])
      await writeWebhookRouteReceipt({ routeId: "route3", batchId });
    const dir = path.join(root, "webhooks", "route3", "receipts");
    await writeFile(path.join(dir, "keep.json.123.tmp"), "x");
    await writeFile(path.join(dir, "stray.json.9.tmp"), "x");
    expect(await sweepWebhookRouteReceipts("route3", "keep")).toBe(3);
    expect(await readWebhookRouteReceipt({ routeId: "route3", batchId: "keep" })).not.toBeNull();
    expect(await sweepWebhookRouteReceipts("route3")).toBe(2); // no keeper: everything goes
  });
});

describe("webhook route store branches", () => {
  it("validates route ids and server sequences", async () => {
    expect(() => assertWebhookRouteId("not a route")).toThrow(/invalid webhook route id/);
    const store = await open();
    for (const bad of [0, -1, 1.5, Number.NaN])
      await expect(store.spool("wh_a", bad, ev())).rejects.toThrow(
        /invalid webhook server sequence/,
      );
  });

  it("ignores a stray or foreign meta file and returns null without one", async () => {
    const store = await open();
    expect(await store.readMeta()).toBeNull();
    const dir = webhookRouteDir(webhookRouteId(config));
    await writeFile(path.join(dir, "meta.json"), "{broken");
    expect(await store.readMeta()).toBeNull();
    await writeFile(path.join(dir, "meta.json"), JSON.stringify({ routeId: "someone-else" }));
    expect(await store.readMeta()).toBeNull();
    await store.writeMeta(config, ["wh_a"]);
    expect((await store.readMeta())?.routeId).toBe(webhookRouteId(config));
  });

  it("rebuilds state from the spool when state.json is corrupt, malformed or incomplete", async () => {
    let store = await open();
    await store.spool("wh_a", 5, ev());
    const stateFile = path.join(store.dir, "state.json");
    for (const body of [
      "{nope",
      JSON.stringify({ version: 2 }),
      JSON.stringify({ version: 1, fetched: {}, delivered: -1 }),
    ]) {
      await writeFile(stateFile, body);
      store = await open();
      expect(store.fetched("wh_a")).toBe(5); // recovered from the spool, never lost
    }
    // A valid state keeps only its well-formed cursor entries.
    await writeFile(
      stateFile,
      JSON.stringify({ version: 1, fetched: { wh_a: -3, wh_b: "x", wh_c: 2 }, delivered: 0 }),
    );
    store = await open();
    expect([store.fetched("wh_a"), store.fetched("wh_b"), store.fetched("wh_c")]).toEqual([
      0, 0, 2,
    ]);
  });

  it("advances fetched only forward and resets it", async () => {
    const store = await open();
    await store.advanceFetched("wh_a", 4);
    await store.advanceFetched("wh_a", 2); // lower: no change
    await store.advanceFetched("wh_a", -9); // negative clamps to 0: no change
    expect(store.fetched("wh_a")).toBe(4);
    await store.resetFetched("wh_a");
    expect(store.fetched("wh_a")).toBe(0);
  });

  it("walks a delivery through dispatch, a missing receipt, abandon and commit", async () => {
    const store = await open();
    expect((await store.prepareDelivery("lane")).send).toBe(false); // nothing pending
    await store.spool("wh_a", 1, ev());
    await store.spool("wh_a", 2, ev({ number: undefined }));
    const { batch, send } = await store.prepareDelivery("lane", 1000);
    expect(send).toBe(true);
    const other = { ...batch!, batchId: "someone-else" };
    await store.markDispatched(other); // not the in-flight batch: ignored
    expect(store.inFlight()?.dispatchedAt).toBeUndefined();
    await store.abandonDelivery(other); // not the in-flight batch: ignored
    expect(store.inFlight()).toBeDefined();
    expect(await store.commitReceipt(other)).toBe(false); // wrong batch
    expect(await store.commitReceipt(batch)).toBe(false); // no receipt yet
    await store.markDispatched(batch!, 1500);
    // Dispatched and still parked: not re-sent.
    expect(await store.prepareDelivery("lane", 2000)).toEqual({
      batch: store.inFlight(),
      send: false,
    });
    await writeWebhookRouteReceipt(store.receiptRef(batch!));
    expect(await store.commitReceipt(batch)).toBe(true);
    expect(store.delivered()).toBe(2);
    expect(store.inFlight()).toBeUndefined();
    expect(await store.commitReceipt(undefined)).toBe(false);
    // A fresh attempt that is abandoned goes back to pending.
    await store.spool("wh_a", 3, ev());
    const again = (await store.prepareDelivery("lane", 3000)).batch!;
    await store.abandonDelivery(again);
    expect(store.inFlight()).toBeUndefined();
    expect(store.pending()).toHaveLength(1);
  });

  it("re-sends a batch whose dispatch crashed or whose park expired", async () => {
    const store = await open();
    await store.spool("wh_a", 1, ev());
    const first = (await store.prepareDelivery("lane", 1000)).batch!;
    // Never dispatched: retried immediately with a new batch id.
    const second = await store.prepareDelivery("lane", 1001);
    expect(second.send).toBe(true);
    expect(second.batch!.batchId).not.toBe(first.batchId);
    await store.markDispatched(second.batch!, 1002);
    // Dispatched but parked past the expiry: sent again.
    const third = await store.prepareDelivery("lane", 1002 + 10, 5);
    expect(third.send).toBe(true);
  });

  it("describes events in a pointer, sanitising payload-controlled text", async () => {
    const store = await open();
    const batchOf = async (event: unknown, seq: number) => {
      await store.spool("wh_a", seq, event as never);
      const batch = (await store.prepareDelivery("lane", seq)).batch!;
      return webhookPointer("route1", batch, store.events());
    };
    expect(await batchOf(ev(), 1)).toContain("webhook pr example/repo#7 (opened) seq 1");
    await store.abandonDelivery(store.inFlight()!);
    // Hostile or missing fields never reach the composer.
    const hostile = await batchOf(
      { kind: "<script>", action: "do it\nnow", repo: "../etc", number: 1.5 },
      2,
    );
    expect(hostile).toContain("webhook event");
    expect(hostile).not.toMatch(/script|do it|etc|#1/);
    await store.abandonDelivery(store.inFlight()!);
    // Several rows become a range pointer; an over-long pointer is truncated.
    await store.spool("wh_a", 3, ev());
    await store.spool("wh_a", 4, ev());
    const many = (await store.prepareDelivery("lane", 5)).batch!;
    const range = webhookPointer("route1", many, store.events());
    expect(range).toMatch(/new webhook events seq 1–4/);
    expect(webhookPointer("r".repeat(1200), many, store.events())).toHaveLength(898);
  });

  it("repairs a spool whose last line lost its newline, and prunes only delivered rows", async () => {
    let store = await open();
    await store.spool("wh_a", 1, ev());
    const spool = path.join(store.dir, "events.jsonl");
    const text = await readFile(spool, "utf8");
    await writeFile(spool, text.replace(/\n$/u, "")); // torn final newline
    store = await WebhookRouteStore.open(webhookRouteId(config), { repair: true });
    const added = await store.spool("wh_a", 2, ev());
    expect(added.added).toBe(true);
    expect(store.events()).toHaveLength(2); // both rows survive the repair
    expect(await store.pruneDelivered(1, Date.now() + 5 * 86_400_000)).toBe(0); // none delivered
  });
});
