/**
 * One boxed agent run: the process the ay runner sees as the agent CLI.
 *
 * `ay box <cli> …` puts a shim named `<cli>` first on PATH and hands off to the
 * normal `ay <cli> …` launch, so the runner (pid index, logs, `ay ls/tail/
 * status/send/notify`, auto-yes, restarts) drives the boxed CLI exactly like a
 * local one. The shim runs `box-exec.js <cli> <args>`, which lands here:
 *
 *   staged, stripped credentials → network per run → container → wait →
 *   remove container, network and staging dir.
 *
 * Cleanup runs once whichever way the run ends: normal exit, a signal, or —
 * via a detached janitor — even a SIGKILL of this process.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BOX_LABEL, type ContainerBackend } from "./backend.ts";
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
  const shimDir = process.env[SHIM_ENV];
  const hostEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: stripShimFromPath(process.env.PATH, shimDir),
  };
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

  const runId = newRunId();
  const runDir = path.join(runsDir(), runId);
  const name = `ay-box-${runId}`;
  let stopWatcher: (() => void) | undefined;
  let restaged = false;
  let cleaning: Promise<void> | undefined;
  const cleanup = () =>
    (cleaning ??= (async () => {
      stopWatcher?.();
      await backend.removeContainer(name).catch(() => undefined);
      await backend.removeNetwork(name).catch(() => undefined);
      rmSync(runDir, { recursive: true, force: true });
    })());
  const onSignal = (sig: NodeJS.Signals) =>
    void cleanup().finally(() => process.exit(128 + (os.constants.signals[sig] ?? 1)));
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
        env: backend.env ?? process.env,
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
      cwd: process.cwd(),
      runId,
      image: tag,
      runDir,
      tty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      hostPid: process.pid,
      platform: process.platform,
      uid: process.getuid?.(),
      gid: process.getgid?.(),
      term: process.env.TERM,
    });
    await backend.createNetwork(spec.network, runLabels(runId, process.pid));
    for (let attempt = 0; ; attempt++) {
      restaged = false;
      const child = backend.run(spec);
      const code = await new Promise<number>((resolve) => {
        child.on("error", (e) => {
          log(`ay box: ${e.message}`);
          resolve(127);
        });
        child.on("exit", (code, sig) =>
          resolve(code ?? 128 + (sig ? (os.constants.signals[sig] ?? 1) : 1)),
        );
      });
      if (!shouldRestartForAuth(resolved.spec.rereadsCredential, code, restaged, attempt))
        return code;
      log(
        `ay box: ${cli} exited ${code} after the host login changed; restarting it once with the new login`,
      );
      await backend.removeContainer(spec.name).catch(() => undefined);
    }
  } finally {
    await cleanup();
  }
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
