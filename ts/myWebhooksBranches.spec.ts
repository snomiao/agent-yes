import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cmdMy, type MyWebhooksDeps } from "./myWebhooks.ts";

// Branch coverage for the `ay my webhooks` command surface, driven through cmdMy with a
// fake fetch. No filesystem, no POSIX specifics.

const endpoint = {
  id: "wh_synthetic1234567890",
  kind: "custom",
  name: "Synthetic hook",
  repo: "synthetic/repo",
  filters: { repos: ["synthetic/repo"], kinds: ["pr"] },
  url: "https://example.test/api/webhook/wh_synthetic1234567890/custom",
  eventsToday: 3,
};
const list = {
  endpoints: [endpoint, { ...endpoint, id: "wh_other00000000000000", kind: "github", repo: null }],
  usage: {
    endpoints: 2,
    eventsToday: 5,
    limits: { maxEndpoints: 10, maxEventsPerDay: 100, retentionDays: 7 },
  },
  accountId: "acct",
};

let out = "";
let err = "";
let calls: Array<{ url: string; method: string; body?: string }>;
let responder: (url: URL, init: RequestInit) => Response;
let saved: Record<string, string | undefined>;
let home: string;

const deps = (): MyWebhooksDeps => ({
  send: async () => 0,
  restart: async () => 0,
  listRecords: async () => [],
  fetch: (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    calls.push({
      url: url.pathname + url.search,
      method: init.method ?? "GET",
      body: init.body as string,
    });
    return responder(url, init);
  }) as unknown as typeof fetch,
});

