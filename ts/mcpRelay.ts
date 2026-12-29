// `ay serve --mcp` — the local half of the remote MCP relay (issue #728).
//
// The daemon dials OUT to wss://agent-yes.com/api/mcp/relay with its device
// token (minted by `ay share mcp login`, which needs a Google-signed-in account) and
// keeps that one socket open. Cloud agents call https://agent-yes.com/mcp with
// an OAuth token for the same account; the edge forwards each tool call down
// this socket, and we answer it from the local serve API — in-process, through
// the same `apiFetch` handler the HTTP listener and the WebRTC bridge use, so
// there is exactly one API surface and one auth check. No port is opened.
//
// See lab/ui/cf/mcpRelay.ts for the edge and ts/mcpTools.ts for the protocol.

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  MAX_RESULT_CHARS,
  MCP_RELAY_PATH,
  MCP_RELAY_SUBPROTOCOL,
  RELAY_CLOSE,
  findTool,
  textResult,
  type McpToolResult,
  type RelayCall,
  type RelayHello,
} from "./mcpTools.ts";
import { ownFetch } from "./ownFetch.ts";

export const DEFAULT_MCP_RELAY = "https://agent-yes.com";
const PING_MS = 25_000;
/** No frame (not even a pong) for this long: the socket is half-open; redial. */
const SILENT_MS = Math.round(PING_MS * 2.5);
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;

/** The in-process serve API (ts/serve.ts `apiFetch`). */
export type LocalFetch = (req: Request) => Promise<Response>;

// ---- device credential (written by `ay share mcp login`) ----

export interface McpDeviceCredential {
  /** Relay origin this token belongs to, e.g. https://agent-yes.com */
  relay: string;
  /** Opaque device token (secret). */
  token: string;
  deviceId: string;
  /** Device name shown to MCP clients (ay_ls `host`). */
  name: string;
  /** Account the device was approved by, for `ay share mcp status`. */
  email?: string;
  createdAt: number;
}

export function mcpDevicePath(): string {
  const home = process.env.AGENT_YES_HOME ?? path.join(homedir(), ".agent-yes");
  return path.join(home, "mcp-device.json");
}

/** Normalize a relay URL to its origin (the credential-file key). */
export function relayOrigin(relay: string): string {
  const u = new URL(relay);
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new Error(`relay must be an http(s) URL: ${relay}`);
  }
  return u.origin;
}

function readAll(file: string): Record<string, McpDeviceCredential> {
  try {
    const all = JSON.parse(readFileSync(file, "utf8"));
    return all && typeof all === "object" && !Array.isArray(all) ? all : {};
  } catch {
    return {};
  }
}

export function loadMcpDevice(
  relay = DEFAULT_MCP_RELAY,
  file = mcpDevicePath(),
): McpDeviceCredential | null {
  const rec = readAll(file)[relayOrigin(relay)];
  return rec && typeof rec.token === "string" && rec.token ? rec : null;
}

function writeAll(file: string, all: Record<string, McpDeviceCredential>): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function saveMcpDevice(cred: McpDeviceCredential, file = mcpDevicePath()): void {
  const all = readAll(file);
  all[relayOrigin(cred.relay)] = cred;
  writeAll(file, all);
}

export function removeMcpDevice(relay = DEFAULT_MCP_RELAY, file = mcpDevicePath()): boolean {
  const all = readAll(file);
  const key = relayOrigin(relay);
  if (!(key in all)) return false;
  delete all[key];
  writeAll(file, all);
  return true;
}

// ---- tool execution against the local serve API ----

class ArgError extends Error {}

function str(args: Record<string, unknown>, key: string, max: number, required = false) {
  const v = args[key];
  if (v === undefined || v === null || v === "") {
    if (required) throw new ArgError(`missing required argument: ${key}`);
    return undefined;
  }
  if (typeof v !== "string") throw new ArgError(`${key} must be a string`);
  if (v.length > max) throw new ArgError(`${key} is too long (max ${max})`);
  return v;
}

function clipTail(text: string): string {
  return text.length > MAX_RESULT_CHARS
    ? `…[earlier output truncated]\n${text.slice(-MAX_RESULT_CHARS)}`
    : text;
}

const json = (v: unknown) => JSON.stringify(v, null, 2);
const iso = (ms: unknown) =>
  typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;

/** What a cloud agent sees per agent: identity and state, never local file paths. */
export function summarizeAgent(r: Record<string, unknown>) {
  return {
    agent: (typeof r.agent_id === "string" && r.agent_id) || String(r.pid),
    pid: r.pid,
    cli: r.cli,
    state: r.status,
    title: r.title ?? null,
    cwd: r.workdir ?? r.cwd,
    question: r.question ?? null,
    started_at: iso(r.started_at),
    last_active_at: iso(r.last_active_at),
  };
}

