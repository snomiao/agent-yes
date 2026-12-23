import { describe, expect, it } from "vitest";
import { grantConsent, type BridgeOp, type BridgeReq } from "./bridge.ts";
import { BridgeHost, K_CONSENT, type BridgeAgent, type KV } from "./bridgehost.ts";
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

function setup(opts: { consent?: boolean; failSend?: string[] } = {}) {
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
    read: async (ref: string, n = 60) => `terminal of ${ref} (${n})`,
  };
  let t = 1_000;
  const host = new BridgeHost(kv, bridge, () => ++t);
  let n = 0;
  const call = (op: BridgeOp, args: Record<string, unknown> = {}, origin = ORIGIN) =>
    host.handle({ id: `r${++n}xxxxx`, at: 0, tabId: "tab1xxxx", origin, op, args } as BridgeReq);
  return { host, call, sent, store };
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
    expect(r.data.note).toContain("eval");
    const env = sent.find((s) => s.to === "a1a1a1a1a1a1")!.text;
    expect(env).toContain("hello");
    expect(env).toContain("**sel**");
    expect(env).not.toContain('eval="');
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

  it("leave drops the member; state and revoke answer in hub shape", async () => {
    const { call } = setup();
    await call("ch/join", { url: URL1, chId: pageCh!.id, agentId: "a1a1a1a1a1a1" });
    expect(
      (await call("ch/leave", { url: URL1, chId: pageCh!.id, agentId: "a1a1a1a1a1a1" })).data
        .changed,
    ).toBe(true);
    expect((await call("ch", { url: URL1 })).data[0].members).toEqual([]);
    expect((await call("state")).data).toEqual({ tabs: [], grants: [], pending: [], log: [] });
    expect((await call("revoke")).data).toEqual({ revoked: 0 });
  });
});
