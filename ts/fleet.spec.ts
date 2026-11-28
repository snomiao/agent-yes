import { mkdtemp, mkdir, readFile, realpath, symlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runFleet } from "./fleet.ts";
import {
  fleetRuntime,
  fleetLaunchEnv,
  sendExitStatus,
  LaunchRejected,
  type FleetRuntime,
} from "./fleetRuntime.ts";
import { newRecord, readState, statePath, type LiveAgent } from "./fleetState.ts";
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
  envelopeCost: vi.fn(async () => 0),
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
  await writeFile(
    path.join(dir, "remotes.yaml"),
    "remotes: {host-a: {url: 'webrtc://room:example@host-a.example', token: example}}",
  );
  output = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output = String(chunk);
    return true;
  });
  agents = new Map();
  runtime = {
    preflight: vi.fn(async () => {}),
    envelopeCost: vi.fn(async () => 0),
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

it("pins a legacy launch to its registration and adopts the stable ID on ps", async () => {
  const time = Date.now();
  vi.mocked(runtime.spawn).mockResolvedValueOnce({
    pid: 1111,
    cwd: "/repo/alpha",
    launchAckAt: time,
  });
  await cli("spawn", "reviewer");
  const row = {
    cli: "opencode",
    cwd: "/repo/alpha",
    wrapper_pid: 1111,
    pid: 2222,
    started_at: time + 250,
  };
  agents.set("host-a:member", [row]);
  await cli("ps");
  expect((await readState(statePath("alpha"))).get("reviewer")).toMatchObject({
    pid: 2222,
    startedAt: row.started_at,
    starting: false,
  });
  agents.set("host-a:member", [{ ...row, agent_id: ids.reviewer }]);
  await cli("ps");
  expect((await readState(statePath("alpha"))).get("reviewer")?.agentId).toBe(ids.reviewer);
  expect(await cli("spawn", "reviewer")).toBe(0);
  expect(runtime.spawn).toHaveBeenCalledTimes(1);
});

it("recovers ambiguous reservations and adopts only exact live identities on the requested host", async () => {
  vi.mocked(runtime.spawn).mockRejectedValue(new Error("Lost acknowledgment"));
  await cli("spawn", "reviewer");
  await cli("spawn", "worker", "--host", "host-b");
  await cli("forget", "reviewer");
  expect((await readState(statePath("alpha"))).has("reviewer")).toBe(false);
  await cli("forget", "--all-unknown");
  expect((await readState(statePath("alpha"))).size).toBe(0);
  await expect(cli("adopt", "worker", "1111")).rejects.toThrow(/one live agent/);
  agents.set("host-a:member", [
    { cli: "codex", pid: 1111, agent_id: ids.worker, cwd: "/repo/beta" },
  ]);
  await cli("adopt", "worker", "1111", "--host", "host-b");
  expect((await readState(statePath("alpha"))).get("worker")).toMatchObject({
    agentId: ids.worker,
    cwd: "/repo/beta",
    host: "host-b",
  });
  agents.set(undefined, [{ cli: "claude", pid: 2222, agent_id: ids.lead, cwd: "/repo/alpha" }]);
  await cli("adopt", "lead", ids.lead!);
  await cli("send", "lead", "Review.", "--only");
  expect(runtime.send).toHaveBeenCalledWith(expect.objectContaining({ pid: 2222 }), "Review.");
  expect(runtime.stop).not.toHaveBeenCalled();
});

it("groups a symlinked local workspace with an offline peer in ps, plan and send", async () => {
  const actual = path.join(dir, "workspace");
  const alias = path.join(dir, "alias");
  await mkdir(actual);
  await symlink(actual, alias, "dir");
  await writeFile(file, yaml.replaceAll("/repo/alpha", alias));
  await cli("up", "--role", "lead");
  const cwd = await realpath(actual);
  agents.get(undefined)![0]!.cwd = cwd;
  for (const verb of ["ps", "plan"]) {
    await cli(verb);
    expect(JSON.parse(output).sharedCwdGroups).toEqual([
      { host: "local", cwd, roles: ["lead", "worker"] },
    ]);
  }
  await cli("send", "--cwd", alias, "Review.");
  expect(runtime.send).toHaveBeenCalledTimes(1);
});

it("prechecks the largest destination envelope before delivering any broadcast", async () => {
  await cli("up");
  await cli("spawn", "reviewer");
  vi.mocked(runtime.envelopeCost).mockImplementation(async (row) => (row.remoteSpec ? 210 : 100));
  await cli("send", "--all", "x", "--dry-run");
  const header = JSON.parse(output).message.length - 1;
  const fits = 1024 - header - 210;
  await expect(cli("send", "--all", "x".repeat(fits + 1))).rejects.toThrow(/1024/);
  expect(runtime.send).not.toHaveBeenCalled();
  await cli("send", "--all", "x".repeat(fits));
  expect(runtime.send).toHaveBeenCalledTimes(3);
});

it.each(["queued", "unconfirmed"] as const)(
  "reports %s when submitting a task to a live role",
  async (status) => {
    await cli("up");
    vi.mocked(runtime.send).mockResolvedValueOnce(status);
    expect(await cli("spawn", "lead", "--task", "Review.")).toBe(0);
    expect(JSON.parse(output).roles[0]).toMatchObject({ status });
    expect(JSON.parse(output).roles[0].error).toBeUndefined();
  },
);

it("handles legacy and malformed acknowledgments and surfaces the remote kill response", async () => {
  const role = parseFleet(yaml, file).roles.get("reviewer")!;
  role.remoteSpec = "https://host-b.example/#k=example";
  const post = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ pid: 1111, cwd: role.cwd }))
    .mockResolvedValueOnce(new Response("{"))
    .mockResolvedValueOnce(Response.json({ pid: 0 }))
    .mockResolvedValueOnce(new Response(" force-kill unsupported on this host\n", { status: 501 }));
  const transport = fleetRuntime({ ...deps, remotePost: post });
  expect(await transport.spawn(role, "Review.", false)).toMatchObject({ pid: 1111, cwd: role.cwd });
  await expect(transport.spawn(role, "Review.", false)).rejects.toThrow(/invalid JSON/);
  await expect(transport.spawn(role, "Review.", false)).rejects.toThrow(
    /invalid launch acknowledgment/,
  );
  await expect(transport.stop({ ...newRecord(role), pid: 1111 }, true)).rejects.toThrow(
    "HTTP 501: force-kill unsupported on this host",
  );
});

