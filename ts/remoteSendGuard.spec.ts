import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The text of a person at a terminal: CI has none, so say that there is one.
const terminal = vi.hoisted(() => ({ present: true }));
vi.mock("./senderTerminal.ts", () => ({ hasTerminal: () => terminal.present }));

let home: string;
let cli: string;
let statusCode: number;
let statusBody: unknown;
let versionCode: number;
let versionBody: unknown;
let rows: unknown[] | null;
let lsUrls: string[];
let lsCode: number;
let posts: Record<string, unknown>[];
let stderr: string;

beforeEach(async () => {
  await mkdir("tmp", { recursive: true });
  home = await mkdtemp(path.resolve("tmp/remote-send-"));
  vi.stubEnv("AGENT_YES_HOME", home);
  vi.stubEnv("AGENT_YES_PID", "");
  vi.stubEnv("SSH_CONNECTION", undefined);
  terminal.present = true;
  vi.resetModules();
  cli = "bash";
  statusCode = 200;
  statusBody = null;
  versionCode = 200;
  versionBody = { version: "1.338.0", sendTargetGuard: true };
  rows = null;
  lsCode = 200;
  lsUrls = [];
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
        return Response.json({ pid: 1111, cli, cwd: "/repo/target" });
      }
      if (url.pathname === "/api/version") {
        if (versionCode !== 200)
          return new Response(String(versionBody ?? "Not found"), { status: versionCode });
        return Response.json(versionBody);
      }
      if (url.pathname.startsWith("/api/status/")) {
        if (statusCode !== 200)
          return new Response(String(statusBody ?? "Not found"), { status: statusCode });
        return Response.json(statusBody ?? { pid: 1111, cli, cwd: "/repo/target", state: "idle" });
      }
      if (url.pathname === "/api/ls") {
        lsUrls.push(url.toString());
        if (lsCode !== 200)
          return new Response("scoped token: route not permitted", { status: lsCode });
        return Response.json(
          rows ??
            (statusCode === 200
              ? [statusBody ?? { pid: 1111, cli, cwd: "/repo/target", status: "active" }]
              : []),
        );
      }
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

async function sendTo(keyword: string, ...flags: string[]) {
  const { runSubcommand } = await import("./subcommands.ts");
  return runSubcommand([
    "bun",
    "cli.js",
    "send",
    `example-only@host.example:7432:${keyword}`,
    "synthetic prompt",
    ...flags,
  ]);
}

async function send(...flags: string[]) {
  return sendTo("target", ...flags);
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
  expect(posts[0]).toMatchObject({
    keyword: "1111",
    expectedPid: 1111,
    expectedCli: "bash",
    msg: "synthetic prompt",
    code: "enter",
  });
  expect(stderr).toContain("1111 bash");
});

it("text that nobody typed is marked for an agent, and stays plain for a shell", async () => {
  terminal.present = false;
  expect(await send("--raw-keys")).toBe(0);
  expect(posts[0]).toMatchObject({ expectedCli: "bash", msg: "synthetic prompt" });
  cli = "codex";
  vi.resetModules(); // the sender is looked up once per process
  expect(await send()).toBe(0);
  expect(posts[1]).toMatchObject({ expectedCli: "codex" });
  expect(posts[1]!.msg).toMatch(
    /^<ay-remote-msg-[0-9a-f]{8} from="shell [^"]+" t="[^"]+" reply='' attribution="UNVERIFIED-SENDER">synthetic prompt</,
  );
});

it("known remote agents are allowed and the printed target matches the pinned PID", async () => {
  cli = "codex";
  expect(await send()).toBe(0);
  expect(posts[0]).toMatchObject({ keyword: "1111", expectedPid: 1111, expectedCli: "codex" });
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
  rows = [{ pid: 1111, cli: "bash", cwd: "/repo/target", status: "active" }];
  expect(await send()).toBe(1);
  expect(posts).toEqual([]);
  expect(stderr).toContain("--raw-keys");
});

it("missing or malformed target metadata never authorizes a remote write", async () => {
  statusBody = { pid: 1111, cwd: "/repo/target" };
  expect(await send()).toBe(1);
  expect(posts).toEqual([]);
});

