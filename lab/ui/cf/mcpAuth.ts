// Accounts for the remote MCP relay (issue #728): who may reach /mcp, and which
// machines may hold a relay socket. Everything here is anchored on a Google
// account signed in through Better Auth (auth.ts); there is no anonymous path.
//
// Two credentials, both opaque random strings stored only as SHA-256 hashes:
//
//   - OAuth 2.1 access/refresh tokens for MCP clients (chatgpt.com, claude.ai,
//     IDEs…). Public clients with PKCE (S256 only), open dynamic client
//     registration (RFC 7591) as MCP expects, and an explicit consent page that
//     requires the Google session. Access tokens live 1h; refresh tokens 30d
//     and rotate on every use (the old access token dies with them).
//
//   - Device tokens for `ay serve --mcp`, minted by a device-authorization flow
//     (RFC 8628 shape): `ay share mcp login` gets a user code, the signed-in owner
//     approves it at /auth/device, and the CLI collects a long-lived token. The
//     relay upgrade is refused (401) before any Durable Object work without one.
//
// Tables: migrations/0002_mcp_relay.sql. Every row references auth_user with
// ON DELETE CASCADE, so removing an account removes its grants and devices.

import { betterAuth } from "better-auth";
import type { D1Database } from "@better-auth/core";
import { authOptions, type AuthEnv } from "./auth";
import { MCP_ENDPOINT_PATH, MCP_SCOPES, parseScopes, type McpScope } from "../../../ts/mcpTools";

export const ACCESS_TTL_S = 60 * 60;
export const REFRESH_TTL_S = 30 * 24 * 60 * 60;
export const CODE_TTL_S = 5 * 60;
export const DEVICE_CODE_TTL_S = 10 * 60;
export const DEVICE_POLL_S = 5;
/** Registrations that never completed a consent are pruned after this. */
const CLIENT_UNUSED_TTL_MS = 24 * 60 * 60 * 1000;
/** A machine token unused (no relay connect, no whoami) this long stops working. */
export const DEVICE_IDLE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/** At most this many registrations may be waiting for their first consent. */
export const MAX_UNUSED_CLIENTS = 5000;
/** At most this many `ay share mcp login` codes may be pending at once. */
export const MAX_PENDING_DEVICE_CODES = 2000;

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" } as const;

// ---- small primitives ----

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256b64url(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return b64url(new Uint8Array(d));
}

export function randomToken(prefix: string, bytes = 32): string {
  return prefix + b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function q<T = Record<string, unknown>>(
  db: D1Database,
  sql: string,
  ...args: unknown[]
): Promise<T[]> {
  const r = await db
    .prepare(sql)
    .bind(...args)
    .all<T>();
  return (r as { results?: T[] }).results ?? [];
}

/**
 * Fixed-window limits. Registration is generous per IP because hosted MCP
 * clients register from a few shared backend addresses; the global caps on
 * unused registrations and pending codes are what bound the tables.
 */
export const RATE_LIMIT = {
  windowMs: 60 * 60 * 1000,
  register: 300,
  deviceCode: 20,
  approve: 30,
};

/** The client's address, an IPv6 one cut to its /64 (one subscriber's block). */
export function clientKey(req: Request): string {
  const ip = (req.headers.get("CF-Connecting-IP") ?? "").trim();
  if (!ip.includes(":")) return ip || "unknown";
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = ip.includes("::")
    ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t]
    : h;
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

/** Count one hit on `key`; true when it is over `max` in the current window. */
async function overLimit(env: AuthEnv, key: string, max: number): Promise<boolean> {
  const now = Date.now();
  const d = db(env);
  await q(d, `delete from "mcp_rate_limit" where "windowStart" < ?`, now - RATE_LIMIT.windowMs);
  const [row] = await q<{ count: number }>(
    d,
    `insert into "mcp_rate_limit" ("key","count","windowStart") values (?,1,?)
     on conflict ("key") do update set "count" = "count" + 1
     returning "count"`,
    key,
    now,
  );
  return (row?.count ?? 0) > max;
}

const tooMany = () =>
  json({ error: "rate_limited", error_description: "Too many requests; try again later." }, 429, {
    ...CORS,
    "Retry-After": String(RATE_LIMIT.windowMs / 1000),
  });

function db(env: AuthEnv): D1Database {
  if (!env.AUTH_DB) throw new Error("Authentication is not configured");
  return env.AUTH_DB;
}

export function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}

/** Bearer value of an Authorization header, or null. */
export function bearer(req: Request): string | null {
  const h = req.headers.get("Authorization") ?? "";
  const m = /^Bearer\s+([\w.~+/=-]{16,512})$/.exec(h.trim());
  return m ? m[1]! : null;
}

export interface SessionUser {
  id: string;
  email: string;
  name: string;
}

/** The Google-backed Better Auth session behind this browser request, if any. */
export async function sessionUser(req: Request, env: AuthEnv): Promise<SessionUser | null> {
  try {
    const s = await betterAuth(authOptions(env)).api.getSession({ headers: req.headers });
    return s ? { id: s.user.id, email: s.user.email, name: s.user.name } : null;
  } catch {
    return null;
  }
}

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...NO_STORE, ...extra } });

