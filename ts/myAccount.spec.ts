import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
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

describe("ay my account authentication", () => {
  it("validates a stdin token and stores it with private permissions", async () => {
    const stdout = captureStdout();
    const requests: Request[] = [];
    const deps: MyAccountDeps = {
      fetch: identityFetch(requests),
      readStdin: async () => `  ${fileToken}\n`,
    };

    expect(await cmdMyAccount("login", [], deps)).toBe(0);
    expect(await readFile(accountTokenPath(), "utf8")).toBe(fileToken + "\n");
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
    expect(await readFile(accountTokenPath(), "utf8")).toBe(fileToken + "\n");
    expect(requests.map((request) => [request.method, request.url])).toEqual([
      ["GET", "https://account.example.test/api/webhooks/token"],
      ["DELETE", `https://account.example.test/api/webhooks/token/${tokenId}`],
    ]);
  });

  it("returns non-zero status without an account token", async () => {
    const stdout = captureStdout();
    expect(await cmdMyAccount("auth", [])).toBe(1);
    expect(stdout.text()).toContain("Not signed in");
  });
});
