import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { lock } from "proper-lockfile";
import z from "zod";
import { agentYesHome } from "./agentYesHome.ts";
import { fleetSlug, type FleetRole } from "./fleetSchema.ts";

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
  // The server may acknowledge a launch before registration. An interrupted
  // request with no returned identity must be investigated before retrying.
  starting: z.boolean().optional(),
});
export type FleetRecord = z.infer<typeof record>;
export type FleetState = Map<string, FleetRecord>;
export type LiveAgent = {
  agent_id?: string | null;
  pid: number;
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
): { status: RoleStatus; row?: FleetRecord } {
  if (!row) return { status: "offline" };
  const live = agents.find((a) =>
    row.agentId
      ? a.agent_id === row.agentId
      : row.pid !== undefined &&
        a.pid === row.pid &&
        a.started_at === row.startedAt &&
        a.cli === row.cli &&
        a.cwd === row.cwd,
  );
  if (live)
    return {
      status: "live",
      row: {
        ...row,
        pid: live.pid,
        agentId: live.agent_id ?? row.agentId,
        cwd: live.cwd,
        starting: false,
      },
    };
  if (row.starting && !row.agentId && !row.pid) return { status: "unknown", row };
  if (row.starting && now - row.startedAt < 60_000) return { status: "starting", row };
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
