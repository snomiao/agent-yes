import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";
import YAML from "yaml";
import z from "zod";
import { alias, expandEnv, hostLabel, isHostRef, literalSecrets } from "./fleetRemote.ts";
import { readRemotes } from "./remotes.ts";
import { SUPPORTED_CLIS } from "./SUPPORTED_CLIS.ts";

import { efforts, spawnOptionArgs } from "./spawnOptions.ts";

export const fleetSlug = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/, "Expected a fleet slug");
const text = z.string().min(1);
export { hostLabel };
const host = text.refine((value) => {
  try {
    hostLabel(value);
    return true;
  } catch {
    return false;
  }
}, "Invalid host");
const mode = z.enum(["resident", "on-demand"]);
const agentSchema = z
  .object({
    cli: text.refine(
      (value) => SUPPORTED_CLIS.includes(value as (typeof SUPPORTED_CLIS)[number]),
      "Unknown CLI",
    ),
    model: text.optional(),
    advisor: text.optional(),
    effort: z.enum(efforts).optional(),
    args: z.array(z.string()).optional(),
    host: host.optional(),
    cwd: text.optional(),
    from: text.optional(),
    create: z.boolean().optional(),
    fork: z.object({ fromCwd: text, branch: text }).strict().optional(),
    worktree: z.enum(["auto", "shared"]).optional(),
    mode: mode.optional(),
    role: text.optional(),
    responsibility: text.optional(),
    routes: z.array(fleetSlug).default([]),
    reports_to: fleetSlug.optional(),
    spawns: z.array(fleetSlug).default([]),
    prompt: text.optional(),
    prompt_file: text.optional(),
    verify: text.optional(),
    yes: z.boolean().optional(),
  })
  .strict();
const schema = z
  .object({
    version: z.literal(1),
    fleet: fleetSlug,
    hosts: z
      .record(
        z.string().regex(alias),
        z.object({ remote: host.optional(), description: text.optional() }).strict(),
      )
      .default({}),
    defaults: z
      .object({
        host: host.default("local"),
        mode: mode.default("resident"),
        handoff: z.enum(["dual-track", "verbatim", "summary"]).default("dual-track"),
        shared_cwd: z.enum(["broadcast", "warn", "isolated"]).default("broadcast"),
        yes: z.boolean().default(false),
      })
      .strict()
      .default({}),
    channels: z
      .array(z.union([text, z.object({ name: text, description: text.optional() }).strict()]))
      .default([]),
    agents: z.record(fleetSlug, agentSchema),
  })
  .strict();
export type FleetAgentSpec = z.infer<typeof agentSchema>;
export type FleetRole = FleetAgentSpec & {
  name: string;
  cwd: string;
  host: string;
  /** The destination as parsed, credentials included. Never stored. */
  remoteSpec?: string;
  /** What the registry stores instead: the host as written, a `hosts:` key, alias or template. */
  hostKey?: string;
  /** The host is a link with its own secret written on the role itself; read it from the file again. */
  inlineHost?: true;
  mode: "resident" | "on-demand";
  yes: boolean;
};
export type Fleet = ReturnType<typeof parseFleet>;
export type FleetOverrides = { name: string; host?: string; cwd?: string; from?: string };

export function resolveFleetPath(dir: string, value: string) {
  return path.resolve(
    dir,
    value.replace(/^~(?=$|[/\\])/, () => homedir()),
  );
}

/** An absolute workspace path belongs to the destination's filesystem. */
export function resolveFleetCwd(dir: string, value: string, remote?: string) {
  if (remote) {
    if (/^(?:[a-z]:[/\\]|\\\\)/i.test(value)) return path.win32.normalize(value);
    if (path.posix.isAbsolute(value)) return path.posix.normalize(value);
  }
  const resolved = resolveFleetPath(dir, value);
  return remote ? resolved : localFleetCwd(resolved);
}

