// Shared fixture for the remote MCP edge tests (mcp-*.bun.spec.ts): an
// in-memory D1-compatible SQLite with both migrations, synthetic Google-backed
// users with signed session cookies, and a fake Durable Object namespace that
// runs the REAL McpRelay class against an in-memory state. Synthetic data only.

import { Database } from "bun:sqlite";
import { betterAuth } from "better-auth";
import { serializeSignedCookie } from "better-call";
import { authOptions } from "../../lab/ui/cf/auth";
import { McpRelay, type McpEnv, type RelayState } from "../../lab/ui/cf/mcpRelay";
import { sha256b64url } from "../../lab/ui/cf/mcpAuth";

export const ORIGIN = "https://agent-yes.com";

const databases: Database[] = [];
export function closeDatabases() {
  for (const db of databases.splice(0)) db.close();
}

/** A hibernatable server socket, as far as McpRelay can tell. */
export class FakeServerSocket {
  attachment: unknown = null;
  sent: string[] = [];
  closed: { code: number; reason: string } | null = null;
  tags: string[] = [];
  onSend?: (s: string) => void;
  serializeAttachment(v: unknown) {
    this.attachment = structuredClone(v);
  }
  deserializeAttachment() {
    return structuredClone(this.attachment);
  }
  send(s: string) {
    if (this.closed) throw new Error("socket closed");
    this.sent.push(s);
    this.onSend?.(s);
  }
  close(code: number, reason: string) {
    this.closed ??= { code, reason };
  }
  frames() {
    return this.sent.filter((s) => s !== "pong").map((s) => JSON.parse(s));
  }
}

export class FakeState implements RelayState {
  socks: FakeServerSocket[] = [];
  store = new Map<string, unknown>();
  acceptWebSocket(ws: WebSocket, tags: string[] = []) {
    const s = ws as unknown as FakeServerSocket;
    s.tags = tags;
    this.socks.push(s);
  }
  getWebSockets(tag?: string) {
    return this.socks.filter(
      (s) => !s.closed && (!tag || s.tags.includes(tag)),
    ) as unknown as WebSocket[];
  }
  storage = {
    get: async <T>(k: string) => this.store.get(k) as T | undefined,
    put: async (k: string, v: unknown) => {
      this.store.set(k, structuredClone(v));
    },
  };
}

export interface DoCall {
  name: string;
  path: string;
  headers: Headers;
}

/** MCP_RELAY binding whose objects are real McpRelay instances. The /_host
 *  upgrade is recorded (Bun can't build a 101 response); tests attach a fake
 *  socket with `relay.attachHost` exactly as the DO does after the upgrade. */
export function fakeRelayNamespace() {
  const objects = new Map<string, { relay: McpRelay; state: FakeState }>();
  const calls: DoCall[] = [];
  const obj = (name: string) => {
    let o = objects.get(name);
    if (!o) {
      const state = new FakeState();
      o = { state, relay: new McpRelay(state) };
      objects.set(name, o);
    }
    return o;
  };
  const ns = {
    idFromName: (n: string) => n,
    get: (name: string) => ({
      fetch: async (input: string, init?: RequestInit) => {
        const req = new Request(input, init);
        const path = new URL(req.url).pathname;
        calls.push({ name, path, headers: req.headers });
        if (path === "/_host") return new Response("upgraded", { status: 200 });
        return obj(name).relay.fetch(req);
      },
    }),
  };
  return { ns: ns as unknown as DurableObjectNamespace, objects, calls, obj };
}

export async function fixture() {
  const db = new Database(":memory:");
  databases.push(db);
  for (const m of ["0001_better_auth.sql", "0002_mcp_relay.sql"]) {
    db.exec(await Bun.file(new URL(`../../lab/ui/cf/migrations/${m}`, import.meta.url)).text());
  }
  const prepare = (query: string, values: unknown[] = []) => ({
    bind: (...bound: unknown[]) => prepare(query, bound),
    async all() {
      const results = db.prepare(query).all(...(values as any[]));
      return { results, meta: {} };
    },
  });
  const relay = fakeRelayNamespace();
  const env: McpEnv = {
    AUTH_DB: {
      prepare: prepare as never,
      batch: (async (statements: ReturnType<typeof prepare>[]) =>
        Promise.all(statements.map((s) => s.all()))) as never,
      exec: async (query: string) => db.exec(query),
    },
    BETTER_AUTH_SECRET: "synthetic-auth-test-secret-0000000000000000",
    GOOGLE_CLIENT_ID: "synthetic-google-client",
    GOOGLE_CLIENT_SECRET: "synthetic-google-secret",
    MCP_RELAY: relay.ns,
  };
  const ctx = await betterAuth(authOptions(env)).$context;
  /** A Google-backed user with a signed session cookie. */
  const user = async (label: string) => {
    const u = await ctx.internalAdapter.createUser(
      { name: label, email: `${label}@example.com`, emailVerified: true },
      { method: "oauth", oauth: { providerId: "google" } },
    );
    const session = await ctx.internalAdapter.createSession(u.id);
    const cookie = (
      await serializeSignedCookie(
        ctx.authCookies.sessionToken.name,
        session.token,
        env.BETTER_AUTH_SECRET!,
      )
    ).split(";")[0]!;
    return { id: u.id, email: `${label}@example.com`, cookie };
  };
  return { db, env, relay, user };
}

export const verifier = () => `v-${crypto.randomUUID()}-${crypto.randomUUID()}`.slice(0, 64);

export async function registerClient(
  fetcher: (r: Request) => Promise<Response>,
  redirect = "https://client.example/callback",
  name = "Example Client",
) {
  const res = await fetcher(
    new Request(`${ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: name, redirect_uris: [redirect] }),
    }),
  );
  if (res.status !== 201) throw new Error(`register ${res.status}`);
  return ((await res.json()) as { client_id: string }).client_id;
}

export function authorizeQuery(
  clientId: string,
  challenge: string,
  extra: Record<string, string> = {},
) {
  return new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: "https://client.example/callback",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st-1",
    scope: "ay:read ay:write",
    resource: `${ORIGIN}/mcp`,
    ...extra,
  });
}

/** Run register → consent → token for `cookie`, returning the token response. */
export async function oauthLogin(
  fetcher: (r: Request) => Promise<Response>,
  cookie: string,
  opts: { write?: boolean; scope?: string } = {},
) {
  const clientId = await registerClient(fetcher);
  const v = verifier();
  const q = authorizeQuery(
    clientId,
    await sha256b64url(v),
    opts.scope ? { scope: opts.scope } : {},
  );
  const form = new URLSearchParams(q);
  form.set("decision", "allow");
  if (opts.write !== false) form.set("write", "1");
  const consent = await fetcher(
    new Request(`${ORIGIN}/oauth/authorize`, {
      method: "POST",
      headers: {
        Origin: ORIGIN,
        Cookie: cookie,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    }),
  );
  const loc = new URL(consent.headers.get("Location")!);
  const code = loc.searchParams.get("code")!;
  const tok = await fetcher(
    new Request(`${ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://client.example/callback",
        client_id: clientId,
        code_verifier: v,
      }).toString(),
    }),
  );
  return {
    clientId,
    ...((await tok.json()) as { access_token: string; refresh_token: string; scope: string }),
  };
}

export const rpc = (token: string, body: unknown) =>
  new Request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  });

/** Count rows in a table (assertions on persisted state). */
export const count = (db: Database, table: string) =>
  (db.query(`select count(*) as n from "${table}"`).get() as { n: number }).n;