it("raw-keys permits an unidentified CLI only after the remote PID is resolved", async () => {
  statusBody = { pid: 1111, cwd: "/repo/target" };
  expect(await send("--raw-keys")).toBe(0);
  expect(posts[0]).toMatchObject({ keyword: "1111", expectedPid: 1111 });
  expect(posts[0]?.expectedCli).toBeUndefined();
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
  expect(posts[0]).toMatchObject({ keyword: "1111", expectedPid: 1111, expectedCli: "codex" });
});

it("legacy fuzzy matches stay ambiguous instead of picking an arbitrary target", async () => {
  statusCode = 404;
  rows = [
    { pid: 1111, cli: "codex", cwd: "/repo/target-alpha", status: "active" },
    { pid: 2222, cli: "codex", cwd: "/repo/target-beta", status: "active" },
  ];
  expect(await send()).toBe(1);
  expect(posts).toEqual([]);
});

it.each([{ state: "stopped" }, { state: "exited" }, { status: "exited" }])(
  "exited status snapshot (%o) never authorizes a remote write",
  async (exitedField) => {
    statusBody = { pid: 1111, cli: "codex", cwd: "/repo/alpha", ...exitedField };
    rows = [{ pid: 2222, cli: "bash", agent_id: "1111abcd", status: "active" }];
    expect(await sendTo("1111")).toBe(1);
    expect(posts).toEqual([]);
    expect(stderr).toContain("exited");
  },
);

it("exited inventory records never authorize a remote write", async () => {
  statusCode = 404;
  rows = [{ pid: 1111, cli: "codex", agent_id: "target", status: "exited" }];
  expect(await send()).toBe(1);
  expect(posts).toEqual([]);
  expect(lsUrls).toHaveLength(1);
  expect(new URL(lsUrls[0]!).searchParams.get("all")).toBeNull();
});

it("fuzzy send resolves the live agent when /api/status fails on an exited predecessor", async () => {
  statusCode = 404;
  statusBody = 'multiple agents match "target"';
  rows = [
    { pid: 1111, cli: "codex", cwd: "/repo/target", status: "exited" },
    { pid: 2222, cli: "codex", cwd: "/repo/target", status: "active" },
  ];
  expect(await send()).toBe(0);
  expect(posts).toHaveLength(1);
  expect(posts[0]?.keyword).toBe("2222");
  expect(stderr).toContain("2222 codex");
  expect(lsUrls).toHaveLength(1);
  expect(new URL(lsUrls[0]!).searchParams.get("all")).toBeNull();
});

it("fuzzy send falls back to live inventory when /api/status returns an exited predecessor", async () => {
  statusBody = { pid: 1111, cli: "codex", cwd: "/repo/target", state: "stopped" };
  rows = [
    { pid: 1111, cli: "codex", cwd: "/repo/target", status: "exited" },
    { pid: 2222, cli: "codex", cwd: "/repo/target", status: "active" },
  ];
  expect(await send()).toBe(0);
  expect(posts).toHaveLength(1);
  expect(posts[0]?.keyword).toBe("2222");
  expect(stderr).toContain("2222 codex");
});

it("a short id of an exited agent never falls back to a live row that merely mentions it", async () => {
  statusBody = {
    pid: 1111,
    agent_id: "abcdef123456",
    cli: "codex",
    cwd: "/repo/target",
    state: "stopped",
  };
  rows = [{ pid: 2222, cli: "codex", cwd: "/repo/abcdef", prompt: "see abcdef", status: "active" }];
  expect(await sendTo("abcdef")).toBe(1);
  expect(posts).toEqual([]);
  expect(lsUrls).toEqual([]);
  expect(stderr).toContain("target agent has exited");
});

