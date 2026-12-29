import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { signal } from "../../lab/ui/cf/device-signal";
import { Database } from "bun:sqlite";
import { betterAuth } from "better-auth";
import { serializeSignedCookie } from "better-call";
import { getMigrations } from "better-auth/db/migration";
import { authFetch, authOptions, authOrigin, type AuthEnv } from "../../lab/ui/cf/auth";

const databases: Database[] = [];
const restores: (() => void)[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const restore of restores.splice(0)) restore();
});

/** Exercise Better Auth's native D1 dialect against SQLite without network I/O. */
async function fixture() {
  const db = new Database(":memory:");
  databases.push(db);
  db.exec(
    await Bun.file(
      new URL("../../lab/ui/cf/migrations/0001_better_auth.sql", import.meta.url),
    ).text(),
  );
  const prepare = (query: string, values: unknown[] = []) => ({
    bind: (...bound: unknown[]) => prepare(query, bound),
    async all() {
      const results = db.prepare(query).all(...(values as any[]));
      const meta = db
        .query("SELECT changes() AS changes, last_insert_rowid() AS last_row_id")
        .get();
      return { results, meta };
    },
  });
  const env: AuthEnv = {
    AUTH_DB: {
      prepare: prepare as never,
      batch: (async (statements: ReturnType<typeof prepare>[]) =>
        Promise.all(statements.map((s) => s.all()))) as never,
      exec: async (query) => db.exec(query),
    },
    BETTER_AUTH_SECRET: "synthetic-auth-test-secret-0000000000000000",
    GOOGLE_CLIENT_ID: "synthetic-google-client",
    GOOGLE_CLIENT_SECRET: "synthetic-google-secret",
  };
  return { db, env };
}

const request = (path: string, body?: unknown, origin = "https://agent-yes.com") =>
  new Request(
    `${origin}/api/auth/${path}`,
    body === undefined
      ? undefined
      : {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            "CF-Connecting-IP": "192.0.2.1",
          },
          body: JSON.stringify(body),
        },
  );

