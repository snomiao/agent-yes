// The pure core of the remote MCP relay (issue #728): the JSON-RPC handler
// behind https://agent-yes.com/mcp and the hub that forwards tool calls to a
// user's connected `ay serve --mcp` hosts. No Workers APIs here, so the whole
// protocol is unit-testable; mcpRelay.ts is the thin Durable Object glue.

import {
  MCP_SCOPES,
  findTool,
  listedTools,
  sanitizeResult,
  textResult,
  type McpScope,
  type McpToolResult,
} from "../../../ts/mcpTools";

/** MCP protocol revisions this server speaks, newest first. */
export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export interface HostInfo {
  /** Device id (from `ay share mcp login`). */
  id: string;
  /** Device name the owner approved. */
  name: string;
  ver?: string;
  readOnly: boolean;
  connectedAt: number;
}

export interface AuditEntry {
  at: number;
  tool: string;
  host: string;
  client: string;
  ok: boolean;
}

export interface RpcContext {
  scopes: readonly McpScope[];
  /** The user's ready hosts. Only consulted by tools/call. */
  hosts(): HostInfo[];
  call(hostId: string, tool: string, args: Record<string, unknown>): Promise<McpToolResult>;
  serverVersion: string;
  audit?(e: { tool: string; host: string; ok: boolean }): void;
}

type Json = Record<string, unknown>;
type RpcId = string | number | null;

const rpcResult = (id: RpcId, result: unknown) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: RpcId, code: number, message: string) => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});

export const INSTRUCTIONS =
  "These tools operate agent-yes (ay) agents on the user's own machines: the ones " +
  "signed in with `ay share mcp login` and running `ay serve --mcp`. Start with ay_ls to " +
  "see machines and agents, read with ay_status / ay_tail, and act with ay_send / " +
  "ay_spawn. When several machines are connected, pass `host`.";

const NO_HOST =
  "No machine is connected. On the machine whose agents you want to reach, run " +
  "`ay share mcp login` once, then keep `ay serve --mcp` running.";

/** True when any message in the body needs a live host (only tools/call does). */
export function needsHosts(body: unknown): boolean {
  const msgs = Array.isArray(body) ? body : [body];
  return msgs.some((m) => m && typeof m === "object" && (m as Json).method === "tools/call");
}

/**
 * Answer one JSON-RPC body (a message or a batch). Returns the response body,
 * or null when nothing needs an answer (notifications/responses only), which
 * the HTTP layer turns into 202 Accepted.
 */
/** Most messages one batch may carry (each tools/call runs on a real machine). */
export const MAX_BATCH = 16;

export async function handleMcpBody(body: unknown, ctx: RpcContext): Promise<unknown | null> {
  if (Array.isArray(body)) {
    if (!body.length) return rpcError(null, -32600, "Empty batch");
    if (body.length > MAX_BATCH)
      return rpcError(null, -32600, `Batch too large (max ${MAX_BATCH})`);
    const out = (await Promise.all(body.map((m) => handleOne(m, ctx)))).filter((r) => r !== null);
    return out.length ? out : null;
  }
  return handleOne(body, ctx);
}

