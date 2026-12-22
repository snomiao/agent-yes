import { mkdtemp, mkdir, readFile, realpath, symlink, rm, stat, writeFile } from "node:fs/promises";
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
import {
  newRecord,
  readState,
  saveState,
  snapshotPath,
  statePath,
  type LiveAgent,
} from "./fleetState.ts";
import { parseFleet } from "./fleetSchema.ts";
import YAML from "yaml";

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
const statuses = () =>
  Object.fromEntries(
    JSON.parse(output).roles.map((r: { role: string; status: string }) => [r.role, r.status]),
  );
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
  // A local override resolves on this host's filesystem (a drive path on Windows).
  expect(JSON.parse(output).roles[0]).toMatchObject({
    host: "local",
    cwd: path.resolve(dir, "/repo/beta"),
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
  expect(sendExitStatus(5)).toBe("unconfirmed");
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

it("prints help and rejects malformed command lines before reading the fleet", async () => {
  for (const argv of [[], ["--help"], ["help"]]) {
    expect(await runFleet(argv, deps, runtime)).toBe(0);
    expect(output).toContain("Usage: ay fleet <command>");
  }
  for (const [argv, error] of [
    [["deploy"], "Unknown command: deploy"],
    [["ps", "--force"], "Unknown option for ps: --force"],
    [["spawn"], "spawn requires a role"],
    [["adopt", "worker"], "adopt requires an agent ID or PID"],
    [["send", "--all", "--cwd", "/repo/alpha", "Check."], "Choose --all or --cwd"],
    [["send"], "send requires a target"],
    [["send", "worker", " "], "send requires a non-empty message"],
    [["validate", "alpha.yaml", "beta.yaml"], "Pass one file"],
    [["validate", "alpha.yaml", "-f", file], "Pass one file"],
  ] as const)
    await expect(runFleet([...argv], deps, runtime)).rejects.toThrow(error);
  expect(runtime.list).not.toHaveBeenCalled();
});

it("writes presets without overwriting and can print one to stdout", async () => {
  expect(await runFleet(["init", "-", "--preset", "research-fanout"], deps, runtime)).toBe(0);
  expect(output).toContain("fleet: research-fanout");
  const target = path.join(dir, "new.yaml");
  expect(await runFleet(["init", target], deps, runtime)).toBe(0);
  expect(output).toBe(`Created ${target}\n`);
  expect(parseFleet(await readFile(target, "utf8"), target).order).toEqual(["builder", "reviewer"]);
  await expect(runFleet(["init", target], deps, runtime)).rejects.toThrow(/EEXIST/);
  expect(
    await runFleet(["init", target, "--preset", "voice-3tier", "--force"], deps, runtime),
  ).toBe(0);
  expect(parseFleet(await readFile(target, "utf8"), target).doc.fleet).toBe("voice-3tier");
  await expect(runFleet(["init", "--preset", "swarm"], deps, runtime)).rejects.toThrow(
    "Unknown preset: swarm",
  );
  const fresh = path.join(dir, "fresh");
  await mkdir(fresh);
  const cwd = process.cwd();
  try {
    process.chdir(fresh);
    expect(await runFleet(["init"], deps, runtime)).toBe(0);
  } finally {
    process.chdir(cwd);
  }
  expect(output).toBe("Created fleet.yaml\n");
  expect(await readFile(path.join(fresh, "fleet.yaml"), "utf8")).toContain("builder-reviewer");
});

it("prints validation and status as text without --json", async () => {
  expect(await runFleet(["validate", file], deps, runtime)).toBe(0);
  expect(output).toMatch(
    /^Valid fleet alpha \(3 roles\)\nShared cwd \(broadcast\): local \S+ \[worker, lead\]\n$/,
  );
  expect(await runFleet(["validate", file, "--json"], deps, runtime)).toBe(0);
  expect(JSON.parse(output)).toMatchObject({
    valid: true,
    fleet: "alpha",
    roles: ["lead", "worker", "reviewer"],
  });
  await cli("up");
  await cli("spawn", "reviewer");
  expect(await runFleet(["ps", file], deps, runtime)).toBe(0);
  const lines = output.split("\n");
  expect(lines[0]).toBe("Fleet alpha");
  expect(lines).toContainEqual(
    expect.stringMatching(
      /^ {2}lead -> reviewer {2}live {2}opencode {2}host-b \(host-a:member\) {2}\/repo\/alpha {2}host-b:agt_cccc3333$/,
    ),
  );
  expect(lines).toContainEqual(
    expect.stringMatching(/^ {2}lead -> worker {2}live {2}codex {2}local {2}\S+ {2}agt_aaaa1111$/),
  );
});

it("keeps a role removed from the file visible until down releases it", async () => {
  await cli("up");
  await cli("up");
  await writeFile(
    file,
    yaml.replace("  worker: {cli: codex, reports_to: lead, cwd: /repo/alpha}\n", ""),
  );
  await cli("ps");
  expect(JSON.parse(output).roles).toContainEqual(
    expect.objectContaining({ role: "worker", status: "live", parents: [] }),
  );
  agents.set(
    undefined,
    agents.get(undefined)!.filter((a) => a.agent_id !== ids.worker),
  );
  await cli("plan");
  expect(statuses()).toEqual({ lead: "live", reviewer: "on-demand", worker: "removed" });
  expect(runtime.preflight).toHaveBeenCalledTimes(1);
  await cli("up");
  expect(statuses()).toMatchObject({ worker: "skipped", reviewer: "skipped" });
  expect(await cli("down", "--dry-run")).toBe(0);
  expect(statuses()).toEqual({ worker: "offline", reviewer: "offline", lead: "would-stop" });
  expect((await readState(statePath("alpha"))).has("worker")).toBe(true);
  expect(await cli("down")).toBe(0);
  expect(statuses()).toEqual({ worker: "offline", reviewer: "offline", lead: "stop-requested" });
  expect((await readState(statePath("alpha"))).has("worker")).toBe(false);
  expect(runtime.stop).toHaveBeenCalledTimes(1);
});

it("reports pending registrations instead of stopping or re-tasking them", async () => {
  vi.mocked(runtime.spawn).mockImplementation(async (r) => ({ agentId: ids[r.name]!, cwd: r.cwd }));
  await cli("up");
  expect(await cli("up")).toBe(0);
  expect(statuses()).toMatchObject({ lead: "starting", worker: "starting" });
  expect(await cli("spawn", "worker", "--task", "Check.")).toBe(1);
  expect(JSON.parse(output).roles[0]).toMatchObject({
    status: "error",
    error: "Role is still starting; retry the task after registration",
  });
  expect(await cli("down")).toBe(1);
  expect(JSON.parse(output).roles).toContainEqual(
    expect.objectContaining({
      role: "worker",
      status: "starting",
      error: "Registration pending; retry down after registration",
    }),
  );
  expect(runtime.stop).not.toHaveBeenCalled();
  expect(runtime.send).not.toHaveBeenCalled();
});

it("re-tasks and previews a running role but refuses to relocate it", async () => {
  await cli("up");
  await cli("spawn", "reviewer");
  expect(await cli("up")).toBe(0);
  expect(statuses()).toEqual({ lead: "reused", worker: "reused", reviewer: "live" });
  expect(await cli("spawn", "worker", "--task", "Check.", "--dry-run")).toBe(0);
  expect(statuses()).toEqual({ worker: "would-send-task" });
  expect(runtime.send).not.toHaveBeenCalled();
  expect(await cli("spawn", "worker", "--task", "Check.")).toBe(0);
  expect(statuses()).toEqual({ worker: "sent-task" });
  expect(runtime.send).toHaveBeenCalledWith(expect.objectContaining({ role: "worker" }), "Check.");
  expect(await cli("spawn", "worker", "--host", "local")).toBe(1);
  expect(JSON.parse(output).roles[0].error).toMatch(/already running/);
  expect(await cli("down", "--dry-run")).toBe(0);
  expect(statuses()).toEqual({ reviewer: "would-stop", worker: "would-stop", lead: "would-stop" });
  expect(runtime.stop).not.toHaveBeenCalled();
  expect(runtime.spawn).toHaveBeenCalledTimes(3);
});

it("refuses forget and adopt requests it cannot attribute exactly", async () => {
  await expect(cli("forget", "worker")).rejects.toThrow("No reservation for worker");
  expect(await cli("forget", "--all-unknown")).toBe(0);
  expect(JSON.parse(output).roles).toEqual([]);
  agents.set(undefined, [{ cli: "claude", pid: 1111, cwd: "/repo/alpha" }]);
  await expect(cli("adopt", "worker", "1111")).rejects.toThrow("Expected codex, found claude");
  await expect(cli("adopt", "lead", "1111")).rejects.toThrow(/registration timestamp/);
  agents.set(undefined, [
    { cli: "claude", pid: 1111, cwd: "/repo/alpha", started_at: 1000 },
    { cli: "codex", pid: 2222, agent_id: ids.worker, cwd: "/repo/alpha" },
  ]);
  expect(await cli("adopt", "lead", "1111")).toBe(0);
  const lead = (await readState(statePath("alpha"))).get("lead");
  expect(lead).toMatchObject({ pid: 1111, startedAt: 1000, starting: false });
  expect(lead).not.toHaveProperty("agentId");
  expect(await cli("adopt", "worker", ids.worker!)).toBe(0);
  // The same registration can't be claimed by a second role.
  agents.set(undefined, [{ cli: "claude", pid: 2222, agent_id: ids.worker, cwd: "/repo/alpha" }]);
  await expect(cli("adopt", "lead", "2222")).rejects.toThrow("Agent already belongs to worker");
});

it("rejects unknown and empty selections and flags a named offline recipient", async () => {
  await cli("up");
  await expect(cli("send", "nobody", "Check.")).rejects.toThrow("Unknown role: nobody");
  await expect(cli("send", "--cwd", "/repo/beta", "Check.")).rejects.toThrow(
    "No live recipients match the selector",
  );
  expect(await cli("send", "reviewer", "Check.")).toBe(1);
  expect(JSON.parse(output).roles).toEqual([
    expect.objectContaining({ role: "reviewer", status: "offline", error: "Role is not live" }),
  ]);
  expect(runtime.send).not.toHaveBeenCalled();
  // A positional file after a leading selector is the file, not the target.
  expect(
    await runFleet(
      ["send", "--cwd", "/repo/alpha", "Check.", file, "--dry-run", "--json"],
      deps,
      runtime,
    ),
  ).toBe(0);
  expect(statuses()).toEqual({ lead: "would-send", worker: "would-send", reviewer: "offline" });
  // Stream input carries no delivery envelope.
  for (const agent of agents.get(undefined)!) agent.mode = "stream";
  vi.mocked(runtime.envelopeCost).mockClear();
  expect(await cli("send", "--all", "Check.")).toBe(0);
  expect(runtime.envelopeCost).not.toHaveBeenCalled();
  expect(runtime.send).toHaveBeenCalledTimes(2);
});

it("keeps a reservation another manager changed while ps was reading", async () => {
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
    agent_id: ids.reviewer,
  };
  vi.mocked(runtime.list).mockImplementation(async (spec) => {
    // Another manager forgets the reservation after this ps read the state.
    const state = await readState(statePath("alpha"));
    state.delete("reviewer");
    await saveState(statePath("alpha"), state);
    return spec ? [row] : [];
  });
  expect(await cli("ps")).toBe(0);
  expect(JSON.parse(output).roles).toContainEqual(
    expect.objectContaining({ role: "reviewer", status: "live" }),
  );
  expect((await readState(statePath("alpha"))).has("reviewer")).toBe(false);
});

it("still checks a role's declared host after its recorded host loses it", async () => {
  agents.set(undefined, [
    { cli: "opencode", pid: 3333, agent_id: ids.reviewer, cwd: "/repo/alpha" },
  ]);
  expect(await cli("adopt", "reviewer", ids.reviewer!, "--host", "local")).toBe(0);
  agents.set(undefined, []);
  vi.mocked(runtime.list).mockClear();
  await cli("ps");
  expect(vi.mocked(runtime.list).mock.calls.map(([spec]) => spec)).toEqual([
    undefined,
    "host-a:member",
  ]);
  expect(statuses()).toMatchObject({ reviewer: "offline" });
  vi.mocked(runtime.list).mockImplementation(async (spec) => {
    if (spec) throw new Error("Unavailable");
    return [];
  });
  await cli("ps");
  expect(JSON.parse(output).roles).toContainEqual(
    expect.objectContaining({ role: "reviewer", status: "unknown", error: "Unavailable" }),
  );
});

it("re-checks isolation against where running roles actually registered", async () => {
  await writeFile(
    file,
    yaml
      .replace("hosts:", "defaults: {shared_cwd: isolated}\nhosts:")
      .replace("{cli: claude, cwd: /repo/alpha}", "{cli: claude, cwd: /repo/beta}"),
  );
  expect(await cli("up")).toBe(0);
  // The lead registers in the worker's directory, whatever form local paths take here.
  const registered = agents.get(undefined)!;
  registered.find((a) => a.agent_id === ids.lead)!.cwd = registered.find(
    (a) => a.agent_id === ids.worker,
  )!.cwd;
  await expect(cli("up")).rejects.toThrow("Isolated workspaces required: lead, worker share a cwd");
  expect(runtime.spawn).toHaveBeenCalledTimes(2);
});

// Synthetic secrets, distinctive enough to grep for in stored files.
const roomSecret = "e1." + "5ec2e7".repeat(10) + "5ec2";
const joinSecret = "j1." + "7015ec".repeat(4);
const shareToken = "tok-synthetic-4f1d";
const directToken = "tok-synthetic-9a2b";
const secrets = [roomSecret, joinSecret, shareToken, directToken, "abcd@"];
const roomLink = `webrtc://room-alpha:${roomSecret}:${joinSecret}@signal.example`;
const shareLink = `https://host-b.example/#k=${shareToken}`;
const directLink = `${directToken}@host-c.example:7432`;
const linked = `version: 1
fleet: alpha
hosts:
  room-b: {remote: "${roomLink}"}
  share-b: {remote: "\${FLEET_REMOTE}"}
agents:
  lead: {cli: claude, cwd: /repo/alpha}
  roomer: {cli: codex, host: room-b, cwd: /repo/alpha, reports_to: lead}
  sharer: {cli: opencode, host: share-b, cwd: /repo/alpha, reports_to: lead}
  direct: {cli: codex, host: "${directLink}", cwd: /repo/alpha, reports_to: lead}
  reviewer: {cli: opencode, cwd: /repo/alpha, mode: on-demand, reports_to: lead}
`;
const registered = (role: string, cli: string) => ({
  cli,
  pid: 1111,
  agent_id: `agt_${role}`,
  cwd: "/repo/alpha",
});
// Register every launch under the destination the runtime was given.
const launchAll = () =>
  vi.mocked(runtime.spawn).mockImplementation(async (r) => {
    agents.set(r.remoteSpec, [...(agents.get(r.remoteSpec) ?? []), registered(r.name, r.cli)]);
    return { agentId: `agt_${r.name}`, cwd: r.cwd };
  });
const rows = async () =>
  Object.fromEntries(
    [...(await readState(statePath("alpha")))].map(([role, { hostKey, inlineHost, file: f }]) => [
      role,
      { hostKey, inlineHost, file: f },
    ]),
  );
const storedText = async () => readFile(statePath("alpha"), "utf8");
const expectNoSecrets = (text: string) => {
  for (const secret of secrets) expect(text).not.toContain(secret);
};

it("keeps credentials in the fleet file and reads each host from it again", async () => {
  vi.stubEnv("FLEET_REMOTE", shareLink);
  await writeFile(file, linked);
  launchAll();
  expect(await cli("up")).toBe(0);
  expectNoSecrets(await storedText());
  const fleetFile = path.resolve(file);
  expect(await rows()).toEqual({
    lead: { hostKey: undefined, inlineHost: undefined, file: undefined },
    roomer: { hostKey: "room-b", inlineHost: undefined, file: fleetFile },
    sharer: { hostKey: "share-b", inlineHost: undefined, file: fleetFile },
    direct: { hostKey: undefined, inlineHost: true, file: fleetFile },
  });
  // Nothing is copied into the saved remotes.
  expect(await readFile(path.join(dir, "remotes.yaml"), "utf8")).not.toContain(roomSecret);
  // Later commands re-read the file and reach the same destinations.
  expect(await cli("ps")).toBe(0);
  expect(statuses()).toEqual({
    lead: "live",
    roomer: "live",
    sharer: "live",
    direct: "live",
    reviewer: "offline",
  });
  expect(JSON.parse(output).roles).toContainEqual(
    expect.objectContaining({ role: "direct", host: "host-c.example:7432" }),
  );
  expect(await cli("send", "--all", "Check.")).toBe(0);
  expect(await cli("down")).toBe(0);
  const reached = (calls: { role: string; remoteSpec?: string }[]) =>
    Object.fromEntries(calls.map((row) => [row.role, row.remoteSpec]));
  const expected = {
    lead: undefined,
    roomer: roomLink,
    sharer: shareLink,
    direct: directLink,
  };
  expect(reached(vi.mocked(runtime.stop).mock.calls.map(([row]) => row))).toEqual(expected);
  expect(reached(vi.mocked(runtime.send).mock.calls.map(([row]) => row))).toEqual(expected);
});

it("finds a host through its key after the role is removed, and reports what it can't resolve", async () => {
  vi.stubEnv("FLEET_REMOTE", shareLink);
  await writeFile(file, linked);
  launchAll();
  await cli("up");
  // Another file of the same fleet starts a role, then disappears.
  const other = path.join(dir, "other.yaml");
  await writeFile(
    other,
    `version: 1\nfleet: alpha\nhosts: {box: {remote: "${directLink}"}}\nagents:\n  boxed: {cli: codex, host: box, cwd: /repo/alpha}\n`,
  );
  expect(await runFleet(["up", "--json", "-f", other], deps, runtime)).toBe(0);
  expectNoSecrets(await storedText());
  await rm(other);
  // The current file drops the roles whose hosts were written on them.
  await writeFile(file, linked.replace(/  roomer: .*\n/, "").replace(/  direct: .*\n/, ""));
  expect(await cli("ps")).toBe(1);
  const roles = Object.fromEntries(
    JSON.parse(output).roles.map((r: { role: string }) => [r.role, r]),
  );
  // A hosts key still resolves; the role's own inline host and a missing file don't.
  expect(roles.roomer).toMatchObject({ status: "live" });
  expect(roles.direct).toMatchObject({
    status: "unknown",
    destination: "host-c.example:7432",
    error: expect.stringMatching(
      /no longer names this role's host; run `ay fleet up` again after `ay fleet forget direct`/,
    ),
  });
  expect(roles.boxed).toMatchObject({
    status: "unknown",
    error: expect.stringContaining(`Fleet file ${other} is gone`),
  });
  // Unresolved rows are kept until they are forgotten.
  expect(await cli("down")).toBe(1);
  expect([...(await readState(statePath("alpha"))).keys()]).toEqual(
    expect.arrayContaining(["direct", "boxed"]),
  );
});

it("names the missing variable when a host template can't be expanded", async () => {
  vi.stubEnv("FLEET_REMOTE", shareLink);
  await writeFile(file, linked);
  launchAll();
  await cli("up");
  vi.stubEnv("FLEET_REMOTE", undefined);
  await expect(cli("ps")).rejects.toThrow("Missing environment variable FLEET_REMOTE");
  // Read through another file of the fleet, the role reports the variable instead.
  const other = path.join(dir, "other.yaml");
  await writeFile(
    other,
    "version: 1\nfleet: alpha\nagents:\n  lead: {cli: claude, cwd: /repo/alpha}\n",
  );
  expect(await runFleet(["ps", "--json", "-f", other], deps, runtime)).toBe(1);
  expect(JSON.parse(output).roles).toContainEqual(
    expect.objectContaining({
      role: "sharer",
      status: "unknown",
      error: expect.stringContaining("Missing environment variable FLEET_REMOTE"),
    }),
  );
});

it("refuses a --host link with its own credential and stores an alias as written", async () => {
  launchAll();
  await expect(cli("spawn", "reviewer", "--host", shareLink)).rejects.toThrow(
    /--host names a link with its own credential; save it with `ay remote add/,
  );
  expect(await cli("spawn", "reviewer", "--host", "host-a:member")).toBe(0);
  expect((await rows()).reviewer).toEqual({
    hostKey: "host-a:member",
    inlineHost: undefined,
    file: path.resolve(file),
  });
});

it("adopts an agent on an inline host without storing its credential", async () => {
  await writeFile(file, linked.replace("${FLEET_REMOTE}", "host-a:member"));
  agents.set(directLink, [registered("direct", "codex")]);
  expect(await cli("adopt", "direct", "agt_direct")).toBe(0);
  expectNoSecrets(await storedText());
  expect((await rows()).direct).toEqual({
    hostKey: undefined,
    inlineHost: true,
    file: path.resolve(file),
  });
  expect(await cli("ps")).toBe(0);
  expect(statuses()).toMatchObject({ direct: "live" });
});

it("migrates a registry and snapshot that hold credentials and keeps what it can reach", async () => {
  vi.stubEnv("FLEET_REMOTE", shareLink);
  await writeFile(file, linked);
  const legacy = (role: string, cli: string, host: string, remoteSpec?: string) => ({
    role,
    host,
    remoteSpec,
    cli,
    cwd: "/repo/alpha",
    agentId: `agt_${role}`,
    pid: 1111,
    mode: "resident",
    startedAt: 1000,
    starting: false,
  });
  const retired = "abcd@short.example:7432";
  await mkdir(path.dirname(statePath("alpha")), { recursive: true });
  // An older release stored each destination itself.
  await writeFile(
    statePath("alpha"),
    JSON.stringify({
      lead: legacy("lead", "claude", "local"),
      roomer: legacy("roomer", "codex", "room-b", roomLink),
      sharer: legacy("sharer", "opencode", "share-b", shareLink),
      direct: legacy("direct", "codex", "host-c.example:7432", directLink),
      gone: legacy("gone", "codex", "short.example:7432", retired),
      aliased: legacy("aliased", "codex", "host-a:member", "host-a:member"),
    }),
  );
  // And its stdin snapshot was the expanded document, repeating a credential in text.
  const snapshot = snapshotPath(statePath("alpha"));
  await writeFile(
    snapshot,
    linked.replace("${FLEET_REMOTE}", shareLink) +
      `  gone: {cli: codex, host: "${retired}", prompt: "Token abcd, see ${shareLink}"}\n`,
  );
  agents.set(undefined, [registered("lead", "claude")]);
  agents.set(roomLink, [registered("roomer", "codex")]);
  agents.set(shareLink, [registered("sharer", "opencode")]);
  agents.set(directLink, [registered("direct", "codex")]);
  agents.set("host-a:member", [registered("aliased", "codex")]);
  expect(await cli("ps")).toBe(1);
  expect(statuses()).toEqual({
    lead: "live",
    roomer: "live",
    sharer: "live",
    direct: "live",
    reviewer: "offline",
    gone: "unknown",
    aliased: "live",
  });
  expect(JSON.parse(output).roles).toContainEqual(
    expect.objectContaining({
      role: "gone",
      error: expect.stringMatching(/no longer knows where gone runs; run `ay fleet up` again/),
    }),
  );
  expectNoSecrets(await storedText());
  const masked = await readFile(snapshot, "utf8");
  expectNoSecrets(masked);
  expect(YAML.parse(masked).agents.gone.prompt).toBe(
    "Token ***, see https://host-b.example/#k=***",
  );
  expect(await rows()).toMatchObject({
    roomer: { hostKey: "room-b", file: path.resolve(file) },
    sharer: { hostKey: "share-b" },
    direct: { inlineHost: true },
    aliased: { hostKey: "host-a:member" },
  });
  // Nothing relaunches, and down reaches the same hosts.
  expect(await cli("up")).toBe(1);
  expect(runtime.spawn).not.toHaveBeenCalled();
  await cli("down");
  expect(
    Object.fromEntries(
      vi.mocked(runtime.stop).mock.calls.map(([row]) => [row.role, row.remoteSpec]),
    ),
  ).toEqual({
    lead: undefined,
    roomer: roomLink,
    sharer: shareLink,
    direct: directLink,
    aliased: "host-a:member",
  });
  // A clean registry and snapshot are left alone.
  const before = await stat(snapshot);
  await cli("ps");
  expect((await stat(snapshot)).mtimeMs).toBe(before.mtimeMs);
});

it("doesn't bind old rows to an old snapshot it is about to mask", async () => {
  const snapshot = snapshotPath(statePath("alpha"));
  await mkdir(path.dirname(snapshot), { recursive: true });
  await writeFile(snapshot, linked.replace("${FLEET_REMOTE}", shareLink));
  const row = { ...newRecord(parseFleet(yaml, file).roles.get("reviewer")!), role: "sharer" };
  await writeFile(
    statePath("alpha"),
    JSON.stringify({
      sharer: { ...row, remoteSpec: shareLink, starting: false, agentId: "agt_sharer" },
    }),
  );
  await runFleet(["ps", "--json", "-f", snapshot], deps, runtime);
  expect(JSON.parse(output).roles).toContainEqual(
    expect.objectContaining({ role: "sharer", status: "unknown" }),
  );
  expectNoSecrets(await readFile(snapshot, "utf8"));
});

it("re-reads a row stored without its file, and adopts onto the host a row already names", async () => {
  const reviewer = parseFleet(yaml, file).roles.get("reviewer")!;
  await mkdir(path.dirname(statePath("alpha")), { recursive: true });
  // Written without a file or a destination label: the current fleet resolves it.
  await saveState(
    statePath("alpha"),
    new Map([
      [
        "reviewer",
        { ...newRecord(reviewer), destination: undefined, agentId: ids.reviewer, starting: false },
      ],
    ]),
  );
  agents.set("host-a:member", [registered("reviewer", "opencode")]);
  agents.get("host-a:member")![0]!.agent_id = ids.reviewer;
  expect(await cli("ps")).toBe(0);
  expect(statuses()).toMatchObject({ reviewer: "live" });
  expect(await cli("adopt", "reviewer", ids.reviewer!)).toBe(0);
  expect((await readState(statePath("alpha"))).get("reviewer")).toMatchObject({
    hostKey: "host-b",
    agentId: ids.reviewer,
  });
  // A row whose file is gone can't say where to look.
  const gone = path.join(dir, "gone.yaml");
  const state = await readState(statePath("alpha"));
  state.set("reviewer", { ...state.get("reviewer")!, file: gone });
  await saveState(statePath("alpha"), state);
  await expect(cli("adopt", "reviewer", ids.reviewer!)).rejects.toThrow(
    `Fleet file ${gone} is gone`,
  );
});

it("migrates a registry or a snapshot on its own", async () => {
  vi.stubEnv("FLEET_REMOTE", shareLink);
  await writeFile(file, linked);
  const row = {
    ...newRecord(parseFleet(linked, file).roles.get("sharer")!),
    agentId: "agt_sharer",
  };
  await mkdir(path.dirname(statePath("alpha")), { recursive: true });
  await writeFile(
    statePath("alpha"),
    JSON.stringify({ sharer: { ...row, remoteSpec: shareLink, starting: false } }),
  );
  agents.set(shareLink, [registered("sharer", "opencode")]);
  expect(await cli("ps")).toBe(0);
  expect((await rows()).sharer).toEqual({
    hostKey: "share-b",
    inlineHost: undefined,
    file: path.resolve(file),
  });
  // With the registry clean, an old snapshot that still holds a credential is masked.
  const snapshot = snapshotPath(statePath("alpha"));
  await writeFile(snapshot, linked.replace("${FLEET_REMOTE}", shareLink));
  expect(await cli("ps")).toBe(0);
  expectNoSecrets(await readFile(snapshot, "utf8"));
});

it("won't follow a hosts entry that now points a running role at another host", async () => {
  vi.stubEnv("FLEET_REMOTE", shareLink);
  await writeFile(file, linked);
  launchAll();
  await cli("up");
  // A new secret for the same room still names the same destination.
  const rotated = roomLink.replace(roomSecret, "e1." + "0ddba11".repeat(9) + "0");
  agents.set(rotated, [registered("roomer", "codex")]);
  await writeFile(file, linked.replace(roomLink, rotated));
  expect(await cli("ps")).toBe(0);
  expect(statuses()).toMatchObject({ roomer: "live" });
  // Another room is somewhere else: the role stays reserved instead of looking there.
  await writeFile(file, linked.replace(roomLink, rotated.replace("room-alpha", "room-beta")));
  expect(await cli("ps")).toBe(1);
  expect(JSON.parse(output).roles).toContainEqual(
    expect.objectContaining({
      role: "roomer",
      status: "unknown",
      error: expect.stringContaining("no longer names this role's host"),
    }),
  );
  await cli("down");
  expect((await readState(statePath("alpha"))).has("roomer")).toBe(true);
});
