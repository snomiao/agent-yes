/**
 * `ay box` preferences: one YAML file next to agent-yes's other machine-global
 * state (`$AGENT_YES_HOME/box.yaml`, default `~/.agent-yes/box.yaml`), so box
 * adds no new dotfolder in $HOME.
 *
 * The file records WHERE each CLI's host credential lives (a path or a Keychain
 * item name), never the credential itself.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { agentYesHome } from "../agentYesHome.ts";
import { parseAllowHost } from "./firewall.ts";

/** Where a CLI's host login lives. Read-only: box never writes it. */
export type CredentialSource =
  | { kind: "file"; path: string }
  | { kind: "keychain"; service: string; account?: string }
  | { kind: "none" };

export interface BoxCliPrefs {
  enabled: boolean;
  credential?: CredentialSource;
  /** Host command that makes the CLI refresh its own login (argv form). */
  refreshCommand?: string[];
}

/**
 * How the launch folder reaches the box at /work:
 * - fork: a private clone of the repo at HEAD (or a copy of a non-repo folder);
 *   results come back as a branch `ay/box/<id>` (or a patch). The default.
 * - rw: the real folder, read-write (edits land directly in your checkout).
 * - ro: the real folder, read-only (analysis-only runs).
 */
export type BoxMode = "fork" | "rw" | "ro";
export const BOX_MODES: readonly BoxMode[] = ["fork", "rw", "ro"];

export interface BoxPrefs {
  /** Backend name. Only "docker" (the user's own docker CLI, current context) exists today. */
  engine: "docker";
  /** Path to the docker CLI; empty = `docker` from PATH. */
  dockerPath?: string;
  /** Base image. The box image is derived from it locally (adds iptables + missing CLIs). */
  image: string;
  clis: Record<string, BoxCliPrefs>;
  /** Exceptions to the private-range block: `host`, `host:port`, `cidr`, `cidr:port`. */
  allowHosts: string[];
  /** Extra host paths mounted READ-ONLY: `/host/path` or `/host/path:/container/path`. */
  mounts: string[];
  /** Named package-cache volumes shared across runs (opt-in): npm, bun, pip, uv, go. */
  cacheVolumes: string[];
  limits: { cpus?: string; memory?: string; pids?: number };
  /** How /work is provided (see BoxMode). `--fork` / `--rw` / `--ro` override per run. */
  mode: BoxMode;
  /** fork mode: delete the private clone once its branch is fetched (`--prune-on-exit`). */
  pruneOnExit: boolean;
  /** A package-cache volume per repo (npm/bun/pip/uv/go), so fresh clones do not install cold. */
  repoCache: boolean;
  /** Largest non-repo folder `fork` mode copies, in MiB. */
  copyLimitMb: number;
}

export const DEFAULT_IMAGE = "snomiao/agent-yes:latest";

export const CACHE_VOLUMES: Record<string, { dir: string; env: Record<string, string> }> = {
  npm: { dir: "/var/cache/ay-box/npm", env: { npm_config_cache: "/var/cache/ay-box/npm" } },
  bun: { dir: "/var/cache/ay-box/bun", env: { BUN_INSTALL_CACHE_DIR: "/var/cache/ay-box/bun" } },
  pip: { dir: "/var/cache/ay-box/pip", env: { PIP_CACHE_DIR: "/var/cache/ay-box/pip" } },
  uv: { dir: "/var/cache/ay-box/uv", env: { UV_CACHE_DIR: "/var/cache/ay-box/uv" } },
  go: { dir: "/var/cache/ay-box/go", env: { GOMODCACHE: "/var/cache/ay-box/go" } },
};

export function defaultPrefs(): BoxPrefs {
  return {
    engine: "docker",
    image: DEFAULT_IMAGE,
    clis: { claude: { enabled: true }, codex: { enabled: true } },
    allowHosts: [],
    mounts: [],
    cacheVolumes: [],
    limits: {},
    mode: "fork",
    pruneOnExit: false,
    repoCache: true,
    copyLimitMb: 2048,
  };
}

