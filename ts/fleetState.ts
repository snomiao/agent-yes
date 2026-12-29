import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { lock } from "proper-lockfile";
import YAML from "yaml";
import z from "zod";
import { agentYesHome } from "./agentYesHome.ts";
import {
  expandEnv,
  hostLabel,
  isHostRef,
  literalSecrets,
  maskSecrets,
  strings,
} from "./fleetRemote.ts";
import { fleetSlug, localFleetCwd, parseFleet, type Fleet, type FleetRole } from "./fleetSchema.ts";

const laneState = z.object({
  held: z.boolean().optional(),
  failures: z.number().int().nonnegative().optional(),
  due: z.number().optional(),
  // Remember the wrapper too when a transport registers its child.
  wrapper: z.number().int().positive().optional(),
  birth: z.number().optional(),
  receipts: z
    .array(
      z.object({
        key: z.string(),
        body: z.string(),
        at: z.number(),
        result: z.string(),
      }),
    )
    .max(64)
    .optional(),
});
export type LaneState = z.infer<typeof laneState>;

const record = z.object({
  lane: laneState.optional(),
  role: fleetSlug,
  // A display label for the destination, never a credential.
  host: z.string(),
  // Where a remote role runs, without its credential: the host as written in
  // `file` (a `hosts:` key, alias or `${NAME}` template), or `inlineHost` when
  // the role's own host is a link with a secret, read from `file` again.
  hostKey: z.string().optional(),
  inlineHost: z.literal(true).optional(),
  file: z.string().optional(),
  // The destination's label (`room:<id>`, a host name, or an alias), never a
  // credential. A re-read that names another destination is refused.
  destination: z.string().optional(),
  // A registry from an older release stored the destination itself; migrateRegistry rewrites it.
  remoteSpec: z.string().optional(),
  // Set when a migrated row's destination couldn't be recovered.
  lost: z.string().optional(),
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
export type FleetRecord = z.infer<typeof record> & {
  /** In memory only: why `remoteSpec` couldn't be resolved for a remote row. */
  unresolved?: string;
};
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
/** A row as stored: never its resolved destination. */
export function persisted({ remoteSpec: _spec, unresolved: _why, ...row }: FleetRecord) {
  if (row.hostKey !== undefined && !isHostRef(row.hostKey))
    throw new Error("Refusing to store a remote credential in fleet state");
  return row;
}
export async function saveState(file: string, state: FleetState) {
  const rows = Object.fromEntries([...state].map(([name, row]) => [name, persisted(row)]));
  return writePrivateFile(file, JSON.stringify(rows, null, 2) + "\n");
}

/** The stdin snapshot that sits next to a registry. */
export function snapshotPath(file: string) {
  return file.replace(/\.json$/, ".yaml");
}

/**
 * Fill in each remote row's destination by reading its fleet file again, with
 * `${NAME}` expanded now. A row that can't be resolved keeps the reason, and
 * is reported `unknown` rather than looked up anywhere.
 */
export function resolveDestinations(state: FleetState, fleet: Fleet) {
  const fleets = new Map<string, Fleet | Error>([[fleet.fleetPath, fleet]]);
  const load = (file: string) => {
    if (!fleets.has(file)) {
      try {
        fleets.set(file, parseFleet(readFileSync(file, "utf8"), file));
      } catch (error) {
        const gone = (error as NodeJS.ErrnoException).code === "ENOENT";
        fleets.set(file, gone ? new Error(`Fleet file ${file} is gone`) : (error as Error));
      }
    }
    return fleets.get(file)!;
  };
  const again = (row: FleetRecord, why: string) =>
    `${why}; run \`ay fleet up\` again after \`ay fleet forget ${row.role}\``;
  for (const row of state.values()) {
    if (row.lost) row.unresolved = again(row, row.lost);
    if (row.lost || (row.hostKey === undefined && !row.inlineHost)) continue;
    const source = load(row.file ?? fleet.fleetPath);
    try {
      if (source instanceof Error) throw source;
      let spec: string | undefined;
      if (row.inlineHost) {
        const role = source.roles.get(row.role);
        spec = role?.inlineHost ? role.remoteSpec : undefined;
      } else {
        const key = expandEnv(row.hostKey!);
        spec =
          (Object.hasOwn(source.doc.hosts, key) ? source.doc.hosts[key]?.remote : undefined) ?? key;
      }
      // An edit that points the role somewhere else would strand the running agent.
      if (!spec || hostLabel(spec) !== (row.destination ?? hostLabel(spec)))
        throw new Error(`${source.fleetPath} no longer names this role's host`);
      row.remoteSpec = spec;
    } catch (error) {
      row.unresolved = again(row, (error as Error).message);
    }
  }
}

/**
 * Rewrite a registry, and the stdin snapshot next to it, that an older release
 * wrote with remote credentials in them. A row whose link the current fleet
 * still uses takes that role's host as written; one stored as an alias keeps
 * it. Any other row is marked lost, and the snapshot's credentials are
 * masked. Both files are replaced atomically.
 */
export async function migrateRegistry(
  file: string,
  fleet: Fleet,
  input: { stdin: boolean; saving: boolean },
) {
  const snapshotFile = path.resolve(snapshotPath(file));
  const readSnapshot = async () => {
    try {
      return YAML.parse(await readFile(snapshotFile, "utf8")) as unknown;
    } catch {
      return undefined;
    }
  };
  const legacy = (state: FleetState) =>
    [...state.values()].filter((row) => row.remoteSpec !== undefined);
  const linked = (doc: unknown) => [...new Set(strings(doc).flatMap(literalSecrets))];
  if (!legacy(await readState(file)).length && !linked(await readSnapshot()).length) return;
  await withStateLock(file, async () => {
    const state = await readState(file);
    const rows = legacy(state);
    const snapshot = await readSnapshot();
    // Every credential to keep out of the snapshot: those its links carry and the old rows'.
    const leaked = [...linked(snapshot), ...rows.flatMap((row) => literalSecrets(row.remoteSpec!))];
    // Rows may name the fleet's file, unless that is the old snapshot about to be masked.
    // A stdin start that saves its input replaces the snapshot, so it can be named.
    const fromSnapshot = !input.stdin && fleet.fleetPath === snapshotFile;
    const bindable = (input.stdin ? input.saving : true) && !(fromSnapshot && leaked.length);
    const roles = [...fleet.roles.values()];
    for (const row of rows) {
      const spec = row.remoteSpec!;
      row.destination = hostLabel(spec);
      const own = fleet.roles.get(row.role);
      const peer =
        own?.remoteSpec === spec ? own : roles.find((r) => r.hostKey && r.remoteSpec === spec);
      if (bindable && peer)
        Object.assign(row, {
          hostKey: peer.hostKey,
          inlineHost: peer.inlineHost,
          file: fleet.fleetPath,
        });
      else if (isHostRef(spec))
        Object.assign(row, { hostKey: spec, file: bindable ? fleet.fleetPath : undefined });
      else row.lost = `The registry no longer knows where ${row.role} runs`;
      delete row.remoteSpec;
    }
    if (rows.length) await saveState(file, state);
    const exposed = leaked.filter((secret) => strings(snapshot).some((s) => s.includes(secret)));
    if (exposed.length)
      await writePrivateFile(snapshotFile, YAML.stringify(maskSecrets(snapshot, exposed)));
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
export function newRecord(r: FleetRole, file?: string): FleetRecord {
  return {
    role: r.name,
    host: r.host,
    remoteSpec: r.remoteSpec,
    hostKey: r.hostKey,
    inlineHost: r.inlineHost,
    file: r.remoteSpec ? file : undefined,
    destination: r.remoteSpec ? hostLabel(r.remoteSpec) : undefined,
    cli: r.cli,
    cwd: r.cwd,
    mode: r.mode,
    startedAt: Date.now(),
    starting: true,
  };
}
