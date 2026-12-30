/**
 * One boxed agent run: the process the ay runner sees as the agent CLI.
 *
 * `ay box <cli> …` puts a shim named `<cli>` first on PATH and hands off to the
 * normal `ay <cli> …` launch, so the runner (pid index, logs, `ay ls/tail/
 * status/send/notify`, auto-yes, restarts) drives the boxed CLI exactly like a
 * local one. The shim runs `box-exec.js run <cli> <args>`, which lands here:
 *
 *   staged, stripped credentials → network per run → container → wait →
 *   remove container, network and staging dir.
 *
 * Cleanup runs once whichever way the run ends: normal exit, a signal, or —
 * via a detached janitor — even a SIGKILL of this process.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BOX_LABEL, type ContainerBackend } from "./backend.ts";
import { spawn as spawnChild } from "node:child_process";
import { type BoxCliSpec, boxCliSpec } from "./clis.ts";
import {
  describeSource,
  detectCredentialSource,
  stageCredential,
  watchCredential,
} from "./credentials.ts";
import { createBackend } from "./dockerBackend.ts";
import { entrypointScript } from "./entrypoint.ts";
import { parseAllowHost } from "./firewall.ts";
import { ensureBoxImage } from "./image.ts";
import {
  janitorScript,
  newRunId,
  shouldRestartForAuth,
  pidAlive,
  planRun,
  prepareRunDir,
  runLabels,
  runsDir,
  SHIM_ENV,
  stripShimFromPath,
} from "./plan.ts";
import { type BoxPrefs, type CredentialSource, loadPrefs } from "./prefs.ts";
import {
  BOX_GIT_ENV,
  type BoxRecord,
  forkMounts,
  handBack,
  handBackSummary,
  holderOf,
  indexedAgentPid,
  isClone,
  readRecord,
  RUN_ENV,
  takeAway,
  updateRecord,
} from "./fork.ts";
import { ResumeHintRewriter } from "./forkPlan.ts";
import type { RunSpec } from "./backend.ts";
import { ownEnv, ownSearchPath } from "../ownEnv.ts";

export interface ResolvedCli {
  spec: BoxCliSpec;
  credential: CredentialSource;
  refreshCommand: string[];
}

/** Resolve the CLI's spec + credential source from prefs (detecting when unset). */
export async function resolveCli(prefs: BoxPrefs, cli: string): Promise<ResolvedCli> {
  const spec = boxCliSpec(cli);
  if (!spec) throw new Error(`box does not support ${cli} yet (supported: claude, codex)`);
  const p = prefs.clis[cli];
  if (p && !p.enabled)
    throw new Error(`${cli} is disabled in box prefs (ay box config set clis.${cli}.enabled true)`);
  let credential = p?.credential;
  if (!credential) {
    const found = await detectCredentialSource(spec);
    if (!found)
      throw new Error(
        `no host login found for ${cli} (looked at: ${spec
          .hostCredentialCandidates(process.platform, os.homedir(), os.userInfo().username)
          .map(describeSource)
          .join(", ")}). Log in on the host first.`,
      );
    credential = found;
  }
  return { spec, credential, refreshCommand: p?.refreshCommand ?? spec.refreshCommand };
}

