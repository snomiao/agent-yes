// OAuth 2.1 for https://agent-yes.com/mcp: discovery, dynamic registration,
// consent gated on the Google session, PKCE code exchange, refresh rotation,
// revocation, and the /mcp bearer gate. Synthetic data, no network.
import { afterEach, describe, expect, it } from "bun:test";
import { getMigrations } from "better-auth/db/migration";
import worker, { type Env } from "../../lab/ui/cf/worker";
import { authOptions } from "../../lab/ui/cf/auth";
import {
  MAX_UNUSED_CLIENTS,
  RATE_LIMIT,
  clientKey,
  redirectUriAllowed,
  redirectUriMatches,
  sha256b64url,
} from "../../lab/ui/cf/mcpAuth";
import {
  ORIGIN,
  authorizeQuery,
  closeDatabases,
  count,
  fixture,
  oauthLogin,
  registerClient,
  rpc,
  verifier,
} from "./mcpFixture";

afterEach(closeDatabases);

async function setup() {
  const f = await fixture();
  const env = { ...f.env, ASSETS: { fetch: async () => new Response("asset") } } as unknown as Env;
  const fetcher = (r: Request) => worker.fetch(r, env);
  return { ...f, fetcher };
}

const form = (path: string, body: Record<string, string>, headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(body).toString(),
  });

