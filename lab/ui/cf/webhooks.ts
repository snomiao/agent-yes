import type { D1Database } from "@better-auth/core";
import { betterAuth } from "better-auth";
import { authOptions, authOrigin, type AuthEnv } from "./auth";
import { activeEndpoint, dbFirst, dbRows, type WebhookEndpointRow } from "./webhook-db";
import type { WebhookHubEnv } from "./webhook-hub";
import {
  cleanFilter,
  filterListError,
  customEvent,
  deriveEndpointSecret,
  isDuplicateActionsCheck,
  jsonResponse,
  randomToken,
  REVOKED_TOKEN_HEADER,
  sha256,
  utcDay,
  webhookQuotas,
  type WebhookEvent,
  type WebhookKind,
} from "./webhook-shared";
// Wrangler bundles this dev dependency into the Worker; it is not part of the shipped CLI.
import { matches, summarize, verifyGithubSignature, type Filter } from "gh-live/events";

export interface WebhooksEnv extends AuthEnv, WebhookHubEnv {
  WEBHOOK_HUB: DurableObjectNamespace;
  WEBHOOK_SECRET_KEY?: string;
}

type Account = {
  id: string;
  via: "session" | "token";
  /** Bearer requests only: the presented token's row id and hash. */
  tokenId?: string;
  tokenHash?: string;
  /** The presented token is a revocation tombstone (see revokeTokens). */
  revoked?: boolean;
};
type EndpointWithUsage = WebhookEndpointRow & { events_today: number };
type ApiTokenRow = {
  id: string;
  name: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
};

const MAX_BODY = 1_048_576;
const ID_RE = /^wh_[A-Za-z0-9_-]{16,80}$/;
const TOKEN_ID_RE = /^tok_[A-Za-z0-9_-]{16,80}$/;

/** Return null when this module does not own the request path. */
export async function handleWebhookRoutes(
  req: Request,
  env: WebhooksEnv,
): Promise<Response | null> {
  const url = new URL(req.url);
  const management = url.pathname === "/api/webhooks" || url.pathname.startsWith("/api/webhooks/");
  const delivery = url.pathname === "/api/webhook" || url.pathname.startsWith("/api/webhook/");
  if (!management && !delivery) return null;
  if (
    !env.AUTH_DB ||
    !env.WEBHOOK_HUB ||
    !env.WEBHOOK_SECRET_KEY ||
    env.WEBHOOK_SECRET_KEY.length < 32
  )
    return unavailable();
  try {
    return await (management ? managementRequest(req, env, url) : endpointRequest(req, env, url));
  } catch {
    // A release must leave the rest of agent-yes.com healthy even if its D1
    // migration or signing secret was not provisioned. Keep all failures
    // inside this path as an explicit, retryable feature outage.
    return unavailable();
  }
}

