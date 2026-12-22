import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkDeviceToken,
  keepMcpRelay,
  loadMcpDevice,
  mcpDevicePath,
  relayOrigin,
  removeMcpDevice,
  runRelayTool,
  saveMcpDevice,
  startMcpRelay,
  summarizeAgent,
  type LocalFetch,
  type McpDeviceCredential,
  type McpRelayHandle,
  type McpRelayOptions,
  type RelaySocket,
} from "./mcpRelay.ts";
import { MCP_RELAY_SUBPROTOCOL, RELAY_CLOSE } from "./mcpTools.ts";

// ---- a fake of the in-process serve API (ts/serve.ts apiFetch) ----

interface Seen {
  method: string;
  path: string;
  auth: string | null;
  body: unknown;
}

const AGENT = {
  pid: 1111,
  agent_id: "a1b2c3d4e5f6",
  cli: "claude",
  cwd: "/repo/alpha",
  workdir: "/repo/alpha/tree/feat",
  status: "needs_input",
  title: "fix the parser",
  question: "Allow edit? (y/n)",
  started_at: 1_700_000_000_000,
  last_active_at: 1_700_000_100_000,
  log_file: "/home/alice/.agent-yes/logs/1111.log",
  fifo_file: "/home/alice/.agent-yes/fifo/1111",
  prompt: "secret first prompt",
};

function fakeApi(overrides: Partial<Record<string, (u: URL, body: unknown) => Response>> = {}) {
  const seen: Seen[] = [];
  const localFetch: LocalFetch = async (req) => {
    const u = new URL(req.url);
    const body = req.method === "POST" ? await req.json() : undefined;
    seen.push({
      method: req.method,
      path: u.pathname + u.search,
      auth: req.headers.get("authorization"),
      body,
    });
    const key = `${req.method} ${u.pathname}`;
    for (const [k, fn] of Object.entries(overrides)) if (key.startsWith(k)) return fn!(u, body);
    if (key === "GET /api/ls") return Response.json([AGENT]);
    if (key.startsWith("GET /api/status/"))
      return Response.json({
        pid: 1111,
        state: "idle",
        log_file: "/home/alice/x.log",
        activity: null,
      });
    if (key.startsWith("GET /api/read/")) return new Response("line 1\nline 2\n");
    if (key === "POST /api/send") return Response.json({ ok: true, pid: 1111, confirmed: true });
    if (key === "POST /api/spawn")
      return Response.json({ ok: true, pid: 2222, agentId: "ffff00001111" });
    return new Response("nope", { status: 404 });
  };
  return { seen, localFetch };
}

const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join("\n");