export interface RunToolOptions {
  localFetch: LocalFetch;
  /** The serve token; apiFetch authorizes in-process calls with it. */
  apiToken?: string;
  /** Refuse write tools on this host (`ay serve --mcp-read-only`). */
  readOnly?: boolean;
}

/** Run one relayed tool call against the local serve API. Never throws. */
export async function runRelayTool(
  name: string,
  rawArgs: unknown,
  opts: RunToolOptions,
): Promise<McpToolResult> {
  const tool = findTool(name);
  if (!tool) return textResult(`unknown tool: ${name}`, true);
  if (tool.scope === "ay:write" && opts.readOnly) {
    return textResult(
      `${name} is disabled: this machine shares its agents read-only (ay serve --mcp-read-only)`,
      true,
    );
  }
  const args =
    rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : {};

  const api = async (method: string, p: string, body?: unknown) => {
    const headers: Record<string, string> = {};
    if (opts.apiToken) headers.authorization = `Bearer ${opts.apiToken}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await opts.localFetch(
      new Request(`http://ay-mcp.invalid${p}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { ok: res.ok, status: res.status, text: await res.text() };
  };
  const failed = (r: { status: number; text: string }) =>
    textResult(`${name} failed (HTTP ${r.status}): ${r.text.slice(0, 2000)}`, true);

  try {
    switch (name) {
      case "ay_ls": {
        const q = new URLSearchParams();
        if (args.all === true) q.set("all", "1");
        const keyword = str(args, "keyword", 200);
        if (keyword) q.set("keyword", keyword);
        const qs = q.toString();
        const r = await api("GET", `/api/ls${qs ? `?${qs}` : ""}`);
        if (!r.ok) return failed(r);
        const rows = JSON.parse(r.text) as Record<string, unknown>[];
        return textResult(json({ agents: rows.map(summarizeAgent) }));
      }
      case "ay_status": {
        const agent = str(args, "agent", 200, true)!;
        const r = await api("GET", `/api/status/${encodeURIComponent(agent)}`);
        if (!r.ok) return failed(r);
        const { log_file: _log, ...snap } = JSON.parse(r.text) as Record<string, unknown>;
        return textResult(json(snap));
      }
      case "ay_tail": {
        const agent = str(args, "agent", 200, true)!;
        const n = typeof args.lines === "number" ? Math.trunc(args.lines) : 80;
        const lines = Math.min(500, Math.max(1, Number.isFinite(n) ? n : 80));
        const r = await api("GET", `/api/read/${encodeURIComponent(agent)}?mode=tail&n=${lines}`);
        if (!r.ok) return failed(r);
        return textResult(clipTail(r.text) || "(no output yet)");
      }
      case "ay_send": {
        const agent = str(args, "agent", 200, true)!;
        const message = str(args, "message", 65536, true)!;
        const r = await api("POST", "/api/send", { keyword: agent, msg: message });
        if (!r.ok) return failed(r);
        return textResult(r.text);
      }
      case "ay_spawn": {
        const body: Record<string, string> = { cli: str(args, "cli", 64) ?? "claude" };
        const cwd = str(args, "cwd", 1024);
        const prompt = str(args, "prompt", 65536);
        if (cwd) body.cwd = cwd;
        if (prompt) body.prompt = prompt;
        const r = await api("POST", "/api/spawn", body);
        if (!r.ok) return failed(r);
        return textResult(r.text);
      }
      default:
        return textResult(`unknown tool: ${name}`, true);
    }
  } catch (e) {
    if (e instanceof ArgError) return textResult(e.message, true);
    return textResult(`${name} failed: ${(e as Error).message}`, true);
  }
}

// ---- the relay connection ----

/** The subset of the browser WebSocket API the relay uses (a test seam). */
export interface RelaySocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", cb: () => void): void;
  addEventListener(type: "message", cb: (ev: { data: unknown }) => void): void;
  addEventListener(type: "close", cb: (ev: { code: number; reason: string }) => void): void;
  addEventListener(type: "error", cb: () => void): void;
}
export type RelayConnect = (url: string, token: string, protocol: string) => RelaySocket;

/** Bun's WebSocket takes request headers; the token rides `Authorization`,
 *  never the URL (which ends up in request logs). */
