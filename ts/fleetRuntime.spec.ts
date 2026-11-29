import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
import { fleetRuntime, LaunchRejected, type FleetDeps } from "./fleetRuntime.ts";
import { inlineRef } from "./fleetRemote.ts";
import type { FleetRole } from "./fleetSchema.ts";
import type { FleetRecord } from "./fleetState.ts";
import { readGlobalPids } from "./globalPidIndex.ts";
import { readAncestryTable } from "./senderAncestry.ts";
import { loadProvision } from "./ws.ts";

// Every `ay` subprocess the runtime starts goes through promisify(execFile).
// Record the argv instead of running anything, and fail on demand.
const launcher = vi.hoisted(() => ({
  calls: [] as {
    args: string[];
    opts: { cwd?: string; env?: NodeJS.ProcessEnv };
    input?: string;
  }[],
  failure: undefined as undefined | ((args: string[]) => { code?: number; stderr?: string } | void),
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const execFile = Object.assign(
    () => {
      throw new Error("Unexpected callback execFile");
    },
    {
      [Symbol.for("nodejs.util.promisify.custom")]: (
        _file: string,
        [, ...args]: string[],
        opts: { cwd?: string; env?: NodeJS.ProcessEnv },
      ) => {
        const call: (typeof launcher.calls)[number] = { args, opts };
        launcher.calls.push(call);
        const failure = launcher.failure?.(args);
        const done = failure
          ? Promise.reject(Object.assign(new Error("exit"), failure))
          : Promise.resolve({ stdout: "", stderr: "" });
        return Object.assign(done, {
          child: { stdin: { end: (input?: string) => (call.input = input) } },
        });
      },
    },
  );
  return { ...actual, execFile };
});
vi.mock("./ws.ts", () => ({ loadProvision: vi.fn() }));
vi.mock("./globalPidIndex.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./globalPidIndex.ts")>()),
  readGlobalPids: vi.fn(async () => []),
}));
vi.mock("./senderAncestry.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./senderAncestry.ts")>()),
  readAncestryTable: vi.fn(async () => null),
}));

let dir: string;
let deps: FleetDeps & {
  remotePost: Mock<FleetDeps["remotePost"]>;
  remoteSend: Mock<FleetDeps["remoteSend"]>;
  envelopeCost: Mock<FleetDeps["envelopeCost"]>;
};
const role = (extra: Partial<FleetRole> = {}): FleetRole => ({
  name: "worker",
  cli: "codex",
  host: "local",
  cwd: path.join(dir, "alpha"),
  mode: "resident",
  yes: false,
  routes: [],
  spawns: [],
  ...extra,
});
const record = (extra: Partial<FleetRecord> = {}): FleetRecord => ({
  role: "worker",
  host: "local",
  cli: "codex",
  cwd: "/repo/alpha",
  agentId: "agt_aaaa1111",
  pid: 1111,
  mode: "resident",
  startedAt: 1000,
  ...extra,
});
const remote = { host: "host-b", remoteSpec: "host-b" };
const provision = (impl: Record<string, unknown>) =>
  vi.mocked(loadProvision).mockResolvedValue(impl as never);

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "fleet-runtime-"));
  vi.stubEnv("AGENT_YES_HOME", dir);
  vi.stubEnv("CODEHOST_WS_ROOT", "/repo");
  // A launch inherits the manager's environment; start from an unshared one.
  vi.stubEnv("AGENT_YES_NO_CWD_WARN", undefined);
  await writeFile(
    path.join(dir, "remotes.yaml"),
    "remotes: {host-b: {url: 'http://host-b.example', token: example-only}}",
  );
  launcher.calls = [];
  launcher.failure = undefined;
  vi.mocked(loadProvision).mockReset();
  vi.mocked(readGlobalPids).mockReset().mockResolvedValue([]);
  vi.mocked(readAncestryTable).mockReset().mockResolvedValue(null);
  deps = {
    maxBody: 1024,
    envelopeCost: vi.fn<FleetDeps["envelopeCost"]>(async () => 0),
    remotePost: vi.fn<FleetDeps["remotePost"]>(),
    remoteSend: vi.fn<FleetDeps["remoteSend"]>(),
    gracefulExit: async (cli: string) => (["claude", "codex"].includes(cli) ? "/exit" : undefined),
  };
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

