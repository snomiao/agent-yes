import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  accountTokenPath,
  cmdMyAccount,
  resolveAccountToken,
  storeAccountToken,
  type MyAccountDeps,
} from "./myAccount.ts";

const fileToken = "ayt_synthetic_file_token_123";
const environmentToken = "ayt_synthetic_environment_token_456";
const envKeys = ["AGENT_YES_HOME", "AGENT_YES_TOKEN", "AGENT_YES_API_URL"] as const;
let savedEnv: Partial<Record<(typeof envKeys)[number], string>>;
let home: string;

beforeEach(async () => {
  savedEnv = Object.fromEntries(
    envKeys.flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]!]])),
  );
  home = await mkdtemp(path.join(tmpdir(), "ay-my-account-"));
  process.env.AGENT_YES_HOME = home;
  process.env.AGENT_YES_API_URL = "https://account.example.test";
  delete process.env.AGENT_YES_TOKEN;
});

afterEach(async () => {
  for (const key of envKeys) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

function captureStdout(): { text: () => string } {
  let output = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    output += String(chunk);
    return true;
  });
  return { text: () => output };
}

function identityFetch(requests: Request[]): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(input, init));
    return Response.json({
      account: {
        id: "synthetic-account",
        name: "Synthetic Account",
        email: "account@example.test",
      },
    });
  }) as typeof fetch;
}

async function storedCredential() {
  return JSON.parse(await readFile(accountTokenPath(), "utf8"));
}

