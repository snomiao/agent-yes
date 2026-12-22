// Remote MCP endpoint + relay on agent-yes.com (issue #728).
//
//   POST https://agent-yes.com/mcp            MCP Streamable HTTP (JSON responses),
//                                             OAuth 2.1 bearer → the token's user
//   wss://agent-yes.com/api/mcp/relay         `ay serve --mcp` dials out here with
//                                             its device token → the device's user
//
// Both legs resolve to ONE Durable Object per user (idFromName("user:<id>")),
// so a client only ever reaches its own account's machines: isolation is by
// addressing, not by filtering. The Worker verifies every credential against
// D1 (mcpAuth.ts) BEFORE touching the DO; the DO trusts the x-ay-* headers
// because only this Worker can reach it, and it rebuilds them from verified
// grants (never forwards a client's headers).
//
// Cost control: the relay is a long-lived socket per machine, so it is gated on
// a device token that only a Google-signed-in account can mint. Host sockets are
// hibernatable (keepalive pings are answered by the runtime without waking the
// DO), and initialize / tools/list are answered in the Worker without the DO.

import { authOrigin } from "./auth";
import {
  CORS,
  bearer,
  mcpAuthRoute,
  resourceMetadataUrl,
  sessionUser,
  verifyAccessToken,
  verifyDeviceToken,
} from "./mcpAuth";
import type { AuthEnv } from "./auth";
import {
  HostHub,
  handleMcpBody,
  needsHosts,
  parseHello,
  scopesFromHeader,
  type AuditEntry,
  type HostSlot,
} from "./mcpRouting";
import {
  MCP_ENDPOINT_PATH,
  MCP_RELAY_PATH,
  MCP_RELAY_SUBPROTOCOL,
  MCP_SCOPES,
  RELAY_CLOSE,
} from "../../../ts/mcpTools";

export interface McpEnv extends AuthEnv {
  MCP_RELAY?: DurableObjectNamespace;
}

/** serverInfo.version of the relay (the relay protocol, not the ay CLI). */
export const RELAY_VERSION = "1.0.0";
/** Largest JSON-RPC body /mcp accepts. */
const MAX_BODY = 1024 * 1024;
/** Machines one account may have connected at once. */
export const MAX_HOSTS = 8;
/** Audit entries kept per account. */
const AUDIT_KEEP = 100;
const INTERNAL = "https://mcp-relay.internal";

const isMcpPath = (p: string) =>
  p === MCP_ENDPOINT_PATH ||
  p === MCP_RELAY_PATH ||
  p === "/auth/device" ||
  p === "/auth/mcp" ||
  p.startsWith("/oauth/") ||
  p.startsWith("/.well-known/oauth-") ||
  p.startsWith("/api/mcp/");

function relayStub(env: McpEnv, userId: string) {
  if (!env.MCP_RELAY) throw new Error("MCP relay is not configured");
  return env.MCP_RELAY.get(env.MCP_RELAY.idFromName(`user:${userId}`));
}

/**
 * Every MCP / OAuth / device-login route, or null for any other path.
 * Only the canonical origin serves them: exposure subdomains and the
 * signaling host never do.
 */
export async function mcpRoute(req: Request, env: McpEnv): Promise<Response | null> {
  const url = new URL(req.url);
  const p = url.pathname;
  if (!isMcpPath(p)) return null;
  let origin: string;
  try {
    origin = authOrigin(env);
  } catch {
    return new Response("Remote MCP is not configured", { status: 503 });
  }
  if (url.origin !== origin) return new Response("Not found", { status: 404 });

  if (p === MCP_ENDPOINT_PATH) return mcpEndpoint(req, env, origin);
  if (p === MCP_RELAY_PATH) return relayUpgrade(req, env);
  if (p === "/api/mcp/status") return accountStatus(req, env);
  const res = await mcpAuthRoute(req, env, url, origin, {
    onDeviceRevoked: async (userId, deviceId) => {
      try {
        await relayStub(env, userId).fetch(`${INTERNAL}/_revoke`, {
          method: "POST",
          headers: { "x-ay-device": deviceId },
        });
      } catch {
        /* no live socket, or the DO is unreachable: the token is gone either way */
      }
    },
  });
  return res ?? new Response("Not found", { status: 404 });
}

function unauthorized(origin: string, hadToken: boolean): Response {
  const challenge =
    `Bearer resource_metadata="${resourceMetadataUrl(origin)}", scope="${MCP_SCOPES.join(" ")}"` +
    (hadToken
      ? `, error="invalid_token", error_description="The access token is invalid or expired"`
      : "");
  return Response.json(
    {
      error: hadToken ? "invalid_token" : "unauthorized",
      error_description: "Sign in through OAuth to use this MCP server.",
    },
    {
      status: 401,
      headers: { ...CORS, "WWW-Authenticate": challenge, "Cache-Control": "no-store" },
    },
  );
}