export function boxPrefsPath(): string {
  return path.join(agentYesHome(), "box.yaml");
}

/** Root for per-run staging dirs and shims: `$AGENT_YES_HOME/box`. */
export function boxStateDir(): string {
  return path.join(agentYesHome(), "box");
}

const asStringArray = (v: unknown, field: string): string[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string"))
    throw new Error(`${field} must be a list of strings`);
  return v as string[];
};

function normalizeCredential(v: unknown, field: string): CredentialSource | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object") throw new Error(`${field} must be an object`);
  const o = v as Record<string, unknown>;
  if (o.kind === "file" && typeof o.path === "string" && o.path)
    return { kind: "file", path: o.path };
  if (o.kind === "keychain" && typeof o.service === "string" && o.service)
    return {
      kind: "keychain",
      service: o.service,
      ...(typeof o.account === "string" && o.account ? { account: o.account } : {}),
    };
  if (o.kind === "none") return { kind: "none" };
  throw new Error(
    `${field}: expected {kind: file, path} | {kind: keychain, service} | {kind: none}`,
  );
}

/** Validate a parsed prefs object, filling defaults. Throws a readable error on bad input. */
export function normalizePrefs(raw: unknown): BoxPrefs {
  const d = defaultPrefs();
  if (raw === undefined || raw === null) return d;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("box prefs must be a mapping");
  const r = raw as Record<string, unknown>;
  if (r.engine !== undefined && r.engine !== "docker")
    throw new Error(`engine: unsupported backend ${JSON.stringify(r.engine)} (only "docker")`);
  const out: BoxPrefs = { ...d, clis: { ...d.clis } };
  if (typeof r.dockerPath === "string" && r.dockerPath) out.dockerPath = r.dockerPath;
  if (r.image !== undefined) {
    if (typeof r.image !== "string" || !r.image.trim()) throw new Error("image must be a string");
    out.image = r.image.trim();
  }
  if (r.clis !== undefined) {
    if (typeof r.clis !== "object" || r.clis === null || Array.isArray(r.clis))
      throw new Error("clis must be a mapping");
    for (const [name, v] of Object.entries(r.clis as Record<string, unknown>)) {
      const c = (v ?? {}) as Record<string, unknown>;
      const entry: BoxCliPrefs = { enabled: c.enabled !== false };
      const cred = normalizeCredential(c.credential, `clis.${name}.credential`);
      if (cred) entry.credential = cred;
      if (c.refreshCommand !== undefined)
        entry.refreshCommand = asStringArray(c.refreshCommand, `clis.${name}.refreshCommand`);
      out.clis[name] = entry;
    }
  }
  out.allowHosts = asStringArray(r.allowHosts, "allowHosts");
  for (const h of out.allowHosts) parseAllowHost(h); // throws on a bad entry
  out.mounts = asStringArray(r.mounts, "mounts");
  for (const m of out.mounts) parseMount(m);
  out.cacheVolumes = asStringArray(r.cacheVolumes, "cacheVolumes");
  for (const c of out.cacheVolumes)
    if (!CACHE_VOLUMES[c])
      throw new Error(
        `cacheVolumes: unknown cache ${JSON.stringify(c)} (known: ${Object.keys(CACHE_VOLUMES).join(", ")})`,
      );
  if (r.limits !== undefined && r.limits !== null) {
    const l = r.limits as Record<string, unknown>;
    out.limits = {};
    if (l.cpus !== undefined) {
      const s = String(l.cpus);
      if (!/^\d+(\.\d+)?$/.test(s)) throw new Error("limits.cpus must be a number like 2 or 1.5");
      out.limits.cpus = s;
    }
    if (l.memory !== undefined) {
      const s = String(l.memory);
      if (!/^\d+[bkmg]?$/i.test(s)) throw new Error("limits.memory must look like 4g or 512m");
      out.limits.memory = s;
    }
    if (l.pids !== undefined) {
      const n = Number(l.pids);
      if (!Number.isInteger(n) || n <= 0) throw new Error("limits.pids must be a positive integer");
      out.limits.pids = n;
    }
  }
  // Migration: `sameFolder` (warn | worktree) predates `mode`. Both old values
  // meant "edit a folder on the host"; the fork default replaces the worktree
  // guard, so the key is dropped and the default mode applies.
  if (r.mode !== undefined) {
    if (!BOX_MODES.includes(r.mode as BoxMode))
      throw new Error(`mode must be one of ${BOX_MODES.join(", ")}`);
    out.mode = r.mode as BoxMode;
  }
  for (const k of ["pruneOnExit", "repoCache"] as const) {
    if (r[k] === undefined) continue;
    if (typeof r[k] !== "boolean") throw new Error(`${k} must be true or false`);
    out[k] = r[k] as boolean;
  }
  if (r.copyLimitMb !== undefined) {
    const n = Number(r.copyLimitMb);
    if (!Number.isInteger(n) || n <= 0) throw new Error("copyLimitMb must be a positive integer");
    out.copyLimitMb = n;
  }
  return out;
}