it("launches a local role with every vendor flag in a created working directory", async () => {
  const transport = fleetRuntime(deps);
  const r = role({
    cli: "claude",
    yes: true,
    model: "vendor/model:v1",
    advisor: "model@v2",
    effort: "high",
    args: ["--verbose"],
  });
  expect(await transport.spawn(r, "Review.", true, "agt_aaaa1111")).toEqual({
    agentId: "agt_aaaa1111",
    cwd: r.cwd,
  });
  expect((await stat(r.cwd)).isDirectory()).toBe(true);
  const [call] = launcher.calls;
  expect(call!.args).toEqual([
    "--detach",
    "-y",
    "claude",
    "--model",
    "vendor/model:v1",
    "--advisor",
    "model@v2",
    "--effort",
    "high",
    "--verbose",
    "--",
    "Review.",
  ]);
  expect(call!.opts.cwd).toBe(r.cwd);
  expect(call!.opts.env).toMatchObject({
    AGENT_YES_AGENT_ID: "agt_aaaa1111",
    AGENT_YES_ATTACH: "0",
    AGENT_YES_NO_CWD_WARN: "1",
  });
});

it("launches local roles in provisioned fork and source workspaces", async () => {
  const spec = { owner: "acme", repo: "acme", branch: "main" };
  const prov = {
    forkWorktree: vi.fn(async () => ({ ok: true, folder: "/repo/alpha-fork" })),
    parseSource: vi.fn(() => spec),
    provision: vi
      .fn()
      .mockResolvedValueOnce({ ok: false, reason: "branch-not-found", error: "No branch" })
      .mockResolvedValueOnce({ ok: true, folder: "/repo/acme/main" }),
    createBranch: vi.fn(async () => ({ ok: true, folder: "/repo/acme/new" })),
  };
  provision(prov);
  const transport = fleetRuntime(deps);
  const fork = { fromCwd: "/repo/alpha", branch: "fleet/alpha/worker" };
  expect(await transport.spawn(role({ fork }), "Review.", false, "agt_aaaa1111")).toMatchObject({
    cwd: "/repo/alpha-fork",
  });
  // CODEHOST_WS_ROOT is resolved as a local path (a drive path on Windows).
  const wsRoot = path.resolve("/repo");
  expect(prov.forkWorktree).toHaveBeenCalledWith({ ...fork, wsRoot });
  const from = role({ from: "acme/acme@main", create: true });
  expect(await transport.spawn(from, "Review.", false, "agt_aaaa1111")).toMatchObject({
    cwd: "/repo/acme/new",
  });
  expect(prov.createBranch).toHaveBeenCalledWith(spec, { wsRoot });
  expect(await transport.spawn(from, "Review.", false, "agt_aaaa1111")).toMatchObject({
    cwd: "/repo/acme/main",
  });
  expect(launcher.calls.map((c) => c.opts.cwd)).toEqual([
    "/repo/alpha-fork",
    "/repo/acme/new",
    "/repo/acme/main",
  ]);
  expect(launcher.calls[0]!.opts.env).not.toHaveProperty("AGENT_YES_NO_CWD_WARN");
});

