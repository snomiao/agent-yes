import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runFleet } from "./fleet.ts";
import { restartDecision } from "./fleetLaneOwner.ts";
import { fleetRuntime, LaunchRejected, type FleetRuntime } from "./fleetRuntime.ts";
import { readState, saveState, statePath } from "./fleetState.ts";
import {
  getGlobalPidIndexPath,
  readGlobalPids,
  readGlobalPidsStrict,
  type GlobalPidRecord,
} from "./globalPidIndex.ts";
import * as ancestry from "./senderAncestry.ts";

const config = `version: 1
fleet: alpha
agents:
  build: {cli: codex, cwd: ./one}
  review: {cli: codex, cwd: ./two, mode: on-demand}
`;
const deps = {
  maxBody: 1024,
  remotePost: vi.fn(),
  remoteSend: vi.fn(),
  envelopeCost: vi.fn(),
  gracefulExit: vi.fn(),
};
let dir: string, file: string, journal: string, output: string, runtime: FleetRuntime;
let index: GlobalPidRecord[];
const table = new Map<number, ancestry.ProcRow>();
const cli = (...args: string[]) => runFleet([...args, "-f", file, "--json"], deps, runtime);
const lane = (...args: string[]) => cli("lane", ...args);
const result = () => JSON.parse(output);
const status = () => result().roles[0].status;
async function plan(names = "build,review") {
  expect(await lane("plan", "--role", names)).toBe(0);
  return result().revision as string;
}
async function sync(arm = false) {
  const rev = await plan();
  expect(
    await lane("sync", "--role", "build,review", "--expect", rev, ...(arm ? ["--arm"] : [])),
  ).toBe(0);
  return result().roles.map((r: { status: string }) => r.status);
}
async function persist() {
  await writeFile(getGlobalPidIndexPath(), index.map((r) => JSON.stringify(r) + "\n").join(""));
}
async function crash(agent = index[0]!, reason = "crashed") {
  agent.status = "exited";
  agent.exit_reason = reason;
  table.delete(agent.pid);
  await persist();
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), "lane-")));
  vi.stubEnv("AGENT_YES_HOME", dir);
  file = path.join(dir, "fleet.yaml");
  journal = statePath("alpha");
  await mkdir(path.join(dir, "one"));
  await mkdir(path.join(dir, "two"));
  await writeFile(file, config);
  output = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output = String(chunk);
    return true;
  });
  table.clear();
  vi.spyOn(ancestry, "readAncestryTable").mockResolvedValue(table);
  index = [];
  runtime = {
    preflight: vi.fn(),
    envelopeCost: vi.fn(async () => 0),
    send: vi.fn(),
    sendGuarded: vi.fn(async () => {}),
    stop: vi.fn(),
    list: vi.fn(async () => index.filter((r) => r.status !== "exited")),
    spawn: vi.fn<FleetRuntime["spawn"]>(async (r, _prompt, _shared, id) => {
      const pid = 2_147_400_000 + index.length;
      table.set(pid, { ppid: 1, ageSecs: 0 });
      index.push({
        cli: r.cli,
        pid,
        cwd: r.cwd,
        agent_id: id,
        wrapper_pid: pid,
        started_at: Date.now(),
        status: "active",
        exit_code: null,
        exit_reason: null,
        prompt: null,
        log_file: null,
      });
      await persist();
      return { agentId: id, cwd: r.cwd };
    }),
  };
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

it("plans without writing, observes existing owners and releases without stopping", async () => {
  await plan();
  expect(result().stateDigest).toBeNull();
  expect(status()).toBe("unowned");
  expect(await sync(true)).toEqual(["unowned", "unowned"]);
  expect(runtime.spawn).not.toHaveBeenCalled();
  expect(await cli("up")).toBe(0);
  expect(await sync(true)).toEqual(["live", "unowned"]);
  const saved = await readFile(journal, "utf8");
  await lane("status");
  expect(await readFile(journal, "utf8")).toBe(saved);
  expect(await lane("release", "build")).toBe(0);
  expect(await sync()).toEqual(["unmanaged", "unowned"]);
  expect(runtime.stop).not.toHaveBeenCalled();
  await crash();
  expect(await sync()).toEqual(["unmanaged", "unowned"]);
  expect(runtime.spawn).toHaveBeenCalledTimes(1);
});