async function handleOne(msg: unknown, ctx: RpcContext): Promise<unknown | null> {
  if (!msg || typeof msg !== "object" || (msg as Json).jsonrpc !== "2.0") {
    return rpcError(null, -32600, "Invalid Request");
  }
  const m = msg as Json;
  const hasId = "id" in m && (typeof m.id === "string" || typeof m.id === "number");
  // A response (result/error) from the client, or a notification: no reply.
  if (typeof m.method !== "string") return hasId ? null : rpcError(null, -32600, "Invalid Request");
  if (!hasId) return null;
  const id = m.id as RpcId;
  const params = (m.params && typeof m.params === "object" ? m.params : {}) as Json;

  switch (m.method) {
    case "initialize": {
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "agent-yes", title: "agent-yes", version: ctx.serverVersion },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: listedTools(ctx.scopes) });
    case "resources/list":
      return rpcResult(id, { resources: [] });
    case "resources/templates/list":
      return rpcResult(id, { resourceTemplates: [] });
    case "prompts/list":
      return rpcResult(id, { prompts: [] });
    case "tools/call": {
      const tool = findTool(params.name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${String(params.name)}`);
      return rpcResult(id, await callTool(tool.name, tool.scope, params.arguments, ctx));
    }
  }
  return rpcError(id, -32601, `Method not found: ${m.method}`);
}

/** Find a host by id or (case-insensitive) name. */
/**
 * The hosts `want` names: an exact id wins; otherwise every host whose name
 * matches (case-insensitive). More than one match is ambiguous and must be
 * refused, never resolved silently — a write meant for one machine must not
 * land on another that happens to share its name.
 */
export function matchHosts(hosts: HostInfo[], want: string): HostInfo[] {
  const byId = hosts.find((h) => h.id === want);
  if (byId) return [byId];
  const w = want.trim().toLowerCase();
  return hosts.filter((h) => h.name.toLowerCase() === w);
}

const hostList = (hosts: HostInfo[]) => hosts.map((h) => `${h.name} (${h.id})`).join(", ");

async function callTool(
  name: string,
  scope: McpScope,
  rawArgs: unknown,
  ctx: RpcContext,
): Promise<McpToolResult> {
  if (!ctx.scopes.includes(scope)) {
    return textResult(
      `${name} needs the ${scope} permission, which this connection was not given. ` +
        `Reconnect the MCP client and allow it.`,
      true,
    );
  }
  const args: Json =
    rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? { ...(rawArgs as Json) }
      : {};
  const want = typeof args.host === "string" && args.host.trim() ? args.host : undefined;
  delete args.host;

  const hosts = ctx.hosts();
  if (!hosts.length) return textResult(NO_HOST, true);
  let targets: HostInfo[];
  if (want) {
    const found = matchHosts(hosts, want);
    if (!found.length)
      return textResult(`No connected machine "${want}". Connected: ${hostList(hosts)}`, true);
    if (found.length > 1)
      return textResult(
        `Several connected machines are named "${want}": ${hostList(found)}. Pass the id as "host".`,
        true,
      );
    targets = found;
  } else if (hosts.length === 1 || name === "ay_ls") {
    targets = hosts; // ay_ls lists across every connected machine
  } else {
    return textResult(
      `${hosts.length} machines are connected: ${hostList(hosts)}. Pass "host" to pick one.`,
      true,
    );
  }

  const results = await Promise.all(
    targets.map(async (h) => {
      let r: McpToolResult;
      try {
        r = sanitizeResult(await ctx.call(h.id, name, args));
      } catch (e) {
        r = textResult(`${h.name}: ${(e as Error).message}`, true);
      }
      ctx.audit?.({ tool: name, host: h.name, ok: !r.isError });
      return { h, r };
    }),
  );
  if (name !== "ay_ls") return results[0]!.r;

  // ay_ls: one JSON document across machines, so a model sees where each agent is.
  const out = results.map(({ h, r }) => {
    const text = r.content.map((c) => c.text).join("\n");
    if (r.isError) return { host: h.name, id: h.id, error: text };
    try {
      return { host: h.name, id: h.id, ...(JSON.parse(text) as Json) };
    } catch {
      return { host: h.name, id: h.id, output: text };
    }
  });
  const allFailed = results.every(({ r }) => r.isError);
  return textResult(JSON.stringify({ hosts: out }, null, 2), allFailed);
}

// ---- host hub: the per-user set of relay sockets ----

export interface HubSocket {
  send(data: string): void;
  close(code: number, reason: string): void;
}

/** What the hub needs to know about each live socket (the DO keeps it in the
 *  hibernation attachment, so it survives an eviction). */
export interface HostSlot<S extends HubSocket> {
  sock: S;
  /** Unique per connection: a reconnect of the same device gets a new one. */
  cid: string;
  /** Null until the host's hello arrived. */
  info: HostInfo | null;
}

/** Per-tool deadline for a host to answer. */
export function callTimeoutMs(tool: string): number {
  return tool === "ay_spawn" ? 120_000 : tool === "ay_send" ? 60_000 : 30_000;
}

interface Pending {
  cid: string;
  resolve(r: McpToolResult): void;
  timer: ReturnType<typeof setTimeout>;
}

export class HostHub<S extends HubSocket> {
  private pending = new Map<string, Pending>();

  constructor(
    private slots: () => HostSlot<S>[],
    private uuid: () => string = () => crypto.randomUUID(),
    private timeoutMs: (tool: string) => number = callTimeoutMs,
  ) {}

  hosts(): HostInfo[] {
    return this.slots()
      .map((s) => s.info)
      .filter((i): i is HostInfo => i !== null)
      .sort((a, b) => a.connectedAt - b.connectedAt);
  }

  call(hostId: string, tool: string, args: Record<string, unknown>): Promise<McpToolResult> {
    const slot = this.slots().find((s) => s.info?.id === hostId);
    if (!slot?.info) return Promise.resolve(textResult("that machine just disconnected", true));
    const name = slot.info.name;
    const id = this.uuid();
    return new Promise<McpToolResult>((resolve) => {
      const ms = this.timeoutMs(tool);
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(textResult(`${name} did not answer within ${ms / 1000}s`, true));
      }, ms);
      this.pending.set(id, { cid: slot.cid, resolve, timer });
      try {
        slot.sock.send(JSON.stringify({ t: "call", id, tool, args }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(textResult(`${name} is unreachable`, true));
      }
    });
  }

  /** A `result` frame on connection `cid`. Ignores ids it did not send there. */
  onResult(cid: string, msg: { id?: unknown; result?: unknown }): void {
    if (typeof msg.id !== "string") return;
    const p = this.pending.get(msg.id);
    if (!p || p.cid !== cid) return;
    clearTimeout(p.timer);
    this.pending.delete(msg.id);
    p.resolve(sanitizeResult(msg.result));
  }

  /** Connection `cid` closed: fail its in-flight calls now instead of timing out. */
  onClose(cid: string): void {
    for (const [id, p] of this.pending) {
      if (p.cid !== cid) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.resolve(textResult("the machine disconnected before answering", true));
    }
  }

  get inFlight(): number {
    return this.pending.size;
  }
}

/** Parse a host hello into the version/readOnly it reports (else null). */
export function parseHello(raw: string): { ver?: string; readOnly: boolean } | null {
  let m: Json;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!m || m.t !== "hello" || m.v !== 1) return null;
  const ver = typeof m.ver === "string" ? m.ver.slice(0, 32) : undefined;
  return { ver, readOnly: m.readOnly === true };
}

/** Scope string → scopes, defaulting to read-only on anything unexpected. */
export function scopesFromHeader(raw: string | null): McpScope[] {
  const s = (raw ?? "")
    .split(" ")
    .filter((x): x is McpScope => (MCP_SCOPES as readonly string[]).includes(x));
  return s.length ? s : ["ay:read"];
}