async function readCapped(req: Request): Promise<string | null> {
  if (Number(req.headers.get("Content-Length") ?? 0) > MAX_BODY) return null;
  const text = await req.text();
  return text.length > MAX_BODY ? null : text;
}

async function mcpEndpoint(req: Request, env: McpEnv, origin: string): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const tok = bearer(req);
  let grant: Awaited<ReturnType<typeof verifyAccessToken>>;
  try {
    grant = await verifyAccessToken(env, tok);
  } catch {
    return new Response("Temporarily unavailable", { status: 503, headers: CORS });
  }
  if (!grant) return unauthorized(origin, req.headers.has("Authorization"));
  // No server-initiated SSE stream and no sessions: POST is the whole transport.
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { ...CORS, Allow: "POST" } });
  }
  const headers = { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" };
  const text = await readCapped(req);
  if (text === null) {
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Request too large" },
      }),
      { status: 413, headers },
    );
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }),
      { status: 400, headers },
    );
  }

  let out: unknown | null;
  if (!needsHosts(body)) {
    // initialize / tools/list / ping: no machine involved, so no DO either.
    out = await handleMcpBody(body, {
      scopes: grant.scopes,
      hosts: () => [],
      call: async () => {
        throw new Error("unreachable");
      },
      serverVersion: RELAY_VERSION,
    });
  } else {
    let res: Response;
    try {
      res = await relayStub(env, grant.userId).fetch(`${INTERNAL}/_rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-ay-scope": grant.scopes.join(" "),
          "x-ay-client": grant.clientId,
        },
        body: text,
      });
    } catch {
      return new Response("Temporarily unavailable", { status: 503, headers: CORS });
    }
    if (res.status === 202) return new Response(null, { status: 202, headers: CORS });
    return new Response(res.body, { status: res.status, headers });
  }
  return out === null
    ? new Response(null, { status: 202, headers: CORS })
    : new Response(JSON.stringify(out), { headers });
}

async function relayUpgrade(req: Request, env: McpEnv): Promise<Response> {
  if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("expected websocket", { status: 426 });
  }
  let dev: Awaited<ReturnType<typeof verifyDeviceToken>>;
  try {
    dev = await verifyDeviceToken(env, bearer(req));
  } catch {
    return new Response("Temporarily unavailable", { status: 503 });
  }
  // Strict gate: no device token from a signed-in account, no socket.
  if (!dev) return new Response("Unauthorized: run `ay share mcp login`", { status: 401 });
  const offered = (req.headers.get("Sec-WebSocket-Protocol") ?? "").split(",").map((s) => s.trim());
  if (!offered.includes(MCP_RELAY_SUBPROTOCOL))
    return new Response("bad subprotocol", { status: 400 });
  return relayStub(env, dev.userId).fetch(`${INTERNAL}/_host`, {
    headers: {
      Upgrade: "websocket",
      "x-ay-device": dev.deviceId,
      "x-ay-device-name": encodeURIComponent(dev.name),
    },
  });
}

/** The signed-in owner's connected machines and recent tool calls. */
async function accountStatus(req: Request, env: McpEnv): Promise<Response> {
  if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
  const user = await sessionUser(req, env);
  if (!user) return Response.json({ error: "unauthorized" }, { status: 401 });
  try {
    const res = await relayStub(env, user.id).fetch(`${INTERNAL}/_status`);
    return new Response(res.body, {
      status: res.status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch {
    return Response.json({ error: "temporarily_unavailable" }, { status: 503 });
  }
}

// ---- the per-user Durable Object ----

interface Attach {
  cid: string;
  device: string;
  name: string;
  at: number;
  hello: { ver?: string; readOnly: boolean } | null;
  /** Superseded by a newer connection of the same device; ignored from then on. */
  retired?: boolean;
}

/** The DurableObjectState surface McpRelay uses (a test seam). */
export interface RelayState {
  acceptWebSocket(ws: WebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): WebSocket[];
  setWebSocketAutoResponse?(pair: unknown): void;
  storage: {
    get<T>(key: string): Promise<T | undefined>;
    put(key: string, value: unknown): Promise<void>;
  };
}

const attachOf = (ws: WebSocket) => ws.deserializeAttachment() as Attach | null;

export class McpRelay {
  private hub: HostHub<WebSocket>;

  constructor(private state: RelayState) {
    // Keepalive pings are answered by the runtime itself, so an idle host
    // socket never wakes (or bills) the DO.
    if (typeof WebSocketRequestResponsePair !== "undefined") {
      this.state.setWebSocketAutoResponse?.(new WebSocketRequestResponsePair("ping", "pong"));
    }
    this.hub = new HostHub(() => this.slots());
  }

  private slots(): HostSlot<WebSocket>[] {
    const out: HostSlot<WebSocket>[] = [];
    for (const sock of this.state.getWebSockets()) {
      const a = attachOf(sock);
      if (!a || a.retired) continue;
      out.push({
        sock,
        cid: a.cid,
        info: a.hello
          ? {
              id: a.device,
              name: a.name,
              ver: a.hello.ver,
              readOnly: a.hello.readOnly,
              connectedAt: a.at,
            }
          : null,
      });
    }
    return out;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    switch (url.pathname) {
      case "/_host": {
        if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
          return new Response("expected websocket", { status: 426 });
        }
        const device = req.headers.get("x-ay-device") ?? "";
        if (!device) return new Response("missing device", { status: 400 });
        if (this.slots().filter((s) => s.info?.id !== device).length >= MAX_HOSTS) {
          return new Response(`at most ${MAX_HOSTS} machines per account`, { status: 503 });
        }
        const { 0: client, 1: server } = new WebSocketPair();
        this.attachHost(
          server,
          device,
          decodeURIComponent(req.headers.get("x-ay-device-name") ?? ""),
        );
        return new Response(null, {
          status: 101,
          webSocket: client,
          headers: { "Sec-WebSocket-Protocol": MCP_RELAY_SUBPROTOCOL },
        });
      }
      case "/_rpc":
        return this.rpc(req);
      case "/_revoke": {
        const device = req.headers.get("x-ay-device") ?? "";
        for (const ws of this.state.getWebSockets(`d:${device}`)) {
          const a = attachOf(ws);
          if (a) this.hub.onClose(a.cid);
          try {
            ws.close(RELAY_CLOSE.unauthorized, "device signed out");
          } catch {
            /* already closed */
          }
        }
        return new Response(null, { status: 204 });
      }
      case "/_status":
        return Response.json({
          hosts: this.hub.hosts(),
          audit: (await this.state.storage.get<AuditEntry[]>("audit")) ?? [],
        });
    }
    return new Response("not found", { status: 404 });
  }

  /** Take a host socket. A device has one live connection: a newer one wins. */
  attachHost(server: WebSocket, device: string, name: string): void {
    for (const old of this.state.getWebSockets(`d:${device}`)) {
      const a = attachOf(old);
      if (a && !a.retired) {
        old.serializeAttachment({ ...a, retired: true } satisfies Attach);
        this.hub.onClose(a.cid);
      }
      try {
        old.close(RELAY_CLOSE.replaced, "replaced by a newer connection");
      } catch {
        /* already closed */
      }
    }
    this.state.acceptWebSocket(server, [`d:${device}`]);
    server.serializeAttachment({
      cid: crypto.randomUUID(),
      device,
      name: name.slice(0, 64) || "machine",
      at: Date.now(),
      hello: null,
    } satisfies Attach);
  }

  async webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer): Promise<void> {
    const a = attachOf(ws);
    if (!a || a.retired || typeof msg !== "string") return;
    if (msg === "ping") return void ws.send("pong"); // auto-response fallback
    if (!a.hello) {
      const hello = parseHello(msg);
      if (!hello) return ws.close(1008, "expected hello");
      ws.serializeAttachment({ ...a, hello } satisfies Attach);
      ws.send(JSON.stringify({ t: "ready", host: a.device, name: a.name }));
      return;
    }
    let m: { t?: unknown; id?: unknown; result?: unknown };
    try {
      m = JSON.parse(msg);
    } catch {
      return;
    }
    if (m?.t === "result") this.hub.onResult(a.cid, m);
  }

  webSocketClose(ws: WebSocket): void {
    const a = attachOf(ws);
    if (a) this.hub.onClose(a.cid);
  }

  webSocketError(ws: WebSocket): void {
    this.webSocketClose(ws);
  }

  private async rpc(req: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return Response.json(
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
        { status: 400 },
      );
    }
    const client = req.headers.get("x-ay-client") ?? "";
    const audits: AuditEntry[] = [];
    const out = await handleMcpBody(body, {
      scopes: scopesFromHeader(req.headers.get("x-ay-scope")),
      hosts: () => this.hub.hosts(),
      call: (host, tool, args) => this.hub.call(host, tool, args),
      serverVersion: RELAY_VERSION,
      audit: (e) => audits.push({ at: Date.now(), client, ...e }),
    });
    if (audits.length) {
      const prev = (await this.state.storage.get<AuditEntry[]>("audit")) ?? [];
      await this.state.storage.put("audit", [...prev, ...audits].slice(-AUDIT_KEEP));
    }
    return out === null ? new Response(null, { status: 202 }) : Response.json(out);
  }
}