const bunConnect: RelayConnect = (url, token, protocol) =>
  new (WebSocket as unknown as new (u: string, o: unknown) => RelaySocket)(url, {
    protocols: [protocol],
    headers: { Authorization: `Bearer ${token}` },
  });

export interface McpRelayOptions extends RunToolOptions {
  relay?: string;
  deviceToken: string;
  /** The daemon's agent-yes version, reported to the edge. */
  version?: string;
  log?: (msg: string) => void;
  /** The relay stopped for good (device revoked, or replaced by another
   *  daemon). Without it, the reason goes to `log`. */
  onStopped?: (why: string) => void;
  /** Test seam: open the socket. Defaults to Bun's WebSocket. */
  connect?: RelayConnect;
  /** Test seam: confirm the device token over HTTPS. Defaults to ownFetch. */
  fetchImpl?: typeof ownFetch;
}

export interface McpRelayHandle {
  /** Resolves on the first `ready`; rejects if the relay refuses this device. */
  ready: Promise<{ host: string; name: string }>;
  close(): void;
}

/**
 * Check a device token against the relay (`GET /api/mcp/device/whoami`).
 * The WebSocket API cannot see an upgrade's HTTP status, so this is how a
 * rejected (revoked / unknown) token is told apart from a network failure.
 * Returns "ok", "unauthorized", or "unreachable".
 */
export async function checkDeviceToken(
  relay: string,
  token: string,
  fetchImpl: typeof ownFetch = ownFetch,
): Promise<"ok" | "unauthorized" | "unreachable"> {
  try {
    const res = await fetchImpl(`${relayOrigin(relay)}/api/mcp/device/whoami`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 401 || res.status === 403) return "unauthorized";
    return res.ok ? "ok" : "unreachable";
  } catch {
    return "unreachable";
  }
}

const LOGIN_HINT = "run `ay share mcp login` to sign this machine in again";

export function startMcpRelay(opts: McpRelayOptions): McpRelayHandle {
  const origin = relayOrigin(opts.relay ?? DEFAULT_MCP_RELAY);
  const u = new URL(origin);
  const url = `${u.protocol === "http:" ? "ws:" : "wss:"}//${u.host}${MCP_RELAY_PATH}`;
  const connect = opts.connect ?? bunConnect;
  const log = opts.log ?? (() => {});
  const fetchImpl = opts.fetchImpl ?? ownFetch;

  let stopped = false;
  let sock: RelaySocket | null = null;
  let everReady = false;
  let backoff = RECONNECT_MIN_MS;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveReady!: (v: { host: string; name: string }) => void;
  let rejectReady!: (e: Error) => void;
  const ready = new Promise<{ host: string; name: string }>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });
  ready.catch(() => {}); // the caller may never await it

  const giveUp = (why: string) => {
    stopped = true;
    if (!everReady) rejectReady(new Error(why));
    if (opts.onStopped) opts.onStopped(why);
    else log(why);
  };

  const scheduleRetry = () => {
    if (stopped) return;
    log(`relay connection lost, retrying in ${Math.round(backoff / 1000)}s…`);
    retryTimer = setTimeout(open, backoff);
    backoff = Math.min(backoff * 2, RECONNECT_MAX_MS);
  };

  const handleCall = async (ws: RelaySocket, call: RelayCall) => {
    const result = await runRelayTool(call.tool, call.args, opts);
    if (ws.readyState === 1) ws.send(JSON.stringify({ t: "result", id: call.id, result }));
  };

  function open() {
    retryTimer = null;
    if (stopped) return;
    let ws: RelaySocket;
    try {
      ws = connect(url, opts.deviceToken, MCP_RELAY_SUBPROTOCOL);
    } catch (e) {
      log(`relay connect failed: ${(e as Error).message}`);
      return scheduleRetry();
    }
    sock = ws;
    let ping: ReturnType<typeof setInterval> | null = null;
    let wasReady = false;
    let lastHeard = Date.now();
    // Detach this socket exactly once, whichever comes first: its close event,
    // or the keepalive deciding it is dead (a half-open TCP socket may not
    // deliver a close event for minutes).
    let done = false;
    const finish = () => {
      if (done) return false;
      done = true;
      if (ping) clearInterval(ping);
      if (sock === ws) sock = null;
      return true;
    };

    ws.addEventListener("open", () => {
      const hello: RelayHello = { t: "hello", v: 1, ver: opts.version, readOnly: !!opts.readOnly };
      ws.send(JSON.stringify(hello));
    });
    ws.addEventListener("message", (ev) => {
      lastHeard = Date.now();
      if (typeof ev.data !== "string" || ev.data === "pong") return;
      let msg: {
        t?: unknown;
        id?: unknown;
        tool?: unknown;
        args?: unknown;
        host?: unknown;
        name?: unknown;
      };
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.t === "ready") {
        wasReady = true;
        backoff = RECONNECT_MIN_MS;
        ping ??= setInterval(() => {
          if (Date.now() - lastHeard > SILENT_MS) {
            finish();
            log("relay stopped answering keepalives; reconnecting");
            try {
              ws.close(4000, "keepalive timeout");
            } catch {
              /* already gone */
            }
            return scheduleRetry();
          }
          if (ws.readyState === 1) ws.send("ping");
        }, PING_MS);
        const info = { host: String(msg.host ?? ""), name: String(msg.name ?? "") };
        if (!everReady) {
          everReady = true;
          resolveReady(info);
        } else {
          log("relay reconnected");
        }
        return;
      }
      if (msg.t === "call" && typeof msg.id === "string" && typeof msg.tool === "string") {
        const args =
          msg.args && typeof msg.args === "object" ? (msg.args as Record<string, unknown>) : {};
        void handleCall(ws, { t: "call", id: msg.id, tool: msg.tool, args });
      }
    });
    ws.addEventListener("close", (ev) => {
      if (!finish() || stopped) return;
      if (ev.code === RELAY_CLOSE.unauthorized) {
        return giveUp(`relay rejected this machine's device token — ${LOGIN_HINT}`);
      }
      if (ev.code === RELAY_CLOSE.replaced) {
        return giveUp(
          "another `ay serve --mcp` signed in as this machine took over the relay; this one stopped",
        );
      }
      if (wasReady) return scheduleRetry();
      // Refused before `ready`: an upgrade the edge answered 401 looks exactly
      // like a network failure from here, so ask over HTTPS which one it was.
      void checkDeviceToken(origin, opts.deviceToken, fetchImpl).then((state) => {
        if (stopped) return;
        if (state === "unauthorized") {
          return giveUp(`relay rejected this machine's device token — ${LOGIN_HINT}`);
        }
        scheduleRetry();
      });
    });
    ws.addEventListener("error", () => {
      /* close follows; it decides */
    });
  }

  open();
  return {
    ready,
    close() {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      try {
        sock?.close(1000, "bye");
      } catch {
        /* already closed */
      }
    },
  };
}