async function managementRequest(req: Request, env: WebhooksEnv, url: URL): Promise<Response> {
  if (!env.AUTH_DB) return unavailable();
  const parts = url.pathname.split("/").filter(Boolean).slice(2);
  if (parts[0] === "token") return tokenRequest(req, env, parts.slice(1));

  const account = await accountFromRequest(req, env);
  if (!account) return unauthorized(url.origin);
  if (!(await validMutationOrigin(req, env, account)))
    return jsonResponse({ error: "invalid request origin" }, 403);

  if (parts[0] === "account") {
    if (parts.length !== 1) return jsonResponse({ error: "not found" }, 404);
    return accountRequest(req, env.AUTH_DB, account.id);
  }

  if (!parts.length) {
    if (req.method === "GET") return listEndpoints(env.AUTH_DB, account.id, url.origin, env);
    if (req.method === "POST") return createEndpoint(req, env, account.id, url.origin);
    return methodNotAllowed("GET, POST");
  }

  const endpointId = parts[0] ?? "";
  if (!ID_RE.test(endpointId)) return jsonResponse({ error: "webhook not found" }, 404);
  // DELETE stays retryable on an owned tombstone: if closing the hub failed the first
  // time, the caller must be able to repeat it.
  if (req.method === "DELETE" && !parts[1]) {
    const any = await dbFirst<WebhookEndpointRow>(
      env.AUTH_DB,
      `SELECT id, user_id, kind, name, repo, filters, secret_salt,
              previous_secret_salt, previous_secret_valid_until,
              created_at, updated_at, deleted_at
         FROM webhook_endpoint WHERE id = ? AND user_id = ?`,
      endpointId,
      account.id,
    );
    if (!any) return jsonResponse({ error: "webhook not found" }, 404);
    return deleteEndpoint(env, any);
  }
  const endpoint = await ownedEndpoint(env.AUTH_DB, endpointId, account.id);
  if (!endpoint) return jsonResponse({ error: "webhook not found" }, 404);
  const action = parts[1];

  if (!action) {
    if (req.method === "GET")
      return jsonResponse(
        endpointView(
          endpoint,
          url.origin,
          (
            await dbFirst<{ events: number }>(
              env.AUTH_DB,
              "SELECT events FROM webhook_endpoint_daily_usage WHERE endpoint_id = ? AND day = ?",
              endpoint.id,
              utcDay(),
            )
          )?.events ?? 0,
          webhookQuotas(env),
        ),
      );
    if (req.method === "PATCH") return editEndpoint(req, env.AUTH_DB, endpoint);
    if (req.method === "DELETE") return deleteEndpoint(env, endpoint);
    return methodNotAllowed("GET, PATCH, DELETE");
  }
  if (action === "rotate" && req.method === "POST") return rotateEndpoint(env, endpoint);
  if (action === "test" && req.method === "POST") return testEndpoint(env, endpoint);
  if (action === "log" && req.method === "GET") return endpointLog(env, endpoint, url);
  return jsonResponse({ error: "not found" }, 404);
}

/**
 * Account tokens: one named token per machine, up to `maxTokens`.
 *
 *   POST   /token        web session only: mint a named token
 *   GET    /token        list tokens (session or bearer), never their secrets
 *   DELETE /token/<id>   revoke that one token (session or bearer)
 *   DELETE /token        bearer: revoke only the presented token (logout);
 *                        web session: revoke every token of the account
 */
async function tokenRequest(req: Request, env: WebhooksEnv, parts: string[]): Promise<Response> {
  if (!env.AUTH_DB) return unavailable();
  const tokenId = parts[0];
  if (parts.length > 1 || (tokenId !== undefined && !TOKEN_ID_RE.test(tokenId)))
    return jsonResponse({ error: "token not found" }, 404);
  if (tokenId !== undefined && req.method !== "DELETE") return methodNotAllowed("DELETE");
  if (req.method === "POST") return createToken(req, env);
  if (req.method !== "GET" && req.method !== "DELETE") return methodNotAllowed("GET, POST, DELETE");

  // A tombstoned token authenticates exactly one thing: retrying its own revocation.
  const account = await accountFromRequest(req, env, { allowRevoked: req.method === "DELETE" });
  if (!account || (account.revoked && tokenId !== undefined && tokenId !== account.tokenId))
    return unauthorized(new URL(req.url).origin);
  if (!(await validMutationOrigin(req, env, account)))
    return jsonResponse({ error: "invalid request origin" }, 403);
  if (req.method === "GET") return listTokens(env, account);

  if (tokenId !== undefined) {
    const result = await revokeTokens(env, account.id, tokenId);
    if (result === "not found") return jsonResponse({ error: "token not found" }, 404);
    if (result === "incomplete") return incompleteRevocation();
    return jsonResponse({ revoked: true, current: tokenId === account.tokenId });
  }
  // A bearer DELETE signs out only the presented machine token; revoking every
  // token is an explicit action of a signed-in web session.
  const result = await revokeTokens(
    env,
    account.id,
    account.via === "token" ? (account.tokenId ?? null) : null,
  );
  if (result === "incomplete") return incompleteRevocation();
  return new Response(null, { status: 204 });
}

