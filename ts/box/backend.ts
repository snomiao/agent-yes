/**
 * Container backend seam for `ay box`.
 *
 * Everything box needs from a container engine goes through `ContainerBackend`,
 * so another engine (podman, Apple `container`, …) or a remote one (a remote
 * DOCKER_HOST / ssh context, a cloud runner) can be added as one more class.
 * `health()` and `capacity()` exist so a scheduler can later pick the least
 * loaded backend per run, with per-backend concurrency limits.
 *
 * The only implementation today drives the user's own `docker` CLI in its
 * CURRENT context (OrbStack, Docker Desktop, colima, a remote DOCKER_HOST, or
 * podman's docker-compatible CLI). It never installs an engine and never
 * switches the context.
 */
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface BackendHealth {
  ok: boolean;
  /** Engine as reported (e.g. "OrbStack", "Docker Desktop", "Docker Engine - Community"). */
  engine?: string;
  context?: string;
  serverVersion?: string;
  serverOs?: string;
  /** Human notes: quirks found and worked around. */
  notes: string[];
  error?: string;
}

export interface BackendCapacity {
  cpus?: number;
  memBytes?: number;
  /** Box containers this backend is running right now. */
  runningBoxes: number;
  /** Concurrency cap for a future scheduler; undefined = no cap. */
  maxConcurrent?: number;
}

export interface MountSpec {
  src: string;
  dst: string;
  readOnly: boolean;
}

export interface RunSpec {
  name: string;
  image: string;
  network: string;
  /** Host bind mounts. A remote backend must ship these instead (see `local`). */
  mounts: MountSpec[];
  volumes: { name: string; dst: string }[];
  env: Record<string, string>;
  labels: Record<string, string>;
  workdir: string;
  entrypoint?: string;
  cmd: string[];
  capAdd: string[];
  tty: boolean;
  interactive: boolean;
  limits: { cpus?: string; memory?: string; pids?: number };
  /** `--add-host` entries, e.g. `host.docker.internal:host-gateway`. */
  addHosts?: string[];
}

export interface OwnedResource {
  kind: "container" | "network";
  name: string;
  labels: Record<string, string>;
}

export interface ContainerBackend {
  readonly name: string;
  /**
   * True when host paths can be bind-mounted. A remote backend is false: the
   * working folder and staged credentials must be shipped, not mounted.
   * TODO(remote): sync /work and the creds dir to the remote side, and sync
   * results back.
   */
  readonly local: boolean;
  /** Environment for running the engine's own CLI (e.g. the janitor). */
  readonly env?: NodeJS.ProcessEnv;
  health(): Promise<BackendHealth>;
  capacity(): Promise<BackendCapacity>;
  imageId(ref: string): Promise<string | null>;
  /** The image's configured USER ("" when unset). */
  imageUser(ref: string): Promise<string>;
  pullImage(ref: string): Promise<void>;
  buildImage(tag: string, dockerfile: string, labels: Record<string, string>): Promise<void>;
  createNetwork(name: string, labels: Record<string, string>): Promise<void>;
  removeNetwork(name: string): Promise<void>;
  /** Start attached, stdio inherited. */
  run(spec: RunSpec): ChildProcess;
  /** The command line `run` would start, for running it under a PTY of our own. */
  attachedCommand(spec: RunSpec): { file: string; args: string[]; env: NodeJS.ProcessEnv };
  /** Run to completion and capture output (probes). */
  runCapture(
    spec: RunSpec,
    timeoutMs?: number,
  ): Promise<{ code: number; stdout: string; stderr: string }>;
  startDetached(spec: RunSpec): Promise<void>;
  containerIp(name: string, network: string): Promise<string | null>;
  removeContainer(name: string): Promise<void>;
  listOwned(): Promise<OwnedResource[]>;
  /**
   * argv lists that remove a run's container and network. Run by a detached
   * janitor after the owner process dies, so a SIGKILLed run still cleans up.
   */
  releaseCommands(container: string, network: string): string[][];
}

