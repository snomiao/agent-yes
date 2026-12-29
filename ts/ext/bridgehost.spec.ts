import { describe, expect, it } from "vitest";
import { grantConsent, type BridgeOp, type BridgeReq } from "./bridge.ts";
import {
  BridgeHost,
  K_CONSENT,
  chEvalCmd,
  chReplyCmd,
  type BridgeAgent,
  type KV,
} from "./bridgehost.ts";
import { channelsFor } from "./chan.ts";

const ORIGIN = "https://shop.example";
const URL1 = "https://shop.example/prices";
const [pageCh, siteCh] = channelsFor(URL1);

function agent(id: string, over: Partial<BridgeAgent> = {}): BridgeAgent {
  return {
    key: `room/m#${id.length}`,
    agentId: id,
    pid: 1111,
    cli: "claude",
    cwd: "/repo/alpha",
    title: "demo",
    status: "idle",
    host: "",
    readonly: false,
    ...over,
  };
}

function setup(
  opts: { consent?: boolean; failSend?: string[]; evalOn?: boolean; failRead?: boolean } = {},
) {
  const store = new Map<string, unknown>();
  const kv: KV = {
    get: <T>(k: string, d: T) => (store.has(k) ? (structuredClone(store.get(k)) as T) : d),
    set: (k, v) => void store.set(k, structuredClone(v)),
  };
  if (opts.consent !== false) kv.set(K_CONSENT, grantConsent({}, ORIGIN, 1));
  const sent: { to: string; text: string }[] = [];
  const agents = [
    agent("a1a1a1a1a1a1", { pid: 1111 }),
    agent("b2b2b2b2b2b2", { pid: 2222, host: "box" }),
    agent("c3c3c3c3c3c3", { pid: 3333, status: "exited" }),
    agent("", { agentId: null, pid: 4444 }),
  ];
  const bridge = {
    agents: () => agents,
    async send(ref: string, text: string) {
      if (opts.failSend?.includes(ref)) throw new Error("gone");
      sent.push({ to: ref, text });
      return true;
    },
    read: async (ref: string, n = 60) => {
      if (opts.failRead) throw new Error("console lost it");
      return `terminal of ${ref} (${n})`;
    },
  };
  let t = 1_000;
  const rotated: string[] = [];
  const dropped: string[] = [];
  const host = new BridgeHost(kv, bridge, () => ++t, {
    replyFor: async (c, as) => `reply-into ${c.id} as ${as}`,
    rotate: (c) => void rotated.push(c.id),
    ...(opts.evalOn
      ? {
          evalFor: async (g: { tabId: string; agentId: string }) =>
            `eval-via ${g.tabId}/${g.agentId}`,
          dropGrant: (g: { tabId: string; agentId: string }) => void dropped.push(g.agentId),
        }
      : {}),
  });
  let n = 0;
  const call = (op: BridgeOp, args: Record<string, unknown> = {}, origin = ORIGIN) =>
    host.handle({ id: `r${++n}xxxxx`, at: 0, tabId: "tab1xxxx", origin, op, args } as BridgeReq);
  return { host, call, sent, store, rotated, dropped };
}