it("retries a transient list once and never retries a write", async () => {
  const role = parseFleet(yaml, file).roles.get("reviewer")!;
  role.remoteSpec = "https://host-b.example/#k=example";
  const failure = new Error("no host in the room");
  const get = vi
    .fn()
    .mockRejectedValueOnce(failure)
    .mockResolvedValueOnce(Response.json([]))
    .mockRejectedValue(failure);
  vi.stubGlobal("fetch", get);
  const post = vi.fn().mockRejectedValue(failure);
  const send = vi.fn().mockRejectedValue(failure);
  const transport = fleetRuntime({ ...deps, remotePost: post, remoteSend: send });
  expect(await transport.list(role.remoteSpec)).toEqual([]);
  await expect(transport.list(role.remoteSpec)).rejects.toThrow(/no host/);
  expect(get).toHaveBeenCalledTimes(4);
  await expect(transport.spawn(role, "Review.", false)).rejects.toThrow(/no host/);
  await expect(transport.send({ ...newRecord(role), pid: 1111 }, "Review.")).rejects.toThrow(
    /no host/,
  );
  expect(post).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
});

it("checks serve capabilities before posting remote model, advisor and effort", async () => {
  const role = {
    ...parseFleet(yaml, file).roles.get("reviewer")!,
    cli: "claude",
    model: "vendor/model:v1",
    advisor: "model@v2",
    effort: "high" as const,
    remoteSpec: "https://host-b.example/#k=example",
  };
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ spawnOptions: ["model", "advisor", "effort"] })),
  );
  const post = vi.fn().mockResolvedValue(Response.json({ agentId: ids.reviewer, cwd: role.cwd }));
  const transport = fleetRuntime({ ...deps, remotePost: post });
  await expect(transport.spawn(role, "Review.", false)).rejects.toThrow(/advertise spawn support/);
  expect(post).not.toHaveBeenCalled();
  await transport.spawn(role, "Review.", false);
  const payload = post.mock.calls[0]![2];
  expect(payload).toMatchObject({ model: role.model, advisor: role.advisor, effort: role.effort });
  expect(payload).not.toHaveProperty("args");
});

it.each([
  ["{cli: bash}", /raw shell/],
  ["{cli: powershell}", /raw shell/],
  ["{cli: cmd}", /raw shell/],
  ["{cli: codex, host: missing-host}", /undefined host missing-host/],
  ["{cli: codex, host: 'host-a:host-self'}", /use host: local/],
  ["{cli: codex, host: host-b, args: [--help]}", /does not accept args/],
] as const)("rejects invalid placement %s before list or spawn", async (role, error) => {
  vi.stubEnv("AY_NAME", "host-self");
  await writeFile(file, yaml.replace("{cli: claude, cwd: /repo/alpha}", role));
  for (const command of ["validate", "plan"]) await expect(cli(command)).rejects.toThrow(error);
  expect(runtime.list).not.toHaveBeenCalled();
});

it("isolates fleet launch ancestry and classifies the send subprocess exit", () => {
  vi.stubEnv("AGENT_YES_PID", "1111");
  vi.stubEnv("AGENT_YES_PARENT_PID", "2222");
  const env = fleetLaunchEnv(ids.worker, true);
  expect(env.AGENT_YES_PID).toBeUndefined();
  expect(env.AGENT_YES_PARENT_PID).toBeUndefined();
  expect(env.AGENT_YES_AGENT_ID).toBe(ids.worker);
  expect(sendExitStatus(4)).toBe("queued");
  expect(
    sendExitStatus(1, "warning: couldn't confirm the CLI acted on this message\nexample screen"),
  ).toBe("unconfirmed");
  expect(sendExitStatus(1, "No live recipient")).toBeUndefined();
});

it("passes local effort to the vendor while removing inherited parent identity", async () => {
  const entry = path.join(dir, "record.mjs");
  const capture = path.join(dir, "capture.json");
  await writeFile(
    entry,
    `import {writeFileSync} from "node:fs";
    writeFileSync(process.env.FLEET_CAPTURE,JSON.stringify({args:process.argv.slice(2),parent:process.env.AGENT_YES_PID}));`,
  );
  vi.stubEnv("FLEET_CAPTURE", capture);
  vi.stubEnv("AGENT_YES_PID", "1111");
  const previous = process.argv[1];
  try {
    process.argv[1] = entry;
    const transport = fleetRuntime(deps);
    const role = {
      ...parseFleet(yaml, file).roles.get("lead")!,
      cwd: dir,
      effort: "high" as const,
    };
    await transport.spawn(role, "Review.", false, ids.lead);
    expect(JSON.parse(await readFile(capture, "utf8"))).toEqual({
      args: ["--detach", "claude", "--effort", "high", "--", "Review."],
    });
  } finally {
    process.argv[1] = previous!;
  }
});
