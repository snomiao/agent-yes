import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";
import YAML from "yaml";
import z from "zod";
import {
  alias,
  expandEnv,
  hostLabel,
  hostRefs,
  inlineRef,
  referenceHosts,
  remoteTarget,
  remoteTemplate,
  saveRemoteRefs,
  templateRef,
} from "./fleetRemote.ts";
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
  /** A secret-free reference to the destination (see fleetRemote.ts), never a link with a credential. */
  remoteSpec?: string;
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
  hosts?: Record<string, { remote?: unknown } | null>;
  agents?: Record<string, { host?: unknown; prompt?: unknown } | null>;
};

export function parseFleet(source: string, file: string, overrides?: FleetOverrides) {
  const doc = schema.parse(
    YAML.parse(source, (_key, value) => (typeof value === "string" ? expandEnv(value) : value)),
  );
  // The document as written, so `${NAME}` references survive into what is stored.
  const raw = YAML.parse(source) as RawDoc;
  const fleetPath = path.resolve(file);
  const dir = path.dirname(fleetPath);
  const roles = new Map<string, FleetRole>();
  const promptFiles = new Map<string, string>();
  for (const [name, spec] of Object.entries(doc.agents)) {
    let rawHost = spec.host === undefined ? raw.defaults?.host : raw.agents?.[name]?.host;
    if (overrides?.name === name) {
      if (overrides.host !== undefined) spec.host = rawHost = host.parse(overrides.host);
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
    const entry = Object.hasOwn(doc.hosts, hostName) ? doc.hosts[hostName]?.remote : undefined;
    const target = hostName === "local" ? undefined : (entry ?? hostName);
    // Store the reference that produced the destination: its `${NAME}` template,
    // the alias as written, or the saved alias for an inline link.
    const remoteSpec =
      target &&
      (remoteTemplate(entry === undefined ? rawHost : raw.hosts?.[hostName]?.remote) ??
        (alias.test(target) ? target : inlineRef(target)));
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
      promptFiles.set(name, content);
    }
    roles.set(name, {
      ...spec,
      name,
      host: hostLabel(hostName),
      remoteSpec,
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
  return { doc, raw, promptFiles, fleetPath, dir, roles, parents, order, sharedCwdGroups: groups };
}

/**
 * The parsed document as a standalone file for a stdin start. Paths stay
 * resolved, each string that still equals the expansion of its `${NAME}`
 * template is written as the template, and every inline secret-bearing host
 * is replaced by its saved alias. The aliases are saved before this returns.
 */
export async function fleetSnapshot(fleet: Fleet) {
  const keep = (value: unknown, raw: unknown): unknown => {
    if (typeof value === "string") {
      const template = templateRef(raw);
      return template !== undefined && expandEnv(template) === value ? template : value;
    }
    if (!value || typeof value !== "object") return value;
    const at = (key: string | number) => (raw as Record<string | number, unknown> | null)?.[key];
    return Array.isArray(value)
      ? value.map((v, i) => keep(v, at(i)))
      : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, keep(v, at(k))]));
  };
  const doc = keep(fleet.doc, fleet.raw) as Fleet["doc"];
  // An inline prompt merged with its prompt_file keeps its own template.
  for (const [name, content] of fleet.promptFiles) {
    const template = templateRef(fleet.raw.agents?.[name]?.prompt);
    if (template !== undefined) doc.agents[name]!.prompt = [template, content].join("\n");
  }
  referenceHosts(doc);
  await saveRemoteRefs(hostRefs(doc));
  return doc;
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
    // Check what the reference stands for: an expanded template, or an inline link not yet saved.
    const spec = role.remoteSpec && remoteTarget(role.remoteSpec);
    if (!spec || !alias.test(spec)) continue;
    const [name, member] = spec.split(":");
    if (member === self)
      throw new Error(`${role.name}: ${spec} addresses this machine; use host: local`);
    if (!remotes.has(name!)) throw new Error(`${role.name}: undefined host ${spec}`);
  }
}