/** Run one boxed CLI to completion (the shim's entry). Returns its exit code. */
export async function execBoxed(cli: string, args: string[]): Promise<number> {
  const log = (m: string) => process.stderr.write(`${m}\n`);
  const run = readRecord(process.env[RUN_ENV] ?? "");
  if (!run) throw new Error("this run has no record; start it with `ay box`");
  const work = workPlan(run);
  // The run's owner is the ay runner that spawned this shim: in a detached
  // launch the launching process exits at once, and gc must not take a live
  // run for a dead one.
  const runner = process.ppid;
  const record =
    updateRecord(run.id, (r) => {
      delete r.prunable; // after an earlier CLI, of this runner or of another one
      if (runner <= 1 || !pidAlive(runner)) return;
      const before = r.ownerPid;
      r.ownerPid = runner;
      r.runners = [...new Set([...(r.runners ?? [before]), runner])];
    }) ?? run;
  const shimDir = process.env[SHIM_ENV];
  // For the CLI on the host that refreshes the user's login: not at an address
  // that a .env file here gives.
  const hostEnv = ownEnv();
  hostEnv.PATH = stripShimFromPath(ownSearchPath(), shimDir);
  delete hostEnv[SHIM_ENV];
  const { prefs } = loadPrefs();
  const resolved = await resolveCli(prefs, cli);
  const backend = createBackend(prefs);
  const health = await backend.health();
  if (!health.ok)
    throw new Error(`container engine not usable: ${health.error} — run \`ay box doctor\``);
  const enabledSpecs = Object.entries(prefs.clis)
    .filter(([, v]) => v.enabled)
    .map(([k]) => boxCliSpec(k))
    .filter((s): s is BoxCliSpec => !!s);
  if (!enabledSpecs.some((s) => s.name === cli)) enabledSpecs.push(resolved.spec);
  const { tag } = await ensureBoxImage(backend, prefs.image, enabledSpecs, log);

  const startedAt = Date.now();
  const runId = newRunId();
  const runDir = path.join(runsDir(), runId);
  const name = `ay-box-${runId}`;
  let stopWatcher: (() => void) | undefined;
  let restaged = false;
  let cleaning: Promise<void> | undefined;
  let handingBack: Promise<void> | undefined;
  const cleanup = () =>
    (cleaning ??= (async () => {
      stopWatcher?.();
      await backend.removeContainer(name).catch(() => undefined);
      await backend.removeNetwork(name).catch(() => undefined);
      rmSync(runDir, { recursive: true, force: true });
    })());
  // Fork runs: bring the work back once the agent has stopped, however it stopped.
  const finish = () =>
    (handingBack ??= (async () => {
      await cleanup();
      if (record.mode === "fork") await handBackAndReport(backend, tag, record, log, startedAt);
    })());
  const onSignal = (sig: NodeJS.Signals) =>
    void finish().finally(() => process.exit(128 + (os.constants.signals[sig] ?? 1)));
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, onSignal);
  try {
    prepareRunDir(
      runDir,
      entrypointScript({ allow: prefs.allowHosts.map(parseAllowHost), clis: [resolved.spec] }),
    );
    // Janitor first: from here on, nothing this run creates can outlive it.
    spawn(
      "/bin/sh",
      ["-c", janitorScript(process.pid, backend.releaseCommands(name, name), runDir)],
      {
        detached: true,
        stdio: "ignore",
        env: backend.env ?? ownEnv(),
      },
    ).unref();
    await stageCredential(resolved.spec, resolved.credential, path.join(runDir, "creds"));
    stopWatcher = watchCredential({
      spec: resolved.spec,
      src: resolved.credential,
      credsDir: path.join(runDir, "creds"),
      refreshCommand: resolved.refreshCommand,
      env: hostEnv,
      log,
      onRestaged: () => (restaged = true),
    });
    const spec = planRun({
      prefs,
      spec: resolved.spec,
      args,
      cwd: record.launchCwd,
      runId,
      image: tag,
      runDir,
      tty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      hostPid: process.pid,
      platform: process.platform,
      uid: process.getuid?.(),
      gid: process.getgid?.(),
      term: process.env.TERM,
      ...work,
    });
    const rewriter = new ResumeHintRewriter({
      command: (c) => `ay box${record.mode !== prefs.mode ? ` --${record.mode}` : ""} ${c}`,
      onSession: (_c, sid) => {
        updateRecord(record.id, (r) => {
          if (!r.sessions.includes(sid)) r.sessions.push(sid);
        });
      },
    });
    await backend.createNetwork(spec.network, runLabels(runId, process.pid));
    for (let attempt = 0; ; attempt++) {
      restaged = false;
      const code = await runAttached(backend, spec, rewriter, log);
      if (!shouldRestartForAuth(resolved.spec.rereadsCredential, code, restaged, attempt))
        return code;
      log(
        `ay box: ${cli} exited ${code} after the host login changed; restarting it once with the new login`,
      );
      await backend.removeContainer(spec.name).catch(() => undefined);
    }
  } finally {
    await finish();
  }
}

/**
 * /work for this run: a fork's clone (start in /work/<rel>), or the folder itself
 * (--rw / --ro). By its record alone. The runner starts the CLI again when it
 * has ended, and where that happens can be another folder than at the launch.
 */
export function workPlan(record: BoxRecord): {
  workMounts: RunSpec["mounts"];
  workdir: string;
  stateKey: string;
  env: Record<string, string>;
} {
  const fork = record.mode === "fork";
  const folder = fork ? record.clone : record.launchCwd;
  // The runner's log can have made a deleted one again, with nothing else in it.
  const sign = folder && path.join(folder, fork ? ".git" : "");
  if (
    !sign ||
    !statSync(sign, { throwIfNoEntry: false })?.isDirectory() ||
    (fork && isClone(record) === false)
  )
    throw new Error(`the folder of run ${record.id} is not there any more: ${folder}`);
  return {
    workMounts: fork
      ? forkMounts(record)
      : [{ src: folder, dst: "/work", readOnly: record.mode === "ro" }],
    workdir: path.posix.join("/work", ...record.rel.split(path.sep).filter(Boolean)),
    stateKey: record.stateKey,
    env: BOX_GIT_ENV,
  };
}