it("an exited id-prefix match is not hidden behind a newer exited prompt mention", async () => {
  // /api/status answers with the NEWER exited agent whose prompt mentions the string.
  statusBody = {
    pid: 3333,
    agent_id: "ffff00001111",
    cli: "codex",
    cwd: "/repo/gamma",
    prompt: "see abcdef",
    state: "stopped",
  };
  rows = [
    { pid: 1111, agent_id: "abcdef123456", cli: "codex", cwd: "/repo/alpha", status: "exited" },
    {
      pid: 3333,
      agent_id: "ffff00001111",
      cli: "codex",
      cwd: "/repo/gamma",
      prompt: "see abcdef",
      status: "exited",
    },
    {
      pid: 2222,
      agent_id: "eeee00002222",
      cli: "codex",
      cwd: "/repo/beta",
      prompt: "see abcdef",
      status: "active",
    },
  ];
  expect(await sendTo("abcdef")).toBe(1);
  expect(posts).toEqual([]);
  // The fallback inventory asked for exited rows too, like the live-status path.
  expect(new URL(lsUrls[0]!).searchParams.get("all")).toBe("1");
  expect(stderr).toContain("target agent has exited");
});

it("an interactive scoped token sends to its bound agent when /api/ls is forbidden", async () => {
  // A scoped token may read /api/status for its bound agent but never list the fleet.
  lsCode = 403;
  statusBody = {
    pid: 1111,
    agent_id: "bound0000001",
    cli: "codex",
    cwd: "/repo/target",
    state: "idle",
    scoped: true, // the host proves this token addresses a single agent
  };
  expect(await sendTo("bound0000001")).toBe(0);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ expectedPid: 1111, expectedCli: "codex" });
  // The identity guard is still checked (the daemon must support it).
  versionBody = { version: "1.338.0" };
  posts.length = 0;
  expect(await sendTo("bound0000001")).toBe(1);
  expect(posts).toEqual([]);
});

it("a scoped token never accepts a selector whose pid token names another agent", async () => {
  // The bound agent's prompt merely mentions `1111 claude`; its real pid is 2222.
  lsCode = 403;
  statusBody = {
    pid: 2222,
    agent_id: "bound0000001",
    cli: "claude",
    cwd: "/repo/target",
    state: "idle",
    scoped: true,
  };
  expect(await sendTo("1111 claude")).toBe(1);
  expect(posts).toEqual([]);
});

it("a scoped token never accepts a selector whose hex id token is not its own", async () => {
  // An exited agent's id appears in the bound agent's prompt.
  lsCode = 403;
  statusBody = {
    pid: 1111,
    agent_id: "bound0000001",
    cli: "claude",
    cwd: "/repo/target",
    state: "idle",
    scoped: true,
  };
  expect(await sendTo("deadbeef0001 claude")).toBe(1);
  expect(posts).toEqual([]);
  // Its own pid and id prefix still work.
  expect(await sendTo("1111 claude")).toBe(0);
  expect(await sendTo("bound0 claude")).toBe(0);
});

it("an unscoped host answering 403 on /api/ls (e.g. a proxy) fails closed", async () => {
  lsCode = 403;
  statusBody = {
    pid: 1111,
    agent_id: "bound0000001",
    cli: "codex",
    cwd: "/repo/target",
    state: "idle",
  }; // no `scoped: true`
  expect(await sendTo("bound0000001")).toBe(1);
  expect(posts).toEqual([]);
  expect(stderr).toContain("could not inspect target inventory");
});

it("a scoped token inspecting another agent (403 on /api/status) sends nothing", async () => {
  lsCode = 403;
  statusCode = 403;
  statusBody = "scoped token: not bound to this agent";
  expect(await sendTo("other0000002")).toBe(1);
  expect(posts).toEqual([]);
  expect(stderr).toContain("could not inspect target (HTTP 403");
});

it("fuzzy send still rejects multiple live matches when /api/status reports ambiguity", async () => {
  statusCode = 404;
  statusBody = 'multiple agents match "target"';
  rows = [
    { pid: 1111, cli: "codex", cwd: "/repo/target-alpha", status: "active" },
    { pid: 2222, cli: "codex", cwd: "/repo/target-beta", status: "active" },
  ];
  expect(await send()).toBe(1);
  expect(posts).toEqual([]);
});

it("numeric PID status lookup returning a different PID (agent_id prefix match) is rejected", async () => {
  statusBody = {
    pid: 2222,
    cli: "codex",
    agent_id: "1111abcd",
    cwd: "/repo/alpha",
    state: "idle",
  };
  expect(await sendTo("1111")).toBe(1);
  expect(posts).toEqual([]);
  expect(stderr).toContain("1111");
});