describe("BridgeHost", () => {
  it("refuses an origin the user didn't allow", async () => {
    const { call } = setup({ consent: false });
    expect((await call("agents")).status).toBe(401);
  });

  it("lists live agents with an id, tagging other machines", async () => {
    const { call } = setup();
    const r = await call("agents");
    expect(r.data.map((a: any) => a.agentId)).toEqual(["a1a1a1a1a1a1", "b2b2b2b2b2b2"]);
    expect(r.data[1].remote).toBe("box");
  });

  it("joins by id or pid, announces a drop, and shows members per channel", async () => {
    const { call, sent } = setup();
    let r = await call("ch/join", { url: URL1, chId: pageCh!.id, pid: 2222, announce: true });
    expect(r.data).toMatchObject({ agentId: "b2b2b2b2b2b2", changed: true });
    expect(sent[0]!.to).toBe("b2b2b2b2b2b2");
    expect(sent[0]!.text).toContain("You were connected to this page");
    r = await call("ch/join", { url: URL1, chId: pageCh!.id, agentId: "b2b2b2b2b2b2" });
    expect(r.data.changed).toBe(false);
    r = await call("ch", { url: URL1 });
    expect(r.data[0].members.map((m: any) => m.agentId)).toEqual(["b2b2b2b2b2b2"]);
    expect(r.data[0].lastFrom).toBe("user");
    r = await call("ch/history", { id: pageCh!.id });
    expect(r.data[0].text).toContain("by drag and drop");
  });

  it("refuses unknown channels and agents the console can't see", async () => {
    const { call } = setup();
    expect(
      (await call("ch/join", { url: URL1, chId: "u-00000000", agentId: "a1a1a1a1a1a1" })).status,
    ).toBe(404);
    expect(
      (await call("ch/join", { url: URL1, chId: pageCh!.id, agentId: "c3c3c3c3c3c3" })).status,
    ).toBe(404);
    expect((await call("ch/join", { url: URL1, chId: pageCh!.id })).status).toBe(400);
    expect((await call("ch", { url: "not a url" })).status).toBe(400);
  });

  it("sends an envelope to members, records it, and reports failures", async () => {
    const { call, sent } = setup({ failSend: ["b2b2b2b2b2b2"] });
    await call("ch/join", { url: URL1, chId: pageCh!.id, agentId: "a1a1a1a1a1a1" });
    await call("ch/join", { url: URL1, chId: pageCh!.id, agentId: "b2b2b2b2b2b2" });
    const r = await call("ch/send", {
      tabId: "tab1xxxx",
      url: URL1,
      chId: pageCh!.id,
      text: "hello",
      ctx: [{ src: URL1, md: "**sel**" }],
      allowEval: true,
    });
    expect(r.status).toBe(200);
    expect(r.data.entry.to).toEqual(["a1a1a1a1a1a1"]);
    expect(r.data.failed).toEqual(["b2b2b2b2b2b2"]);
    const env = sent.find((s) => s.to === "a1a1a1a1a1a1")!.text;
    expect(env).toContain("hello");
    expect(env).toContain("**sel**");
    expect(env).not.toContain('eval="');
    expect(env).toContain(`reply-into ${pageCh!.id} as claude a1a1a1`);
    expect(
      (await call("ch/send", { tabId: "t", url: URL1, chId: pageCh!.id, text: " " })).status,
    ).toBe(400);
    expect((await call("ch/send", { url: URL1, chId: pageCh!.id, text: "x" })).status).toBe(400);
  });

  it("terminal: typing and reading only for agents connected to this page", async () => {
    const { call, sent } = setup();
    expect((await call("tail", { url: URL1, agent: "a1a1a1a1a1a1" })).status).toBe(403);
    expect(
      (await call("term/send", { url: URL1, agentId: "a1a1a1a1a1a1", text: "ls" })).status,
    ).toBe(403);
    await call("ch/join", { url: URL1, chId: siteCh!.id, agentId: "a1a1a1a1a1a1" });
    expect((await call("tail", { url: URL1, agent: "a1a1a1a1a1a1", n: 5 })).data.text).toBe(
      "terminal of a1a1a1a1a1a1 (5)",
    );
    expect(
      (await call("term/send", { url: URL1, agentId: "a1a1a1a1a1a1", text: "ls" })).status,
    ).toBe(200);
    expect(sent.at(-1)).toEqual({ to: "a1a1a1a1a1a1", text: "ls" });
    expect(
      (await call("term/send", { url: URL1, agentId: "a1a1a1a1a1a1", text: " " })).status,
    ).toBe(400);
  });

  it("a page sees only its own origin's channels and history", async () => {
    const { call } = setup();
    await call("ch/join", { url: URL1, chId: pageCh!.id, agentId: "a1a1a1a1a1a1" });
    const other = "https://other.example";
    const { host } = setup();
    void host;
    expect((await call("ch/list")).data.map((c: any) => c.id)).toContain(pageCh!.id);
    // A different (allowed) origin can't read shop.example's channels.
    const s2 = setup();
    s2.store.set(K_CONSENT, grantConsent({}, other, 1));
    await s2.call("ch/join", { url: URL1, chId: pageCh!.id, agentId: "a1a1a1a1a1a1" });
    expect((await s2.call("ch/list", {}, other)).data).toEqual([]);
    expect((await s2.call("ch/history", { id: pageCh!.id }, other)).status).toBe(403);
    expect((await s2.call("ch/history", { id: "all" }, other)).status).toBe(200);
  });

  it("leave drops the member and rotates the reply secret; state and revoke answer in hub shape", async () => {
    const { call, rotated } = setup();
    await call("ch/join", { url: URL1, chId: pageCh!.id, agentId: "a1a1a1a1a1a1" });
    expect(
      (await call("ch/leave", { url: URL1, chId: pageCh!.id, agentId: "a1a1a1a1a1a1" })).data
        .changed,
    ).toBe(true);
    expect((await call("ch", { url: URL1 })).data[0].members).toEqual([]);
    expect(rotated).toEqual([pageCh!.id]);
    expect((await call("state")).data).toEqual({ tabs: [], grants: [], pending: [], log: [] });
    expect((await call("revoke")).data).toEqual({ revoked: 0 });
  });
});

