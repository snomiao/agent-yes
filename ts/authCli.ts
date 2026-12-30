import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { agentYesHome } from "./agentYesHome.ts";
import { openInBrowser } from "./openBrowser.ts";
import { ownFetch } from "./ownFetch.ts";

export const OFFICIAL_AUTH_URL = "https://agent-yes.com";

export const DEFAULT_LOCAL_CANDIDATES = [
  "https://agent-yes.localhost",
  "http://localhost:7432",
  // The local web console (`ay serve` / share) origin.
  "http://localhost:7778",
  "http://localhost:3000",
  "http://localhost:3001",
  "http://localhost:8787",
] as const;

/** POSIX single-quote a URL so `$`, backticks and parentheses stay literal when pasted. */
function shellQuoteUrl(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface AuthState {
  url: string;
  token?: string;
  tokenSavedAt?: string;
  updatedAt?: string;
}

export interface LocalDeployment {
  url: string;
  label: string;
}

export function authFilePath(home = agentYesHome()): string {
  return path.join(home, "auth.json");
}

const EXPLICIT_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/;
const BARE_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):(?!\d+(?:\/|$))/;
// Reject whitespace, control characters, and shell metacharacters (including
// Windows `cmd /c start` specials `& | ^ < > % " ' \` \ ; !`) at the URL boundary.
const UNSAFE_URL_CHARS_RE = /[\s&|^<>%"'`\\;!]/;

function hasUnsafeUrlChars(value: string): boolean {
  if (UNSAFE_URL_CHARS_RE.test(value)) return true;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Deployment URL cannot be empty");
  if (hasUnsafeUrlChars(trimmed)) {
    throw new Error("Deployment URL contains unsupported or unsafe characters");
  }
  const schemeMatch = EXPLICIT_SCHEME_RE.exec(trimmed);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!;
    const rest = schemeMatch[2]!;
    if (!/^https?$/i.test(scheme)) {
      throw new Error(
        `Unsupported URL scheme '${scheme}://': only http:// and https:// are supported`,
      );
    }
    if (!rest.replace(/^\/+/, "")) {
      throw new Error("Deployment URL is missing a hostname");
    }
  } else {
    const bareScheme = BARE_SCHEME_RE.exec(trimmed);
    if (bareScheme) {
      const scheme = bareScheme[1]!;
      if (/^https?$/i.test(scheme)) {
        throw new Error("Deployment URL is missing a hostname");
      }
      throw new Error(
        `Unsupported URL scheme '${scheme}:': only http:// and https:// are supported`,
      );
    }
  }
  const withScheme = schemeMatch ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported URL scheme '${parsed.protocol}': only http:// and https:// are supported`,
    );
  }
  if (!parsed.hostname) {
    throw new Error("Deployment URL is missing a hostname");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("Deployment URL must not include a query string or fragment");
  }
  const normalized = parsed.origin + parsed.pathname.replace(/\/+$/, "");
  if (hasUnsafeUrlChars(normalized)) {
    throw new Error("Deployment URL contains unsupported or unsafe characters");
  }
  return normalized;
}

export function hasStoredToken(state: AuthState | null | undefined): boolean {
  return Boolean(state?.token);
}