it("all-digit 12-char agent_id selectors succeed on status and inventory paths", async () => {
  statusBody = {
    pid: 1111,
    cli: "codex",
    agent_id: "123456789012",
    cwd: "/repo/alpha",
    state: "idle",
  };
  expect(await sendTo("123456789012")).toBe(0);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({
    keyword: "1111",
    expectedPid: 1111,
    expectedCli: "codex",
  });

  // Also succeeds when /api/status/ is missing and /api/ls resolves the all-digit agent_id.
  posts = [];
  statusCode = 404;
  rows = [
    { pid: 1111, cli: "codex", agent_id: "123456789012", cwd: "/repo/alpha", status: "active" },
  ];
  expect(await sendTo("123456789012")).toBe(0);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({
    keyword: "1111",
    expectedPid: 1111,
    expectedCli: "codex",
  });
});

it("fuzzy keyword matching multiple live agents on /api/ls is rejected even if /api/status returns 200", async () => {
  statusCode = 200;
  statusBody = { pid: 2222, cli: "codex", cwd: "/repo/target-beta", state: "idle" };
  rows = [
    { pid: 1111, cli: "codex", cwd: "/repo/target-alpha", status: "active" },
    { pid: 2222, cli: "codex", cwd: "/repo/target-beta", status: "active" },
  ];
  expect(await send()).toBe(1);
  expect(posts).toEqual([]);
  expect(lsUrls).toHaveLength(1);
});

it("id-shaped selector verifies uniqueness via /api/ls when /api/status omits agent_id", async () => {
  statusCode = 200;
  statusBody = { pid: 1111, cli: "codex", cwd: "/repo/alpha", state: "idle" };

  // Non-matching agent_id (e.g. matched via prompt) is rejected.
  rows = [{ pid: 1111, cli: "codex", agent_id: "deadbeef9999", status: "active" }];
  expect(await sendTo("abcdef012345")).toBe(1);
  expect(posts).toEqual([]);

  // Ambiguous prefix match across two live agents is rejected.
  rows = [
    { pid: 1111, cli: "codex", agent_id: "abcdef012345aa", status: "active" },
    { pid: 2222, cli: "codex", agent_id: "abcdef012345bb", status: "active" },
  ];
  expect(await sendTo("abcdef012345")).toBe(1);
  expect(posts).toEqual([]);

  // Unique matching agent_id succeeds and pins the live agent's PID.
  rows = [{ pid: 1111, cli: "codex", agent_id: "abcdef012345", status: "active" }];
  expect(await sendTo("abcdef012345")).toBe(0);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({
    keyword: "1111",
    expectedPid: 1111,
    expectedCli: "codex",
  });
});

it("two live records sharing one exact agent_id fail closed even when /api/status echoes that id", async () => {
  statusCode = 200;
  statusBody = {
    pid: 1111,
    agent_id: "abcdef123456",
    cli: "codex",
    cwd: "/repo/alpha",
    state: "idle",
  };
  rows = [
    { pid: 1111, cli: "codex", agent_id: "abcdef123456", status: "active" },
    { pid: 2222, cli: "codex", agent_id: "abcdef123456", status: "active" },
  ];
  expect(await sendTo("abcdef123456")).toBe(1);
  expect(posts).toEqual([]);
  expect(stderr).toContain("missing or ambiguous");
});

it("a short id of an exited agent stays protected when /api/status returns 404", async () => {
  statusCode = 404;
  statusBody = "Not Found";
  rows = [
    { pid: 1111, cli: "codex", agent_id: "abcdef123456", status: "exited" },
    { pid: 2222, cli: "codex", cwd: "/repo/alpha", prompt: "see abcdef", status: "active" },
  ];
  expect(await sendTo("abcdef")).toBe(1);
  expect(posts).toEqual([]);
  expect(stderr).toContain("target agent has exited");
  expect(new URL(lsUrls[0]!).searchParams.get("all")).toBe("1");
});

