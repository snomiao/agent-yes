import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

// Test hook: lets a test mutate auth state between two reads of auth.json.
const authReadHook = vi.hoisted(() => ({ onRead: null as null | (() => void) }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      const hook = authReadHook.onRead;
      if (hook && String(args[0]).endsWith("auth.json")) {
        authReadHook.onRead = null;
        const result = actual.readFileSync(...args);
        hook();
        return result;
      }
      return actual.readFileSync(...args);
    }) as typeof actual.readFileSync,
  };
});
import {
  OFFICIAL_AUTH_URL,
  authFilePath,
  cmdAuth,
  defaultProbe,
  DEFAULT_LOCAL_CANDIDATES,
  discoverLocalDeployments,
  normalizeBaseUrl,
  readAuthState,
  resolveLoginTarget,
  withAuthStateLock,
  writeAuthState,
} from "./authCli.ts";

describe("authCli", () => {
  it("normalizes deployment URLs with or without scheme and rejects unsupported schemes or unsafe shell chars", () => {
    expect(normalizeBaseUrl("https://agent-yes.com/")).toBe("https://agent-yes.com");
    expect(normalizeBaseUrl("http://localhost:7432/")).toBe("http://localhost:7432");
    expect(normalizeBaseUrl("ay.example.com")).toBe("https://ay.example.com");
    expect(normalizeBaseUrl("ay.example.com:8443/app/")).toBe("https://ay.example.com:8443/app");

    expect(() => normalizeBaseUrl("ftp://example.com")).toThrow(/Unsupported URL scheme/);
    expect(() => normalizeBaseUrl("ws://localhost:7432")).toThrow(/Unsupported URL scheme/);
    expect(() => normalizeBaseUrl("file:///etc/passwd")).toThrow(/Unsupported URL scheme/);
    expect(() => normalizeBaseUrl("mailto:user@example.com")).toThrow(/Unsupported URL scheme/);
    expect(() => normalizeBaseUrl("https://")).toThrow(/missing a hostname/i);
    expect(() => normalizeBaseUrl("http://")).toThrow(/missing a hostname/i);
    expect(() => normalizeBaseUrl("https:///")).toThrow(/missing a hostname/i);
    expect(() => normalizeBaseUrl("https:")).toThrow(/missing a hostname/i);
    expect(() => normalizeBaseUrl("http:")).toThrow(/missing a hostname/i);
    expect(() => normalizeBaseUrl("https://example.com/a&calc")).toThrow(/unsafe characters/i);
    expect(() => normalizeBaseUrl("https://example.com/a|calc")).toThrow(/unsafe characters/i);
    expect(() => normalizeBaseUrl("https://example.com/a%PATH%")).toThrow(/unsafe characters/i);
    expect(() => normalizeBaseUrl("https://example.com/?next=x")).toThrow(/query string/i);
    expect(() => normalizeBaseUrl("")).toThrow(/cannot be empty/);
  });

  it("discovers only reachable local deployments", async () => {
    const found = await discoverLocalDeployments(
      ["http://localhost:7432", "http://localhost:3000"],
      async (url) => url.endsWith(":7432"),
    );
    expect(found).toEqual([
      { url: "http://localhost:7432", label: "Local (http://localhost:7432)" },
    ]);
  });

  it("includes the local web console origin (7778) in the default candidates", async () => {
    expect(DEFAULT_LOCAL_CANDIDATES).toContain("http://localhost:7778");
    const found = await discoverLocalDeployments(
      [...DEFAULT_LOCAL_CANDIDATES],
      async (url) => url === "http://localhost:7778",
    );
    expect(found).toEqual([
      { url: "http://localhost:7778", label: "Local (http://localhost:7778)" },
    ]);
  });

  it("shell-quotes the deployment URL in the preserved-credentials hint", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
    try {
      await cmdAuth(["login", "--official", "--token", "tok-original", "--no-open"], {
        home,
        stdout: () => {},
      });
      const lines: string[] = [];
      await cmdAuth(["login", "--url", "https://example.com/$foo(bar)", "--no-open"], {
        home,
        stdout: (l) => lines.push(l),
      });
      expect(lines.join("\n")).toContain(
        "ay auth login --url 'https://example.com/$foo(bar)' --token <TOKEN>",
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("probes /auth/ to verify authentication support (rejects 404, unrelated apps, and bare ay serve consoles)", async () => {
    // 1. Unrelated dev server returning 404 on /auth/
    const notFoundFetch = (async () =>
      new Response("Not Found", { status: 404 })) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:3000", 400, notFoundFetch)).toBe(false);

    // 2. Unrelated dev server returning 200 OK generic HTML on /auth/
    const unrelatedFetch = (async () =>
      new Response("<html><head><title>My Vite App</title></head></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      })) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:3000", 400, unrelatedFetch)).toBe(false);

    // 3. Bare self-hosted `ay serve` console: serves `agent-yes · console` at /, but NO /auth/
    const bareConsoleFetch = (async (input: string | URL | Request) => {
      const u = String(input);
      if (u.endsWith("/auth/")) {
        return new Response("not found", { status: 404 });
      }
      return new Response(
        "<!doctype html><html><head><title>agent-yes · console</title></head></html>",
        {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        },
      );
    }) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:7432", 400, bareConsoleFetch)).toBe(false);

    // 4. Genuine agent-yes deployment with /auth/ serving Sign in · agent-yes
    const requestedUrls: string[] = [];
    const authTitleFetch = (async (input: string | URL | Request) => {
      requestedUrls.push(String(input));
      return new Response(
        "<!doctype html><html><head><title>Sign in · agent-yes</title></head></html>",
        {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        },
      );
    }) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:8787/", 400, authTitleFetch)).toBe(true);
    expect(requestedUrls).toEqual(["http://localhost:8787/auth/"]);

    // 5. Genuine agent-yes deployment with /auth/ loading /auth/page.js
    const authScriptFetch = (async () =>
      new Response(
        '<!doctype html><html><head><script type="module" src="/auth/page.js"></script></head></html>',
        {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        },
      )) as unknown as typeof fetch;
    expect(await defaultProbe("https://agent-yes.localhost", 400, authScriptFetch)).toBe(true);

    // 6. Cross-origin 3xx redirect to https://agent-yes.com/auth/ MUST be rejected
    const crossOriginRedirectFetch = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://agent-yes.com/auth/" },
        }),
    ) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:3000", 400, crossOriginRedirectFetch)).toBe(false);
    expect(crossOriginRedirectFetch).toHaveBeenCalledTimes(1);

    // 7. Followed response whose final res.url is on another origin MUST be rejected
    const crossOriginResolvedFetch = (async () => {
      const res = new Response(
        "<!doctype html><html><head><title>Sign in · agent-yes</title></head></html>",
        { status: 200, headers: { "content-type": "text/html" } },
      );
      Object.defineProperty(res, "url", { value: "https://agent-yes.com/auth/" });
      return res;
    }) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:3000", 400, crossOriginResolvedFetch)).toBe(false);

    // 8. Same-origin redirect (e.g. /auth/ -> /auth/index.html) is still allowed
    const sameOriginRedirectFetch = (async (input: string | URL | Request) => {
      if (String(input).endsWith("/auth/")) {
        return new Response(null, {
          status: 302,
          headers: { location: "/auth/index.html" },
        });
      }
      return new Response(
        "<!doctype html><html><head><title>Sign in · agent-yes</title></head></html>",
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:8787", 400, sameOriginRedirectFetch)).toBe(true);
  });

  it("lets interactive users choose official, discovered local, or custom URL", async () => {
    const probe = async (url: string) => url === "http://localhost:7432";

    // Default (empty) -> official
    expect(
      await resolveLoginTarget(
        {},
        { probe, prompt: async () => "", stdout: () => {}, isTTY: true },
      ),
    ).toBe(OFFICIAL_AUTH_URL);

    // Choice 2 -> discovered localhost
    expect(
      await resolveLoginTarget(
        {},
        { probe, prompt: async () => "2", stdout: () => {}, isTTY: true },
      ),
    ).toBe("http://localhost:7432");

    // Choice 3 -> custom URL
    const answers = ["3", "https://fleet.internal:8443/"];
    expect(
      await resolveLoginTarget(
        {},
        { probe, prompt: async () => answers.shift() ?? "", stdout: () => {}, isTTY: true },
      ),
    ).toBe("https://fleet.internal:8443");
  });

  it("rejects repeated conflicting --url values but accepts identical repeats", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
    try {
      const errLines: string[] = [];
      expect(
        await cmdAuth(
          ["login", "--url", "https://one.example", "--url=https://two.example", "--token", "t"],
          { home, stdout: () => {}, stderr: (l) => errLines.push(l) },
        ),
      ).toBe(1);
      expect(errLines.join("\n")).toContain("Conflicting --url");
      expect(readAuthState(home)).toBeNull();

      expect(
        await cmdAuth(
          ["login", "--url", "https://one.example", "--url", "https://one.example", "--token", "t"],
          { home, stdout: () => {} },
        ),
      ).toBe(0);
      expect(readAuthState(home)?.url).toBe("https://one.example");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("does not echo credentials in argument errors and rejects conflicting --token values", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
    try {
      const cases: Array<{ argv: string[]; secrets: string[]; expected: string }> = [
        { argv: ["login", "--tokn=sekret-aaa"], secrets: ["sekret-aaa"], expected: "--tokn" },
        {
          argv: ["login", "--official", "sekret-bbb"],
          secrets: ["sekret-bbb"],
          expected: "Unexpected argument",
        },
        {
          argv: ["login", "--official", "sekret-ccc", "sekret-ddd"],
          secrets: ["sekret-ccc", "sekret-ddd"],
          expected: "Unexpected argument",
        },
        {
          argv: ["login", "--token", "sekret-eee", "--token=sekret-fff"],
          secrets: ["sekret-eee", "sekret-fff"],
          expected: "Conflicting --token",
        },
      ];
      for (const { argv, secrets, expected } of cases) {
        const errLines: string[] = [];
        const code = await cmdAuth(argv, {
          home,
          stdout: () => {},
          stderr: (l) => errLines.push(l),
        });
        const err = errLines.join("\n");
        expect(code, JSON.stringify(argv)).toBe(1);
        expect(err).toContain(expected);
        for (const secret of secrets) expect(err).not.toContain(secret);
        expect(readAuthState(home)).toBeNull();
      }

      expect(
        await cmdAuth(
          ["login", "--official", "--token", "same-tok", "--token=same-tok", "--no-open"],
          {
            home,
            stdout: () => {},
          },
        ),
      ).toBe(0);
      expect(readAuthState(home)?.token).toBe("same-tok");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("surfaces an inaccessible auth path during logout instead of reporting no state", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
    try {
      // auth.json is a directory: unlink fails with EISDIR/EPERM, which must not be hidden.
      mkdirSync(path.join(home, "auth.json"));
      const errLines: string[] = [];
      const outLines: string[] = [];
      expect(
        await cmdAuth(["logout"], {
          home,
          stdout: (l) => outLines.push(l),
          stderr: (l) => errLines.push(l),
        }),
      ).toBe(1);
      expect(errLines.join("\n")).toContain("ay auth logout:");
      expect(outLines.join("\n")).not.toContain("No saved auth state");

      // A home path under a regular file (ENOTDIR) is also surfaced. Windows
      // reports ENOENT for a path below a file, which is "no saved state" there.
      if (process.platform !== "win32") {
        const blocker = path.join(home, "blocker");
        writeFileSync(blocker, "x");
        errLines.length = 0;
        expect(
          await cmdAuth(["logout"], {
            home: path.join(blocker, "sub"),
            stdout: () => {},
            stderr: (l) => errLines.push(l),
          }),
        ).toBe(1);
      }

      // A genuinely missing home is still "no saved state".
      expect(
        await cmdAuth(["logout"], { home: path.join(home, "missing"), stdout: () => {} }),
      ).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("rejects non-integer interactive menu selections", async () => {
    const probe = async () => false;
    for (const answer of ["1.5", "2abc", "-1", "1e1"]) {
      await expect(
        resolveLoginTarget(
          {},
          { probe, prompt: async () => answer, stdout: () => {}, isTTY: true },
        ),
      ).rejects.toThrow(/Invalid selection/);
    }
  });

  it("refuses an implicit --token target that changed concurrently, without overwriting", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
    try {
      writeAuthState(
        { url: "https://fleet.example.com", updatedAt: new Date().toISOString() },
        home,
      );
      // After login reads the saved target, another process switches to a different URL.
      authReadHook.onRead = () => {
        writeAuthState(
          { url: "https://other.example.com", updatedAt: new Date().toISOString() },
          home,
        );
      };
      const errLines: string[] = [];
      expect(
        await cmdAuth(["login", "--token", "tok-racy"], {
          home,
          stdout: () => {},
          stderr: (l) => errLines.push(l),
        }),
      ).toBe(1);
      expect(errLines.join("\n")).toContain("--url");
      expect(readAuthState(home)?.url).toBe("https://other.example.com");
      expect(readAuthState(home)?.token).toBeUndefined();
    } finally {
      authReadHook.onRead = null;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("persists local token state (marked unverified) and clears on logout", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
    try {
      const lines: string[] = [];
      const code = await cmdAuth(
        ["login", "--url", "http://localhost:7432", "--token", "tok123", "--no-open", "--json"],
        {
          home,
          stdout: (l) => lines.push(l),
        },
      );
      expect(code).toBe(0);
      expect(JSON.parse(lines.join("\n"))).toMatchObject({
        url: "http://localhost:7432",
        signInUrl: "http://localhost:7432/auth/",
        targetSaved: true,
        browserOpened: false,
        tokenConfigured: true,
        verified: false,
      });
      expect(readAuthState(home)?.url).toBe("http://localhost:7432");
      expect(readAuthState(home)?.token).toBe("tok123");

      const statusLines: string[] = [];
      expect(await cmdAuth(["status"], { home, stdout: (l) => statusLines.push(l) })).toBe(0);
      expect(statusLines.join("\n")).toContain(
        "configured (token stored locally; not verified against deployment)",
      );
      expect(statusLines.join("\n")).toContain("http://localhost:7432");
      expect(statusLines.join("\n")).toContain("***");

      const statusJsonLines: string[] = [];
      expect(
        await cmdAuth(["status", "--json"], { home, stdout: (l) => statusJsonLines.push(l) }),
      ).toBe(0);
      const statusJson = JSON.parse(statusJsonLines.join("\n"));
      expect(statusJson).toMatchObject({
        configured: true,
        url: "http://localhost:7432",
        mode: "token",
        tokenConfigured: true,
        verified: false,
        token: "***",
      });
      expect(statusJson.loggedIn).toBeUndefined();

      expect(await cmdAuth(["logout"], { home, stdout: () => {} })).toBe(0);
      expect(readAuthState(home)).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reports browser-only target selection honestly without claiming CLI login completed", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
    try {
      const loginLines: string[] = [];
      const code = await cmdAuth(["login", "--official", "--no-open", "--json"], {
        home,
        stdout: (l) => loginLines.push(l),
      });
      expect(code).toBe(0);
      const loginJson = JSON.parse(loginLines.join("\n"));
      expect(loginJson).toMatchObject({
        url: OFFICIAL_AUTH_URL,
        signInUrl: `${OFFICIAL_AUTH_URL}/auth/`,
        targetSaved: true,
        browserOpened: false,
        tokenConfigured: false,
        verified: false,
      });
      expect(loginJson.authenticated).toBeUndefined();

      const textLines: string[] = [];
      expect(
        await cmdAuth(["login", "--official", "--no-open"], {
          home,
          stdout: (l) => textLines.push(l),
        }),
      ).toBe(0);
      expect(textLines.join("\n")).toContain("browser session only");
      expect(textLines.join("\n")).toContain("ay share mcp login");

      const statusJsonLines: string[] = [];
      expect(
        await cmdAuth(["status", "--json"], { home, stdout: (l) => statusJsonLines.push(l) }),
      ).toBe(0);
      const statusJson = JSON.parse(statusJsonLines.join("\n"));
      expect(statusJson.configured).toBe(true);
      expect(statusJson.tokenConfigured).toBe(false);
      expect(statusJson.verified).toBe(false);
      expect(statusJson.url).toBe(OFFICIAL_AUTH_URL);
      expect(statusJson.mode).toBe("target-only");
      expect(statusJson.token).toBeUndefined();

      const statusTextLines: string[] = [];
      expect(await cmdAuth(["status"], { home, stdout: (l) => statusTextLines.push(l) })).toBe(0);
      expect(statusTextLines.join("\n")).toContain("no CLI token stored");
      expect(statusTextLines.join("\n")).toContain(OFFICIAL_AUTH_URL);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("preserves existing saved credentials until a replacement --token login succeeds", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
    try {
      expect(
        await cmdAuth(["login", "--official", "--token", "tok-original", "--no-open"], {
          home,
          stdout: () => {},
        }),
      ).toBe(0);
      const original = readAuthState(home);
      expect(original?.url).toBe(OFFICIAL_AUTH_URL);
      expect(original?.token).toBe("tok-original");

      // Re-running login without --token for the same deployment must preserve the token
      const sameLines: string[] = [];
      expect(
        await cmdAuth(["login", "--official", "--no-open", "--json"], {
          home,
          stdout: (l) => sameLines.push(l),
        }),
      ).toBe(0);
      expect(JSON.parse(sameLines.join("\n"))).toMatchObject({
        url: OFFICIAL_AUTH_URL,
        saved: null,
        targetSaved: false,
        browserOpened: false,
        tokenConfigured: false,
        verified: false,
        preservedCredentials: true,
        activeUrl: OFFICIAL_AUTH_URL,
      });
      expect(readAuthState(home)?.token).toBe("tok-original");

      // Running browser-only login for a DIFFERENT deployment must also preserve existing credentials
      const openedUrls: string[] = [];
      const diffLines: string[] = [];
      expect(
        await cmdAuth(["login", "--url", "http://localhost:7432", "--json"], {
          home,
          open: (u) => {
            openedUrls.push(u);
            return true;
          },
          stdout: (l) => diffLines.push(l),
        }),
      ).toBe(0);
      expect(openedUrls).toEqual(["http://localhost:7432/auth/"]);
      expect(JSON.parse(diffLines.join("\n"))).toMatchObject({
        url: "http://localhost:7432",
        signInUrl: "http://localhost:7432/auth/",
        saved: null,
        targetSaved: false,
        browserOpened: true,
        tokenConfigured: false,
        verified: false,
        preservedCredentials: true,
        activeUrl: OFFICIAL_AUTH_URL,
      });
      expect(readAuthState(home)?.url).toBe(OFFICIAL_AUTH_URL);
      expect(readAuthState(home)?.token).toBe("tok-original");

      // Providing a replacement --token updates both URL and token
      expect(
        await cmdAuth(["login", "--url", "http://localhost:7432", "--token", "tok-new"], {
          home,
          stdout: () => {},
        }),
      ).toBe(0);
      expect(readAuthState(home)?.url).toBe("http://localhost:7432");
      expect(readAuthState(home)?.token).toBe("tok-new");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("rechecks saved credentials before writing a browser-only target if a token was saved concurrently", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
    try {
      const jsonLines: string[] = [];
      const code = await cmdAuth(["login", "--url", "http://localhost:7432", "--json"], {
        home,
        open: async () => {
          // Simulate another process completing `ay auth login --token ...` while browser launch is in flight
          expect(
            await cmdAuth(["login", "--official", "--token", "tok-concurrent", "--no-open"], {
              home,
              stdout: () => {},
            }),
          ).toBe(0);
          return true;
        },
        stdout: (l) => jsonLines.push(l),
      });
      expect(code).toBe(0);
      expect(JSON.parse(jsonLines.join("\n"))).toMatchObject({
        url: "http://localhost:7432",
        saved: null,
        targetSaved: false,
        browserOpened: true,
        tokenConfigured: false,
        preservedCredentials: true,
        activeUrl: OFFICIAL_AUTH_URL,
      });
      expect(readAuthState(home)?.url).toBe(OFFICIAL_AUTH_URL);
      expect(readAuthState(home)?.token).toBe("tok-concurrent");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("never prompts interactively in --json mode so stdout stays pure JSON or empty on error", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
    try {
      const promptSpy = vi.fn(async () => "1");
      const outLines: string[] = [];
      const errLines: string[] = [];

      const code = await cmdAuth(["login", "--json"], {
        home,
        isTTY: true,
        prompt: promptSpy,
        stdout: (l) => outLines.push(l),
        stderr: (l) => errLines.push(l),
      });
      expect(code).toBe(1);
      expect(promptSpy).not.toHaveBeenCalled();
      expect(outLines).toEqual([]);
      expect(errLines.join("\n")).toContain("--json");
      expect(readAuthState(home)).toBeNull();

      // With an explicit target, --json succeeds with valid JSON on stdout and never prompts
      const okLines: string[] = [];
      const okCode = await cmdAuth(["login", "--official", "--no-open", "--json"], {
        home,
        isTTY: true,
        prompt: promptSpy,
        stdout: (l) => okLines.push(l),
      });
      expect(okCode).toBe(0);
      expect(promptSpy).not.toHaveBeenCalled();
      expect(() => JSON.parse(okLines.join("\n"))).not.toThrow();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("rejects missing option values and unknown flags before touching saved credentials", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
    try {
      expect(
        await cmdAuth(["login", "--official", "--token", "tok-keep", "--no-open"], {
          home,
          stdout: () => {},
        }),
      ).toBe(0);

      const invalidCases: string[][] = [
        ["login", "--url"],
        ["login", "--url", "--no-open"],
        ["login", "--url="],
        ["login", "--url=--no-open"],
        ["login", "--token"],
        ["login", "--token", "--json"],
        ["login", "--token="],
        ["login", "--official", "--foo"],
        ["login", "--official", "--local"],
        ["login", "--official", "extra-arg"],
        ["status", "--bogus"],
        ["status", "--token", "abc"],
        ["logout", "--show"],
      ];

      for (const argv of invalidCases) {
        const outLines: string[] = [];
        const errLines: string[] = [];
        const probeSpy = vi.fn(async () => false);
        const code = await cmdAuth(argv, {
          home,
          probe: probeSpy,
          stdout: (l) => outLines.push(l),
          stderr: (l) => errLines.push(l),
        });
        expect(code, `expected failure for ${JSON.stringify(argv)}`).toBe(1);
        expect(outLines, `expected no stdout for ${JSON.stringify(argv)}`).toEqual([]);
        expect(errLines.join("\n"), `expected error message for ${JSON.stringify(argv)}`).not.toBe(
          "",
        );
        expect(probeSpy).not.toHaveBeenCalled();
      }

      // Saved credentials must remain completely intact after all invalid invocations
      expect(readAuthState(home)?.url).toBe(OFFICIAL_AUTH_URL);
      expect(readAuthState(home)?.token).toBe("tok-keep");

      // Hyphen-prefixed tokens are accepted via --token=<val>
      expect(
        await cmdAuth(["login", "--official", "--token=-abc", "--no-open"], {
          home,
          stdout: () => {},
        }),
      ).toBe(0);
      expect(readAuthState(home)?.token).toBe("-abc");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reuses a previously saved deployment target when ay auth login --token is run without a target flag", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
    try {
      // Step 1: user selects a custom deployment target without a token
      expect(
        await cmdAuth(["login", "--url", "https://fleet.example.com", "--no-open"], {
          home,
          stdout: () => {},
        }),
      ).toBe(0);
      expect(readAuthState(home)?.url).toBe("https://fleet.example.com");
      expect(readAuthState(home)?.token).toBeUndefined();

      // Step 2: user follows up with `ay auth login --token <TOKEN>` (even in TTY or --json mode)
      const promptSpy = vi.fn(async () => "1");
      const probeSpy = vi.fn(async () => false);
      const outLines: string[] = [];
      expect(
        await cmdAuth(["login", "--token", "tok-custom-1", "--json"], {
          home,
          isTTY: true,
          prompt: promptSpy,
          probe: probeSpy,
          stdout: (l) => outLines.push(l),
        }),
      ).toBe(0);
      expect(promptSpy).not.toHaveBeenCalled();
      expect(probeSpy).not.toHaveBeenCalled();
      expect(JSON.parse(outLines.join("\n"))).toMatchObject({
        url: "https://fleet.example.com",
        signInUrl: "https://fleet.example.com/auth/",
        targetSaved: true,
        browserOpened: false,
        tokenConfigured: true,
        verified: false,
      });
      expect(readAuthState(home)?.url).toBe("https://fleet.example.com");
      expect(readAuthState(home)?.token).toBe("tok-custom-1");

      // Step 3: when credentials are ALREADY saved, running --token without an explicit
      // target flag must refuse rather than silently binding the new token to existing.url
      const errLines: string[] = [];
      expect(
        await cmdAuth(["login", "--token", "tok-ambiguous"], {
          home,
          isTTY: true,
          prompt: promptSpy,
          stdout: () => {},
          stderr: (l) => errLines.push(l),
        }),
      ).toBe(1);
      expect(errLines.join("\n")).toContain("https://fleet.example.com");
      expect(errLines.join("\n")).toContain("--url");
      expect(readAuthState(home)?.url).toBe("https://fleet.example.com");
      expect(readAuthState(home)?.token).toBe("tok-custom-1");

      // Step 4: explicit --official overrides the saved deployment target
      expect(
        await cmdAuth(["login", "--official", "--token", "tok-official-2"], {
          home,
          stdout: () => {},
        }),
      ).toBe(0);
      expect(readAuthState(home)?.url).toBe(OFFICIAL_AUTH_URL);
      expect(readAuthState(home)?.token).toBe("tok-official-2");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("surfaces corrupt or unreadable auth.json without leaking tokens or overwriting the file", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
    try {
      const file = authFilePath(home);
      const secretToken = "tok-super-secret-value-999";
      const corrupt = `{"url":"https://agent-yes.com","token":"${secretToken}"`;
      writeFileSync(file, corrupt, "utf8");

      expect(() => readAuthState(home)).toThrow(/Cannot parse auth config.*invalid JSON/);

      const statusOut: string[] = [];
      const statusErr: string[] = [];
      expect(
        await cmdAuth(["status"], {
          home,
          stdout: (l) => statusOut.push(l),
          stderr: (l) => statusErr.push(l),
        }),
      ).toBe(1);
      expect(statusOut).toEqual([]);
      expect(statusErr.join("\n")).toContain("invalid JSON");
      expect(statusErr.join("\n")).not.toContain(secretToken);

      const loginOut: string[] = [];
      const loginErr: string[] = [];
      expect(
        await cmdAuth(["login", "--official", "--no-open"], {
          home,
          stdout: (l) => loginOut.push(l),
          stderr: (l) => loginErr.push(l),
        }),
      ).toBe(1);
      expect(loginOut).toEqual([]);
      expect(loginErr.join("\n")).toContain("invalid JSON");
      expect(loginErr.join("\n")).not.toContain(secretToken);
      // Corrupt file must remain untouched rather than being silently overwritten
      expect(readFileSync(file, "utf8")).toBe(corrupt);

      // Unreadable path (directory at auth.json -> EISDIR on all platforms)
      rmSync(file, { force: true });
      mkdirSync(file);
      const dirErr: string[] = [];
      expect(
        await cmdAuth(["status", "--json"], {
          home,
          stdout: () => {},
          stderr: (l) => dirErr.push(l),
        }),
      ).toBe(1);
      expect(dirErr.join("\n")).toContain("Cannot read auth state");

      // Failed writeAuthState must clean up its temporary credential file
      expect(() => writeAuthState({ url: OFFICIAL_AUTH_URL, token: secretToken }, home)).toThrow();
      const leftoverTmp = readdirSync(home).filter((name) => name.endsWith(".tmp"));
      expect(leftoverTmp).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("serializes auth state updates with withAuthStateLock, recovers stale locks, and fails fast on a lock directory", () => {
    const home = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
    try {
      const lockPath = path.join(home, "auth.json.lock");
      // Pre-create a stale lock file (>30s old) and verify recovery succeeds
      writeFileSync(lockPath, "999999\n", "utf8");
      const old = new Date(Date.now() - 60_000);
      utimesSync(lockPath, old, old);

      const result = withAuthStateLock(home, () => "acquired");
      expect(result).toBe("acquired");

      // Ownership-checked release must NOT remove a lock owned by another holder
      const foreignOwner = "99999:other-owner";
      withAuthStateLock(home, () => {
        writeFileSync(lockPath, `${foreignOwner}\n`, "utf8");
      });
      expect(readFileSync(lockPath, "utf8").trim()).toBe(foreignOwner);
      rmSync(lockPath, { force: true });

      // If auth.json.lock is a directory, withAuthStateLock fails cleanly instead of spinning forever
      mkdirSync(lockPath);
      expect(() => withAuthStateLock(home, () => "unreachable")).toThrow(/directory/i);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("does not fabricate tokenSavedAt for legacy auth.json without a timestamp", () => {
    const home = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
    try {
      writeFileSync(
        path.join(home, "auth.json"),
        JSON.stringify({ url: "https://ay.example.test", token: "tok" }),
        "utf8",
      );
      const state = readAuthState(home);
      expect(state?.token).toBe("tok");
      expect(state?.tokenSavedAt).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("does not reclaim a >30s lock whose owner PID is alive, but reclaims a dead owner's", () => {
    const home = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
    try {
      const lockPath = path.join(home, "auth.json.lock");
      const old = new Date(Date.now() - 60_000);

      // Live owner (this process): stale mtime alone must not steal the lock.
      writeFileSync(lockPath, `${process.pid}:slow-owner\n`, "utf8");
      utimesSync(lockPath, old, old);
      expect(() => withAuthStateLock(home, () => "stolen")).toThrow(/Timed out/);
      expect(readFileSync(lockPath, "utf8").trim()).toBe(`${process.pid}:slow-owner`);

      // Dead owner: reclaimed.
      writeFileSync(lockPath, "2147483646:dead-owner\n", "utf8");
      utimesSync(lockPath, old, old);
      expect(withAuthStateLock(home, () => "reclaimed")).toBe("reclaimed");

      // Malformed owner: reclaimed.
      writeFileSync(lockPath, "garbage\n", "utf8");
      utimesSync(lockPath, old, old);
      expect(withAuthStateLock(home, () => "reclaimed")).toBe("reclaimed");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("allows a first-time --token login when no deployment was saved before", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
    try {
      expect(readAuthState(home)).toBeNull();
      expect(
        await cmdAuth(["login", "--token", "tok-fresh", "--official", "--no-open"], {
          home,
          stdout: () => {},
        }),
      ).toBe(0);
      expect(readAuthState(home)?.token).toBe("tok-fresh");
      // Implicit target (no flag) with no saved state: resolved via prompt, must still save.
      const home2 = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
      try {
        expect(
          await cmdAuth(["login", "--token", "tok-fresh2", "--no-open"], {
            home: home2,
            isTTY: true,
            prompt: async () => "1",
            probe: async () => false,
            stdout: () => {},
          }),
        ).toBe(0);
        expect(readAuthState(home2)?.token).toBe("tok-fresh2");
        expect(readAuthState(home2)?.url).toBe(OFFICIAL_AUTH_URL);
      } finally {
        rmSync(home2, { recursive: true, force: true });
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("recovers a stale lock together with a crashed stale .recover lock", () => {
    const home = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
    try {
      const lockPath = path.join(home, "auth.json.lock");
      const old = new Date(Date.now() - 60_000);
      for (const p of [lockPath, `${lockPath}.recover`]) {
        writeFileSync(p, "999999:dead\n", "utf8");
        utimesSync(p, old, old);
      }
      expect(withAuthStateLock(home, () => "ok")).toBe("ok");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