async function createToken(req: Request, env: WebhooksEnv): Promise<Response> {
  // Minting stays a web-session action: a bearer token can never mint another one.
  const account = await sessionAccount(req, env);
  if (!account) return unauthorized(new URL(req.url).origin);
  if (!(await validMutationOrigin(req, env, account)))
    return jsonResponse({ error: "invalid request origin" }, 403);
  const input = await readJson(req);
  if (!input) return jsonResponse({ error: "invalid JSON" }, 400);
  const quota = webhookQuotas(env);
  const id = `tok_${randomToken(18)}`;
  const name = cleanTokenName(input.name);
  const token = `ayt_${randomToken()}`;
  const tokenHash = await sha256(token);
  const now = Date.now();
  // The cap check and the insert are one statement, so concurrent creates cannot
  // overshoot it. Tombstones of unfinished revocations count until they complete.
  const inserted = await dbRows<{ id: string }>(
    env.AUTH_DB!,
    `INSERT INTO webhook_api_token (id, user_id, token_hash, name, created_at)
     SELECT ?, ?, ?, ?, ?
      WHERE (SELECT COUNT(*) FROM webhook_api_token WHERE user_id = ?) < ?
     RETURNING id`,
    id,
    account.id,
    tokenHash,
    name,
    now,
    account.id,
    quota.maxTokens,
  );
  if (!inserted.length)
    return jsonResponse({ error: "token quota exceeded", limit: quota.maxTokens }, 429);
  return jsonResponse({ id, name, token, createdAt: now }, 201);
}

async function listTokens(env: WebhooksEnv, account: Account): Promise<Response> {
  const tokens = await dbRows<ApiTokenRow>(
    env.AUTH_DB!,
    `SELECT id, name, created_at, last_used_at, revoked_at
       FROM webhook_api_token
      WHERE user_id = ?
      ORDER BY created_at DESC, id DESC`,
    account.id,
  );
  return jsonResponse({
    configured: tokens.some((token) => token.revoked_at == null),
    tokens: tokens.map((token) => tokenView(token, account.tokenId)),
    limit: webhookQuotas(env).maxTokens,
  });
}

function tokenView(token: ApiTokenRow, currentId: string | undefined) {
  return {
    id: token.id,
    name: token.name,
    createdAt: Number(token.created_at),
    lastUsedAt: token.last_used_at == null ? null : Number(token.last_used_at),
    // Set while a revocation is still closing this token's live streams: the
    // token already authenticates nothing, and DELETE /token/<id> retries it.
    revokedAt: token.revoked_at == null ? null : Number(token.revoked_at),
    current: token.id === currentId,
  };
}

/**
 * Revoke one token, or with `tokenId` null every token of the account, without
 * ever losing the ability to retry. The rows are tombstoned first, so they stop
 * authenticating anything new; then the live streams they authenticated are
 * closed (only that token's, or all of the account's for revoke-all); only then
 * are the rows deleted. If a hub could not be reached the tombstone stays and
 * repeating the same request finishes the job.
 */
async function revokeTokens(
  env: WebhooksEnv,
  userId: string,
  tokenId: string | null,
): Promise<"revoked" | "not found" | "incomplete"> {
  const db = env.AUTH_DB!;
  const now = Date.now();
  const marked =
    tokenId === null
      ? await dbRows<{ id: string; token_hash: string }>(
          db,
          `UPDATE webhook_api_token SET revoked_at = COALESCE(revoked_at, ?)
            WHERE user_id = ?
            RETURNING id, token_hash`,
          now,
          userId,
        )
      : await dbRows<{ id: string; token_hash: string }>(
          db,
          `UPDATE webhook_api_token SET revoked_at = COALESCE(revoked_at, ?)
            WHERE id = ? AND user_id = ?
            RETURNING id, token_hash`,
          now,
          tokenId,
          userId,
        );
  if (tokenId !== null && !marked.length) return "not found";
  const closed = await revokeLiveStreams(
    env,
    userId,
    tokenId === null ? null : marked[0]!.token_hash,
  );
  if (!closed) return "incomplete";
  if (marked.length)
    await db
      .prepare(
        `DELETE FROM webhook_api_token
          WHERE user_id = ? AND revoked_at IS NOT NULL
            AND id IN (SELECT value FROM json_each(?))`,
      )
      .bind(userId, JSON.stringify(marked.map((row) => row.id)))
      .all();
  return "revoked";
}

function incompleteRevocation(): Response {
  return jsonResponse(
    { error: "token revoked, but live streams could not all be closed; retry the request" },
    502,
  );
}