export function readAuthState(home = agentYesHome()): AuthState | null {
  const file = authFilePath(home);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(
      `Cannot read auth state (${file}): ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(raw);
  } catch {
    throw new Error(`Cannot parse auth config at ${file}: invalid JSON`);
  }

  if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
    throw new Error(`Invalid auth state (${file}): expected a JSON object`);
  }
  const parsed = parsedRaw as Partial<AuthState> & { loggedInAt?: string };
  if (typeof parsed.url !== "string" || !parsed.url.trim()) {
    throw new Error(`Invalid auth state (${file}): missing or invalid "url"`);
  }
  const token = typeof parsed.token === "string" && parsed.token.trim() ? parsed.token : undefined;
  const rawSavedAt =
    typeof parsed.tokenSavedAt === "string"
      ? parsed.tokenSavedAt
      : typeof parsed.loggedInAt === "string"
        ? parsed.loggedInAt
        : undefined;
  const rawUpdatedAt = typeof parsed.updatedAt === "string" ? parsed.updatedAt : undefined;
  return {
    url: parsed.url,
    token,
    tokenSavedAt: token ? (rawSavedAt ?? rawUpdatedAt) : undefined,
    updatedAt: rawUpdatedAt ?? rawSavedAt,
  };
}

const AUTH_LOCK_RETRY_MS = 10;
const AUTH_LOCK_TIMEOUT_MS = 3_000;
const AUTH_LOCK_STALE_MS = 30_000;

function sleepSync(ms: number): void {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

/** True unless the PID is definitely gone: EPERM means alive, ESRCH means dead. */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Remove a stale lock without racing other waiters: recovery itself is serialized by an
 * exclusive `.recover` file, and the lock's mtime and owner token are re-verified while
 * holding it, so a lock freshly acquired by another process is never removed.
 */
function removeStaleAuthLock(lockPath: string): void {
  const recoverPath = `${lockPath}.recover`;
  let recoverFd: number;
  try {
    recoverFd = openSync(recoverPath, "wx", 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    try {
      // A crashed recoverer must not block recovery forever.
      if (Date.now() - statSync(recoverPath).mtimeMs > AUTH_LOCK_STALE_MS) {
        rmSync(recoverPath, { force: true });
      }
    } catch {
      // ignore: retry on the next loop iteration
    }
    return;
  }
  try {
    const before = readFileSync(lockPath, "utf8");
    const st = statSync(lockPath);
    if (Date.now() - st.mtimeMs <= AUTH_LOCK_STALE_MS) return;
    if (readFileSync(lockPath, "utf8") !== before) return;
    // An old mtime alone is not proof of a crash: a live owner may simply be slow.
    const ownerPid = Number.parseInt(before.split(":")[0] ?? "", 10);
    if (Number.isInteger(ownerPid) && ownerPid > 0 && isPidAlive(ownerPid)) return;
    rmSync(lockPath, { force: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  } finally {
    try {
      closeSync(recoverFd);
    } catch {
      // ignore close errors
    }
    rmSync(recoverPath, { force: true });
  }
}

export function withAuthStateLock<T>(home: string, fn: () => T): T {
  mkdirSync(home, { recursive: true });
  const lockPath = path.join(home, "auth.json.lock");
  const ownerToken = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + AUTH_LOCK_TIMEOUT_MS;
  let fd: number | null = null;

  while (fd === null) {
    try {
      const opened = openSync(lockPath, "wx", 0o600);
      try {
        writeFileSync(opened, `${ownerToken}\n`);
      } catch (writeErr) {
        try {
          closeSync(opened);
        } catch {
          // ignore close error
        }
        try {
          rmSync(lockPath, { force: true });
        } catch {
          // ignore cleanup error
        }
        throw writeErr;
      }
      fd = opened;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        const st = statSync(lockPath);
        if (st.isDirectory()) {
          throw new Error(`Auth state lock path is a directory (${lockPath})`);
        }
        if (Date.now() - st.mtimeMs > AUTH_LOCK_STALE_MS) {
          removeStaleAuthLock(lockPath);
        }
      } catch (cleanupErr) {
        const cleanupCode = (cleanupErr as NodeJS.ErrnoException).code;
        if (cleanupCode !== "ENOENT") {
          if (
            cleanupCode === "EISDIR" ||
            cleanupCode === "EPERM" ||
            cleanupCode === "EACCES" ||
            cleanupCode === undefined
          ) {
            throw cleanupErr;
          }
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for auth state lock (${lockPath})`);
      }
      sleepSync(AUTH_LOCK_RETRY_MS);
    }
  }

  try {
    return fn();
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close errors on unlock
    }
    try {
      if (readFileSync(lockPath, "utf8").trim() === ownerToken) {
        rmSync(lockPath, { force: true });
      }
    } catch {
      // ignore if lock was already removed or replaced
    }
  }
}

export function writeAuthState(state: AuthState, home = agentYesHome()): string {
  mkdirSync(home, { recursive: true });
  const file = authFilePath(home);
  const tmpFile = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    writeFileSync(tmpFile, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      chmodSync(tmpFile, 0o600);
    } catch {
      // Windows ignores POSIX chmod
    }
    renameSync(tmpFile, file);
    return file;
  } catch (err) {
    try {
      rmSync(tmpFile, { force: true });
    } catch {
      // ignore temp cleanup errors
    }
    throw err;
  }
}

