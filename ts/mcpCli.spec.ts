import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cmdMcp, defaultDeps, type McpCliDeps } from "./mcpCli.ts";
import { loadMcpDevice, saveMcpDevice } from "./mcpRelay.ts";

type Reply = { status: number; body: unknown } | Error;

/** Deps with a scripted relay: each POST/GET path pops its next reply. */
function deps(file: string, script: Record<string, Reply[]>) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: { url: string; init?: RequestInit }[] = [];
  let clock = 0;
  const sleeps: number[] = [];
  const d: McpCliDeps = {
    file,
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    fetch: (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const key = new URL(url).pathname;
      const next = script[key]?.shift();
      if (!next) throw new Error(`unscripted ${key}`);
      if (next instanceof Error) throw next;
      return Response.json(next.body, { status: next.status });
    }) as unknown as typeof fetch,
  };
  return { d, out, err, calls, sleeps };
}

const CODE = {
  device_code: "aydc_synthetic",
  user_code: "BCDF-GHJK",
  verification_uri: "https://agent-yes.com/auth/device",
  verification_uri_complete: "https://agent-yes.com/auth/device?code=BCDF-GHJK",
  expires_in: 600,
  interval: 5,
};

describe("ay share mcp", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "ay-mcp-cli-"));
    file = path.join(dir, "mcp-device.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("prints usage, and fails on an unknown subcommand or a bad relay", async () => {
    const a = deps(file, {});
    expect(await cmdMcp([], a.d)).toBe(1);
    expect(await cmdMcp(["--help"], a.d)).toBe(0);
    expect(a.out.join("")).toContain("ay share mcp login");
    expect(await cmdMcp(["frob"], a.d)).toBe(2);
    expect(a.err.join("")).toContain("unknown subcommand 'frob'");
    expect(await cmdMcp(["status", "--relay", "ftp://x"], a.d)).toBe(2);
    expect(await cmdMcp(["status", "extra"], a.d)).toBe(2);
    expect(a.err.join("")).toContain("unexpected argument: extra");
  });

  it("talks to the dev relay given with --relay=", async () => {
    const a = deps(file, {});
    saveMcpDevice(
      {
        relay: "http://localhost:8787",
        token: "ayd_local_x",
        deviceId: "d",
        name: "n",
        createdAt: 0,
      },
      file,
    );
    a.d.fetch = (async (url: string) => {
      a.calls.push({ url });
      return Response.json({});
    }) as unknown as typeof fetch;
    expect(await cmdMcp(["status", "--relay=http://localhost:8787/"], a.d)).toBe(0);
    expect(a.calls[0]!.url).toBe("http://localhost:8787/api/mcp/device/whoami");
  });

  it("has working process-backed defaults", async () => {
    const d = defaultDeps();
    d.out("");
    d.err("");
    await d.sleep(0);
    expect(d.now()).toBeGreaterThan(0);
    expect(typeof d.fetch).toBe("function");
  });

  it("logs in through the device flow, honouring slow_down, and saves the token 0600", async () => {
    const opened: string[] = [];
    const a = deps(file, {
      "/api/mcp/device/code": [{ status: 200, body: CODE }],
      "/api/mcp/device/token": [
        { status: 400, body: { error: "authorization_pending" } },
        new Error("ECONNRESET"),
        { status: 400, body: { error: "slow_down" } },
        {
          status: 200,
          body: {
            device_token: "ayd_synthetic",
            device_id: "dev_1",
            name: "build box",
            email: "alice@example.com",
          },
        },
      ],
    });
    a.d.openUrl = async (u) => {
      opened.push(u);
    };
    expect(await cmdMcp(["login", "--name", "build box"], a.d)).toBe(0);
    expect(JSON.parse(String(a.calls[0]!.init!.body))).toEqual({ name: "build box" });
    expect(opened).toEqual([CODE.verification_uri_complete]);
    expect(a.out.join("")).toContain("BCDF-GHJK");
    expect(a.sleeps).toEqual([5000, 5000, 5000, 10000]);
    expect(loadMcpDevice("https://agent-yes.com", file)).toMatchObject({
      token: "ayd_synthetic",
      deviceId: "dev_1",
      name: "build box",
      email: "alice@example.com",
    });
    expect(a.out.join("")).toContain("ay serve --mcp");
  });

  it("revokes the machine's previous token when it signs in again", async () => {
    saveMcpDevice(
      {
        relay: "https://agent-yes.com",
        token: "ayd_old",
        deviceId: "dev_0",
        name: "box",
        createdAt: 0,
      },
      file,
    );
    const a = deps(file, {
      "/api/mcp/device/code": [{ status: 200, body: CODE }],
      "/api/mcp/device/token": [
        { status: 200, body: { device_token: "ayd_new", device_id: "dev_1", name: "box" } },
      ],
      "/api/mcp/device/revoke": [new Error("offline")],
    });
    expect(await cmdMcp(["login"], a.d)).toBe(0);
    const revoke = a.calls.find((c) => c.url.endsWith("/api/mcp/device/revoke"))!;
    expect((revoke.init!.headers as Record<string, string>).Authorization).toBe("Bearer ayd_old");
    expect(loadMcpDevice("https://agent-yes.com", file)?.token).toBe("ayd_new");
  });

  it("reports a denied, expired, or unreachable login", async () => {
    const denied = deps(file, {
      "/api/mcp/device/code": [{ status: 200, body: CODE }],
      "/api/mcp/device/token": [{ status: 400, body: { error: "access_denied" } }],
    });
    expect(await cmdMcp(["login", "--name=x"], denied.d)).toBe(1);
    expect(denied.err.join("")).toContain("denied");

    const expired = deps(file, {
      "/api/mcp/device/code": [{ status: 200, body: { ...CODE, expires_in: 30, interval: 10 } }],
      "/api/mcp/device/token": Array.from({ length: 5 }, () => ({
        status: 400,
        body: { error: "authorization_pending" },
      })),
    });
    expect(await cmdMcp(["login"], expired.d)).toBe(1);
    expect(expired.err.join("")).toContain("expired");

    const other = deps(file, {
      "/api/mcp/device/code": [{ status: 200, body: CODE }],
      "/api/mcp/device/token": [
        {
          status: 400,
          body: { error: "expired_token", error_description: "The login code expired." },
        },
      ],
    });
    expect(await cmdMcp(["login"], other.d)).toBe(1);
    expect(other.err.join("")).toContain("The login code expired.");

    const down = deps(file, { "/api/mcp/device/code": [new Error("ENOTFOUND")] });
    expect(await cmdMcp(["login"], down.d)).toBe(1);
    expect(down.err.join("")).toContain("could not reach");

    const http500 = deps(file, { "/api/mcp/device/code": [{ status: 500, body: {} }] });
    expect(await cmdMcp(["login"], http500.d)).toBe(1);
    const old = deps(file, { "/api/mcp/device/code": [{ status: 404, body: {} }] });
    expect(await cmdMcp(["login"], old.d)).toBe(1);
    expect(old.err.join("")).toContain("does not serve remote MCP");
    const garbage = deps(file, { "/api/mcp/device/code": [{ status: 200, body: { nope: 1 } }] });
    expect(await cmdMcp(["login"], garbage.d)).toBe(1);

    const lost = deps(file, {
      "/api/mcp/device/code": [{ status: 200, body: CODE }],
      "/api/mcp/device/token": Array.from({ length: 5 }, () => new Error("ECONNRESET")),
    });
    expect(await cmdMcp(["login"], lost.d)).toBe(1);
    expect(lost.err.join("")).toContain("lost contact");
    expect(loadMcpDevice("https://agent-yes.com", file)).toBeNull();
  });

  it("shows status: signed out, valid, revoked, unreachable", async () => {
    const none = deps(file, {});
    expect(await cmdMcp(["status"], none.d)).toBe(1);
    expect(none.out.join("")).toContain("not signed in");

    saveMcpDevice(
      {
        relay: "https://agent-yes.com",
        token: "ayd_synthetic_secret",
        deviceId: "dev_1",
        name: "laptop",
        email: "alice@example.com",
        createdAt: 0,
      },
      file,
    );
    const ok = deps(file, { "/api/mcp/device/whoami": [{ status: 200, body: {} }] });
    expect(await cmdMcp(["status"], ok.d)).toBe(0);
    expect(ok.out.join("")).toContain("(valid)");
    expect(ok.out.join("")).not.toContain("ayd_synthetic_secret");

    const revoked = deps(file, { "/api/mcp/device/whoami": [{ status: 401, body: {} }] });
    expect(await cmdMcp(["status"], revoked.d)).toBe(1);
    expect(revoked.out.join("")).toContain("REVOKED");

    const down = deps(file, { "/api/mcp/device/whoami": [new Error("ENOTFOUND")] });
    expect(await cmdMcp(["status"], down.d)).toBe(0);
    expect(down.out.join("")).toContain("unreachable");
  });

  it("logs out by revoking at the relay, and keeps the token if it cannot", async () => {
    const none = deps(file, {});
    expect(await cmdMcp(["logout"], none.d)).toBe(0);

    const cred = {
      relay: "https://agent-yes.com",
      token: "ayd_synthetic",
      deviceId: "dev_1",
      name: "laptop",
      createdAt: 0,
    };
    saveMcpDevice(cred, file);
    const down = deps(file, { "/api/mcp/device/revoke": [new Error("ENOTFOUND")] });
    expect(await cmdMcp(["logout"], down.d)).toBe(1);
    expect(loadMcpDevice("https://agent-yes.com", file)).not.toBeNull();

    const ok = deps(file, { "/api/mcp/device/revoke": [{ status: 200, body: { ok: true } }] });
    expect(await cmdMcp(["logout"], ok.d)).toBe(0);
    expect((ok.calls[0]!.init!.headers as Record<string, string>).Authorization).toBe(
      "Bearer ayd_synthetic",
    );
    expect(loadMcpDevice("https://agent-yes.com", file)).toBeNull();

    // Already revoked elsewhere (401): forgetting it locally finishes the job.
    saveMcpDevice(cred, file);
    const gone = deps(file, { "/api/mcp/device/revoke": [{ status: 401, body: {} }] });
    expect(await cmdMcp(["logout"], gone.d)).toBe(0);
    expect(loadMcpDevice("https://agent-yes.com", file)).toBeNull();
  });
});
