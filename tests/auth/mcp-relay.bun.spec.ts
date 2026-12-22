// The relay core: JSON-RPC handling, the per-user host hub, the McpRelay
// Durable Object (against an in-memory state), the full OAuth → /mcp → DO →
// host chain, and one end-to-end run of the real `ay serve --mcp` client over a
// real WebSocket. Synthetic data, loopback only.
import { afterEach, describe, expect, it } from "bun:test";
import worker, { type Env } from "../../lab/ui/cf/worker";
import { MAX_HOSTS, McpRelay } from "../../lab/ui/cf/mcpRelay";
import {
  HostHub,
  PROTOCOL_VERSIONS,
  callTimeoutMs,
  handleMcpBody,
  MAX_BATCH,
  matchHosts,
  needsHosts,
  parseHello,
  scopesFromHeader,
  type HostInfo,
  type RpcContext,
} from "../../lab/ui/cf/mcpRouting";
import { runRelayTool, startMcpRelay, type LocalFetch } from "../../ts/mcpRelay";
import { MCP_RELAY_SUBPROTOCOL, RELAY_CLOSE, textResult } from "../../ts/mcpTools";
import {
  FakeServerSocket,
  FakeState,
  ORIGIN,
  closeDatabases,
  fixture,
  oauthLogin,
  rpc,
} from "./mcpFixture";

afterEach(closeDatabases);

const host = (id: string, name: string, at = 1): HostInfo => ({
  id,
  name,
  readOnly: false,
  connectedAt: at,
});

function ctx(over: Partial<RpcContext> & { answers?: Record<string, string> } = {}) {
  const calls: { host: string; tool: string; args: Record<string, unknown> }[] = [];
  const audits: unknown[] = [];
  const c: RpcContext = {
    scopes: ["ay:read", "ay:write"],
    hosts: () => [host("dev_1", "laptop")],
    call: async (h, tool, args) => {
      calls.push({ host: h, tool, args });
      return textResult(
        over.answers?.[h] ?? JSON.stringify({ agents: [{ agent: `${h}-a`, state: "idle" }] }),
      );
    },
    serverVersion: "test",
    audit: (e) => audits.push(e),
    ...over,
  };
  return { c, calls, audits };
}

const call = (name: string, args: unknown = {}, id: number | string = 1) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});

const textOf = (r: any) => r.result.content.map((x: { text: string }) => x.text).join("\n");

