import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { lock } from "proper-lockfile";
import z from "zod";
import { agentYesHome } from "./agentYesHome.ts";
import { fleetSlug, localFleetCwd, type FleetRole } from "./fleetSchema.ts";

const record = z.object({
  role: fleetSlug,
  host: z.string(),
  remoteSpec: z.string().optional(),
  cli: z.string(),
  cwd: z.string(),
  agentId: z.string().min(1).optional(),
  pid: z.number().int().positive().optional(),
  mode: z.enum(["resident", "on-demand"]),
  startedAt: z.number(),
  launchAckAt: z.number().optional(),
  // The server may acknowledge a launch before registration. An interrupted
  // request with no returned identity must be investigated before retrying.
  starting: z.boolean().optional(),
});
export type FleetRecord = z.infer<typeof record>;
export type FleetState = Map<string, FleetRecord>;
export type LiveAgent = {
  agent_id?: string | null;
  pid: number;
  wrapper_pid?: number | null;
  mode?: string | null;
  cwd: string;
  cli: string;
  started_at?: number;
};
export type RoleStatus = "live" | "starting" | "unknown" | "offline";

export function statePath(fleet: string) {
  return path.join(agentYesHome(), "fleets", fleetSlug.parse(fleet) + ".json");
}
export async function readState(file: string): Promise<FleetState> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw e;
  }
  const entries = Object.entries(z.record(fleetSlug, record).parse(JSON.parse(raw)));
  for (const [role, row] of entries)
    if (role !== row.role) throw new Error("Invalid role in fleet state");
  return new Map(entries);
}
export async function writePrivateFile(file: string, bytes: string) {
  const tmp = file + "." + randomUUID();
  await writeFile(tmp, bytes, { mode: 0o600, flag: "wx" });
  await rename(tmp, file);
}
export async function withStateLock<T>(file: string, run: () => Promise<T>) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const release = await lock(file, {
    realpath: false,
    retries: { retries: 15, minTimeout: 100, maxTimeout: 1000 },
  });
  try {
    return await run();
  } finally {
    await release();
  }
}
export function saveState(file: string, state: FleetState) {
  return writePrivateFile(file, JSON.stringify(Object.fromEntries(state), null, 2) + "\n");
}
export function reconcile(
  row: FleetRecord | undefined,
  agents: LiveAgent[],
  now = Date.now(),
): { status: RoleStatus; row?: FleetRecord; stream?: boolean; reason?: string } {
  if (!row) return { status: "offline" };
  // Legacy serves return the launcher PID before the child registers. Use a
  // bounded launch window once, then pin the exact child PID and start time.
  const firstRegistration = row.launchAckAt !== undefined && row.starting;
  const sameCwd = (cwd: string) =>
    row.remoteSpec
      ? cwd === row.cwd ||
        (firstRegistration && /^\/(tmp|var)\//.test(row.cwd) && cwd === "/private" + row.cwd)
      : localFleetCwd(row.cwd) === localFleetCwd(cwd);
  const launched = (a: LiveAgent) =>
    a.started_at !== undefined &&
    (firstRegistration
      ? a.started_at >= row.startedAt - 1000 && a.started_at <= row.launchAckAt! + 60_000
      : a.started_at === row.startedAt) &&
    a.cli === row.cli &&
    sameCwd(a.cwd);
  let live = agents.find((a) =>
    row.agentId
      ? a.agent_id === row.agentId
      : row.pid !== undefined &&
        (a.pid === row.pid || (firstRegistration && a.wrapper_pid === row.pid)) &&
        launched(a),
  );
  if (!live && firstRegistration && !row.agentId) {
    // An older serve can acknowledge with a launcher PID several processes
    // above the agent (e.g. `ay` -> its runtime -> the agent). Accept the one
    // registration that fits this launch, never a guess between several.
    const candidates = agents.filter(launched);
    if (candidates.length > 1)
      return {
        status: "unknown",
        row,
        reason: `${candidates.length} ${row.cli} agents in ${row.cwd} started during this launch; adopt the right one`,
      };
    live = candidates[0];
  }
  if (live)
    return {
      status: "live",
      stream: live.mode === "stream",
      row: {
        ...row,
        pid: live.pid,
        agentId: live.agent_id ?? row.agentId,
        cwd: row.remoteSpec ? live.cwd : localFleetCwd(live.cwd),
        startedAt: live.started_at ?? row.startedAt,
        launchAckAt: undefined,
        starting: false,
      },
    };
  if (row.starting && !row.agentId && !row.pid) return { status: "unknown", row };
  if (row.starting && now - (row.launchAckAt ?? row.startedAt) < 60_000)
    return { status: "starting", row };
  if (firstRegistration) return { status: "unknown", row };
  return { status: "offline", row };
}
export function newRecord(r: FleetRole): FleetRecord {
  return {
    role: r.name,
    host: r.host,
    remoteSpec: r.remoteSpec,
    cli: r.cli,
    cwd: r.cwd,
    mode: r.mode,
    startedAt: Date.now(),
    starting: true,
  };
}