it("a unique exact agent_id beats a longer id sharing its prefix", async () => {
  statusCode = 200;
  statusBody = { pid: 1111, cli: "codex", cwd: "/repo/alpha", state: "idle" };
  rows = [
    { pid: 1111, cli: "codex", agent_id: "abcdef123456", status: "active" },
    { pid: 2222, cli: "codex", agent_id: "abcdef1234567890", status: "active" },
  ];
  expect(await sendTo("abcdef123456")).toBe(0);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ keyword: "1111", expectedPid: 1111 });
});

it("short 6-char hex agent_id pins delivery to the inspected PID instead of the fuzzy ID", async () => {
  statusCode = 200;
  statusBody = {
    pid: 1111,
    cli: "codex",
    agent_id: "abcdef",
    started_at: 1_700_000_000_000,
    cwd: "/repo/alpha",
    state: "idle",
  };
  rows = [
    {
      pid: 1111,
      cli: "codex",
      agent_id: "abcdef",
      started_at: 1_700_000_000_000,
      cwd: "/repo/alpha",
      status: "active",
    },
  ];
  expect(await sendTo("abcdef")).toBe(0);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({
    keyword: "1111",
    expectedPid: 1111,
    expectedCli: "codex",
    expectedAgentId: "abcdef",
    expectedStartedAt: 1_700_000_000_000,
  });
});

it("legacy /api/ls ignoring ?keyword= fails closed instead of pinning an unrelated lone agent", async () => {
  statusCode = 404;
  rows = [{ pid: 1111, cli: "codex", cwd: "/repo/alpha", status: "active" }];
  expect(await sendTo("nonexistent")).toBe(1);
  expect(posts).toEqual([]);
  expect(lsUrls).toHaveLength(1);
});

it("target drift between live /api/status and /api/ls inspection fails closed without POSTing", async () => {
  statusCode = 200;
  statusBody = { pid: 1111, cli: "codex", cwd: "/repo/target", state: "idle" };
  rows = [{ pid: 2222, cli: "codex", cwd: "/repo/target", status: "active" }];
  expect(await send()).toBe(1);
  expect(posts).toEqual([]);
  expect(stderr).toContain("changed between inspection requests");
});

it("multi-token selector with a numeric PID never matches another agent whose prompt mentions it", async () => {
  statusCode = 404;
  rows = [
    {
      pid: 2222,
      cli: "codex",
      cwd: "/repo/alpha",
      prompt: "investigate 1111 codex failure",
      status: "active",
    },
  ];
  expect(await sendTo("1111 codex")).toBe(1);
  expect(posts).toEqual([]);
});

it("CLI substring match in /api/ls counts toward ambiguity alongside a cwd match", async () => {
  statusCode = 200;
  statusBody = { pid: 1111, cli: "claude", cwd: "/repo/code", state: "idle" };
  rows = [
    { pid: 1111, cli: "claude", cwd: "/repo/code", status: "active" },
    { pid: 2222, cli: "codex", cwd: "/repo/other", status: "active" },
  ];
  expect(await sendTo("code")).toBe(1);
  expect(posts).toEqual([]);
  // Fuzzy selectors fetch the unfiltered inventory: the host's `keyword` filter
  // matches CLI names strictly and would hide the codex candidate.
  expect(lsUrls.length).toBeGreaterThan(0);
  for (const u of lsUrls) expect(new URL(u).searchParams.has("keyword")).toBe(false);
});

it("an exited exact agent_id is rejected before a live agent whose id merely extends it", async () => {
  statusCode = 404;
  statusBody = "Not Found";
  rows = [
    { pid: 1111, cli: "codex", agent_id: "abcdef123456", status: "exited" },
    { pid: 2222, cli: "codex", agent_id: "abcdef1234567890", status: "active" },
  ];
  expect(await sendTo("abcdef123456")).toBe(1);
  expect(posts).toEqual([]);
  expect(stderr).toContain("target agent has exited");
});

it("retains started_at and agent_id from /api/status when /api/ls omits them", async () => {
  statusCode = 200;
  statusBody = {
    pid: 1111,
    cli: "codex",
    agent_id: "a1b2c3d4e5f6",
    started_at: 1_700_000_000_000,
    cwd: "/repo/target",
    state: "idle",
  };
  rows = [{ pid: 1111, cli: "codex", cwd: "/repo/target", status: "active" }];
  expect(await send()).toBe(0);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({
    keyword: "1111",
    expectedPid: 1111,
    expectedCli: "codex",
    expectedAgentId: "a1b2c3d4e5f6",
    expectedStartedAt: 1_700_000_000_000,
  });
});

