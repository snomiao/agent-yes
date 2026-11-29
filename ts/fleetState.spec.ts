import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { reconcile, readState, saveState, withStateLock, type FleetRecord } from "./fleetState.ts";
const base: FleetRecord = {
  role: "worker",
  cli: "codex",
  host: "host-b",
  cwd: "/repo/alpha",
  agentId: "agt_aaaa1111",
  pid: 1111,
  mode: "resident",
  startedAt: 1000,
};
it("rebinds stable IDs to registered PIDs and rejects a recycled PID", () => {
  const live = { cli: "codex", cwd: "/repo/alpha", agent_id: "agt_aaaa1111", pid: 2222 };
  expect(reconcile(base, [live])).toMatchObject({ status: "live", row: { pid: 2222 } });
  expect(reconcile(base, [{ ...live, agent_id: "agt_bbbb2222", pid: 1111 }]).status).toBe(
    "offline",
  );
  expect(reconcile({ ...base, starting: true }, [], 1001).status).toBe("starting");
  expect(
    reconcile({ ...base, starting: true, pid: undefined, agentId: undefined }, []).status,
  ).toBe("unknown");
});
it("serializes concurrent state changes and fails on corrupt state", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fleet-state-"));
  const file = path.join(dir, "fleets", "alpha.json");
  try {
    await Promise.all(
      ["lead", "worker"].map((role) =>
        withStateLock(file, async () => {
          const state = await readState(file);
          state.set(role, { ...base, role });
          await saveState(file, state);
        }),
      ),
    );
    expect([...(await readState(file)).keys()].sort()).toEqual(["lead", "worker"]);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    await writeFile(file, "{");
    await expect(readState(file)).rejects.toThrow();
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

it("requires matching launch time, cwd and CLI before claiming a legacy launch", () => {
  const row = {
    ...base,
    agentId: undefined,
    starting: true,
    startedAt: 10_000,
    launchAckAt: 11_000,
    remoteSpec: "host-b",
  };
  const live = { pid: 1111, cli: "codex", cwd: "/repo/alpha", started_at: 10_500 };
  expect(reconcile(row, [live]).status).toBe("live");
  for (const changed of [
    { started_at: 1000 },
    { started_at: 99_000 },
    { cwd: "/repo/beta" },
    { cli: "claude" },
  ])
    expect(reconcile(row, [{ ...live, ...changed }]).status).toBe("unknown");
});

it("claims the one registration that fits a legacy launch whose ack is a launcher above it", () => {
  // The ack PID (1111) is an `ay` launcher; the agent registers as 3333 two processes below.
  const row = {
    ...base,
    agentId: undefined,
    starting: true,
    startedAt: 10_000,
    launchAckAt: 11_000,
    remoteSpec: "host-b",
  };
  const agent = {
    pid: 3333,
    wrapper_pid: 3333,
    agent_id: "agt_cccc3333",
    cli: "codex",
    cwd: "/repo/alpha",
    started_at: 10_500,
  };
  expect(reconcile(row, [agent])).toMatchObject({
    status: "live",
    row: { pid: 3333, agentId: "agt_cccc3333", startedAt: 10_500, starting: false },
  });
  for (const changed of [
    { started_at: 8_000 },
    { started_at: 72_000 },
    { cli: "claude" },
    { cwd: "/repo/beta" },
  ])
    expect(reconcile(row, [{ ...agent, ...changed }]).status).toBe("unknown");
  // Several fit: never guess, and say why.
  const twin = { ...agent, pid: 4444, wrapper_pid: 4444, agent_id: "agt_dddd4444" };
  expect(reconcile(row, [agent, twin])).toEqual({
    status: "unknown",
    row,
    reason: "2 codex agents in /repo/alpha started during this launch; adopt the right one",
  });
  // The launcher's own child still wins over the fallback.
  expect(reconcile(row, [twin, { ...agent, wrapper_pid: 1111 }]).row?.pid).toBe(3333);
  // A host that returned an agent ID is matched by that ID alone.
  expect(reconcile({ ...row, agentId: "agt_eeee5555" }, [agent]).status).toBe("unknown");
});

it("rejects unreadable state and a row filed under another role", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fleet-state-"));
  try {
    await expect(readState(dir)).rejects.toThrow();
    const file = path.join(dir, "alpha.json");
    await writeFile(file, JSON.stringify({ lead: base }));
    await expect(readState(file)).rejects.toThrow("Invalid role in fleet state");
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

it("matches local PID-only registrations by start time and resolved cwd", () => {
  const row = { ...base, host: "local", agentId: undefined };
  const live = { pid: 1111, cli: "codex", cwd: "/repo/alpha/../alpha", started_at: 1000 };
  expect(reconcile(row, [live])).toMatchObject({
    status: "live",
    row: { cwd: path.resolve("/repo/alpha") },
  });
  expect(reconcile(row, [{ ...live, cwd: "/repo/beta" }]).status).toBe("offline");
  // A legacy launch in /tmp may register under the resolved /private/tmp path.
  const legacy = {
    ...base,
    agentId: undefined,
    remoteSpec: "host-b",
    cwd: "/tmp/alpha",
    starting: true,
    startedAt: 10_000,
    launchAckAt: 11_000,
  };
  expect(
    reconcile(legacy, [{ ...live, cwd: "/private/tmp/alpha", started_at: 10_500 }]),
  ).toMatchObject({ status: "live", row: { cwd: "/private/tmp/alpha" } });
});
