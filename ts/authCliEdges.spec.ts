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
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OFFICIAL_AUTH_URL,
  authFilePath,
  clearAuthState,
  cmdAuth,
  defaultProbe,
  discoverLocalDeployments,
  withAuthStateLock,
  hasStoredToken,
  normalizeBaseUrl,
  readAuthState,
  resolveLoginTarget,
  writeAuthState,
} from "./authCli.ts";

const homes: string[] = [];
function makeHome(): string {
  const home = mkdtempSync(path.join(tmpdir(), "ay-auth-edge-"));
  homes.push(home);
  return home;
}
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

async function run(args: string[], home: string, extra: Record<string, unknown> = {}) {
  const out: string[] = [];
  const errs: string[] = [];
  const code = await cmdAuth(args, {
    home,
    stdout: (l) => out.push(l),
    stderr: (l) => errs.push(l),
    ...extra,
  });
  return { code, out, errs };
}

function res(init: {
  status?: number;
  body?: string;
  location?: string;
  url?: string;
  noBody?: boolean;
}): Response {
  const status = init.status ?? 200;
  const headers = new Headers();
  if (init.location) headers.set("location", init.location);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    url: init.url ?? "",
    body: null,
    text: async () => init.body ?? "",
  } as unknown as Response;
}

const AUTH_PAGE = "<html><head><title>Sign in - agent-yes</title></head></html>";

describe("authCli: readAuthState validation", () => {
  it("rejects invalid JSON, non-object JSON, and a missing url without echoing contents", () => {
    const home = makeHome();
    const file = authFilePath(home);
    writeFileSync(file, "{not json");
    expect(() => readAuthState(home)).toThrow(/invalid JSON/);
    writeFileSync(file, "[1,2]");
    expect(() => readAuthState(home)).toThrow(/expected a JSON object/);
    writeFileSync(file, "null");
    expect(() => readAuthState(home)).toThrow(/expected a JSON object/);
    writeFileSync(file, JSON.stringify({ url: "   ", token: "tok-secret" }));
    expect(() => readAuthState(home)).toThrow(/missing or invalid "url"/);
    writeFileSync(file, JSON.stringify({ url: 42 }));
    expect(() => readAuthState(home)).toThrow(/missing or invalid "url"/);
  });

  it("wraps a non-ENOENT read failure (auth.json is a directory)", () => {
    const home = makeHome();
    mkdirSync(authFilePath(home));
    expect(() => readAuthState(home)).toThrow(/Cannot read auth state/);
  });

  it("maps legacy loggedInAt, falls back to updatedAt, and drops blank tokens", () => {
    const home = makeHome();
    const file = authFilePath(home);
    writeFileSync(
      file,
      JSON.stringify({
        url: "https://a.example",
        token: "tok",
        loggedInAt: "2020-01-01T00:00:00Z",
      }),
    );
    expect(readAuthState(home)).toEqual({
      url: "https://a.example",
      token: "tok",
      tokenSavedAt: "2020-01-01T00:00:00Z",
      updatedAt: "2020-01-01T00:00:00Z",
    });
    writeFileSync(
      file,
      JSON.stringify({ url: "https://a.example", token: "tok", updatedAt: "2021-02-02T00:00:00Z" }),
    );
    expect(readAuthState(home)?.tokenSavedAt).toBe("2021-02-02T00:00:00Z");
    writeFileSync(
      file,
      JSON.stringify({
        url: "https://a.example",
        token: "  ",
        tokenSavedAt: "2022-03-03T00:00:00Z",
      }),
    );
    const blank = readAuthState(home);
    expect(blank?.token).toBeUndefined();
    expect(blank?.tokenSavedAt).toBeUndefined();
    expect(blank?.updatedAt).toBe("2022-03-03T00:00:00Z");
    expect(hasStoredToken(blank)).toBe(false);
    expect(hasStoredToken(null)).toBe(false);
    expect(hasStoredToken({ url: "x", token: "t" })).toBe(true);
  });
});