beforeEach(() => {
  out = "";
  err = "";
  calls = [];
  responder = () => Response.json({});
  saved = {
    AGENT_YES_HOME: process.env.AGENT_YES_HOME,
    AGENT_YES_TOKEN: process.env.AGENT_YES_TOKEN,
    AGENT_YES_API_URL: process.env.AGENT_YES_API_URL,
  };
  // Without AGENT_YES_TOKEN the CLI falls back to the stored token file: keep it scratch.
  home = mkdtempSync(path.join(tmpdir(), "ay-my-webhooks-branches-"));
  process.env.AGENT_YES_HOME = home;
  process.env.AGENT_YES_TOKEN = "ayt_synthetic_cli_token";
  process.env.AGENT_YES_API_URL = "https://example.test/";
  vi.spyOn(process.stdout, "write").mockImplementation((c: unknown) => ((out += String(c)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((c: unknown) => ((err += String(c)), true));
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const run = (...args: string[]) => cmdMy(["webhooks", ...args], deps());

describe("ay my webhooks command surface", () => {
  it("prints help and rejects unknown nouns and commands", async () => {
    expect(await cmdMy([], deps())).toBe(0);
    expect(await cmdMy(["help"], deps())).toBe(0);
    expect(out).toContain("ay my login");
    expect(out).toContain("ay my webhooks <command>");
    await expect(cmdMy(["settings"], deps())).rejects.toThrow(
      /unknown account command.*login, logout, auth, webhooks/,
    );
    expect(await run("--help")).toBe(0);
    await expect(run("frobnicate")).rejects.toThrow(/unknown command "frobnicate"/);
  });

  it("lists endpoints for humans and as JSON, including the empty list", async () => {
    responder = () => Response.json(list);
    expect(await run()).toBe(0);
    expect(out).toContain("2/10 endpoints");
    expect(out).toContain("wh_synthetic1234567890");
    expect(out).toContain("synthetic/repo"); // repo shown when set
    out = "";
    expect(await run("ls", "--json")).toBe(0);
    expect(JSON.parse(out).usage.endpoints).toBe(2);
    out = "";
    responder = () => Response.json({ ...list, endpoints: [] });
    expect(await run("list")).toBe(0);
    expect(out).toContain("No webhook endpoints.");
  });

  it("shows, rotates, tests and edits an endpoint", async () => {
    responder = (url) => {
      if (url.pathname.endsWith("/rotate"))
        return Response.json({ id: endpoint.id, secret: "s3cret", previousSecretValidUntil: 0 });
      return Response.json(endpoint);
    };
    expect(await run("show", endpoint.id)).toBe(0);
    expect(await run("show", endpoint.id, "--json")).toBe(0);
    expect(out).toContain(endpoint.name);
    out = "";
    expect(await run("rotate", endpoint.id)).toBe(0);
    expect(out).toContain("rotated wh_synthetic1234567890");
    out = "";
    expect(await run("rotate", endpoint.id, "--json")).toBe(0);
    expect(JSON.parse(out).secret).toBe("s3cret");
    out = "";
    expect(await run("test", endpoint.id)).toBe(0);
    expect(out).toContain("test event stored");
    out = "";
    expect(await run("test", endpoint.id, "--json")).toBe(0);
    // edit: name, repo, clear-repo, filters, and the "nothing to change" error
    out = "";
    expect(await run("edit", endpoint.id, "--name", "Renamed")).toBe(0);
    expect(out).toContain("updated wh_synthetic1234567890");
    expect(await run("edit", endpoint.id, "--repo", " a/b ", "--json")).toBe(0);
    expect(await run("edit", endpoint.id, "--clear-repo")).toBe(0);
    expect(await run("edit", endpoint.id, "--repo", "  ")).toBe(0);
    expect(await run("edit", endpoint.id, "--kind", "pr,review", "--action", "opened")).toBe(0);
    const patches = calls.filter((c) => c.method === "PATCH").map((c) => JSON.parse(c.body!));
    expect(patches[0]).toEqual({ name: "Renamed" });
    expect(patches[1]).toEqual({ repo: "a/b" });
    expect(patches[2]).toEqual({ repo: null });
    expect(patches[3]).toEqual({ repo: null });
    expect(patches[4].filters).toBeTruthy();
    await expect(run("edit", endpoint.id)).rejects.toThrow(/no changes specified/);
    await expect(run("show")).rejects.toThrow(/webhook id is required/);
  });

  it("reads the delivery log: empty, rows, json, truncation hint and bad numbers", async () => {
    responder = () => Response.json({ events: [], first: 0, last: 0 });
    expect(await run("log", endpoint.id)).toBe(0);
    expect(out).toContain("No deliveries.");
    out = "";
    responder = () =>
      Response.json({
        events: [
          { seq: 2, receivedAt: 1000, delivery: "d", event: { kind: "pr", action: "opened" } },
        ],
        first: 1,
        last: 2,
        pageFirst: 2,
        truncated: true,
      });
    expect(await run("log", endpoint.id, "--before", "9")).toBe(0);
    expect(out).toContain('"kind":"pr"');
    expect(err).toContain("--before 2");
    expect(calls.at(-1)!.url).toContain("before=9");
    out = "";
    err = "";
    expect(await run("log", endpoint.id, "--json")).toBe(0);
    expect(JSON.parse(out).last).toBe(2);
    expect(err).toBe(""); // no hint in JSON mode
    await expect(run("log", endpoint.id, "--limit", "0")).rejects.toThrow(/--limit must be/);
    await expect(run("log", endpoint.id, "--since", "-1")).rejects.toThrow(/--since must be/);
    await expect(run("log", endpoint.id, "--before", "0")).rejects.toThrow(/--before must be/);
  });

  it("surfaces API errors with and without a server message", async () => {
    responder = () => Response.json({ error: "endpoint quota reached" }, { status: 403 });
    await expect(run("ls")).rejects.toThrow(/endpoint quota reached/);
    responder = () => new Response("nope", { status: 500 });
    await expect(run("ls")).rejects.toThrow(/request failed \(500\)/);
    responder = () => new Response(null, { status: 204 });
    expect(await run("rm", endpoint.id)).toBe(0);
  });

  it("requires an account token and an owned endpoint selector", async () => {
    delete process.env.AGENT_YES_TOKEN;
    await expect(run("ls")).rejects.toThrow(/sign in required/);
    process.env.AGENT_YES_TOKEN = "ayt_synthetic_cli_token";
    responder = () => Response.json(list);
    await expect(run("subscribe", "wh_nonexistent0000000000", "--once")).rejects.toThrow(
      /no owned webhook endpoint matched/,
    );
  });
});