describe("Google auth backend", () => {
  it("pins production and requires an explicit flag for a workers.dev preview origin", () => {
    expect(authOrigin({})).toBe("https://agent-yes.com");
    expect(authOrigin({ BETTER_AUTH_URL: "http://localhost:8787" })).toBe("http://localhost:8787");
    expect(
      authOrigin({
        BETTER_AUTH_URL: "https://agent-yes-signal-staging.synthetic.workers.dev",
        AUTH_ALLOW_PREVIEW_ORIGIN: "1",
      }),
    ).toBe("https://agent-yes-signal-staging.synthetic.workers.dev");
    for (const url of [
      "https://evil.example",
      "https://s.agent-yes.com",
      "https://agent-yes-signal-staging.synthetic.workers.dev",
      "https://agent-yes.com/auth",
      "https://user:password@agent-yes.com",
    ])
      expect(() => authOrigin({ BETTER_AUTH_URL: url })).toThrow();
    expect(() =>
      authOrigin({
        BETTER_AUTH_URL: "https://evil.example",
        AUTH_ALLOW_PREVIEW_ORIGIN: "1",
      }),
    ).toThrow();
  });

  it("uses a migration matching the installed Better Auth schema", async () => {
    const { db, env } = await fixture();
    const options = authOptions(env);
    options.database = db;
    const migration = await getMigrations(options);
    expect(migration.toBeCreated).toEqual([]);
    expect(migration.toBeAdded).toEqual([]);
    expect(migration.toBeAddedIndexes).toEqual([]);
    expect(migration.schemaProblems).toEqual([]);
  });

  it("returns no session for an anonymous or forged-cookie request", async () => {
    const { env } = await fixture();
    for (const cookie of ["", "__Host-agent-yes.session_token=forged.signature"]) {
      const req = request("get-session");
      if (cookie) req.headers.set("Cookie", cookie);
      const response = await authFetch(req, env);
      expect(response.status).toBe(200);
      expect(await response.json()).toBeNull();
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
  });

  it("starts Google OAuth with a pinned callback and a host-only secure state cookie", async () => {
    const { env, db } = await fixture();
    const response = await authFetch(
      request("sign-in/social", { provider: "google", callbackURL: "/w/" }),
      env,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { url: string };
    const destination = new URL(body.url);
    expect(destination.origin).toBe("https://accounts.google.com");
    expect(destination.searchParams.get("redirect_uri")).toBe(
      "https://agent-yes.com/api/auth/callback/google",
    );
    expect(destination.searchParams.get("state")).toBeTruthy();
    const cookies = response.headers.get("Set-Cookie") || "";
    expect(cookies).toContain("HttpOnly");
    expect(cookies).toContain("Secure");
    expect(cookies).toMatch(/^__Host-agent-yes\./);
    expect(cookies).not.toMatch(/\bDomain=/i);
    expect(db.query("SELECT count(*) AS total FROM auth_verification").get()).toEqual({ total: 1 });
  });

  it("pairs only same-origin sessions and chooses the room from the verified account", async () => {
    const { env } = await fixture();
    const ctx = await betterAuth(authOptions(env)).$context;
    const rooms: string[] = [];
    const bindings = {
      ...env,
      DEVICE_SIGNAL: {
        idFromName: (id: string) => id,
        get: (id: string) => ({
          fetch: () => {
            rooms.push(id);
            return new Response("paired");
          },
        }),
      },
    } as unknown as Parameters<typeof signal>[1];
    const pair = (cookie = "", origin = "https://agent-yes.com") =>
      signal(
        new Request("https://agent-yes.com/api/device-pair?account=other", {
          headers: { Origin: origin, Upgrade: "websocket", Cookie: cookie },
        }),
        bindings,
      );
    expect((await pair()).status).toBe(401);
    for (const label of ["first", "second"]) {
      const user = await ctx.internalAdapter.createUser(
        { name: label, email: label + "@example.com", emailVerified: true },
        { method: "oauth", oauth: { providerId: "google" } },
      );
      const session = await ctx.internalAdapter.createSession(user.id);
      const cookie = (
        await serializeSignedCookie(
          ctx.authCookies.sessionToken.name,
          session.token,
          env.BETTER_AUTH_SECRET!,
        )
      ).split(";")[0]!;
      expect((await pair(cookie, "https://other.example")).status).toBe(403);
      expect((await pair(cookie)).status).toBe(200);
      expect(rooms.at(-1)).toBe(user.id);
    }
    expect(new Set(rooms).size).toBe(2);
  });

  it("reads a signed persistent session and revokes it on sign-out", async () => {
    const { env, db } = await fixture();
    const auth = betterAuth(authOptions(env));
    const context = await auth.$context;
    const user = await context.internalAdapter.createUser(
      { name: "Example User", email: "user@example.com", emailVerified: true },
      { method: "oauth", oauth: { providerId: "google" } },
    );
    const session = await context.internalAdapter.createSession(user.id);
    expect(context.authCookies.sessionToken.name).toBe("__Host-agent-yes.session_token");
    const cookie = (
      await serializeSignedCookie(
        context.authCookies.sessionToken.name,
        session.token,
        env.BETTER_AUTH_SECRET!,
      )
    ).split(";")[0]!;
    const signed = request("get-session");
    signed.headers.set("Cookie", cookie);
    const response = await authFetch(signed, env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      user: { name: "Example User", email: "user@example.com" },
    });
    const logout = request("sign-out", {});
    logout.headers.set("Cookie", cookie);
    expect((await authFetch(logout, env)).status).toBe(200);
    expect(db.query("SELECT count(*) AS total FROM auth_session").get()).toEqual({ total: 0 });
    expect(await (await authFetch(signed, env)).json()).toBeNull();
  });

  it("rejects hostile origins and callback URLs without creating OAuth state", async () => {
    const { env, db } = await fixture();
    const badOrigin = request("sign-in/social", { provider: "google", callbackURL: "/w/" });
    badOrigin.headers.set("Origin", "https://xexample.agent-yes.com");
    expect((await authFetch(badOrigin, env)).status).toBe(403);
    expect(
      (
        await authFetch(
          request("sign-in/social", { provider: "google", callbackURL: "https://evil.example" }),
          env,
        )
      ).status,
    ).toBe(403);
    expect(db.query("SELECT count(*) AS total FROM auth_verification").get()).toEqual({ total: 0 });
  });

  it("never persists Google tokens on sign-up, linking, or a repeat sign-in", async () => {
    const { env, db } = await fixture();
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const idToken = (sub: string, email: string) =>
      [
        b64({ alg: "RS256", typ: "JWT" }),
        b64({
          iss: "https://accounts.google.com",
          aud: env.GOOGLE_CLIENT_ID,
          sub,
          email,
          email_verified: true,
          name: "Synthetic User",
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 3600,
        }),
        "synthetic-signature",
      ].join(".");
    let identity = { sub: "1111", email: "alice@example.com" };
    const realFetch = globalThis.fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("https://oauth2.googleapis.com/token"))
        return Response.json({
          access_token: "synthetic-access-token",
          refresh_token: "synthetic-refresh-token",
          id_token: idToken(identity.sub, identity.email),
          expires_in: 3599,
          token_type: "Bearer",
          scope: "openid email profile",
        });
      return realFetch(input, init);
    }) as typeof fetch);
    restores.push(() => fetchSpy.mockRestore());

    const signIn = async () => {
      const start = await authFetch(
        request("sign-in/social", { provider: "google", callbackURL: "/w/" }),
        env,
      );
      expect(start.status).toBe(200);
      const state = new URL(((await start.json()) as { url: string }).url).searchParams.get(
        "state",
      )!;
      const cookie = (start.headers.getSetCookie?.() ?? [start.headers.get("Set-Cookie") || ""])
        .map((c) => c.split(";")[0])
        .join("; ");
      const callback = request(`callback/google?code=synthetic-code&state=${state}`);
      callback.headers.set("Cookie", cookie);
      const response = await authFetch(callback, env);
      expect(response.status).toBe(302);
      expect(new URL(response.headers.get("Location")!, "https://agent-yes.com").pathname).toBe(
        "/w/",
      );
    };
    const accounts = () =>
      db
        .query(
          `SELECT accountId, providerId, scope, accessToken, refreshToken, idToken,
             accessTokenExpiresAt, refreshTokenExpiresAt FROM auth_account ORDER BY accountId`,
        )
        .all();
    const stored = (accountId: string) => ({
      accountId,
      providerId: "google",
      scope: "openid,email,profile",
      accessToken: null,
      refreshToken: null,
      idToken: null,
      accessTokenExpiresAt: null,
      refreshTokenExpiresAt: null,
    });

    await signIn(); // sign-up creates the user and the account
    expect(accounts()).toEqual([stored("1111")]);

    // A legacy row that still carries tokens is cleared by the next sign-in.
    db.exec(
      "UPDATE auth_account SET accessToken = 'legacy', idToken = 'legacy', accessTokenExpiresAt = 0",
    );
    await signIn(); // repeat sign-in updates the existing account row
    expect(accounts()).toEqual([stored("1111")]);

    identity = { sub: "2222", email: "alice@example.com" };
    await signIn(); // a second Google identity with the same email links to the user
    expect(accounts()).toEqual([stored("1111"), stored("2222")]);
    expect(db.query("SELECT count(*) AS total FROM auth_user").get()).toEqual({ total: 1 });
    expect(db.query("SELECT count(*) AS total FROM auth_session").get()).toEqual({ total: 3 });
  });

  it("clears stored provider tokens with the 0004 migration", async () => {
    const { db } = await fixture();
    db.exec(`INSERT INTO auth_user VALUES ('u1', 'Alice', 'alice@example.com', 1, NULL, 0, 0);
      INSERT INTO auth_account VALUES ('a1', '1111', 'google', 'u1', 'access', 'refresh', 'id',
        0, 0, 'openid email profile', NULL, 0, 0);`);
    db.exec(
      await Bun.file(
        new URL("../../lab/ui/cf/migrations/0004_clear_oauth_tokens.sql", import.meta.url),
      ).text(),
    );
    expect(
      db
        .query(
          `SELECT accountId, scope, accessToken, refreshToken, idToken, accessTokenExpiresAt,
             refreshTokenExpiresAt FROM auth_account`,
        )
        .all(),
    ).toEqual([
      {
        accountId: "1111",
        scope: "openid email profile",
        accessToken: null,
        refreshToken: null,
        idToken: null,
        accessTokenExpiresAt: null,
        refreshTokenExpiresAt: null,
      },
    ]);
  });

  it("returns an invalid OAuth callback to the auth page without calling Google", async () => {
    const { env } = await fixture();
    const response = await authFetch(request("callback/google?error=access_denied"), env);
    expect(response.status).toBe(302);
    const destination = new URL(response.headers.get("Location")!);
    expect(destination.origin).toBe("https://agent-yes.com");
    expect(destination.pathname).toBe("/auth/");
    expect(destination.searchParams.has("error")).toBe(true);
  });

  it("ignores spoofed Host and forwarded headers and fails closed without bindings", async () => {
    const { env } = await fixture();
    const foreign = request("get-session", undefined, "https://s.agent-yes.com");
    foreign.headers.set("Host", "agent-yes.com");
    foreign.headers.set("X-Forwarded-Host", "agent-yes.com");
    expect((await authFetch(foreign, env)).status).toBe(404);
    const missing = await authFetch(request("get-session"), {});
    expect(missing.status).toBe(503);
    expect(await missing.text()).not.toContain("SECRET");
  });
});
