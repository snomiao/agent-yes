import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { readFileSync } from "node:fs";
import { lock } from "proper-lockfile";
import {
  PROVIDERS,
  providerScope,
  readUsage,
  usageDir,
  type UsageProvider,
  type UsageSnapshot,
} from "./usageStore.ts";

export interface PacePolicy {
  mode: "adaptive" | "manual" | "off";
  minIntervalMs: number;
  staleMs: number;
}
export const DEFAULT_PACE: PacePolicy = {
  mode: "off",
  minIntervalMs: 0,
  staleMs: 300_000,
};
export function usageRetryAllowed(
  cwd: string,
  cli: string,
  sinceInputMs: number,
  now = Date.now(),
): boolean {
  if (!usageProvider(cli)) return true;
  try {
    const state = JSON.parse(readFileSync(path.join(usageDir(cwd), `runtime-${cli}.json`), "utf8"));
    if (!Number.isFinite(state.validUntil) || state.validUntil <= now) return true;
    return state.notBefore <= now && sinceInputMs >= state.minIntervalMs;
  } catch {
    return true;
  }
}

/**
 * Active runtime usage-pacing hold for `cli` in `cwd`, if any.
 * Read-only and best-effort: returns null when pacing is inactive, expired,
 * unsupported for `cli`, or unreadable.
 */
export function readActiveUsagePace(
  cwd: string,
  cli: string,
  now = Date.now(),
): { waitMs: number; notBefore: number } | null {
  if (!cwd || !usageProvider(cli)) return null;
  try {
    const state = JSON.parse(readFileSync(path.join(usageDir(cwd), `runtime-${cli}.json`), "utf8"));
    if (
      !Number.isFinite(state?.validUntil) ||
      state.validUntil <= now ||
      !Number.isFinite(state?.notBefore) ||
      state.notBefore <= now
    ) {
      return null;
    }
    return { waitMs: state.notBefore - now, notBefore: state.notBefore };
  } catch {
    return null;
  }
}
export function usageProvider(cli: string): UsageProvider | null {
  return PROVIDERS.includes(cli as UsageProvider) ? (cli as UsageProvider) : null;
}
export function validatePolicy(input: unknown): PacePolicy {
  const value = input as Partial<PacePolicy> | null;
  if (
    !value ||
    !["adaptive", "manual", "off"].includes(value.mode ?? "") ||
    !Number.isSafeInteger(value.minIntervalMs) ||
    value.minIntervalMs! < 0 ||
    value.minIntervalMs! > 86_400_000 ||
    !Number.isSafeInteger(value.staleMs) ||
    value.staleMs! < 1000 ||
    value.staleMs! > 86_400_000
  )
    throw new Error("Invalid usage pacing policy");
  return value as PacePolicy;
}
export async function readPacePolicy(cwd: string): Promise<PacePolicy> {
  try {
    return validatePolicy(
      JSON.parse(await readFile(path.join(usageDir(cwd), "policy.json"), "utf8")),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...DEFAULT_PACE };
    throw error;
  }
}
export async function setPacePolicy(cwd: string, policy: PacePolicy): Promise<void> {
  validatePolicy(policy);
  const dir = usageDir(cwd);
  await mkdir(dir, { recursive: true });
  const temp = path.join(dir, `policy.${process.pid}.tmp`);
  await writeFile(temp, JSON.stringify(policy, null, 2) + "\n");
  await rename(temp, path.join(dir, "policy.json"));
}

/** Session tokens are never treated as account quota. Latest window wins. */
export function paceDecision(
  policy: PacePolicy,
  snapshots: UsageSnapshot[],
  now: number,
  lastAt: number,
): { waitMs: number; reason: string } {
  if (policy.mode === "off") return { waitMs: 0, reason: "pacing disabled" };
  let interval = policy.minIntervalMs,
    notBefore = 0,
    reason = "configured minimum interval";
  if (policy.mode === "adaptive") {
    const windows = new Map<string, UsageSnapshot["quotas"][number]>();
    for (const snapshot of snapshots)
      for (const window of snapshot.quotas) {
        if (
          !Number.isFinite(window.observedAt) ||
          window.observedAt > now + 30_000 ||
          now - window.observedAt > policy.staleMs ||
          !Number.isFinite(window.usedPercent) ||
          window.usedPercent < 0 ||
          window.usedPercent > 100
        )
          continue;
        if (
          window.resetsAt !== null &&
          (!Number.isFinite(window.resetsAt) || window.resetsAt <= now)
        )
          continue;
        if ((windows.get(window.name)?.observedAt ?? -1) < window.observedAt)
          windows.set(window.name, window);
      }
    for (const window of windows.values()) {
      const used = window.usedPercent;
      const delay = used >= 95 ? 60_000 : used >= 90 ? 30_000 : used >= 80 ? 5_000 : 0;
      if (delay > interval) {
        interval = delay;
        reason = `${window.name}: ${used.toFixed(1)}% used`;
      }
      if (used >= 100) {
        // Fresh evidence can hold until reset. It becomes unknown when stale;
        // an old snapshot must never permanently stop a workspace.
        notBefore = Math.max(
          notBefore,
          Math.min(
            window.resetsAt ?? window.observedAt + 60_000,
            window.observedAt + policy.staleMs + 1,
          ),
        );
        reason = `${window.name}: quota exhausted`;
      }
    }
  }
  return {
    waitMs: Math.max(0, notBefore - now, lastAt + interval - now),
    reason,
  };
}