/** Hand a fork run, as it was at the start, back and print the summary (and prune the clone when asked). */
async function handBackAndReport(
  backend: ContainerBackend,
  image: string,
  started: BoxRecord,
  log: (m: string) => void,
  sinceMs: number,
): Promise<void> {
  const { id, ownerPid } = started;
  const r = readRecord(id);
  if (!r) return;
  const h = await handBack(backend, image, r, { sinceMs }).catch((e: unknown) => ({
    ok: false as const,
    error: e instanceof Error ? e.message : String(e),
  }));
  const after = readRecord(id) ?? r;
  const pruned = h.ok && !!after.pruneOnExit && (await pruneAfterOwner(started));
  const { readGlobalPids } = await import("../globalPidIndex.ts");
  const indexed = new Set((await readGlobalPids().catch(() => [])).map((x) => x.pid));
  log(`\n${handBackSummary(after, h, pruned, indexedAgentPid(indexed, process.pid, ownerPid))}`);
}

/**
 * Prune a handed-back clone without losing the ay session log inside it. The
 * runner that owns this shim is still alive and writes its final log there
 * when it exits, so a detached `box-exec --prune-after` waits for it, then
 * moves the logs out (`preserveRunLogs`) and removes the clone. With the
 * owner already gone, that happens here. Returns false, and leaves it, if the run
 * has another owner by now, or something else is where its clone was.
 */
export async function pruneAfterOwner(r: BoxRecord): Promise<boolean> {
  const owner = r.ownerPid;
  const now = readRecord(r.id);
  if (!now?.clone || now.ownerPid !== owner || !isClone(now)) return false;
  updateRecord(r.id, (x) => (x.prunable = true));
  if (owner && owner !== process.pid && pidAlive(owner)) {
    const { boxExecEntry } = await import("./launch.ts");
    spawn(process.execPath, [boxExecEntry(), "--prune-after", r.id, String(owner)], {
      cwd: "/", // ts/box/outside.ts
      detached: true,
      stdio: "ignore",
      env: ownEnv(),
    }).unref();
    return true;
  }
  await finishPrune(r.id);
  return true;
}

/** Move a run's logs out of its clone, then remove the clone. Idempotent. */
export async function finishPrune(id: string): Promise<void> {
  // By now it can go on, with this runner or another one, or something else can be there.
  const isFree = (r: BoxRecord) => r.ownerPid === process.pid || !holderOf(r);
  await takeAway(id, (r) => !!r.prunable && isFree(r));
}

/** `box-exec --prune-after <id> <pid>`: wait (up to 30 min) for pid to exit, then prune. */
export async function pruneAfter(id: string, pid: number, maxWaitMs = 30 * 60_000): Promise<void> {
  const until = Date.now() + maxWaitMs;
  while (pidAlive(pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 500));
  if (pidAlive(pid)) return; // still running: leave it to `ay box gc`
  await finishPrune(id);
}

/**
 * Run the container attached. Under a terminal, docker gets a PTY of our own
 * (so the CLI still sees a real terminal, with resizes forwarded) and its
 * output passes through the resume-hint rewriter; otherwise stdout is piped
 * through it.
 */
