import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hostedTurnConfigured,
  signSession,
  turnRoute,
  verifySession,
  type TurnEnv,
} from "../../lab/ui/cf/turn";

const env: TurnEnv = {
  GITHUB_CLIENT_ID: "test-client",
  GITHUB_CLIENT_SECRET: "test-client-secret",
  TURN_SESSION_SECRET: "synthetic-session-signing-key",
  CF_TURN_KEY_ID: "test-key",
  CF_TURN_API_TOKEN: "test-api-token",
  TURN_RATE_LIMITER: { limit: async () => ({ success: true }) },
};
const origin = "https://agent-yes.com";
async function request(session?: string, headers: Record<string, string> = {}) {
  return new Request(`${origin}/api/turn/credentials`, {
    method: "POST",
    headers: {
      Origin: origin,
      ...(session ? { Cookie: `__Host-ay-turn=${session}` } : {}),
      ...headers,
    },
  });
}
afterEach(() => vi.unstubAllGlobals());

describe("hosted TURN", () => {
  it("verifies signatures and expiration, rejecting forged identities", async () => {
    const token = await signSession(
      env.TURN_SESSION_SECRET!,
      "github:123",
      Math.floor(Date.now() / 1000) + 60,
    );
    expect(await verifySession(env.TURN_SESSION_SECRET!, token)).toBe("github:123");
    expect(await verifySession("wrong-key", token)).toBeNull();
    expect(await verifySession(env.TURN_SESSION_SECRET!, token + "x")).toBeNull();
    expect(
      await verifySession(
        env.TURN_SESSION_SECRET!,
        await signSession(env.TURN_SESSION_SECRET!, "github:123", 1),
      ),
    ).toBeNull();
    expect(await verifySession(env.TURN_SESSION_SECRET!, "not-a-session")).toBeNull();
  });

  it("rejects anonymous and cross-origin issuance without calling the provider", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    expect((await turnRoute(await request(), env)).status).toBe(401);
    expect(
      (await turnRoute(await request(undefined, { Origin: "https://other.example" }), env)).status,
    ).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reports status without authentication or naming the missing setting", async () => {
    const status = (e: TurnEnv, headers: Record<string, string> = {}) =>
      turnRoute(new Request(`${origin}/api/turn/status`, { headers }), e);
    const off = await status({ ...env, CF_TURN_API_TOKEN: undefined });
    expect(off.status).toBe(200);
    expect(off.headers.get("cache-control")).toBe("no-store");
    const offText = await off.text();
    expect(JSON.parse(offText)).toEqual({ configured: false, signedIn: false });
    expect(offText).not.toMatch(/CF_|GITHUB|SECRET|TOKEN|LIMITER/);
    expect(await (await status({})).json()).toEqual({ configured: false, signedIn: false });
    expect(await (await status(env)).json()).toEqual({ configured: true, signedIn: false });
    const token = await signSession(
      env.TURN_SESSION_SECRET!,
      "github:123",
      Math.floor(Date.now() / 1000) + 60,
    );
    expect(await (await status(env, { Cookie: `__Host-ay-turn=${token}` })).json()).toEqual({
      configured: true,
      signedIn: true,
    });
    expect(hostedTurnConfigured(env)).toBe(true);
    expect(hostedTurnConfigured({ ...env, TURN_RATE_LIMITER: undefined })).toBe(false);
  });

  it("fails closed when configuration or rate limit binding is absent", async () => {
    expect((await turnRoute(await request(), {})).status).toBe(503);
    expect(
      (await turnRoute(await request(), { ...env, TURN_RATE_LIMITER: undefined })).status,
    ).toBe(503);
  });

  it("issues one-hour credentials only after account rate limiting", async () => {
    const token = await signSession(
      env.TURN_SESSION_SECRET!,
      "github:123",
      Math.floor(Date.now() / 1000) + 60,
    );
    const iceServers = [
      { urls: "turn:relay.example:3478", username: "temporary", credential: "synthetic" },
    ];
    const fetcher = vi.fn(async (_url: string, _options: RequestInit) =>
      Response.json({ iceServers }),
    );
    vi.stubGlobal("fetch", fetcher);
    const limit = vi.fn(async () => ({ success: true }));
    const response = await turnRoute(await request(token), {
      ...env,
      TURN_RATE_LIMITER: { limit },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect((await response.json()).iceServers).toEqual(iceServers);
    expect(limit).toHaveBeenCalledWith({ key: "github:123" });
    expect(JSON.parse(String(fetcher.mock.calls[0]![1].body))).toEqual({ ttl: 3600 });
    fetcher.mockClear();
    expect(
      (
        await turnRoute(await request(token), {
          ...env,
          TURN_RATE_LIMITER: { limit: async () => ({ success: false }) },
        })
      ).status,
    ).toBe(429);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not expose provider errors or keys", async () => {
    const token = await signSession(
      env.TURN_SESSION_SECRET!,
      "github:123",
      Math.floor(Date.now() / 1000) + 60,
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("private provider details");
      }),
    );
    const response = await turnRoute(await request(token), env);
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("private");
  });

  it("uses PKCE, host-only cookies, and validates OAuth state", async () => {
    const login = await turnRoute(new Request(`${origin}/api/turn/login`), env);
    const location = new URL(login.headers.get("location")!);
    expect(location.hostname).toBe("github.com");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.has("scope")).toBe(false);
    expect(login.headers.get("set-cookie")).toContain("HttpOnly");
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const bad = await turnRoute(
      new Request(`${origin}/api/turn/callback?state=forged&code=test`),
      env,
    );
    expect(bad.status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("exchanges the code server-side and creates a signed session", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ access_token: "test-access" }))
      .mockResolvedValueOnce(Response.json({ id: 123 }));
    vi.stubGlobal("fetch", fetcher);
    const response = await turnRoute(
      new Request(`${origin}/api/turn/callback?state=test-state&code=test-code`, {
        headers: { Cookie: "__Host-ay-oauth=test-state; __Host-ay-pkce=test-verifier" },
      }),
      env,
    );
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${origin}/w/`);
    const session = response.headers.get("set-cookie")!.match(/__Host-ay-turn=([^;]+)/)![1]!;
    expect(await verifySession(env.TURN_SESSION_SECRET!, session)).toBe("github:123");
    expect(JSON.parse(fetcher.mock.calls[0]![1].body).code_verifier).toBe("test-verifier");
  });
});
