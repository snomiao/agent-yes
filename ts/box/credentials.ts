/**
 * Host credentials for `ay box`: read-only on the host, stripped, staged.
 *
 * - Read: a file (`~/.claude/.credentials.json`, `~/.codex/auth.json`) or, on
 *   macOS, the login Keychain item claude keeps its login in (`security
 *   find-generic-password -w`, which only reads). Box never writes either.
 * - Strip: the box copy carries only the short-lived access token, so nothing
 *   inside can rotate the host's login server-side.
 * - Stage: a 0700 dir per run under `$AGENT_YES_HOME/box/runs/`, mounted
 *   read-only. Re-copies are atomic renames INSIDE that mounted dir (a single-
 *   file bind mount would keep pointing at the replaced inode).
 * - Watch: the host stays the only refresher. When the host login changes, the
 *   stripped copy is refreshed; when it nears expiry, the CLI's own cheap auth
 *   command runs on the host to make it refresh.
 *
 * Nothing here prints or logs a token.
 */
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { type BoxCliSpec, hostUser } from "./clis.ts";
import type { CredentialSource } from "./prefs.ts";
import { ownCwd, ownEnv } from "../ownEnv.ts";

const execFileP = promisify(execFile);

export function describeSource(src: CredentialSource): string {
  if (src.kind === "file") return src.path.replace(os.homedir(), "~");
  if (src.kind === "keychain")
    return `macOS Keychain "${src.service}"${src.account ? ` (account ${src.account})` : ""}`;
  return "none";
}

/** Read the raw credential. Returns null when it does not exist. Never logs the value. */
export async function readCredential(src: CredentialSource): Promise<string | null> {
  if (src.kind === "none") return null;
  if (src.kind === "file") {
    try {
      return readFileSync(src.path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }
  if (process.platform !== "darwin") return null;
  const args = [
    "find-generic-password",
    "-s",
    src.service,
    ...(src.account ? ["-a", src.account] : []),
    "-w",
  ];
  try {
    const { stdout } = await execFileP("/usr/bin/security", args, {
      env: ownEnv(),
      timeout: 30_000,
      maxBuffer: 1 << 20,
    });
    const v = stdout.replace(/\n$/, "");
    return v || null;
  } catch {
    return null;
  }
}

/**
 * A cheap change marker that does not read the secret: file mtime+size, or the
 * Keychain item's modification date (`security find-generic-password` without
 * `-w` prints only attributes).
 */
export async function credentialStamp(src: CredentialSource): Promise<string | null> {
  if (src.kind === "file") {
    try {
      const st = statSync(src.path);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return null;
    }
  }
  if (src.kind === "keychain" && process.platform === "darwin") {
    const args = [
      "find-generic-password",
      "-s",
      src.service,
      ...(src.account ? ["-a", src.account] : []),
    ];
    try {
      const { stdout } = await execFileP("/usr/bin/security", args, {
        env: ownEnv(),
        timeout: 30_000,
      });
      return /"mdat"<timedate>=\S+\s+"([^"]*)"/.exec(stdout)?.[1] ?? "present";
    } catch {
      return null;
    }
  }
  return null;
}

/** First candidate that currently holds a usable credential. */
export async function detectCredentialSource(spec: BoxCliSpec): Promise<CredentialSource | null> {
  for (const c of spec.hostCredentialCandidates(process.platform, os.homedir(), hostUser())) {
    const raw = await readCredential(c);
    if (!raw) continue;
    try {
      spec.strip(raw);
      return c;
    } catch {
      /* present but unusable — try the next */
    }
  }
  return null;
}

/** Write `body` to `dir/name` atomically (temp + rename in the same dir), mode 0600. */
export function atomicWrite(dir: string, name: string, body: string): void {
  const tmp = path.join(dir, `.${name}.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmp, body, { mode: 0o600 });
  renameSync(tmp, path.join(dir, name));
}

/** Read + strip + write the box copy. Returns the stripped copy's expiry (if any). */
export async function stageCredential(
  spec: BoxCliSpec,
  src: CredentialSource,
  credsDir: string,
): Promise<{ expiresAt?: number }> {
  const raw = await readCredential(src);
  if (!raw) throw new Error(`${spec.name}: no host login found at ${describeSource(src)}`);
  const stripped = spec.strip(raw);
  const dir = path.join(credsDir, spec.name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  atomicWrite(dir, spec.credFile, stripped);
  return { expiresAt: spec.expiresAt(raw) };
}

export interface WatcherOptions {
  spec: BoxCliSpec;
  src: CredentialSource;
  credsDir: string;
  refreshCommand: string[];
  /** Environment for the host refresh command (box shims stripped from PATH). */
  env: NodeJS.ProcessEnv;
  intervalMs?: number;
  /** Refresh on the host when the access token expires within this window. */
  refreshWindowMs?: number;
  log: (msg: string) => void;
  /** Called after the box copy was replaced with a newer host login. */
  onRestaged?: () => void;
}

/** Decide whether the host should be asked to refresh now. Pure — unit-tested. */
export function shouldRefresh(
  expiresAt: number | undefined,
  now: number,
  windowMs: number,
  lastAttempt: number,
  minGapMs: number,
): boolean {
  if (expiresAt === undefined) return false;
  if (now - lastAttempt < minGapMs) return false;
  return expiresAt - now <= windowMs;
}

/**
 * Poll the host login; re-stage on change; trigger a host refresh near expiry.
 * Returns a stop function. Errors are reported (without secrets) and retried.
 */
export function watchCredential(o: WatcherOptions): () => void {
  const interval = o.intervalMs ?? 30_000;
  const windowMs = o.refreshWindowMs ?? 10 * 60_000;
  let stamp: string | null = null;
  let expiresAt: number | undefined;
  let lastAttempt = 0;
  let warned = false;
  let busy = false;
  let stopped = false;
  void credentialStamp(o.src).then((s) => (stamp = s));
  void readCredential(o.src).then((raw) => (expiresAt = raw ? o.spec.expiresAt(raw) : undefined));
  const tick = async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      const now = Date.now();
      if (
        shouldRefresh(expiresAt, now, windowMs, lastAttempt, 5 * 60_000) &&
        o.refreshCommand.length
      ) {
        lastAttempt = now;
        const [cmd, ...args] = o.refreshCommand;
        // Not in the clone: the CLI would go by settings that the agent can write.
        const cwd = ownCwd();
        await execFileP(cmd!, args, { cwd, env: o.env, timeout: 120_000 }).catch(() => undefined);
      }
      const s = await credentialStamp(o.src);
      if (s && s !== stamp) {
        const r = await stageCredential(o.spec, o.src, o.credsDir);
        stamp = s;
        expiresAt = r.expiresAt;
        warned = false;
        o.log(`ay box: host ${o.spec.name} login changed; box copy refreshed`);
        o.onRestaged?.();
      } else if (
        !warned &&
        expiresAt !== undefined &&
        expiresAt - Date.now() < 2 * 60_000 &&
        lastAttempt
      ) {
        warned = true;
        o.log(
          `ay box: host ${o.spec.name} login expires soon and did not refresh; run \`${o.spec.binary}\` on the host to log in again`,
        );
      }
    } catch (e) {
      o.log(`ay box: credential watcher: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), interval);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