describe("BridgeHost eval grants", () => {
  const sendEval = (call: any, allowEval: boolean, tabId = "tab1xxxx") =>
    call("ch/send", { tabId, url: URL1, chId: pageCh!.id, text: "go", allowEval });

  it("each recipient gets its own eval command; the tab runs the job and the result comes back", async () => {
    const { call, sent, host } = setup({ evalOn: true });
    await call("ch/join", { url: URL1, chId: pageCh!.id, agentId: "a1a1a1a1a1a1" });
    await call("ch/join", { url: URL1, chId: pageCh!.id, agentId: "b2b2b2b2b2b2" });
    const r = await sendEval(call, true);
    expect(r.data.grants.map((g: any) => g.agentId).sort()).toEqual([
      "a1a1a1a1a1a1",
      "b2b2b2b2b2b2",
    ]);
    expect(sent.find((x) => x.to === "a1a1a1a1a1a1")!.text).toContain(
      'eval="eval-via tab1xxxx/a1a1a1a1a1a1"',
    );
    expect(sent.find((x) => x.to === "b2b2b2b2b2b2")!.text).toContain(
      'eval="eval-via tab1xxxx/b2b2b2b2b2b2"',
    );

    const pending = host.evalFromChannel("tab1xxxx", "a1a1a1a1a1a1", "document.title");
    const poll = await call("poll", { tab: "tab1xxxx", url: URL1 });
    expect(poll.data.jobs.map((j: any) => j.code)).toEqual(["document.title"]);
    expect(
      (await call("result", { jobId: poll.data.jobs[0].jobId, ok: true, value: "Shop" })).data.ok,
    ).toBe(true);
    await expect(pending).resolves.toMatchObject({ ok: true, value: "Shop" });
    expect(
      (await call("poll", { tab: "tab1xxxx", url: URL1 })).data.log.some(
        (e: any) => e.kind === "eval",
      ),
    ).toBe(true);
  });

  it("refuses an agent without a grant and a tab that left the origin", async () => {
    const { call, host } = setup({ evalOn: true });
    await call("ch/join", { url: URL1, chId: pageCh!.id, agentId: "a1a1a1a1a1a1" });
    await expect(host.evalFromChannel("tab1xxxx", "a1a1a1a1a1a1", "1")).resolves.toMatchObject({
      ok: false,
    });
    await sendEval(call, true);
    await call("poll", { tab: "tab1xxxx", url: "https://shop.example/other" });
    host.state.seeTab("tab1xxxx", "https://elsewhere.example/");
    await expect(host.evalFromChannel("tab1xxxx", "a1a1a1a1a1a1", "1")).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("navigated"),
    });
  });

  it("a send without the box, a revoke, or expiry ends the grant and drops its channel", async () => {
    const { call, dropped, host } = setup({ evalOn: true });
    await call("ch/join", { url: URL1, chId: pageCh!.id, agentId: "a1a1a1a1a1a1" });
    await sendEval(call, true);
    await sendEval(call, false);
    expect(dropped).toEqual(["a1a1a1a1a1a1"]);
    await sendEval(call, true);
    expect((await call("revoke", { why: "user" })).data.revoked).toBe(1);
    expect(dropped).toEqual(["a1a1a1a1a1a1", "a1a1a1a1a1a1"]);
    await sendEval(call, true);
    for (const g of host.state.grants.values()) g.renewedAt = -1e9;
    host.sweep();
    expect(dropped.length).toBe(3);
    expect((await call("state")).data.grants).toEqual([]);
    expect((await call("poll", { tab: "other000", url: URL1 })).status).toBe(400);
  });
});

describe("chReplyCmd", () => {
  it("joins under a per-channel topic, sends, and syncs briefly", () => {
    const cmd = chReplyCmd("ay://ch/s.example/room1#e1." + "a".repeat(64), "u-12345678");
    expect(cmd).toContain("ay ch join 'ay://ch/s.example/room1#e1.");
    expect(cmd).toContain("--as page-u-12345678-room1 --name 'agent'");
    // A rotated secret (new room) gets a new topic, so a stale join can't capture it.
    expect(chReplyCmd("ay://ch/s.example/abcdef99#e1.x", "u-12345678")).toContain(
      "--as page-u-12345678-abcdef ",
    );
    expect(chReplyCmd("ay://x", "u-1", "claude a1'b;rm")).toContain("--name 'claude a1brm'");
    expect(cmd).toContain('ay ch send page-u-12345678-room1 "..."');
    expect(cmd).toContain("ay ch sync page-u-12345678-room1 --quiet");
  });
});

