import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runFleet } from "./fleet.ts";
import { fleetRuntime, LaunchRejected, type FleetRuntime } from "./fleetRuntime.ts";
import { readState, statePath, type LiveAgent } from "./fleetState.ts";
import { parseFleet } from "./fleetSchema.ts";

const yaml = `version: 1
fleet: alpha
hosts:
  host-b: {remote: "host-a:member"}
agents:
  worker: {cli: codex, reports_to: lead, cwd: /repo/alpha}
  lead: {cli: claude, cwd: /repo/alpha}
  reviewer: {cli: opencode, host: host-b, cwd: /repo/alpha, mode: on-demand, reports_to: lead}
`;
const ids: Record<string, string> = {
  worker: "agt_aaaa1111",
  lead: "agt_bbbb2222",
  reviewer: "agt_cccc3333",
};
const deps = {
  maxBody: 1024,
  remotePost: vi.fn(),
  remoteSend: vi.fn(),
  gracefulExit: async (cli: string) => (["claude", "codex"].includes(cli) ? "/exit" : undefined),
};
let dir: string, file: string, output: string, runtime: FleetRuntime;
let agents: Map<string | undefined, LiveAgent[]>;
const cli = (...args: string[]) => runFleet([...args, "--json", "-f", file], deps, runtime);
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "fleet-alpha-"));
  file = path.join(dir, "fleet.yaml");
  vi.stubEnv("AGENT_YES_HOME", dir);
  await writeFile(file, yaml);
  output = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output = String(chunk);
    return true;
  });
  agents = new Map();
  runtime = {
    list: vi.fn(async (spec) => agents.get(spec) ?? []),
    spawn: vi.fn(async (r) => {
      const row = {
        cli: r.cli,
        cwd: r.cwd,
        pid: r.name === "lead" ? 1111 : r.name === "worker" ? 2222 : 3333,
        agent_id: ids[r.name]!,
      };
      agents.set(r.remoteSpec, [...(agents.get(r.remoteSpec) ?? []), row]);
      return { agentId: row.agent_id, cwd: row.cwd };
    }),
    stop: vi.fn(async () => {}),
    send: vi.fn(async () => {}),
  };
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

it("launches resident roles once across concurrent up calls and addresses on-demand roles", async () => {
  expect(await Promise.all([cli("up"), cli("up")])).toEqual([0, 0]);
  expect(runtime.spawn).toHaveBeenCalledTimes(2);
  expect(runtime.spawn).toHaveBeenCalledWith(
    expect.objectContaining({ name: "lead" }),
    expect.stringContaining("<ay-fleet-role"),
    true,
    expect.stringMatching(/^[a-f0-9]{12}$/),
  );
  expect(await cli("spawn", "reviewer", "--task", "Review it.")).toBe(0);
  expect(runtime.spawn).toHaveBeenLastCalledWith(
    expect.objectContaining({ remoteSpec: "host-a:member" }),
    expect.stringContaining("Review it."),
    false,
    undefined,
  );
  expect(await cli("ps")).toBe(0);
  expect(JSON.parse(output).roles).toContainEqual(
    expect.objectContaining({ role: "reviewer", address: "host-b:agt_cccc3333", status: "live" }),
  );
  expect(await cli("down", "--force")).toBe(0);
  expect(vi.mocked(runtime.stop).mock.calls.map(([r, f]) => [r.role, f])).toEqual([
    ["reviewer", true],
    ["worker", true],
    ["lead", true],
  ]);
});

it("broadcasts once per live peer, supports explicit and cwd selections and --only", async () => {
  await cli("up");
  await cli("spawn", "reviewer");
  expect(await cli("send", "worker", "Check.")).toBe(0);
  expect(vi.mocked(runtime.send).mock.calls.map(([r]) => r.role)).toEqual(["lead", "worker"]);
  expect(vi.mocked(runtime.send).mock.calls[0]![1]).toContain(
    "To: @worker (codex local#agt_aaaa1111), @lead (claude local#agt_bbbb2222)",
  );
  await cli("send", "worker", "Private.", "--only");
  expect(runtime.send).toHaveBeenLastCalledWith(
    expect.objectContaining({ role: "worker" }),
    "Private.",
  );
  for (const args of [
    ["worker,reviewer", "Check.", "--only"],
    ["worker,reviewer", "Check.", "--cwd", "/repo/alpha"],
    ["worker", "Check.", "--all"],
    ["--all", "Check."],
    ["--cwd", "/repo/alpha", "Check."],
  ]) {
    expect(await cli("send", ...args, "--dry-run")).toBe(0);
    expect(JSON.parse(output).message).toContain("Read " + file);
  }
  expect(runtime.send).toHaveBeenCalledTimes(3);
  await expect(cli("send", "worker", "x".repeat(1024))).rejects.toThrow(/1024/);
});