describe("remote MCP: discovery and registration", () => {
  it("keeps the Better Auth schema check green with the MCP tables added", async () => {
    const { db, env } = await fixture();
    const options = authOptions(env);
    options.database = db;
    const migration = await getMigrations(options);
    expect(migration.toBeCreated).toEqual([]);
    expect(migration.toBeAdded).toEqual([]);
  });

  it("publishes protected-resource and authorization-server metadata", async () => {
    const { fetcher } = await setup();
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const res = await fetcher(new Request(`${ORIGIN}${path}`));
      expect(res.status).toBe(200);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(await res.json()).toMatchObject({
        resource: `${ORIGIN}/mcp`,
        authorization_servers: [ORIGIN],
        scopes_supported: ["ay:read", "ay:write"],
      });
    }
    const as = (await (
      await fetcher(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`))
    ).json()) as Record<string, unknown>;
    expect(as).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      registration_endpoint: `${ORIGIN}/oauth/register`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
    const pre = await fetcher(new Request(`${ORIGIN}/oauth/token`, { method: "OPTIONS" }));
    expect(pre.status).toBe(204);
    expect(pre.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
  });

  it("serves MCP routes on the canonical origin only", async () => {
    const { fetcher } = await setup();
    for (const host of ["https://s.agent-yes.com", "https://lab.agent-yes.com"]) {
      // s. answers 404; the lab host serves its own static tree. Neither is MCP.
      const res = await fetcher(new Request(`${host}/.well-known/oauth-authorization-server`));
      expect(await res.text()).not.toContain("issuer");
      expect((await fetcher(new Request(`${host}/mcp`, { method: "POST" }))).status).not.toBe(401);
    }
    // Unrelated paths still reach the static console.
    expect(await (await fetcher(new Request(`${ORIGIN}/w/`))).text()).toBe("asset");
  });

  it("registers public clients and refuses unsafe redirect URIs", async () => {
    const { fetcher, db } = await setup();
    const res = await fetcher(
      new Request(`${ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Example\u0000 Client",
          redirect_uris: [
            "https://client.example/cb",
            "http://127.0.0.1:33418/cb",
            "example.app:/cb",
          ],
          token_endpoint_auth_method: "client_secret_post",
        }),
      }),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.client_id).toMatch(/^ayc_/);
    expect(body.token_endpoint_auth_method).toBe("none");
    expect(body.client_name).toBe("Example Client");
    expect(count(db, "mcp_client")).toBe(1);

    for (const redirect_uris of [
      [],
      ["http://client.example/cb"],
      ["javascript:alert(1)"],
      ["https://client.example/cb#frag"],
      ["https://user:pw@client.example/cb"],
      "https://client.example/cb",
    ]) {
      const bad = await fetcher(
        new Request(`${ORIGIN}/oauth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ redirect_uris }),
        }),
      );
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as { error: string }).error).toBe("invalid_redirect_uri");
    }
    const notJson = await fetcher(
      form("/oauth/register", { redirect_uris: "x" }, { "Content-Type": "application/json" }),
    );
    expect(notJson.status).toBe(400);
    expect((await fetcher(new Request(`${ORIGIN}/oauth/register`))).status).toBe(405);
    expect(count(db, "mcp_client")).toBe(1);
  });

  it("rate-limits open registration per client network, with a global cap", async () => {
    const { fetcher, db } = await setup();
    const reg = (ip: string) =>
      fetcher(
        new Request(`${ORIGIN}/oauth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
          body: JSON.stringify({ redirect_uris: ["https://client.example/cb"] }),
        }),
      );
    for (let i = 0; i < RATE_LIMIT.register; i++) expect((await reg("192.0.2.7")).status).toBe(201);
    const limited = await reg("192.0.2.7");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe(String(RATE_LIMIT.windowMs / 1000));
    expect((await reg("192.0.2.8")).status).toBe(201);

    // Registrations that never reached a consent are capped globally, so
    // rotating addresses can't grow the table without bound.
    db.exec(`delete from "mcp_client"; delete from "mcp_rate_limit"`);
    db.exec(
      `with recursive n(i) as (select 1 union all select i + 1 from n where i < ${MAX_UNUSED_CLIENTS})
       insert into "mcp_client" select 'ayc_fill' || i, 'filler', '[]', ${Date.now()}, null from n`,
    );
    expect((await reg("203.0.113.9")).status).toBe(429);
    db.exec(`update "mcp_client" set "lastUsedAt" = 1 where "id" = 'ayc_fill1'`);
    expect((await reg("203.0.113.9")).status).toBe(201);
  });

  it("buckets IPv6 clients by /64", () => {
    const key = (ip: string | null) =>
      clientKey(new Request(ORIGIN, ip ? { headers: { "CF-Connecting-IP": ip } } : undefined));
    expect(key("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(key("2001:db8:1:2:ffff:1:2:3")).toBe("2001:db8:1:2::/64");
    expect(key("2001:0db8:0001:0002::")).toBe("2001:db8:1:2::/64");
    expect(key("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(key("::1")).toBe("0:0:0:0::/64");
    expect(key("192.0.2.1")).toBe("192.0.2.1");
    expect(key(null)).toBe("unknown");
  });

  it("prunes day-old registrations that never got a consent, and keeps used ones", async () => {
    const { fetcher, db } = await setup();
    const old = Date.now() - 2 * 24 * 60 * 60 * 1000;
    db.exec(`insert into "mcp_client" values ('ayc_stale', 'stale', '[]', ${old}, null)`);
    db.exec(`insert into "mcp_client" values ('ayc_used', 'used', '[]', ${old}, ${old})`);
    await registerClient(fetcher);
    const ids = (db.query(`select "id" from "mcp_client"`).all() as { id: string }[]).map(
      (r) => r.id,
    );
    expect(ids).toContain("ayc_used");
    expect(ids).not.toContain("ayc_stale");
  });

  it("matches loopback redirects on any port, everything else exactly", () => {
    expect(redirectUriAllowed("http://localhost:9/cb")).toBe(true);
    expect(redirectUriAllowed("http://[::1]/cb")).toBe(true);
    expect(redirectUriAllowed("data:text/html,x")).toBe(false);
    expect(redirectUriAllowed("not a url")).toBe(false);
    expect(redirectUriMatches(["http://127.0.0.1:1000/cb"], "http://127.0.0.1:2000/cb")).toBe(true);
    expect(redirectUriMatches(["http://127.0.0.1:1000/cb"], "http://127.0.0.1:2000/other")).toBe(
      false,
    );
    expect(redirectUriMatches(["https://client.example/cb"], "https://client.example/cb2")).toBe(
      false,
    );
    expect(redirectUriMatches(["https://client.example/cb"], "https://127.0.0.1/cb")).toBe(false);
    expect(redirectUriMatches(["garbage"], "http://127.0.0.1/cb")).toBe(false);
    expect(redirectUriMatches([], "::")).toBe(false);
  });
});

describe("remote MCP: authorization endpoint", () => {
  it("sends a signed-out browser through Google sign-in and back", async () => {
    const { fetcher } = await setup();
    const clientId = await registerClient(fetcher);
    const q = authorizeQuery(clientId, await sha256b64url(verifier()));
    const res = await fetcher(new Request(`${ORIGIN}/oauth/authorize?${q}`));
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get("Location")!);
    expect(to.pathname).toBe("/auth/");
    expect(to.searchParams.get("returnTo")).toBe(`/oauth/authorize?${q}`);
  });

  it("shows an escaped consent page that cannot be framed", async () => {
    const { fetcher, user } = await setup();
    const alice = await user("alice");
    const clientId = await registerClient(fetcher, undefined, `<img src=x onerror=alert(1)>`);
    const q = authorizeQuery(clientId, await sha256b64url(verifier()));
    const res = await fetcher(
      new Request(`${ORIGIN}/oauth/authorize?${q}`, { headers: { Cookie: alice.cookie } }),
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("alice@example.com");
    expect(html).toContain("client.example");
    expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
  });

  it("shows request errors as a page and never redirects automatically", async () => {
    const { fetcher, user } = await setup();
    const alice = await user("alice");
    const clientId = await registerClient(fetcher);
    const c = await sha256b64url(verifier());
    // Signed in or not: open registration means an automatic error redirect
    // to a registered URI would be an open redirector.
    for (const cookie of [alice.cookie, ""]) {
      for (const q of [
        authorizeQuery("ayc_unknown", c),
        authorizeQuery(clientId, c, { redirect_uri: "https://evil.example/callback" }),
        authorizeQuery(clientId, c, { response_type: "token" }),
        authorizeQuery(clientId, c, { code_challenge_method: "plain" }),
        authorizeQuery(clientId, c, { code_challenge: "short" }),
        authorizeQuery(clientId, c, { resource: "https://other.example/mcp" }),
        authorizeQuery(clientId, c, { scope: "openid email" }),
      ]) {
        const res = await fetcher(
          new Request(`${ORIGIN}/oauth/authorize?${q}`, { headers: { Cookie: cookie } }),
        );
        expect(res.status).toBe(400);
        expect(res.headers.get("Location")).toBeNull();
        expect(await res.text()).toContain("Cannot connect");
      }
    }
  });

  it("serves its pages with a referrer policy under which browsers send Origin", async () => {
    // Under no-referrer a browser sends `Origin: null` on a same-origin form
    // post, and the Origin check would refuse every Allow click.
    const { fetcher, user } = await setup();
    const alice = await user("alice");
    const clientId = await registerClient(fetcher);
    const q = authorizeQuery(clientId, await sha256b64url(verifier()));
    const res = await fetcher(
      new Request(`${ORIGIN}/oauth/authorize?${q}`, { headers: { Cookie: alice.cookie } }),
    );
    expect(res.headers.get("Referrer-Policy")).toBe("same-origin");
    const post = await fetcher(
      form(
        "/oauth/authorize",
        { ...Object.fromEntries(q), decision: "allow" },
        { Cookie: alice.cookie, Origin: "null" },
      ),
    );
    expect(post.status).toBe(403);
  });

  it("requires a same-origin post and a live session to grant", async () => {
    const { fetcher, user, db } = await setup();
    const alice = await user("alice");
    const clientId = await registerClient(fetcher);
    const body = Object.fromEntries(authorizeQuery(clientId, await sha256b64url(verifier())));
    const post = (headers: Record<string, string>, extra: Record<string, string> = {}) =>
      fetcher(
        form("/oauth/authorize", { ...body, decision: "allow", write: "1", ...extra }, headers),
      );

    expect((await post({ Cookie: alice.cookie, Origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ Cookie: alice.cookie })).status).toBe(403);
    expect((await post({ Origin: ORIGIN })).status).toBe(401);
    expect(count(db, "mcp_code")).toBe(0);

    const deny = await post({ Cookie: alice.cookie, Origin: ORIGIN }, { decision: "deny" });
    expect(new URL(deny.headers.get("Location")!).searchParams.get("error")).toBe("access_denied");
    expect(count(db, "mcp_code")).toBe(0);

    const ok = await post({ Cookie: alice.cookie, Origin: ORIGIN });
    const to = new URL(ok.headers.get("Location")!);
    expect(to.searchParams.get("code")).toMatch(/^ayac_/);
    expect(to.searchParams.get("state")).toBe("st-1");
    expect(to.searchParams.get("iss")).toBe(ORIGIN);
    expect(count(db, "mcp_code")).toBe(1);
    // Codes are stored hashed.
    expect(JSON.stringify(db.query(`select * from "mcp_code"`).all())).not.toContain(
      to.searchParams.get("code")!,
    );
    expect(
      (await fetcher(new Request(`${ORIGIN}/oauth/authorize`, { method: "PUT" }))).status,
    ).toBe(405);
  });
});

describe("remote MCP: token endpoint", () => {
  it("exchanges a code once, only with the right verifier, client and redirect", async () => {
    const { fetcher, user } = await setup();
    const alice = await user("alice");
    const clientId = await registerClient(fetcher);
    const v = verifier();
    const body = Object.fromEntries(authorizeQuery(clientId, await sha256b64url(v)));
    const codeFor = async () => {
      const r = await fetcher(
        form(
          "/oauth/authorize",
          { ...body, decision: "allow" },
          { Cookie: alice.cookie, Origin: ORIGIN },
        ),
      );
      return new URL(r.headers.get("Location")!).searchParams.get("code")!;
    };
    const exchange = (code: string, over: Record<string, string> = {}) =>
      fetcher(
        form("/oauth/token", {
          grant_type: "authorization_code",
          code,
          redirect_uri: "https://client.example/callback",
          client_id: clientId,
          code_verifier: v,
          ...over,
        }),
      );

    // A wrong verifier burns the code: it cannot be retried with the right one.
    const burnt = await codeFor();
    const wrong = await exchange(burnt, { code_verifier: verifier() });
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as { error: string }).error).toBe("invalid_grant");
    expect((await exchange(burnt)).status).toBe(400);

    expect((await exchange(await codeFor(), { client_id: "ayc_other" })).status).toBe(400);
    expect(
      (await exchange(await codeFor(), { redirect_uri: "https://client.example/x" })).status,
    ).toBe(400);
    expect((await exchange(await codeFor(), { code_verifier: "short" })).status).toBe(400);

    const code = await codeFor();
    const ok = await exchange(code);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toBe("no-store");
    const tok = (await ok.json()) as Record<string, unknown>;
    expect(tok).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "ay:read" });
    expect(String(tok.access_token)).toMatch(/^ayat_/);
    expect(String(tok.refresh_token)).toMatch(/^ayrt_/);
    // Replay.
    expect((await exchange(code)).status).toBe(400);

    const unsupported = await fetcher(form("/oauth/token", { grant_type: "password" }));
    expect(((await unsupported.json()) as { error: string }).error).toBe("unsupported_grant_type");
    expect((await fetcher(form("/oauth/token", { grant_type: "refresh_token" }))).status).toBe(400);
    expect((await fetcher(new Request(`${ORIGIN}/oauth/token`))).status).toBe(405);
  });

  it("rejects an expired code", async () => {
    const { fetcher, user, db } = await setup();
    const alice = await user("alice");
    const clientId = await registerClient(fetcher);
    const v = verifier();
    const body = Object.fromEntries(authorizeQuery(clientId, await sha256b64url(v)));
    const r = await fetcher(
      form(
        "/oauth/authorize",
        { ...body, decision: "allow" },
        { Cookie: alice.cookie, Origin: ORIGIN },
      ),
    );
    const code = new URL(r.headers.get("Location")!).searchParams.get("code")!;
    db.exec(`update "mcp_code" set "expiresAt" = 1`);
    const res = await fetcher(
      form("/oauth/token", {
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://client.example/callback",
        client_id: clientId,
        code_verifier: v,
      }),
    );
    expect(res.status).toBe(400);
  });

  it("rotates refresh tokens and retires the previous access token", async () => {
    const { fetcher, user } = await setup();
    const alice = await user("alice");
    const t1 = await oauthLogin(fetcher, alice.cookie);
    expect(t1.scope).toBe("ay:read ay:write");
    const refresh = (token: string, extra: Record<string, string> = {}) =>
      fetcher(
        form("/oauth/token", {
          grant_type: "refresh_token",
          refresh_token: token,
          client_id: t1.clientId,
          ...extra,
        }),
      );

    // Another client cannot use (or burn) this client's refresh token.
    expect((await refresh(t1.refresh_token, { client_id: "ayc_other" })).status).toBe(400);
    const r1 = await refresh(t1.refresh_token);
    expect(r1.status).toBe(200);
    const t2 = (await r1.json()) as { access_token: string; refresh_token: string; scope: string };
    expect(t2.refresh_token).not.toBe(t1.refresh_token);
    expect(
      (await fetcher(rpc(t1.access_token, { jsonrpc: "2.0", id: 1, method: "ping" }))).status,
    ).toBe(401);
    expect(
      (await fetcher(rpc(t2.access_token, { jsonrpc: "2.0", id: 1, method: "ping" }))).status,
    ).toBe(200);
    // The old refresh token is gone.
    expect((await refresh(t1.refresh_token)).status).toBe(400);
    const t0 = t1;

    // Narrowing applies to that access token only; the grant keeps its scope
    // (RFC 6749 §6), and nothing beyond the grant is ever issued.
    const narrow = await fetcher(
      form("/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: t2.refresh_token,
        client_id: t0.clientId,
        scope: "ay:read",
      }),
    );
    const t3 = (await narrow.json()) as { refresh_token: string; scope: string };
    expect(t3.scope).toBe("ay:read");
    const back = await fetcher(
      form("/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: t3.refresh_token,
        client_id: t0.clientId,
      }),
    );
    const t4 = (await back.json()) as { refresh_token: string; scope: string };
    expect(t4.scope).toBe("ay:read ay:write");

    const ro = await oauthLogin(fetcher, alice.cookie, { write: false });
    const widen = await fetcher(
      form("/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: ro.refresh_token,
        client_id: ro.clientId,
        scope: "ay:write",
      }),
    );
    expect(((await widen.json()) as { error: string }).error).toBe("invalid_scope");
  });

  it("revokes the whole grant from either token", async () => {
    const { fetcher, user } = await setup();
    const alice = await user("alice");
    const t = await oauthLogin(fetcher, alice.cookie);
    const res = await fetcher(form("/oauth/revoke", { token: t.refresh_token }));
    expect(res.status).toBe(200);
    expect(
      (await fetcher(rpc(t.access_token, { jsonrpc: "2.0", id: 1, method: "ping" }))).status,
    ).toBe(401);
    expect((await refresh2(fetcher, t)).status).toBe(400);
    // Unknown tokens are not an error (RFC 7009).
    expect((await fetcher(form("/oauth/revoke", { token: "ayat_nope" }))).status).toBe(200);
  });
});