it("fails closed when remote /api/version lacks sendTargetGuard or is missing", async () => {
  cli = "codex";
  versionBody = { version: "1.337.0" };
  expect(await send()).toBe(1);
  expect(posts).toEqual([]);
  expect(stderr).toContain("identity-guarded /api/send");
  expect(stderr).toContain("--raw-keys");

  stderr = "";
  versionCode = 404;
  versionBody = "Not found";
  expect(await send()).toBe(1);
  expect(posts).toEqual([]);
  expect(stderr).toContain("identity-guarded /api/send");
});

it("--raw-keys allows sending to an older server without sendTargetGuard", async () => {
  cli = "codex";
  versionBody = { version: "1.337.0" };
  expect(await send("--raw-keys")).toBe(0);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ keyword: "1111", expectedPid: 1111, expectedCli: "codex" });
});

it("a short hex id of an exited agent is refused even when /api/status answers 200 with a live prompt match", async () => {
  statusBody = { pid: 2222, cli: "codex", cwd: "/repo/alpha", state: "idle" };
  rows = [
    { pid: 1111, cli: "codex", cwd: "/repo/beta", agent_id: "abcdef123456", status: "exited" },
    { pid: 2222, cli: "codex", cwd: "/repo/alpha", prompt: "see abcdef", status: "active" },
  ];
  expect(await sendTo("abcdef")).toBe(1);
  expect(posts).toEqual([]);
  expect(stderr).toContain("target agent has exited");
  expect(new URL(lsUrls[0]!).searchParams.get("all")).toBe("1");
});

it("a multi-token selector is matched over the unfiltered inventory so ambiguity is not hidden", async () => {
  statusBody = { pid: 1111, cli: "codex", cwd: "/repo/other", state: "idle" };
  rows = [
    { pid: 1111, cli: "codex", cwd: "/repo/other", prompt: "alpha codex notes", status: "active" },
    { pid: 2222, cli: "codex", cwd: "/repo/alpha", prompt: "unrelated", status: "active" },
  ];
  expect(await sendTo("alpha codex")).toBe(1);
  expect(posts).toEqual([]);
  expect(stderr).toContain("missing or ambiguous");
  expect(new URL(lsUrls[0]!).searchParams.has("keyword")).toBe(false);
});

it("an exited agent's short id inside a multi-token selector is never fuzzy-matched to a live prompt mention", async () => {
  statusBody = { pid: 2222, cli: "codex", cwd: "/repo/alpha", state: "idle" };
  rows = [
    { pid: 1111, cli: "codex", cwd: "/repo/beta", agent_id: "abcdef123456", status: "exited" },
    { pid: 2222, cli: "codex", cwd: "/repo/alpha", prompt: "see abcdef codex", status: "active" },
  ];
  expect(await sendTo("abcdef codex")).toBe(1);
  expect(posts).toEqual([]);
  expect(stderr).toContain("target agent has exited");
  expect(new URL(lsUrls[0]!).searchParams.get("all")).toBe("1");
});

it("a hex id token in a compound selector never fuzzy-matches another agent's prompt", async () => {
  statusCode = 404;
  rows = [
    { pid: 1111, cli: "claude", agent_id: "abcdef123456", cwd: "/repo/alpha", status: "active" },
    { pid: 2222, cli: "codex", cwd: "/repo/beta", prompt: "see abcdef", status: "active" },
  ];
  expect(await sendTo("abcdef codex")).toBe(1);
  expect(posts).toEqual([]);
  expect(stderr).toContain("missing or ambiguous");
});

it("a compound selector with a hex id prefix and a matching cli still pins that agent", async () => {
  statusCode = 404;
  rows = [
    { pid: 1111, cli: "codex", agent_id: "abcdef123456", cwd: "/repo/alpha", status: "active" },
    { pid: 2222, cli: "codex", cwd: "/repo/beta", prompt: "see abcdef", status: "active" },
  ];
  expect(await sendTo("abcdef codex")).toBe(0);
  expect(posts[0]).toMatchObject({ expectedPid: 1111 });
});