describe("JSON-RPC handling", () => {
  it("negotiates the protocol version and describes the server", async () => {
    const { c } = ctx();
    const init = (v: unknown) =>
      handleMcpBody(
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: v } },
        c,
      );
    expect(((await init("2025-03-26")) as any).result.protocolVersion).toBe("2025-03-26");
    const latest = (await init("1999-01-01")) as any;
    expect(latest.result.protocolVersion).toBe(PROTOCOL_VERSIONS[0]);
    expect(latest.result.serverInfo).toEqual({
      name: "agent-yes",
      title: "agent-yes",
      version: "test",
    });
    expect(latest.result.instructions).toContain("ay serve --mcp");
    expect(await handleMcpBody({ jsonrpc: "2.0", id: "p", method: "ping" }, c)).toEqual({
      jsonrpc: "2.0",
      id: "p",
      result: {},
    });
  });

  it("answers the optional list methods, and errors on the rest", async () => {
    const { c } = ctx();
    const ask = (method: string) =>
      handleMcpBody({ jsonrpc: "2.0", id: 1, method }, c) as Promise<any>;
    expect((await ask("resources/list")).result).toEqual({ resources: [] });
    expect((await ask("resources/templates/list")).result).toEqual({ resourceTemplates: [] });
    expect((await ask("prompts/list")).result).toEqual({ prompts: [] });
    expect((await ask("sampling/createMessage")).error.code).toBe(-32601);
    expect(((await handleMcpBody({ id: 1, method: "ping" }, c)) as any).error.code).toBe(-32600);
    expect(((await handleMcpBody("x", c)) as any).error.code).toBe(-32600);
    expect(((await handleMcpBody({ jsonrpc: "2.0" }, c)) as any).error.code).toBe(-32600);
    expect(((await handleMcpBody(call("ay_rm"), c)) as any).error.code).toBe(-32602);
  });

  it("returns nothing for notifications and client responses, and handles batches", async () => {
    const { c } = ctx();
    expect(
      await handleMcpBody({ jsonrpc: "2.0", method: "notifications/initialized" }, c),
    ).toBeNull();
    expect(await handleMcpBody({ jsonrpc: "2.0", id: 4, result: {} }, c)).toBeNull();
    expect(
      await handleMcpBody([{ jsonrpc: "2.0", method: "notifications/cancelled" }], c),
    ).toBeNull();
    const batch = (await handleMcpBody(
      [
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { jsonrpc: "2.0", method: "notifications/x" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
      c,
    )) as any[];
    expect(batch.map((r) => r.id)).toEqual([1, 2]);
    expect(((await handleMcpBody([], c)) as any).error.code).toBe(-32600);
    const flood = Array.from({ length: MAX_BATCH + 1 }, (_, i) => call("ay_spawn", {}, i));
    expect(((await handleMcpBody(flood, c)) as any).error.message).toContain("Batch too large");
    expect(needsHosts([{ method: "ping" }, call("ay_ls")])).toBe(true);
    expect(needsHosts({ method: "tools/list" })).toBe(false);
    expect(needsHosts(null)).toBe(false);
  });

  it("explains how to connect a machine when none is", async () => {
    const { c } = ctx({ hosts: () => [] });
    const r = (await handleMcpBody(call("ay_ls"), c)) as any;
    expect(r.result.isError).toBe(true);
    expect(textOf(r)).toContain("ay share mcp login");
  });

  it("refuses write tools to a read-only grant before reaching any host", async () => {
    const { c, calls } = ctx({ scopes: ["ay:read"] });
    const r = (await handleMcpBody(call("ay_send", { agent: "1", message: "hi" }), c)) as any;
    expect(r.result.isError).toBe(true);
    expect(textOf(r)).toContain("ay:write");
    expect(calls).toEqual([]);
  });

  it("routes to the one machine, by name or id, and requires a choice among several", async () => {
    const one = ctx();
    await handleMcpBody(call("ay_status", { agent: "1111", host: "" }), one.c);
    expect(one.calls).toEqual([{ host: "dev_1", tool: "ay_status", args: { agent: "1111" } }]);

    const many = ctx({ hosts: () => [host("dev_1", "laptop"), host("dev_2", "Build Box", 2)] });
    const r = (await handleMcpBody(call("ay_tail", { agent: "1" }), many.c)) as any;
    expect(textOf(r)).toContain('Pass "host"');
    expect(textOf(r)).toContain("Build Box (dev_2)");
    await handleMcpBody(call("ay_tail", { agent: "1", host: "build box" }), many.c);
    await handleMcpBody(call("ay_tail", { agent: "1", host: "dev_1" }), many.c);
    expect(many.calls.map((x) => x.host)).toEqual(["dev_2", "dev_1"]);
    expect(many.calls.every((x) => !("host" in x.args))).toBe(true);
    const missing = (await handleMcpBody(
      call("ay_tail", { agent: "1", host: "phone" }),
      many.c,
    )) as any;
    expect(textOf(missing)).toContain('No connected machine "phone"');
    expect(matchHosts([host("dev_1", "laptop")], "LAPTOP ").map((h) => h.id)).toEqual(["dev_1"]);
  });

  it("refuses a machine name that more than one machine shares", async () => {
    const twins = ctx({ hosts: () => [host("dev_1", "laptop"), host("dev_2", "Laptop", 2)] });
    const r = (await handleMcpBody(
      call("ay_send", { agent: "1", message: "m", host: "laptop" }),
      twins.c,
    )) as any;
    expect(r.result.isError).toBe(true);
    expect(textOf(r)).toContain("Several connected machines");
    expect(twins.calls).toEqual([]);
    await handleMcpBody(call("ay_send", { agent: "1", message: "m", host: "dev_2" }), twins.c);
    expect(twins.calls.map((c) => c.host)).toEqual(["dev_2"]);
  });

  it("lists agents across every machine, keeping a failing one visible", async () => {
    const { c, audits } = ctx({
      hosts: () => [host("dev_1", "laptop"), host("dev_2", "box", 2), host("dev_3", "pi", 3)],
      answers: { dev_3: "not json" },
      call: async (h) => {
        if (h === "dev_2") throw new Error("socket gone");
        if (h === "dev_3") return textResult("not json");
        return textResult(JSON.stringify({ agents: [{ agent: "a1", state: "idle" }] }));
      },
    });
    const r = (await handleMcpBody(call("ay_ls", null), c)) as any;
    expect(r.result.isError).toBeUndefined();
    expect(JSON.parse(textOf(r))).toEqual({
      hosts: [
        { host: "laptop", id: "dev_1", agents: [{ agent: "a1", state: "idle" }] },
        { host: "box", id: "dev_2", error: "box: socket gone" },
        { host: "pi", id: "dev_3", output: "not json" },
      ],
    });
    expect(audits).toEqual([
      { tool: "ay_ls", host: "laptop", ok: true },
      { tool: "ay_ls", host: "box", ok: false },
      { tool: "ay_ls", host: "pi", ok: true },
    ]);
    const allDown = ctx({
      hosts: () => [host("dev_1", "laptop")],
      call: async () => textResult("down", true),
    });
    expect(((await handleMcpBody(call("ay_ls"), allDown.c)) as any).result.isError).toBe(true);
  });

  it("parses hellos and scope headers defensively", () => {
    expect(parseHello(JSON.stringify({ t: "hello", v: 1, ver: "1.2.3", readOnly: true }))).toEqual({
      ver: "1.2.3",
      readOnly: true,
    });
    expect(parseHello(JSON.stringify({ t: "hello", v: 2 }))).toBeNull();
    expect(parseHello("nope")).toBeNull();
    expect(scopesFromHeader("ay:read ay:write")).toEqual(["ay:read", "ay:write"]);
    expect(scopesFromHeader(null)).toEqual(["ay:read"]);
    expect(scopesFromHeader("admin")).toEqual(["ay:read"]);
    expect(callTimeoutMs("ay_spawn")).toBeGreaterThan(callTimeoutMs("ay_ls"));
  });
});