describe("runRelayTool", () => {
  it("lists agents without leaking local file paths or prompts", async () => {
    const { seen, localFetch } = fakeApi();
    const r = await runRelayTool(
      "ay_ls",
      { all: true, keyword: "parser" },
      { localFetch, apiToken: "tok-1" },
    );
    expect(r.isError).toBeUndefined();
    expect(seen[0]).toMatchObject({
      method: "GET",
      path: "/api/ls?all=1&keyword=parser",
      auth: "Bearer tok-1",
    });
    const out = JSON.parse(text(r));
    expect(out.agents[0]).toEqual({
      agent: "a1b2c3d4e5f6",
      pid: 1111,
      cli: "claude",
      state: "needs_input",
      title: "fix the parser",
      cwd: "/repo/alpha/tree/feat",
      question: "Allow edit? (y/n)",
      started_at: new Date(1_700_000_000_000).toISOString(),
      last_active_at: new Date(1_700_000_100_000).toISOString(),
    });
    expect(text(r)).not.toContain(".agent-yes");
    expect(text(r)).not.toContain("secret first prompt");
  });

  it("falls back to the pid and the spawn cwd when there is no id or workdir", () => {
    expect(
      summarizeAgent({ pid: 7, cwd: "/repo/beta", status: "idle", started_at: "x" }),
    ).toMatchObject({
      agent: "7",
      cwd: "/repo/beta",
      title: null,
      started_at: null,
    });
  });

  it("maps status, tail, send and spawn onto the serve API", async () => {
    const { seen, localFetch } = fakeApi();
    const status = await runRelayTool("ay_status", { agent: "a1/b" }, { localFetch });
    expect(seen.at(-1)!.path).toBe("/api/status/a1%2Fb");
    expect(JSON.parse(text(status))).toEqual({ pid: 1111, state: "idle", activity: null });

    expect(
      text(await runRelayTool("ay_tail", { agent: "1111", lines: 9999 }, { localFetch })),
    ).toBe("line 1\nline 2\n");
    expect(seen.at(-1)!.path).toBe("/api/read/1111?mode=tail&n=500");
    await runRelayTool("ay_tail", { agent: "1111", lines: "x" }, { localFetch });
    expect(seen.at(-1)!.path).toBe("/api/read/1111?mode=tail&n=80");

    const sent = await runRelayTool(
      "ay_send",
      { agent: "1111", message: "yes, go ahead" },
      { localFetch },
    );
    expect(sent.isError).toBeUndefined();
    expect(seen.at(-1)).toMatchObject({
      method: "POST",
      path: "/api/send",
      body: { keyword: "1111", msg: "yes, go ahead" },
    });

    await runRelayTool("ay_spawn", { cwd: "/repo/alpha", prompt: "run the tests" }, { localFetch });
    expect(seen.at(-1)!.body).toEqual({
      cli: "claude",
      cwd: "/repo/alpha",
      prompt: "run the tests",
    });
    await runRelayTool("ay_spawn", { cli: "codex" }, { localFetch });
    expect(seen.at(-1)!.body).toEqual({ cli: "codex" });
  });

  it("says when an agent has produced no output yet", async () => {
    const { localFetch } = fakeApi({ "GET /api/read/": () => new Response("") });
    expect(text(await runRelayTool("ay_tail", { agent: "1" }, { localFetch }))).toBe(
      "(no output yet)",
    );
  });

  it("keeps the end of a huge log", async () => {
    const { localFetch } = fakeApi({
      "GET /api/read/": () => new Response(`${"x".repeat(300_000)}END`),
    });
    const out = text(await runRelayTool("ay_tail", { agent: "1" }, { localFetch }));
    expect(out.startsWith("…[earlier output truncated]")).toBe(true);
    expect(out.endsWith("END")).toBe(true);
  });

  it("refuses write tools on a read-only host without touching the API", async () => {
    const { seen, localFetch } = fakeApi();
    for (const tool of ["ay_send", "ay_spawn"]) {
      const r = await runRelayTool(
        tool,
        { agent: "1", message: "hi" },
        { localFetch, readOnly: true },
      );
      expect(r.isError).toBe(true);
      expect(text(r)).toContain("read-only");
    }
    expect(seen).toEqual([]);
    expect(
      (await runRelayTool("ay_ls", {}, { localFetch, readOnly: true })).isError,
    ).toBeUndefined();
  });

  it("validates arguments and reports API failures as tool errors", async () => {
    const { localFetch } = fakeApi({
      "GET /api/status/": () => new Response("no agent matches 'zz'", { status: 404 }),
    });
    expect(text(await runRelayTool("ay_status", {}, { localFetch }))).toBe(
      "missing required argument: agent",
    );
    expect(text(await runRelayTool("ay_status", { agent: 42 }, { localFetch }))).toBe(
      "agent must be a string",
    );
    expect(
      text(
        await runRelayTool("ay_send", { agent: "1", message: "x".repeat(70_000) }, { localFetch }),
      ),
    ).toContain("too long");
    const r = await runRelayTool("ay_status", { agent: "zz" }, { localFetch });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe("ay_status failed (HTTP 404): no agent matches 'zz'");
    expect((await runRelayTool("ay_kill", {}, { localFetch })).isError).toBe(true);
    // A non-object argument list is treated as no arguments.
    expect(text(await runRelayTool("ay_tail", ["1"], { localFetch }))).toBe(
      "missing required argument: agent",
    );
  });

  it("never throws, even when the API itself does", async () => {
    const localFetch: LocalFetch = async () => {
      throw new Error("socket hang up");
    };
    const r = await runRelayTool("ay_ls", {}, { localFetch });
    expect(r).toEqual({
      content: [{ type: "text", text: "ay_ls failed: socket hang up" }],
      isError: true,
    });
    const bad = await runRelayTool(
      "ay_ls",
      {},
      { localFetch: async () => new Response("not json") },
    );
    expect(bad.isError).toBe(true);
    const failing = await runRelayTool(
      "ay_send",
      { agent: "1", message: "m" },
      {
        localFetch: async () => new Response("pid 1: no fifo_file", { status: 409 }),
      },
    );
    expect(text(failing)).toContain("HTTP 409");
    const spawnFail = await runRelayTool(
      "ay_spawn",
      {},
      {
        localFetch: async () => new Response("too many agents", { status: 429 }),
      },
    );
    expect(text(spawnFail)).toContain("HTTP 429");
    const tailFail = await runRelayTool(
      "ay_tail",
      { agent: "1" },
      {
        localFetch: async () => new Response("gone", { status: 404 }),
      },
    );
    expect(tailFail.isError).toBe(true);
    const lsFail = await runRelayTool(
      "ay_ls",
      {},
      { localFetch: async () => new Response("x", { status: 500 }) },
    );
    expect(lsFail.isError).toBe(true);
  });
});