async function accountRequest(req: Request, db: D1Database, userId: string): Promise<Response> {
  if (req.method !== "GET") return methodNotAllowed("GET");
  const account = await dbFirst<{ id: string; name: string; email: string }>(
    db,
    "SELECT id, name, email FROM auth_user WHERE id = ?",
    userId,
  );
  return account ? jsonResponse({ account }) : jsonResponse({ error: "unauthorized" }, 401);
}

async function listEndpoints(
  db: D1Database,
  userId: string,
  origin: string,
  env: WebhooksEnv,
): Promise<Response> {
  const day = utcDay();
  const endpoints = await dbRows<EndpointWithUsage>(
    db,
    `SELECT e.id, e.user_id, e.kind, e.name, e.repo, e.filters, e.secret_salt,
            e.previous_secret_salt, e.previous_secret_valid_until,
            e.created_at, e.updated_at, e.deleted_at,
            COALESCE(u.events, 0) AS events_today
       FROM webhook_endpoint e
       LEFT JOIN webhook_endpoint_daily_usage u
         ON u.endpoint_id = e.id AND u.day = ?
      WHERE e.user_id = ? AND e.deleted_at IS NULL
      ORDER BY e.created_at DESC`,
    day,
    userId,
  );
  const usage = await dbFirst<{ events: number }>(
    db,
    "SELECT events FROM webhook_daily_usage WHERE user_id = ? AND day = ?",
    userId,
    day,
  );
  const quota = webhookQuotas(env);
  return jsonResponse({
    // Stable account identity (survives token rotation); route spools are keyed by it.
    accountId: userId,
    endpoints: endpoints.map((endpoint) =>
      endpointView(endpoint, origin, Number(endpoint.events_today), quota),
    ),
    usage: {
      endpoints: endpoints.length,
      eventsToday: Number(usage?.events ?? 0),
      limits: quota,
    },
    experimental: true,
    billing: false,
  });
}

async function createEndpoint(
  req: Request,
  env: WebhooksEnv,
  userId: string,
  origin: string,
): Promise<Response> {
  const input = await readJson(req);
  if (!input) return jsonResponse({ error: "invalid JSON" }, 400);
  const kind = input.kind;
  if (kind !== "github" && kind !== "custom")
    return jsonResponse({ error: "kind must be github or custom" }, 400);
  const quota = webhookQuotas(env);
  const repo = cleanRepo(input.repo);
  if (input.repo != null && !repo) return jsonResponse({ error: "invalid repository" }, 400);
  const name = cleanName(input.name, `${kind} webhook`);
  const filterError = filterListError(input.filters);
  if (filterError) return jsonResponse({ error: filterError }, 400);
  const filters = endpointFilter(input.filters);
  const id = `wh_${randomToken(18)}`;
  const salt = randomToken(18);
  const now = Date.now();
  let inserted: Array<{ id: string }>;
  try {
    inserted = await dbRows<{ id: string }>(
      env.AUTH_DB!,
      `INSERT INTO webhook_endpoint
       (id, user_id, kind, name, repo, filters, secret_salt, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE (SELECT COUNT(*) FROM webhook_endpoint
                WHERE user_id = ? AND deleted_at IS NULL) < ?
       RETURNING id`,
      id,
      userId,
      kind,
      name,
      repo,
      JSON.stringify(filters),
      salt,
      now,
      now,
      userId,
      quota.maxEndpoints,
    );
  } catch {
    return jsonResponse({ error: "could not create endpoint" }, 500);
  }
  if (!inserted.length)
    return jsonResponse({ error: "endpoint quota exceeded", limit: quota.maxEndpoints }, 429);
  try {
    const secret = await deriveEndpointSecret(env.WEBHOOK_SECRET_KEY ?? "", id, salt);
    const endpoint = (await activeEndpoint(env.AUTH_DB!, id))!;
    return jsonResponse(
      { ...endpointView(endpoint, origin, 0, quota), secret, secretShownOnce: true },
      201,
    );
  } catch {
    await env
      .AUTH_DB!.prepare("UPDATE webhook_endpoint SET deleted_at = ? WHERE id = ?")
      .bind(Date.now(), id)
      .all();
    return unavailable();
  }
}