async function runAttached(
  backend: ContainerBackend,
  spec: RunSpec,
  rewriter: ResumeHintRewriter,
  log: (m: string) => void,
): Promise<number> {
  const { file, args, env } = backend.attachedCommand(spec);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const emit = (s: string) => {
    if (s) process.stdout.write(s);
  };
  const onOut = (d: string) => {
    emit(rewriter.push(d));
    clearTimeout(timer);
    if (rewriter.holding) timer = setTimeout(() => emit(rewriter.flush()), 40);
  };
  if (spec.tty && process.stdin.isTTY && process.stdout.isTTY) {
    const { default: pty } = await import("../pty.ts");
    const p = pty.spawn(file, args, {
      name: env.TERM || "xterm-256color",
      cols: process.stdout.columns || 80,
      rows: process.stdout.rows || 24,
      cwd: process.cwd(),
      env: env as Record<string, string>,
    });
    const stdin = process.stdin;
    stdin.setRawMode?.(true);
    stdin.setEncoding("utf8");
    const onIn = (d: string) => p.write(d);
    stdin.on("data", onIn);
    stdin.resume();
    const onResize = () => {
      try {
        p.resize(process.stdout.columns || 80, process.stdout.rows || 24);
      } catch {
        /* exited */
      }
    };
    process.stdout.on("resize", onResize);
    process.on("SIGWINCH", onResize);
    p.onData(onOut);
    const code = await new Promise<number>((resolve) =>
      p.onExit(({ exitCode, signal }) => resolve(exitCode ?? (signal ? 128 + Number(signal) : 1))),
    );
    // Let the last output land before flushing what the rewriter holds.
    await new Promise((r) => setTimeout(r, 50));
    clearTimeout(timer);
    emit(rewriter.flush());
    stdin.off("data", onIn);
    process.stdout.off("resize", onResize);
    process.off("SIGWINCH", onResize);
    stdin.setRawMode?.(false);
    stdin.pause();
    return code;
  }
  const child = spawnChild(file, args, { env, stdio: ["inherit", "pipe", "inherit"] });
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", onOut);
  return await new Promise<number>((resolve) => {
    child.on("error", (e) => {
      log(`ay box: ${e.message}`);
      resolve(127);
    });
    child.on("close", (code, sig) => {
      clearTimeout(timer);
      emit(rewriter.flush());
      resolve(code ?? 128 + (sig ? (os.constants.signals[sig] ?? 1) : 1));
    });
  });
}

/** Remove leftovers of runs whose owner process is gone. Returns what was removed. */
export async function gcBox(backend: ContainerBackend): Promise<string[]> {
  const removed: string[] = [];
  for (const r of await backend.listOwned()) {
    if (r.labels[BOX_LABEL] !== "run") continue;
    if (pidAlive(Number(r.labels[`${BOX_LABEL}.pid`]))) continue;
    if (r.kind === "container") await backend.removeContainer(r.name);
    else await backend.removeNetwork(r.name);
    removed.push(`${r.kind} ${r.name}`);
  }
  const dir = runsDir();
  if (existsSync(dir)) {
    for (const id of readdirSync(dir)) {
      const p = path.join(dir, id);
      let pid = 0;
      try {
        pid = Number(readFileSync(path.join(p, "owner.pid"), "utf8"));
      } catch {
        /* no owner file: stale */
      }
      if (pidAlive(pid)) continue;
      rmSync(p, { recursive: true, force: true });
      removed.push(`staging ${id}`);
    }
  }
  return removed;
}

/** The box image tag for helper runs (builds it if needed). */
async function helperImage(backend: ContainerBackend, prefs: BoxPrefs): Promise<string> {
  const specs = Object.entries(prefs.clis)
    .filter(([, v]) => v.enabled)
    .map(([k]) => boxCliSpec(k))
    .filter((s): s is BoxCliSpec => !!s);
  return (await ensureBoxImage(backend, prefs.image, specs, () => undefined)).tag;
}

/**
 * `ay box gc` / `ay prune --worktrees`: container/staging leftovers, then fork
 * runs whose owner died before handing back (hand them back now), then kept
 * clones whose work is already on their branch.
 */
export async function gcBoxFull(
  prefs: BoxPrefs,
  opts: { leftovers?: boolean } = {},
): Promise<string[]> {
  const out: string[] = [];
  const backend = createBackend(prefs);
  const healthy = (await backend.health()).ok;
  if (healthy && opts.leftovers !== false)
    out.push(...(await gcBox(backend)).map((r) => `removed ${r}`));
  const { abandonedRuns, listRecords, pruneClones } = await import("./fork.ts");
  const pending = abandonedRuns();
  let image: string | null = null;
  if (
    healthy &&
    pending.length + listRecords().filter((r) => r.mode === "fork" && r.clone && !r.pruned).length
  ) {
    image = await helperImage(backend, prefs).catch(() => null);
  }
  for (const r of pending) {
    if (!image) break;
    const h = await handBack(backend, image, r).catch((e: unknown) => ({
      ok: false as const,
      error: e instanceof Error ? e.message : String(e),
    }));
    out.push(
      h.ok
        ? `handed back ${r.id} → ${"landed" in h && h.landed ? h.landed : (r.branch ?? "patch")}`
        : `could not hand back ${r.id}: ${h.error}`,
    );
  }
  const { assertWorktreeIdle } = await import("../managedWorktree.ts");
  const isBusy = (dir: string) =>
    assertWorktreeIdle(dir).then(
      () => false,
      () => true,
    );
  out.push(
    ...(await pruneClones(healthy ? backend : null, image, isBusy)).map((l) =>
      l.startsWith("kept") ? l : `removed ${l}`,
    ),
  );
  return out;
}