// ---- the device credential file ----

describe("device credential store", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "ay-mcp-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("saves per relay origin with mode 0600 and removes cleanly", () => {
    const file = path.join(dir, "nested", "mcp-device.json");
    expect(loadMcpDevice("https://agent-yes.com", file)).toBeNull();
    const cred = {
      relay: "https://agent-yes.com/",
      token: "ayd_synthetic",
      deviceId: "dev_1",
      name: "laptop",
      createdAt: 1,
    };
    saveMcpDevice(cred, file);
    saveMcpDevice({ ...cred, relay: "http://localhost:8787", token: "ayd_local" }, file);
    expect(loadMcpDevice("https://agent-yes.com/mcp", file)?.token).toBe("ayd_synthetic");
    expect(loadMcpDevice("http://localhost:8787", file)?.token).toBe("ayd_local");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(removeMcpDevice("https://agent-yes.com", file)).toBe(true);
    expect(removeMcpDevice("https://agent-yes.com", file)).toBe(false);
    expect(loadMcpDevice("https://agent-yes.com", file)).toBeNull();
    expect(loadMcpDevice("http://localhost:8787", file)).not.toBeNull();
  });

  it("treats a corrupt or foreign file as empty", () => {
    const file = path.join(dir, "mcp-device.json");
    writeFileSync(file, "{not json");
    expect(loadMcpDevice(undefined, file)).toBeNull();
    writeFileSync(file, "[1,2]");
    expect(loadMcpDevice(undefined, file)).toBeNull();
  });

  it("lives under AGENT_YES_HOME and only accepts http(s) relays", () => {
    const prev = process.env.AGENT_YES_HOME;
    process.env.AGENT_YES_HOME = dir;
    try {
      expect(mcpDevicePath()).toBe(path.join(dir, "mcp-device.json"));
    } finally {
      if (prev === undefined) delete process.env.AGENT_YES_HOME;
      else process.env.AGENT_YES_HOME = prev;
    }
    expect(relayOrigin("https://agent-yes.com/mcp")).toBe("https://agent-yes.com");
    expect(() => relayOrigin("ftp://agent-yes.com")).toThrow(/http/);
  });
});