const unprovisionable: [Record<string, unknown>, "fork" | "from", string][] = [
  [{ forkWorktree: async () => ({ ok: false, error: "Fork denied" }) }, "fork", "Fork denied"],
  [{ forkWorktree: async () => ({ ok: false }) }, "fork", "Fork failed"],
  [{ parseSource: () => null }, "from", "Invalid workspace source"],
  [
    {
      parseSource: () => ({}),
      provision: async () => ({ ok: false, reason: "branch-not-found", error: "No branch" }),
    },
    "from",
    "No branch",
  ],
  [
    { parseSource: () => ({}), provision: async () => ({ ok: false, reason: "other" }) },
    "from",
    "Provisioning failed",
  ],
];
it.each(unprovisionable)(
  "rejects an unprovisionable local workspace (%#) before launching",
  async (prov, kind, error) => {
    provision(prov);
    const r =
      kind === "fork"
        ? role({ fork: { fromCwd: "/repo/alpha", branch: "fleet/alpha/worker" } })
        : role({ from: "acme/acme@main" });
    const launch = fleetRuntime(deps).spawn(r, "Review.", false, "agt_aaaa1111");
    await expect(launch).rejects.toThrow(error);
    await expect(launch).rejects.toBeInstanceOf(LaunchRejected);
    expect(launcher.calls).toEqual([]);
  },
);

it("delivers local sends through ay send and classifies its exit", async () => {
  const transport = fleetRuntime(deps);
  expect(await transport.send(record(), "Check.")).toBeUndefined();
  await transport.send(record({ agentId: undefined }), "-");
  expect(launcher.calls.map((c) => [c.args, c.input])).toEqual([
    [["send", "--force", "--", "agt_aaaa1111", "Check."], undefined],
    [["send", "--force", "--", "1111", "-"], "-"],
  ]);
  launcher.failure = () => ({ code: 4 });
  expect(await transport.send(record(), "Check.")).toBe("queued");
  launcher.failure = () => ({
    code: 1,
    stderr: "warning: couldn't confirm the CLI acted on this message\nexample screen",
  });
  expect(await transport.send(record(), "Check.")).toBe("unconfirmed");
  launcher.failure = () => ({ code: 1, stderr: " No live recipient\n" });
  await expect(transport.send(record(), "Check.")).rejects.toThrow(/^No live recipient$/);
  launcher.failure = () => ({ code: 2 });
  await expect(transport.spawn(role(), "Review.", false, "agt_aaaa1111")).rejects.toThrow(
    "ay --detach failed (exit 2)",
  );
});

it("stops a local role only after re-verifying its registration", async () => {
  const transport = fleetRuntime(deps);
  const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
  const live = { pid: 1111, agent_id: "agt_aaaa1111", cli: "codex", cwd: "/repo/alpha" };
  const registered = (extra: object = {}) =>
    vi.mocked(readGlobalPids).mockResolvedValue([{ ...live, ...extra }] as never);
  await expect(transport.stop(record(), false)).rejects.toThrow(/identity changed/);
  registered({ agent_id: "agt_bbbb2222" });
  await expect(transport.stop(record(), true)).rejects.toThrow(/identity changed/);
  registered();
  await transport.stop(record(), true);
  await transport.stop(record(), false);
  expect(launcher.calls.map((c) => c.args)).toEqual([
    ["kill", "1111"],
    ["stop", "agt_aaaa1111"],
  ]);

  // Stream wrappers terminate on SIGTERM, but only a verified wrapper is signalled.
  const startedAt = Date.now() - 5_000;
  registered({ mode: "stream", wrapper_pid: 2222, started_at: startedAt });
  const ancestry = (row?: { ppid: number; ageSecs: number }) =>
    vi.mocked(readAncestryTable).mockResolvedValue(row ? new Map([[1111, row]]) : null);
  for (const row of [undefined, { ppid: 3333, ageSecs: 5 }]) {
    ancestry(row);
    await expect(transport.stop(record(), false)).rejects.toThrow(/stream wrapper/);
  }
  registered({ mode: "stream", wrapper_pid: 2222, started_at: Date.now() - 3_600_000 });
  ancestry({ ppid: 2222, ageSecs: 5 });
  await expect(transport.stop(record(), false)).rejects.toThrow(/stream wrapper/);
  registered({ mode: "stream", started_at: startedAt });
  await expect(transport.stop(record(), false)).rejects.toThrow(/stream wrapper/);
  expect(kill).not.toHaveBeenCalled();
  registered({ mode: "stream", wrapper_pid: 2222, started_at: startedAt });
  await transport.stop(record(), false);
  expect(kill).toHaveBeenCalledWith(2222, "SIGTERM");
  expect(launcher.calls).toHaveLength(2);
});

