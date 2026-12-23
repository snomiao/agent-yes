import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hostedTurnConfigured,
  turnRoute,
  type SessionLookup,
  type TurnEnv,
} from "../../lab/ui/cf/turn";

const env: TurnEnv = {
  CF_TURN_KEY_ID: "test-key",
  CF_TURN_API_TOKEN: "test-api-token",
  TURN_RATE_LIMITER: { limit: async () => ({ success: true }) },
};
const origin = "https://agent-yes.com";
const signedIn: SessionLookup = async () => ({ id: "user-alice" });
const signedOut: SessionLookup = async () => null;

function credentials(headers: Record<string, string> = {}) {
  return new Request(`${origin}/api/turn/credentials`, {
    method: "POST",
    headers: { Origin: origin, ...headers },
  });
}
const status = (e: TurnEnv, lookup: SessionLookup) =>
  turnRoute(new Request(`${origin}/api/turn/status`), e, lookup);

afterEach(() => vi.unstubAllGlobals());

describe("hosted TURN", () => {
  it("reports status without authentication or naming the missing setting", async () => {
    const off = await status({ ...env, CF_TURN_API_TOKEN: undefined }, signedIn);
    expect(off.status).toBe(200);
    expect(off.headers.get("cache-control")).toBe("no-store");
    const offText = await off.text();
    expect(JSON.parse(offText)).toEqual({ configured: false, signedIn: false });
    expect(offText).not.toMatch(/CF_|TOKEN|LIMITER|KEY/);
    expect(await (await status({}, signedIn)).json()).toEqual({
      configured: false,
      signedIn: false,
    });
    expect(await (await status(env, signedOut)).json()).toEqual({
      configured: true,
      signedIn: false,
    });
    expect(await (await status(env, signedIn)).json()).toEqual({
      configured: true,
      signedIn: true,
    });
    // A session lookup that throws (e.g. auth not configured) reads as signed out.
    const broken: SessionLookup = async () => {
      throw new Error("Authentication is not configured");
    };
    expect(await (await status(env, broken)).json()).toEqual({
      configured: true,
      signedIn: false,
    });
    expect(hostedTurnConfigured(env)).toBe(true);
    expect(hostedTurnConfigured({ ...env, TURN_RATE_LIMITER: undefined })).toBe(false);
  });

  it("does not consult the session while unconfigured", async () => {
    const lookup = vi.fn(signedIn);
    await status({}, lookup);
    expect((await turnRoute(credentials(), {}, lookup)).status).toBe(503);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("rejects anonymous and cross-origin issuance without calling the provider", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    expect((await turnRoute(credentials(), env, signedOut)).status).toBe(401);
    expect(
      (await turnRoute(credentials({ Origin: "https://other.example" }), env, signedIn)).status,
    ).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("serves only the production console origin and known paths", async () => {
    expect(
      (await turnRoute(new Request("https://x1.agent-yes.com/api/turn/status"), env, signedIn))
        .status,
    ).toBe(404);
    expect((await turnRoute(new Request(`${origin}/api/turn/login`), env, signedIn)).status).toBe(
      404,
    );
    expect(
      (await turnRoute(new Request(`${origin}/api/turn/credentials`), env, signedIn)).status,
    ).toBe(405);
  });

  it("fails closed when configuration or rate limit binding is absent", async () => {
    expect((await turnRoute(credentials(), {}, signedIn)).status).toBe(503);
    expect(
      (await turnRoute(credentials(), { ...env, TURN_RATE_LIMITER: undefined }, signedIn)).status,
    ).toBe(503);
  });

  it("issues one-hour credentials only after per-account rate limiting", async () => {
    const iceServers = [
      { urls: "turn:relay.example:3478", username: "temporary", credential: "synthetic" },
    ];
    const fetcher = vi.fn(async (_url: string, _options: RequestInit) =>
      Response.json({ iceServers }),
    );
    vi.stubGlobal("fetch", fetcher);
    const limit = vi.fn(async () => ({ success: true }));
    const response = await turnRoute(
      credentials(),
      { ...env, TURN_RATE_LIMITER: { limit } },
      signedIn,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect((await response.json()).iceServers).toEqual(iceServers);
    expect(limit).toHaveBeenCalledWith({ key: "user:user-alice" });
    expect(JSON.parse(String(fetcher.mock.calls[0]![1].body))).toEqual({ ttl: 3600 });
    fetcher.mockClear();
    expect(
      (
        await turnRoute(
          credentials(),
          { ...env, TURN_RATE_LIMITER: { limit: async () => ({ success: false }) } },
          signedIn,
        )
      ).status,
    ).toBe(429);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not expose provider errors or keys", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("private provider details");
      }),
    );
    const response = await turnRoute(credentials(), env, signedIn);
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("private");
  });
});