describe("checkDeviceToken", () => {
  it("tells a revoked token from an unreachable relay", async () => {
    const seen: [string, RequestInit | undefined][] = [];
    const f = (status: number) =>
      (async (url: string, init?: RequestInit) => {
        seen.push([url, init]);
        return new Response("{}", { status });
      }) as unknown as typeof fetch;
    expect(await checkDeviceToken("https://agent-yes.com/", "ayd_x", f(200))).toBe("ok");
    expect(seen[0]![0]).toBe("https://agent-yes.com/api/mcp/device/whoami");
    expect((seen[0]![1]!.headers as Record<string, string>).Authorization).toBe("Bearer ayd_x");
    expect(await checkDeviceToken("https://agent-yes.com", "ayd_x", f(401))).toBe("unauthorized");
    expect(await checkDeviceToken("https://agent-yes.com", "ayd_x", f(503))).toBe("unreachable");
    const down = (async () => {
      throw new Error("ENOTFOUND");
    }) as unknown as typeof fetch;
    expect(await checkDeviceToken("https://agent-yes.com", "ayd_x", down)).toBe("unreachable");
  });
});

// ---- the relay connection, against a fake socket ----

class FakeSocket implements RelaySocket {
  readyState = 0;
  sent: string[] = [];
  private listeners: Record<string, ((ev: any) => void)[]> = {};
  constructor(
    readonly url: string,
    readonly token: string,
    readonly protocol: string,
  ) {}
  send(d: string) {
    this.sent.push(d);
  }
  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", { code, reason });
  }
  addEventListener(type: string, cb: (ev: any) => void) {
    (this.listeners[type] ??= []).push(cb);
  }
  emit(type: string, ev?: unknown) {
    for (const cb of this.listeners[type] ?? []) cb(ev);
  }
  open() {
    this.readyState = 1;
    this.emit("open");
  }
  recv(msg: unknown) {
    this.emit("message", { data: typeof msg === "string" ? msg : JSON.stringify(msg) });
  }
  json() {
    return this.sent.filter((s) => s !== "ping").map((s) => JSON.parse(s));
  }
}

function harness(opts: { whoami?: number; readOnly?: boolean } = {}) {
  const sockets: FakeSocket[] = [];
  const logs: string[] = [];
  const stops: string[] = [];
  const { localFetch, seen } = fakeApi();
  const handle = startMcpRelay({
    relay: "https://agent-yes.com",
    deviceToken: "ayd_synthetic_token",
    localFetch,
    apiToken: "serve-token",
    version: "1.2.3",
    readOnly: opts.readOnly,
    log: (m) => logs.push(m),
    onStopped: (why) => stops.push(why),
    connect: (url, token, protocol) => {
      const s = new FakeSocket(url, token, protocol);
      sockets.push(s);
      return s;
    },
    fetchImpl: (async () =>
      new Response("{}", { status: opts.whoami ?? 200 })) as unknown as typeof fetch,
  });
  return { handle, sockets, logs, stops, seen };
}

