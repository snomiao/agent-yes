import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  OFFICIAL_AUTH_URL,
  cmdAuth,
  defaultProbe,
  discoverLocalDeployments,
  normalizeBaseUrl,
  readAuthState,
  resolveLoginTarget,
} from "./authCli.ts";

describe("authCli", () => {
  it("normalizes deployment URLs with or without scheme", () => {
    expect(normalizeBaseUrl("https://agent-yes.com/")).toBe("https://agent-yes.com");
    expect(normalizeBaseUrl("http://localhost:7432/")).toBe("http://localhost:7432");
    expect(normalizeBaseUrl("ay.example.com")).toBe("https://ay.example.com");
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

  it("verifies local candidates are actual agent-yes deployments (rejects 404 and unrelated apps)", async () => {
    // 1. Unrelated dev server returning 404 on /api/health and /
    const notFoundFetch = (async () =>
      new Response("Not Found", { status: 404 })) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:3000", 400, notFoundFetch)).toBe(false);

    // 2. Unrelated dev server returning 200 OK generic health & HTML
    const unrelatedFetch = (async (input: string | URL | Request) => {
      const u = String(input);
      if (u.endsWith("/api/health")) {
        return new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("<html><head><title>My Vite App</title></head></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:3000", 400, unrelatedFetch)).toBe(false);

    // 3. Genuine agent-yes deployment via /api/health JSON marker
    const healthMatchFetch = (async (input: string | URL | Request) => {
      if (String(input).endsWith("/api/health")) {
        return new Response(JSON.stringify({ service: "agent-yes", ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:8787", 400, healthMatchFetch)).toBe(true);

    // 4. Genuine local `ay serve` console (401 on /api/health, 200 HTML with agent-yes title on /)
    const serveConsoleFetch = (async (input: string | URL | Request) => {
      if (String(input).endsWith("/api/health")) {
        return new Response("unauthorized", { status: 401 });
      }
      return new Response(
        "<!doctype html><html><head><title>agent-yes · console</title></head></html>",
        {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        },
      );
    }) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:7432", 400, serveConsoleFetch)).toBe(true);

    // 5. Genuine deployment identified by x-agent-yes header
    const headerFetch = (async () =>
      new Response("ok", {
        status: 200,
        headers: { "x-agent-yes": "1" },
      })) as unknown as typeof fetch;
    expect(await defaultProbe("https://agent-yes.localhost", 400, headerFetch)).toBe(true);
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

  it("persists auth state on login and clears on logout", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
    try {
      const lines: string[] = [];
      const code = await cmdAuth(
        ["login", "--url", "http://localhost:7432", "--token", "tok123", "--no-open"],
        {
          home,
          stdout: (l) => lines.push(l),
        },
      );
      expect(code).toBe(0);
      expect(readAuthState(home)?.url).toBe("http://localhost:7432");
      expect(readAuthState(home)?.token).toBe("tok123");

      const statusLines: string[] = [];
      expect(await cmdAuth(["status"], { home, stdout: (l) => statusLines.push(l) })).toBe(0);
      expect(statusLines.join("\n")).toContain("logged in");
      expect(statusLines.join("\n")).toContain("http://localhost:7432");
      expect(statusLines.join("\n")).toContain("***");

      const statusJsonLines: string[] = [];
      expect(
        await cmdAuth(["status", "--json"], { home, stdout: (l) => statusJsonLines.push(l) }),
      ).toBe(0);
      expect(JSON.parse(statusJsonLines.join("\n"))).toMatchObject({
        loggedIn: true,
        url: "http://localhost:7432",
        mode: "token",
        token: "***",
      });

      expect(await cmdAuth(["logout"], { home, stdout: () => {} })).toBe(0);
      expect(readAuthState(home)).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reports loggedIn: false when only a deployment target was chosen without a token", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
    try {
      const loginLines: string[] = [];
      const code = await cmdAuth(["login", "--official", "--no-open", "--json"], {
        home,
        stdout: (l) => loginLines.push(l),
      });
      expect(code).toBe(0);
      expect(JSON.parse(loginLines.join("\n"))).toMatchObject({
        url: OFFICIAL_AUTH_URL,
        authenticated: false,
      });

      const statusJsonLines: string[] = [];
      expect(
        await cmdAuth(["status", "--json"], { home, stdout: (l) => statusJsonLines.push(l) }),
      ).toBe(0);
      const statusJson = JSON.parse(statusJsonLines.join("\n"));
      expect(statusJson.loggedIn).toBe(false);
      expect(statusJson.url).toBe(OFFICIAL_AUTH_URL);
      expect(statusJson.mode).toBe("unauthenticated");
      expect(statusJson.token).toBeUndefined();

      const statusTextLines: string[] = [];
      expect(await cmdAuth(["status"], { home, stdout: (l) => statusTextLines.push(l) })).toBe(0);
      expect(statusTextLines.join("\n")).toContain("not logged in");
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
        authenticated: false,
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
          },
          stdout: (l) => diffLines.push(l),
        }),
      ).toBe(0);
      expect(openedUrls).toEqual(["http://localhost:7432/login"]);
      expect(JSON.parse(diffLines.join("\n"))).toMatchObject({
        url: "http://localhost:7432",
        saved: null,
        authenticated: false,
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
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