async function editEndpoint(
  req: Request,
  db: D1Database,
  endpoint: WebhookEndpointRow,
): Promise<Response> {
  const input = await readJson(req);
  if (!input) return jsonResponse({ error: "invalid JSON" }, 400);
  const name = input.name === undefined ? endpoint.name : cleanName(input.name, "");
  if (!name) return jsonResponse({ error: "name is required" }, 400);
  const repo = input.repo === undefined ? endpoint.repo : cleanRepo(input.repo);
  if (input.repo != null && !repo) return jsonResponse({ error: "invalid repository" }, 400);
  const filterError = filterListError(input.filters);
  if (filterError) return jsonResponse({ error: filterError }, 400);
  // Partial edit: only the filter keys present in the request change; an explicit
  // empty list or null clears that key, omitted keys keep their stored value.
  const stored = endpointFilter(JSON.parse(endpoint.filters));
  const patch =
    input.filters && typeof input.filters === "object"
      ? (input.filters as Record<string, unknown>)
      : {};
  const requested = endpointFilter(patch);
  const filters: Filter = {
    repos: "repos" in patch ? requested.repos : stored.repos,
    kinds: "kinds" in patch ? requested.kinds : stored.kinds,
    actions: "actions" in patch ? requested.actions : stored.actions,
  };
  const now = Date.now();
  await db
    .prepare(
      "UPDATE webhook_endpoint SET name = ?, repo = ?, filters = ?, updated_at = ? WHERE id = ?",
    )
    .bind(name, repo, JSON.stringify(filters), now, endpoint.id)
    .all();
  return jsonResponse({ updated: true, id: endpoint.id, name, repo, filters, updatedAt: now });
}

async function rotateEndpoint(env: WebhooksEnv, endpoint: WebhookEndpointRow): Promise<Response> {
  const salt = randomToken(18);
  const now = Date.now();
  const validUntil = now + webhookQuotas(env).rotationGraceSeconds * 1_000;
  await env
    .AUTH_DB!.prepare(
      `UPDATE webhook_endpoint
        SET previous_secret_salt = secret_salt,
            previous_secret_valid_until = ?, secret_salt = ?, updated_at = ?
      WHERE id = ?`,
    )
    .bind(validUntil, salt, now, endpoint.id)
    .all();
  try {
    const secret = await deriveEndpointSecret(env.WEBHOOK_SECRET_KEY ?? "", endpoint.id, salt);
    return jsonResponse({
      id: endpoint.id,
      secret,
      secretShownOnce: true,
      previousSecretValidUntil: validUntil,
    });
  } catch {
    return unavailable();
  }
}

async function deleteEndpoint(env: WebhooksEnv, endpoint: WebhookEndpointRow): Promise<Response> {
  const now = Date.now();
  // Already a tombstone: keep its original deleted_at and only retry the hub close.
  if (endpoint.deleted_at == null)
    await env
      .AUTH_DB!.prepare("UPDATE webhook_endpoint SET deleted_at = ?, updated_at = ? WHERE id = ?")
      .bind(now, now, endpoint.id)
      .all();
  const closed = await endpointStub(env, endpoint.id)
    .fetch("https://webhook.internal/_close", {
      method: "POST",
      headers: internalHeaders(endpoint.id),
    })
    .catch(() => null);
  if (!closed?.ok)
    return jsonResponse(
      { error: "endpoint deleted but live streams could not be closed; retry the delete" },
      502,
    );
  // The row and DO are deliberately retained: ids are never reused and seq never restarts.
  return new Response(null, { status: 204 });
}

async function testEndpoint(env: WebhooksEnv, endpoint: WebhookEndpointRow): Promise<Response> {
  const event: WebhookEvent =
    endpoint.kind === "github"
      ? {
          kind: "ping",
          action: "ping",
          repo: endpoint.repo ?? "test/*",
          private: true,
          sender: "agent-yes",
          hookId: 0,
        }
      : {
          kind: "custom",
          action: "test",
          repo: endpoint.repo ?? "",
          private: true,
          sender: "agent-yes",
          name: endpoint.name,
          body: '{"test":true}',
        };
  return recordEvent(env, endpoint.id, `test:${crypto.randomUUID()}`, event);
}

