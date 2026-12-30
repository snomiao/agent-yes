/**
 * Pure parts of a box run: the container spec, names, staging layout and the
 * janitor script. No container engine is touched here (see run.ts).
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BOX_LABEL, type MountSpec, type RunSpec } from "./backend.ts";
import { type BoxCliSpec, boxedArgs, CREDS_ROOT, CTL_ROOT } from "./clis.ts";
import { type BoxPrefs, boxStateDir, CACHE_VOLUMES, parseMount } from "./prefs.ts";

export const SHIM_ENV = "AY_BOX_SHIM_DIR";

/** PATH without the box shim dir, so host-side helpers find the REAL CLI. */
export function stripShimFromPath(
  pathVar: string | undefined,
  shimDir: string | undefined,
): string {
  if (!pathVar) return "";
  if (!shimDir) return pathVar;
  return pathVar
    .split(path.delimiter)
    .filter((d) => d && path.resolve(d) !== path.resolve(shimDir))
    .join(path.delimiter);
}

export function newRunId(): string {
  return randomBytes(5).toString("hex");
}

/** `<name>-<hash>` for a repo key (a git common dir, or a plain folder). */
function keySuffix(key: string): string {
  const k = path.resolve(key);
  const h = createHash("sha256").update(k).digest("hex").slice(0, 12);
  const name = path.basename(k) === ".git" ? path.basename(path.dirname(k)) : path.basename(k);
  const base =
    name
      .toLowerCase()
      .replace(/\.git$/, "")
      .replace(/[^a-z0-9_.-]/g, "-")
      .slice(0, 24) || "root";
  return `${base}-${h}`;
}

/**
 * Per-repo state volume: every run of the same repo (any clone, worktree or
 * subdir) shares CLI state (sessions, settings), so `--continue` and
 * `--resume` work across fresh clones. `key` is the repo's git common dir, or
 * the folder for a non-repo.
 */
export function stateVolumeName(key: string): string {
  return `ay-box-state-${keySuffix(key)}`;
}

/** Per-repo package cache, so a fresh clone does not install cold. */
export function repoCacheVolumeName(key: string): string {
  return `ay-box-pkg-${keySuffix(key)}`;
}

export const REPO_CACHE_DIR = "/var/cache/ay-box/repo";
const REPO_CACHE_ENV: Record<string, string> = {
  npm_config_cache: `${REPO_CACHE_DIR}/npm`,
  BUN_INSTALL_CACHE_DIR: `${REPO_CACHE_DIR}/bun`,
  PIP_CACHE_DIR: `${REPO_CACHE_DIR}/pip`,
  UV_CACHE_DIR: `${REPO_CACHE_DIR}/uv`,
  GOMODCACHE: `${REPO_CACHE_DIR}/go`,
};

export interface PlanInput {
  prefs: BoxPrefs;
  spec: BoxCliSpec;
  args: string[];
  cwd: string;
  runId: string;
  image: string;
  runDir: string;
  tty: boolean;
  hostPid: number;
  platform: NodeJS.Platform;
  uid?: number;
  gid?: number;
  term?: string;
  /** What is mounted at /work (default: `cwd` read-write). A fork adds the borrowed object stores. */
  workMounts?: MountSpec[];
  /** Where the agent starts (default /work; a fork launched in a subdir: /work/<rel>). */
  workdir?: string;
  /** Repo key for the state volume and package cache (default: `cwd`). */
  stateKey?: string;
  /** Extra env (e.g. git safe.directory for a fork). */
  env?: Record<string, string>;
}