it("a 5-char hex id in a compound selector keeps the exited-id protection of the standalone form", async () => {
  statusCode = 404;
  rows = [
    { pid: 1111, cli: "codex", agent_id: "abcde123456", status: "exited" },
    { pid: 2222, cli: "codex", cwd: "/repo/alpha", prompt: "see abcde", status: "active" },
  ];
  expect(await sendTo("abcde codex")).toBe(1);
  expect(posts).toEqual([]);
  expect(stderr).toContain("target agent has exited");
  expect(new URL(lsUrls[0]!).searchParams.get("all")).toBe("1");
});

it("an exited exact id in a compound selector beats a live longer id that merely starts with it", async () => {
  statusCode = 404;
  statusBody = 'no agent matches "abcdef123456 codex"';
  rows = [
    { pid: 1111, cli: "codex", cwd: "/repo/beta", agent_id: "abcdef123456", status: "exited" },
    { pid: 2222, cli: "codex", cwd: "/repo/alpha", agent_id: "abcdef1234567890", status: "active" },
  ];
  expect(await sendTo("abcdef123456 codex")).toBe(1);
  expect(posts).toEqual([]);
  expect(stderr).toContain("target agent has exited");
});

it("a host 404 for a CLI substring does not authorize delivery through a broader substring match", async () => {
  statusCode = 404;
  statusBody = 'no agent matches "claud"';
  rows = [{ pid: 2222, cli: "claude", cwd: "/repo/other", status: "active" }];
  expect(await sendTo("claud")).toBe(1);
  expect(posts).toEqual([]);
});

it("a Rust host 404 on a workdir-only keyword is not overridden by the client's broader matching", async () => {
  statusCode = 404;
  statusBody = 'no agent matches "scratch-area"';
  // The row's spawn cwd does not contain the keyword; only its sampled `workdir` does,
  // which the host's selector never consults.
  rows = [
    {
      pid: 2222,
      cli: "codex",
      cwd: "/repo/alpha",
      workdir: "/repo/scratch-area",
      status: "active",
    },
  ];
  expect(await sendTo("scratch-area")).toBe(1);
  expect(posts).toEqual([]);
});

it("a Rust host 404 on a multi-token keyword is not overridden by splitting it into tokens", async () => {
  statusCode = 404;
  statusBody = 'no agent matches "alpha codex"';
  // Each token matches (cwd, cli) but the whole phrase does not, as on the host.
  rows = [{ pid: 2222, cli: "codex", cwd: "/repo/alpha", status: "active" }];
  expect(await sendTo("alpha codex")).toBe(1);
  expect(posts).toEqual([]);
});

it("an exact live id binds its compound token even when it fails the other token", async () => {
  statusCode = 404;
  statusBody = 'no agent matches "abcdef123456 codex"';
  rows = [
    { pid: 1111, cli: "claude", cwd: "/repo/beta", agent_id: "abcdef123456", status: "active" },
    { pid: 2222, cli: "codex", cwd: "/repo/alpha", agent_id: "abcdef1234567890", status: "active" },
  ];
  expect(await sendTo("abcdef123456 codex")).toBe(1);
  expect(posts).toEqual([]);
});

it("a compound selector's non-id tokens are strict after a host 404 (`abcdef claud`)", async () => {
  statusCode = 404;
  statusBody = 'no agent matches "abcdef claud"';
  rows = [
    { pid: 1111, cli: "claude", cwd: "/repo/beta", agent_id: "abcdef123456", status: "active" },
  ];
  expect(await sendTo("abcdef claud")).toBe(1);
  expect(posts).toEqual([]);
});

it("an exited fuzzy match is not replaced by a live agent that only matches by CLI substring", async () => {
  statusBody = { pid: 1111, cli: "claude", cwd: "/repo/code", state: "stopped" };
  rows = [
    { pid: 1111, cli: "claude", cwd: "/repo/code", status: "exited" },
    { pid: 2222, cli: "codex", cwd: "/repo/other", status: "active" },
  ];
  expect(await sendTo("code")).toBe(1);
  expect(posts).toEqual([]);
});