// ---- the long-running relay `ay serve --mcp` keeps ----

export interface KeepMcpRelayOptions extends Omit<McpRelayOptions, "deviceToken" | "onStopped"> {
  /** Read the saved device credential (re-read while waiting for a login). */
  load: () => McpDeviceCredential | null;
  /** How often to look for a (new) login while there is none. */
  pollMs?: number;
  /** The relay is live (again) as this machine. */
  onReady?: (info: { host: string; name: string }) => void;
  /** Test seam. */
  start?: typeof startMcpRelay;
}

/**
 * Keep this machine relayed for the life of `ay serve --mcp`, without ever
 * exiting the server: with no login yet it waits for `ay share mcp login`; when the
 * relay refuses its token for good (revoked, or another daemon took over the
 * device) it waits for a NEW login instead of redialing with the dead token.
 * An exit would only make a process supervisor restart it into the same state.
 */
export function keepMcpRelay(opts: KeepMcpRelayOptions): { close(): void } {
  const pollMs = opts.pollMs ?? 15_000;
  const start = opts.start ?? startMcpRelay;
  const log = opts.log ?? (() => {});
  let closed = false;
  let handle: McpRelayHandle | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let refused: string | null = null;
  let waitingSaid = false;

  const wait = () => {
    if (!closed) timer = setTimeout(check, pollMs);
  };
  function check() {
    timer = null;
    if (closed) return;
    let cred: McpDeviceCredential | null = null;
    try {
      cred = opts.load();
    } catch (e) {
      log(`could not read the saved login: ${(e as Error).message}`);
    }
    if (!cred || cred.token === refused) {
      if (!waitingSaid) {
        waitingSaid = true;
        log(
          cred
            ? "waiting for `ay share mcp login` to sign this machine in again"
            : "this machine is not signed in — run `ay share mcp login`; waiting for it",
        );
      }
      return wait();
    }
    waitingSaid = false;
    const token = cred.token;
    handle = start({
      ...opts,
      deviceToken: token,
      onStopped: (why) => {
        log(why);
        refused = token;
        handle = null;
        wait();
      },
    });
    handle.ready.then(
      (info) => {
        if (!closed) opts.onReady?.(info);
      },
      () => {}, // reported through onStopped
    );
  }

  check();
  return {
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      handle?.close();
    },
  };
}