export function clearAuthState(home = agentYesHome()): boolean {
  const file = authFilePath(home);
  try {
    unlinkSync(file);
    return true;
  } catch (e) {
    // Only a genuinely missing file means "no saved state"; surface EACCES/EPERM/EISDIR/etc.
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

export type ProbeFn = (url: string, timeoutMs: number) => Promise<boolean>;

const PROBE_BODY_LIMIT = 16_384;
const AGENT_YES_AUTH_HTML_RE =
  /<title[^>]*>[^<]*sign\s*in[^<]*agent[\s-]?yes[^<]*<\/title>|<script[^>]+src\s*=\s*["'][^"']*\/auth\/page\.js["']/i;

async function readResponsePrefix(res: Response, maxBytes = PROBE_BODY_LIMIT): Promise<string> {
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let out = "";
    let total = 0;
    try {
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        const remaining = maxBytes - total;
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        total += slice.byteLength;
        out += decoder.decode(slice, { stream: true });
      }
      out += decoder.decode();
    } finally {
      await reader.cancel().catch(() => {});
    }
    return out;
  }
  const text = await res.text();
  return text.slice(0, maxBytes);
}

function isAgentYesAuthResponse(res: Response, body: string): boolean {
  if (!res.ok) return false;
  return AGENT_YES_AUTH_HTML_RE.test(body);
}

function hasExpectedOrigin(candidateUrl: string, expectedOrigin: string): boolean {
  try {
    return new URL(candidateUrl).origin === expectedOrigin;
  } catch {
    return false;
  }
}

export async function defaultProbe(
  url: string,
  timeoutMs = 400,
  fetchFn: typeof ownFetch = ownFetch,
): Promise<boolean> {
  const base = url.replace(/\/+$/, "");
  let expectedOrigin: string;
  try {
    expectedOrigin = new URL(`${base}/auth/`).origin;
  } catch {
    return false;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let currentUrl = `${base}/auth/`;
    let authRes: Response | null = null;
    // Allow at most one same-origin redirect; reject all cross-origin redirects.
    for (let hop = 0; hop < 2; hop++) {
      const res = await fetchFn(currentUrl, {
        method: "GET",
        headers: { accept: "text/html,application/xhtml+xml" },
        redirect: "manual",
        signal: controller.signal,
      });
      if (res.url && !hasExpectedOrigin(res.url, expectedOrigin)) {
        await res.body?.cancel().catch(() => {});
        return false;
      }
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!location || hop === 1) return false;
        let resolved: URL;
        try {
          resolved = new URL(location, currentUrl);
        } catch {
          return false;
        }
        if (resolved.origin !== expectedOrigin) return false;
        currentUrl = resolved.toString();
        continue;
      }
      authRes = res;
      break;
    }
    if (!authRes || !authRes.ok) {
      await authRes?.body?.cancel().catch(() => {});
      return false;
    }
    const body = await readResponsePrefix(authRes);
    return isAgentYesAuthResponse(authRes, body);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverLocalDeployments(
  candidates: readonly string[] = DEFAULT_LOCAL_CANDIDATES,
  probe: ProbeFn = defaultProbe,
  timeoutMs = 400,
): Promise<LocalDeployment[]> {
  const results = await Promise.all(
    candidates.map(async (url) => {
      const ok = await probe(url, timeoutMs);
      return ok ? { url, label: `Local (${url})` } : null;
    }),
  );
  return results.filter((item): item is LocalDeployment => item !== null);
}

export interface LoginOptions {
  official?: boolean;
  local?: boolean;
  url?: string;
  token?: string;
  noOpen?: boolean;
  json?: boolean;
}

export interface LoginDeps {
  home?: string;
  probe?: ProbeFn;
  prompt?: (question: string) => Promise<string>;
  open?: (url: string) => Promise<boolean | void> | boolean | void;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  isTTY?: boolean;
}

function setUrlOption(opts: LoginOptions, value: string): void {
  if (opts.url !== undefined && opts.url !== value) {
    throw new Error(`Conflicting --url values: ${opts.url} and ${value}. Pass --url only once.`);
  }
  opts.url = value;
}

function setTokenOption(opts: LoginOptions, value: string): void {
  if (opts.token !== undefined && opts.token !== value) {
    throw new Error("Conflicting --token values. Pass --token only once.");
  }
  opts.token = value;
}

function assertSingleTargetOption(opts: LoginOptions): void {
  const count = [opts.official, opts.local, opts.url !== undefined].filter(Boolean).length;
  if (count > 1) {
    throw new Error("Specify at most one of --official, --local, or --url");
  }
}