export const BOX_LABEL = "dev.agent-yes.box";

/** Directories that ship `docker-credential-*` helpers but are often missing from PATH. */
export function credentialHelperDirs(home = os.homedir()): string[] {
  return [
    path.join(home, ".orbstack", "bin"),
    "/Applications/OrbStack.app/Contents/MacOS/xbin",
    "/Applications/Docker.app/Contents/Resources/bin",
    path.join(home, ".docker", "bin"),
    "/usr/local/bin",
    "/opt/homebrew/bin",
  ];
}

function onPath(bin: string, pathVar: string): boolean {
  return pathVar.split(path.delimiter).some((d) => d && existsSync(path.join(d, bin)));
}

/**
 * The docker CLI's config names a credential helper (`credsStore`) that must be
 * on PATH, or every pull fails with "docker-credential-… not found" — common
 * when the engine's app dir is not on PATH. Find it and APPEND its dir to the
 * PATH box gives docker. Pure apart from fs reads; returns the PATH to use.
 */
export function dockerPathFix(
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
): { path: string; note?: string } {
  const pathVar = env.PATH ?? "";
  const cfgDir = env.DOCKER_CONFIG || path.join(home, ".docker");
  let helpers: string[] = [];
  try {
    const cfg = JSON.parse(readFileSync(path.join(cfgDir, "config.json"), "utf8")) as {
      credsStore?: string;
      credHelpers?: Record<string, string>;
    };
    helpers = [cfg.credsStore, ...Object.values(cfg.credHelpers ?? {})].filter(
      (h): h is string => typeof h === "string" && /^[\w.-]+$/.test(h),
    );
  } catch {
    return { path: pathVar };
  }
  let out = pathVar;
  const added: string[] = [];
  for (const h of new Set(helpers)) {
    const bin = `docker-credential-${h}`;
    if (onPath(bin, out)) continue;
    const dir = credentialHelperDirs(home).find((d) => existsSync(path.join(d, bin)));
    if (dir) {
      out = out ? `${out}${path.delimiter}${dir}` : dir;
      added.push(`${bin} (from ${dir.replace(home, "~")})`);
    }
  }
  return added.length
    ? { path: out, note: `credential helper not on PATH; using ${added.join(", ")}` }
    : { path: out };
}

/** docker run argv for a RunSpec (without the leading `docker`). Pure — unit-tested. */
export function dockerRunArgs(spec: RunSpec, mode: "attached" | "detached" | "capture"): string[] {
  const a = ["run", "--rm", "--name", spec.name, "--network", spec.network];
  if (mode === "detached") a.push("-d");
  if (spec.interactive && mode !== "detached") a.push("-i");
  if (spec.tty && mode === "attached") a.push("-t");
  a.push("--init", "--security-opt", "no-new-privileges");
  for (const c of spec.capAdd) a.push("--cap-add", c);
  if (spec.limits.cpus) a.push("--cpus", spec.limits.cpus);
  if (spec.limits.memory) a.push("--memory", spec.limits.memory);
  if (spec.limits.pids) a.push("--pids-limit", String(spec.limits.pids));
  for (const m of spec.mounts)
    a.push("--mount", `type=bind,src=${m.src},dst=${m.dst}${m.readOnly ? ",readonly" : ""}`);
  for (const v of spec.volumes) a.push("--mount", `type=volume,src=${v.name},dst=${v.dst}`);
  for (const [k, v] of Object.entries(spec.env)) a.push("-e", `${k}=${v}`);
  for (const [k, v] of Object.entries(spec.labels)) a.push("--label", `${k}=${v}`);
  for (const h of spec.addHosts ?? []) a.push("--add-host", h);
  a.push("-w", spec.workdir);
  if (spec.entrypoint) a.push("--entrypoint", spec.entrypoint);
  a.push(spec.image, ...spec.cmd);
  return a;
}