it("serializes concurrent wakes, keeps receipts private and rejects changed retries", async () => {
  const wake = () => lane("wake", "review", "private task", "--id", "private request");
  expect(await Promise.all([wake(), wake()])).toEqual([0, 0]);
  expect(runtime.spawn).toHaveBeenCalledTimes(1);
  expect(runtime.sendGuarded).not.toHaveBeenCalled();
  expect(await readFile(journal, "utf8")).not.toMatch(/private (task|request)/);
  await expect(lane("wake", "review", "other", "--id", "private request")).rejects.toThrow(
    /different/,
  );
  expect(await lane("wake", "review", "follow up")).toBe(0);
  expect(status()).toBe("sent");
  await lane("wake", "review", "follow up");
  expect(result().roles[0].duplicate).toBe(true);
  expect(runtime.sendGuarded).toHaveBeenCalledTimes(1);
  expect(runtime.send).not.toHaveBeenCalled();
  await crash();
  expect(await sync()).toEqual(["unowned", "sleeping"]);
  expect(await lane("wake", "review")).toBe(0);
  expect(runtime.spawn).toHaveBeenCalledTimes(2);
});

it("lets lane policy own restarts on a new local launch", async () => {
  const entry = path.join(dir, "capture.mjs");
  const capture = path.join(dir, "argv.json");
  await writeFile(
    entry,
    `import {writeFileSync} from "node:fs";
    writeFileSync(process.env.LANE_CAPTURE, JSON.stringify(process.argv.slice(2)));`,
  );
  vi.stubEnv("LANE_CAPTURE", capture);
  const previous = process.argv[1];
  try {
    process.argv[1] = entry;
    runtime = fleetRuntime(deps);
    await lane("wake", "review");
    const args = JSON.parse(await readFile(capture, "utf8"));
    expect(args.slice(0, 5)).toEqual(["--detach", "--robust", "false", "codex", "--"]);
  } finally {
    process.argv[1] = previous!;
  }
});

it("keeps queued and uncertain sends idempotent, even on an interrupted call", async () => {
  await lane("wake", "build");
  vi.mocked(runtime.sendGuarded!)
    .mockResolvedValueOnce("queued")
    .mockResolvedValueOnce("unconfirmed")
    .mockRejectedValueOnce(new Error("connection lost"));
  await lane("wake", "build", "queued");
  expect(status()).toBe("queued");
  expect(await lane("wake", "build", "unsure")).toBe(1);
  await expect(lane("wake", "build", "lost")).rejects.toThrow(/connection lost/);
  expect(await lane("wake", "build", "lost")).toBe(1);
  expect(result().roles[0]).toMatchObject({ status: "unconfirmed", duplicate: true });
  expect(runtime.sendGuarded).toHaveBeenCalledTimes(3);
});

it("keeps an uncertain spawn reserved, releases definite rejections", async () => {
  vi.mocked(runtime.spawn)
    .mockRejectedValueOnce(new LaunchRejected("rejected"))
    .mockRejectedValueOnce(new Error("timed out"));
  await expect(lane("wake", "build")).rejects.toThrow(/rejected/);
  expect((await readState(journal)).size).toBe(0);
  await expect(lane("wake", "build")).rejects.toThrow(/timed out/);
  expect(await lane("wake", "build", "task")).toBe(1);
  expect(status()).toBe("starting");
  const state = await readState(journal);
  state.get("build")!.startedAt -= 61_000;
  await saveState(journal, state);
  expect(await sync(true)).toEqual(["conflict", "unowned"]);
  expect(await lane("wake", "build")).toBe(1);
  expect(runtime.spawn).toHaveBeenCalledTimes(2);
});

it("does not send, stop or replace a live owner missing from the registry", async () => {
  await lane("wake", "build");
  await sync(true);
  index = [];
  await persist();
  for (const args of [
    ["wake", "build", "task"],
    ["stop", "build"],
  ]) {
    expect(await lane(...args)).toBe(1);
    expect(status()).toBe("conflict");
  }
  expect(await sync(true)).toEqual(["conflict", "unowned"]);
  expect(await cli("up")).toBe(1);
  expect(runtime.spawn).toHaveBeenCalledTimes(1);
  expect(runtime.sendGuarded).not.toHaveBeenCalled();
  expect(runtime.stop).not.toHaveBeenCalled();
});

