import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { parseFleet } from "./fleetSchema.ts";
import {
  reconcile,
  readState,
  saveState,
  stripStoredSecrets,
  withStateLock,
  type FleetRecord,
} from "./fleetState.ts";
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

it("requires matching launch time, cwd, CLI and pid before claiming a legacy launch", () => {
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
    { pid: 2222 },
  ])
    expect(reconcile(row, [{ ...live, ...changed }]).status).toBe("unknown");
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

it("never writes a remote credential into the registry", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fleet-state-"));
  const file = path.join(dir, "alpha.json");
  try {
    const row = { ...base, remoteSpec: "https://host-b.example/#k=tok-synthetic-4f1d" };
    await expect(saveState(file, new Map([["worker", row]]))).rejects.toThrow(
      /Refusing to store a remote credential/,
    );
    await expect(stat(file)).rejects.toThrow();
    await saveState(file, new Map([["worker", { ...base, remoteSpec: "${FLEET_REMOTE}" }]]));
    expect((await readState(file)).get("worker")?.remoteSpec).toBe("${FLEET_REMOTE}");
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

it("removes a credential an older snapshot repeats in a prompt", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fleet-state-"));
  vi.stubEnv("AGENT_YES_HOME", dir);
  try {
    const source =
      'version: 1\nfleet: alpha\nagents:\n  worker: {cli: codex, host: "synthetic-token@host-c.example:7432", cwd: /repo/alpha, prompt: "Connect synthetic-token@host-c.example:7432"}\n';
    await mkdir(path.join(dir, "fleets"));
    const snapshot = path.join(dir, "fleets", "alpha.yaml");
    await writeFile(snapshot, source);
    await stripStoredSecrets(
      path.join(dir, "fleets", "alpha.json"),
      parseFleet(source, path.join(dir, "fleet.yaml")),
    );
    const text = await readFile(snapshot, "utf8");
    expect(text).not.toContain("synthetic-token");
    expect(text).toContain("fleet-host-c.example-7432");
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { force: true, recursive: true });
  }
});