/** Small, expiring bridge for native retry loops; no provider credentials. */
export async function publishUsagePace(cwd: string): Promise<void> {
  const policy = await readPacePolicy(cwd),
    all = await readUsage(cwd),
    now = Date.now();
  const dir = usageDir(cwd);
  const dirExists = await stat(dir).then(
    () => true,
    () => false,
  );
  if (!dirExists && all.length === 0 && policy.minIntervalMs === 0) return;
  await mkdir(dir, { recursive: true });
  for (const provider of PROVIDERS) {
    const scope = await providerScope(provider);
    const snapshots = all.filter((s) => s.provider === provider && s.scope === scope);
    const decision = paceDecision(policy, snapshots, now, 0);
    // Remove exhausted windows only for calculating the interval: their reset
    // deadline is independently represented by notBefore.
    const interval = paceDecision(
      policy,
      snapshots.map((s) => ({
        ...s,
        quotas: s.quotas.map((q) => ({
          ...q,
          usedPercent: Math.min(q.usedPercent, 99.99),
        })),
      })),
      now,
      now,
    ).waitMs;
    const target = path.join(usageDir(cwd), `runtime-${provider}.json`),
      tmp = `${target}.${process.pid}.tmp`;
    await writeFile(
      tmp,
      JSON.stringify({
        validUntil: now + 65_000,
        notBefore: now + decision.waitMs,
        minIntervalMs: interval,
      }) + "\n",
    );
    await rename(tmp, target);
  }
}

/** Atomically admit one start/send across all agents using this provider here. */
export async function claimUsagePace(
  cwd: string,
  cli: string,
  now = Date.now(),
): Promise<{ waitMs: number; reason: string }> {
  const provider = usageProvider(cli);
  if (!provider) return { waitMs: 0, reason: "provider not monitored" };
  const dir = usageDir(cwd);
  const dirExists = await stat(dir).then(
    () => true,
    () => false,
  );
  if (!dirExists) return { waitMs: 0, reason: "no pacing active" };
  const scope = await providerScope(provider);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `pace-${provider}-${scope}.json`);
  const release = await lock(file, {
    realpath: false,
    retries: { retries: 5, minTimeout: 20 },
  });
  try {
    const policy = await readPacePolicy(cwd);
    let lastAt = 0;
    try {
      const v = JSON.parse(await readFile(file, "utf8"));
      if (Number.isFinite(v.lastAt)) lastAt = Math.min(now, v.lastAt);
    } catch {}
    const snapshots = (await readUsage(cwd)).filter(
      (s) => s.provider === provider && s.scope === scope,
    );
    const decision = paceDecision(policy, snapshots, now, lastAt);
    if (!decision.waitMs && policy.mode !== "off") {
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify({ lastAt: now }) + "\n");
      await rename(tmp, file);
    }
    return decision;
  } finally {
    await release();
  }
}

export async function waitForUsagePace(
  cwd: string,
  cli: string,
  alive?: () => boolean,
): Promise<void> {
  if (!usageProvider(cli)) return;
  if (alive && !alive()) throw new Error("Target exited while waiting for usage pacing");
  const policy = await readPacePolicy(cwd).catch(() => DEFAULT_PACE);
  if (policy.mode === "off") return;
  let reported = false;
  for (;;) {
    if (alive && !alive()) throw new Error("Target exited while waiting for usage pacing");
    const result = await claimUsagePace(cwd, cli);
    if (!result.waitMs) return;
    if (!reported) {
      console.error(`[agent-yes] usage pace: ${result.reason}; delaying new work`);
      reported = true;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(result.waitMs, 1000)));
  }
}