it("waits for a draining stream wrapper before consulting the final exit reason", async () => {
  await lane("wake", "build");
  const agent = index[0]!;
  const wrapper = agent.pid + 30;
  Object.assign(agent, { mode: "stream", wrapper_pid: wrapper });
  table.set(wrapper, { ageSecs: 0, ppid: 1 });
  table.set(agent.pid, { ageSecs: 0, ppid: wrapper });
  await persist();
  expect(await sync()).toEqual(["live", "unowned"]);

  // The CLI exits first. The wrapper can spend several seconds draining
  // its streams before writing the final record, without a fleet write.
  table.delete(agent.pid);
  expect(await sync()).toEqual(["conflict", "unowned"]);
  expect(result().roles[0]).toMatchObject({ waitFor: wrapper });
  expect(result().roles[0].pid).toBeUndefined();
  expect(await lane("wake", "build", "task")).toBe(1);
  expect(await lane("stop", "build")).toBe(1);
  expect(runtime.spawn).toHaveBeenCalledTimes(1);
  expect(runtime.sendGuarded).not.toHaveBeenCalled();
  expect(runtime.stop).not.toHaveBeenCalled();
  await crash(agent, "stream-exit");
  table.delete(wrapper);
  expect(await sync()).toEqual(["ended", "unowned"]);
  expect(result().roles[0].waitFor).toBeUndefined();
  expect(runtime.spawn).toHaveBeenCalledTimes(1);
});

it("rejects changed, stale, ambiguous and unrelated registrations", async () => {
  await lane("wake", "build");
  await sync();
  const original = { ...index[0]! };
  for (const patch of [
    { agent_id: "other" },
    { cli: "claude" },
    { cwd: dir },
    { started_at: original.started_at - 5000 },
    { wrapper_pid: 12345 },
    { started_at: Date.now() + 60_000 },
  ]) {
    index = [{ ...original, ...patch }];
    await persist();
    expect(await lane("wake", "build")).toBe(1);
    expect(status()).toBe("conflict");
  }
  const other = { ...original, pid: original.pid + 1, wrapper_pid: original.pid + 1 };
  table.set(other.pid, { ageSecs: 0, ppid: 1 });
  index = [original, other];
  await persist();
  expect(await lane("stop", "build")).toBe(1);
  index = [other];
  await persist();
  expect(await lane("wake", "build")).toBe(1);
  table.delete(original.pid);
  expect(await sync()).toEqual(["live", "unowned"]);
  expect(result().roles[0].pid).toBe(other.pid);
  expect(runtime.spawn).toHaveBeenCalledTimes(1);
});

it("backs off, preserves identity across recovery and never replays the old task", async () => {
  await lane("wake", "build", "initial task");
  await sync();
  await crash();
  expect(await sync()).toEqual(["backoff", "unowned"]);
  const state = await readState(journal);
  const row = state.get("build")!;
  expect(row.lane!.due).toBeGreaterThan(Date.now() - 1000);
  row.lane!.due = 1;
  await saveState(journal, state);
  expect(await sync()).toEqual(["restarting", "unowned"]);
  expect(index[1]!.agent_id).toBe(index[0]!.agent_id);
  expect(vi.mocked(runtime.spawn).mock.calls[1]![1]).not.toContain("initial task");
  expect(await sync()).toEqual(["live", "unowned"]);
  await crash(index[1], "restarted");
  expect(await sync()).toEqual(["replacing", "unowned"]);
  expect(result().roles[0].delay).toBe(20_000);
  row.lane!.failures = 5;
  expect(restartDecision(row, index[0]!, Date.now()).status).toBe("paused");
  expect(restartDecision(row, { ...index[0]!, exit_reason: "completed" }, Date.now()).status).toBe(
    "ended",
  );
});