async function endpointLog(
  env: WebhooksEnv,
  endpoint: WebhookEndpointRow,
  url: URL,
): Promise<Response> {
  const inner = new URL("https://webhook.internal/_events");
  for (const key of ["limit", "since", "before"])
    if (url.searchParams.has(key)) inner.searchParams.set(key, url.searchParams.get(key)!);
  return endpointStub(env, endpoint.id).fetch(inner, { headers: internalHeaders(endpoint.id) });
}

async function endpointRequest(req: Request, env: WebhooksEnv, url: URL): Promise<Response> {
  const route = parseEndpointRoute(url.pathname);
  if (!route || !ID_RE.test(route.id)) return jsonResponse({ error: "not found" }, 404);
  if (route.action === "stream") {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return new Response("expected websocket", { status: 426 });
    const headers = new Headers(req.headers);
    headers.set("x-agent-yes-webhook-id", route.id);
    return endpointStub(env, route.id).fetch(new Request(req, { headers }));
  }
  if (route.action === "mcp")
    return jsonResponse({ error: "MCP is not available during the experiment" }, 501);
  if (req.method !== "POST") return methodNotAllowed("POST");
  if (!env.AUTH_DB) return unavailable();
  const endpoint = await activeEndpoint(env.AUTH_DB, route.id);
  if (!endpoint || endpoint.kind !== route.action)
    return jsonResponse({ error: "webhook not found" }, 404);
  if (!env.WEBHOOK_SECRET_KEY || env.WEBHOOK_SECRET_KEY.length < 32) return unavailable();
  const length = Number(req.headers.get("content-length"));
  if (Number.isFinite(length) && length > MAX_BODY)
    return jsonResponse({ error: "payload too large" }, 413);
  const body = await readBoundedBody(req, MAX_BODY);
  if (!body) return jsonResponse({ error: "payload too large" }, 413);
  const signature =
    endpoint.kind === "github"
      ? req.headers.get("x-hub-signature-256")
      : (req.headers.get("x-signature-256") ?? req.headers.get("x-agent-yes-signature-256"));
  if (!(await validEndpointSignature(env, endpoint, signature, body)))
    return jsonResponse({ error: "bad signature" }, 401);

  let event: WebhookEvent | null;
  if (endpoint.kind === "github") {
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return jsonResponse({ error: "invalid JSON" }, 400);
    }
    const githubEvent = req.headers.get("x-github-event");
    if (isDuplicateActionsCheck(githubEvent, payload))
      return jsonResponse({ ignored: "duplicate GitHub Actions check_suite" }, 202);
    event = summarize(githubEvent, payload);
    if (!event) return jsonResponse({ ignored: true }, 202);
    if (endpoint.repo && endpoint.repo.toLowerCase() !== event.repo.toLowerCase())
      return jsonResponse({ error: "repository does not match endpoint" }, 403);
  } else {
    const text = new TextDecoder().decode(body);
    // A signed but malformed body is a sender bug: reject it before anything is recorded
    // or any quota is reserved. Any valid JSON value (null, true, 123, "hi", [], {}) is fine.
    try {
      JSON.parse(text);
    } catch {
      return jsonResponse({ error: "invalid JSON body" }, 400);
    }
    event = customEvent(text, req.headers, endpoint);
  }
  const filter = endpointFilter(JSON.parse(endpoint.filters));
  if (hasFilter(filter) && !matches(filter, event as never))
    return jsonResponse({ ignored: "filtered" }, 202);
  const delivery =
    req.headers.get("x-github-delivery") ??
    req.headers.get("x-agent-yes-delivery") ??
    req.headers.get("x-webhook-id") ??
    crypto.randomUUID();
  return recordEvent(env, endpoint.id, delivery.slice(0, 300), event);
}