describe("authCli: write/clear failure paths", () => {
  it("clearAuthState returns false when missing and rethrows other errors", () => {
    const home = makeHome();
    expect(clearAuthState(home)).toBe(false);
    mkdirSync(path.join(authFilePath(home), "child"), { recursive: true });
    expect(() => clearAuthState(home)).toThrow();
  });

  it("writeAuthState cleans up its temp file when the rename fails", () => {
    const home = makeHome();
    mkdirSync(path.join(authFilePath(home), "child"), { recursive: true });
    expect(() => writeAuthState({ url: "https://a.example" }, home)).toThrow();
    expect(readdirSync(home).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });
});

describe("authCli: normalizeBaseUrl extras", () => {
  it("rejects a fragment, a bare http scheme, and a bare unsupported scheme", () => {
    expect(() => normalizeBaseUrl("https://example.com/#frag")).toThrow(/query string or fragment/);
    expect(() => normalizeBaseUrl("example.com\u0007")).toThrow(/unsafe characters/);
    expect(() => normalizeBaseUrl("javascript:alert")).toThrow(
      /Unsupported URL scheme 'javascript:'/,
    );
    expect(normalizeBaseUrl("  HTTP://Example.COM/a//  ")).toBe("http://example.com/a");
  });
});

describe("authCli: defaultProbe edge cases", () => {
  it("returns false for an unparsable base URL", async () => {
    let called = false;
    const f = (async () => {
      called = true;
      return res({});
    }) as unknown as typeof fetch;
    expect(await defaultProbe("http://[bad", 50, f)).toBe(false);
    expect(called).toBe(false);
  });

  it("follows one same-origin redirect to an auth page", async () => {
    const seen: string[] = [];
    const f = (async (url: string) => {
      seen.push(url);
      return seen.length === 1
        ? res({ status: 302, location: "/auth/index.html" })
        : res({ body: AUTH_PAGE });
    }) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:3000/", 200, f)).toBe(true);
    expect(seen).toEqual(["http://localhost:3000/auth/", "http://localhost:3000/auth/index.html"]);
  });

  it("rejects redirects without location, cross-origin, malformed, or a second hop", async () => {
    const noLoc = (async () => res({ status: 301 })) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:3000", 200, noLoc)).toBe(false);

    const cross = (async () =>
      res({ status: 302, location: "http://evil.example/auth/" })) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:3000", 200, cross)).toBe(false);

    const bad = (async () =>
      res({ status: 302, location: "http://[bad" })) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:3000", 200, bad)).toBe(false);

    let n = 0;
    const twice = (async () => {
      n++;
      return res({ status: 302, location: "/auth/next" });
    }) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:3000", 200, twice)).toBe(false);
    expect(n).toBe(2);
  });

  it("rejects a response whose final URL left the expected origin", async () => {
    const f = (async () =>
      res({ body: AUTH_PAGE, url: "http://other.example/auth/" })) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:3000", 200, f)).toBe(false);
    const same = (async () =>
      res({ body: AUTH_PAGE, url: "http://localhost:3000/auth/" })) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:3000", 200, same)).toBe(true);
    const garbage = (async () =>
      res({ body: AUTH_PAGE, url: "not a url" })) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:3000", 200, garbage)).toBe(false);
  });

  it("returns false when fetch throws and recognizes the auth script marker", async () => {
    const boom = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:3000", 200, boom)).toBe(false);
    const script = (async () =>
      res({ body: '<script src="/static/auth/page.js"></script>' })) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:3000", 200, script)).toBe(true);
  });

  it("reads only a bounded prefix of a streamed body", async () => {
    const filler = "x".repeat(40_000);
    const f = (async () =>
      new Response(`${filler}${AUTH_PAGE}`, { status: 200 })) as unknown as typeof fetch;
    // The marker sits beyond the 16 KiB probe limit, so it must not be seen.
    expect(await defaultProbe("http://localhost:3000", 200, f)).toBe(false);
    const early = (async () =>
      new Response(`${AUTH_PAGE}${filler}`, { status: 200 })) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:3000", 200, early)).toBe(true);
  });
});

describe("authCli: resolveLoginTarget", () => {
  it("validates option combinations and non-interactive modes", async () => {
    await expect(resolveLoginTarget({ official: true, local: true })).rejects.toThrow(
      /at most one of/,
    );
    await expect(resolveLoginTarget({ json: true })).rejects.toThrow(/--json cannot prompt/);
    expect(await resolveLoginTarget({ url: "ay.example.com" })).toBe("https://ay.example.com");
    expect(await resolveLoginTarget({ official: true })).toBe(OFFICIAL_AUTH_URL);
    await expect(resolveLoginTarget({ local: true }, { probe: async () => false })).rejects.toThrow(
      /No local agent-yes deployment/,
    );
    expect(
      await resolveLoginTarget({ local: true }, { probe: async (u) => u.endsWith(":3000") }),
    ).toBe("http://localhost:3000");
    expect(await resolveLoginTarget({}, { probe: async () => false, isTTY: false })).toBe(
      OFFICIAL_AUTH_URL,
    );
  });

  it("handles blank, local, custom, and out-of-range menu answers", async () => {
    const probe = async (u: string) => u.endsWith(":7432");
    const lines: string[] = [];
    const base = { probe, isTTY: true, stdout: (l: string) => lines.push(l) };
    expect(await resolveLoginTarget({}, { ...base, prompt: async () => "" })).toBe(
      OFFICIAL_AUTH_URL,
    );
    expect(lines.join("\n")).toContain("2) Local (http://localhost:7432)");
    expect(await resolveLoginTarget({}, { ...base, prompt: async () => "2" })).toBe(
      "http://localhost:7432",
    );
    const answers = ["3", " custom.example.org/x/ "];
    expect(await resolveLoginTarget({}, { ...base, prompt: async () => answers.shift()! })).toBe(
      "https://custom.example.org/x",
    );
    for (const bad of ["0", "9", "-1", "abc"]) {
      await expect(resolveLoginTarget({}, { ...base, prompt: async () => bad })).rejects.toThrow(
        /Invalid selection/,
      );
    }
  });
});

describe("authCli: cmdAuth argument parsing", () => {
  it("prints help for no subcommand, --help, and -h", async () => {
    const home = makeHome();
    for (const args of [[], ["--help"], ["login", "-h"], ["status", "--help"]]) {
      const r = await run(args, home);
      expect(r.code).toBe(0);
      expect(r.out.join("\n")).toContain("Usage: ay auth");
    }
  });

  it("accepts --url= and --token= forms and a leading-dash token value", async () => {
    const home = makeHome();
    const r = await run(
      ["login", "--url=https://a.example", "--token=-dash-token", "--no-open"],
      home,
    );
    expect(r.code).toBe(0);
    expect(readAuthState(home)).toMatchObject({ url: "https://a.example", token: "-dash-token" });
  });

  it("rejects unknown options, extra arguments, and unknown subcommands", async () => {
    const home = makeHome();
    let r = await run(["login", "--bogus=value"], home);
    expect(r).toMatchObject({ code: 1 });
    expect(r.errs.join("\n")).toContain("Unknown option: --bogus");
    expect(r.errs.join("\n")).not.toContain("value");
    r = await run(["login", "--bogus"], home);
    expect(r.errs.join("\n")).toContain("Unknown option: --bogus");
    r = await run(["status", "extra"], home);
    expect(r.errs.join("\n")).toContain("Unexpected argument");
    r = await run(["frobnicate"], home);
    expect(r.code).toBe(1);
    expect(r.errs.join("\n")).toContain("unknown subcommand 'frobnicate'");
  });

  it("rejects login-only flags on status and logout, and --show on login", async () => {
    const home = makeHome();
    const cases: Array<[string[], string]> = [
      [["login", "--show"], "Unknown option for login: --show"],
      [["status", "--official"], "Unknown option for status: --official"],
      [["status", "--local"], "Unknown option for status: --local"],
      [["status", "--no-open"], "Unknown option for status: --no-open"],
      [["status", "--url", "https://a.example"], "Unknown option for status: --url"],
      [["status", "--token", "tok-x"], "Unknown option for status: --token"],
      [["logout", "--show"], "Unknown option for logout: --show"],
      [["logout", "--official"], "Unknown option for logout: --official"],
      [["logout", "--local"], "Unknown option for logout: --local"],
      [["logout", "--no-open"], "Unknown option for logout: --no-open"],
      [["logout", "--url", "https://a.example"], "Unknown option for logout: --url"],
      [["logout", "--token", "tok-x"], "Unknown option for logout: --token"],
      [["login", "--official", "--local"], "at most one of"],
    ];
    for (const [args, msg] of cases) {
      const r = await run(args, home);
      expect(r.code, args.join(" ")).toBe(1);
      expect(r.errs.join("\n")).toContain(msg);
    }
    expect(readdirSync(home)).toEqual([]);
  });
});

describe("authCli: cmdAuth status", () => {
  it("reports no configuration in text and JSON", async () => {
    const home = makeHome();
    let r = await run(["status"], home);
    expect(r.out.join("\n")).toContain("No deployment configured");
    r = await run(["status", "--json"], home);
    expect(JSON.parse(r.out[0]!)).toEqual({
      configured: false,
      tokenConfigured: false,
      verified: false,
    });
  });

  it("reports a target-only state", async () => {
    const home = makeHome();
    writeAuthState({ url: "https://a.example", updatedAt: "2024-01-01T00:00:00Z" }, home);
    let r = await run(["status"], home);
    expect(r.out.join("\n")).toContain("target configured only");
    expect(r.out.join("\n")).toContain("updated:    2024-01-01T00:00:00Z");
    r = await run(["status", "--json"], home);
    expect(JSON.parse(r.out[0]!)).toMatchObject({ mode: "target-only", tokenConfigured: false });
    writeAuthState({ url: "https://a.example" }, home);
    r = await run(["status"], home);
    expect(r.out.join("\n")).not.toContain("updated:");
  });

  it("masks the token unless --show is given", async () => {
    const home = makeHome();
    writeAuthState(
      { url: "https://a.example", token: "tok-abc", tokenSavedAt: "2024-02-02T00:00:00Z" },
      home,
    );
    let r = await run(["status"], home);
    expect(r.out.join("\n")).toContain("token:      ***");
    expect(r.out.join("\n")).not.toContain("tok-abc");
    r = await run(["status", "--show"], home);
    expect(r.out.join("\n")).toContain("token:      tok-abc");
    r = await run(["status", "--json"], home);
    expect(JSON.parse(r.out[0]!)).toMatchObject({ mode: "token", token: "***" });
    r = await run(["status", "--json", "--show"], home);
    expect(JSON.parse(r.out[0]!)).toMatchObject({ token: "tok-abc" });
  });

  it("falls back to updatedAt when a token has no tokenSavedAt", async () => {
    const home = makeHome();
    writeFileSync(
      authFilePath(home),
      JSON.stringify({ url: "https://a.example", token: "tok-abc" }),
    );
    const r = await run(["status"], home);
    expect(r.out.join("\n")).toMatch(/updated:\s*$/m);
  });

  it("returns 1 with a message when auth.json is unreadable", async () => {
    const home = makeHome();
    writeFileSync(authFilePath(home), "{oops");
    const r = await run(["status"], home);
    expect(r.code).toBe(1);
    expect(r.errs.join("\n")).toContain("ay auth status:");
  });
});

describe("authCli: cmdAuth logout", () => {
  it("handles a missing home, no state, and cleared state in text and JSON", async () => {
    const home = makeHome();
    const missing = path.join(home, "does-not-exist");
    let r = await run(["logout"], missing);
    expect(r.out).toEqual(["No saved auth state."]);
    expect(readdirSync(home)).toEqual([]);
    r = await run(["logout", "--json"], home);
    expect(JSON.parse(r.out[0]!)).toEqual({ cleared: false });
    writeAuthState({ url: "https://a.example" }, home);
    r = await run(["logout"], home);
    expect(r.out).toEqual(["Cleared saved auth state."]);
    writeAuthState({ url: "https://a.example" }, home);
    r = await run(["logout", "--json"], home);
    expect(JSON.parse(r.out[0]!)).toEqual({ cleared: true });
  });

  it("reports a failure when the home path is a file", async () => {
    const home = makeHome();
    const asFile = path.join(home, "file");
    writeFileSync(asFile, "x");
    const r = await run(["logout"], path.join(asFile, "sub"));
    // ENOTDIR (POSIX) or ENOENT (Windows): either a clean error or a clean no-op, never a throw.
    expect([0, 1]).toContain(r.code);
  });
});

describe("authCli: cmdAuth login variants", () => {
  it("reports browserOpened=false when the opener returns false or throws", async () => {
    const home = makeHome();
    let r = await run(["login", "--url", "https://a.example", "--json"], home, {
      open: async () => false,
    });
    expect(JSON.parse(r.out[0]!)).toMatchObject({ browserOpened: false, targetSaved: true });
    r = await run(["login", "--url", "https://a.example", "--json"], home, {
      open: () => {
        throw new Error("no browser");
      },
    });
    expect(JSON.parse(r.out[0]!)).toMatchObject({ browserOpened: false });
    r = await run(["login", "--url", "https://a.example", "--json"], home, {
      open: () => undefined,
    });
    expect(JSON.parse(r.out[0]!)).toMatchObject({
      browserOpened: true,
      signInUrl: "https://a.example/auth/",
    });
  });

  it("prints text output for a target-only save, and skips the opener with --no-open", async () => {
    const home = makeHome();
    const opened: string[] = [];
    let r = await run(["login", "--official", "--no-open"], home, {
      open: (u: string) => void opened.push(u),
    });
    expect(opened).toEqual([]);
    expect(r.out.join("\n")).toContain(`Deployment: ${OFFICIAL_AUTH_URL}`);
    expect(r.out.join("\n")).toContain("Saved deployment target to");
    r = await run(["login", "--official"], home, { open: (u: string) => void opened.push(u) });
    expect(opened).toEqual([`${OFFICIAL_AUTH_URL}/auth/`]);
  });

  it("emits JSON for a token save and for preserved credentials", async () => {
    const home = makeHome();
    let r = await run(["login", "--url", "https://a.example", "--token", "tok-1", "--json"], home);
    expect(JSON.parse(r.out[0]!)).toMatchObject({
      tokenConfigured: true,
      targetSaved: true,
      verified: false,
    });
    r = await run(["login", "--url", "https://b.example", "--no-open", "--json"], home);
    expect(JSON.parse(r.out[0]!)).toMatchObject({
      preservedCredentials: true,
      targetSaved: false,
      activeUrl: "https://a.example",
    });
    expect(readFileSync(authFilePath(home), "utf8")).toContain("tok-1");
  });

  it("refuses an implicit --token when a token is already saved, and reuses a token-less target", async () => {
    const home = makeHome();
    writeAuthState({ url: "https://a.example", token: "tok-1" }, home);
    let r = await run(["login", "--token", "tok-2"], home);
    expect(r.code).toBe(1);
    expect(r.errs.join("\n")).toContain("Existing credentials are saved for https://a.example");
    expect(readAuthState(home)?.token).toBe("tok-1");

    const home2 = makeHome();
    writeAuthState({ url: "https://c.example" }, home2);
    r = await run(["login", "--token", "tok-3"], home2);
    expect(r.code).toBe(0);
    expect(readAuthState(home2)).toMatchObject({ url: "https://c.example", token: "tok-3" });
  });

  it("surfaces an unreadable auth.json and a --json prompt refusal as login errors", async () => {
    const home = makeHome();
    writeFileSync(authFilePath(home), "{oops");
    let r = await run(["login", "--official"], home);
    expect(r.code).toBe(1);
    expect(r.errs.join("\n")).toContain("ay auth login:");
    const home2 = makeHome();
    r = await run(["login", "--json"], home2);
    expect(r.code).toBe(1);
    expect(r.out).toEqual([]);
    expect(r.errs.join("\n")).toContain("--json cannot prompt");
  });
});

describe("authCli: default arguments and environment fallbacks", () => {
  it("resolves the auth file, read, write and clear against $AGENT_YES_HOME by default", () => {
    const home = makeHome();
    const saved = process.env.AGENT_YES_HOME;
    process.env.AGENT_YES_HOME = home;
    try {
      expect(authFilePath()).toBe(path.join(home, "auth.json"));
      expect(readAuthState()).toBeNull();
      expect(writeAuthState({ url: "https://a.example" })).toBe(path.join(home, "auth.json"));
      expect(readAuthState()).toMatchObject({ url: "https://a.example" });
      expect(clearAuthState()).toBe(true);
      expect(clearAuthState()).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.AGENT_YES_HOME;
      else process.env.AGENT_YES_HOME = saved;
    }
  });

  it("defaultProbe and discoverLocalDeployments fall back to their default timeout and probe", async () => {
    // An unparsable URL short-circuits before any network access.
    expect(await defaultProbe("http://[bad")).toBe(false);
    expect(await discoverLocalDeployments(["http://[bad"])).toEqual([]);
  });

  it("resolveLoginTarget picks the official URL when stdin/stdout are not a TTY", async () => {
    if (process.stdin.isTTY && process.stdout.isTTY) return; // would prompt for real
    expect(await resolveLoginTarget({}, { probe: async () => false })).toBe(OFFICIAL_AUTH_URL);
  });

  it("cmdAuth writes to the process streams when no sinks are injected", async () => {
    const home = makeHome();
    const saved = process.env.AGENT_YES_HOME;
    process.env.AGENT_YES_HOME = home;
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await cmdAuth(["--help"])).toBe(0);
      expect(await cmdAuth(["login", "--bogus"])).toBe(1);
      expect(await cmdAuth(["status"])).toBe(0);
      const printed = stdout.mock.calls.map((c) => String(c[0])).join("");
      const errored = stderr.mock.calls.map((c) => String(c[0])).join("");
      expect(printed).toContain("Usage: ay auth");
      expect(printed).toContain("No deployment configured");
      expect(errored).toContain("ay auth: Unknown option: --bogus");
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      if (saved === undefined) delete process.env.AGENT_YES_HOME;
      else process.env.AGENT_YES_HOME = saved;
    }
  });

  it("login --local --json stays silent while probing and reports the detected target", async () => {
    const home = makeHome();
    const r = await run(["login", "--local", "--json", "--no-open"], home, {
      probe: async (u: string) => u === "http://localhost:3001",
    });
    expect(r.code).toBe(0);
    expect(r.out).toHaveLength(1);
    expect(JSON.parse(r.out[0]!)).toMatchObject({ url: "http://localhost:3001" });
  });
});