it("holds intentional stops across watcher restarts and requires explicit resume", async () => {
  await lane("wake", "build");
  expect(await lane("stop", "build")).toBe(0);
  expect(runtime.stop).toHaveBeenCalledWith(expect.objectContaining({ pid: index[0]!.pid }), false);
  await crash();
  expect(await sync(true)).toEqual(["held", "unowned"]);
  expect(await lane("wake", "build")).toBe(1);
  expect(await lane("wake", "build", "--resume")).toBe(0);
  await sync();
  expect(await cli("down", "--role", "build")).toBe(0);
  await crash(index[1]);
  expect(await sync(true)).toEqual(["held", "unowned"]);
  expect(runtime.spawn).toHaveBeenCalledTimes(2);
});

it("honors a stop during backoff, a clean exit and a forgotten reservation", async () => {
  await lane("wake", "build");
  await crash();
  expect(await sync()).toEqual(["backoff", "unowned"]);
  await lane("stop", "build");
  expect(await sync()).toEqual(["held", "unowned"]);
  await lane("wake", "build", "--resume");
  await crash(index[1], "user_abort");
  expect(await sync()).toEqual(["ended", "unowned"]);
  await cli("forget", "build");
  expect(await sync()).toEqual(["unowned", "unowned"]);
  expect(await lane("stop", "build")).toBe(0);
  expect(status()).toBe("unowned");
});

it("fails closed on a broken snapshot or missing process table", async () => {
  for (const raw of [
    '{"pid":1}',
    "invalid\n",
    '{"pid":0}\n',
    '{"pid":2,"status":"idle"}\n',
    Buffer.from([255, 10]),
  ]) {
    await writeFile(getGlobalPidIndexPath(), raw);
    await expect(lane("wake", "build")).rejects.toThrow();
  }
  await persist();
  vi.mocked(ancestry.readAncestryTable).mockResolvedValue(null);
  await expect(lane("wake", "build")).rejects.toThrow(/ownership/);
  expect(runtime.spawn).not.toHaveBeenCalled();
});

it("pins the resolved plan and rejects implicit, remote or shared launch targets", async () => {
  const rev = await plan("build");
  await writeFile(file, config.replace("cli: codex", "model: changed, cli: codex"));
  await expect(lane("sync", "--role", "build", "--expect", rev)).rejects.toThrow(/changed/);
  for (const args of [
    ["sync"],
    ["wake"],
    ["wake", "build", " "],
    ["wake", "build", "--id", "a"],
    ["stop", "build", "extra"],
    ["status", "--resume"],
    ["release"],
    ["unknown"],
  ])
    await expect(lane(...args)).rejects.toThrow();
  await expect(lane("wake", "missing")).rejects.toThrow(/Unknown role/);
  for (const variant of [
    config.replace("./one", "./two"),
    config.replace("./one", "./missing"),
    config.replace("cwd: ./one", "host: remote"),
  ]) {
    await writeFile(file, variant);
    await expect(lane("wake", "build")).rejects.toThrow(/local checkout/);
  }
  expect(await lane("help")).toBe(0);
  expect(output).toContain("Usage:");
  expect(runtime.spawn).not.toHaveBeenCalled();
});

it("previews path and repository targets without dispatching or persisting", async () => {
  await lane("wake", path.join(dir, "one"), "test", "--dry-run");
  expect(status()).toBe("would-start");
  expect(result().stateDigest).toBeNull();
  expect(runtime.spawn).not.toHaveBeenCalled();
  await lane("wake", "ONE");
  const before = await readFile(journal, "utf8");
  await lane("wake", path.basename(dir) + "/one", "--dry-run");
  expect(status()).toBe("would-reuse");
  await lane("wake", "build", "new task", "--dry-run");
  expect(status()).toBe("would-send");
  expect(runtime.sendGuarded).not.toHaveBeenCalled();
  expect(await readFile(journal, "utf8")).toBe(before);
  await writeFile(file, config.replace("./two", "./peer/one"));
  await expect(lane("wake", "one")).rejects.toThrow(/Ambiguous/);
});