async function validEndpointSignature(
  env: WebhooksEnv,
  endpoint: WebhookEndpointRow,
  header: string | null,
  body: ArrayBuffer,
): Promise<boolean> {
  const current = await deriveEndpointSecret(
    env.WEBHOOK_SECRET_KEY!,
    endpoint.id,
    endpoint.secret_salt,
  );
  if (await verifyGithubSignature(current, header, body)) return true;
  if (
    !endpoint.previous_secret_salt ||
    !endpoint.previous_secret_valid_until ||
    endpoint.previous_secret_valid_until < Date.now()
  )
    return false;
  const previous = await deriveEndpointSecret(
    env.WEBHOOK_SECRET_KEY!,
    endpoint.id,
    endpoint.previous_secret_salt,
  );
  return verifyGithubSignature(previous, header, body);
}

async function recordEvent(
  env: WebhooksEnv,
  endpointId: string,
  delivery: string,
  event: WebhookEvent,
): Promise<Response> {
  return endpointStub(env, endpointId).fetch("https://webhook.internal/_record", {
    method: "POST",
    headers: { ...internalHeaders(endpointId), "Content-Type": "application/json" },
    body: JSON.stringify({ delivery, event }),
  });
}

function endpointStub(env: WebhooksEnv, endpointId: string) {
  return env.WEBHOOK_HUB.get(env.WEBHOOK_HUB.idFromName(endpointId));
}

function internalHeaders(endpointId: string): Record<string, string> {
  return { "x-agent-yes-webhook-id": endpointId };
}

async function accountFromRequest(
  req: Request,
  env: WebhooksEnv,
  { allowRevoked = false }: { allowRevoked?: boolean } = {},
): Promise<Account | null> {
  const authorization = req.headers.get("authorization") ?? "";
  const bearer = /^Bearer\s+(\S+)$/i.exec(authorization)?.[1];
  if (bearer && env.AUTH_DB) {
    const hash = await sha256(bearer);
    const row = await dbFirst<{ id: string; user_id: string; revoked_at: number | null }>(
      env.AUTH_DB,
      "SELECT id, user_id, revoked_at FROM webhook_api_token WHERE token_hash = ?",
      hash,
    );
    if (!row) return null;
    // A tombstone is only accepted where the caller opts in (retrying its own revocation).
    if (row.revoked_at != null) {
      return allowRevoked
        ? { id: row.user_id, via: "token", tokenId: row.id, tokenHash: hash, revoked: true }
        : null;
    }
    void env.AUTH_DB.prepare("UPDATE webhook_api_token SET last_used_at = ? WHERE token_hash = ?")
      .bind(Date.now(), hash)
      .all();
    return { id: row.user_id, via: "token", tokenId: row.id, tokenHash: hash };
  }
  return sessionAccount(req, env);
}

async function sessionAccount(req: Request, env: WebhooksEnv): Promise<Account | null> {
  try {
    const session = await betterAuth(authOptions(env)).api.getSession({ headers: req.headers });
    return session?.user?.id ? { id: session.user.id, via: "session" } : null;
  } catch {
    return null;
  }
}

async function validMutationOrigin(
  req: Request,
  env: WebhooksEnv,
  account: Account,
): Promise<boolean> {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method) || account.via === "token") return true;
  try {
    return req.headers.get("origin") === authOrigin(env);
  } catch {
    return false;
  }
}

async function ownedEndpoint(
  db: D1Database,
  endpointId: string,
  userId: string,
): Promise<WebhookEndpointRow | null> {
  const endpoint = await activeEndpoint(db, endpointId);
  return endpoint?.user_id === userId ? endpoint : null;
}

function endpointView(
  endpoint: WebhookEndpointRow,
  origin: string,
  eventsToday: number,
  quota: ReturnType<typeof webhookQuotas>,
) {
  const baseUrl = `${origin}/api/webhook/${endpoint.id}`;
  return {
    id: endpoint.id,
    kind: endpoint.kind,
    name: endpoint.name,
    repo: endpoint.repo,
    filters: endpointFilter(JSON.parse(endpoint.filters)),
    baseUrl,
    url: `${baseUrl}/${endpoint.kind}`,
    streamUrl: `${baseUrl}/github/stream`.replace(/^http/, "ws"),
    eventsToday,
    retentionDays: quota.retentionDays,
    createdAt: endpoint.created_at,
    updatedAt: endpoint.updated_at,
    previousSecretValidUntil: endpoint.previous_secret_valid_until,
  };
}