const oauthError = (error: string, description: string, status = 400) =>
  json({ error, error_description: description }, status, CORS);

/** CORS for the token/registration/metadata endpoints: no cookies are involved. */
export const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
  "Access-Control-Max-Age": "86400",
};

/** Read a small request body (form or JSON) into a flat string map. */
async function readParams(req: Request, max = 16 * 1024): Promise<Map<string, unknown> | null> {
  const len = Number(req.headers.get("Content-Length") ?? 0);
  if (len > max) return null;
  const text = await req.text();
  if (text.length > max) return null;
  const type = req.headers.get("Content-Type") ?? "";
  if (type.includes("application/json")) {
    try {
      const v = JSON.parse(text || "{}");
      return v && typeof v === "object" && !Array.isArray(v) ? new Map(Object.entries(v)) : null;
    } catch {
      return null;
    }
  }
  return new Map(new URLSearchParams(text));
}

const sval = (m: Map<string, unknown>, k: string): string =>
  typeof m.get(k) === "string" ? (m.get(k) as string) : "";

// ---- discovery (RFC 8414 / RFC 9728) ----

export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: [...MCP_SCOPES],
    authorization_response_iss_parameter_supported: true,
    service_documentation: "https://github.com/snomiao/agent-yes/blob/main/docs/remote-mcp.md",
  };
}