/** The container spec for a run. */
export function planRun(i: PlanInput): RunSpec {
  const mounts: MountSpec[] = [
    ...(i.workMounts ?? [{ src: i.cwd, dst: "/work", readOnly: false }]),
    { src: path.join(i.runDir, "creds"), dst: CREDS_ROOT, readOnly: true },
    { src: path.join(i.runDir, "ctl"), dst: CTL_ROOT, readOnly: true },
    ...i.prefs.mounts.map((m) => ({ ...parseMount(m), readOnly: true })),
  ];
  const env: Record<string, string> = {
    TERM: i.term || "xterm-256color",
    LANG: "C.UTF-8",
    AY_BOX: "1",
    ...i.env,
    ...i.spec.env,
  };
  const key = i.stateKey ?? i.cwd;
  if (i.prefs.repoCache) Object.assign(env, REPO_CACHE_ENV);
  // Shared caches the user opted into win over the per-repo one.
  for (const c of i.prefs.cacheVolumes) Object.assign(env, CACHE_VOLUMES[c]!.env);
  // Bind mounts on a Linux host keep numeric owners: run as the host user's uid.
  if (i.platform === "linux" && i.uid !== undefined && i.uid !== 0) {
    env.AY_BOX_UID = String(i.uid);
    if (i.gid !== undefined) env.AY_BOX_GID = String(i.gid);
  }
  return {
    name: `ay-box-${i.runId}`,
    image: i.image,
    network: `ay-box-${i.runId}`,
    mounts,
    volumes: [
      { name: stateVolumeName(key), dst: "/var/lib/ay-box/state" },
      ...(i.prefs.repoCache ? [{ name: repoCacheVolumeName(key), dst: REPO_CACHE_DIR }] : []),
      ...i.prefs.cacheVolumes.map((c) => ({
        name: `ay-box-cache-${c}`,
        dst: CACHE_VOLUMES[c]!.dir,
      })),
    ],
    env,
    labels: runLabels(i.runId, i.hostPid, i.spec.name),
    workdir: i.workdir ?? "/work",
    entrypoint: `${CTL_ROOT}/entrypoint.sh`,
    cmd: [i.spec.binary, ...boxedArgs(i.spec, i.args)],
    // Only for the entrypoint's root step; setpriv clears them before the agent runs.
    capAdd: ["NET_ADMIN", "NET_RAW"],
    tty: i.tty,
    interactive: true,
    limits: i.prefs.limits,
  };
}

export function runLabels(runId: string, hostPid: number, cli?: string): Record<string, string> {
  return {
    [BOX_LABEL]: "run",
    [`${BOX_LABEL}.run`]: runId,
    [`${BOX_LABEL}.pid`]: String(hostPid),
    ...(cli ? { [`${BOX_LABEL}.cli`]: cli } : {}),
  };
}

export function runsDir(): string {
  return path.join(boxStateDir(), "runs");
}

/** Write the per-run control files: entrypoint (0755) inside a 0700 run dir. */
export function prepareRunDir(runDir: string, entrypoint: string, ownerPid = process.pid): void {
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  chmodSync(runDir, 0o700);
  for (const d of ["creds", "ctl"])
    mkdirSync(path.join(runDir, d), { recursive: true, mode: 0o700 });
  const ep = path.join(runDir, "ctl", "entrypoint.sh");
  writeFileSync(`${ep}.tmp`, entrypoint, { mode: 0o755 });
  renameSync(`${ep}.tmp`, ep);
  writeFileSync(path.join(runDir, "owner.pid"), String(ownerPid));
}

export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * A detached janitor: waits until the owner process is gone (however it died,
 * SIGKILL included), then removes the run's container, network and staging dir.
 */
export function janitorScript(ownerPid: number, release: string[][], runDir: string): string {
  return [
    `while kill -0 ${ownerPid} 2>/dev/null; do sleep 2; done`,
    ...release.map((argv) => `${argv.map(shq).join(" ")} >/dev/null 2>&1`),
    `rm -rf ${shq(runDir)}`,
  ].join("\n");
}

/** Is the process that owns a run dir / container still alive? */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Restart once? Only for a CLI that reads its credential at start only, when
 * it failed AFTER the host login was re-staged, and not after a signal.
 */
export function shouldRestartForAuth(
  rereadsCredential: boolean,
  exitCode: number,
  restagedDuringRun: boolean,
  attempt: number,
): boolean {
  return (
    !rereadsCredential && restagedDuringRun && exitCode !== 0 && exitCode < 128 && attempt === 0
  );
}