describe("HostHub", () => {
  const sock = () => ({
    sent: [] as string[],
    send(s: string) {
      this.sent.push(s);
    },
    close() {},
  });

  it("sends a call frame and resolves with the matching result only", async () => {
    const s = sock();
    const hub = new HostHub(
      () => [{ sock: s, cid: "c1", info: host("dev_1", "laptop") }],
      () => "id-1",
    );
    const p = hub.call("dev_1", "ay_ls", { all: true });
    expect(JSON.parse(s.sent[0]!)).toEqual({
      t: "call",
      id: "id-1",
      tool: "ay_ls",
      args: { all: true },
    });
    hub.onResult("c2", { id: "id-1", result: textResult("spoofed") }); // another connection
    hub.onResult("c1", { id: "id-9", result: textResult("unknown id") });
    hub.onResult("c1", { id: 5 });
    expect(hub.inFlight).toBe(1);
    hub.onResult("c1", { id: "id-1", result: textResult("ok") });
    expect(await p).toEqual(textResult("ok"));
    expect(hub.inFlight).toBe(0);
  });

  it("fails calls when the host disconnects, times out, or cannot be written", async () => {
    const s = sock();
    let n = 0;
    const hub = new HostHub(
      () => [{ sock: s, cid: "c1", info: host("dev_1", "laptop") }],
      () => `id-${++n}`,
      () => 20,
    );
    const gone = hub.call("dev_1", "ay_ls", {});
    hub.onClose("c2");
    expect(hub.inFlight).toBe(1);
    hub.onClose("c1");
    expect((await gone).content[0]!.text).toContain("disconnected");
    expect((await hub.call("dev_1", "ay_ls", {})).content[0]!.text).toContain(
      "did not answer within 0.02s",
    );
    expect((await hub.call("dev_9", "ay_ls", {})).content[0]!.text).toContain("just disconnected");
    const broken = new HostHub(() => [
      {
        sock: {
          send() {
            throw new Error("x");
          },
          close() {},
        },
        cid: "c",
        info: host("d", "n"),
      },
    ]);
    expect((await broken.call("d", "ay_ls", {})).content[0]!.text).toContain("unreachable");
    expect(broken.hosts()).toEqual([host("d", "n")]);
  });
});