export async function resolveLoginTarget(
  opts: LoginOptions,
  deps: Pick<LoginDeps, "probe" | "prompt" | "stdout" | "isTTY"> = {},
): Promise<string> {
  assertSingleTargetOption(opts);
  if (opts.url) return normalizeBaseUrl(opts.url);
  if (opts.official) return OFFICIAL_AUTH_URL;

  if (opts.json && !opts.local) {
    throw new Error("--json cannot prompt interactively; pass --official, --local, or --url <URL>");
  }

  const locals = await discoverLocalDeployments(DEFAULT_LOCAL_CANDIDATES, deps.probe);
  if (opts.local) {
    const firstLocal = locals[0];
    if (!firstLocal) {
      throw new Error(
        "No local agent-yes deployment detected on localhost. Pass --url <url> to specify one.",
      );
    }
    return firstLocal.url;
  }

  const out = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const isTTY = deps.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!isTTY && !deps.prompt) {
    return OFFICIAL_AUTH_URL;
  }

  const choices: Array<{ label: string; url: string | null }> = [
    { label: `Official (${OFFICIAL_AUTH_URL})`, url: OFFICIAL_AUTH_URL },
    ...locals.map((loc) => ({ label: loc.label, url: loc.url })),
    { label: "Other (enter custom URL)", url: null },
  ];

  out("Choose an agent-yes deployment to log in to:");
  choices.forEach((choice, idx) => {
    out(`  ${idx + 1}) ${choice.label}`);
  });

  const ask =
    deps.prompt ??
    (async (q: string) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(q);
      } finally {
        rl.close();
      }
    });

  const answer = (await ask(`Select [1-${choices.length}] (default 1): `)).trim();
  if (answer !== "" && !/^\d+$/.test(answer)) {
    throw new Error(`Invalid selection: ${answer}`);
  }
  const index = answer === "" ? 0 : Number.parseInt(answer, 10) - 1;
  if (!Number.isInteger(index) || index < 0 || index >= choices.length) {
    throw new Error(`Invalid selection: ${answer}`);
  }

  const picked = choices[index];
  if (!picked) {
    throw new Error(`Invalid selection: ${answer}`);
  }
  if (picked.url) return picked.url;

  const custom = (await ask("Enter deployment URL (e.g. https://ay.example.com): ")).trim();
  return normalizeBaseUrl(custom);
}

function requireOptionValue(
  flag: string,
  value: string | undefined,
  allowLeadingDash = false,
): string {
  if (value === undefined || value.trim() === "" || (!allowLeadingDash && value.startsWith("-"))) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

function parseFlags(args: string[]): {
  sub: string | undefined;
  opts: LoginOptions;
  show: boolean;
  help: boolean;
} {
  let sub: string | undefined;
  const opts: LoginOptions = {};
  let show = false;
  let help = false;

  if (args.includes("-h") || args.includes("--help")) {
    const firstPositional = args.find((a) => !a.startsWith("-"));
    return { sub: firstPositional, opts, show, help: true };
  }

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === "--official") {
      opts.official = true;
    } else if (a === "--local") {
      opts.local = true;
    } else if (a === "--no-open") {
      opts.noOpen = true;
    } else if (a === "--json") {
      opts.json = true;
    } else if (a === "--show") {
      show = true;
    } else if (a === "--url") {
      setUrlOption(opts, requireOptionValue("--url", args[++i]));
    } else if (a.startsWith("--url=")) {
      setUrlOption(opts, requireOptionValue("--url", a.slice("--url=".length)));
    } else if (a === "--token") {
      setTokenOption(opts, requireOptionValue("--token", args[++i]));
    } else if (a.startsWith("--token=")) {
      setTokenOption(opts, requireOptionValue("--token", a.slice("--token=".length), true));
    } else if (a.startsWith("-")) {
      const eq = a.indexOf("=");
      throw new Error(`Unknown option: ${eq === -1 ? a : a.slice(0, eq)}`);
    } else if (!sub) {
      sub = a;
    } else {
      throw new Error("Unexpected argument (value not shown)");
    }
  }

  if (sub === "login") {
    if (show) throw new Error("Unknown option for login: --show");
    assertSingleTargetOption(opts);
  } else if (sub === "status") {
    if (opts.official) throw new Error("Unknown option for status: --official");
    if (opts.local) throw new Error("Unknown option for status: --local");
    if (opts.noOpen) throw new Error("Unknown option for status: --no-open");
    if (opts.url !== undefined) throw new Error("Unknown option for status: --url");
    if (opts.token !== undefined) throw new Error("Unknown option for status: --token");
  } else if (sub === "logout") {
    if (show) throw new Error("Unknown option for logout: --show");
    if (opts.official) throw new Error("Unknown option for logout: --official");
    if (opts.local) throw new Error("Unknown option for logout: --local");
    if (opts.noOpen) throw new Error("Unknown option for logout: --no-open");
    if (opts.url !== undefined) throw new Error("Unknown option for logout: --url");
    if (opts.token !== undefined) throw new Error("Unknown option for logout: --token");
  }

  return { sub, opts, show, help };
}

