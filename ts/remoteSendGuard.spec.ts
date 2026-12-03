import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let home: string;
let cli: string;
let statusCode: number;
let statusBody: unknown;
let rows: unknown[];
let posts: Record<string, unknown>[];
let stderr: string;

beforeEach(async () => {
  await mkdir("tmp", { recursive: true });
  home = await mkdtemp(path.resolve("tmp/remote-send-"));
  vi.stubEnv("AGENT_YES_HOME", home);
  vi.stubEnv("AGENT_YES_PID", "");
  vi.resetModules();
  cli = "bash";
  statusCode = 200;
  statusBody = null;
  rows = [];
  posts = [];
  stderr = "";
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    stderr += String(text);
    return true;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)));
        return Response.json({ pid: 1111, cli, cwd: "/repo/alpha" });
      }
      if (url.pathname.startsWith("/api/status/")) {
        if (statusCode !== 200)
          return new Response(String(statusBody ?? "Not found"), { status: statusCode });
        return Response.json(statusBody ?? { pid: 1111, cli, cwd: "/repo/alpha", state: "idle" });
      }
      if (url.pathname === "/api/ls") return Response.json(rows);
      throw new Error("unexpected read-only remote request");
    }),
  );
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

async function send(...flags: string[]) {
  const { runSubcommand } = await import("./subcommands.ts");
  return runSubcommand([
    "bun",
    "cli.js",
    "send",
    "example-only@host.example:7432:target",
    "synthetic prompt",
    ...flags,
  ]);
}

it.each(["bash", "cmd", "powershell", "unknown-tui"])(
  "remote %s receives no bytes without raw-keys",
  async (target) => {
    cli = target;
    expect(await send("--force", "--raw", "--no-wait")).toBe(1);
    expect(posts).toEqual([]);
    expect(stderr).toContain(target);
    expect(stderr).toContain("--raw-keys");
  },
);

it("an explicit raw-keys override reaches the resolved remote PID", async () => {
  expect(await send("--raw-keys")).toBe(0);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ keyword: "1111", msg: "synthetic prompt", code: "enter" });
  expect(stderr).toContain("1111 bash");
});

it("known remote agents are allowed and the printed target matches the pinned PID", async () => {
  cli = "codex";
  expect(await send()).toBe(0);
  expect(posts[0]?.keyword).toBe("1111");
  expect(stderr).toContain("1111 codex");
});

it("unavailable CLI defaults cannot authorize a remote prompt", async () => {
  const defaults = await import("./configShared.ts");
  vi.spyOn(defaults, "loadSharedCliDefaults").mockRejectedValueOnce(
    new Error("synthetic loader failure"),
  );
  cli = "codex";
  expect(await send()).toBe(1);
  expect(posts).toEqual([]);
  expect(stderr).toContain("--raw-keys");
});

it("legacy hosts use their inventory to enforce the same shell guard", async () => {
  statusCode = 404;
  rows = [{ pid: 1111, cli: "bash", cwd: "/repo/alpha", status: "active" }];
  expect(await send()).toBe(1);
  expect(posts).toEqual([]);
  expect(stderr).toContain("--raw-keys");
});

it("missing or malformed target metadata never authorizes a remote write", async () => {
  statusBody = { pid: 1111, cwd: "/repo/alpha" };
  expect(await send()).toBe(1);
  expect(posts).toEqual([]);
});

it("raw-keys permits an unidentified CLI only after the remote PID is resolved", async () => {
  statusBody = { pid: 1111, cwd: "/repo/alpha" };
  expect(await send("--raw-keys")).toBe(0);
  expect(posts[0]?.keyword).toBe("1111");
  expect(stderr).toContain("1111 unknown");
});

it("unresolved remote PIDs stay unwritable even with raw-keys", async () => {
  statusBody = { cli: "codex" };
  expect(await send("--raw-keys")).toBe(1);
  expect(posts).toEqual([]);
});

it("an HTTP inspection failure never falls through to a send", async () => {
  statusCode = 503;
  statusBody = "temporarily unavailable";
  expect(await send()).toBe(1);
  expect(posts).toEqual([]);
});

it("legacy exact agent identities win over additional fuzzy matches", async () => {
  statusCode = 404;
  rows = [
    { pid: 2222, cli: "bash", agent_id: "another", status: "active" },
    { pid: 1111, cli: "codex", agent_id: "target", status: "active" },
  ];
  cli = "codex";
  expect(await send()).toBe(0);
  expect(posts[0]?.keyword).toBe("1111");
});

it("legacy fuzzy matches stay ambiguous instead of picking an arbitrary target", async () => {
  statusCode = 404;
  rows = [
    { pid: 1111, cli: "codex", cwd: "/repo/alpha", status: "active" },
    { pid: 2222, cli: "codex", cwd: "/repo/beta", status: "active" },
  ];
  expect(await send()).toBe(1);
  expect(posts).toEqual([]);
});