describe("McpRelay Durable Object", () => {
  const hello = (ver = "1.0.0", readOnly = false) =>
    JSON.stringify({ t: "hello", v: 1, ver, readOnly });
  const internal = (path: string, init?: RequestInit) =>
    new Request(`https://mcp-relay.internal${path}`, init);

  it("admits a host after its hello and lists it", async () => {
    const state = new FakeState();
    const relay = new McpRelay(state);
    const s = new FakeServerSocket();
    relay.attachHost(s as unknown as WebSocket, "dev_1", "laptop");
    expect(s.tags).toEqual(["d:dev_1"]);
    expect(await (await relay.fetch(internal("/_status"))).json()).toEqual({
      hosts: [],
      audit: [],
    });
    await relay.webSocketMessage(s as unknown as WebSocket, hello("1.2.3", true));
    expect(s.frames()).toEqual([{ t: "ready", host: "dev_1", name: "laptop" }]);
    const st = (await (await relay.fetch(internal("/_status"))).json()) as { hosts: HostInfo[] };
    expect(st.hosts).toMatchObject([{ id: "dev_1", name: "laptop", ver: "1.2.3", readOnly: true }]);
    await relay.webSocketMessage(s as unknown as WebSocket, "ping");
    expect(s.sent.at(-1)).toBe("pong");
    await relay.webSocketMessage(s as unknown as WebSocket, new ArrayBuffer(2)); // binary: ignored
    await relay.webSocketMessage(s as unknown as WebSocket, "{junk");
  });

  it("closes a socket whose first frame is not a hello", async () => {
    const relay = new McpRelay(new FakeState());
    const s = new FakeServerSocket();
    relay.attachHost(s as unknown as WebSocket, "dev_1", "");
    await relay.webSocketMessage(s as unknown as WebSocket, JSON.stringify({ t: "result" }));
    expect(s.closed).toEqual({ code: 1008, reason: "expected hello" });
  });

  it("keeps one connection per device: the newer one wins", async () => {
    const state = new FakeState();
    const relay = new McpRelay(state);
    const a = new FakeServerSocket();
    const b = new FakeServerSocket();
    relay.attachHost(a as unknown as WebSocket, "dev_1", "laptop");
    await relay.webSocketMessage(a as unknown as WebSocket, hello());
    relay.attachHost(b as unknown as WebSocket, "dev_1", "laptop");
    expect(a.closed?.code).toBe(RELAY_CLOSE.replaced);
    await relay.webSocketMessage(b as unknown as WebSocket, hello());
    const st = (await (await relay.fetch(internal("/_status"))).json()) as { hosts: HostInfo[] };
    expect(st.hosts).toHaveLength(1);
  });

  it("caps machines per account", async () => {
    const relay = new McpRelay(new FakeState());
    for (let i = 0; i < MAX_HOSTS; i++)
      relay.attachHost(new FakeServerSocket() as unknown as WebSocket, `dev_${i}`, "m");
    const res = await relay.fetch(
      internal("/_host", { headers: { Upgrade: "websocket", "x-ay-device": "dev_new" } }),
    );
    expect(res.status).toBe(503);
    expect(
      (await relay.fetch(internal("/_host", { headers: { Upgrade: "websocket" } }))).status,
    ).toBe(400);
    expect((await relay.fetch(internal("/_host"))).status).toBe(426);
    expect((await relay.fetch(internal("/nope"))).status).toBe(404);
  });

  it("runs tools/call through the host, records an audit trail, and drops revoked devices", async () => {
    const state = new FakeState();
    const relay = new McpRelay(state);
    const s = new FakeServerSocket();
    relay.attachHost(s as unknown as WebSocket, "dev_1", "laptop");
    await relay.webSocketMessage(s as unknown as WebSocket, hello());
    // The host answers every call frame like `ay serve --mcp` would.
    s.onSend = (raw) => {
      const m = JSON.parse(raw);
      if (m.t !== "call") return;
      queueMicrotask(() =>
        relay.webSocketMessage(
          s as unknown as WebSocket,
          JSON.stringify({ t: "result", id: m.id, result: textResult(`ran ${m.tool}`) }),
        ),
      );
    };
    const res = await relay.fetch(
      internal("/_rpc", {
        method: "POST",
        headers: { "x-ay-scope": "ay:read ay:write", "x-ay-client": "ayc_1" },
        body: JSON.stringify(call("ay_send", { agent: "1", message: "go" })),
      }),
    );
    expect(textOf(await res.json())).toBe("ran ay_send");
    const audit = state.store.get("audit") as {
      tool: string;
      host: string;
      client: string;
      ok: boolean;
    }[];
    expect(audit).toMatchObject([{ tool: "ay_send", host: "laptop", client: "ayc_1", ok: true }]);
    expect(JSON.stringify(audit)).not.toContain("go"); // no message bodies in the trail

    expect((await relay.fetch(internal("/_rpc", { method: "POST", body: "{" }))).status).toBe(400);
    const note = await relay.fetch(
      internal("/_rpc", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/x" }),
      }),
    );
    expect(note.status).toBe(202);

    expect(
      (
        await relay.fetch(
          internal("/_revoke", { method: "POST", headers: { "x-ay-device": "dev_1" } }),
        )
      ).status,
    ).toBe(204);
    expect(s.closed?.code).toBe(RELAY_CLOSE.unauthorized);
    relay.webSocketError(s as unknown as WebSocket);
  });

  it("caps the audit trail", async () => {
    const state = new FakeState();
    state.store.set(
      "audit",
      Array.from({ length: 100 }, (_, i) => ({
        at: i,
        tool: "ay_ls",
        host: "h",
        client: "c",
        ok: true,
      })),
    );
    const relay = new McpRelay(state);
    const s = new FakeServerSocket();
    relay.attachHost(s as unknown as WebSocket, "dev_1", "laptop");
    await relay.webSocketMessage(s as unknown as WebSocket, hello());
    s.onSend = (raw) => {
      const m = JSON.parse(raw);
      if (m.t === "call")
        queueMicrotask(() =>
          relay.webSocketMessage(
            s as unknown as WebSocket,
            JSON.stringify({ t: "result", id: m.id, result: textResult("{}") }),
          ),
        );
    };
    await relay.fetch(internal("/_rpc", { method: "POST", body: JSON.stringify(call("ay_ls")) }));
    const audit = state.store.get("audit") as { at: number }[];
    expect(audit).toHaveLength(100);
    expect(audit[0]!.at).toBe(1);
  });
});