it("interrupts a remote vendor without a textual exit command twice", async () => {
  // The two interrupts are 200ms apart; run that pause immediately.
  const realSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
    ms === 200 ? (fn(), 0) : realSetTimeout(fn, ms)) as typeof setTimeout);
  deps.remotePost.mockImplementation(async () => new Response(null, { status: 204 }));
  await fleetRuntime(deps).stop(record({ ...remote, cli: "opencode" }), false);
  const interrupt = { keyword: "agt_aaaa1111", msg: "", code: "ctrl-c", force: true };
  expect(deps.remotePost.mock.calls.map((c) => [c[1], c[2]])).toEqual([
    ["/api/send", interrupt],
    ["/api/send", interrupt],
  ]);
});

it("classifies remote launch responses and keeps provisioned paths on the destination", async () => {
  const transport = fleetRuntime(deps);
  const r = role({ ...remote, cli: "opencode", cwd: "/repo/alpha" });
  deps.remotePost
    .mockResolvedValueOnce(new Response("Admission denied", { status: 403 }))
    .mockResolvedValueOnce(new Response("", { status: 500 }))
    .mockResolvedValueOnce(Response.json({ ok: false, error: " Disk full " }))
    .mockResolvedValueOnce(Response.json({ ok: false }))
    .mockResolvedValueOnce(Response.json({ ok: true, agentId: "agt_cccc3333", cwd: "/repo/acme" }));
  const rejected = transport.spawn(r, "Review.", false);
  await expect(rejected).rejects.toBeInstanceOf(LaunchRejected);
  await expect(rejected).rejects.toThrow("/api/spawn returned HTTP 403: Admission denied");
  const failed = transport.spawn(r, "Review.", false);
  await expect(failed).rejects.toThrow(/^\/api\/spawn returned HTTP 500$/);
  await expect(failed).rejects.not.toBeInstanceOf(LaunchRejected);
  await expect(transport.spawn(r, "Review.", false)).rejects.toThrow(
    "/api/spawn reported a failed launch: Disk full",
  );
  await expect(transport.spawn(r, "Review.", false)).rejects.toThrow(/reported a failed launch$/);
  const from = role({ ...remote, cli: "opencode", from: "acme/acme@main", create: true });
  expect(await transport.spawn(from, "Review.", false)).toEqual({
    agentId: "agt_cccc3333",
    cwd: "/repo/acme",
  });
  expect(deps.remotePost.mock.calls.at(-1)![2]).toMatchObject({
    cwd: undefined,
    from: "acme/acme@main",
    create: true,
  });
});

it("maps remote send exits and resolves only addressable remotes", async () => {
  const transport = fleetRuntime(deps);
  const row = record(remote);
  deps.remoteSend.mockResolvedValueOnce(0).mockResolvedValueOnce(4).mockResolvedValueOnce(2);
  expect(await transport.send(row, "Check.")).toBeUndefined();
  expect(await transport.send(row, "Check.")).toBe("queued");
  await expect(transport.send(row, "Check.")).rejects.toThrow("Remote send failed (exit 2)");
  expect(deps.remoteSend).toHaveBeenCalledWith(
    expect.objectContaining({ url: "http://host-b.example", keyword: "agt_aaaa1111" }),
    "Check.",
  );
  for (const spec of ["host-missing", "host-b:agt_aaaa1111"])
    await expect(transport.list(spec)).rejects.toThrow(/Expected a saved remote/);
});