/** `src[:dst]`, both absolute. dst defaults to src. Rejects anything that is not a plain path. */
export function parseMount(spec: string): { src: string; dst: string } {
  const i = spec.indexOf(":", 1);
  const src = i < 0 ? spec : spec.slice(0, i);
  const dst = i < 0 ? spec : spec.slice(i + 1);
  if (!path.isAbsolute(src) || !path.posix.isAbsolute(dst) || dst.includes(":"))
    throw new Error(
      `mounts: ${JSON.stringify(spec)} must be /host/path or /host/path:/container/path`,
    );
  const reserved = ["/work", "/run/ay-box", "/var/lib/ay-box", "/var/cache/ay-box"];
  if (reserved.some((r) => dst === r || dst.startsWith(r + "/")))
    throw new Error(`mounts: ${dst} is reserved by ay box`);
  return { src, dst };
}

/** Keys an older prefs file may carry that `normalizePrefs` drops; reported by doctor/config. */
export function legacyPrefKeys(raw: unknown): string[] {
  if (!raw || typeof raw !== "object") return [];
  return ["sameFolder"].filter((k) => k in (raw as Record<string, unknown>));
}

export function loadPrefs(file = boxPrefsPath()): {
  prefs: BoxPrefs;
  exists: boolean;
  legacy: string[];
} {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT")
      return { prefs: defaultPrefs(), exists: false, legacy: [] };
    throw e;
  }
  try {
    const raw = parseYaml(text) as unknown;
    return { prefs: normalizePrefs(raw), exists: true, legacy: legacyPrefKeys(raw) };
  } catch (e) {
    throw new Error(`${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export function savePrefs(prefs: BoxPrefs, file = boxPrefsPath()): void {
  const normalized = normalizePrefs(prefs);
  mkdirSync(path.dirname(file), { recursive: true });
  const body =
    "# ay box preferences — see `ay box config` / docs/box.md.\n" +
    "# Records where credentials live; never contains a credential.\n" +
    stringifyYaml(normalized);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, body, { mode: 0o600 });
  renameSync(tmp, file);
}

/** Set one dotted key (`limits.cpus`, `image`, `clis.codex.enabled`, `allowHosts`) from a CLI string. */
export function setPrefKey(prefs: BoxPrefs, key: string, value: string): BoxPrefs {
  const raw = JSON.parse(JSON.stringify(prefs)) as Record<string, unknown>;
  const parts = key.split(".");
  let cur = raw;
  for (const p of parts.slice(0, -1)) {
    if (typeof cur[p] !== "object" || cur[p] === null) cur[p] = {};
    cur = cur[p] as Record<string, unknown>;
  }
  const last = parts[parts.length - 1]!;
  const listKeys = new Set(["allowHosts", "mounts", "cacheVolumes", "refreshCommand"]);
  let v: unknown = value;
  if (listKeys.has(last))
    v = value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  else if (value === "true" || value === "false") v = value === "true";
  else if (last === "copyLimitMb" && /^\d+$/.test(value)) v = Number(value);
  cur[last] = v;
  return normalizePrefs(raw);
}
