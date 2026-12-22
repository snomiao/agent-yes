// `ay share mcp login`'s device flow and the strict gate on the relay socket that
// `ay serve --mcp` dials. Synthetic data, no network.
import { afterEach, describe, expect, it } from "bun:test";
import worker, { type Env } from "../../lab/ui/cf/worker";
import {
  DEVICE_IDLE_TTL_MS,
  MAX_PENDING_DEVICE_CODES,
  RATE_LIMIT,
  normalizeUserCode,
} from "../../lab/ui/cf/mcpAuth";
import { MCP_RELAY_SUBPROTOCOL } from "../../ts/mcpTools";
import { ORIGIN, closeDatabases, count, fixture } from "./mcpFixture";

afterEach(closeDatabases);

async function setup() {
  const f = await fixture();
  const env = { ...f.env, ASSETS: { fetch: async () => new Response("asset") } } as unknown as Env;
  const fetcher = (r: Request) => worker.fetch(r, env);
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetcher(
      new Request(`${ORIGIN}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    );
  const approve = (code: string, cookie: string, decision = "approve", origin = ORIGIN) =>
    fetcher(
      new Request(`${ORIGIN}/auth/device`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: cookie,
          Origin: origin,
        },
        body: new URLSearchParams({ code, decision }).toString(),
      }),
    );
  /** Full login: code → approve as `cookie` → collect the device token. */
  const login = async (cookie: string, name = "build box") => {
    const start = (await (await post("/api/mcp/device/code", { name })).json()) as Record<
      string,
      string
    >;
    await approve(start.user_code!, cookie);
    const res = await post("/api/mcp/device/token", { device_code: start.device_code });
    return (await res.json()) as {
      device_token: string;
      device_id: string;
      name: string;
      email: string;
    };
  };
  const upgrade = (token?: string, proto = MCP_RELAY_SUBPROTOCOL) =>
    fetcher(
      new Request(`${ORIGIN}/api/mcp/relay`, {
        headers: {
          Upgrade: "websocket",
          "Sec-WebSocket-Protocol": proto,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      }),
    );
  return { ...f, fetcher, post, approve, login, upgrade };
}

describe("remote MCP: device login (ay share mcp login)", () => {
  it("normalizes what people type for the user code", () => {
    expect(normalizeUserCode("bcdf ghjk")).toBe("BCDF-GHJK");
    expect(normalizeUserCode("BCDF-GHJ")).toBeNull();
    expect(normalizeUserCode("ABCD-EFGH")).toBeNull(); // vowels are never issued
  });

  it("issues a code, waits for approval, and hands out one device token", async () => {
    const { post, approve, user, db, fetcher } = await setup();
    const alice = await user("alice");
    const start = (await (
      await post("/api/mcp/device/code", { name: "build\u0007 box" })
    ).json()) as Record<string, any>;
    expect(start.user_code).toMatch(/^[B-Z]{4}-[B-Z]{4}$/);
    expect(start.verification_uri).toBe(`${ORIGIN}/auth/device`);
    expect(start.verification_uri_complete).toBe(`${ORIGIN}/auth/device?code=${start.user_code}`);
    expect(start.interval).toBe(5);

    const poll = async () =>
      (await post("/api/mcp/device/token", { device_code: start.device_code })).json() as Promise<
        Record<string, string>
      >;
    expect((await poll()).error).toBe("authorization_pending");
    expect((await poll()).error).toBe("slow_down"); // polled again at once

    // The approval page needs the Google session and a same-origin post.
    const page = await fetcher(
      new Request(`${ORIGIN}/auth/device?code=${start.user_code}`, {
        headers: { Cookie: alice.cookie },
      }),
    );
    const html = await page.text();
    expect(html).toContain(start.user_code);
    expect(html).toContain("build box");
    expect(html).toContain("alice@example.com");
    expect(
      (await approve(start.user_code, alice.cookie, "approve", "https://evil.example")).status,
    ).toBe(403);
    expect((await approve(start.user_code, "")).status).toBe(401);
    expect((await approve(start.user_code, alice.cookie)).status).toBe(200);

    db.exec(`update "mcp_device_code" set "lastPollAt" = null`);
    const got = await poll();
    expect(got.device_token).toMatch(/^ayd_/);
    expect(got.name).toBe("build box");
    expect(got.email).toBe("alice@example.com");
    expect(count(db, "mcp_device")).toBe(1);
    expect(JSON.stringify(db.query(`select * from "mcp_device"`).all())).not.toContain(
      got.device_token,
    );
    // Collected once; the code is gone.
    expect((await poll()).error).toBe("expired_token");
    expect(count(db, "mcp_device_code")).toBe(0);

    const who = await fetcher(
      new Request(`${ORIGIN}/api/mcp/device/whoami`, {
        headers: { Authorization: `Bearer ${got.device_token}` },
      }),
    );
    expect(await who.json()).toEqual({
      device_id: got.device_id,
      name: "build box",
      email: "alice@example.com",
    });
  });

  it("reports a denial and an expired code, and never approves twice", async () => {
    const { post, approve, user, db } = await setup();
    const alice = await user("alice");
    const start = (await (await post("/api/mcp/device/code", {})).json()) as Record<string, string>;
    expect((await approve(start.user_code!, alice.cookie, "deny")).status).toBe(200);
    expect((await approve(start.user_code!, alice.cookie)).status).toBe(404); // no longer pending
    const denied = (await (
      await post("/api/mcp/device/token", { device_code: start.device_code })
    ).json()) as Record<string, string>;
    expect(denied.error).toBe("access_denied");
    expect(count(db, "mcp_device")).toBe(0);

    const late = (await (await post("/api/mcp/device/code", {})).json()) as Record<string, string>;
    db.exec(`update "mcp_device_code" set "expiresAt" = 1`);
    expect((await approve(late.user_code!, alice.cookie)).status).toBe(404);
    const expired = (await (
      await post("/api/mcp/device/token", { device_code: late.device_code })
    ).json()) as Record<string, string>;
    expect(expired.error).toBe("expired_token");
    expect(
      ((await (await post("/api/mcp/device/token", {})).json()) as Record<string, string>).error,
    ).toBe("invalid_request");
    expect(
      (
        (await (
          await post("/api/mcp/device/token", { device_code: "aydc_unknown" })
        ).json()) as Record<string, string>
      ).error,
    ).toBe("expired_token");
  });

  it("rate-limits login codes per client address and caps pending ones", async () => {
    const { post, db } = await setup();
    const ip = { "CF-Connecting-IP": "198.51.100.4" };
    for (let i = 0; i < RATE_LIMIT.deviceCode; i++)
      expect((await post("/api/mcp/device/code", {}, ip)).status).toBe(200);
    expect((await post("/api/mcp/device/code", {}, ip)).status).toBe(429);
    db.exec(`update "mcp_rate_limit" set "windowStart" = 1`);
    expect((await post("/api/mcp/device/code", {}, ip)).status).toBe(200);

    db.exec(`delete from "mcp_device_code"; delete from "mcp_rate_limit"`);
    db.exec(
      `with recursive n(i) as (select 1 union all select i + 1 from n where i < ${MAX_PENDING_DEVICE_CODES})
       insert into "mcp_device_code" select 'h' || i, 'C' || i, 'm', null, 'pending', ${Date.now() + 600000}, null from n`,
    );
    expect((await post("/api/mcp/device/code", {}, ip)).status).toBe(429);
  });

  it("rate-limits code lookups and approvals per account", async () => {
    const { fetcher, user } = await setup();
    const alice = await user("alice");
    let last = 0;
    for (let i = 0; i <= RATE_LIMIT.approve; i++) {
      const res = await fetcher(
        new Request(`${ORIGIN}/auth/device?code=BCDF-GHJK`, { headers: { Cookie: alice.cookie } }),
      );
      last = res.status;
    }
    expect(last).toBe(429);
  });

  it("refuses an approval posted with Origin: null", async () => {
    const { post, approve, user } = await setup();
    const alice = await user("alice");
    const start = (await (await post("/api/mcp/device/code", {})).json()) as Record<string, string>;
    expect((await approve(start.user_code!, alice.cookie, "approve", "null")).status).toBe(403);
  });

  it("sends a signed-out browser to sign in, and asks for a code when none is given", async () => {
    const { fetcher, user } = await setup();
    const out = await fetcher(new Request(`${ORIGIN}/auth/device?code=BCDF-GHJK`));
    expect(out.status).toBe(302);
    expect(new URL(out.headers.get("Location")!).searchParams.get("returnTo")).toBe(
      "/auth/device?code=BCDF-GHJK",
    );
    const alice = await user("alice");
    const blank = await fetcher(
      new Request(`${ORIGIN}/auth/device`, { headers: { Cookie: alice.cookie } }),
    );
    expect(await blank.text()).toContain('name="code"');
    const unknown = await fetcher(
      new Request(`${ORIGIN}/auth/device?code=BCDF-GHJK`, { headers: { Cookie: alice.cookie } }),
    );
    expect(unknown.status).toBe(404);
    expect((await fetcher(new Request(`${ORIGIN}/auth/device`, { method: "PUT" }))).status).toBe(
      405,
    );
  });
});

describe("remote MCP: the relay socket gate (ay serve --mcp)", () => {
  it("refuses an upgrade without a valid device token before touching the DO", async () => {
    const { upgrade, relay, fetcher, user, login } = await setup();
    expect((await upgrade()).status).toBe(401);
    expect((await upgrade("ayd_forgedforgedforgedforged")).status).toBe(401);
    // An OAuth access token is not a device token.
    expect((await upgrade("ayat_forgedforgedforgedforged")).status).toBe(401);
    expect((await fetcher(new Request(`${ORIGIN}/api/mcp/relay`))).status).toBe(426);
    const alice = await user("alice");
    const dev = await login(alice.cookie);
    expect((await upgrade(dev.device_token, "something-else")).status).toBe(400);
    expect(relay.calls).toEqual([]);

    const ok = await upgrade(dev.device_token);
    expect(ok.status).toBe(200); // the fake namespace's stand-in for 101
    expect(relay.calls).toHaveLength(1);
    const c = relay.calls[0]!;
    expect(c.name).toBe(`user:${alice.id}`);
    expect(c.path).toBe("/_host");
    expect(c.headers.get("x-ay-device")).toBe(dev.device_id);
    expect(decodeURIComponent(c.headers.get("x-ay-device-name")!)).toBe("build box");
    // The device token itself never reaches the Durable Object.
    expect([...c.headers.values()].join(" ")).not.toContain(dev.device_token);
  });

  it("revokes a device from the CLI and drops its live socket", async () => {
    const { upgrade, relay, fetcher, user, login, post } = await setup();
    const alice = await user("alice");
    const dev = await login(alice.cookie);
    const res = await post(
      "/api/mcp/device/revoke",
      {},
      { Authorization: `Bearer ${dev.device_token}` },
    );
    expect(await res.json()).toEqual({ ok: true });
    const revoke = relay.calls.find((c) => c.path === "/_revoke")!;
    expect(revoke.name).toBe(`user:${alice.id}`);
    expect(revoke.headers.get("x-ay-device")).toBe(dev.device_id);
    expect((await upgrade(dev.device_token)).status).toBe(401);
    const who = await fetcher(
      new Request(`${ORIGIN}/api/mcp/device/whoami`, {
        headers: { Authorization: `Bearer ${dev.device_token}` },
      }),
    );
    expect(who.status).toBe(401);
    expect(
      (await post("/api/mcp/device/revoke", {}, { Authorization: `Bearer ${dev.device_token}` }))
        .status,
    ).toBe(401);
  });

  it("lets the signed-in owner list and revoke only their own machines", async () => {
    const { fetcher, user, login, post, relay } = await setup();
    const alice = await user("alice");
    const bob = await user("bob");
    const a = await login(alice.cookie, "alice laptop");
    const b = await login(bob.cookie, "bob desktop");
    const list = async (cookie: string) =>
      (
        (await (
          await fetcher(new Request(`${ORIGIN}/api/mcp/devices`, { headers: { Cookie: cookie } }))
        ).json()) as {
          devices: { id: string; name: string }[];
        }
      ).devices;
    expect((await list(alice.cookie)).map((d) => d.name)).toEqual(["alice laptop"]);
    expect((await fetcher(new Request(`${ORIGIN}/api/mcp/devices`))).status).toBe(401);

    // Alice cannot revoke Bob's machine, and cross-origin posts are refused.
    expect(
      await (
        await post(
          "/api/mcp/devices/revoke",
          { id: b.device_id },
          { Cookie: alice.cookie, Origin: ORIGIN },
        )
      ).json(),
    ).toEqual({ ok: false });
    expect(
      (
        await post(
          "/api/mcp/devices/revoke",
          { id: a.device_id },
          { Cookie: alice.cookie, Origin: "https://evil.example" },
        )
      ).status,
    ).toBe(403);
    expect(
      (await post("/api/mcp/devices/revoke", { id: a.device_id }, { Origin: ORIGIN })).status,
    ).toBe(401);
    expect(
      await (
        await post(
          "/api/mcp/devices/revoke",
          { id: a.device_id },
          { Cookie: alice.cookie, Origin: ORIGIN },
        )
      ).json(),
    ).toEqual({ ok: true });
    expect(await list(alice.cookie)).toEqual([]);
    expect((await list(bob.cookie)).map((d) => d.id)).toEqual([b.device_id]);
    expect(relay.calls.filter((c) => c.path === "/_revoke").map((c) => c.name)).toEqual([
      `user:${alice.id}`,
    ]);
  });

  it("shows the signed-in owner their connected machines", async () => {
    const { fetcher, user } = await setup();
    const alice = await user("alice");
    expect((await fetcher(new Request(`${ORIGIN}/api/mcp/status`))).status).toBe(401);
    const res = await fetcher(
      new Request(`${ORIGIN}/api/mcp/status`, { headers: { Cookie: alice.cookie } }),
    );
    expect(await res.json()).toEqual({ hosts: [], audit: [] });
  });
});

describe("remote MCP: machines and connected clients (/auth/mcp)", () => {
  it("expires a machine token unused for too long", async () => {
    const { fetcher, user, login, db } = await setup();
    const alice = await user("alice");
    const dev = await login(alice.cookie);
    const whoami = () =>
      fetcher(
        new Request(`${ORIGIN}/api/mcp/device/whoami`, {
          headers: { Authorization: `Bearer ${dev.device_token}` },
        }),
      );
    expect((await whoami()).status).toBe(200);
    db.exec(`update "mcp_device" set "lastSeenAt" = ${Date.now() - DEVICE_IDLE_TTL_MS - 1000}`);
    expect((await whoami()).status).toBe(401);
    expect(count(db, "mcp_device")).toBe(0);
  });

  it("lists the owner's machines and clients, and revokes either", async () => {
    const f = await setup();
    const { fetcher, user, login, relay } = f;
    const { oauthLogin, rpc } = await import("./mcpFixture");
    const alice = await user("alice");
    const bob = await user("bob");
    const dev = await login(alice.cookie, "alice <laptop>");
    const bobDev = await login(bob.cookie, "bob desktop");
    const grant = await oauthLogin(fetcher, alice.cookie);
    const view = (cookie: string) =>
      fetcher(new Request(`${ORIGIN}/auth/mcp`, { headers: { Cookie: cookie } }));

    const out = await fetcher(new Request(`${ORIGIN}/auth/mcp`));
    expect(out.status).toBe(302);
    const html = await (await view(alice.cookie)).text();
    expect(html).toContain("alice &lt;laptop&gt;");
    expect(html).not.toContain("bob desktop");
    expect(html).toContain("Example Client");
    expect(html).toContain("ay:read ay:write");

    const act = (cookie: string, action: string, id: string, origin = ORIGIN) =>
      fetcher(
        new Request(`${ORIGIN}/auth/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: cookie,
            Origin: origin,
          },
          body: new URLSearchParams({ action, id }).toString(),
        }),
      );
    const grantId = /name="id" value="([^"]+)"/g;
    const ids = [...html.matchAll(grantId)].map((m) => m[1]!);
    const grantIdValue = ids.find((x) => x !== dev.device_id)!;

    expect((await act(alice.cookie, "revoke-grant", grantIdValue, "null")).status).toBe(403);
    expect((await act("", "revoke-grant", grantIdValue)).status).toBe(401);
    expect((await act(alice.cookie, "nope", grantIdValue)).status).toBe(400);
    // Bob can't touch Alice's grant or machine.
    expect((await act(bob.cookie, "revoke-grant", grantIdValue)).status).toBe(303);
    expect((await act(bob.cookie, "revoke-device", dev.device_id)).status).toBe(303);
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    expect((await fetcher(rpc(grant.access_token, ping))).status).toBe(200);
    expect(relay.calls.filter((c) => c.path === "/_revoke")).toEqual([]);

    const done = await act(alice.cookie, "revoke-grant", grantIdValue);
    expect(done.status).toBe(303);
    expect(done.headers.get("Location")).toBe("/auth/mcp");
    expect((await fetcher(rpc(grant.access_token, ping))).status).toBe(401);

    expect((await act(alice.cookie, "revoke-device", dev.device_id)).status).toBe(303);
    expect(relay.calls.filter((c) => c.path === "/_revoke").map((c) => c.name)).toEqual([
      `user:${alice.id}`,
    ]);
    const after = await (await view(alice.cookie)).text();
    expect(after).toContain("No machines");
    expect(after).toContain("No MCP clients connected");
    expect((await view(bob.cookie)).status).toBe(200);
    expect(bobDev.device_id).toBeTruthy();
    expect((await fetcher(new Request(`${ORIGIN}/auth/mcp`, { method: "PUT" }))).status).toBe(405);
  });
});