export function localFleetCwd(cwd: string) {
  if (/^(?:from|fork)\(/.test(cwd)) return cwd;
  try {
    return realpathSync(cwd);
  } catch {
    return path.resolve(cwd);
  }
}

export function sharedCwdGroups(
  roles: Iterable<Pick<FleetRole, "name" | "host" | "cwd" | "remoteSpec">>,
) {
  const groups = new Map<string, { host: string; cwd: string; roles: string[] }>();
  for (const r of roles) {
    const cwd = r.remoteSpec ? r.cwd : localFleetCwd(r.cwd);
    const key = JSON.stringify([r.remoteSpec ?? r.host, cwd]);
    const group = groups.get(key) ?? { host: r.host, cwd, roles: [] };
    group.roles.push(r.name);
    groups.set(key, group);
  }
  return [...groups.values()].filter((g) => g.roles.length > 1);
}

type RawDoc = {
  defaults?: { host?: unknown };
  agents?: Record<
    string,
    { host?: unknown; cwd?: unknown; prompt_file?: unknown; fork?: { fromCwd?: unknown } }
  >;
};

export function parseFleet(source: string, file: string, overrides?: FleetOverrides) {
  const doc = schema.parse(
    YAML.parse(source, (_key, value) => (typeof value === "string" ? expandEnv(value) : value)),
  );
  // The document as written, with its `${NAME}` references unexpanded.
  const raw = YAML.parse(source) as RawDoc;
  const fleetPath = path.resolve(file);
  const dir = path.dirname(fleetPath);
  const roles = new Map<string, FleetRole>();
  for (const [name, spec] of Object.entries(doc.agents)) {
    let written = spec.host === undefined ? raw.defaults?.host : raw.agents?.[name]?.host;
    if (overrides?.name === name) {
      if (overrides.host !== undefined) {
        // An override appears in no file, so the registry could only keep it by copying it.
        if (!isHostRef(overrides.host))
          throw new Error(
            "--host names a link with its own credential; save it with `ay remote add <alias> <link>` and pass the alias",
          );
        spec.host = written = host.parse(overrides.host);
      }
      if (overrides.cwd !== undefined) {
        spec.cwd = overrides.cwd;
        delete spec.from;
        delete spec.fork;
      }
      if (overrides.from !== undefined) {
        spec.from = overrides.from;
        delete spec.fork;
      }
    }
    const hostName = spec.host ?? doc.defaults.host;
    const remoteSpec =
      hostName === "local"
        ? undefined
        : ((Object.hasOwn(doc.hosts, hostName) ? doc.hosts[hostName]?.remote : undefined) ??
          hostName);
    if (["bash", "cmd", "powershell"].includes(spec.cli))
      throw new Error(`${name}: a raw shell executes the fleet briefing as commands`);
    if (remoteSpec) spawnOptionArgs(spec.cli, spec);
    else if (spec.effort) spawnOptionArgs(spec.cli, { effort: spec.effort });
    const base = resolveFleetCwd(dir, spec.cwd ?? ".", remoteSpec);
    if (spec.worktree === "auto" && !spec.from && !spec.fork)
      spec.fork = { fromCwd: base, branch: `fleet/${doc.fleet}/${name}` };
    if (spec.fork && spec.from) throw new Error(`${name}: choose either fork or from`);
    if (spec.fork) spec.fork.fromCwd = resolveFleetCwd(dir, spec.fork.fromCwd, remoteSpec);
    // Provisioned paths are assigned by the destination host. Compare their
    // sources until spawn returns the actual working directory.
    const cwd = spec.fork
      ? `fork(${spec.fork.fromCwd}@${spec.fork.branch})`
      : spec.from
        ? `from(${spec.from})`
        : base;
    if (spec.prompt_file) {
      const promptPath = resolveFleetPath(dir, spec.prompt_file);
      let content: string;
      try {
        content = readFileSync(promptPath, "utf8");
      } catch {
        throw new Error(`${name}: cannot read prompt_file ${promptPath}`);
      }
      spec.prompt = [spec.prompt, content].filter(Boolean).join("\n");
      spec.prompt_file = undefined;
    }
    // The registry keeps the host as written when that holds no credential.
    // Otherwise it reads the role's host from this file again when needed.
    const reference = !remoteSpec
      ? {}
      : typeof written === "string" && isHostRef(written)
        ? { hostKey: written }
        : { inlineHost: true as const };
    roles.set(name, {
      ...spec,
      name,
      host: hostLabel(hostName),
      remoteSpec,
      ...reference,
      cwd,
      mode: spec.mode ?? doc.defaults.mode,
      yes: spec.yes ?? doc.defaults.yes,
    });
    spec.cwd = base;
  }
  if (!roles.size) throw new Error("Declare at least one agent");
  if (overrides && !roles.has(overrides.name)) throw new Error(`Unknown role: ${overrides.name}`);
  const parents = new Map([...roles.keys()].map((name) => [name, new Set<string>()]));
  for (const r of roles.values()) {
    for (const ref of [...r.routes, ...r.spawns, ...(r.reports_to ? [r.reports_to] : [])]) {
      if (ref === r.name) throw new Error(`${r.name}: self-reference`);
      if (!roles.has(ref)) throw new Error(`${r.name}: unknown role ${ref}`);
    }
    if (r.reports_to) parents.get(r.name)!.add(r.reports_to);
    for (const child of r.spawns) parents.get(child)!.add(r.name);
  }
  const order: string[] = [];
  const visited = new Set<string>(),
    visiting = new Set<string>();
  function visit(name: string) {
    if (visited.has(name)) return;
    if (visiting.has(name)) throw new Error(`Leadership cycle at ${name}`);
    visiting.add(name);
    for (const parent of parents.get(name)!) visit(parent);
    visiting.delete(name);
    visited.add(name);
    order.push(name);
  }
  for (const name of roles.keys()) visit(name);
  const groups = sharedCwdGroups(roles.values());
  if (doc.defaults.shared_cwd === "isolated" && groups.length)
    throw new Error(`Isolated workspaces required: ${groups[0]!.roles.join(", ")} share a cwd`);
  return { doc, raw, fleetPath, dir, roles, parents, order, sharedCwdGroups: groups };
}

/**
 * Where the document holds a credential written literally, as YAML paths
 * (`hosts.room-b.remote`), which a stdin start refuses to save.
 */
export function fleetCredentials(fleet: Fleet) {
  const found: string[] = [];
  const walk = (value: unknown, at: string[]) => {
    if (typeof value === "string") {
      if (literalSecrets(value).length) found.push(at.join("."));
    } else if (value && typeof value === "object")
      for (const [key, child] of Object.entries(value)) walk(child, [...at, key]);
  };
  walk(fleet.raw, []);
  return found;
}

const resolvedPath = (value: string) =>
  path.isAbsolute(value) ||
  path.win32.isAbsolute(value) ||
  /^~(?=$|[/\\])/.test(value) ||
  value.includes("${");

/**
 * The document as written for a stdin start, `${NAME}` references unexpanded.
 * Only relative paths change: the copy lives in the registry directory, so they
 * are made absolute against the directory the input was read in.
 */
export function stdinSnapshot(fleet: Fleet) {
  const doc = structuredClone(fleet.raw);
  const absolute = (value: unknown) =>
    typeof value === "string" && !resolvedPath(value) ? path.resolve(fleet.dir, value) : value;
  // The schema has checked the shape: every agent is a mapping, and so is a fork.
  for (const agent of Object.values(doc.agents!)) {
    agent.cwd = agent.cwd === undefined ? fleet.dir : absolute(agent.cwd);
    if (agent.prompt_file !== undefined) agent.prompt_file = absolute(agent.prompt_file);
    if (agent.fork) agent.fork.fromCwd = absolute(agent.fork.fromCwd);
  }
  return YAML.stringify(doc);
}

export function loadFleet(file?: string, overrides?: FleetOverrides) {
  const selected =
    file ?? (existsSync("fleet.yaml") || !existsSync(".fleet.yaml") ? "fleet.yaml" : ".fleet.yaml");
  const stdin = selected === "-";
  const filename = resolveFleetPath(process.cwd(), stdin ? "fleet.yaml" : selected);
  const source = readFileSync(stdin ? 0 : filename, "utf8");
  return parseFleet(source, filename, overrides);
}

/** Check destination names without opening a bridge or contacting any host. */
export async function validateFleetHosts(fleet: Fleet) {
  const remotes = await readRemotes();
  const self = process.env.AY_NAME?.trim() || hostname();
  for (const role of fleet.roles.values()) {
    const spec = role.remoteSpec;
    if (!spec || !alias.test(spec)) continue;
    const [name, member] = spec.split(":");
    if (member === self)
      throw new Error(`${role.name}: ${spec} addresses this machine; use host: local`);
    if (!remotes.has(name!)) throw new Error(`${role.name}: undefined host ${spec}`);
  }
}