describe("ay my account authentication", () => {
  it("validates a stdin token and stores it with private permissions", async () => {
    const stdout = captureStdout();
    const requests: Request[] = [];
    const deps: MyAccountDeps = {
      fetch: identityFetch(requests),
      readStdin: async () => `  ${fileToken}\n`,
    };

    expect(await cmdMyAccount("login", [], deps)).toBe(0);
    expect(await storedCredential()).toEqual({
      version: 1,
      origin: "https://account.example.test",
      token: fileToken,
    });
    if (process.platform !== "win32")
      expect((await stat(accountTokenPath())).mode & 0o777).toBe(0o600);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("https://account.example.test/api/webhooks/account");
    expect(requests[0]!.headers.get("authorization")).toBe(`Bearer ${fileToken}`);
    expect(stdout.text()).toContain("Signed in as Synthetic Account <account@example.test>");
    expect(stdout.text()).not.toContain(fileToken);
  });

  it("gives AGENT_YES_TOKEN precedence over the stored token", async () => {
    await storeAccountToken(fileToken);
    process.env.AGENT_YES_TOKEN = environmentToken;
    expect(await resolveAccountToken()).toEqual({
      token: environmentToken,
      origin: "https://account.example.test",
      source: "environment",
    });

    const stdout = captureStdout();
    expect(await cmdMyAccount("auth", ["token"])).toBe(0);
    expect(stdout.text()).toBe(environmentToken + "\n");
  });

  it("revokes the effective token and removes the stored copy on logout", async () => {
    await storeAccountToken(fileToken);
    const stdout = captureStdout();
    const requests: Request[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(new Request(input, init));
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    expect(await cmdMyAccount("logout", [], { fetch: fetchImpl })).toBe(0);
    await expect(readFile(accountTokenPath(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("DELETE");
    expect(requests[0]!.url).toBe("https://account.example.test/api/webhooks/token");
    expect(requests[0]!.headers.get("authorization")).toBe(`Bearer ${fileToken}`);
    expect(stdout.text()).toContain("Account token removed from this machine");
  });

  it("reports the signed-in account and stored token source", async () => {
    await storeAccountToken(fileToken);
    const stdout = captureStdout();
    const requests: Request[] = [];

    expect(
      await cmdMyAccount("auth", [], {
        fetch: identityFetch(requests),
      }),
    ).toBe(0);
    expect(stdout.text()).toContain(
      "Signed in as Synthetic Account <account@example.test> (synthetic-account)",
    );
    expect(stdout.text()).toContain("Account API: https://account.example.test");
    expect(stdout.text()).toContain(`Token source: ${accountTokenPath()}`);
  });

  it("lists named tokens without secrets and revokes one selected token", async () => {
    await storeAccountToken(fileToken);
    const stdout = captureStdout();
    const requests: Request[] = [];
    const tokenId = "tok_synthetic_ci_runner_123";
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.method === "DELETE") return Response.json({ revoked: true, current: false });
      return Response.json({
        tokens: [
          {
            id: tokenId,
            name: "Synthetic CI runner",
            createdAt: 1_700_000_000_000,
            lastUsedAt: null,
            current: false,
          },
        ],
        limit: 20,
      });
    }) as typeof fetch;

    expect(await cmdMyAccount("auth", ["tokens"], { fetch: fetchImpl })).toBe(0);
    expect(stdout.text()).toContain(`${tokenId}  Synthetic CI runner`);
    expect(stdout.text()).not.toContain(fileToken);
    expect(await cmdMyAccount("auth", ["revoke", tokenId], { fetch: fetchImpl })).toBe(0);
    expect(await storedCredential()).toMatchObject({
      origin: "https://account.example.test",
      token: fileToken,
    });
    expect(requests.map((request) => [request.method, request.url])).toEqual([
      ["GET", "https://account.example.test/api/webhooks/token"],
      ["DELETE", `https://account.example.test/api/webhooks/token/${tokenId}`],
    ]);
  });

  it("never reuses a stored credential for another API origin", async () => {
    process.env.AGENT_YES_API_URL = "https://first.example.test";
    await storeAccountToken(fileToken);
    process.env.AGENT_YES_API_URL = "https://second.example.test";
    let fetched = false;

    await expect(
      cmdMyAccount("auth", [], {
        fetch: (async () => {
          fetched = true;
          return Response.json({});
        }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(
      /stored account token belongs to https:\/\/first\.example\.test.*refusing to send it to https:\/\/second\.example\.test/i,
    );
    expect(fetched).toBe(false);
  });

  it("requires HTTPS except for deliberate loopback development", async () => {
    process.env.AGENT_YES_TOKEN = environmentToken;
    process.env.AGENT_YES_API_URL = "http://api.example.test";
    await expect(resolveAccountToken()).rejects.toThrow(/must use HTTPS/i);

    process.env.AGENT_YES_API_URL = "http://127.0.0.1:8787/";
    await expect(resolveAccountToken()).resolves.toMatchObject({
      token: environmentToken,
      origin: "http://127.0.0.1:8787",
    });
  });

  it("preserves the prior credential when login receives an invalid account response", async () => {
    await storeAccountToken(fileToken);
    const invalidResponses = [
      () => Response.json({}),
      () => Response.json({ account: {} }),
      () =>
        Response.json({
          account: { id: "synthetic-account", name: "Synthetic Account" },
        }),
      () => new Response("not JSON", { status: 200 }),
    ];

    for (const response of invalidResponses) {
      await expect(
        cmdMyAccount("login", ["--token", environmentToken], {
          fetch: (async () => response()) as unknown as typeof fetch,
        }),
      ).rejects.toThrow(/invalid account response/i);
      await expect(resolveAccountToken()).resolves.toMatchObject({
        token: fileToken,
        origin: "https://account.example.test",
      });
    }
  });

  it("removes a malformed stored credential even though it cannot revoke it", async () => {
    await storeAccountToken(fileToken);
    await writeFile(accountTokenPath(), "malformed synthetic credential\n", "utf8");
    const stdout = captureStdout();
    let fetched = false;

    await expect(
      cmdMyAccount("logout", [], {
        fetch: (async () => {
          fetched = true;
          return new Response(null, { status: 204 });
        }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/server revocation was not attempted.*cleanup completed/i);
    expect(fetched).toBe(false);
    expect(stdout.text()).toContain("Invalid local account credential removed");
    await expect(readFile(accountTokenPath(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes the stored credential when an invalid environment override blocks logout", async () => {
    await storeAccountToken(fileToken);
    process.env.AGENT_YES_TOKEN = "invalid synthetic override";
    const stdout = captureStdout();
    let fetched = false;

    await expect(
      cmdMyAccount("logout", [], {
        fetch: (async () => {
          fetched = true;
          return new Response(null, { status: 204 });
        }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/server revocation was not attempted.*AGENT_YES_TOKEN/i);
    expect(fetched).toBe(false);
    expect(stdout.text()).toContain("AGENT_YES_TOKEN is still set");
    await expect(readFile(accountTokenPath(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("binds a stored credential to the canonical origin, not the raw variable text", async () => {
    process.env.AGENT_YES_API_URL = "HTTPS://Account.Example.TEST:443/";
    await storeAccountToken(fileToken);
    expect(await storedCredential()).toMatchObject({ origin: "https://account.example.test" });

    process.env.AGENT_YES_API_URL = "https://account.example.test";
    await expect(resolveAccountToken()).resolves.toMatchObject({
      token: fileToken,
      origin: "https://account.example.test",
      source: "file",
    });
    // A different port is a different origin.
    process.env.AGENT_YES_API_URL = "https://account.example.test:8443";
    await expect(resolveAccountToken()).rejects.toThrow(/refusing to send it/i);
  });

  it("rejects API origins that carry a path, credentials, query, or fragment", async () => {
    process.env.AGENT_YES_TOKEN = environmentToken;
    for (const value of [
      "https://account.example.test/api",
      "https://user:pass@account.example.test",
      "https://account.example.test/?next=1",
      "https://account.example.test/#token",
      "not a url",
    ]) {
      process.env.AGENT_YES_API_URL = value;
      await expect(resolveAccountToken()).rejects.toThrow(/AGENT_YES_API_URL/);
    }
  });

  it("never sends a stored token to another origin, not even to revoke it on logout", async () => {
    process.env.AGENT_YES_API_URL = "https://first.example.test";
    await storeAccountToken(fileToken);
    process.env.AGENT_YES_API_URL = "https://second.example.test";
    captureStdout();
    let fetched = false;

    await expect(
      cmdMyAccount("logout", [], {
        fetch: (async () => {
          fetched = true;
          return new Response(null, { status: 204 });
        }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/server revocation was not attempted.*belongs to https:\/\/first/i);
    expect(fetched).toBe(false);
    await expect(readFile(accountTokenPath(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("explains how to finish a revocation whose live streams could not all be closed", async () => {
    await storeAccountToken(fileToken);
    captureStdout();
    const fetchImpl = (async () =>
      Response.json(
        { error: "token revoked, but live streams could not all be closed; retry the request" },
        { status: 502 },
      )) as unknown as typeof fetch;

    await expect(cmdMyAccount("logout", [], { fetch: fetchImpl })).rejects.toThrow(
      /server token is revoked.*Retry revoke.*https:\/\/account\.example\.test\/webhooks\//,
    );
    await expect(readFile(accountTokenPath(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("marks a token whose revocation is still closing streams in the token list", async () => {
    await storeAccountToken(fileToken);
    const stdout = captureStdout();
    const tokenId = "tok_synthetic_pending_revoke_1";
    const fetchImpl = (async () =>
      Response.json({
        tokens: [
          {
            id: tokenId,
            name: "Synthetic laptop",
            createdAt: 1_700_000_000_000,
            lastUsedAt: null,
            revokedAt: 1_700_000_100_000,
            current: false,
          },
        ],
        limit: 20,
      })) as unknown as typeof fetch;

    expect(await cmdMyAccount("auth", ["tokens"], { fetch: fetchImpl })).toBe(0);
    expect(stdout.text()).toContain(`finish with \`ay my auth revoke ${tokenId}\``);
  });

  it("returns non-zero status without an account token", async () => {
    const stdout = captureStdout();
    expect(await cmdMyAccount("auth", [])).toBe(1);
    expect(stdout.text()).toContain("Not signed in");
  });
});