describe("authCli: response body reading", () => {
  it("reads a small streamed body fully and recognizes it", async () => {
    const f = (async () => new Response(AUTH_PAGE, { status: 200 })) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:3000", 200, f)).toBe(true);
    const html = (async () =>
      new Response("<html>nothing here</html>", { status: 200 })) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:3000", 200, html)).toBe(false);
  });

  it("treats a non-OK final response as not an agent-yes deployment", async () => {
    const f = (async () => new Response(AUTH_PAGE, { status: 500 })) as unknown as typeof fetch;
    expect(await defaultProbe("http://localhost:3000", 200, f)).toBe(false);
  });
});

describe("authCli: lock recovery guards", () => {
  it("does not steal a stale lock while a fresh .recover lock is held, and times out", () => {
    const home = makeHome();
    const lockPath = path.join(home, "auth.json.lock");
    writeFileSync(lockPath, "999999:stale-owner\n");
    const old = new Date(Date.now() - 120_000);
    utimesSync(lockPath, old, old);
    writeFileSync(`${lockPath}.recover`, "recoverer\n");
    expect(() => withAuthStateLock(home, () => "unreachable")).toThrow(
      /Timed out waiting for auth state lock/,
    );
    expect(readFileSync(lockPath, "utf8")).toContain("stale-owner");
  }, 15_000);

  it("releases the lock when the callback throws", () => {
    const home = makeHome();
    expect(() =>
      withAuthStateLock(home, () => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(readdirSync(home)).toEqual([]);
    expect(withAuthStateLock(home, () => 7)).toBe(7);
  });
});