function authHelp(): string {
  return [
    "Usage: ay auth <login|status|logout> [options]",
    "",
    "Commands:",
    "  ay auth profiles codex --help  Manage named local and Cloud Codex logins",
    "  ay auth login   Select a deployment target and open its web /auth/ sign-in page, or store a CLI token with --token",
    "  ay auth status  Show the configured deployment target and whether a local CLI token is stored",
    "  ay auth logout  Clear saved local auth state",
    "",
    "Note:",
    "  Browser sign-in opens the web console /auth/ page for a browser session only;",
    "  it does not return a token to the CLI. Pass --token <TOKEN> to store a CLI token",
    "  locally, or use `ay share mcp login` for device-code CLI authentication.",
    "",
    "Options (login):",
    "  --official       Use https://agent-yes.com without prompting",
    "  --local          Use the first detected localhost deployment",
    "  --url <URL>      Use a specific self-hosted deployment URL",
    "  --token <TOKEN>  Store a CLI token locally (not verified remotely)",
    "  --no-open        Print the web sign-in URL without opening a browser",
    "  --json           Output JSON (requires --official, --local, or --url)",
    "",
    "Options (status):",
    "  --show           Show the full stored token instead of masking it",
    "  --json           Output JSON",
  ].join("\n");
}

export async function cmdAuth(args: string[], deps: LoginDeps = {}): Promise<number> {
  const out = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = deps.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  if (args[0] === "accounts") {
    err("Unknown auth command. Use ay auth profiles codex --help");
    return 1;
  }
  if (args[0] === "profiles") {
    if (args[1] !== "codex") {
      err("Usage: ay auth profiles codex --help");
      return 1;
    }
    try {
      return await (await import("./codexProfiles.ts")).cmdCodexProfiles(args.slice(2), out);
    } catch (error) {
      err(
        "ay auth profiles " +
          args[1] +
          ": " +
          (error instanceof Error ? error.message : "request failed"),
      );
      return 1;
    }
  }
  const home = deps.home ?? agentYesHome();

  let parsed: ReturnType<typeof parseFlags>;
  try {
    parsed = parseFlags(args);
  } catch (e) {
    err(`ay auth: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }

  const { sub, opts, show, help } = parsed;

  if (help || !sub) {
    out(authHelp());
    return 0;
  }

  if (sub === "login") {
    try {
      const existing = readAuthState(home);
      const hasExplicitTarget = Boolean(opts.official || opts.local || opts.url !== undefined);
      if (opts.token && !hasExplicitTarget && existing?.token) {
        throw new Error(
          `Existing credentials are saved for ${existing.url}. Pass --url <URL>, --official, or --local with --token to confirm the target deployment.`,
        );
      }
      const baseUrl =
        opts.token && !hasExplicitTarget && existing?.url && !existing.token
          ? normalizeBaseUrl(existing.url)
          : await resolveLoginTarget(opts, {
              probe: deps.probe,
              prompt: deps.prompt,
              stdout: opts.json ? () => {} : out,
              isTTY: deps.isTTY,
            });
      const signInUrl = `${baseUrl}/auth/`;
      const now = new Date().toISOString();

      if (opts.token) {
        const file = withAuthStateLock(home, () => {
          const latest = readAuthState(home);
          if (!hasExplicitTarget && latest?.token) {
            throw new Error(
              `Existing credentials are saved for ${latest.url}. Pass --url <URL>, --official, or --local with --token to confirm the target deployment.`,
            );
          }
          if (!hasExplicitTarget && latest?.url !== existing?.url) {
            throw new Error(
              "The saved deployment changed while logging in. Pass --url <URL>, --official, or --local with --token to confirm the target deployment.",
            );
          }
          const state: AuthState = {
            url: baseUrl,
            token: opts.token,
            tokenSavedAt: now,
            updatedAt: now,
          };
          return writeAuthState(state, home);
        });
        if (opts.json) {
          out(
            JSON.stringify({
              url: baseUrl,
              signInUrl,
              saved: file,
              targetSaved: true,
              browserOpened: false,
              tokenConfigured: true,
              verified: false,
            }),
          );
        } else {
          out(`Deployment: ${baseUrl}`);
          out(`Stored CLI token in ${file} (not verified against deployment).`);
        }
        return 0;
      }

      let browserOpened = false;
      if (!opts.noOpen) {
        try {
          if (deps.open) {
            const opened = await deps.open(signInUrl);
            browserOpened = opened !== false;
          } else {
            browserOpened = await openInBrowser(signInUrl);
          }
        } catch {
          browserOpened = false;
        }
      }

      // Hold the cross-process lock across the check-and-write critical section so
      // a concurrent `--token` save can never be clobbered by a target-only write.
      const writeResult = withAuthStateLock(home, () => {
        const latest = readAuthState(home);
        if (latest?.token) {
          return { preserved: true as const, activeUrl: latest.url };
        }
        const file = writeAuthState({ url: baseUrl, updatedAt: new Date().toISOString() }, home);
        return { preserved: false as const, file };
      });

      if (writeResult.preserved) {
        if (opts.json) {
          out(
            JSON.stringify({
              url: baseUrl,
              signInUrl,
              saved: null,
              targetSaved: false,
              browserOpened,
              tokenConfigured: false,
              verified: false,
              preservedCredentials: true,
              activeUrl: writeResult.activeUrl,
            }),
          );
        } else {
          out(`Deployment: ${baseUrl}`);
          out(`Web sign-in URL (browser session only; does not return a CLI token): ${signInUrl}`);
          out(
            `Existing stored token for ${writeResult.activeUrl} was preserved. To store a CLI token for ${baseUrl}, run: ay auth login --url ${shellQuoteUrl(baseUrl)} --token <TOKEN> (or use \`ay share mcp login\` for device-code CLI auth).`,
          );
        }
        return 0;
      }

      const { file } = writeResult;
      if (opts.json) {
        out(
          JSON.stringify({
            url: baseUrl,
            signInUrl,
            saved: file,
            targetSaved: true,
            browserOpened,
            tokenConfigured: false,
            verified: false,
          }),
        );
      } else {
        out(`Deployment: ${baseUrl}`);
        out(`Web sign-in URL (browser session only; does not return a CLI token): ${signInUrl}`);
        out(
          `Saved deployment target to ${file} (no CLI token stored; pass --token <TOKEN> to store one, or use \`ay share mcp login\` for device-code CLI auth).`,
        );
      }
      return 0;
    } catch (e) {
      err(`ay auth login: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
  }

  if (sub === "status") {
    let state: AuthState | null;
    try {
      state = readAuthState(home);
    } catch (e) {
      err(`ay auth status: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
    const tokenConfigured = hasStoredToken(state);
    if (opts.json) {
      out(
        JSON.stringify(
          state
            ? {
                configured: true,
                url: state.url,
                mode: tokenConfigured ? "token" : "target-only",
                tokenConfigured,
                verified: false,
                token: tokenConfigured ? (show ? state.token : "***") : undefined,
                tokenSavedAt: tokenConfigured ? state.tokenSavedAt : undefined,
                updatedAt: state.updatedAt ?? state.tokenSavedAt,
              }
            : { configured: false, tokenConfigured: false, verified: false },
        ),
      );
      return 0;
    }
    if (!state) {
      out("No deployment configured. Run `ay auth login` to select a deployment target.");
      return 0;
    }
    if (!tokenConfigured) {
      out("status:     target configured only (no CLI token stored)");
      out(`deployment: ${state.url}`);
      if (state.updatedAt) out(`updated:    ${state.updatedAt}`);
      return 0;
    }
    out("status:     configured (token stored locally; not verified against deployment)");
    out(`deployment: ${state.url}`);
    out(`token:      ${show ? state.token : "***"}`);
    out(`updated:    ${state.tokenSavedAt ?? state.updatedAt ?? ""}`);
    return 0;
  }

  if (sub === "logout") {
    try {
      let homeExists = true;
      try {
        statSync(home);
      } catch (statErr) {
        if ((statErr as NodeJS.ErrnoException).code !== "ENOENT") throw statErr;
        homeExists = false;
      }
      const removed = homeExists ? withAuthStateLock(home, () => clearAuthState(home)) : false;
      if (opts.json) {
        out(JSON.stringify({ cleared: removed }));
      } else {
        out(removed ? "Cleared saved auth state." : "No saved auth state.");
      }
      return 0;
    } catch (e) {
      err(`ay auth logout: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
  }

  err(`ay auth: unknown subcommand '${sub}'. Run 'ay auth --help'.`);
  return 1;
}
