import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The text of a person at a terminal: CI has none, so say that there is one.
vi.mock("./senderTerminal.ts", () => ({ hasTerminal: () => true }));

let home: string;
let posts: Record<string, unknown>[];

beforeEach(async () => {
  await mkdir("tmp", { recursive: true });
  home = await mkdtemp(path.resolve("tmp/remote-source-"));
  vi.stubEnv("AGENT_YES_HOME", home);
  vi.stubEnv("AGENT_YES_PID", "");
  vi.resetModules();
  posts = [];
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)));
        return Response.json({ pid: 1111, cli: "claude", cwd: "/repo/target" });
      }
      // The target is verified before anything is posted (#620): version capability,
      // the resolved status, and the live inventory must all agree on one agent.
      const url = new URL(_input);
      const agent = { pid: 1111, cli: "claude", cwd: "/repo/target", status: "idle" };
      if (url.pathname === "/api/version")
        return Response.json({ version: "1.338.0", sendTargetGuard: true });
      if (url.pathname.startsWith("/api/status/"))
        return Response.json({ ...agent, state: "idle" });
      if (url.pathname === "/api/ls") return Response.json([agent]);
      return new Response("not found", { status: 404 });
    }),
  );
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

async function send(...args: string[]) {
  const { runSubcommand } = await import("./subcommands.ts");
  return runSubcommand(["bun", "cli.js", "send", "example-only@host.example:7432:target", ...args]);
}

it("a positional --source message is sanitized before a remote send", async () => {
  await send("hello \x1b[31mred\x1b[0m ‮evil", "--source", "stdin", "--force");
  expect(posts).toHaveLength(1);
  const msg = String(posts[0]!.msg);
  expect(msg).toContain("hello");
  expect(msg).not.toContain("\x1b");
  expect(msg).not.toContain("‮");
});

it("a positional message without --source is delivered verbatim", async () => {
  await send("hello \x1b[31mred", "--force");
  expect(posts).toHaveLength(1);
  expect(String(posts[0]!.msg)).toContain("\x1b[31m");
});