function parseEndpointRoute(
  pathname: string,
): { id: string; action: WebhookKind | "stream" | "mcp" } | null {
  const parts = pathname.split("/").filter(Boolean);
  // Canonical gh-live-compatible layout: <base>/github, <base>/github/stream, <base>/mcp.
  if (parts[0] === "api" && parts[1] === "webhook" && ID_RE.test(parts[2] ?? "")) {
    if (parts[3] === "github" && parts[4] === "stream" && parts.length === 5)
      return { id: parts[2]!, action: "stream" };
    if (parts[3] === "mcp" && parts.length === 4) return { id: parts[2]!, action: "mcp" };
    if ((parts[3] === "github" || parts[3] === "custom") && parts.length === 4)
      return { id: parts[2]!, action: parts[3] };
  }
  // Friendly delivery aliases retained for URLs that lead with the provider.
  if (
    parts[0] === "api" &&
    parts[1] === "webhook" &&
    (parts[2] === "github" || parts[2] === "custom") &&
    ID_RE.test(parts[3] ?? "") &&
    parts.length === 4
  )
    return { id: parts[3]!, action: parts[2] };
  return null;
}

function endpointFilter(value: unknown): Filter {
  const filter = cleanFilter(value);
  return { repos: filter.repos, kinds: filter.kinds, actions: filter.actions };
}

function hasFilter(filter: Filter): boolean {
  return Boolean(filter.repos?.length || filter.kinds?.length || filter.actions?.length);
}

function cleanRepo(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string") return null;
  const repo = value.trim();
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ? repo : null;
}

function cleanName(value: unknown, fallback: string): string {
  return (typeof value === "string" ? value.trim() : fallback).slice(0, 100);
}

function cleanTokenName(value: unknown): string {
  const name = typeof value === "string" ? value.trim().slice(0, 100) : "";
  return name || "CLI token";
}

async function readJson(req: Request): Promise<Record<string, any> | null> {
  try {
    const value = await req.json();
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, any>)
      : null;
  } catch {
    return null;
  }
}

function unauthorized(origin: string): Response {
  return jsonResponse(
    {
      error: "sign in required",
      signIn: `${origin}/auth/`,
      message: "Sign in to your agent-yes account before using webhooks.",
    },
    401,
    { "WWW-Authenticate": 'Bearer realm="agent-yes"' },
  );
}

function unavailable(): Response {
  return jsonResponse({ error: "webhooks not configured" }, 503);
}

function methodNotAllowed(allow: string): Response {
  return jsonResponse({ error: "method not allowed" }, 405, { Allow: allow });
}

/** Read a request body incrementally, cancelling as soon as it exceeds `max` bytes. */
async function readBoundedBody(req: Request, max: number): Promise<ArrayBuffer | null> {
  if (!req.body) return new ArrayBuffer(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

/**
 * Close live subscriber sockets on every endpoint the account owns: with a token
 * hash only the sockets that token authenticated (the account's other machines
 * stay connected), with null every socket (revoke-all).
 */
async function revokeLiveStreams(
  env: WebhooksEnv,
  userId: string,
  tokenHash: string | null,
): Promise<boolean> {
  // Failures are surfaced (the caller returns an error) so a revocation that could
  // not reach a hub is never reported as complete; the token row is kept as a
  // tombstone, so a retry of the same request only has to finish closing the sockets.
  let rows: { id: string }[];
  try {
    rows = await dbRows<{ id: string }>(
      env.AUTH_DB!,
      "SELECT id FROM webhook_endpoint WHERE user_id = ? AND deleted_at IS NULL",
      userId,
    );
  } catch {
    return false;
  }
  const results = await Promise.allSettled(
    rows.map((row) =>
      endpointStub(env, row.id).fetch("https://webhook.internal/_revoke", {
        method: "POST",
        headers: tokenHash
          ? { ...internalHeaders(row.id), [REVOKED_TOKEN_HEADER]: tokenHash }
          : internalHeaders(row.id),
      }),
    ),
  );
  return results.every((result) => result.status === "fulfilled" && result.value.ok);
}