export function protectedResourceMetadata(origin: string) {
  return {
    resource: `${origin}${MCP_ENDPOINT_PATH}`,
    authorization_servers: [origin],
    scopes_supported: [...MCP_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: "agent-yes",
    resource_documentation: "https://github.com/snomiao/agent-yes/blob/main/docs/remote-mcp.md",
  };
}

export const resourceMetadataUrl = (origin: string) =>
  `${origin}/.well-known/oauth-protected-resource${MCP_ENDPOINT_PATH}`;

// ---- dynamic client registration (RFC 7591) ----

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const BLOCKED_SCHEMES = new Set([
  "javascript:",
  "data:",
  "file:",
  "vbscript:",
  "blob:",
  "about:",
  "ws:",
  "wss:",
  "ftp:",
  "mailto:",
]);

/** https, http on loopback only, or a private-use native-app scheme (RFC 8252). */
export function redirectUriAllowed(uri: string): boolean {
  if (uri.length > 2048) return false;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  if (u.protocol === "https:") return !!u.hostname;
  if (u.protocol === "http:") return LOOPBACK.has(u.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(u.protocol) && !BLOCKED_SCHEMES.has(u.protocol);
}

/** Exact match, except a loopback http redirect may use any port (RFC 8252 §7.3). */
export function redirectUriMatches(registered: string[], uri: string): boolean {
  if (registered.includes(uri)) return true;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" || !LOOPBACK.has(u.hostname)) return false;
  u.port = "";
  return registered.some((r) => {
    try {
      const x = new URL(r);
      if (x.protocol !== "http:" || !LOOPBACK.has(x.hostname)) return false;
      x.port = "";
      return x.href === u.href;
    } catch {
      return false;
    }
  });
}

/** A display name from an untrusted client: control characters stripped, capped. */
function cleanName(raw: unknown, fallback: string, max = 100): string {
  // oxlint-disable-next-line no-control-regex -- stripping them is the point
  const s = typeof raw === "string" ? raw.replace(/[\u0000-\u001f\u007f]/g, "").trim() : "";
  return (s || fallback).slice(0, max);
}

async function register(req: Request, env: AuthEnv): Promise<Response> {
  if (await overLimit(env, `register:${clientKey(req)}`, RATE_LIMIT.register)) return tooMany();
  const p = await readParams(req);
  if (!p) return oauthError("invalid_client_metadata", "Body must be a JSON object under 16 KB.");
  const uris = p.get("redirect_uris");
  if (
    !Array.isArray(uris) ||
    uris.length < 1 ||
    uris.length > 5 ||
    JSON.stringify(uris).length > 4096 ||
    !uris.every((u) => typeof u === "string" && redirectUriAllowed(u))
  ) {
    return oauthError(
      "invalid_redirect_uri",
      "redirect_uris must list 1-5 https, loopback http, or private-use scheme URIs.",
    );
  }
  const name = cleanName(p.get("client_name"), "MCP client");
  const id = randomToken("ayc_", 18);
  const now = Date.now();
  const d = db(env);
  // Open registration: drop registrations that never reached a consent (a
  // client that was ever granted keeps its id, which MCP clients reuse), and
  // cap how many may be waiting at once.
  await q(
    d,
    `delete from "mcp_client" where "createdAt" < ? and "lastUsedAt" is null`,
    now - CLIENT_UNUSED_TTL_MS,
  );
  const [unused] = await q<{ n: number }>(
    d,
    `select count(*) as "n" from "mcp_client" where "lastUsedAt" is null`,
  );
  if ((unused?.n ?? 0) >= MAX_UNUSED_CLIENTS) return tooMany();
  await q(
    d,
    `insert into "mcp_client" ("id","name","redirectUris","createdAt") values (?,?,?,?)`,
    id,
    name,
    JSON.stringify(uris),
    now,
  );
  return json(
    {
      client_id: id,
      client_id_issued_at: Math.floor(now / 1000),
      client_name: name,
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: MCP_SCOPES.join(" "),
    },
    201,
    CORS,
  );
}

interface Client {
  id: string;
  name: string;
  redirectUris: string[];
}

async function loadClient(env: AuthEnv, id: string): Promise<Client | null> {
  if (!id || id.length > 64) return null;
  const [row] = await q<{ id: string; name: string; redirectUris: string }>(
    db(env),
    `select "id","name","redirectUris" from "mcp_client" where "id" = ?`,
    id,
  );
  if (!row) return null;
  try {
    return { id: row.id, name: row.name, redirectUris: JSON.parse(row.redirectUris) };
  } catch {
    return null;
  }
}

// ---- authorization endpoint ----

interface AuthzRequest {
  client: Client;
  redirectUri: string;
  state: string;
  challenge: string;
  scopes: McpScope[];
}

type AuthzParse = { ok: true; req: AuthzRequest } | { ok: false; error: string };

function withParams(uri: string, params: Record<string, string>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  return u.href;
}

/**
 * Validate an authorization request. Every failure is shown as an error page,
 * never redirected: registration is open, so an automatic error redirect to a
 * registered URI would make this endpoint an open redirector (RFC 9700
 * §4.11.2). The only redirects are after the signed-in owner clicks Allow or
 * Deny on the consent page, which names the destination.
 */
async function parseAuthz(
  get: (k: string) => string,
  env: AuthEnv,
  origin: string,
): Promise<AuthzParse> {
  const client = await loadClient(env, get("client_id"));
  if (!client) return { ok: false, error: "Unknown client. Reconnect from your MCP client." };
  const redirectUri = get("redirect_uri");
  if (!redirectUri || !redirectUriMatches(client.redirectUris, redirectUri)) {
    return { ok: false, error: "This redirect address is not registered for the client." };
  }
  const fail = (error: string) => ({ ok: false, error }) as const;
  if (get("response_type") !== "code") return fail("Unsupported response_type: use code.");
  const challenge = get("code_challenge");
  if (get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    return fail("PKCE with code_challenge_method=S256 is required.");
  }
  const resource = get("resource");
  if (resource && resource.replace(/\/$/, "") !== `${origin}${MCP_ENDPOINT_PATH}`) {
    return fail(`Unknown resource. The only resource here is ${origin}${MCP_ENDPOINT_PATH}.`);
  }
  const rawScope = get("scope");
  const scopes = rawScope ? parseScopes(rawScope) : [...MCP_SCOPES];
  if (!scopes.length) return fail(`Unsupported scope. Supported: ${MCP_SCOPES.join(" ")}.`);
  const state = get("state").slice(0, 1024);
  return { ok: true, req: { client, redirectUri, state, challenge, scopes } };
}

const cannotConnect = (error: string) =>
  page(
    "Cannot connect",
    `<p>${escapeHtml(error)}</p><p class="muted">Start the connection again from your MCP client.</p>`,
    400,
  );

/**
 * A same-origin form post. The pages set `Referrer-Policy: same-origin`, so the
 * browser sends the real Origin (under `no-referrer` it would send "null").
 * "null" is never accepted: exposure subdomains are same-site, so the Lax
 * session cookie would ride along on their posts.
 */
const sameOrigin = (req: Request, origin: string) => req.headers.get("Origin") === origin;

const PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'";

export function page(title: string, body: string, status = 200): Response {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8">` +
      `<meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<meta name="color-scheme" content="dark light"><meta name="robots" content="noindex">` +
      `<title>${escapeHtml(title)} · agent-yes</title>` +
      `<style>body{font:16px/1.55 system-ui,sans-serif;max-width:34rem;margin:10vh auto;padding:0 16px}` +
      `h1{font-size:1.35rem}code,.code{font-family:ui-monospace,monospace}` +
      `.code{font-size:1.6rem;letter-spacing:.12em}` +
      `.box{border:1px solid #8884;border-radius:10px;padding:14px 16px;margin:16px 0}` +
      `button{font:inherit;padding:8px 18px;border-radius:8px;border:1px solid #8886;cursor:pointer;margin-right:8px}` +
      `button.primary{background:#2563eb;color:#fff;border-color:#2563eb}` +
      `input[type=text]{font:inherit;padding:8px;border-radius:8px;border:1px solid #8886;width:12rem}` +
      `.muted{opacity:.75;font-size:.92rem}</style>` +
      `<body><h1>${escapeHtml(title)}</h1>${body}</body></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": PAGE_CSP,
        "X-Frame-Options": "DENY",
        // same-origin, NOT no-referrer: under no-referrer the browser sends
        // `Origin: null` on these pages' form posts, and the Origin check
        // (sameOrigin) then refuses every Allow / Approve click.
        "Referrer-Policy": "same-origin",
        ...NO_STORE,
      },
    },
  );
}

/** Send a signed-out browser through Google sign-in, then back here. */
function signInFirst(url: URL): Response {
  const back = `${url.pathname}${url.search}`;
  return Response.redirect(`${url.origin}/auth/?returnTo=${encodeURIComponent(back)}`, 302);
}

const hidden = (name: string, value: string) =>
  `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`;

function consentPage(r: AuthzRequest, user: SessionUser, url: URL): Response {
  const where = (() => {
    try {
      const u = new URL(r.redirectUri);
      return u.protocol === "https:" || u.protocol === "http:" ? u.host : u.protocol;
    } catch {
      return r.redirectUri;
    }
  })();
  const fields = [
    "client_id",
    "redirect_uri",
    "state",
    "code_challenge",
    "code_challenge_method",
    "scope",
    "resource",
    "response_type",
  ]
    .map((k) => hidden(k, url.searchParams.get(k) ?? ""))
    .join("");
  const write = r.scopes.includes("ay:write")
    ? `<label><input type="checkbox" name="write" value="1" checked> Also let it <b>send messages to</b> and <b>start</b> agents (ay:write)</label>`
    : `<p class="muted">Read-only: it can list agents and read their output, but not type into them.</p>`;
  return page(
    "Connect an MCP client",
    `<p><b>${escapeHtml(r.client.name)}</b> wants to reach the agent-yes agents on the machines you ` +
      `connected with <code>ay serve --mcp</code>.</p>` +
      `<div class="box">Signed in as <b>${escapeHtml(user.email)}</b><br>` +
      `<span class="muted">After you allow it, you are sent back to <code>${escapeHtml(where)}</code>.</span></div>` +
      `<form method="post" action="/oauth/authorize">${fields}` +
      `<p>It can always list your agents, read their status and output.</p><p>${write}</p>` +
      `<button class="primary" name="decision" value="allow">Allow</button>` +
      `<button name="decision" value="deny">Deny</button></form>` +
      `<p class="muted">Only allow clients you just set up yourself. You can disconnect it any time ` +
      `at <a href="/auth/mcp">${escapeHtml(url.origin)}/auth/mcp</a>.</p>`,
  );
}

async function authorize(req: Request, env: AuthEnv, origin: string, url: URL): Promise<Response> {
  if (req.method === "GET") {
    const parsed = await parseAuthz((k) => url.searchParams.get(k) ?? "", env, origin);
    if (!parsed.ok) return cannotConnect(parsed.error);
    const user = await sessionUser(req, env);
    if (!user) return signInFirst(url);
    return consentPage(parsed.req, user, url);
  }
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  // Consent is a same-origin form post. SameSite=Lax already keeps the session
  // cookie off a cross-site POST; the Origin check makes that explicit.
  if (!sameOrigin(req, origin))
    return page("Cannot connect", "<p>Invalid request origin.</p>", 403);
  const form = await readParams(req);
  if (!form) return page("Cannot connect", "<p>Malformed request.</p>", 400);
  const parsed = await parseAuthz((k) => sval(form, k), env, origin);
  if (!parsed.ok) return cannotConnect(parsed.error);
  const user = await sessionUser(req, env);
  if (!user)
    return page(
      "Cannot connect",
      "<p>Your sign-in expired. Start again from your MCP client.</p>",
      401,
    );
  const r = parsed.req;
  if (sval(form, "decision") !== "allow") {
    return Response.redirect(
      withParams(r.redirectUri, { error: "access_denied", state: r.state, iss: origin }),
      302,
    );
  }
  const scopes = r.scopes.filter((s) => s === "ay:read" || sval(form, "write") === "1");
  const granted = scopes.includes("ay:read") ? scopes : (["ay:read", ...scopes] as McpScope[]);
  const code = randomToken("ayac_");
  const now = Date.now();
  const d = db(env);
  await q(d, `delete from "mcp_code" where "expiresAt" < ?`, now);
  // A consented client is kept: MCP clients reuse their registered id.
  await q(d, `update "mcp_client" set "lastUsedAt" = ? where "id" = ?`, now, r.client.id);
  await q(
    d,
    `insert into "mcp_code" ("hash","clientId","userId","redirectUri","challenge","scope","expiresAt")
     values (?,?,?,?,?,?,?)`,
    await sha256b64url(code),
    r.client.id,
    user.id,
    r.redirectUri,
    r.challenge,
    granted.join(" "),
    now + CODE_TTL_S * 1000,
  );
  return Response.redirect(withParams(r.redirectUri, { code, state: r.state, iss: origin }), 302);
}

// ---- token endpoint ----

/**
 * Mint an access + refresh token pair for a grant. `scope` is the access
 * token's (possibly narrowed on refresh); the refresh token always carries the
 * full `grantScope`, so a narrowed refresh never shrinks the grant (RFC 6749 §6).
 */
async function issueTokens(
  env: AuthEnv,
  g: { clientId: string; userId: string; scope: string; grantScope: string; grantId: string },
) {
  const access = randomToken("ayat_");
  const refresh = randomToken("ayrt_");
  const now = Date.now();
  const d = db(env);
  await q(d, `delete from "mcp_token" where "expiresAt" < ?`, now);
  const ins = `insert into "mcp_token" ("hash","kind","clientId","userId","scope","grantId","expiresAt") values (?,?,?,?,?,?,?)`;
  await q(
    d,
    ins,
    await sha256b64url(access),
    "access",
    g.clientId,
    g.userId,
    g.scope,
    g.grantId,
    now + ACCESS_TTL_S * 1000,
  );
  await q(
    d,
    ins,
    await sha256b64url(refresh),
    "refresh",
    g.clientId,
    g.userId,
    g.grantScope,
    g.grantId,
    now + REFRESH_TTL_S * 1000,
  );
  return json(
    {
      access_token: access,
      token_type: "Bearer",
      expires_in: ACCESS_TTL_S,
      refresh_token: refresh,
      scope: g.scope,
    },
    200,
    CORS,
  );
}

export async function pkceS256(verifier: string): Promise<string> {
  return sha256b64url(verifier);
}

async function token(req: Request, env: AuthEnv): Promise<Response> {
  const p = await readParams(req);
  if (!p) return oauthError("invalid_request", "Malformed request body.");
  const clientId = sval(p, "client_id");
  const grant = sval(p, "grant_type");
  const d = db(env);
  if (grant === "authorization_code") {
    const code = sval(p, "code");
    const verifier = sval(p, "code_verifier");
    if (!code || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
      return oauthError("invalid_request", "code and a valid code_verifier are required.");
    }
    // Consume atomically: a code is good for exactly one exchange.
    const [row] = await q<{
      clientId: string;
      userId: string;
      redirectUri: string;
      challenge: string;
      scope: string;
      expiresAt: number;
    }>(d, `delete from "mcp_code" where "hash" = ? returning *`, await sha256b64url(code));
    if (
      !row ||
      row.expiresAt < Date.now() ||
      row.clientId !== clientId ||
      row.redirectUri !== sval(p, "redirect_uri") ||
      (await pkceS256(verifier)) !== row.challenge
    ) {
      return oauthError("invalid_grant", "The authorization code is invalid or expired.");
    }
    return issueTokens(env, {
      clientId,
      userId: row.userId,
      scope: row.scope,
      grantScope: row.scope,
      grantId: randomToken("", 12),
    });
  }
  if (grant === "refresh_token") {
    const refresh = sval(p, "refresh_token");
    if (!refresh) return oauthError("invalid_request", "refresh_token is required.");
    const [row] = await q<{
      clientId: string;
      userId: string;
      scope: string;
      grantId: string;
      expiresAt: number;
    }>(
      d,
      `delete from "mcp_token" where "hash" = ? and "kind" = 'refresh' and "clientId" = ? returning *`,
      await sha256b64url(refresh),
      clientId,
    );
    if (!row || row.expiresAt < Date.now()) {
      return oauthError("invalid_grant", "The refresh token is invalid or expired.");
    }
    // Rotation: the grant's previous access token goes with the old refresh token.
    await q(d, `delete from "mcp_token" where "grantId" = ?`, row.grantId);
    const want = sval(p, "scope");
    const have = parseScopes(row.scope);
    const scopes = want ? parseScopes(want).filter((s) => have.includes(s)) : have;
    if (!scopes.length) return oauthError("invalid_scope", "Requested scope exceeds the grant.");
    return issueTokens(env, {
      clientId,
      userId: row.userId,
      scope: scopes.join(" "),
      grantScope: row.scope,
      grantId: row.grantId,
    });
  }
  return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
}

/** RFC 7009: revoking either token of a grant ends the whole grant. Always 200. */
async function revoke(req: Request, env: AuthEnv): Promise<Response> {
  const p = await readParams(req);
  const tok = p ? sval(p, "token") : "";
  if (tok) {
    const d = db(env);
    const [row] = await q<{ grantId: string }>(
      d,
      `select "grantId" from "mcp_token" where "hash" = ?`,
      await sha256b64url(tok),
    );
    if (row) await q(d, `delete from "mcp_token" where "grantId" = ?`, row.grantId);
  }
  return new Response(null, { status: 200, headers: { ...NO_STORE, ...CORS } });
}

export interface AccessGrant {
  userId: string;
  clientId: string;
  scopes: McpScope[];
}

export async function verifyAccessToken(
  env: AuthEnv,
  tok: string | null,
): Promise<AccessGrant | null> {
  if (!tok || !tok.startsWith("ayat_")) return null;
  const [row] = await q<{ userId: string; clientId: string; scope: string; expiresAt: number }>(
    db(env),
    `select "userId","clientId","scope","expiresAt" from "mcp_token" where "hash" = ? and "kind" = 'access'`,
    await sha256b64url(tok),
  );
  if (!row || row.expiresAt < Date.now()) return null;
  return { userId: row.userId, clientId: row.clientId, scopes: parseScopes(row.scope) };
}

// ---- device authorization for `ay share mcp login` ----

const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ"; // no vowels: no accidental words

function newUserCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const chars = [...bytes].map((b) => USER_CODE_ALPHABET[b % USER_CODE_ALPHABET.length]);
  return `${chars.slice(0, 4).join("")}-${chars.slice(4).join("")}`;
}

/** Canonical XXXX-XXXX form of whatever the user typed, or null. */
export function normalizeUserCode(raw: string): string | null {
  const s = raw.toUpperCase().replace(/[^A-Z]/g, "");
  if (s.length !== 8 || [...s].some((c) => !USER_CODE_ALPHABET.includes(c))) return null;
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

async function deviceCode(req: Request, env: AuthEnv, origin: string): Promise<Response> {
  if (await overLimit(env, `device:${clientKey(req)}`, RATE_LIMIT.deviceCode)) return tooMany();
  const p = (await readParams(req)) ?? new Map<string, unknown>();
  const name = cleanName(p.get("name"), "my machine", 64);
  const code = randomToken("aydc_");
  const userCode = newUserCode();
  const now = Date.now();
  const d = db(env);
  await q(d, `delete from "mcp_device_code" where "expiresAt" < ?`, now);
  const [pending] = await q<{ n: number }>(d, `select count(*) as "n" from "mcp_device_code"`);
  if ((pending?.n ?? 0) >= MAX_PENDING_DEVICE_CODES) return tooMany();
  await q(
    d,
    `insert into "mcp_device_code" ("hash","userCode","name","status","expiresAt") values (?,?,?,'pending',?)`,
    await sha256b64url(code),
    userCode,
    name,
    now + DEVICE_CODE_TTL_S * 1000,
  );
  return json({
    device_code: code,
    user_code: userCode,
    verification_uri: `${origin}/auth/device`,
    verification_uri_complete: `${origin}/auth/device?code=${userCode}`,
    expires_in: DEVICE_CODE_TTL_S,
    interval: DEVICE_POLL_S,
  });
}

async function deviceToken(req: Request, env: AuthEnv): Promise<Response> {
  const p = await readParams(req);
  const code = p ? sval(p, "device_code") : "";
  if (!code) return oauthError("invalid_request", "device_code is required.");
  const d = db(env);
  const hash = await sha256b64url(code);
  const [row] = await q<{
    status: string;
    userId: string | null;
    name: string;
    expiresAt: number;
    lastPollAt: number | null;
  }>(
    d,
    `select "status","userId","name","expiresAt","lastPollAt" from "mcp_device_code" where "hash" = ?`,
    hash,
  );
  const now = Date.now();
  if (!row || row.expiresAt < now) {
    if (row) await q(d, `delete from "mcp_device_code" where "hash" = ?`, hash);
    return oauthError("expired_token", "The login code expired. Run `ay share mcp login` again.");
  }
  if (row.status === "denied") {
    await q(d, `delete from "mcp_device_code" where "hash" = ?`, hash);
    return oauthError("access_denied", "The login was denied.");
  }
  if (row.status !== "approved" || !row.userId) {
    const tooFast = row.lastPollAt !== null && now - row.lastPollAt < (DEVICE_POLL_S - 1) * 1000;
    await q(d, `update "mcp_device_code" set "lastPollAt" = ? where "hash" = ?`, now, hash);
    return tooFast
      ? oauthError("slow_down", "Poll less often.")
      : oauthError("authorization_pending", "Waiting for approval in the browser.");
  }
  // Consume atomically so two pollers can't both collect a token.
  const [won] = await q<{ userId: string; name: string }>(
    d,
    `delete from "mcp_device_code" where "hash" = ? and "status" = 'approved' returning "userId","name"`,
    hash,
  );
  if (!won) return oauthError("expired_token", "The login code was already used.");
  const tok = randomToken("ayd_");
  const id = randomToken("dev_", 9);
  await q(
    d,
    `insert into "mcp_device" ("id","tokenHash","userId","name","createdAt") values (?,?,?,?,?)`,
    id,
    await sha256b64url(tok),
    won.userId,
    won.name,
    now,
  );
  const [user] = await q<{ email: string }>(
    d,
    `select "email" from "auth_user" where "id" = ?`,
    won.userId,
  );
  return json({ device_token: tok, device_id: id, name: won.name, email: user?.email ?? null });
}

export interface DeviceGrant {
  deviceId: string;
  userId: string;
  name: string;
}

export async function verifyDeviceToken(
  env: AuthEnv,
  tok: string | null,
): Promise<DeviceGrant | null> {
  if (!tok || !tok.startsWith("ayd_")) return null;
  const d = db(env);
  const [row] = await q<{ id: string; userId: string; name: string; seen: number }>(
    d,
    `select "id","userId","name",coalesce("lastSeenAt","createdAt") as "seen" from "mcp_device" where "tokenHash" = ?`,
    await sha256b64url(tok),
  );
  if (!row) return null;
  const now = Date.now();
  if (now - row.seen > DEVICE_IDLE_TTL_MS) {
    await q(d, `delete from "mcp_device" where "id" = ?`, row.id);
    return null;
  }
  await q(d, `update "mcp_device" set "lastSeenAt" = ? where "id" = ?`, now, row.id);
  return { deviceId: row.id, userId: row.userId, name: row.name };
}

const tooManyPage = () => page("Slow down", "<p>Too many attempts. Try again later.</p>", 429);

async function devicePage(req: Request, env: AuthEnv, origin: string, url: URL): Promise<Response> {
  const user = await sessionUser(req, env);
  if (req.method === "GET") {
    if (!user) return signInFirst(url);
    const code = normalizeUserCode(url.searchParams.get("code") ?? "");
    if (!code) {
      return page(
        "Sign in a machine",
        `<p>Enter the code that <code>ay share mcp login</code> printed.</p>` +
          `<form method="get" action="/auth/device"><input type="text" name="code" ` +
          `autocomplete="off" autofocus placeholder="XXXX-XXXX" maxlength="12"> ` +
          `<button class="primary">Continue</button></form>`,
      );
    }
    if (await overLimit(env, `approve:${user.id}`, RATE_LIMIT.approve)) return tooManyPage();
    const [row] = await q<{ name: string }>(
      db(env),
      `select "name" from "mcp_device_code" where "userCode" = ? and "status" = 'pending' and "expiresAt" > ?`,
      code,
      Date.now(),
    );
    if (!row)
      return page(
        "Sign in a machine",
        "<p>This code is unknown or expired. Run <code>ay share mcp login</code> again.</p>",
        404,
      );
    return page(
      "Sign in a machine",
      `<p>Check that your terminal shows this code:</p><p class="code">${escapeHtml(code)}</p>` +
        `<div class="box">Machine: <b>${escapeHtml(row.name)}</b><br>Account: <b>${escapeHtml(user.email)}</b></div>` +
        `<p>Approving lets this machine relay its agents to the MCP clients you connect to ` +
        `<code>${escapeHtml(origin)}/mcp</code>. Approve only a login you started yourself.</p>` +
        `<form method="post" action="/auth/device">${hidden("code", code)}` +
        `<button class="primary" name="decision" value="approve">Approve</button>` +
        `<button name="decision" value="deny">Deny</button></form>`,
    );
  }
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (!sameOrigin(req, origin))
    return page("Sign in a machine", "<p>Invalid request origin.</p>", 403);
  if (!user)
    return page("Sign in a machine", "<p>Your sign-in expired. Reload this page.</p>", 401);
  if (await overLimit(env, `approve:${user.id}`, RATE_LIMIT.approve)) return tooManyPage();
  const form = await readParams(req);
  const code = normalizeUserCode(form ? sval(form, "code") : "");
  if (!form || !code) return page("Sign in a machine", "<p>Malformed request.</p>", 400);
  const approve = sval(form, "decision") === "approve";
  const [row] = await q<{ name: string }>(
    db(env),
    `update "mcp_device_code" set "status" = ?, "userId" = ?
     where "userCode" = ? and "status" = 'pending' and "expiresAt" > ? returning "name"`,
    approve ? "approved" : "denied",
    user.id,
    code,
    Date.now(),
  );
  if (!row)
    return page(
      "Sign in a machine",
      "<p>This code is unknown or expired. Run <code>ay share mcp login</code> again.</p>",
      404,
    );
  return approve
    ? page(
        "Machine approved",
        `<p><b>${escapeHtml(row.name)}</b> is signed in. Return to your terminal.</p>` +
          `<p class="muted">Manage your machines and connected apps at <a href="/auth/mcp">/auth/mcp</a>.</p>`,
      )
    : page("Login denied", "<p>The machine was not signed in.</p>");
}

// ---- /auth/mcp: the owner's machines and connected MCP clients ----

const when = (ms: number | null) =>
  ms ? `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC` : "never";

async function managePage(
  req: Request,
  env: AuthEnv,
  origin: string,
  url: URL,
  hooks: McpAuthHooks,
): Promise<Response> {
  const user = await sessionUser(req, env);
  const d = db(env);
  if (req.method === "POST") {
    if (!sameOrigin(req, origin)) return page("Remote MCP", "<p>Invalid request origin.</p>", 403);
    if (!user) return page("Remote MCP", "<p>Your sign-in expired. Reload this page.</p>", 401);
    const form = await readParams(req);
    const id = form ? sval(form, "id") : "";
    const action = form ? sval(form, "action") : "";
    if (action === "revoke-device") {
      const gone = await q(
        d,
        `delete from "mcp_device" where "id" = ? and "userId" = ? returning "id"`,
        id,
        user.id,
      );
      if (gone.length) await hooks.onDeviceRevoked(user.id, id);
    } else if (action === "revoke-grant") {
      await q(d, `delete from "mcp_token" where "grantId" = ? and "userId" = ?`, id, user.id);
    } else {
      return page("Remote MCP", "<p>Malformed request.</p>", 400);
    }
    return new Response(null, { status: 303, headers: { Location: "/auth/mcp", ...NO_STORE } });
  }
  if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
  if (!user) return signInFirst(url);
  const devices = await q<{
    id: string;
    name: string;
    createdAt: number;
    lastSeenAt: number | null;
  }>(
    d,
    `select "id","name","createdAt","lastSeenAt" from "mcp_device" where "userId" = ? order by "createdAt"`,
    user.id,
  );
  const grants = await q<{ grantId: string; scope: string; expiresAt: number; client: string }>(
    d,
    `select t."grantId", t."scope", t."expiresAt", c."name" as "client"
       from "mcp_token" t join "mcp_client" c on c."id" = t."clientId"
      where t."userId" = ? and t."kind" = 'refresh' and t."expiresAt" > ?
      order by c."name"`,
    user.id,
    Date.now(),
  );
  const revoke = (action: string, id: string, label: string) =>
    `<form method="post" action="/auth/mcp" style="display:inline">${hidden("action", action)}${hidden("id", id)}` +
    `<button>${escapeHtml(label)}</button></form>`;
  const machineRows = devices.length
    ? devices
        .map(
          (m) =>
            `<div class="box"><b>${escapeHtml(m.name)}</b> <span class="muted">${escapeHtml(m.id)}</span><br>` +
            `<span class="muted">signed in ${when(m.createdAt)} · last connected ${when(m.lastSeenAt)}</span><br>` +
            revoke("revoke-device", m.id, "Sign out this machine") +
            `</div>`,
        )
        .join("")
    : `<p class="muted">No machines. Run <code>ay share mcp login</code> on one.</p>`;
  const grantRows = grants.length
    ? grants
        .map(
          (g) =>
            `<div class="box"><b>${escapeHtml(g.client)}</b> <span class="muted">${escapeHtml(g.scope)}</span><br>` +
            `<span class="muted">last renewed ${when(g.expiresAt - REFRESH_TTL_S * 1000)}</span><br>` +
            revoke("revoke-grant", g.grantId, "Disconnect") +
            `</div>`,
        )
        .join("")
    : `<p class="muted">No MCP clients connected. Add <code>${escapeHtml(origin)}/mcp</code> in one.</p>`;
  return page(
    "Remote MCP",
    `<p>Signed in as <b>${escapeHtml(user.email)}</b>.</p>` +
      `<h2>Machines</h2>${machineRows}<h2>Connected MCP clients</h2>${grantRows}`,
  );
}

// ---- router ----

export interface McpAuthHooks {
  /** A device token was revoked: drop its live relay socket. */
  onDeviceRevoked(userId: string, deviceId: string): Promise<void>;
}

/**
 * Handle the OAuth / device-login routes. Returns null for any other path.
 * The caller has already pinned `origin` to the canonical auth origin.
 */
export async function mcpAuthRoute(
  req: Request,
  env: AuthEnv,
  url: URL,
  origin: string,
  hooks: McpAuthHooks,
): Promise<Response | null> {
  const p = url.pathname;
  const cors =
    p.startsWith("/.well-known/") ||
    ["/oauth/token", "/oauth/register", "/oauth/revoke"].includes(p);
  if (cors && req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  if (
    p === "/.well-known/oauth-authorization-server" ||
    p === "/.well-known/oauth-authorization-server/"
  ) {
    return json(authorizationServerMetadata(origin), 200, CORS);
  }
  if (
    p === "/.well-known/oauth-protected-resource" ||
    p === `/.well-known/oauth-protected-resource${MCP_ENDPOINT_PATH}`
  ) {
    return json(protectedResourceMetadata(origin), 200, CORS);
  }
  const post = (fn: () => Promise<Response>) =>
    req.method === "POST"
      ? fn()
      : new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });

  try {
    switch (p) {
      case "/oauth/register":
        return await post(() => register(req, env));
      case "/oauth/authorize":
        return await authorize(req, env, origin, url);
      case "/oauth/token":
        return await post(() => token(req, env));
      case "/oauth/revoke":
        return await post(() => revoke(req, env));
      case "/auth/device":
        return await devicePage(req, env, origin, url);
      case "/auth/mcp":
        return await managePage(req, env, origin, url, hooks);
      case "/api/mcp/device/code":
        return await post(() => deviceCode(req, env, origin));
      case "/api/mcp/device/token":
        return await post(() => deviceToken(req, env));
      case "/api/mcp/device/whoami": {
        const dev = await verifyDeviceToken(env, bearer(req));
        if (!dev) return json({ error: "unauthorized" }, 401);
        const [user] = await q<{ email: string }>(
          db(env),
          `select "email" from "auth_user" where "id" = ?`,
          dev.userId,
        );
        return json({ device_id: dev.deviceId, name: dev.name, email: user?.email ?? null });
      }
      case "/api/mcp/device/revoke":
        return await post(async () => {
          const dev = await verifyDeviceToken(env, bearer(req));
          if (!dev) return json({ error: "unauthorized" }, 401);
          await q(db(env), `delete from "mcp_device" where "id" = ?`, dev.deviceId);
          await hooks.onDeviceRevoked(dev.userId, dev.deviceId);
          return json({ ok: true });
        });
      case "/api/mcp/devices": {
        // The signed-in owner's machines (browser session; same-origin GET).
        const user = await sessionUser(req, env);
        if (!user) return json({ error: "unauthorized" }, 401);
        const devices = await q(
          db(env),
          `select "id","name","createdAt","lastSeenAt" from "mcp_device" where "userId" = ? order by "createdAt"`,
          user.id,
        );
        return json({ devices });
      }
      case "/api/mcp/devices/revoke":
        return await post(async () => {
          if (!sameOrigin(req, origin)) return json({ error: "invalid_origin" }, 403);
          const user = await sessionUser(req, env);
          if (!user) return json({ error: "unauthorized" }, 401);
          const body = await readParams(req);
          const id = body ? sval(body, "id") : "";
          const gone = await q(
            db(env),
            `delete from "mcp_device" where "id" = ? and "userId" = ? returning "id"`,
            id,
            user.id,
          );
          if (gone.length) await hooks.onDeviceRevoked(user.id, id);
          return json({ ok: gone.length > 0 });
        });
    }
  } catch {
    return json({ error: "temporarily_unavailable", error_description: "Try again shortly." }, 503);
  }
  return null;
}