// ---- the whole chain ----

const AGENTS = [
  {
    pid: 1111,
    agent_id: "a1b2c3d4e5f6",
    cli: "claude",
    cwd: "/repo/alpha",
    status: "idle",
    title: "refactor",
    log_file: "/x/1111.log",
  },
];

function fakeServeApi(): { localFetch: LocalFetch; sent: unknown[] } {
  const sent: unknown[] = [];
  const localFetch: LocalFetch = async (req) => {
    const u = new URL(req.url);
    if (req.headers.get("authorization") !== "Bearer serve-token")
      return new Response("Unauthorized", { status: 401 });
    if (u.pathname === "/api/ls") return Response.json(AGENTS);
    if (u.pathname === "/api/send") {
      sent.push(await req.json());
      return Response.json({ ok: true, pid: 1111, confirmed: true });
    }
    return new Response("not found", { status: 404 });
  };
  return { localFetch, sent };
}

describe("end to end", () => {
  it("OAuth token → /mcp → the user's DO → their machine → the local serve API", async () => {
    const f = await fixture();
    const env = {
      ...f.env,
      ASSETS: { fetch: async () => new Response("asset") },
    } as unknown as Env;
    const fetcher = (r: Request) => worker.fetch(r, env);
    const alice = await f.user("alice");
    const bob = await f.user("bob");
    const tok = await oauthLogin(fetcher, alice.cookie);
    const bobTok = await oauthLogin(fetcher, bob.cookie);

    // Alice's machine connects (the DO side of the upgrade), and answers calls
    // exactly as `ay serve --mcp` does: runRelayTool against its serve API.
    const api = fakeServeApi();
    const { relay } = f.relay.obj(`user:${alice.id}`);
    const s = new FakeServerSocket();
    relay.attachHost(s as unknown as WebSocket, "dev_1", "laptop");
    await relay.webSocketMessage(s as unknown as WebSocket, JSON.stringify({ t: "hello", v: 1 }));
    s.onSend = (raw) => {
      const m = JSON.parse(raw);
      if (m.t !== "call") return;
      void runRelayTool(m.tool, m.args, {
        localFetch: api.localFetch,
        apiToken: "serve-token",
      }).then((result) =>
        relay.webSocketMessage(
          s as unknown as WebSocket,
          JSON.stringify({ t: "result", id: m.id, result }),
        ),
      );
    };

    const ls = (await (await fetcher(rpc(tok.access_token, call("ay_ls")))).json()) as any;
    const listed = JSON.parse(textOf(ls));
    expect(listed.hosts[0]).toMatchObject({
      host: "laptop",
      id: "dev_1",
      agents: [{ agent: "a1b2c3d4e5f6", state: "idle", cwd: "/repo/alpha" }],
    });
    expect(textOf(ls)).not.toContain("1111.log");

    const send = (await (
      await fetcher(
        rpc(
          tok.access_token,
          call("ay_send", { agent: "a1b2c3d4e5f6", message: "please continue" }),
        ),
      )
    ).json()) as any;
    expect(send.result.isError).toBeUndefined();
    expect(api.sent).toEqual([{ keyword: "a1b2c3d4e5f6", msg: "please continue" }]);

    // Bob is signed in too, but his DO has no machines: Alice's stay invisible.
    const bobLs = (await (await fetcher(rpc(bobTok.access_token, call("ay_ls")))).json()) as any;
    expect(bobLs.result.isError).toBe(true);
    expect(textOf(bobLs)).not.toContain("laptop");

    const status = (await (
      await fetcher(new Request(`${ORIGIN}/api/mcp/status`, { headers: { Cookie: alice.cookie } }))
    ).json()) as any;
    expect(status.hosts.map((h: HostInfo) => h.name)).toEqual(["laptop"]);
    expect(status.audit.map((a: { tool: string }) => a.tool)).toEqual(["ay_ls", "ay_send"]);
  });

  it("drives the real relay client over a real WebSocket", async () => {
    const DEVICE = "ayd_synthetic_e2e_device_token";
    const state = new FakeState();
    const relay = new McpRelay(state);
    type Data = { adapter?: FakeServerSocket };
    const server = Bun.serve<Data>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        const u = new URL(req.url);
        const authed = req.headers.get("authorization") === `Bearer ${DEVICE}`;
        if (u.pathname === "/api/mcp/device/whoami")
          return new Response("{}", { status: authed ? 200 : 401 });
        if (u.pathname === "/api/mcp/relay") {
          // The Worker's gate: device token + subprotocol, before any upgrade.
          if (!authed) return new Response("Unauthorized", { status: 401 });
          if (
            !(req.headers.get("sec-websocket-protocol") ?? "")
              .split(",")
              .map((x) => x.trim())
              .includes(MCP_RELAY_SUBPROTOCOL)
          )
            return new Response("bad subprotocol", { status: 400 });
          if (
            srv.upgrade(req, {
              data: {},
              headers: { "Sec-WebSocket-Protocol": MCP_RELAY_SUBPROTOCOL },
            })
          )
            return undefined;
          return new Response("upgrade failed", { status: 500 });
        }
        if (u.pathname === "/rpc") {
          return relay.fetch(
            new Request("https://mcp-relay.internal/_rpc", {
              method: "POST",
              headers: { "x-ay-scope": "ay:read ay:write" },
              body: req.body,
            }),
          );
        }
        return new Response("not found", { status: 404 });
      },
      websocket: {
        open(ws) {
          // Adapt Bun's socket to the hibernatable-socket surface McpRelay uses.
          const adapter = new FakeServerSocket();
          adapter.send = (s: string) => void ws.send(s);
          const close = adapter.close.bind(adapter);
          adapter.close = (code: number, reason: string) => {
            close(code, reason);
            ws.close(code, reason);
          };
          ws.data.adapter = adapter;
          relay.attachHost(adapter as unknown as WebSocket, "dev_e2e", "e2e box");
        },
        message(ws, msg) {
          void relay.webSocketMessage(
            ws.data.adapter as unknown as WebSocket,
            typeof msg === "string" ? msg : (msg.buffer as ArrayBuffer),
          );
        },
        close(ws) {
          ws.data.adapter!.closed ??= { code: 1000, reason: "" };
          relay.webSocketClose(ws.data.adapter as unknown as WebSocket);
        },
      },
    });
    const base = `http://127.0.0.1:${server.port}`;
    const api = fakeServeApi();
    const handle = startMcpRelay({
      relay: base,
      deviceToken: DEVICE,
      localFetch: api.localFetch,
      apiToken: "serve-token",
      version: "9.9.9",
    });
    const refused = startMcpRelay({
      relay: base,
      deviceToken: "ayd_wrong_wrong_wrong_wrong",
      localFetch: api.localFetch,
      onStopped: () => {},
    });
    try {
      expect(await handle.ready).toEqual({ host: "dev_e2e", name: "e2e box" });
      await expect(refused.ready).rejects.toThrow(/device token/);
      const res = await fetch(`${base}/rpc`, {
        method: "POST",
        body: JSON.stringify(call("ay_ls")),
      });
      const listed = JSON.parse(textOf(await res.json()));
      expect(listed.hosts[0]).toMatchObject({
        host: "e2e box",
        agents: [{ agent: "a1b2c3d4e5f6" }],
      });
      const st = (await (
        await relay.fetch(new Request("https://mcp-relay.internal/_status"))
      ).json()) as { hosts: HostInfo[] };
      expect(st.hosts).toMatchObject([{ id: "dev_e2e", ver: "9.9.9", readOnly: false }]);
    } finally {
      handle.close();
      refused.close();
      server.stop(true);
    }
  });
});