it("uses the configured primary checkout for short names and guards against PID reuse", async () => {
  await mkdir(path.join(dir, "one/tree/main"), { recursive: true });
  await mkdir(path.join(dir, "one/tree/topic"), { recursive: true });
  await writeFile(
    file,
    config.replace("./one", "./one/tree/main").replace("./two", "./one/tree/topic"),
  );
  await expect(lane("wake", "topic")).rejects.toThrow(/Unknown role/);
  await lane("wake", "one");
  expect(index[0]!.cwd).toBe(path.join(dir, "one/tree/main"));
  await sync();
  const state = await readState(journal);
  state.get("build")!.lane!.birth = Date.now() - 90_000;
  await saveState(journal, state);
  expect(await lane("stop", "build")).toBe(1);
  expect(status()).toBe("conflict");
  expect(runtime.stop).not.toHaveBeenCalled();
});

it("compares independent owners without claiming any process", async () => {
  const inventory = path.join(dir, "inventory.json");
  await lane("wake", "build");
  const a = index[0]!;
  const id = { pid: a.pid, agentId: a.agent_id };
  await cli("forget", "build");
  const before = await readFile(journal, "utf8");
  await writeFile(inventory, JSON.stringify({ build: id }));
  await lane("plan", "--owners", inventory);
  expect(result().roles.map((r: { status: string }) => r.status)).toEqual(["matched", "conflict"]);
  await expect(lane("wake", "build", "--owners", inventory)).rejects.toThrow();
  await writeFile(inventory, JSON.stringify({ build: { ...id, agentId: "different" } }));
  await lane("plan", "--owners", inventory);
  expect(status()).toBe("conflict");
  await writeFile(inventory, JSON.stringify({ build: { ...id, pid: 0 } }));
  await expect(lane("plan", "--owners", inventory)).rejects.toThrow(/mapping roles/);
  await writeFile(inventory, JSON.stringify({ build: id }));
  index[0]!.cwd = dir;
  await persist();
  await lane("plan", "--owners", inventory);
  expect(status()).toBe("conflict");
  expect(await readFile(journal, "utf8")).toBe(before);
  expect(runtime.spawn).toHaveBeenCalledTimes(1);
  expect(runtime.stop).not.toHaveBeenCalled();
});

it("counts rejected restarts and persists a pause across long downtime", async () => {
  await lane("wake", "build");
  await sync();
  await crash();
  const state = await readState(journal);
  const row = state.get("build")!;
  row.lane!.failures = 4;
  row.lane!.due = 1;
  await saveState(journal, state);
  vi.mocked(runtime.spawn).mockRejectedValueOnce(new LaunchRejected("missing command"));
  expect(await sync()).toEqual(["paused", "unowned"]);
  const paused = (await readState(journal)).get("build")!;
  expect(restartDecision(paused, index[0]!, Date.now() + 600_000)).toMatchObject({
    status: "paused",
  });
  expect(await lane("wake", "build")).toBe(1);
  expect(await lane("wake", "build", "--resume")).toBe(0);
  expect(runtime.spawn).toHaveBeenCalledTimes(3);
});

it("leaves an uncertain restart reserved and observes the other roles", async () => {
  await lane("wake", "build");
  await lane("wake", "review");
  await sync();
  await crash();
  const state = await readState(journal);
  state.get("build")!.lane!.due = 1;
  await saveState(journal, state);
  vi.mocked(runtime.spawn).mockRejectedValueOnce(new Error("reply lost"));
  expect(await sync()).toEqual(["starting", "live"]);
  expect(await sync()).toEqual(["starting", "live"]);
  expect(runtime.spawn).toHaveBeenCalledTimes(3);
});

it("keeps the normal tolerant index reader while isolating lane ownership", async () => {
  await lane("wake", "build");
  const a = index[0]!;
  const newer = { ...a, started_at: a.started_at + 5000, agent_id: undefined };
  const raw = JSON.stringify(a) + "\n" + JSON.stringify(newer) + "\n";
  await writeFile(getGlobalPidIndexPath(), raw + "{");
  // Normal callers still merge by PID and skip incomplete events.
  expect((await readGlobalPids())[0]!.agent_id).toBe(a.agent_id);
  await expect(readGlobalPidsStrict()).rejects.toThrow(/Incomplete/);
  await writeFile(getGlobalPidIndexPath(), raw);
  expect((await readGlobalPidsStrict())[0]!.agent_id).toBeUndefined();
});