describe("startMcpRelay", () => {
  afterEach(() => vi.useRealTimers());

  it("dials the relay path with the device token and the subprotocol, then says hello", async () => {
    const h = harness({ readOnly: true });
    const s = h.sockets[0]!;
    expect(s.url).toBe("wss://agent-yes.com/api/mcp/relay");
    expect(s.token).toBe("ayd_synthetic_token");
    expect(s.protocol).toBe(MCP_RELAY_SUBPROTOCOL);
    s.open();
    expect(s.json()).toEqual([{ t: "hello", v: 1, ver: "1.2.3", readOnly: true }]);
    s.recv({ t: "ready", host: "dev_1", name: "laptop" });
    await expect(h.handle.ready).resolves.toEqual({ host: "dev_1", name: "laptop" });
    h.handle.close();
    expect(s.readyState).toBe(3);
  });

  it("uses ws:// for a plain-http dev relay", () => {
    const sockets: FakeSocket[] = [];
    const handle = startMcpRelay({
      relay: "http://localhost:8787",
      deviceToken: "ayd_x",
      localFetch: fakeApi().localFetch,
      connect: (u, t, p) => {
        const s = new FakeSocket(u, t, p);
        sockets.push(s);
        return s;
      },
    });
    expect(sockets[0]!.url).toBe("ws://localhost:8787/api/mcp/relay");
    handle.close();
  });

  it("answers each call frame from the local API, tagged with its id", async () => {
    const h = harness();
    const s = h.sockets[0]!;
    s.open();
    s.recv({ t: "ready", host: "dev_1", name: "laptop" });
    s.recv({ t: "call", id: "c-1", tool: "ay_send", args: { agent: "1111", message: "continue" } });
    s.recv({ t: "call", id: "c-2", tool: "ay_ls", args: null });
    s.recv("pong");
    s.recv("{not json");
    s.recv({ t: "call", id: 7, tool: "ay_ls" }); // malformed: ignored
    await vi.waitFor(() => expect(s.json().filter((m) => m.t === "result")).toHaveLength(2));
    const results = Object.fromEntries(
      s
        .json()
        .filter((m) => m.t === "result")
        .map((m) => [m.id, m.result]),
    );
    expect(results["c-1"].isError).toBeUndefined();
    expect(JSON.parse(results["c-2"].content[0].text).agents).toHaveLength(1);
    expect(h.seen.map((x) => x.auth)).toEqual(["Bearer serve-token", "Bearer serve-token"]);
    h.handle.close();
  });

  it("keeps the socket alive with pings and reconnects with backoff after a drop", async () => {
    vi.useFakeTimers();
    const h = harness();
    const s = h.sockets[0]!;
    s.open();
    s.recv({ t: "ready", host: "dev_1", name: "laptop" });
    await vi.advanceTimersByTimeAsync(25_000);
    expect(s.sent).toContain("ping");
    s.close(1006, "network");
    expect(h.logs.at(-1)).toContain("retrying in 1s");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.sockets).toHaveLength(2);
    const s2 = h.sockets[1]!;
    s2.open();
    s2.recv({ t: "ready", host: "dev_1", name: "laptop" });
    expect(h.logs.at(-1)).toBe("relay reconnected");
    h.handle.close();
    expect(h.stops).toEqual([]);
  });

  it("stops for good when the device is revoked or replaced", async () => {
    const revoked = harness();
    revoked.sockets[0]!.open();
    revoked.sockets[0]!.recv({ t: "ready", host: "dev_1", name: "laptop" });
    revoked.sockets[0]!.close(RELAY_CLOSE.unauthorized, "device signed out");
    expect(revoked.stops[0]).toContain("ay share mcp login");
    expect(revoked.sockets).toHaveLength(1);

    const replaced = harness();
    replaced.sockets[0]!.open();
    replaced.sockets[0]!.close(RELAY_CLOSE.replaced, "replaced");
    await expect(replaced.handle.ready).rejects.toThrow(/took over/);
    expect(replaced.stops).toHaveLength(1);
  });

  it("tells a refused upgrade (bad token) from a network failure before ready", async () => {
    vi.useFakeTimers();
    const bad = harness({ whoami: 401 });
    bad.sockets[0]!.close(1006, "");
    await expect(bad.handle.ready).rejects.toThrow(/device token/);

    const flaky = harness({ whoami: 503 });
    flaky.sockets[0]!.close(1006, "");
    await vi.advanceTimersByTimeAsync(0);
    expect(flaky.logs.at(-1)).toContain("retrying");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(flaky.sockets).toHaveLength(2);
    flaky.handle.close();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(flaky.sockets).toHaveLength(2);
  });

  it("retries when opening the socket throws", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const logs: string[] = [];
    const handle = startMcpRelay({
      relay: "https://agent-yes.com",
      deviceToken: "ayd_x",
      localFetch: fakeApi().localFetch,
      log: (m) => logs.push(m),
      connect: () => {
        calls++;
        throw new Error("bad url");
      },
    });
    expect(logs[0]).toContain("bad url");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toBe(2);
    handle.close();
  });

  it("logs a revocation when no onStopped is given", () => {
    const logs: string[] = [];
    const sockets: FakeSocket[] = [];
    const handle = startMcpRelay({
      relay: "https://agent-yes.com",
      deviceToken: "ayd_x",
      localFetch: fakeApi().localFetch,
      log: (m) => logs.push(m),
      connect: (u, t, p) => {
        const s = new FakeSocket(u, t, p);
        sockets.push(s);
        return s;
      },
    });
    sockets[0]!.open();
    sockets[0]!.recv({ t: "ready", host: "d", name: "n" });
    sockets[0]!.close(RELAY_CLOSE.unauthorized, "");
    expect(logs.at(-1)).toContain("device token");
    handle.close();
  });
});