function refresh2(
  fetcher: (r: Request) => Promise<Response>,
  t: { clientId: string; refresh_token: string },
) {
  return fetcher(
    form("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: t.refresh_token,
      client_id: t.clientId,
    }),
  );
}

describe("remote MCP: the /mcp bearer gate", () => {
  it("answers 401 with a resource_metadata challenge, without and with a bad token", async () => {
    const { fetcher } = await setup();
    const anon = await fetcher(new Request(`${ORIGIN}/mcp`, { method: "POST", body: "{}" }));
    expect(anon.status).toBe(401);
    const challenge = anon.headers.get("WWW-Authenticate")!;
    expect(challenge).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(challenge).not.toContain("invalid_token");
    expect(anon.headers.get("Access-Control-Expose-Headers")).toContain("WWW-Authenticate");

    const forged = await fetcher(
      rpc("ayat_forgedforgedforgedforged", { jsonrpc: "2.0", id: 1, method: "ping" }),
    );
    expect(forged.status).toBe(401);
    expect(forged.headers.get("WWW-Authenticate")).toContain(`error="invalid_token"`);
    // A device token is not an access token.
    expect(
      (
        await fetcher(
          rpc("ayd_synthetic_device_token_x", { jsonrpc: "2.0", id: 1, method: "ping" }),
        )
      ).status,
    ).toBe(401);
    const get = await fetcher(new Request(`${ORIGIN}/mcp`));
    expect(get.status).toBe(401);
  });

  it("serves initialize and tools/list in the Worker, scoped by the grant", async () => {
    const { fetcher, user, relay } = await setup();
    const alice = await user("alice");
    const rw = await oauthLogin(fetcher, alice.cookie);
    const ro = await oauthLogin(fetcher, alice.cookie, { write: false });
    expect(ro.scope).toBe("ay:read");

    const init = await fetcher(
      rpc(rw.access_token, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "t", version: "0" },
        },
      }),
    );
    expect(init.status).toBe(200);
    expect(await init.json()).toMatchObject({
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "agent-yes" },
      },
    });
    const names = async (tok: string) =>
      (
        (await (
          await fetcher(rpc(tok, { jsonrpc: "2.0", id: 2, method: "tools/list" }))
        ).json()) as {
          result: { tools: { name: string }[] };
        }
      ).result.tools.map((t) => t.name);
    expect(await names(rw.access_token)).toEqual([
      "ay_ls",
      "ay_status",
      "ay_tail",
      "ay_send",
      "ay_spawn",
    ]);
    expect(await names(ro.access_token)).toEqual(["ay_ls", "ay_status", "ay_tail"]);
    const note = await fetcher(
      rpc(rw.access_token, { jsonrpc: "2.0", method: "notifications/initialized" }),
    );
    expect(note.status).toBe(202);
    expect(relay.calls).toEqual([]); // no Durable Object for any of that

    expect(
      (
        await fetcher(
          new Request(`${ORIGIN}/mcp`, { headers: { Authorization: `Bearer ${rw.access_token}` } }),
        )
      ).status,
    ).toBe(405);
    const bad = await fetcher(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${rw.access_token}` },
        body: "{oops",
      }),
    );
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: number } }).error.code).toBe(-32700);
    const big = await fetcher(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${rw.access_token}` },
        body: "x".repeat(1024 * 1024 + 1),
      }),
    );
    expect(big.status).toBe(413);
    const pre = await fetcher(new Request(`${ORIGIN}/mcp`, { method: "OPTIONS" }));
    expect(pre.status).toBe(204);
  });

  it("routes tool calls to the caller's own Durable Object only", async () => {
    const { fetcher, user, relay } = await setup();
    const alice = await user("alice");
    const bob = await user("bob");
    const ta = await oauthLogin(fetcher, alice.cookie, { write: false });
    const tb = await oauthLogin(fetcher, bob.cookie);
    const call = {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "ay_ls", arguments: {} },
    };
    const ra = (await (await fetcher(rpc(ta.access_token, call))).json()) as {
      result: { isError: boolean; content: { text: string }[] };
    };
    expect(ra.result.isError).toBe(true);
    expect(ra.result.content[0]!.text).toContain("ay share mcp login");
    await fetcher(rpc(tb.access_token, call));
    expect(relay.calls.map((c) => c.name)).toEqual([`user:${alice.id}`, `user:${bob.id}`]);
    expect(relay.calls[0]!.path).toBe("/_rpc");
    expect(relay.calls[0]!.headers.get("x-ay-scope")).toBe("ay:read");
    expect(relay.calls[1]!.headers.get("x-ay-scope")).toBe("ay:read ay:write");
    expect(relay.calls[0]!.headers.get("x-ay-client")).toBe(ta.clientId);
  });
});