describe("chEvalCmd", () => {
  it("posts the code on the grant's own topic and reads the result back", () => {
    const cmd = chEvalCmd("ay://ch/s.example/room2#e1." + "b".repeat(64), "k1");
    expect(cmd).toContain("--as eval-k1-room2");
    expect(cmd).toContain("ay ch send eval-k1-room2 '<js>'");
    expect(cmd).toContain("ay ch read eval-k1-room2 | tail -n 3");
  });
});

describe("BridgeHost edges", () => {
  it("works with its defaults (clock, and a reply path that points at the terminal)", async () => {
    const store = new Map<string, unknown>([[K_CONSENT, grantConsent({}, ORIGIN, 1)]]);
    const kv: KV = {
      get: <T>(k: string, d: T) => (store.has(k) ? (store.get(k) as T) : d),
      set: (k, v) => void store.set(k, v),
    };
    const sent: string[] = [];
    const host = new BridgeHost(kv, {
      agents: () => [agent("a1a1a1a1a1a1")],
      send: async (_r, t) => (sent.push(t), true),
      read: async () => "",
    });
    const req = (op: BridgeOp, args: Record<string, unknown>) =>
      host.handle({ id: "r1xxxxxx", at: 0, tabId: "tab1xxxx", origin: ORIGIN, op, args });
    await req("ch/join", {
      url: URL1,
      chId: pageCh!.id,
      agentId: "a1a1a1a1a1a1",
      announce: true,
      title: "T",
    });
    expect(sent[0]).toContain("answer in your terminal");
    expect(host.history(pageCh!.id)[0]!.t).toBeGreaterThan(0);
  });

  it("describes a stored member that left the console, and filters history by time", async () => {
    const { call, store } = setup();
    await call("ch/join", { url: URL1, chId: pageCh!.id, agentId: "a1a1a1a1a1a1", announce: true });
    const chs = store.get("bridge:chs") as any;
    chs[pageCh!.id].agents.push("f0f0f0f0f0f0");
    store.set("bridge:chs", chs);
    const ch = (await call("ch", { url: URL1 })).data[0];
    expect(ch.members.find((m: any) => m.agentId === "f0f0f0f0f0f0")).toMatchObject({
      cli: "?",
      alive: false,
    });
    const all = (await call("ch/history", { id: pageCh!.id })).data;
    expect((await call("ch/history", { id: pageCh!.id, since: all.at(-1).t })).data).toEqual([]);
    // The site channel's history is readable before anyone joined it.
    expect((await call("ch/history", { id: siteCh!.id })).status).toBe(200);
    expect((await call("ch/history", { id: "o-00000000" })).status).toBe(403);
  });

  it("poll needs its own tab; result carries errors and logs", async () => {
    const { call, host } = setup({ evalOn: true });
    expect((await call("poll", {})).status).toBe(400);
    await call("ch/join", { url: URL1, chId: pageCh!.id, agentId: "a1a1a1a1a1a1" });
    await call("ch/send", {
      tabId: "tab1xxxx",
      url: URL1,
      chId: pageCh!.id,
      text: "x",
      allowEval: true,
      title: "T",
    });
    const p = host.evalFromChannel("tab1xxxx", "a1a1a1a1a1a1", "boom()");
    const job = (await call("poll", { tab: "tab1xxxx", title: "T" })).data.jobs[0];
    await call("result", { jobId: job.jobId, ok: false, error: "ReferenceError", logs: ["a", 1] });
    await expect(p).resolves.toEqual({ ok: false, error: "ReferenceError", logs: ["a", "1"] });
    expect((await call("revoke", { agentId: "a1a1a1a1a1a1" })).data.revoked).toBe(1);
  });

  it("reports the console failing to read or type", async () => {
    const { call } = setup({ failRead: true, failSend: ["a1a1a1a1a1a1"] });
    await call("ch/join", { url: URL1, chId: pageCh!.id, agentId: "a1a1a1a1a1a1", announce: true });
    expect((await call("ch/history", { id: pageCh!.id })).data[0].to).toEqual([]);
    const t = await call("tail", { url: URL1, agent: "a1a1a1a1a1a1" });
    expect(t).toMatchObject({ status: 502, data: { text: "" } });
    expect(
      (await call("term/send", { url: URL1, agentId: "a1a1a1a1a1a1", text: "ls" })).status,
    ).toBe(502);
    expect((await call("term/send", { url: URL1 })).status).toBe(400);
  });
});

describe("chReplyCmd names", () => {
  it("falls back to 'agent' when the name has nothing usable", () => {
    expect(chReplyCmd("ay://x", "u-1", "';|&")).toContain("--name 'agent'");
  });
});