describe("relay keepalive", () => {
  afterEach(() => vi.useRealTimers());

  it("redials when the relay goes silent, without waiting for a close event", async () => {
    vi.useFakeTimers();
    const h = harness();
    const s = h.sockets[0]!;
    // A half-open socket: close() never produces a close event.
    s.close = () => {};
    s.open();
    s.recv({ t: "ready", host: "dev_1", name: "laptop" });
    await vi.advanceTimersByTimeAsync(25_000);
    s.recv("pong");
    await vi.advanceTimersByTimeAsync(50_000);
    expect(h.sockets).toHaveLength(1); // pongs kept it alive
    await vi.advanceTimersByTimeAsync(25_000);
    expect(h.logs).toContain("relay stopped answering keepalives; reconnecting");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.sockets).toHaveLength(2);
    // A late close event from the dead socket changes nothing.
    s.emit("close", { code: 1006, reason: "" });
    expect(h.sockets).toHaveLength(2);
    h.handle.close();
  });
});

describe("keepMcpRelay", () => {
  afterEach(() => vi.useRealTimers());

  const cred = (token: string): McpDeviceCredential => ({
    relay: "https://agent-yes.com",
    token,
    deviceId: "dev_1",
    name: "laptop",
    createdAt: 0,
  });

  function fakeStart() {
    const runs: {
      opts: McpRelayOptions;
      ready: (v: { host: string; name: string }) => void;
      closed: boolean;
    }[] = [];
    const start = (opts: McpRelayOptions): McpRelayHandle => {
      let ready!: (v: { host: string; name: string }) => void;
      const run = { opts, ready: (v: { host: string; name: string }) => ready(v), closed: false };
      runs.push(run);
      return {
        ready: new Promise((r) => (ready = r)),
        close: () => {
          run.closed = true;
        },
      };
    };
    return { runs, start };
  }

  it("waits for a login, relays, and waits for a NEW login after a refusal", async () => {
    vi.useFakeTimers();
    let saved: McpDeviceCredential | null = null;
    const logs: string[] = [];
    const ready: string[] = [];
    const { runs, start } = fakeStart();
    const keeper = keepMcpRelay({
      load: () => saved,
      localFetch: fakeApi().localFetch,
      pollMs: 1_000,
      log: (m) => logs.push(m),
      onReady: (i) => ready.push(i.name),
      start,
    });
    expect(runs).toHaveLength(0);
    expect(logs[0]).toContain("not signed in");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(logs).toHaveLength(1); // said once, not on every poll

    saved = cred("ayd_first");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.opts.deviceToken).toBe("ayd_first");
    runs[0]!.ready({ host: "dev_1", name: "laptop" });
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toEqual(["laptop"]);

    // Revoked: never redial with the dead token.
    runs[0]!.opts.onStopped!("relay rejected this machine's device token");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(runs).toHaveLength(1);
    expect(logs.at(-1)).toContain("sign this machine in again");

    saved = cred("ayd_second");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runs).toHaveLength(2);
    expect(runs[1]!.opts.deviceToken).toBe("ayd_second");
    keeper.close();
    expect(runs[1]!.closed).toBe(true);
    saved = cred("ayd_third");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(runs).toHaveLength(2);
  });

  it("keeps waiting when the saved login can't be read", async () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    const { runs, start } = fakeStart();
    const keeper = keepMcpRelay({
      load: () => {
        throw new Error("EACCES");
      },
      localFetch: fakeApi().localFetch,
      log: (m) => logs.push(m),
      start,
    });
    expect(logs[0]).toContain("EACCES");
    expect(runs).toEqual([]);
    keeper.close();
  });
});