it("lists local and remote registrations and only retries a missing room host", async () => {
  const local = [{ pid: 1111, cli: "codex", cwd: "/repo/alpha" }];
  vi.mocked(readGlobalPids).mockResolvedValue(local as never);
  const transport = fleetRuntime(deps);
  expect(await transport.list()).toBe(local);
  expect(readGlobalPids).toHaveBeenCalledWith({ liveOnly: true });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(" Unauthorized\n", { status: 401 }))
    .mockResolvedValueOnce(
      new Response("<html></html>", { headers: { "content-type": "text/html" } }),
    )
    .mockResolvedValueOnce(Response.json([{ pid: 0, cli: "codex", cwd: "/repo/alpha" }]))
    .mockResolvedValueOnce(new Response("{"))
    .mockRejectedValueOnce(new Error("Connection refused"))
    .mockRejectedValueOnce(new Error("no host in the room"));
  vi.stubGlobal("fetch", fetch);
  await expect(transport.list("host-b")).rejects.toThrow(
    "Agent list returned HTTP 401: Unauthorized",
  );
  await expect(transport.list("host-b")).rejects.toThrow(/invalid registration data/);
  await expect(transport.list("host-b")).rejects.toThrow(/invalid registration data/);
  await expect(transport.list("host-b")).rejects.toThrow("Connection refused");
  await expect(transport.list("host-b", false)).rejects.toThrow(/no host/);
  expect(fetch.mock.calls.map((c) => c[0])).toEqual([
    "http://host-b.example/api/agents",
    "http://host-b.example/api/agents",
    "http://host-b.example/api/ls",
    "http://host-b.example/api/agents",
    "http://host-b.example/api/agents",
    "http://host-b.example/api/agents",
  ]);
});

it("checks spawn options only for remote roles that request them", async () => {
  const fetch = vi.fn(async () => new Response("Not found", { status: 404 }));
  vi.stubGlobal("fetch", fetch);
  const transport = fleetRuntime(deps);
  await transport.preflight(role({ model: "vendor/model:v1" }));
  await transport.preflight(role(remote));
  expect(fetch).not.toHaveBeenCalled();
  await expect(transport.preflight(role({ ...remote, model: "vendor/model:v1" }))).rejects.toThrow(
    "host-b: serve must advertise spawn support for model (/api/spawn-config returned HTTP 404: Not found)",
  );
  expect(fetch).toHaveBeenCalledWith("http://host-b.example/api/spawn-config", expect.anything());
});

it("measures the delivery envelope against the destination", async () => {
  deps.envelopeCost.mockResolvedValueOnce(10).mockResolvedValueOnce(20);
  const transport = fleetRuntime(deps);
  expect(await transport.envelopeCost(record(), "Check.")).toBe(10);
  expect(await transport.envelopeCost(record(remote), "Check.")).toBe(20);
  expect(deps.envelopeCost.mock.calls).toEqual([
    ["Check.", undefined],
    ["Check.", expect.objectContaining({ url: "http://host-b.example", token: "example-only" })],
  ]);
});

it("turns a reference into its link only to talk to the host", async () => {
  const fetch = vi.fn(async (_url: string, _init: { headers: Record<string, string> }) =>
    Response.json([]),
  );
  vi.stubGlobal("fetch", fetch);
  vi.stubEnv("FLEET_SHARE", "https://host-b.example/#k=tok-synthetic-4f1d");
  const transport = fleetRuntime(deps);
  expect(await transport.list("${FLEET_SHARE}")).toEqual([]);
  // An inline link not saved yet is still reachable in the process that parsed it.
  expect(await transport.list(inlineRef("tok-synthetic-9a2b@host-c.example:7432"))).toEqual([]);
  expect(fetch.mock.calls.map(([url, init]) => [url, init.headers.Authorization])).toEqual([
    ["https://host-b.example/api/agents", "Bearer tok-synthetic-4f1d"],
    ["http://host-c.example:7432/api/agents", "Bearer tok-synthetic-9a2b"],
  ]);
  await expect(transport.list("${FLEET_UNSET}")).rejects.toThrow(
    "Missing environment variable FLEET_UNSET",
  );
});