it("keeps warn groups visible without implicitly expanding a send", async () => {
  await writeFile(file, yaml.replace("hosts:", "defaults: {shared_cwd: warn}\nhosts:"));
  await cli("up");
  await cli("send", "worker", "Check.");
  expect(runtime.send).toHaveBeenCalledTimes(1);
  expect(JSON.parse(output).sharedCwdGroups).toHaveLength(1);
});

it("reports partial delivery and attempts each live recipient", async () => {
  await cli("up");
  vi.mocked(runtime.send).mockRejectedValueOnce(new Error("Delivery deferred"));
  expect(await cli("send", "--all", "Check.")).toBe(1);
  expect(runtime.send).toHaveBeenCalledTimes(2);
  expect(JSON.parse(output).roles.map((r: { status: string }) => r.status)).toEqual([
    "error",
    "sent",
    "offline",
  ]);
});

it("previews overrides without writing state and never treats an unreachable host as absent", async () => {
  expect(
    await cli("spawn", "reviewer", "--host", "local", "--cwd", "/repo/beta", "--dry-run"),
  ).toBe(0);
  expect(JSON.parse(output).roles[0]).toMatchObject({
    host: "local",
    cwd: "/repo/beta",
    status: "would-spawn",
  });
  expect((await readState(statePath("alpha"))).size).toBe(0);
  vi.mocked(runtime.list).mockImplementation(async (spec) => {
    if (spec) throw new Error("Unavailable");
    return [];
  });
  expect(await cli("spawn", "reviewer")).toBe(1);
  expect(runtime.spawn).not.toHaveBeenCalled();
});

it("retains an ambiguous remote launch, releases a definite rejection, and never retries a POST silently", async () => {
  vi.mocked(runtime.spawn).mockRejectedValueOnce(new LaunchRejected("Admission denied"));
  expect(await cli("spawn", "reviewer")).toBe(1);
  expect((await readState(statePath("alpha"))).size).toBe(0);
  vi.mocked(runtime.spawn).mockRejectedValueOnce(new Error("Connection lost"));
  expect(await cli("spawn", "reviewer")).toBe(1);
  expect(await cli("spawn", "reviewer")).toBe(1);
  expect(runtime.spawn).toHaveBeenCalledTimes(2);
});

it("uses saved HTTP remotes, falls back on a missing list route and uses the registered ID", async () => {
  await writeFile(
    path.join(dir, "remotes.yaml"),
    "remotes: {host-b: {url: 'http://host-b.example', token: example-only}}",
  );
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(
      Response.json([
        { cli: "codex", agent_id: ids.worker, pid: 1111, cwd: "/repo/alpha", status: "active" },
        { cli: "codex", agent_id: ids.lead, pid: 2222, cwd: "/repo/alpha", status: "exited" },
      ]),
    );
  vi.stubGlobal("fetch", fetch);
  const d = {
    ...deps,
    remotePost: vi
      .fn()
      .mockResolvedValue(Response.json({ agentId: ids.worker, cwd: "/repo/alpha", pid: 2222 })),
    remoteSend: vi.fn().mockResolvedValue(0),
  };
  const transport = fleetRuntime(d);
  const spec = parseFleet(yaml.replace('"host-a:member"', "host-b"), file).roles.get("reviewer")!;
  expect(await transport.list(spec.remoteSpec)).toHaveLength(1);
  expect(fetch.mock.calls.map((c) => c[0])).toEqual([
    "http://host-b.example/api/agents",
    "http://host-b.example/api/ls",
  ]);
  const identity = await transport.spawn(spec, "Review.", false);
  expect(identity).toEqual({ agentId: ids.worker, cwd: "/repo/alpha" });
  expect(d.remotePost).toHaveBeenCalledWith(
    expect.anything(),
    "/api/spawn",
    expect.objectContaining({ cli: "opencode", cwd: "/repo/alpha", prompt: "Review." }),
    expect.anything(),
  );
  const row = {
    role: "reviewer",
    host: "host-b",
    remoteSpec: "host-b",
    cli: "codex",
    ...identity,
    mode: "on-demand" as const,
    startedAt: 1000,
  };
  await transport.send(row, "Review.");
  expect(d.remoteSend).toHaveBeenCalledWith(
    expect.objectContaining({ keyword: ids.worker }),
    "Review.",
  );
  await transport.stop(row, false);
  expect(d.remotePost).toHaveBeenLastCalledWith(
    expect.anything(),
    "/api/send",
    { keyword: ids.worker, msg: "/exit", code: "enter", force: true },
    expect.anything(),
  );
  await transport.stop(row, true);
  expect(d.remotePost).toHaveBeenLastCalledWith(
    expect.anything(),
    "/api/kill",
    { keyword: ids.worker },
    expect.anything(),
  );
});
