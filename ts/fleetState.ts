import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { lock } from "proper-lockfile";
import YAML from "yaml";
import z from "zod";
import { agentYesHome } from "./agentYesHome.ts";
import {
  hostValues,
  inlineRef,
  isRemoteRef,
  remoteTarget,
  restoreTemplates,
  saveRemoteRefs,
  savedRef,
  secretFreeDocument,
  secretFreeDraft,
} from "./fleetRemote.ts";
import { fleetLinks, fleetSlug, localFleetCwd, type Fleet, type FleetRole } from "./fleetSchema.ts";

const record = z.object({
  role: fleetSlug,
  host: z.string(),
  // A secret-free reference to the destination (see fleetRemote.ts). An older
  // registry may hold the full link; stripStoredSecrets rewrites it.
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
export async function saveState(file: string, state: FleetState) {
  // Save any generated alias before the row that names it, and never write a credential.
  await saveRemoteRefs([...state.values()].map((row) => row.remoteSpec));
  for (const row of state.values()) if (row.remoteSpec) row.remoteSpec = savedRef(row.remoteSpec);
  return writePrivateFile(file, JSON.stringify(Object.fromEntries(state), null, 2) + "\n");
}

/** The stdin snapshot that sits next to a registry. */
export function snapshotPath(file: string) {
  return file.replace(/\.json$/, ".yaml");
}

async function readSnapshot(file: string) {
  try {
    return YAML.parse(await readFile(snapshotPath(file), "utf8")) as object | null;
  } catch {
    return undefined;
  }
}

/**
 * Rewrite a registry or stdin snapshot that holds a remote credential, as an
 * older release wrote them. A row whose link the current fleet still uses
 * takes that role's reference (e.g. its `${NAME}` template); any other link
 * moves to a private remotes.yaml alias. In the snapshot, a value that still
 * equals the expansion of the current file's template becomes the template
 * again, and every other recognised credential is replaced or masked.
 */
export async function stripStoredSecrets(file: string, fleet: Fleet) {
  const legacy = (state: FleetState) =>
    [...state.values()].filter((row) => row.remoteSpec && !isRemoteRef(row.remoteSpec));
  const rowLinks = (state: FleetState) => legacy(state).map((row) => row.remoteSpec!);
  // The secret-free form of the snapshot, and the links whose credentials it must not repeat.
  const plan = (snapshot: object, links: string[]) => {
    const restored = restoreTemplates(snapshot, fleet.raw) as object;
    const known = [...links, ...fleetLinks(fleet), ...hostValues(snapshot)].filter(
      (link) => !isRemoteRef(link),
    );
    return { restored, known };
  };
  const stale = (snapshot: object | null | undefined, links: string[]) => {
    if (!snapshot || typeof snapshot !== "object") return false;
    const { restored, known } = plan(snapshot, links);
    return JSON.stringify(secretFreeDraft(restored, known)) !== JSON.stringify(snapshot);
  };
  const initial = rowLinks(await readState(file));
  if (!initial.length && !stale(await readSnapshot(file), initial)) return;
  await withStateLock(file, async () => {
    const state = await readState(file);
    const rows = legacy(state);
    const links = rowLinks(state);
    if (rows.length) {
      // The file parsed, so each of its references resolves here.
      const current = new Map<string, string>();
      for (const { remoteSpec: ref } of fleet.roles.values())
        if (ref) current.set(remoteTarget(ref), ref);
      for (const row of rows)
        row.remoteSpec = current.get(row.remoteSpec!) ?? inlineRef(row.remoteSpec!);
      await saveState(file, state);
    }
    const snapshot = await readSnapshot(file);
    if (snapshot && stale(snapshot, links)) {
      const { restored, known } = plan(snapshot, links);
      const doc = await secretFreeDocument(restored, known);
      await writePrivateFile(snapshotPath(file), YAML.stringify(doc));
    }
  });
}
export function reconcile(
  row: FleetRecord | undefined,
  agents: LiveAgent[],
  now = Date.now(),
): { status: RoleStatus; row?: FleetRecord; stream?: boolean } {
  if (!row) return { status: "offline" };
  // Legacy serves return the launcher PID before the child registers. Use a
  // bounded launch window once, then pin the exact child PID and start time.
  const firstRegistration = row.launchAckAt !== undefined && row.starting;
  const sameCwd = (cwd: string) =>
    row.remoteSpec
      ? cwd === row.cwd ||
        (firstRegistration && /^\/(tmp|var)\//.test(row.cwd) && cwd === "/private" + row.cwd)
      : localFleetCwd(row.cwd) === localFleetCwd(cwd);
  const live = agents.find((a) =>
    row.agentId
      ? a.agent_id === row.agentId
      : row.pid !== undefined &&
        (a.pid === row.pid || (firstRegistration && a.wrapper_pid === row.pid)) &&
        a.started_at !== undefined &&
        (firstRegistration
          ? a.started_at >= row.startedAt - 1000 && a.started_at <= row.launchAckAt! + 60_000
          : a.started_at === row.startedAt) &&
        a.cli === row.cli &&
        sameCwd(a.cwd),
  );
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
