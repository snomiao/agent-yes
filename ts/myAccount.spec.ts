import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  accountTokenPath,
  cmdMyAccount,
  readStoredAccountToken,
  removeStoredAccountToken,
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

describe("ay my account command surface", () => {
  const json = (body: unknown, status = 200) =>
    (async () => Response.json(body, { status })) as unknown as typeof fetch;

  it("prints help and rejects stray arguments and unknown auth commands", async () => {
    const stdout = captureStdout();
    for (const command of ["login", "logout", "auth"] as const)
      expect(await cmdMyAccount(command, ["--help"])).toBe(0);
    expect(stdout.text()).toContain("ay my auth revoke <id>");
    await expect(cmdMyAccount("login", ["extra"])).rejects.toThrow(/unexpected positional/);
    await expect(cmdMyAccount("logout", ["extra"])).rejects.toThrow(/unexpected positional/);
    await expect(cmdMyAccount("auth", ["frobnicate"])).rejects.toThrow(/unknown command/);
    await expect(cmdMyAccount("auth", ["revoke"])).rejects.toThrow(/usage: ay my auth revoke/);
    await expect(cmdMyAccount("auth", ["tokens", "extra"])).rejects.toThrow(
      /ay my auth tokens: unexpected positional/,
    );
    await expect(cmdMyAccount("login", ["--token", "not-a-token"])).rejects.toThrow(/ayt_/);
  });

  it("refuses an interactive login without a token and notes an environment override", async () => {
    const stdout = captureStdout();
    const isTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    try {
      await expect(cmdMyAccount("login", [])).rejects.toThrow(/pass --token TOKEN or pipe/);
    } finally {
      Object.defineProperty(process.stdin, "isTTY", { value: isTTY, configurable: true });
    }

    process.env.AGENT_YES_TOKEN = environmentToken;
    expect(await cmdMyAccount("login", ["--token", fileToken], { fetch: identityFetch([]) })).toBe(
      0,
    );
    expect(stdout.text()).toContain("AGENT_YES_TOKEN is set and continues to override");
    expect(await storedCredential()).toMatchObject({ token: fileToken });
  });

  it("reads the stored token only for its own origin and tolerates a missing file", async () => {
    expect(await readStoredAccountToken()).toBeNull();
    expect(await removeStoredAccountToken()).toBe(false);
    await storeAccountToken(fileToken);
    expect(await readStoredAccountToken()).toBe(fileToken);
    process.env.AGENT_YES_API_URL = "https://other.example.test";
    await expect(readStoredAccountToken()).rejects.toThrow(/refusing to send it/);
  });

  it("rejects stored credentials of the wrong shape", async () => {
    for (const raw of ["[]", "null", JSON.stringify({ version: 2, origin: "x", token: "y" })]) {
      await storeAccountToken(fileToken);
      await writeFile(accountTokenPath(), raw, "utf8");
      await expect(resolveAccountToken()).rejects.toThrow(/stored account credential .* invalid/);
    }
  });

  it("handles logout when signed out, with an environment token, and on failures", async () => {
    const stdout = captureStdout();
    expect(await cmdMyAccount("logout", [])).toBe(0);
    expect(stdout.text()).toContain("Already signed out.");

    // An already-invalid token (401) is not an error: it is signed out either way.
    process.env.AGENT_YES_TOKEN = environmentToken;
    expect(
      await cmdMyAccount("logout", [], { fetch: json({ error: "sign in required" }, 401) }),
    ).toBe(0);
    expect(stdout.text()).toContain("AGENT_YES_TOKEN is still set");

    await expect(
      cmdMyAccount("logout", [], { fetch: json({ error: "webhooks not configured" }, 503) }),
    ).rejects.toThrow(/server revocation failed: webhooks not configured/);
    await expect(
      cmdMyAccount("logout", [], {
        fetch: (async () => new Response("down", { status: 500 })) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/request failed \(500\)/);
    await expect(
      cmdMyAccount("logout", [], {
        fetch: (async () => {
          throw "synthetic network failure";
        }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/synthetic network failure/);
  });

  it("prints tokens, revocations and status as JSON or text", async () => {
    await storeAccountToken(fileToken);
    const stdout = captureStdout();
    await expect(cmdMyAccount("auth", ["token", "--json"])).rejects.toThrow(/--json/);

    const tokens = {
      tokens: [
        {
          id: "tok_synthetic_this_machine_1",
          name: "This machine",
          createdAt: 1_700_000_000_000,
          lastUsedAt: 1_700_000_500_000,
          revokedAt: null,
          current: true,
        },
      ],
      limit: 20,
    };
    expect(await cmdMyAccount("auth", ["tokens"], { fetch: json(tokens) })).toBe(0);
    expect(stdout.text()).toContain("* tok_synthetic_this_machine_1  This machine");
    expect(await cmdMyAccount("auth", ["tokens", "--json"], { fetch: json(tokens) })).toBe(0);
    expect(stdout.text()).toContain('"limit": 20');

    expect(await cmdMyAccount("auth", ["status", "--json"], { fetch: identityFetch([]) })).toBe(0);
    expect(stdout.text()).toContain(`"tokenFile": ${JSON.stringify(accountTokenPath())}`);

    // Revoking the current token by id also drops the stored copy.
    expect(
      await cmdMyAccount("auth", ["revoke", "tok_synthetic_this_machine_1", "--json"], {
        fetch: json({ revoked: true, current: true }),
      }),
    ).toBe(0);
    expect(stdout.text()).toContain('"current": true');
    await expect(readFile(accountTokenPath(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    await storeAccountToken(fileToken);
    expect(
      await cmdMyAccount("auth", ["revoke", "tok_synthetic_this_machine_1"], {
        fetch: json({ revoked: true, current: true }),
      }),
    ).toBe(0);
    expect(stdout.text()).toContain("The stored copy was removed from this machine.");

    process.env.AGENT_YES_TOKEN = environmentToken;
    expect(
      await cmdMyAccount("auth", ["revoke", "tok_synthetic_this_machine_1"], {
        fetch: json({ revoked: true, current: true }),
      }),
    ).toBe(0);
    expect(stdout.text()).toContain("That was AGENT_YES_TOKEN");
    expect(await cmdMyAccount("auth", [], { fetch: identityFetch([]) })).toBe(0);
    expect(stdout.text()).toContain("Token source: AGENT_YES_TOKEN.");
  });
});
