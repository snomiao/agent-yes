import { spawnOptionArgs, spawnOptionNames } from "./spawnOptions.ts";
import { endLegacyAyrsDaemon } from "./legacyAyrsDaemon.ts";
import { loadOrCreateServeToken, readServeToken } from "./serveToken.ts";
import {
  appendFile,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "fs/promises";
import { existsSync, realpathSync, renameSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomBytes, timingSafeEqual } from "crypto";
import {
  arch,
  cpus,
  freemem,
  homedir,
  hostname,
  loadavg,
  platform,
  totalmem,
  uptime,
  userInfo,
} from "os";
import path from "path";
import yargs from "yargs";
import {
  cliDefaults,
  controlCodeFromName,
  deriveLiveStatus,
  extractBadges,
  extractNeedsInput,
  extractTaskCounts,
  isSlashCommand,
  isUserTyping,
  lastStdinAt as readTerminalStdinAt,
  listRecords,
  readNotes,
  readLogForRender,
  readPtysize,
  recentMessageEdges,
  recentReadEdges,
  renderLogTailLines,
  renderRawLog,
  renderRawLogLines,
  isPidAlive,
  lostBox,
  resolveOne,
  snapshotStatus,
  writeToIpc,
  type CommonOpts,
} from "./subcommands.ts";
import { answerAsk, listAsks } from "./askApi.ts";
import { MASK, maskRemoteUrl } from "./remotes.ts";
import { displayServeArgs, displayShareUrl, revealSecrets, showFlag } from "./shareCore.ts";
import { importProvisionModule } from "./ws.ts";
import { permissionBadge } from "./agentPermissions.ts";
import { TYPING_BADGE } from "./badges.ts";
import { isTermToken, mintTermToken, verifyTermToken, type TermScope } from "./termToken.ts";
import { isCallbackRevoked, loadCallbackSecretReadOnly } from "./callback.ts";
import { CLAUDE_SESSION_PIN_ENV } from "./sessionEnv.ts";
import { MAX_CALLBACK_MSG_BYTES, frameVisitorMessage, verifyCapability } from "./callbackCore.ts";
import { lsRowChangeKey, pickLastActive } from "./lsIdle.ts";
import { eventFile } from "./stream/state.ts";
import { lastInputAt, newestInputAt, touchInputActivity } from "./stdinActivity.ts";
import { isMeaningfulSendInput, isRedundantViewerReply } from "./terminalReply.ts";
import { framePaste, shouldFramePaste } from "./bracketedPaste.ts";
import * as serveSampler from "./serveSampler.ts";
import { withIpcLock } from "./ipcLock.ts";
import { removeControlCharacters } from "./removeControlCharacters.ts";
import { parseStatusText } from "./statusText.ts";
import {
  daemonEnv,
  ensureNodeRuntime,
  isDaemonEnvName,
  carriedSettings,
  liveEnv,
  resolveOxmgrBin,
} from "./nodeRuntime.ts";
import {
  cleanupPm2Migration,
  finishPm2Migration,
  stopPm2ForMigration,
  type Pm2Migration,
} from "./pm2Migration.ts";
import { acquireWebrtcHostLock, type ServeLockOwner } from "./serveLock.ts";
import { type MailParty, recordInbox } from "./messageLog.ts";
import { updateGlobalPidStatus } from "./globalPidIndex.ts";
import { spawnRejectionReason } from "./spawnGate.ts";
import {
  PROGRAMS,
  absolute,
  agentEnv,
  ownCwd,
  ownEnv,
  ownHome,
  ownInstall,
  ownValue,
  ownWhich,
  perhapsFromDotenv,
  startedInOwnHome,
  selfEnv,
} from "./ownEnv.ts";
import { inBoxClone, NOT_IN_A_CLONE } from "./gitLook.ts";
import { createRepoGitStatus } from "./repoGitStatus.ts";
import { findSpawnHiddenLauncher } from "./rustBinary.ts";
import { ayScript, ayScriptOnPath } from "./ayScript.ts";
import { spawnHiddenDetached } from "./spawnHiddenDetached.ts";
import { launchTray } from "./trayApp.ts";
import { SUPPORTED_CLIS } from "./SUPPORTED_CLIS.ts";
import { getInstalledPackage } from "./versionChecker.ts";
import { negotiateSize, sanitizeCap, type SizeCap } from "./sizeNego.ts";
import { listStrayServeProcesses } from "./strayServe.ts";
import {
  explicitWebrtcUrl,
  isWebrtcSpec,
  ROOM_LINK_ENV,
  splitRoomLink,
  toWebrtcUrl,
  withRoomLink,
} from "./webrtcLink.ts";
import {
  getProvisionHook,
  getProvisionRoot,
  getSpawnHook,
  hasProvisionHook,
  hasSpawnHook,
  isProvisionAllowed,
  resolveSpawnCwd,
  allowsSkipPermissions,
} from "./workspaceConfig.ts";
import { resolveWorkDir } from "./workDir.ts";
import { readUntilExit } from "./readUntilExit.ts";
import { stopOutput } from "./exitAfterOutput.ts";
import { ownFetch } from "./ownFetch.ts";

const DEFAULT_PORT = 0;
const PORTLESS_APP_NAME = "agent-yes";
const PORTLESS_CHILD_ENV = "AGENT_YES_PORTLESS_CHILD";

/**
 * Guard a `POST /api/send` write against TOCTOU target drift between remote
 * pre-send inspection and delivery. Returns a conflict message when the
 * resolved record disagrees with the caller's `expectedPid`, `expectedCli`,
 * `expectedAgentId`, or `expectedStartedAt`, or null when delivery may proceed.
 */
export function sendTargetMismatch(
  record: {
    pid: number;
    cli?: string | null;
    agent_id?: string | null;
    started_at?: number | null;
  },
  expected: {
    expectedPid?: unknown;
    expectedCli?: unknown;
    expectedAgentId?: unknown;
    expectedStartedAt?: unknown;
  },
): string | null {
  if (expected.expectedPid !== undefined && expected.expectedPid !== null) {
    if (
      typeof expected.expectedPid !== "number" ||
      !Number.isSafeInteger(expected.expectedPid) ||
      expected.expectedPid <= 0 ||
      record.pid !== expected.expectedPid
    ) {
      return `target changed: expected pid ${String(expected.expectedPid)}, resolved pid ${record.pid}`;
    }
  }
  if (expected.expectedCli !== undefined && expected.expectedCli !== null) {
    const wantCli = typeof expected.expectedCli === "string" ? expected.expectedCli.trim() : "";
    const actualCli = typeof record.cli === "string" ? record.cli.trim() : "";
    if (!wantCli || actualCli.toLowerCase() !== wantCli.toLowerCase()) {
      return `target changed: expected cli ${wantCli || String(expected.expectedCli)}, resolved cli ${actualCli || "unknown"}`;
    }
  }
  if (expected.expectedAgentId !== undefined && expected.expectedAgentId !== null) {
    const wantId =
      typeof expected.expectedAgentId === "string" ? expected.expectedAgentId.trim() : "";
    const actualId = typeof record.agent_id === "string" ? record.agent_id.trim() : "";
    if (!wantId || !actualId || actualId.toLowerCase() !== wantId.toLowerCase()) {
      return `target changed: expected agent_id ${wantId || String(expected.expectedAgentId)}, resolved agent_id ${actualId || "none"}`;
    }
  }
  if (expected.expectedStartedAt !== undefined && expected.expectedStartedAt !== null) {
    const actualStartedAt =
      typeof record.started_at === "number" &&
      Number.isSafeInteger(record.started_at) &&
      record.started_at > 0
        ? record.started_at
        : null;
    if (
      typeof expected.expectedStartedAt !== "number" ||
      !Number.isSafeInteger(expected.expectedStartedAt) ||
      expected.expectedStartedAt <= 0 ||
      actualStartedAt !== expected.expectedStartedAt
    ) {
      return `target changed: expected started_at ${String(expected.expectedStartedAt)}, resolved started_at ${actualStartedAt ?? "none"}`;
    }
  }
  return null;
}

export function serveVersionPayload(): { version: string; sendTargetGuard: true } {
  return { version: getInstalledPackage().version, sendTargetGuard: true };
}

const SEND_GUARD_FIELDS = [
  "expectedPid",
  "expectedCli",
  "expectedAgentId",
  "expectedStartedAt",
] as const;

/**
 * Re-validate a guarded `/api/send` target INSIDE the per-agent input lock, right
 * before the bytes are written: the target may have exited or been replaced while
 * this request waited for the lock. Returns a 409 reason, or null to proceed.
 * Unguarded sends (no `expected*` field) are never re-checked.
 */
export async function recheckGuardedSendTarget(
  record: { pid: number },
  body: {
    keyword: string;
    expectedPid?: unknown;
    expectedCli?: unknown;
    expectedAgentId?: unknown;
    expectedStartedAt?: unknown;
  },
  deps: {
    resolve: (keyword: string) => Promise<{
      pid: number;
      cli?: string | null;
      agent_id?: string | null;
      started_at?: number | null;
    }>;
    alive: (pid: number) => boolean;
  },
): Promise<string | null> {
  if (!SEND_GUARD_FIELDS.some((k) => body[k] !== undefined && body[k] !== null)) return null;
  if (!deps.alive(record.pid)) return `pid ${record.pid}: target agent has exited`;
  let fresh;
  try {
    fresh = await deps.resolve(body.keyword);
  } catch {
    return `pid ${record.pid}: target agent is no longer live`;
  }
  if (fresh.pid !== record.pid)
    return `target changed: resolved pid ${record.pid}, now resolves to pid ${fresh.pid}`;
  return sendTargetMismatch(fresh, body);
}

/**
 * This server's address, as portless gave it. Any program that portless runs
 * has its own in PORTLESS_URL, and a .env file may set one: the token does not
 * go to those.
 */
function portlessUrl(): string | undefined {
  if (ownValue(PORTLESS_CHILD_ENV) !== "1") return undefined;
  return ownValue("PORTLESS_URL")?.replace(/\/$/, "") || undefined;
}

export function portlessConsoleUrl(token?: string): string {
  return portlessConsoleUrlForOrigin(
    portlessUrl() ?? `https://${PORTLESS_APP_NAME}.localhost`,
    token,
  );
}

function portlessConsoleUrlForOrigin(origin: string, token?: string): string {
  const fragment = token ? `/#k=${encodeURIComponent(token)}` : "/";
  return `${origin}${fragment}`;
}

async function resolvedPortlessConsoleUrl(token?: string): Promise<string> {
  if (portlessUrl()) return portlessConsoleUrl(token);
  try {
    const port = Number(
      (await readFile(path.join(homedir(), ".portless", "proxy.port"), "utf-8")).trim(),
    );
    if (Number.isInteger(port) && port > 0)
      return portlessConsoleUrlForOrigin(
        `https://${PORTLESS_APP_NAME}.localhost${port === 443 ? "" : `:${port}`}`,
        token,
      );
  } catch {
    /* Portless has not created state yet. */
  }
  return portlessConsoleUrl(token);
}

/** Path of the `portless` binary, or null when it is not installed. */
export function findPortless(): string | null {
  return ownWhich("portless");
}

/** `cwd`: where an installed daemon was started (see cmdServe). */
async function runWithPortless(rest: string[], portless: string, cwd?: string): Promise<number> {
  const script = process.argv[1];
  const self =
    script && /\.[cm]?[jt]s$/.test(script) ? [process.execPath, script] : [process.execPath];
  const proc = Bun.spawn([portless, PORTLESS_APP_NAME, ...self, "serve", ...rest], {
    stdio: ["inherit", "inherit", "inherit"],
    env: { ...liveEnv(), [PORTLESS_CHILD_ENV]: "1" },
    cwd,
  });
  return (await proc.exited) ?? 1;
}

/**
 * Normalize a user-supplied GitHub-ish source into the standard
 * `<owner>/<repo>/tree/<branch>` path that codehost/provision's `parseSpec`
 * understands. Interim fallback used only when the linked codehost build
 * predates `parseSource` (the canonical normalizer in the standard):
 *   https://github.com/o/r/tree/b · github.com/o/r/tree/b · o/r/tree/b
 *   o/r@branch · o/r (→ default branch main)
 */
function normalizeGithubSource(s: string): string {
  let v = s
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/^github\.com\//, "");
  v = v
    .replace(/[?#].*$/, "")
    .replace(/\.git$/, "")
    .replace(/^\/+|\/+$/g, "");
  const at = v.match(/^([^/]+)\/([^/@]+)@(.+)$/);
  if (at) return `${at[1]}/${at[2]}/tree/${at[3]}`;
  if (/^[^/]+\/[^/]+$/.test(v)) return `${v}/tree/main`;
  return v;
}

function agentYesHome(): string {
  return process.env.AGENT_YES_HOME ?? path.join(homedir(), ".agent-yes");
}

function tokenPath(): string {
  return path.join(agentYesHome(), ".serve-token");
}

/**
 * The foreground `ay serve` connection banner. Only a terminal gets the
 * token: under a daemon stdout is a log file, and the banner is written again
 * at every restart, so there it gets `<token>` and the path to the token file.
 */
export function serveBanner(o: {
  scheme: string;
  host: string;
  uiHost: string;
  port: number | undefined; // Bun's server.port type
  token: string;
  /** null when the token came from --token rather than the token file */
  tokenFile: string | null;
  portless: boolean;
  https: boolean;
  tty: boolean;
}): string {
  const t = o.tty ? o.token : "<token>";
  const consoleUrl = o.portless
    ? portlessConsoleUrl(o.tty ? o.token : undefined)
    : `${o.scheme}://${o.uiHost}:${o.port}/${o.tty ? `#k=${o.token}` : ""}`;
  return (
    `ay serve  ${o.scheme}://${o.host}:${o.port}\n` +
    (o.tty
      ? `token:    ${o.token}\n\n`
      : `token:    not logged; ${o.tokenFile ? `it is in ${o.tokenFile} (mode 0600)` : "it is the --token value"}\n\n`) +
    `web console (token in the # is eaten on open):\n` +
    `  ${consoleUrl}\n\n` +
    `connect from another machine:\n` +
    `  ay ls   ${t}@<host>:${o.port}\n` +
    `  ay tail ${t}@<host>:${o.port}:<keyword>\n` +
    `  ay send ${t}@<host>:${o.port}:<keyword> "message"\n\n` +
    `save as alias:\n` +
    `  ay remote add <alias> ${o.scheme}://${t}@<host>:${o.port}\n\n` +
    (o.https
      ? ""
      : `for HTTPS: ay serve --tls-cert cert.pem --tls-key key.pem\n` +
        `  openssl req -x509 -newkey rsa:2048 -keyout key.pem -out cert.pem -days 365 -nodes -subj '/CN=localhost'\n\n`)
  );
}

// Liveness heartbeat for the WebRTC daemon. The native WebRTC stack
// (node-datachannel) has been observed to freeze the entire JS event loop after
// long uptime — main thread stuck in a pthread rendezvous — so signaling stays
// connected but the host answers nobody, and NO in-process timer (self-heal,
// idle-restart) can recover it because JS has stopped running. The serve loop
// stamps this file every HEARTBEAT_WRITE_MS; `ay serve healthcheck` reports the
// daemon unhealthy once it goes stale, and oxmgr's --health-cmd restarts it.
function heartbeatPath(): string {
  return path.join(agentYesHome(), ".serve-heartbeat");
}
// /api/search — chat-history search (v1). Per-agent rendered-tail cache, keyed
// on the log's (size, mtime): the expensive part is the headless-xterm replay,
// so an unchanged log never re-renders. Map insertion order doubles as LRU.
const SEARCH_TAIL_BYTES = 256 * 1024;
const SEARCH_MAX_HITS = 20;
const SEARCH_CACHE_MAX = 300;
const searchTextCache = new Map<string, { size: number; mtimeMs: number; text: string }>();

const HEARTBEAT_WRITE_MS = 5_000;
const HEARTBEAT_STALE_MS = 15_000; // event loop is wedged if no stamp this long (3 missed)

async function loadOrCreateToken(tokenFlag?: string): Promise<string> {
  if (tokenFlag) return tokenFlag;
  return loadOrCreateServeToken(tokenPath());
}

// Read the serve token WITHOUT creating one — `ay serve status` must be a pure
// read (creating a token as a side effect of asking "is it running?" is wrong).
export async function loadTokenReadOnly(): Promise<string | null> {
  try {
    return await readServeToken(tokenPath());
  } catch {
    return null;
  }
}

// The persisted WebRTC share link (mode 0600), written by a --share/--webrtc
// daemon so the secret-bearing link survives restarts. null if not sharing.
async function readShareLink(): Promise<string | null> {
  try {
    return (await readFile(path.join(agentYesHome(), ".share-link"), "utf-8")).trim();
  } catch {
    return null;
  }
}

function tokenEqual(provided: string, expectedToken: string): boolean {
  // Constant-time compare; pad both to the same length first
  const maxLen = Math.max(provided.length, expectedToken.length);
  const a = Buffer.from(provided.padEnd(maxLen, "\0"));
  const b = Buffer.from(expectedToken.padEnd(maxLen, "\0"));
  return timingSafeEqual(a, b) && provided.length === expectedToken.length;
}

function checkAuth(req: Request, expectedToken: string): boolean {
  const auth = req.headers.get("authorization") ?? "";
  if (auth.startsWith("Bearer ")) return tokenEqual(auth.slice(7), expectedToken);
  // Fallback: ?token= query param — the web UI's EventSource cannot set headers.
  const q = new URL(req.url).searchParams.get("token");
  return q ? tokenEqual(q, expectedToken) : false;
}

// Authorization result: the master token grants everything (as before); a scoped
// terminal-embed token (termToken.ts) grants a NARROW capability confined to one
// agent by scopedGate() below.
type AuthResult = { kind: "master" } | { kind: "scoped"; scope: TermScope };

function authorizeRequest(req: Request, expectedToken: string): AuthResult | null {
  const auth = req.headers.get("authorization") ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : null;
  const provided = bearer ?? new URL(req.url).searchParams.get("token") ?? "";
  if (!provided) return null;
  if (tokenEqual(provided, expectedToken)) return { kind: "master" };
  // A scoped token is verified against the master token (stateless HMAC).
  if (isTermToken(provided)) {
    const scope = verifyTermToken(expectedToken, provided);
    if (scope) return { kind: "scoped", scope };
  }
  return null;
}

// The embeddable terminal routes. Token-gated (master OR scoped) but CORS-open so
// a cross-origin report page can reach the daemon — the token is still required to
// get a 200, and no cookies are involved, so `*` leaks nothing.
function isTermCorsPath(p: string): boolean {
  return (
    /^\/api\/(tail|size)\/.+$/.test(p) ||
    p === "/api/send" ||
    p === "/api/presence" ||
    /^\/api\/resize\/.+$/.test(p) ||
    p.startsWith("/api/widget/")
  );
}

function withTermCors(req: Request, res: Response | undefined): Response | undefined {
  if (!res) return res; // mux upgrade returns undefined
  if (isTermCorsPath(new URL(req.url).pathname)) {
    try {
      res.headers.set("Access-Control-Allow-Origin", "*");
      res.headers.set("Vary", "Origin");
    } catch {
      /* immutable headers — skip */
    }
  }
  return res;
}

function termCorsPreflight(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "content-type, authorization",
      "Access-Control-Max-Age": "600",
    },
  });
}

/** Does `keyword` resolve to the exact pid a scoped token is bound to? */
async function scopedKeywordOk(keyword: string, scope: TermScope): Promise<boolean> {
  try {
    const rec = await resolveOne(keyword, defaultOpts({ all: true }));
    return String(rec.pid) === String(scope.pid);
  } catch {
    return false;
  }
}

/**
 * The status body for `record`, or null when a scoped token is not bound to that exact
 * record. The pid is rechecked against the record the handler actually resolved (the
 * gate resolved the keyword separately, and a fuzzy keyword can change owner between the
 * two lookups). A scoped answer carries `scoped: true`, which tells a sender that this
 * token can only ever address this one agent.
 */
export function scopedStatusBody(
  scope: TermScope | undefined,
  record: { pid: number | string },
  snap: object,
): Record<string, unknown> | null {
  if (!scope) return snap as Record<string, unknown>;
  if (String(record.pid) !== String(scope.pid)) return null;
  return { ...scopedStatusAllowlist(snap), scoped: true };
}

/**
 * The only status fields a scoped (send-inspection) token may read: identity and
 * liveness. Notes, log paths, pending questions and the rest of the snapshot stay
 * private to the master token.
 */
export function scopedStatusAllowlist(snap: object): Record<string, unknown> {
  const s = snap as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of ["pid", "agent_id", "cli", "cwd", "started_at", "state", "status"])
    if (s[k] !== undefined) out[k] = s[k];
  if (typeof s.state === "string") out.alive = s.state !== "stopped";
  return out;
}

/**
 * Confine a scoped token to its capability. Returns a 403 Response when the
 * request is outside the token's grant, or null when it's allowed to proceed.
 * Allowed: GET /api/tail|size/<kw> for the bound pid; POST /api/send for the bound
 * pid IFF the token is interactive (canSend), plus GET /api/status/<bound kw> and
 * GET /api/version for such a token (the pre-send identity inspection). Everything
 * else is denied.
 */
export async function scopedGate(
  scope: TermScope,
  method: string,
  p: string,
  keywordOk: (keyword: string, scope: TermScope) => Promise<boolean> = scopedKeywordOk,
): Promise<Response | null> {
  const forbid = (m: string) => new Response(m, { status: 403 });
  const needs = (cap: string) =>
    scope.caps.includes(cap) ? null : forbid(`scoped token lacks '${cap}'`);
  const m = /^\/api\/(?:tail|size)\/(.+)$/.exec(p);
  if (method === "GET" && m) {
    return (
      needs("tail") ??
      ((await keywordOk(decodeURIComponent(m[1]!), scope))
        ? null
        : forbid("scoped token: not bound to this agent"))
    );
  }
  if (method === "POST" && p === "/api/send") {
    return needs("send"); // pid binding enforced in the /api/send handler (it has the body)
  }
  // An interactive (send-capable) token may inspect ONLY its own bound agent before a
  // guarded send: its identity via /api/status/<kw>, and the daemon's capability flags
  // via /api/version. /api/ls and every other agent stay forbidden.
  if (method === "GET" && p === "/api/version") return needs("send");
  const st = /^\/api\/status\/(.+)$/.exec(p);
  if (method === "GET" && st) {
    return (
      needs("send") ??
      ((await keywordOk(decodeURIComponent(st[1]!), scope))
        ? null
        : forbid("scoped token: not bound to this agent"))
    );
  }
  // Interactive viewers may renegotiate the agent's PTY size (drag-to-resize) —
  // needs the resize cap, bound pid. The keyword is in the path, so bind here.
  const rz = /^\/api\/resize\/(.+)$/.exec(p);
  if (method === "POST" && rz) {
    return (
      needs("resize") ??
      ((await keywordOk(decodeURIComponent(rz[1]!), scope))
        ? null
        : forbid("scoped token: not bound to this agent"))
    );
  }
  // A viewer reporting its size CAP (3c widget drag-resize) participates in the
  // resize negotiation, so it needs the resize cap; the presence handler binds the
  // reported `agent` to the token's pid.
  if (method === "POST" && p === "/api/presence") {
    return needs("resize");
  }
  // Widget sensor routes: require the 'read' cap; the widget-route handlers do the
  // fine-grained viewer-binding (and the 'screenshot' cap check for that kind).
  if (p.startsWith("/api/widget/")) {
    return needs("read");
  }
  return forbid("scoped token: route not permitted");
}

/**
 * Mint a scoped terminal-embed token locally (no daemon round-trip): read the
 * master token file, resolve the keyword to a concrete pid, and sign. Used by
 * `ay term mint`. Throws if there's no serve token or the agent can't be resolved.
 */
const TERMINAL_CAPS = new Set(["tail", "size", "send", "resize"]);

export async function mintScopedTermToken(
  target: string,
  opts: { ttlSec: number; caps?: string[]; canSend?: boolean },
): Promise<{ token: string; sub: string; pid: string; exp: number; caps: string[] }> {
  const master = await loadTokenReadOnly();
  if (!master)
    throw new Error(
      "no serve token at ~/.agent-yes/.serve-token — run `ay serve` once on this host to create it",
    );
  const caps = opts.caps ?? (opts.canSend ? ["tail", "size", "send", "resize"] : ["tail", "size"]);
  // A terminal-cap token binds to a concrete pid (resolve it); a widget-only token
  // (read/screenshot) binds to the target verbatim (a viewer id, or "*" for any).
  let sub = target;
  if (target !== "*" && caps.some((c) => TERMINAL_CAPS.has(c))) {
    const rec = await resolveOne(target, defaultOpts({ all: true }));
    sub = String(rec.pid);
  }
  const exp = Math.floor(Date.now() / 1000) + Math.max(1, Math.floor(opts.ttlSec));
  const token = mintTermToken(master, { pid: sub, caps, exp });
  return { token, sub, pid: sub, exp, caps };
}

// ── Widget sensor broker (`ay widget`) ──────────────────────────────────────
// The daemon is a STATELESS broker between the CLI (`ay widget read …`) and an
// in-page AyWidget: it correlates a command with its result and forwards the
// payload, but stores no page data. A widget registers on mount, holds an SSE
// poll for commands, and POSTs results; a CLI read enqueues a command and awaits
// the matching result. All in-memory — one daemon per process.
interface WidgetViewer {
  id: string;
  url: string;
  title: string;
  caps: string[]; // what the page author opted into (selection/dom/screenshot)
  lastSeen: number;
}
const widgetViewers = new Map<string, WidgetViewer>();
const widgetPushers = new Map<string, (cmd: unknown) => void>(); // viewerId → active poll push
const widgetWaiters = new Map<
  string,
  (r: { ok: boolean; data?: unknown; error?: string }) => void
>();
let widgetCmdSeq = 0;
const WIDGET_TTL_MS = 30_000; // a viewer with no poll heartbeat this long is offline

function widgetNewId(): string {
  return "v_" + randomBytes(4).toString("hex");
}
function widgetLive(): WidgetViewer[] {
  const now = Date.now();
  for (const [id, v] of widgetViewers)
    if (now - v.lastSeen >= WIDGET_TTL_MS) widgetViewers.delete(id);
  return [...widgetViewers.values()];
}
/** Resolve a `<viewer>` selector: exact id, then id-prefix / url / title substring. */
function widgetResolve(sel: string): string | null {
  if (widgetViewers.has(sel) && Date.now() - widgetViewers.get(sel)!.lastSeen < WIDGET_TTL_MS)
    return sel;
  const hit = widgetLive().find(
    (v) => v.id.startsWith(sel) || v.url.includes(sel) || v.title.includes(sel),
  );
  return hit?.id ?? null;
}

const defaultOpts = (overrides: Partial<CommonOpts> = {}): CommonOpts => ({
  all: false,
  active: false,
  json: true,
  latest: true,
  cwdScope: null,
  ...overrides,
});

// The vars that pin a process to a PARENT Claude Code session (the shared
// CLAUDE_SESSION_PIN_ENV set, see ts/sessionEnv.ts) plus AGENT_YES_PID:
//   The agent-yes wrapper pid of the agent that launched `ay serve`. A daemon
//   started from inside an agent's shell carries that agent's AGENT_YES_PID for
//   its whole lifetime; without stripping it, every console-spawned agent would
//   inherit it and be recorded with parent_pid = that stale agent, mis-rooting
//   the whole subagent tree under an unrelated agent. Dropping it makes console
//   spawns clean top-level agents (parent_pid = None).
// (The direct `ay …` launch path re-stamps AGENT_YES_PID with its own pid instead
// — see ts/index.ts — so it strips only the shared claude set, not this one.)
const SESSION_PIN_ENV = new Set<string>([...CLAUDE_SESSION_PIN_ENV, "AGENT_YES_PID"]);

// The login-shell environment, captured once and cached for the daemon's
// lifetime. `ay serve` is daemonized by oxmgr/launchd/pm2, which start it with a
// minimal PATH that never sourced the user's ~/.zshrc / ~/.zprofile — so it lacks
// ~/.bun/bin, ~/.cargo/bin, Homebrew, nvm shims, etc. A console-spawned agent
// that inherits that env can't find `bun`/`bunx`/etc. (the user reported "bunx:
// command not found" when spawning a new agent from the web UI). We recover the
// real environment by running the user's LOGIN shell and dumping its env.
//
// IMPORTANT: NON-interactive (`-lc`, not `-ilc`). An interactive shell (`-i`)
// HANGS indefinitely when the daemon has no controlling TTY — exactly the case
// under any process manager (oxmgr/systemd/launchd/pm2) — and Bun's `spawnSync`
// `timeout` does NOT kill the hung interactive shell. Because this runs
// synchronously on the event loop from the /api/spawn handler, the interactive
// variant PERMANENTLY WEDGED the daemon on the first console spawn (heartbeat
// froze → healthcheck restart → cache lost → next spawn wedged again), making
// console spawns impossible on a headless daemon. `-l` still sources the profile
// chain (`~/.profile`/`~/.bash_profile` → `~/.bashrc`), so the tool PATHs are
// still recovered. Returns null on Windows (no rc-file model — the process env is
// already the right one) or on any failure, so callers fall back to process.env.
let loginShellEnvCache: Record<string, string> | null | undefined;
function loginShellEnv(): Record<string, string> | null {
  if (loginShellEnvCache !== undefined) return loginShellEnvCache;
  loginShellEnvCache = null;
  if (process.platform === "win32") return loginShellEnvCache;
  try {
    // $SHELL when the daemon has one; a launchd/systemd env usually doesn't,
    // so fall back through the common defaults (zsh first — the macOS default).
    const shell =
      [ownValue("SHELL"), "/bin/zsh", "/bin/bash", "/bin/sh"].find((s): s is string =>
        Boolean(s && existsSync(s)),
      ) ?? "/bin/sh";
    // Delimiters fence off the env dump from any banner/prompt noise the rc files
    // print to stdout; `env -0` is NUL-separated so values with newlines survive.
    // `-i` (interactive) on top of `-l`: PATH exports are commonly scattered
    // across .zshenv/.zprofile/.zshrc, and a plain login shell never reads
    // .zshrc — silently dropping those entries. The timeout guards against an
    // rc file that blocks under -i.
    const delim = "_AY_SHELL_ENV_DELIM_";
    const res = Bun.spawnSync(
      [shell, "-lic", `printf %s "${delim}"; env -0; printf %s "${delim}"`],
      {
        stdin: "ignore",
        stderr: "ignore",
        timeout: 5_000,
        // Not the .env values of the daemon's directory: they could choose the rc
        // files. But its PATH as it is, which under `npm run` has the project's
        // node_modules/.bin: an agent started from there finds the same programs.
        env: { ...ownEnv(), PATH: process.env.PATH },
      },
    );
    const out = res.stdout?.toString() ?? "";
    const start = out.indexOf(delim);
    const end = out.lastIndexOf(delim);
    if (start === -1 || end <= start) return loginShellEnvCache;
    const dump = out.slice(start + delim.length, end);
    const env: Record<string, string> = {};
    for (const pair of dump.split("\0")) {
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      env[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
    // Require a usable result — a PATH carrying ~/.bun/bin is the whole point.
    if (env.PATH) {
      // Order-preserving dedup: rc files re-prepend the same dirs on every
      // nesting level (.zshenv/.zprofile/.zshrc each adding ~/.bun/bin again).
      const seen = new Set<string>();
      env.PATH = env.PATH.split(":")
        .filter((p) => p && !seen.has(p) && (seen.add(p), true))
        .join(":");
      loginShellEnvCache = env;
    }
  } catch {
    // best-effort; fall back to process.env
  }
  return loginShellEnvCache;
}

// Env for a console-spawned agent, minus only the session-pinning vars above. If
// `ay serve` was launched from inside Claude Code (or any shell carrying these),
// it would otherwise leak the parent's SSE port / session id into every spawned
// agent — so the new `claude` thinks it's a nested child and tries to attach to a
// stale port, surfacing as "fail to connect". Dropping them makes each agent a
// clean top-level session; all config/provider env (CLAUDE_EFFORT, CLAUDE_CODE_*
// settings) is preserved.
//
// The base is the login-shell env (see loginShellEnv) so the agent behaves like
// one launched from a fresh terminal — PATH and anything ~/.zshrc exports are
// present. Daemon-only vars that the login shell doesn't define (e.g. provider
// keys exported when `ay serve` was launched) are layered back on so nothing the
// daemon was deliberately given is lost; for keys in both, the login shell wins.
// agentEnv marks the ones from a .env file of the daemon's directory: an `ay`
// in the agent must not take them for the user's.
function freshAgentEnv(): Record<string, string> {
  const login = loginShellEnv();
  const env: Record<string, string> = {};
  const base = login ?? (process.env as Record<string, string>);
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || SESSION_PIN_ENV.has(k)) continue;
    env[k] = v;
  }
  if (login) {
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined || SESSION_PIN_ENV.has(k) || k in env) continue;
      env[k] = v;
    }
  }
  return agentEnv(env);
}

// Best-effort owner/repo from a worktree's github origin remote — used to build
// the KOHO_* env a provision hook branches on (which account to select for this
// repo). Mirrors codehost's forkWorktree parse; null when there's no github
// origin (the hook still runs, just without KOHO_OWNER/REPO).
function originOwnerRepo(cwd: string): { owner: string; repo: string } | null {
  try {
    const r = Bun.spawnSync(["git", "-C", cwd, "remote", "get-url", "origin"], { env: ownEnv() });
    if (r.exitCode !== 0) return null;
    const url = new TextDecoder().decode(r.stdout).trim();
    const m = url.match(/github\.com[:/]([^/]+)\/(.+?)(?:\.git)?\/?$/i);
    return m && m[1] && m[2] ? { owner: m[1], repo: m[2] } : null;
  } catch {
    return null;
  }
}

// Run a host command and capture its output — used by the /api/ws/repos and
// /api/ws/branches listing endpoints (git ls-remote / gh). Runs under the
// recovered login-shell env (freshAgentEnv) because the oxmgr/launchd daemon's
// raw PATH lacks Homebrew/bun, so `git`/`gh` would otherwise be missing — the
// same reason runProvisionHook does this. Never throws; a timeout kills the
// child and reports ok:false.
async function runCapture(
  argv: string[],
  opts?: { cwd?: string; timeoutMs?: number },
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const child = Bun.spawn(argv, {
      cwd: opts?.cwd,
      // With the user's login, and for any repository: not as a .env file here says.
      env: ownEnv(freshAgentEnv()),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const timeoutMs = opts?.timeoutMs ?? 15_000;
    const code = await Promise.race([
      child.exited,
      new Promise<number>((r) => setTimeout(() => r(124), timeoutMs)),
    ]);
    if (code === 124) child.kill();
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { ok: code === 0, stdout, stderr };
  } catch (e) {
    return { ok: false, stdout: "", stderr: (e as Error).message };
  }
}

// A non-GitHub git source (gitlab, self-hosted, …) for /api/spawn's raw-clone
// path. github.com inputs return null — those go through the provision module
// (gh auth, setup-repo.sh). Accepts scp-style git@host:path, ssh://, git://,
// http(s):// — bare owner/repo is github-first and never lands here.
export function parseGitUrl(s: string): { url: string; owner: string; repo: string } | null {
  let host = "";
  let pathPart = "";
  const scp = /^git@([^:/\s]+):([^\s]+?)(?:\.git)?\/?$/.exec(s);
  if (scp) {
    host = scp[1]!;
    pathPart = scp[2]!;
  } else {
    let u: URL;
    try {
      u = new URL(s);
    } catch {
      return null;
    }
    if (!/^(https?|ssh|git)$/.test(u.protocol.replace(":", ""))) return null;
    host = u.hostname;
    pathPart = u.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  }
  if (/(^|\.)github\.com$/i.test(host)) return null;
  const segs = pathPart.split("/").filter(Boolean);
  if (segs.length < 2) return null;
  const owner = segs[segs.length - 2]!;
  const repo = segs[segs.length - 1]!.replace(/\.git$/, "");
  if (!owner || !repo || owner === "." || owner === ".." || repo === "." || repo === "..")
    return null;
  return { url: s.replace(/\/+$/, ""), owner, repo };
}

// 60s memo for /api/ws/repos' gh side (see the endpoint for why).
let ghRepoListMemo: { t: number; ok: boolean; repos: string[]; error?: string } | null = null;

type ProvisionHookResult =
  | { ran: false }
  | { ran: true; ok: boolean; code: number | null; detail: string };

// Run the "koho-style" provision hook (a host-local trusted shell hook) BEFORE a
// fork/from git op. Its purpose is to prepare the host for provisioning — most
// usefully to select the right git identity (e.g. `gh auth switch --user <who>`,
// keyed on the KOHO_* env we export) before the clone/worktree/setup runs. When
// configured it is ALSO the provisioning gate: its exit code decides admission
// (0 = allow, non-zero = deny), overriding the static provisionAllowlist.
// Returns { ran:false } when no hook is set, so the caller falls back to the
// allowlist. Unlike the spawn hook there is no `exec "$@"`: this hook runs to
// completion and hands control back — it prepares state, it is not the agent.
async function runProvisionHook(
  cwd: string,
  koho: Record<string, string>,
): Promise<ProvisionHookResult> {
  const hook = getProvisionHook();
  if (!hook) return { ran: false };
  const shell =
    process.env.AGENT_YES_PROVISION_SHELL?.trim() ||
    process.env.AGENT_YES_SPAWN_SHELL?.trim() ||
    "/bin/sh";
  const outPath = path.join(
    agentYesHome(),
    `provision-hook-${process.pid}-${performance.now().toString(36).replace(".", "")}.log`,
  );
  const timeoutMs = Number(process.env.AGENT_YES_PROVISION_HOOK_TIMEOUT_MS) || 60_000;
  let code: number | null = null;
  try {
    // Recovered login-shell env (freshAgentEnv), NOT the daemon's raw env: the
    // oxmgr/launchd daemon runs with a minimal PATH (/usr/bin:/bin:…) that lacks
    // Homebrew/bun/etc., so `gh`/`git` would be "command not found" and `set -e`
    // would deny EVERY provision. freshAgentEnv re-derives the user's real PATH
    // (as a fresh terminal would) while preserving HOME — so the hook finds `gh`
    // and its credential store. `set -e` so any failing step denies the provision.
    const child = Bun.spawn([shell, "-c", `set -e\n${hook}`], {
      cwd,
      env: { ...ownEnv(freshAgentEnv()), ...koho },
      stdin: "ignore",
      stdout: Bun.file(outPath),
      stderr: Bun.file(outPath),
    });
    code = await Promise.race([
      child.exited,
      new Promise<number>((r) => setTimeout(() => r(124), timeoutMs)),
    ]);
    if (code === 124) child.kill();
  } catch (e) {
    return { ran: true, ok: false, code: null, detail: (e as Error).message };
  }
  let detail = "";
  try {
    detail = (await Bun.file(outPath).text()).slice(0, 4096).trimEnd();
  } catch {
    /* no output captured */
  }
  await unlink(outPath).catch(() => {});
  return { ran: true, ok: code === 0, code, detail };
}

// ---------------------------------------------------------------------------
// ay serve install / uninstall / logs  (oxmgr daemon management)
// ---------------------------------------------------------------------------

const DAEMON_NAME = "agent-yes";

type DaemonManager = { id: "oxmgr" | "pm2"; bin: string };

// Parse an `oxmgr --version` line ("oxmgr 0.4.0+winfix") and decide whether the
// build carries the Windows daemon-socket-inheritance fix. oxmgr's daemon talks
// over a fixed TCP port; on stock builds <= 0.4.0 a crashed daemon leaves that
// listener inherited by a managed child (bInheritHandles) onto a dead PID, which
// wedges every subsequent oxmgr command with "daemon did not become ready in
// time". The fix clears HANDLE_FLAG_INHERIT on the listeners and ships as the
// `+winfix` build-metadata tag on the fork (snomiao/OxMgr,
// fix/windows-daemon-socket-inheritance), and is assumed present in any release
// strictly newer than the last wedged stock build (0.4.0) once it's upstreamed.
// Split out from the probe so it's unit-testable without spawning.
export function oxmgrVersionHasWindowsFix(versionOutput: string): boolean {
  const m = /(\d+)\.(\d+)\.(\d+)(?:[-+]([0-9A-Za-z.-]+))?/.exec(versionOutput);
  if (!m) return false;
  const build = m[4] ?? "";
  if (/winfix/i.test(build)) return true;
  const [maj, min, pat] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (maj !== 0) return maj > 0; // 1.x.x and up → fix assumed upstreamed
  if (min !== 4) return min > 4; // 0.5.x+ → assumed upstreamed
  return pat > 0; // 0.4.1+ → assumed upstreamed; 0.4.0 and earlier still wedge
}

// Probe the installed oxmgr for the Windows fix (cheap synchronous
// `oxmgr --version`, cached for the process lifetime). On any probe failure we
// treat it as UNFIXED so a broken/ancient oxmgr can't wedge Windows — the caller
// falls back to pm2.
let oxmgrWinFixCache: boolean | undefined;
function oxmgrHasWindowsFix(bin: string): boolean {
  if (oxmgrWinFixCache !== undefined) return oxmgrWinFixCache;
  try {
    const out = execFileSync(bin, ["--version"], {
      encoding: "utf-8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
      env: liveEnv() as NodeJS.ProcessEnv,
      cwd: ownCwd(),
    });
    oxmgrWinFixCache = oxmgrVersionHasWindowsFix(out);
  } catch {
    oxmgrWinFixCache = false;
  }
  return oxmgrWinFixCache;
}

// Pick the process manager used to daemonize `ay serve`. oxmgr is the default
// everywhere — including Windows, now that its daemon-socket-inheritance wedge is
// fixed (see oxmgrVersionHasWindowsFix). The one Windows caveat: only PREFER
// oxmgr there when the installed build actually carries the fix; stock builds
// <= 0.4.0 still wedge, so on those we fall back to pm2 (whose named-pipe daemon
// never had that failure mode) and keep oxmgr only as a last resort if pm2 is
// absent. AGENT_YES_DAEMON_MANAGER=pm2|oxmgr forces a choice (bypasses the probe).
function resolveDaemonManager(): DaemonManager | null {
  const oxmgrBin = resolveOxmgrBin();
  const pm2Bin = ownWhich("pm2");
  const override = process.env.AGENT_YES_DAEMON_MANAGER?.toLowerCase();
  if (override === "pm2") return pm2Bin ? { id: "pm2", bin: pm2Bin } : null;
  if (override === "oxmgr") return oxmgrBin ? { id: "oxmgr", bin: oxmgrBin } : null;
  const oxmgr: DaemonManager | null = oxmgrBin ? { id: "oxmgr", bin: oxmgrBin } : null;
  const pm2: DaemonManager | null = pm2Bin ? { id: "pm2", bin: pm2Bin } : null;
  // On Windows, demote oxmgr below pm2 unless it's the winfix build.
  const winWedge = process.platform === "win32" && oxmgr && !oxmgrHasWindowsFix(oxmgr.bin);
  const order: Array<DaemonManager | null> = winWedge ? [pm2, oxmgr] : [oxmgr, pm2];
  return order.find((m): m is DaemonManager => !!m) ?? null;
}

// Should `ay serve install` bootstrap oxmgr even though a working pm2 already
// resolved? oxmgr is the daemon manager; pm2 is only a fallback. A box that got
// pm2 earlier (before oxmgr bootstrapping worked, or a glibc fallback) would
// otherwise stay on pm2 forever, because resolveDaemonManager happily picks it.
// So when pm2 won only because oxmgr is ABSENT, try installing oxmgr first; if
// that fails (glibc < 2.39, offline) we keep pm2. Not on Windows (pm2 is still
// preferred there without the winfix build), not when the user forced a manager,
// not when bootstrapping is disabled.
export function shouldBootstrapOxmgrOverPm2(opts: {
  resolved: "oxmgr" | "pm2" | null;
  oxmgrPresent: boolean;
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
}): boolean {
  if (opts.resolved !== "pm2" || opts.oxmgrPresent) return false;
  if (opts.platform === "win32") return false;
  if (opts.env.AGENT_YES_DAEMON_MANAGER) return false;
  if (opts.env.AGENT_YES_NO_PM_BOOTSTRAP === "1") return false;
  return true;
}

// Our daemon's entry in `pm2 jlist` output: its serve args (leading "serve"
// stripped), the env and the directory pm2 holds for it, and whether it's
// online. null when the output doesn't parse or has no `agent-yes` entry. Used
// both to read a pm2 daemon and to migrate one to oxmgr with the same args and
// forwarded env.
export function parsePm2Daemon(jlist: string): {
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  online: boolean;
} | null {
  try {
    const list = JSON.parse(jlist) as Array<{
      name?: string;
      pm2_env?: {
        args?: unknown;
        status?: string;
        pm_cwd?: string;
        env?: Record<string, unknown>;
      };
    }>;
    if (!Array.isArray(list)) return null;
    const proc = list.find((x) => x?.name === DAEMON_NAME);
    if (!proc) return null;
    const raw = proc.pm2_env?.args;
    const a = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
    const env = Object.fromEntries(
      Object.entries(proc.pm2_env?.env ?? {}).filter(
        (e): e is [string, string] => typeof e[1] === "string",
      ),
    );
    return {
      // pm2 may list the script path first (script, "serve", ...flags): keep what follows "serve"
      args: a.includes("serve") ? a.slice(a.indexOf("serve") + 1) : a,
      env,
      cwd: proc.pm2_env?.pm_cwd,
      online: proc.pm2_env?.status === "online",
    };
  } catch {
    return null;
  }
}

// Ask a JS package manager for its global bin dir, so a binary we just
// `-g`-installed is discoverable in THIS process even though a fresh login
// shell hasn't added that dir to PATH yet (setup.sh warns about exactly this).
//   - bun: `bun pm bin -g` prints the dir directly.
//   - npm: `npm prefix -g` prints the prefix; the bin lives at <prefix>/bin.
async function globalBinDir(
  installer: string[],
  { cwd, env }: { cwd: string; env: Record<string, string> },
): Promise<string | null> {
  const isBun = installer[1] === "add";
  const query = isBun ? [installer[0]!, "pm", "bin", "-g"] : [installer[0]!, "prefix", "-g"];
  const p = Bun.spawn(query, { stdout: "pipe", stderr: "ignore", cwd, env });
  if ((await p.exited) !== 0) return null;
  const out = (await new Response(p.stdout).text()).trim();
  if (!out) return null;
  return isBun ? out : path.join(out, "bin");
}

// Did an exec attempt die because `env` couldn't find a node runtime? macOS/BSD
// env says `env: node: No such file or directory`, GNU coreutils quotes it
// (`env: 'node': …`), Windows cmd says `'node' is not recognized`.
export function isNoNodeExecError(stderr: string): boolean {
  return (
    /env: '?node'?: No such file or directory/.test(stderr) ||
    /'node' is not recognized/.test(stderr)
  );
}

// Probe one manager binary with `--version`, capturing stderr so a failure can
// be diagnosed (glibc mismatch vs missing node runtime vs anything else).
// LC_ALL=C pins env(1)/libc error text to English so isNoNodeExecError's
// patterns hold on localized systems.
async function managerProbe(mgr: DaemonManager): Promise<{ ok: boolean; stderr: string }> {
  try {
    const p = Bun.spawn([mgr.bin, "--version"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      env: { ...liveEnv(), LC_ALL: "C" },
      cwd: ownCwd(),
    });
    // Bounded: a launcher that never execs must not hang every `ay serve …`.
    // On timeout the stderr read is abandoned, not awaited (see CLAUDE.md).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const code = await Promise.race([
      p.exited,
      new Promise<"timeout">((r) => {
        timer = setTimeout(() => r("timeout"), 10_000);
      }),
    ]);
    clearTimeout(timer);
    if (code === "timeout") {
      p.kill("SIGKILL");
      return { ok: false, stderr: `${mgr.bin} --version timed out` };
    }
    const stderr = await new Response(p.stderr).text();
    return { ok: (code ?? 1) === 0, stderr };
  } catch (e) {
    return { ok: false, stderr: String(e) };
  }
}

// Does this manager's binary actually execute? A `bun add -g oxmgr` can succeed
// yet leave a binary that can't run: oxmgr vendors a native binary requiring
// GLIBC_2.39, which a box like Debian 12 (glibc 2.36) lacks, so exec dies with
// "GLIBC_2.39 not found"; and on a node-less box the `env node` shebang itself
// fails (see ensureNodeRuntime, applied here so every probe self-heals). Probe
// with `--version`: exit 0 means runnable; a non-zero exit or spawn failure
// means the shim is on PATH but unusable.
// `bootstrap: false` (read-only callers) never writes the node→bun shim: a
// manager that only runs through a shim that isn't there yet counts as not runnable.
async function managerRunnable(mgr: DaemonManager, bootstrap = true): Promise<boolean> {
  await ensureNodeRuntime(undefined, { write: bootstrap });
  return (await managerProbe(mgr)).ok;
}

// Which manager is ACTUALLY running our daemon? `resolveDaemonManager` picks by
// PATH order without a liveness check, so after a bootstrap oxmgr→pm2 fallback a
// broken oxmgr shim (first on PATH) shadows the pm2 that really holds the daemon
// — making `ay serve status` report `manager: oxmgr / installed: no` while pm2
// serves. For reporting, probe each present manager and prefer the one that is
// runnable AND has our daemon registered; fall back to the first runnable one,
// else whatever resolveDaemonManager returns.
async function resolveActiveManager({ bootstrap = true } = {}): Promise<DaemonManager | null> {
  const oxmgr = resolveOxmgrBin();
  const pm2 = ownWhich("pm2");
  const present: DaemonManager[] = [];
  if (oxmgr) present.push({ id: "oxmgr", bin: oxmgr });
  if (pm2) present.push({ id: "pm2", bin: pm2 });
  let firstRunnable: DaemonManager | null = null;
  for (const m of present) {
    if (!(await managerRunnable(m, bootstrap))) continue;
    firstRunnable ??= m;
    if ((await readDaemonServeArgs(m)) !== null) return m; // this one holds the daemon
  }
  return firstRunnable ?? resolveDaemonManager();
}

// The install command for one PM package. oxmgr gets `--trust` under bun: its
// native binary arrives via the package's postinstall (scripts/install.js
// downloads the platform build), and bun BLOCKS lifecycle scripts of untrusted
// packages by default — which leaves a JS launcher that dies with "oxmgr binary
// is missing" and was the real reason bootstrap kept falling back to pm2 on
// fresh boxes. Re-adding with --trust also heals such a blocked install. pm2 is
// pure JS with no required scripts, so it stays untrusted. npm runs lifecycle
// scripts by default — no flag needed.
export function installerArgv(
  pkg: "oxmgr" | "pm2",
  bun: string | null,
  npm: string | null,
): string[] | null {
  if (bun) return [bun, "add", "-g", ...(pkg === "oxmgr" ? ["--trust"] : []), pkg];
  if (npm) return [npm, "install", "-g", pkg];
  return null;
}

// Install one PM package globally via the SAME JS package manager that installed
// `ay` (bun preferred, npm fallback — no Rust toolchain required, so a fresh
// Linux box with only bun from setup.sh works), then confirm the resulting
// binary actually execs. Returns a runnable manager, or null if the install
// failed or the binary can't run here (caller then tries the next candidate).
// The directory this runs in has no say in what is installed: see ownInstall.
async function installAndVerify(
  pkg: "oxmgr" | "pm2",
  toStderr = false,
): Promise<DaemonManager | null> {
  const installer = installerArgv(pkg, ownWhich("bun"), ownWhich("npm"));
  if (!installer) return null;
  // The node→bun shim must exist BEFORE the install, not just before the probe:
  // oxmgr's postinstall itself runs `node scripts/install.js` to fetch the
  // native binary, so on a bun-only box a missing shim silently skips the
  // download even when the script is trusted.
  await ensureNodeRuntime();
  const own = ownInstall();
  if (own.blocked !== null) {
    process.stderr.write(
      `ay serve install: not installing ${pkg} from this directory: ${own.blocked}\n`,
    );
    return null;
  }
  process.stderr.write(`ay serve install: installing ${pkg}…\n`);
  const code =
    (await Bun.spawn(installer, {
      stdio: ["ignore", toStderr ? 2 : "inherit", "inherit"],
      env: own.env,
      cwd: own.cwd,
    }).exited) ?? 1;
  if (code !== 0) {
    process.stderr.write(`ay serve install: '${installer.join(" ")}' failed (exit ${code})\n`);
    return null;
  }
  // The shim landed in the PM's global bin dir, which may not be on our PATH —
  // prepend it before resolving so Bun.which can see the fresh binary.
  const binDir = await globalBinDir(installer, own);
  if (binDir) process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH ?? ""}`;
  // ownWhich, not a bare Bun.which, which does not see a runtime
  // process.env.PATH update: the binary installed a moment ago was never found
  // and a fresh oxmgr install silently fell back to pm2.
  const bin = pkg === "oxmgr" ? resolveOxmgrBin() : ownWhich(pkg);
  if (!bin) return null;
  const mgr: DaemonManager = { id: pkg, bin };
  await ensureNodeRuntime();
  const probe = await managerProbe(mgr);
  if (!probe.ok) {
    // Name the ACTUAL reason from the probe's stderr. A missing node runtime
    // hits both managers identically (`env: node: No such file or directory` —
    // their bins are `#!/usr/bin/env node` scripts), and reporting that as a
    // "glibc mismatch" is nonsense on macOS where glibc doesn't exist. Only
    // blame glibc for an oxmgr that got PAST the shebang and died natively;
    // any other failure just gets the probe's own last stderr line — claiming
    // "no node runtime" here would be false, ensureNodeRuntime just provided one.
    const detailLine = probe.stderr.trim().split("\n").filter(Boolean).pop()?.slice(0, 160);
    const detail = detailLine ? ` — ${detailLine}` : "";
    const why = isNoNodeExecError(probe.stderr)
      ? `${pkg} needs a Node.js runtime (its bin is a '#!/usr/bin/env node' script) and none was found`
      : pkg === "oxmgr"
        ? `likely a native binary mismatch, e.g. glibc < 2.39 on Linux${detail}`
        : `exec probe failed${detail}`;
    process.stderr.write(
      `ay serve install: ${pkg} installed but can't exec here (${why})` +
        (pkg === "oxmgr" ? " — falling back to pm2\n" : "\n"),
    );
    return null;
  }
  return mgr;
}

// No usable process manager → bootstrap one so `ay serve install` works out of
// the box on a fresh machine. Try candidates in preference order (oxmgr first on
// non-Windows, pm2 first on Windows where oxmgr's TCP daemon socket wedges);
// each must actually EXEC, so a glibc-incompatible oxmgr transparently falls
// through to pm2 — pure JS, runs anywhere bun/node does. This is why the old
// `cargo install oxmgr`-only hint left serve-install dead on arrival on Linux.
// AGENT_YES_NO_PM_BOOTSTRAP=1 opts out.
// `toStderr`: the caller's stdout is JSON (`ay share new --json`), so the
// package manager's output goes to stderr.
async function bootstrapDaemonManager(toStderr = false): Promise<DaemonManager | null> {
  if (process.env.AGENT_YES_NO_PM_BOOTSTRAP === "1") return null;
  const candidates: Array<"oxmgr" | "pm2"> =
    process.platform === "win32" ? ["pm2", "oxmgr"] : ["oxmgr", "pm2"];
  for (const pkg of candidates) {
    const mgr = await installAndVerify(pkg, toStderr);
    if (mgr) return mgr;
  }
  return null;
}

// Resolve the argv that launches `ay serve …` from the daemon. The daemon's
// environment may not have ~/.bun/bin on PATH, so we use an absolute path.
// On Windows the `ay` bin is a self-contained launcher (ay.exe) we exec
// directly; on POSIX it's a `#!/usr/bin/env bun` script we run through bun.
// oxmgr takes its command as ONE string and shell-splits it, treating `\` as an
// escape — so a bare Windows path arrives with every separator eaten
// (`C:\Users\…\ay.exe` → `C:Users…ay.exe` → "failed to spawn"). Double-quoting
// suppresses the escape handling, so quote any arg carrying a backslash or a
// space. pm2 is unaffected: it gets program + args as separate argv entries.
export function oxmgrCmd(argv: string[]): string {
  return argv.map((a) => (/[\\\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(" ");
}

/**
 * The argv a daemon manager runs for `ay serve …`. Pure so the contract is
 * testable: `which` is the `ay` on PATH (or null), `script` is THIS process's
 * own entry (`process.argv[1]`, always present), `realpath` resolves symlinks.
 *
 * Never bake in the `~/.bun/bin/ay` symlink: `bun add -g` removes and recreates
 * it on every upgrade, and some images ship without it until the first update
 * — a manager that stored it then restarts into ENOENT thousands of times.
 * Resolve to the real file instead, and when nothing is on PATH fall back to
 * the script running this very install (never a bare `ay`, which a manager's
 * minimal PATH cannot resolve). On POSIX the entry is a `#!/usr/bin/env bun`
 * script run via bun; on Windows it is a self-contained exe.
 */
export function serveLauncher(opts: {
  which: string | null;
  script: string | undefined;
  execPath: string;
  platform: NodeJS.Platform;
  realpath: (p: string) => string;
}): string[] {
  const resolve = (p: string) => {
    try {
      return opts.realpath(p);
    } catch {
      return p;
    }
  };
  const real = opts.which ? resolve(opts.which) : opts.script ? resolve(opts.script) : null;
  if (!real) return ["ay"];
  // The link is resolved here, so the native command behind it shows only now.
  const entry = ayScript(real);
  if (opts.platform === "win32")
    return /\.(exe|cmd|bat)$/i.test(entry) ? [entry] : [opts.execPath, entry];
  return [opts.execPath, entry];
}

function ayServeArgv(args: string[]): string[] {
  const launcher = serveLauncher({
    which: ayScriptOnPath() ?? null,
    script: process.argv[1],
    execPath: process.execPath,
    platform: process.platform,
    realpath: realpathSync,
  });
  return [...launcher, "serve", ...args];
}

// The Task Scheduler entry `ayrs serve install` registered before the daemon
// moved under oxmgr. A leftover one keeps hosting the WebRTC room, and the new
// daemon then waits forever on "another ayrs host is already serving room …".
// Mirrors rs/src/serve/service.rs LABEL / uninstall_quiet.
export const LEGACY_AYRS_TASK = "com.snomiao.ayrs-serve";

export function legacyAyrsTaskArgv(step: "query" | "end" | "delete"): string[] {
  const base = ["schtasks", `/${step}`, "/tn", LEGACY_AYRS_TASK];
  return step === "query" ? [...base, "/fo", "LIST"] : step === "delete" ? [...base, "/f"] : base;
}

// `out`: where the notice goes — stderr when install's caller wants stdout to
// stay one JSON document (`ay share new --json`, see ServeCmdOptions).
export async function stopLegacyAyrsTask(
  out: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  if (process.platform !== "win32") return;
  if ((await spawnExit(legacyAyrsTaskArgv("query"))) !== 0) return; // not registered
  out.write(
    `stopping legacy scheduled task '${LEGACY_AYRS_TASK}' (it would keep hosting the WebRTC room)\n`,
  );
  await spawnExit(legacyAyrsTaskArgv("end"));
  // `/end` stops only the program the task started, which may not be the daemon.
  if (!(await endLegacyAyrsDaemon(agentYesHome())))
    out.write("⚠ the old ayrs daemon is still running and keeps its WebRTC room\n");
  await spawnExit(legacyAyrsTaskArgv("delete"));
}

// Per-user login auto-start entry on Windows. pm2 core has no Windows startup
// integration (`pm2 startup` errors "Init system not found"), so we register a
// HKCU Run value that runs `pm2 resurrect` at login — no admin, removed on
// uninstall. HKCU (not HKLM) keeps it user-scoped and admin-free.
const WIN_RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const WIN_RUN_VALUE = DAEMON_NAME;

// Register the daemon to come up automatically. The *scope* is per-platform by
// design: Linux → at system boot (before login); macOS/Windows → at user login.
//   - Linux (oxmgr): `oxmgr service install` wires a systemd **--user** unit,
//     which on its own only starts after the user logs in. To make it start at
//     boot without requiring root (no system-scope unit, no sudo), we also
//     `loginctl enable-linger`, which keeps the user's systemd instance — and
//     thus our service — running from boot. Best-effort; linger failing just
//     downgrades us to login-scope.
//   - Windows (oxmgr): `oxmgr service install` registers a Task Scheduler
//     ONLOGON task (`oxmgr daemon run`); on login the daemon comes up and
//     restarts our `--restart always` managed process. This is oxmgr's native
//     Windows persistence — no HKCU Run entry / `resurrect` needed (that path is
//     pm2-only, below). Handled by the shared oxmgr branch — no Windows special-
//     casing in the code, just in the receipt wording.
//   - Windows (pm2, fallback when oxmgr lacks the winfix build): pm2 core can't
//     install a startup hook here, so we save the process list and add a HKCU Run
//     entry that runs `pm2 resurrect` at login.
//   - macOS (pm2): `pm2 startup` wires a launchd agent (best-effort).
// Idempotent and best-effort: returns false on failure without aborting the
// install — the process is still crash-managed, just not boot/login-persistent.
async function ensureBootAutostart(mgr: DaemonManager): Promise<boolean> {
  try {
    if (mgr.id === "oxmgr") {
      // Skip `service install` when the service is ALREADY registered: re-running
      // it re-bootstraps the oxmgr daemon, which restarts every managed process —
      // it once took down a VS Code serve-web session on each `ay serve install`.
      // `oxmgr service status` exits 0 only when already installed.
      // oxmgr's --system defaults to "auto" (launchd/systemd/Task Scheduler); it's
      // a `service`-level flag, so it goes before the subcommand, not after.
      const installed =
        (await spawnExit([mgr.bin, "service", "status"])) === 0 ||
        (await spawnExit([mgr.bin, "service", "install"])) === 0;
      if (installed && process.platform === "linux") {
        // Upgrade login-scope → boot-scope: linger starts the user manager at boot.
        await spawnExit(["loginctl", "enable-linger", userInfo().username]);
      }
      return installed;
    }
    // pm2: persist the current process list first — boot/login resurrect reads it.
    if ((await spawnExit([mgr.bin, "save"])) !== 0) return false;
    if (process.platform === "win32") {
      // pm2 has no Windows startup integration — add a HKCU Run entry ourselves.
      const data = mgr.bin.includes(" ") ? `"${mgr.bin}" resurrect` : `${mgr.bin} resurrect`;
      return (
        (await spawnExit([
          "reg",
          "add",
          WIN_RUN_KEY,
          "/v",
          WIN_RUN_VALUE,
          "/t",
          "REG_SZ",
          "/d",
          data,
          "/f",
        ])) === 0
      );
    }
    // macOS (and any non-Windows pm2 install): pm2 startup wires the init script
    // (may need sudo; best-effort).
    return (await spawnExit([mgr.bin, "startup"])) === 0;
  } catch {
    return false;
  }
}

// How long one process-manager command may take before we give up on it. A
// manager talks to its long-lived daemon over a socket; a wedged daemon (or a
// launcher that never execs) must not leave `ay serve …` hanging with no output.
export const MANAGER_TIMEOUT_MS = Number(ownValue("AGENT_YES_MANAGER_TIMEOUT_MS")) || 60_000;

/** Exit code reported for a manager command killed by MANAGER_TIMEOUT_MS. */
export const MANAGER_TIMED_OUT = 124;

/**
 * Run a process-manager command with a deadline: kill it and resolve
 * MANAGER_TIMED_OUT when it overruns, so no caller can hang forever. With
 * `capture`, stdout is collected — but on the timeout path the read is
 * abandoned, never awaited: a grandchild that inherited the pipe can keep it
 * open long after the kill (see CLAUDE.md).
 */
export async function runManagerCmd(
  cmd: string[],
  opts: {
    capture?: boolean;
    timeoutMs?: number;
    maxBytes?: number;
    stdio?: "ignore" | "inherit" | "stderr";
    /** The child's env; liveEnv() when not given. It runs in ownCwd() either way. */
    env?: Record<string, string | undefined>;
  } = {},
): Promise<{ code: number; stdout: string; timedOut: boolean }> {
  const timeoutMs = opts.timeoutMs ?? MANAGER_TIMEOUT_MS;
  let p: ReturnType<typeof Bun.spawn>;
  try {
    // "stderr": like "inherit", with the child's stdout on our stderr (fd 2).
    const out = opts.capture ? "pipe" : opts.stdio === "stderr" ? 2 : (opts.stdio ?? "ignore");
    p = Bun.spawn(cmd, {
      stdin: "ignore",
      stdout: out,
      stderr: opts.stdio === "inherit" || opts.stdio === "stderr" ? "inherit" : "ignore",
      env: opts.env ?? liveEnv(),
      cwd: ownCwd(),
    });
  } catch {
    return { code: 1, stdout: "", timedOut: false };
  }
  // Bounded by the child's exit, not EOF: a client that cold-starts its daemon
  // (`oxmgr list`, `pm2 jlist`) leaves the daemon holding this pipe forever.
  const textResult = opts.capture
    ? readUntilExit(
        p.stdout as ReadableStream<Uint8Array>,
        p.exited,
        undefined,
        opts.maxBytes,
      ).then(
        (stdout) => ({ ok: true as const, stdout }),
        (error: unknown) => ({ ok: false as const, error }),
      )
    : Promise.resolve({ ok: true as const, stdout: "" });
  const overflow = textResult.then((r) =>
    r.ok ? new Promise<never>(() => {}) : ("overflow" as const),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((r) => {
    timer = setTimeout(() => r("timeout"), timeoutMs);
  });
  const res = await Promise.race([p.exited, timedOut, overflow]);
  clearTimeout(timer);
  if (res === "overflow") {
    try {
      p.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    const r = await textResult;
    throw r.ok ? new Error("stdout exceeded maxBytes") : r.error;
  }
  if (res === "timeout") {
    try {
      p.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    return { code: MANAGER_TIMED_OUT, stdout: "", timedOut: true };
  }
  const captured = await textResult;
  if (!captured.ok) throw captured.error;
  return { code: res ?? 1, stdout: captured.stdout, timedOut: false };
}

async function spawnExit(cmd: string[]): Promise<number> {
  return (await runManagerCmd(cmd)).code;
}

// The `serve` args the running daemon was started with, so a bare
// `ay serve install` can re-launch with the SAME args. null when no daemon is
// registered. oxmgr stores the full command line (`… ay serve --share`); pm2
// keeps the post-`--` argv in pm2_env.args (with a leading "serve" we strip).
async function readDaemonServeArgs(mgr: DaemonManager): Promise<string[] | null> {
  try {
    if (mgr.id === "oxmgr") {
      const r = await runManagerCmd([mgr.bin, "status", DAEMON_NAME], { capture: true });
      if (r.code !== 0) return null;
      // Its state file has the arguments one by one; `status` prints them with
      // spaces between, whatever is in them.
      const words = (await oxmgrStoredCommands()).find((x) => x.name === DAEMON_NAME)?.words;
      if (words?.includes("serve")) return words.slice(words.indexOf("serve") + 1);
      const out = r.stdout;
      const m = /Command:\s*(.+)/.exec(out);
      if (!m) return null;
      const after = /\bserve\b\s*(.*)$/.exec(m[1]!.trim());
      return after ? after[1]!.split(/\s+/).filter(Boolean) : [];
    }
    const r = await runManagerCmd([mgr.bin, "jlist"], { capture: true });
    if (r.code !== 0) return null;
    return parsePm2Daemon(r.stdout)?.args ?? null;
  } catch {
    return null;
  }
}

// The env map oxmgr holds for our daemon, so a re-install keeps the settings
// forwarded last time. `oxmgr list --json` redacts env, so read oxmgr's own
// state file: $OXMGR_HOME/state.json, else `dirs::data_local_dir()/oxmgr`
// (oxmgr's src/config.rs, unchanged from 0.0.3 to 0.7.0). On Windows that is
// %LOCALAPPDATA%\oxmgr; %APPDATA%\oxmgr is only a fallback for a file found
// there and not under LOCALAPPDATA (what earlier agent-yes versions read).
// Best-effort: {} when absent or unreadable (then only the current env is
// forwarded). A .env file has no say in where it is: what is in it is registered.
export function oxmgrStatePath(
  env: Record<string, string | undefined> = ownEnv(),
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  exists: (p: string) => boolean = existsSync,
): string {
  if (env.OXMGR_HOME) return path.join(env.OXMGR_HOME, "state.json");
  const state = (data: string) => path.join(data, "oxmgr", "state.json");
  if (platform === "win32") {
    const local = state(env.LOCALAPPDATA || path.join(home, "AppData", "Local"));
    const roaming = state(env.APPDATA || path.join(home, "AppData", "Roaming"));
    return !exists(local) && exists(roaming) ? roaming : local;
  }
  return state(
    platform === "darwin"
      ? path.join(home, "Library", "Application Support")
      : (env.XDG_DATA_HOME ?? path.join(home, ".local", "share")),
  );
}

/**
 * What oxmgr holds, read from its state file: the name of each entry and the
 * words of its command. oxmgr keeps the program and its arguments apart and
 * already split (`command`, `args`), in this file as in `oxmgr list --json`.
 * [] when the file is not there or is not what oxmgr writes.
 *
 * For the callers that must not start anything (ts/nativeMigration.ts). Every
 * oxmgr command that needs the daemon starts it when it is not running, and a
 * daemon that did not stop cleanly then starts every entry whose desired
 * state is running, each `ay schedule` agent among them (seen with oxmgr
 * 0.4.0 and 0.7.0). `oxmgr list --json` came with 0.5.0, besides.
 */
export async function oxmgrStoredCommands(
  statePath: string = oxmgrStatePath(),
): Promise<{ name: string; words: string[] }[]> {
  let processes: unknown;
  try {
    processes = (JSON.parse(await readFile(statePath, "utf-8")) as { processes?: unknown } | null)
      ?.processes;
  } catch {
    return [];
  }
  if (!Array.isArray(processes)) return [];
  return processes.flatMap(
    (entry: { name?: unknown; command?: unknown; args?: unknown } | null) => {
      if (typeof entry?.name !== "string" || typeof entry.command !== "string") return [];
      const args = Array.isArray(entry.args)
        ? entry.args.filter((arg): arg is string => typeof arg === "string")
        : [];
      return [{ name: entry.name, words: [entry.command, ...args] }];
    },
  );
}

/**
 * The env the process manager hands our daemon: oxmgr's per-process map, or
 * the env pm2 captured from the shell that registered it. null when it can't
 * be read: unknown, which a caller that relies on it must not treat as empty.
 */
export async function readServeDaemonEnv(): Promise<Record<string, string> | null> {
  const mgr = await resolveActiveManager();
  if (!mgr) return null;
  if (mgr.id === "oxmgr") {
    try {
      const state = JSON.parse(await readFile(oxmgrStatePath(), "utf-8")) as {
        processes?: Array<{ name?: string; env?: Record<string, unknown> }>;
      };
      const proc = state.processes?.find((x) => x.name === DAEMON_NAME);
      if (!proc) return null;
      return Object.fromEntries(
        Object.entries(proc.env ?? {}).filter(
          (e): e is [string, string] => typeof e[1] === "string",
        ),
      );
    } catch {
      return null;
    }
  }
  const r = await runManagerCmd([mgr.bin, "jlist"], { capture: true }).catch(() => null);
  return r?.code === 0 ? (parsePm2Daemon(r.stdout)?.env ?? null) : null;
}

/** Whether both paths lead to one file or directory. */
function sameFile(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
}

/** The env and the directory oxmgr starts our daemon with; `{ env: {} }` when it has none. */
export async function readOxmgrDaemon(): Promise<{ env: Record<string, string>; cwd?: string }> {
  try {
    const state = JSON.parse(await readFile(oxmgrStatePath(), "utf-8")) as {
      processes?: Array<{ name?: string; cwd?: unknown; env?: Record<string, unknown> }>;
    };
    const daemon = state.processes?.find((x) => x.name === DAEMON_NAME);
    return {
      env: Object.fromEntries(
        Object.entries(daemon?.env ?? {}).filter(
          (e): e is [string, string] => typeof e[1] === "string",
        ),
      ),
      cwd: typeof daemon?.cwd === "string" ? daemon.cwd : undefined,
    };
  } catch {
    return { env: {} };
  }
}

/**
 * `args` with the files they name (`--tls-cert`, `--tls-key`) as seen from
 * `dir`: an installed daemon is started in a directory of its own (ownHome).
 */
export function absoluteFileArgs(args: string[], dir: string): string[] {
  const flag = /^--tls-(cert|key)$/;
  return args.map((arg, i) => {
    const [, name, file] = /^(--tls-(?:cert|key)=)(.+)$/s.exec(arg) ?? [];
    if (name && file) return name + path.resolve(dir, file);
    return flag.test(args[i - 1] ?? "") ? path.resolve(dir, arg) : arg;
  });
}

/**
 * What `ay serve install` registers with the daemon manager:
 * - `logical`: the args as the user means them, room link included: the
 *   given args, else the previous registration's;
 * - `args`: the args the manager runs;
 * - `env`: the env oxmgr hands the daemon (pm2 captures the shell's own).
 *
 * Under oxmgr the room link goes into `env` (ROOM_LINK_ENV) next to a bare
 * --webrtc, because a command line shows it to every local user. An older
 * registration with the link in its args then differs, so a re-install
 * moves the link over. New args replace a registered link; without one, a
 * bare --webrtc hosts the runtime's persisted room.
 */
export function daemonRegistration(o: {
  manager: DaemonManager["id"];
  args: string[];
  priorArgs: string[] | null;
  priorEnv: Record<string, string>;
  env: Record<string, string | undefined>;
}): { logical: string[]; args: string[]; env: Record<string, string> } {
  const logical = o.args.length
    ? o.args
    : withRoomLink(o.priorArgs ?? [], o.priorEnv[ROOM_LINK_ENV]);
  if (o.manager !== "oxmgr") return { logical, args: logical, env: {} };
  const split = splitRoomLink(logical);
  // "" removes the name in daemonEnv, so a dropped link does not linger.
  const link = o.args.length || split.link ? { [ROOM_LINK_ENV]: split.link ?? "" } : {};
  return {
    logical,
    args: split.args,
    env: daemonEnv({ ...o.env, ...link }, carriedSettings(o.priorEnv)),
  };
}

/**
 * The AY_NAME the installed daemon runs with (its room member name): the
 * name, "" when the daemon has none (it goes by its hostname), or null when
 * it can't be read. oxmgr keeps the forwarded env in its state file, pm2 in
 * `jlist`. Read-only.
 */
export async function readDaemonName(): Promise<string | null> {
  const mgr = await resolveActiveManager({ bootstrap: false });
  if (!mgr) return null;
  let env: Record<string, unknown> | undefined;
  if (mgr.id === "oxmgr") {
    try {
      const state = JSON.parse(await readFile(oxmgrStatePath(), "utf-8")) as {
        processes?: Array<{ name?: string; env?: Record<string, unknown> }>;
      };
      const proc = state.processes?.find((x) => x.name === DAEMON_NAME);
      env = proc ? (proc.env ?? {}) : undefined;
    } catch {
      env = undefined;
    }
  } else {
    const r = await runManagerCmd([mgr.bin, "jlist"], { capture: true });
    env = (r.code === 0 && parsePm2Daemon(r.stdout)?.env) || undefined;
  }
  if (env === undefined) return null;
  return typeof env.AY_NAME === "string" ? env.AY_NAME.trim() : "";
}

/** The room settings a member reading its room from its own env needs (never forwarded by daemonEnv). */
const ENV_ROOM_NAMES = ["AY_ROOM_URL", "AY_ROOM", "AY_JOIN_SECRET"];

/**
 * The env for `pm2 start` when it replaces a pm2 daemon. pm2 runs the new
 * process with the env of the `pm2 start` command, so a reconfigure from a
 * shell without the daemon's settings (AY_NAME, AGENT_YES_ICE_*, CF_TURN_*;
 * for a `--webrtc --join` member with no link, its AY_ROOM_URL / AY_ROOM /
 * AY_JOIN_SECRET) would drop them. Carry the old entry's over; this shell's
 * own values win, and "" removes a name, as daemonEnv does for oxmgr.
 */
export function pm2StartEnv(
  live: Record<string, string | undefined>,
  prior: Record<string, string>,
  args: string[],
): Record<string, string | undefined> {
  const envRoom =
    args.includes("--join") &&
    args.some((a) => a === "--webrtc" || a === "--share") &&
    explicitWebrtcUrl(args) === undefined;
  const carried = (k: string) => isDaemonEnvName(k) || (envRoom && ENV_ROOM_NAMES.includes(k));
  const out: Record<string, string | undefined> = { ...live };
  for (const [k, v] of Object.entries(carriedSettings(prior)))
    if (carried(k) && out[k] === undefined) out[k] = v;
  for (const [k, v] of Object.entries(out)) {
    if (v === "" && carried(k)) delete out[k];
    // ay's names that describe one agent or one command (AGENT_YES_PID,
    // AY_TERM_TOKEN, a join secret …), as daemonEnv leaves them out for oxmgr.
    else if (/^(AGENT_YES|AY)_/.test(k) && !carried(k)) delete out[k];
  }
  return out;
}

// The daemon's serve args with its room link in place. Under oxmgr the link
// is registered in the daemon's env (ROOM_LINK_ENV) next to a bare --webrtc,
// not in its command line; put it back so callers read the room as before.
async function readDaemonLogicalArgs(mgr: DaemonManager): Promise<string[] | null> {
  const args = await readDaemonServeArgs(mgr);
  if (args === null || mgr.id !== "oxmgr") return args;
  return withRoomLink(args, (await readOxmgrDaemon()).env[ROOM_LINK_ENV]);
}

// Whether the daemon PROCESS is currently online per the manager. Distinct from
// `readDaemonServeArgs` (registered?) and from the HTTP probe (reachable?) — a
// webrtc-only daemon opens no port, so the manager's own view is the only way to
// know it's up. oxmgr: `status <name>` → "Status: running"; pm2: jlist status.
async function readDaemonRunning(mgr: DaemonManager): Promise<boolean> {
  try {
    if (mgr.id === "oxmgr") {
      const r = await runManagerCmd([mgr.bin, "status", DAEMON_NAME], { capture: true });
      if (r.code !== 0) return false;
      const out = r.stdout;
      return /^\s*Status:\s*running\b/im.test(out);
    }
    const r = await runManagerCmd([mgr.bin, "jlist"], { capture: true });
    if (r.code !== 0) return false;
    return parsePm2Daemon(r.stdout)?.online ?? false;
  } catch {
    return false;
  }
}

function portFromArgs(args: string[]): number | null {
  const m = /--port[=\s](\d+)/.exec(args.join(" "));
  return m ? Number(m[1]) : null;
}

function argsUsePortless(args: string[]): boolean {
  const wantsHttp =
    args.some((a) => a.startsWith("--http") || a.startsWith("--share")) ||
    !args.some((a) => a.startsWith("--webrtc"));
  return wantsHttp && portFromArgs(args) === null;
}

async function portlessAppPort(home: string = homedir()): Promise<number | null> {
  try {
    const routes = JSON.parse(
      await readFile(path.join(home, ".portless", "routes.json"), "utf-8"),
    ) as { hostname?: string; port?: number }[];
    const route = routes.find((r) => r.hostname === `${PORTLESS_APP_NAME}.localhost`);
    return typeof route?.port === "number" ? route.port : null;
  } catch {
    return null;
  }
}

// Local base URL of the installed daemon, for `ay callback` snippet endpoints:
// the portless console origin when the daemon runs portless, else the plain
// loopback origin for a fixed --port install. Null when no daemon is installed
// (callers must then pass --base explicitly).
export async function resolveLocalServeUrl(): Promise<string | null> {
  const mgr = await resolveActiveManager();
  const daemonArgs = mgr ? await readDaemonServeArgs(mgr) : null;
  if (daemonArgs === null) return null;
  if (argsUsePortless(daemonArgs)) {
    return (await resolvedPortlessConsoleUrl()).replace(/\/+$/, "");
  }
  const port = portFromArgs(daemonArgs);
  return port ? `http://127.0.0.1:${port}` : null;
}

const NATIVE_OXMGR_NAME = "ayrs-serve";

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function splitPosixWords(line: string): string[] {
  const words: string[] = [];
  let cur = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < line.length) cur += line[++i]!;
      else cur += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inWord) {
        words.push(cur);
        cur = "";
        inWord = false;
      }
      continue;
    }
    inWord = true;
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "\\" && i + 1 < line.length) cur += line[++i]!;
    else cur += ch;
  }
  if (inWord) words.push(cur);
  return words;
}

function splitCmdWords(line: string): string[] {
  // Drop output redirection (`>> ...` / `2>> ...`) outside quotes.
  const words: string[] = [];
  let cur = "";
  let inWord = false;
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuote) {
      if (ch === '"') inQuote = false;
      else if (ch === "%" && line[i + 1] === "%") {
        cur += "%";
        i++;
      } else cur += ch;
      continue;
    }
    if (ch === ">" || (ch === "2" && line[i + 1] === ">")) break;
    if (/\s/.test(ch)) {
      if (inWord) {
        words.push(cur);
        cur = "";
        inWord = false;
      }
      continue;
    }
    inWord = true;
    if (ch === '"') inQuote = true;
    else if (ch === "%" && line[i + 1] === "%") {
      cur += "%";
      i++;
    } else cur += ch;
  }
  if (inWord) words.push(cur);
  return words;
}

function normalizeNativeServeArgs(argv: string[], roomLink?: string): string[] | null {
  const serveIdx = argv.indexOf("serve");
  if (serveIdx === -1) return null;
  const raw = argv.slice(serveIdx + 1).map((a) => (a === "--webrtc=" ? "--webrtc" : a));
  const trimmedRoom = roomLink?.trim() || undefined;
  return withRoomLink(raw, trimmedRoom);
}

/**
 * Parse the serve arguments (plus any explicit `AY_WEBRTC_URL` room link) from a
 * native `ayrs-serve` unit definition (macOS launchd plist, Linux systemd unit,
 * or Windows Task Scheduler `.cmd` launcher). Pure so tests cover every OS format.
 */
export function parseNativeUnitArgs(
  unit: string,
  format: "plist" | "systemd" | "cmd",
): string[] | null {
  if (format === "plist") {
    const arrMatch = /<key>\s*ProgramArguments\s*<\/key>\s*<array>([\s\S]*?)<\/array>/i.exec(unit);
    if (!arrMatch) return null;
    const argv: string[] = [];
    for (const m of arrMatch[1]!.matchAll(/<string>([\s\S]*?)<\/string>/gi)) {
      argv.push(unescapeXml(m[1]!));
    }
    const envRe = new RegExp(
      `<key>\\s*${ROOM_LINK_ENV}\\s*<\\/key>\\s*<string>([\\s\\S]*?)<\\/string>`,
      "i",
    );
    const roomMatch = envRe.exec(unit);
    return normalizeNativeServeArgs(argv, roomMatch ? unescapeXml(roomMatch[1]!) : undefined);
  }

  if (format === "systemd") {
    let execLine: string | null = null;
    let roomLink: string | undefined;
    const prefix = `${ROOM_LINK_ENV}=`;
    for (const raw of unit.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith("ExecStart=")) {
        execLine = line.slice("ExecStart=".length).trim();
      } else if (line.startsWith('Environment="') && line.endsWith('"')) {
        const kv = line.slice('Environment="'.length, -1);
        if (kv.startsWith(prefix)) {
          roomLink = kv
            .slice(prefix.length)
            .replace(/\\([\\"])/g, "$1")
            .replace(/%%/g, "%");
        }
      } else if (line.startsWith(`Environment=${prefix}`)) {
        roomLink = line.slice(`Environment=${prefix}`.length).replace(/%%/g, "%");
      }
    }
    if (!execLine) return null;
    return normalizeNativeServeArgs(splitPosixWords(execLine), roomLink);
  }

  // Windows `.cmd` launcher generated by `ayrs serve install`
  let roomLink: string | undefined;
  let cmdLine: string | null = null;
  let afterRun = false;
  const setRe = new RegExp(`^set\\s+"${ROOM_LINK_ENV}=(.*)"$`, "i");
  for (const raw of unit.split(/\r?\n/)) {
    const line = raw.trim();
    const m = setRe.exec(line);
    if (m) {
      roomLink = m[1]!.replace(/%%/g, "%");
      continue;
    }
    if (/^:run$/i.test(line)) {
      afterRun = true;
      continue;
    }
    if (afterRun && line && !/^rem\b/i.test(line) && !line.startsWith(":")) {
      cmdLine = line;
      break;
    }
  }
  if (!cmdLine) return null;
  return normalizeNativeServeArgs(splitCmdWords(cmdLine), roomLink);
}

async function readNativeReceiptRunning(
  homeDir: string = agentYesHome(),
  alive: (pid: number) => boolean = isPidAlive,
): Promise<boolean> {
  try {
    const raw = JSON.parse(await readFile(path.join(homeDir, ".ayrs-serve.receipt"), "utf-8")) as {
      pid?: unknown;
    };
    return Number.isSafeInteger(raw?.pid) && (raw.pid as number) > 0 && alive(raw.pid as number);
  } catch {
    return false;
  }
}

async function readOxmgrEntryEnv(
  name: string,
  statePath: string = oxmgrStatePath(),
): Promise<Record<string, string>> {
  try {
    const state = JSON.parse(await readFile(statePath, "utf-8")) as {
      processes?: Array<{ name?: string; env?: Record<string, unknown> }>;
    };
    const entry = state.processes?.find((x) => x.name === name);
    return Object.fromEntries(
      Object.entries(entry?.env ?? {}).filter(
        (e): e is [string, string] => typeof e[1] === "string",
      ),
    );
  } catch {
    return {};
  }
}

/**
 * Inspect an installed native `ayrs-serve` OS service (launchd plist on macOS,
 * systemd --user unit or oxmgr `ayrs-serve` entry on Linux, Task Scheduler
 * `.cmd` launcher on Windows). Purely read-only: returns null immediately when
 * no native unit or `ayrs-serve` oxmgr entry exists on disk.
 */
export async function inspectNativeServeService(opts?: {
  platform?: NodeJS.Platform;
  home?: string;
  ayHome?: string;
  statusOut?: () => Promise<string>;
  pidAlive?: (pid: number) => boolean;
}): Promise<{ args: string[]; running: boolean } | null> {
  const plat = opts?.platform ?? process.platform;
  const userHome = opts?.home ?? homedir();
  const ayHome = opts?.ayHome ?? agentYesHome();
  let args: string[] | null = null;

  if (plat === "darwin") {
    const plistPath = path.join(userHome, "Library", "LaunchAgents", `${LEGACY_AYRS_TASK}.plist`);
    const unit = await readFile(plistPath, "utf-8").catch(() => null);
    if (unit !== null) args = parseNativeUnitArgs(unit, "plist");
  } else if (plat === "linux") {
    const unitPath = path.join(
      userHome,
      ".config",
      "systemd",
      "user",
      `${LEGACY_AYRS_TASK}.service`,
    );
    const unit = await readFile(unitPath, "utf-8").catch(() => null);
    if (unit !== null) args = parseNativeUnitArgs(unit, "systemd");
  } else if (plat === "win32") {
    const cmdPath = path.join(ayHome, `${LEGACY_AYRS_TASK}.cmd`);
    const script = await readFile(cmdPath, "utf-8").catch(() => null);
    if (script !== null) args = parseNativeUnitArgs(script, "cmd");
  }

  // Linux containers without a systemd --user bus register `ayrs-serve` in oxmgr.
  if (args === null && plat !== "win32") {
    const statePath = oxmgrStatePath(ownEnv(), plat, userHome);
    const entry = (await oxmgrStoredCommands(statePath)).find((e) => e.name === NATIVE_OXMGR_NAME);
    if (entry) {
      const env = await readOxmgrEntryEnv(NATIVE_OXMGR_NAME, statePath);
      const savedRoom =
        env[ROOM_LINK_ENV] ??
        (await readFile(path.join(ayHome, ".serve-room-link"), "utf-8").catch(() => "")).trim();
      args = normalizeNativeServeArgs(entry.words, savedRoom || undefined);
    }
  }

  if (args === null) return null;

  const statusOut = await (opts?.statusOut ? opts.statusOut() : ayrsOutput(["serve", "status"]));
  let running: boolean;
  if (statusOut.trim().length > 0) {
    running = parseNativeRunning(statusOut);
    // Localized Windows `schtasks` may not print English "Running"; fall back to
    // receipt PID only when Windows did NOT report an explicit stopped state.
    const explicitWindowsStopped =
      /state\s*=\s*not registered/i.test(statusOut) ||
      /^\s*Status:\s*(Ready|Disabled|Queued)\b/im.test(statusOut);
    if (!running && plat === "win32" && !explicitWindowsStopped) {
      running = await readNativeReceiptRunning(ayHome, opts?.pidAlive);
    }
  } else {
    running = await readNativeReceiptRunning(ayHome, opts?.pidAlive);
  }
  return { args, running };
}

/**
 * What `ay share` needs to know about this host's daemon: the args it was
 * installed with (null = none installed), whether its HTTP API answers, and the token.
 * `port` is the loopback HTTP port (fixed --port, else the portless backend).
 * Read-only: the token is "" when this host has none yet, and the HTTP probe
 * is skipped then; manager discovery writes no node→bun shim either.
 *
 * Also recognizes a native `ayrs-serve` OS service (launchd/systemd/Task Scheduler
 * or Linux oxmgr `ayrs-serve`), preferring whichever daemon is actually running
 * when an older stopped `agent-yes` registration sits beside a running native one.
 */
export async function inspectServeDaemon(): Promise<{
  args: string[] | null;
  port: number | null;
  httpUp: boolean; // answers /api/version on `port` (a webrtc-only daemon never does)
  running: boolean; // the manager or native OS supervisor reports the daemon online
  token: string;
  consoleUrl: string | null;
  manager: DaemonManager["id"] | "native" | null;
}> {
  const mgr = await resolveActiveManager({ bootstrap: false });
  const mgrArgs = mgr ? await readDaemonLogicalArgs(mgr) : null;
  const mgrRunning = mgrArgs !== null && (await readDaemonRunning(mgr!));
  const native = mgrRunning ? null : await inspectNativeServeService();

  let args: string[] | null;
  let running: boolean;
  let manager: DaemonManager["id"] | "native" | null;
  if (mgrArgs !== null && mgrRunning) {
    args = mgrArgs;
    running = true;
    manager = mgr!.id;
  } else if (native !== null && (native.running || mgrArgs === null)) {
    args = native.args;
    running = native.running;
    manager = "native";
  } else {
    args = mgrArgs;
    running = mgrRunning;
    manager = mgr?.id ?? null;
  }

  const token = (await loadTokenReadOnly()) ?? "";
  const portless = args !== null && argsUsePortless(args);
  const port = args === null ? null : portless ? await portlessAppPort() : portFromArgs(args);
  const httpUp =
    Boolean(token) && args !== null && (await fetchDaemonVersion(port, token)) !== null;
  const consoleUrl = portless ? await resolvedPortlessConsoleUrl(token || undefined) : null;
  return { args, port, httpUp, running, token, consoleUrl, manager };
}

/**
 * Best-effort HTTP base URL of the LOCAL running daemon, for CLI→daemon calls
 * (`ay widget`). More robust than resolveLocalServeUrl for UNMANAGED daemons: it
 * also reads the portless proxy backend port (~/.portless/routes.json) and the
 * PORT env, so a daemon started outside oxmgr (e.g. a portless wrapper that injects
 * PORT) is still found without the caller having to pass --base. Null if nothing
 * local is discoverable.
 */
export async function resolveDaemonHttpBase(): Promise<string | null> {
  const managed = await resolveLocalServeUrl();
  if (managed) return managed;
  // Unmanaged portless run: the real loopback backend is in the portless routes.
  const pport = await portlessAppPort();
  if (pport) return `http://127.0.0.1:${pport}`;
  // Last resort: an explicit port in the environment. (The token goes there, so
  // not to the port that a .env file gives the project's own server.)
  const envPort = ownValue("AGENT_YES_SERVE_PORT") || ownValue("PORT");
  if (envPort && /^\d+$/.test(envPort)) return `http://127.0.0.1:${envPort}`;
  return null;
}

async function warnStrayServeProcesses(): Promise<void> {
  const stray = await listStrayServeProcesses();
  if (stray.length === 0) return;
  const pids = stray.map((p) => p.pid);
  process.stderr.write(
    `warning: ${stray.length} unmanaged ay serve process(es) running (pid ${pids.join(
      ", ",
    )}) — they will fight the daemon for the WebRTC room; stop them: kill ${pids.join(" ")}\n`,
  );
}

// Which runtime a daemon registered with `args` hosts its room under — see
// serveRust.ts daemonShareRuntime; the binary check is the live one cmdServe makes.
// Fetches ayrs first when the daemon would (see ensureDaemonShareRuntime), so
// the room minted and printed here is the one the daemon then hosts.
async function daemonShareRuntime(args: string[]): Promise<"ts" | "rust"> {
  const { ensureDaemonShareRuntime } = await import("./serveRust.ts");
  const { ensureAyrsBinary } = await import("./rustBinary.ts");
  return ensureDaemonShareRuntime(args, () => ensureAyrsBinary());
}

// Ask the live daemon its version over the local HTTP API. null if it's not
// listening (webrtc-only) or too old to expose /api/version — both of which we
// treat as "outdated" so a re-install rolls it forward.
/** Why a version probe came back empty. "slow" is NOT "down" — see probeDaemon. */
export type DaemonProbe =
  | { kind: "ok"; version: string | null }
  | { kind: "slow" }
  | { kind: "down" };

// A loaded box answers /api/version in seconds, not milliseconds: the endpoint
// does almost nothing, but the process still has to be scheduled and paged in.
// Measured on this host under memory pressure: 1.1s for a no-op call. The old 3s
// budget turned that into `ay serve status` reporting "not reachable … (not
// running)" for a daemon that lsof showed LISTENING and answering — the most
// misleading moment possible, since a slow box is exactly when someone runs
// status. A refused connection fails instantly regardless, so a longer deadline
// only costs time in the case where waiting is the right answer.
const DAEMON_PROBE_TIMEOUT_MS = 15_000;

export async function probeDaemon(
  port: number | null,
  token: string,
  timeoutMs: number = DAEMON_PROBE_TIMEOUT_MS,
): Promise<DaemonProbe> {
  if (port === null) return { kind: "down" };
  try {
    const r = await ownFetch(`http://127.0.0.1:${port}/api/version`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return { kind: "down" };
    return { kind: "ok", version: ((await r.json()) as { version?: string }).version ?? null };
  } catch (e) {
    // AbortSignal.timeout aborts with a TimeoutError; anything else (ECONNREFUSED,
    // EHOSTUNREACH, a socket hangup) means nothing is listening there.
    const name = (e as { name?: string } | null)?.name;
    return name === "TimeoutError" || name === "AbortError" ? { kind: "slow" } : { kind: "down" };
  }
}

async function fetchDaemonVersion(port: number | null, token: string): Promise<string | null> {
  const p = await probeDaemon(port, token);
  return p.kind === "ok" ? p.version : null;
}

/**
 * The version the serve daemon of this machine answers with on its local
 * HTTP API, or null when none answers within `timeoutMs`.
 *
 * It asks where `ay serve status` asks (cmdServeStatus): the port in the
 * registered daemon's arguments, else the one portless routes to the console.
 * Unlike status it runs no process manager (see oxmgrStoredCommands for why):
 * the arguments come from oxmgr's state file. So a daemon that pm2 runs on a
 * fixed --port is not found here. (`home` is where portless keeps its routes,
 * replaceable in tests.)
 */
export async function runningDaemonVersion(
  timeoutMs: number,
  home: string = homedir(),
): Promise<string | null> {
  const token = await loadTokenReadOnly();
  if (!token) return null;
  const words =
    (await oxmgrStoredCommands()).find((entry) => entry.name === DAEMON_NAME)?.words ?? [];
  const serve = words.indexOf("serve");
  const args = serve < 0 ? [] : words.slice(serve + 1);
  // As in cmdServe: a webrtc-only server opens no port.
  const httpish =
    args.some((x) => x.startsWith("--http") || x.startsWith("--share")) ||
    !args.some((x) => x.startsWith("--webrtc"));
  if (!httpish) return null;
  const port = argsUsePortless(args) ? await portlessAppPort(home) : portFromArgs(args);
  const probe = await probeDaemon(port, token, timeoutMs);
  return probe.kind === "ok" ? probe.version : null;
}

// ay serve start | stop | restart — control the ALREADY-INSTALLED daemon's run
// state via the manager. Used by the tray's toggle and available on the CLI.
// Starting an unregistered daemon is a no-op with a hint to `install`.
// `restart` re-launches the registered command, so after an upgrade
// (`bun add -g agent-yes@…`) the daemon comes back on the new version.
export function managerRunStateArgv(
  mgr: DaemonManager,
  sub: "start" | "stop" | "restart",
): string[] {
  if (sub === "stop") return [mgr.bin, "stop", DAEMON_NAME];
  if (sub === "restart") return [mgr.bin, "restart", DAEMON_NAME];
  // pm2 restarts a stopped named proc with `start <name>`; oxmgr's `start` takes
  // a command, so an existing app is (re)started via `restart <name>`.
  return mgr.id === "oxmgr" ? [mgr.bin, "restart", DAEMON_NAME] : [mgr.bin, "start", DAEMON_NAME];
}

async function cmdServeStartStop(sub: "start" | "stop" | "restart"): Promise<number> {
  const mgr = await resolveActiveManager();
  if (!mgr) {
    process.stderr.write("ay serve " + sub + ": no process manager found (need pm2 or oxmgr)\n");
    return 1;
  }
  if ((await readDaemonServeArgs(mgr)) === null) {
    process.stderr.write(
      `ay serve ${sub}: '${DAEMON_NAME}' is not installed — run 'ay serve install' first\n`,
    );
    return 1;
  }
  const argv = managerRunStateArgv(mgr, sub);
  const r = await runManagerCmd(argv);
  if (r.timedOut) {
    process.stderr.write(
      `ay serve ${sub}: '${argv.join(" ")}' did not finish within ` +
        `${Math.round(MANAGER_TIMEOUT_MS / 1000)}s — the ${mgr.id} daemon may be wedged ` +
        `(set AGENT_YES_MANAGER_TIMEOUT_MS to wait longer)\n`,
    );
    return r.code;
  }
  const done = sub === "stop" ? "stopped" : sub === "restart" ? "restarted" : "started";
  if (r.code === 0) process.stdout.write(`${done} '${DAEMON_NAME}' (via ${mgr.id})\n`);
  else process.stderr.write(`ay serve ${sub}: manager command failed (exit ${r.code})\n`);
  return r.code;
}

// A runnable pm2 that still has our daemon registered (see the migration in
// cmdServeDaemon install). null when pm2 is absent, can't exec, or holds none.
async function readLegacyPm2Daemon(): Promise<{
  bin: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  online: boolean;
} | null> {
  const bin = ownWhich("pm2");
  if (!bin) return null;
  const pm2: DaemonManager = { id: "pm2", bin };
  if (!(await managerRunnable(pm2))) return null;
  const r = await runManagerCmd([bin, "jlist"], { capture: true });
  if (r.code !== 0) return null;
  const d = parsePm2Daemon(r.stdout);
  return d ? { bin, ...d } : null;
}

// The install receipt masks the token and the room link like `ay share` does
// (receiptMasked): `ay share new` says which, else stdout being a terminal or
// --show decides.
/**
 * `--show` out of the args a command will install as the daemon's, and
 * whether it was there. It is a display flag, never a serve flag.
 */
export function takeShowFlag(args: string[]): { args: string[]; show: boolean } {
  // Every spelling goes; `--show=false/0/no/off` stays off (showFlag).
  return { args: args.filter((a) => !/^--show(=.*)?$/.test(a)), show: showFlag(args) };
}

/**
 * The install receipt's secret-bearing lines: the token, and how to connect.
 * Masked, they name where the token lives and how to print it in full.
 */
export function renderReceiptSecrets(o: {
  token: string;
  tokenFile: string;
  mask: boolean;
  httpish: boolean;
  portless: boolean;
  localUrl: string | null;
  port: number | null;
}): string {
  let s = o.mask
    ? `token: ${MASK} (masked; it is in ${o.tokenFile}, and \`ay serve status --show\` prints it)\n\n`
    : `token: ${o.token}\n\n`;
  if (o.httpish) {
    if (o.portless)
      s += `  web console: ${o.mask && o.localUrl ? maskRemoteUrl(o.localUrl) : o.localUrl}\n`;
    else if (o.port !== null) {
      const t = o.mask ? "<token>" : o.token;
      s += `  ay ls   ${t}@<host>:${o.port}\n`;
      s += `  ay remote add <alias> http://${t}@<host>:${o.port}\n`;
    }
  }
  return s;
}

/** The install receipt's WebRTC link line; masked, it says how to print the link. */
export function renderReceiptShareLink(o: {
  link: string;
  mask: boolean;
  minted: boolean;
  roomFile: string;
}): string {
  return (
    (o.mask
      ? `\nshared over WebRTC (secret masked — \`ay serve status --show\` prints the link):\n` +
        `  ${maskRemoteUrl(o.link)}\n`
      : `\nshared over WebRTC — open this link (the token is eaten from the URL on open):\n` +
        `  ${o.link}\n`) +
    (o.minted
      ? `  (persistent room — same link across restarts; delete ~/.agent-yes/${o.roomFile} to rotate)\n`
      : ``)
  );
}

/**
 * Whether the install receipt masks the token and room link: what `ay share`
 * asked for when it drives the install, else `ay share`'s rule — in full on
 * a terminal, masked when stdout is not one (a pipe, a log, an agent's
 * shell), and in full anyway with --show.
 */
export function receiptMasked(
  explicit: boolean | undefined,
  show: boolean,
  stdoutIsTTY: boolean,
  env: Record<string, string | undefined> = {},
): boolean {
  return explicit ?? !revealSecrets(show, stdoutIsTTY, env);
}

async function cmdServeDaemon(
  sub: string,
  rawArgs: string[],
  opts: ServeCmdOptions = {},
): Promise<number> {
  const { args, show } = takeShowFlag(rawArgs);
  const maskSecrets = receiptMasked(opts.maskSecrets, show, !!process.stdout.isTTY, process.env);
  // Uninstall first, before any manager resolution/bootstrap: it must sweep
  // EVERY present manager, not just the currently-preferred one. After a
  // manager switch (pm2 → oxmgr via the --trust fix) the old manager still
  // holds a live daemon, and asking only the new one leaves that orphan
  // running — two processes then grab the same WebRTC room.
  // It also must never bootstrap-install a manager just to uninstall.
  if (sub === "uninstall") {
    const present: DaemonManager[] = [];
    const oxmgrBin = resolveOxmgrBin();
    const pm2Bin = ownWhich("pm2");
    if (oxmgrBin) present.push({ id: "oxmgr", bin: oxmgrBin });
    if (pm2Bin) present.push({ id: "pm2", bin: pm2Bin });
    let removed = 0;
    let failed = 0;
    for (const m of present) {
      if (!(await managerRunnable(m))) continue;
      if ((await readDaemonServeArgs(m)) === null) continue; // not registered here
      const del = await runManagerCmd([m.bin, "delete", DAEMON_NAME], { stdio: "inherit" });
      const code = del.code;
      if (code !== 0) {
        failed++;
        process.stderr.write(
          `ay serve uninstall: ${m.id} delete ${del.timedOut ? "timed out" : `failed (exit ${code})`}\n`,
        );
        continue;
      }
      removed++;
      process.stdout.write(`removed '${DAEMON_NAME}' from ${m.id}\n`);
      if (m.id === "pm2") {
        // Drop it from the persisted pm2 list too, so `pm2 resurrect` won't
        // revive it. --force is required: with the process list now empty, a
        // plain `pm2 save` REFUSES to overwrite the dump ("Nothing to save!
        // Please use --force") and the deleted daemon stays in dump.pm2 —
        // resurrect/startup would then boot it alongside the new manager's.
        await spawnExit([m.bin, "save", "--force"]);
        // Remove the Windows login auto-start entry we added at install time.
        if (process.platform === "win32")
          await spawnExit(["reg", "delete", WIN_RUN_KEY, "/v", WIN_RUN_VALUE, "/f"]);
      }
    }
    if (removed === 0 && failed === 0)
      process.stdout.write(`no '${DAEMON_NAME}' daemon registered with any manager\n`);
    await stopLegacyAyrsTask();
    await warnStrayServeProcesses();
    return failed ? 1 : 0;
  }

  // Prefer an already-installed manager — but only if it actually execs. A
  // glibc-incompatible oxmgr (Debian 12: GLIBC_2.39 not found) can sit on PATH
  // yet be unusable; treat it as absent so we bootstrap a working one instead of
  // handing serve-install a manager that dies at runtime. Otherwise bootstrap
  // (oxmgr→pm2 fallback) so a fresh box works out of the box.
  let mgr = resolveDaemonManager();
  if (mgr && !(await managerRunnable(mgr))) {
    process.stderr.write(
      `ay serve install: ${mgr.id} is on PATH but can't exec here — bootstrapping a working manager…\n`,
    );
    mgr = null;
  }
  if (
    sub === "install" &&
    shouldBootstrapOxmgrOverPm2({
      resolved: mgr?.id ?? null,
      oxmgrPresent: !!resolveOxmgrBin(),
      platform: process.platform,
      env: process.env,
    })
  ) {
    process.stderr.write(
      `ay serve install: oxmgr not found — installing it (the pm2 daemon, if any, is migrated)…\n`,
    );
    mgr = (await installAndVerify("oxmgr", opts.stdoutToStderr)) ?? mgr;
  }
  if (!mgr) mgr = await bootstrapDaemonManager(opts.stdoutToStderr);
  if (!mgr) {
    process.stderr.write(
      "ay serve install: no usable process manager (need oxmgr or pm2)\n" +
        "  - oxmgr: bun add -g oxmgr   (native binary; needs glibc ≥ 2.39 on Linux)\n" +
        "  - pm2:   bun add -g pm2     (pure JS; needs a node runtime — on a bun-only box\n" +
        "           ay auto-writes a node→bun shim into ~/.agent-yes/bin, so if you still\n" +
        "           see this, check that dir is writable or install node)\n",
    );
    return 1;
  }

  if (sub === "install") {
    const out = opts.stdoutToStderr ? process.stderr : process.stdout;
    const token = await loadOrCreateToken(undefined);

    // Re-running install rolls a stale daemon forward: reuse the args it was
    // started with (so a bare `ay serve install` stays "the same daemon"), unless
    // new args are given. The persisted room + token mean the share link is
    // unchanged across the restart.
    // --show is a display flag: an older ay registered it with the daemon, so
    // clean it out of what gets reused (the raw list still decides sameConfig,
    // so a stale --show triggers one cleaning reinstall).
    const rawPriorArgs = await readDaemonServeArgs(mgr);
    const priorArgs = rawPriorArgs && takeShowFlag(rawPriorArgs).args;
    // pm2 → oxmgr migration: a daemon still registered with pm2 while oxmgr is
    // the manager now. Carry its serve args (and ay's forwarded env) over so the
    // oxmgr daemon is "the same daemon" — the token and share room live in
    // ~/.agent-yes, so the share link stays valid. The pm2 entry is stopped
    // before the oxmgr start (both would fight for the WebRTC room) and only
    // deleted once oxmgr has it; if the oxmgr start fails it is restarted.
    const legacyPm2 = mgr.id === "oxmgr" ? await readLegacyPm2Daemon() : null;
    const cleanupMarker = path.join(agentYesHome(), ".pm2-migration-pending");
    const pendingCleanup = mgr.id === "oxmgr" && existsSync(cleanupMarker);
    const pm2Bin = legacyPm2?.bin ?? (pendingCleanup ? ownWhich("pm2") : null);
    if (pendingCleanup && !pm2Bin) {
      process.stderr.write(
        "ay serve install: PM2 cleanup is pending, but pm2 is unavailable; restore it and re-run install.\n",
      );
      return 1;
    }
    const migration: Pm2Migration | null = pm2Bin
      ? {
          pm2: pm2Bin,
          online: legacyPm2?.online ?? false,
          replacement: mgr.bin,
          run: async (argv) =>
            (await runManagerCmd(argv, { stdio: opts.stdoutToStderr ? "stderr" : "inherit" })).code,
          verify: async () => {
            // A successful `start` only registers the command. Require two running
            // observations so an immediately exiting replacement is not accepted.
            for (let i = 0; i < 10; i++) {
              if (await readDaemonRunning(mgr)) {
                await new Promise((resolve) => setTimeout(resolve, 300));
                if (await readDaemonRunning(mgr)) return true;
              }
              await new Promise((resolve) => setTimeout(resolve, 300));
            }
            return false;
          },
          replacementExists: async () => {
            const inventory = await runManagerCmd([mgr.bin, "list", "--json"], { capture: true });
            if (inventory.code !== 0) return null;
            try {
              const parsed: unknown = JSON.parse(inventory.stdout);
              const entries = Array.isArray(parsed)
                ? parsed
                : parsed && typeof parsed === "object" && "processes" in parsed
                  ? parsed.processes
                  : null;
              if (
                !Array.isArray(entries) ||
                entries.some((entry) => !entry || typeof entry.name !== "string")
              )
                return null;
              return entries.some((entry) => entry.name === DAEMON_NAME);
            } catch {
              return null;
            }
          },
          verifyOriginal: async () => {
            await new Promise((resolve) => setTimeout(resolve, 300));
            return readDaemonRunning({ id: "pm2", bin: pm2Bin });
          },
          pending: async (value) => {
            if (value) await writeFile(cleanupMarker, "cleanup\n", { mode: 0o600 });
            else
              await unlink(cleanupMarker).catch((error) => {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
              });
          },
          report: (message) => process.stderr.write(`ay serve install: ${message}\n`),
        }
      : null;
    // The daemon serves every directory, so none has a say in it: it is started
    // in ownHome(), where bun finds no .env and no bunfig.toml, with this shell's
    // settings and not those of a .env file here (ownEnv).
    //
    // oxmgr does not hand this shell's env to the process it runs, so forward
    // ay's own settings explicitly (see daemonEnv) and treat a changed set as a
    // config change. pm2 already captures the starting shell's env itself.
    const prior: { env: Record<string, string>; cwd?: string } | null =
      mgr.id === "pm2"
        ? priorArgs !== null
          ? await runManagerCmd([mgr.bin, "jlist"], { capture: true }).then((r) =>
              r.code === 0 ? parsePm2Daemon(r.stdout) : null,
            )
          : null
        : priorArgs !== null
          ? await readOxmgrDaemon()
          : legacyPm2;
    const heldEnv = prior ? absolute(prior.env, prior.cwd) : {};
    const priorEnv = mgr.id === "pm2" ? {} : heldEnv;
    // pm2 keeps the env the old entry was started with; `pm2 start` below
    // would otherwise give the new one only this shell's (see pm2StartEnv).
    const pm2PriorEnv = mgr.id === "pm2" ? heldEnv : {};
    const reusedArgs = priorArgs ?? (legacyPm2 ? takeShowFlag(legacyPm2.args).args : null);
    const {
      logical: logicalArgs,
      args: effArgs,
      env: effEnv,
    } = daemonRegistration({
      manager: mgr.id,
      args: absoluteFileArgs(args, process.cwd()),
      priorArgs: reusedArgs && absoluteFileArgs(reusedArgs, prior?.cwd ?? process.cwd()),
      priorEnv,
      env: ownEnv(),
    });
    // Older versions also registered what a .env file said, of the directory they
    // were run in. Of the settings this shell does not have, those that name a
    // program are left out (carriedSettings); the others may as well be the
    // user's, so they stay, and stderr says which.
    const startEnv = mgr.id === "pm2" ? pm2StartEnv(ownEnv(), pm2PriorEnv, effArgs) : effEnv;
    const before = Object.keys(heldEnv).filter(
      (name) => isDaemonEnvName(name) && heldEnv[name] && ownValue(name) === undefined,
    );
    const left = before.filter((name) => PROGRAMS.includes(name));
    if (left.length)
      process.stderr.write(
        `ay serve install: no longer registered: ${left.join(", ")} (export it in this shell to register it)\n`,
      );
    const doubtful = perhapsFromDotenv(
      before.filter((name) => startEnv[name] !== undefined),
      prior?.cwd,
    );
    if (doubtful.length)
      process.stderr.write(
        `ay serve install: still registered from before, though a .env file has the name too: ` +
          `${doubtful.join(", ")} (to drop them, run this in a directory without such a file: ` +
          `${doubtful.map((name) => `${name}= `).join("")}ay serve install)\n`,
      );
    const home = ownHome(startEnv.AGENT_YES_HOME);
    const current = getInstalledPackage().version;

    // WebRTC daemon: resolve the share link up front so we can print it on every
    // install path (fresh install, roll-forward, and the already-up-to-date no-op).
    // The link is a pure transform of the room URL, so the foreground install
    // command can show it even though the background daemon is what runs the bridge.
    // Resolve (and persist, when auto-minting) the room BEFORE spawning, so the
    // daemon reads the SAME ~/.agent-yes/.share-room and can't race us into minting
    // a divergent one. We print the link directly — the install receipt already
    // prints the bearer token, so the operator's terminal is the right trust scope
    // for a secret-bearing link (unlike the daemon's persisted logs, which omit it).
    const webrtcDaemon = effArgs.some((a) => a.startsWith("--webrtc") || a.startsWith("--share"));
    let shareLink: string | null = null;
    let shareLinkMinted = false; // auto-minted (persisted/rotatable) vs explicit URL
    // The daemon's `ay serve …` delegates to ayrs whenever it can (serveRust.ts),
    // and ayrs persists its room in a DIFFERENT file (.share-room-ayrs) — mint
    // and print from the file of the runtime that will actually host.
    let roomFile = ".share-room";
    // `--webrtc --join` with no link: the daemon reads the room from
    // AY_ROOM_URL / AY_ROOM and its join secret from AY_JOIN_SECRET. Those are
    // never forwarded (oxmgr would get them in its argv and state), so there is
    // no link to print here and nothing to mint.
    const envRoomJoin = webrtcDaemon && effArgs.includes("--join") && !explicitWebrtcUrl(effArgs);
    if (webrtcDaemon && !envRoomJoin) {
      try {
        const { loadOrCreateShareRoom, shareLinkFromRoomUrl, shareRoomFileName } =
          await import("./share.ts");
        const runtime = await daemonShareRuntime(logicalArgs);
        roomFile = shareRoomFileName(runtime);
        const explicit = explicitWebrtcUrl(logicalArgs);
        shareLink = shareLinkFromRoomUrl(
          explicit ?? (await loadOrCreateShareRoom(undefined, runtime)),
        );
        shareLinkMinted = !explicit;
      } catch {
        /* best effort — fall back to the .share-link file hint in emitShareLink */
      }
    }
    const emitShareLink = async () => {
      if (!webrtcDaemon) return;
      if (envRoomJoin) {
        out.write(
          `\njoining the room in AY_ROOM_URL as a member: the daemon must get AY_ROOM_URL\n` +
            `and AY_JOIN_SECRET from its own environment (they are not forwarded, to keep\n` +
            `them out of argv) — e.g. a systemd unit with EnvironmentFile=<0600 file>.\n`,
        );
        return;
      }
      if (shareLink) {
        out.write(
          renderReceiptShareLink({
            link: shareLink,
            mask: maskSecrets,
            minted: shareLinkMinted,
            roomFile,
          }),
        );
        // Offer to jump straight into the console (default yes); no-ops on a
        // non-TTY or headless box, leaving the link printed above.
        // Not when stdout is JSON: the offer is an interactive prompt on stdout.
        if (!opts.stdoutToStderr) {
          const { offerOpenInBrowser } = await import("./openBrowser.ts");
          await offerOpenInBrowser(shareLink);
        }
      } else
        out.write(
          `\nthe WebRTC share link carries a secret, so the daemon does NOT log it —\n` +
            `read it with \`ay share ls\`. The room persists in\n` +
            `~/.agent-yes/${roomFile}, so the link survives restarts.\n`,
        );
    };

    if (priorArgs !== null) {
      // A daemon already exists. Treat this as a no-op only when it's BOTH current
      // AND already running the requested config — otherwise a config change (e.g.
      // `install --webrtc` over an --http daemon, which the version probe still
      // reaches on the default port) would be silently ignored, and we'd print a
      // share link for a WebRTC bridge that isn't actually running. A bare re-run
      // passes no args, so effArgs === priorArgs and this stays a no-op as before.
      const sameConfig =
        // Older versions registered the directory they were run in.
        (prior?.cwd === undefined || sameFile(prior.cwd, home)) &&
        JSON.stringify(effArgs) === JSON.stringify(rawPriorArgs) &&
        JSON.stringify(effEnv) === JSON.stringify(daemonEnv({}, priorEnv)) &&
        // Filtering must also clean the stored registration, even when its
        // running version and the remaining settings are already current.
        !["AY_ROOM", "AY_ROOM_URL", "AY_JOIN_SECRET"].some((name) => Object.hasOwn(priorEnv, name));
      const daemonPort = argsUsePortless(effArgs) ? await portlessAppPort() : portFromArgs(effArgs);
      const runningVer = await fetchDaemonVersion(daemonPort, token);
      if (runningVer === current && sameConfig && !opts.reinstall) {
        if (migration && (legacyPm2 || pendingCleanup)) {
          if (!(await migration.verify())) {
            process.stderr.write(
              "ay serve install: replacement is not running; PM2 cleanup was not attempted.\n",
            );
            return 1;
          }
          if (legacyPm2) {
            const stopped = await stopPm2ForMigration(migration);
            if (stopped !== 0) return stopped;
          }
          const cleaned = await cleanupPm2Migration(migration, legacyPm2 !== null);
          if (cleaned !== 0) return cleaned;
        }
        await ensureBootAutostart(mgr);
        out.write(`'${DAEMON_NAME}' already running v${current} (up to date)\n`);
        await emitShareLink();
        return 0;
      }
      // Outdated, unreachable, or reconfigured → graceful roll-forward. `stop` sends
      // SIGTERM, which cmdServe handles cleanly (closing share peers so browsers
      // reconnect fast), then we re-create with the new binary/args.
      out.write(
        runningVer === current
          ? `reconfiguring '${DAEMON_NAME}' (serve args, directory or forwarded env changed)…\n`
          : `rolling '${DAEMON_NAME}' ${runningVer ? `v${runningVer}` : "(unknown)"} → v${current}…\n`,
      );
      await spawnExit([mgr.bin, "stop", DAEMON_NAME]);
      await spawnExit([mgr.bin, "delete", DAEMON_NAME]);
    }
    // A pre-oxmgr scheduled-task host left behind would keep the WebRTC room
    // and the new daemon would wait on it forever.
    await stopLegacyAyrsTask(out);
    if (legacyPm2) {
      out.write(`migrating '${DAEMON_NAME}' from pm2 to oxmgr (same args)…\n`);
      const stopped = await stopPm2ForMigration(migration!);
      if (stopped !== 0) return stopped;
    }
    await warnStrayServeProcesses();

    // oxmgr takes the command as one string; pm2 takes the binary plus its
    // args after `--`. Both auto-restart on crash by default (pm2) / via the
    // explicit flag (oxmgr).
    // Start the new daemon from a clean liveness slate. The watchdog registered
    // below (`ay serve healthcheck`) treats a MISSING .serve-heartbeat as healthy
    // and a stale one as wedged; a stamp left by a daemon that died — or by a
    // TypeScript daemon replaced by ayrs before ayrs wrote its own — would trip
    // the very first checks and put the fresh daemon into a restart loop.
    await unlink(heartbeatPath()).catch(() => {});
    const serveArgv = ayServeArgv(effArgs);
    // On Windows, interpose the window-less launcher so the manager (pm2/oxmgr)
    // doesn't flash a console window on each (re)start. `ay-spawn-hidden` is a
    // GUI-subsystem shim that starts the real `ay serve …` with CREATE_NO_WINDOW
    // and mirrors its lifetime/exit-code, so the manager still tracks it exactly.
    // Resolves to undefined off Windows or when the launcher isn't installed
    // (older builds / a release predating it) → fall back to the raw command.
    const spawnHidden = findSpawnHiddenLauncher();
    // The command the manager launches: unchanged normally, or the launcher
    // followed by the real argv when interposing. Split into program + args for
    // pm2 (which takes `<program> … -- <args>`); oxmgr takes it as one quoted
    // string via oxmgrCmd (see there for why bare backslashes can't be used).
    const managedArgv = spawnHidden ? [spawnHidden, ...serveArgv] : serveArgv;
    // WebRTC daemons get an oxmgr health watchdog: the native WebRTC stack can
    // freeze the JS event loop (host answers nobody, no in-process timer can
    // recover it), so an EXTERNAL probe of the serve heartbeat is the only thing
    // that can detect+restart it. 15s stale + 3 misses at 10s ≈ 45s to auto-recover.
    // (webrtcDaemon resolved above, where we also derive the share link.)
    const oxmgrHealth =
      webrtcDaemon && mgr.id === "oxmgr"
        ? [
            "--health-cmd",
            oxmgrCmd(ayServeArgv(["healthcheck"])),
            "--health-interval",
            "10",
            "--health-timeout",
            "5",
            "--health-max-failures",
            "3",
          ]
        : [];
    const startArgv =
      mgr.id === "oxmgr"
        ? [
            mgr.bin,
            "start",
            oxmgrCmd(managedArgv),
            "--name",
            DAEMON_NAME,
            "--cwd",
            home,
            "--restart",
            "always",
            // Persistent daemon: oxmgr's default lifetime cap of 10 restarts would
            // eventually stop respawning it (updates, reboots, the health-watchdog
            // recovering a frozen WebRTC stack). Raise it far out of the way; the
            // crash-restart-limit still guards against a tight crash loop.
            "--max-restarts",
            "1000000",
            ...Object.entries(effEnv).flatMap(([k, v]) => ["--env", `${k}=${v}`]),
            ...oxmgrHealth,
          ]
        : [
            mgr.bin,
            "start",
            managedArgv[0]!,
            "--name",
            DAEMON_NAME,
            "--cwd",
            home,
            "--interpreter",
            "none",
            // Exponential restart backoff: a persistent crash (e.g. a port held
            // by a stale instance) must NOT hammer-restart. pm2's default is an
            // instant respawn, which storms — hundreds of restarts/min, each
            // briefly grabbing window focus. exp-backoff grows the delay on
            // repeated quick crashes and resets once the process stays up.
            "--exp-backoff-restart-delay",
            "200",
            "--",
            ...managedArgv.slice(1),
          ];
    const started = await runManagerCmd(startArgv, {
      stdio: opts.stdoutToStderr ? "stderr" : "inherit",
      ...(mgr.id === "pm2" ? { env: startEnv } : {}),
    });
    let code = started.code;
    if (started.timedOut) {
      process.stderr.write(
        `ay serve install: '${mgr.id} start' did not finish within ` +
          `${Math.round(MANAGER_TIMEOUT_MS / 1000)}s — the ${mgr.id} daemon may be wedged\n`,
      );
    }
    if (legacyPm2 && migration) {
      code = await finishPm2Migration(migration, code);
      if (code === 0) out.write(`removed '${DAEMON_NAME}' from pm2 (now managed by oxmgr)\n`);
    } else if (code === 0 && pendingCleanup && migration) {
      if (!(await migration.verify())) return 1;
      code = await cleanupPm2Migration(migration, false);
    }
    if (code === 0) {
      const onBoot = await ensureBootAutostart(mgr);
      // Desktop companion: bring up the tray icon (best-effort; no-op on headless
      // sessions, when the tray binary is absent, or when the user ran `ay tray
      // hide`). The tray self-gates on serve being installed.
      const trayShown = launchTray();
      const port = argsUsePortless(effArgs) ? await portlessAppPort() : portFromArgs(effArgs);
      const localUrl = argsUsePortless(effArgs) ? await resolvedPortlessConsoleUrl(token) : null;
      // Mirror cmdServe's mode resolution: webrtc-only daemons open no HTTP port.
      const httpish =
        effArgs.some((a) => a.startsWith("--http") || a.startsWith("--share")) ||
        !effArgs.some((a) => a.startsWith("--webrtc"));
      out.write(
        `\n${priorArgs !== null ? `rolled '${DAEMON_NAME}' forward to` : `installed '${DAEMON_NAME}' as a daemon via ${mgr.id} —`} v${current}\n`,
      );
      if (trayShown) out.write(`tray:         shown (hide it with \`ay tray hide\`)\n`);
      // Names only: values may be secrets (oxmgr keeps them in its state file).
      const envNames = Object.keys(effEnv);
      if (envNames.length)
        out.write(`env:          ${envNames.join(", ")} (forwarded to the daemon)\n`);
      if (mgr.id === "oxmgr" && process.platform === "win32")
        out.write(
          onBoot
            ? `start-on-login: enabled (Task Scheduler ONLOGON runs \`oxmgr daemon run\`)\n`
            : `start-on-login: not registered — run \`oxmgr service install\` to enable\n`,
        );
      else if (mgr.id === "oxmgr")
        out.write(
          onBoot
            ? process.platform === "darwin"
              ? `start-on-boot: enabled (launchd user agent, starts at login)\n`
              : `start-on-boot: enabled (systemd --user + linger, starts at boot)\n`
            : process.platform === "darwin"
              ? `start-on-boot: not registered — run \`oxmgr service install\` to enable\n`
              : `start-on-boot: not registered — needs a user systemd session; run \`oxmgr service install\` to enable\n`,
        );
      else if (process.platform === "win32")
        out.write(
          onBoot
            ? `start-on-login: enabled (a HKCU Run entry runs \`pm2 resurrect\`)\n`
            : `start-on-login: not registered — \`pm2 save\` or the registry write failed\n`,
        );
      else
        out.write(
          onBoot
            ? `start-on-boot: enabled (pm2 startup registered with the system init)\n`
            : `start-on-boot: not registered — run \`pm2 startup\` (may need sudo) to enable\n`,
        );
      out.write(
        renderReceiptSecrets({
          token,
          tokenFile: tokenPath(),
          mask: maskSecrets,
          httpish,
          portless: argsUsePortless(effArgs),
          localUrl,
          port,
        }),
      );
      out.write(`  ay serve logs                # view server logs\n`);
      out.write(`  ay serve uninstall           # remove daemon\n`);
      await emitShareLink();
    }
    return code ?? 1;
  }

  if (sub === "logs") {
    const proc = Bun.spawn([mgr.bin, "logs", DAEMON_NAME, ...args], {
      stdio: ["ignore", "inherit", "inherit"],
      env: liveEnv(),
      cwd: ownCwd(),
    });
    return (await proc.exited) ?? 1;
  }

  return 1;
}

/**
 * Content type for a `/vendor/<name>` console asset, or null when `name` is not
 * one we ship. The set is the exact list index.html loads (see lab/ui/vendor/
 * and #317): a request for anything else — a traversal attempt, a stray file
 * in the directory — is a 404, never a read.
 */
export function vendorAssetType(name: string): string | null {
  switch (name) {
    case "xterm.min.css":
      return "text/css; charset=utf-8";
    case "xterm.min.js":
    case "addon-fit.min.js":
    case "addon-web-links.min.js":
    case "addon-clipboard.min.js":
    case "addon-webgl.min.js":
      return "text/javascript; charset=utf-8";
    default:
      return null;
  }
}

// How `ay serve status` should report the persisted share link. The link file
// outlives the daemon config that minted it: `ay serve install` (no --share)
// over an older --share install leaves ~/.agent-yes/.share-link in place while
// nothing hosts that room any more. Printing it verbatim then reads as "this
// link is live" — an operator opens it, sees "rooms offline / 0 agents", and
// debugs the console instead of the daemon. Only a daemon registered WITH
// --share/--webrtc can be hosting the room; anything else is `stale`.
export function shareLinkStatus(
  shareLink: string | null,
  installed: boolean,
  webrtcish: boolean,
): { link: string | null; stale: boolean } {
  if (!shareLink) return { link: null, stale: false };
  return { link: shareLink, stale: installed && !webrtcish };
}

/**
 * The exact room link of a native (launchd/systemd/Task Scheduler/oxmgr) service
 * installed with an explicit room link, for `ay serve status --json --show`: only
 * the installed unit knows it, so ask `ayrs` (its hidden `--link-only` form prints
 * the verified URL alone, or nothing). Null when there is none or ayrs is absent.
 */
export function parseRevealedLink(stdout: string): string | null {
  const line = stdout.trim().split(/\r?\n/).pop()?.trim() ?? "";
  return /^https?:\/\//.test(line) ? line : null;
}

async function ayrsOutput(args: string[]): Promise<string> {
  try {
    const { findAyrsBinary } = await import("./rustBinary.ts");
    const ayrs = findAyrsBinary();
    if (!ayrs) return "";
    const { execFile } = await import("node:child_process");
    return await new Promise<string>((resolve) => {
      execFile(ayrs, args, { timeout: 5000, windowsHide: true, env: ownEnv() }, (_err, stdout) =>
        resolve(String(stdout ?? "")),
      );
    });
  } catch {
    return "";
  }
}

async function nativeRevealedLink(): Promise<string | null> {
  return parseRevealedLink(await ayrsOutput(["serve", "status", "--show", "--link-only"]));
}

/**
 * Whether the native service is up, from the plain `ayrs serve status` output:
 * launchd `state = running`, systemd `Active: active (running)`, or an oxmgr list
 * row reporting running/online. Anything else (not loaded, stopped) is false.
 */
export function parseNativeRunning(stdout: string): boolean {
  return (
    /^\s*state\s*=\s*running\b/m.test(stdout) ||
    /^\s*Active:\s*active\s*\(running\)/m.test(stdout) ||
    /^\s*Status:\s*Running\b/im.test(stdout) ||
    /^.*\bayrs-serve\b.*\b(running|online)\b/im.test(stdout)
  );
}

// ay serve status — report whether the server is installed as a daemon and/or
// currently reachable, plus its mode, port, version, token, and share link.
// Read-only: never mints a token or disturbs the daemon. `--json` for scripts.
async function cmdServeStatus(args: string[]): Promise<number> {
  const json = args.includes("--json");
  // Secrets follow `ay share`'s rule: in full on a human terminal, masked when
  // stdout is not one (a pipe, a log, an agent's shell, CI); --show prints them anyway.
  // The daemon args can hold a member's join secret: those only with --show.
  const show = showFlag(args);
  const reveal = revealSecrets(show, !!process.stdout.isTTY, process.env);
  const url = (u: string | null) => (u === null ? null : displayShareUrl(u, reveal));
  const mgr = await resolveActiveManager();
  const token = await loadTokenReadOnly();

  // A non-null arg list means the daemon is registered with the manager.
  // Align with inspectServeDaemon(): prefer a running native `ayrs-serve` unit
  // over a stopped (or absent) oxmgr/pm2 registration so `ay serve status` and
  // `ay share ls` always agree.
  const mgrArgs = mgr ? await readDaemonLogicalArgs(mgr) : null;
  const mgrRunning = mgrArgs !== null && (await readDaemonRunning(mgr!));
  const nativeSvc = mgrRunning ? null : await inspectNativeServeService();
  const useNativeSvc = nativeSvc !== null && (nativeSvc.running || mgrArgs === null);
  const daemonArgs = useNativeSvc ? nativeSvc.args : mgrArgs;
  const installed = daemonArgs !== null;
  // The link of the room the registered daemon HOSTS: derived read-only from
  // the room file of its runtime (ayrs by default — a different file from the
  // TS host's). `.share-link` is only ever written by the TS host, so for a
  // Rust daemon it is stale or absent; keep it as the fallback for TS daemons
  // and for the uninstalled-but-left-over case shareLinkStatus flags.
  const { daemonShareLink, foregroundAyrsShareLink } = await import("./shareCmd.ts");
  // `--json --show` prefers the verified link of a native service's own unit.
  const nativeLink =
    json && show && (!installed || useNativeSvc) ? await nativeRevealedLink() : null;
  // A native service (no TS-managed daemon) is a webrtc service: report it as
  // installed, with the mode and running state of that service, so a valid link
  // never sits next to `installed:false, mode:"http"`.
  const native = useNativeSvc || nativeLink !== null;
  const nativeRunning = useNativeSvc
    ? nativeSvc.running
    : nativeLink !== null
      ? parseNativeRunning(await ayrsOutput(["serve", "status"]))
      : false;
  const shareLink =
    nativeLink ??
    (installed
      ? await daemonShareLink(daemonArgs, useNativeSvc ? "rust" : undefined)
      : await foregroundAyrsShareLink()) ??
    (await readShareLink());
  // Manager-reported process state — the only up/down signal for webrtc daemons.
  const running = useNativeSvc ? nativeSvc.running : installed ? mgrRunning : nativeRunning;
  const a = daemonArgs ?? [];
  const local = !native && argsUsePortless(a);
  const port = local ? await portlessAppPort() : portFromArgs(a);
  const localUrl = local ? await resolvedPortlessConsoleUrl(token ?? undefined) : null;
  // Mirror cmdServe/install mode resolution: webrtc when --webrtc/--share; http
  // when --http/--share OR no --webrtc at all (http is the implicit default).
  const webrtcish = native || a.some((x) => x.startsWith("--webrtc") || x.startsWith("--share"));
  const httpish = useNativeSvc
    ? a.some((x) => x.startsWith("--http") || x.startsWith("--share") || x.startsWith("--port"))
    : !native &&
      (a.some((x) => x.startsWith("--http") || x.startsWith("--share")) ||
        !a.some((x) => x.startsWith("--webrtc")));
  const mode = httpish && webrtcish ? "http+webrtc" : webrtcish ? "webrtc" : "http";

  // Probe the local HTTP API — catches both a daemon and a foreground `ay serve`.
  // Webrtc-only servers open no port, so a null probe there is expected, not down.
  const probe: DaemonProbe =
    httpish && token ? await probeDaemon(port, token) : { kind: "down" as const };
  const runningVersion = probe.kind === "ok" ? probe.version : null;
  const current = getInstalledPackage().version;
  const share = nativeLink
    ? { link: nativeLink, stale: false }
    : shareLinkStatus(shareLink, installed, webrtcish);
  const shownArgs = displayServeArgs(a, show);
  const masked =
    (!reveal && (!!token || !!share.link || (httpish && !!localUrl))) ||
    shownArgs.some((x, i) => x !== a[i]);
  const shownLocal = url(localUrl);
  const jsonMasked =
    (!reveal && (!!share.link || (httpish && !!localUrl))) || shownArgs.some((x, i) => x !== a[i]);

  if (json) {
    process.stdout.write(
      JSON.stringify(
        {
          manager: useNativeSvc ? "native" : (mgr?.id ?? null),
          installed: installed || native,
          running,
          mode,
          port: httpish ? port : null,
          localUrl: httpish ? shownLocal : null,
          reachable: runningVersion !== null,
          // Additive: `reachable:false` alone cannot tell a caller whether the
          // daemon is gone or merely slow, and those want opposite responses
          // (reinstall vs wait). Existing consumers of `reachable` are unaffected.
          probe: probe.kind,
          runningVersion,

          currentVersion: current,
          upToDate: runningVersion !== null && runningVersion === current,
          args: shownArgs,
          hasToken: !!token,
          shareLink: url(share.link),
          // true when the link file is left over from an earlier --share install
          // and the registered daemon no longer hosts that room.
          shareLinkStale: share.stale,
          // A field above is masked (see `reveal`); --show prints it. The token
          // itself is never in this JSON (only hasToken).
          masked: jsonMasked,
        },
        null,
        2,
      ) + "\n",
    );
    return 0;
  }

  const w = (s = "") => process.stdout.write(s + "\n");
  w(`daemon name:  ${DAEMON_NAME}`);
  w(
    `manager:      ${useNativeSvc ? "native" : mgr ? mgr.id : "none — install pm2 or oxmgr to daemonize"}`,
  );
  if (installed) {
    w(`installed:    yes (via ${useNativeSvc ? "native" : mgr!.id})`);
    w(`running:      ${running ? "yes" : "no (stopped)"}`);
    w(`mode:         ${mode}${httpish ? (local ? `  (${shownLocal})` : `  (port ${port})`) : ""}`);
    if (a.length) w(`args:         ${shownArgs.join(" ")}`);
  } else {
    w(`installed:    no — start a daemon with:  ay serve install [--share]`);
  }
  if (runningVersion !== null) {
    const tag = runningVersion === current ? "up to date" : `outdated (current v${current})`;
    w(
      `http api:     reachable ${local ? `via ${shownLocal}` : `on 127.0.0.1:${port}`} — v${runningVersion} (${tag})`,
    );
  } else if (mode === "webrtc") {
    w(`http api:     none (webrtc-only)`);
  } else {
    const where = local ? `via ${shownLocal}` : `on 127.0.0.1:${port}`;
    // A timeout is not an absence. Saying "not running" for a daemon that is
    // listening but slow sends the reader off to reinstall something that was
    // never broken; name the machine instead.
    w(
      probe.kind === "slow"
        ? `http api:     listening ${where} but did not answer within ${DAEMON_PROBE_TIMEOUT_MS / 1000}s — the daemon is up and the host is overloaded, not down`
        : `http api:     not reachable ${where} (not running)`,
    );
  }
  w(
    `token:        ${
      token === null
        ? "(none yet — created on first serve)"
        : reveal
          ? token
          : `${MASK} (in ${tokenPath()}; --show prints it)`
    }`,
  );
  if (share.link) {
    if (share.stale) {
      w(`share link:   (stale) ${url(share.link)}`);
      w(`              the daemon runs without --share, so nothing hosts that room —`);
      w(`              re-enable with:  ay serve install --share`);
    } else {
      w(`share link:   ${url(share.link)}`);
    }
  }
  if (token && httpish) {
    w();
    if (local) w(`console:  ${shownLocal}`);
    else if (port !== null) {
      const t = reveal ? token : "<token>";
      w(`connect:  ay ls   ${t}@<host>:${port}`);
      w(`          ay remote add <alias> http://${t}@<host>:${port}`);
    }
  }
  if (masked) w(`\nsecrets are masked — add --show to print them`);
  return 0;
}

// ---------------------------------------------------------------------------
// ay serve
// ---------------------------------------------------------------------------

// Run `ayrs serve …` in the foreground with our stdio, forwarding the signals a
// terminal sends us so Ctrl-C reaches the daemon (which closes its room peers)
// and the manager's SIGTERM on `stop` isn't swallowed by the launcher.
/**
 * The package's console assets (`lab/ui`). Resolved from this module, so it is
 * `<pkg>/dist/../lab/ui` in an install and `<repo>/ts/../lab/ui` in dev.
 */
function packageUiDir(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "lab", "ui");
}

/**
 * Env for the `ayrs serve` child. ayrs usually runs from a version cache
 * (`~/.cache/agent-yes/bin/<ver>/ayrs`) with no `lab/ui` next to it, so tell it
 * where the package's console assets are (rs/src/serve/http.rs UI_DIR_ENV).
 * An explicit AGENT_YES_UI_DIR from the caller wins.
 */
export function ayrsServeEnv(
  env: Record<string, string | undefined> = selfEnv(),
  uiDir: string = packageUiDir(),
): Record<string, string | undefined> {
  if (env.AGENT_YES_UI_DIR) return env;
  return { ...env, AGENT_YES_UI_DIR: uiDir };
}

// `tailscale ip -4`, first address; undefined without tailscale. Bounded so a
// wedged tailscaled cannot hold up the daemon's start.
function tailscaleIp4(): string | undefined {
  try {
    const r = Bun.spawnSync(["tailscale", "ip", "-4"], {
      env: liveEnv(),
      stdout: "pipe",
      stderr: "ignore",
      timeout: 3000,
    });
    if (r.exitCode !== 0) return undefined;
    return new TextDecoder().decode(r.stdout).split(/\s+/).find(Boolean);
  } catch {
    return undefined; // not installed
  }
}

async function runAyrsServe(
  ayrs: string,
  argv: string[],
  ice?: import("./serveRust.ts").IceFlags,
): Promise<number> {
  const { ayrsLaunch, iceEnv } = await import("./serveRust.ts");
  const extra = iceEnv(ice, tailscaleIp4);
  // The room link goes to ayrs in its env, not its argv, where `ps` would
  // show it to every local user. ayrs removes it from its own env on start.
  const { args, link } = ayrsLaunch(argv);
  const child = Bun.spawn([ayrs, ...args], {
    stdio: ["inherit", "inherit", "inherit"],
    env: { ...ayrsServeEnv(), ...extra, ...(link ? { [ROOM_LINK_ENV]: link } : {}) },
    cwd: process.cwd(),
  });
  const forward = (sig: NodeJS.Signals) => () => {
    try {
      child.kill(sig);
    } catch {
      /* already gone */
    }
  };
  const onInt = forward("SIGINT");
  const onTerm = forward("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  try {
    return await child.exited;
  } finally {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
  }
}

export interface ServeCmdOptions {
  /** Mask the token and share link in the install receipt (`ay share new` without --show). */
  maskSecrets?: boolean;
  /**
   * Send everything install prints, its children's output included, to stderr:
   * the caller's stdout is one JSON document (`ay share new --json`).
   */
  stdoutToStderr?: boolean;
  /**
   * Re-register and restart even when the args and forwarded env look the
   * same (`ay share edit`): pm2 keeps no forwarded env to compare, so a
   * changed AY_NAME alone would otherwise never reach a running daemon.
   */
  reinstall?: boolean;
}

/**
 * Record a remote `/api/send` delivery in the recipient agent's durable inbox
 * (for both stream-mode and PTY-mode targets) so `ay msgs` and `ay reply` see it.
 */
export async function recordWireSendInbox(params: {
  record: { pid: number; cli: string; cwd: string; agent_id?: string | null };
  from: { pid?: number; cli?: string; cwd?: string; agent_id?: string | null } | null;
  msg: string;
  code?: string;
  raw?: boolean;
  stream?: boolean;
}): Promise<void> {
  const { record, from, msg, code = "enter", raw = false, stream = false } = params;
  if (!msg) return;
  const senderParty: MailParty | null =
    from && typeof from === "object" && typeof from.pid === "number"
      ? {
          pid: from.pid,
          cli: String(from.cli ?? "?"),
          cwd: String(from.cwd ?? ""),
          agent_id: from.agent_id ?? undefined,
        }
      : null;
  await recordInbox({
    at: Date.now(),
    // Unattributed HTTP, not a person: the console, a remote `ay send`
    // that sent no `from`, any client at all. Recorded so a listing can
    // never mistake it for the operator.
    origin: senderParty ? undefined : "wire",
    from: senderParty,
    to: {
      pid: record.pid,
      cli: record.cli,
      cwd: record.cwd,
      agent_id: record.agent_id,
    },
    kind: raw === true ? "terminal" : undefined,
    body: msg,
    code: code.toLowerCase() === "enter" ? undefined : code.toLowerCase(),
    // Stream deliveries write to the FIFO without waiting for a replay receipt,
    // so do not mark them confirmed here.
    confirmed: stream ? false : true,
    submission: stream ? "unchecked" : undefined,
    wrapped: false,
    remote: senderParty ? "wire" : undefined,
  });
}

export async function cmdServe(rest: string[], opts: ServeCmdOptions = {}): Promise<number> {
  if (rest.includes("-h") || rest.includes("--help")) {
    process.stdout.write(
      `Usage: ay serve [options]\n\n` +
        `Start an API server (HTTP and/or WebRTC) so browsers and remote machines\n` +
        `can list/tail/send agents.\n\n` +
        `Modes (default: --http):\n` +
        `  --http            HTTP API + web console on --port; no WebRTC\n` +
        `  --webrtc [URL]    Share over WebRTC (bare flag mints a room+link on\n` +
        `                    agent-yes.com, or pass a room link to join that room:\n` +
        `                    https://agent-yes.com/room/#room=<id>&s=e1.<secret>).\n` +
        `                    Alone it needs NO port — combine with --http for both.\n` +
        `                    The minted room persists in ~/.agent-yes/.share-room-ayrs\n` +
        `                    (.share-room under --no-rust); stable link across restarts,\n` +
        `                    delete the file to rotate.\n` +
        `  --share [URL]     Legacy alias for --http --webrtc\n` +
        `  --webrtc URL --join\n` +
        `                    Host URL's room as one more member next to its other\n` +
        `                    hosts (all members' agents show up for every viewer).\n` +
        `                    Needs AY_JOIN_SECRET; AY_NAME names this member.\n` +
        `  --webrtc --join   Same, with the room link read from AY_ROOM_URL (else\n` +
        `                    AY_ROOM), so no secret shows up in argv / ps.\n` +
        `  --ice-public-ip IP|auto\n` +
        `                    (with --webrtc) Address(es) viewers reach this host at,\n` +
        `                    for a host behind NAT (e.g. a Docker container). Repeat\n` +
        `                    or comma-separate. auto = the STUN-seen public IP plus\n` +
        `                    \`tailscale ip -4\` when tailscale is installed.\n` +
        `  --ice-udp-port N  (with --webrtc) Use one UDP port for every viewer, so a\n` +
        `                    single published port (-p N:N/udp) covers them all.\n` +
        `                    Both persist with \`ay serve install --webrtc …\`.\n` +
        `  --mcp [URL]       Relay this machine's agents to cloud MCP clients through\n` +
        `                    https://agent-yes.com/mcp (or the relay URL given). Dials\n` +
        `                    OUT, so it works behind NAT; needs \`ay share mcp login\` first.\n` +
        `                    Alone it needs no port — combine with --http for both.\n` +
        `  --mcp-read-only   (with --mcp) refuse ay_send / ay_spawn from MCP clients\n\n` +
        `Runtime: like \`ay <cli>\`, the Rust daemon (ayrs serve) runs by default for\n` +
        `  the flags it supports — --webrtc [webrtc://url], --port N, --sighost H,\n` +
        `  --ice-public-ip, --ice-udp-port.\n` +
        `  Everything else (bare \`ay serve\`, --share/--http/--host/--tls-*, the\n` +
        `  subcommands) runs the TypeScript server. --no-rust forces TypeScript.\n\n` +
        `Options:\n` +
        `  --port N          Bypass Portless and listen on a fixed HTTP port\n` +
        `  --host HOST       Interface to bind (default: 127.0.0.1; use 0.0.0.0 to expose)\n` +
        `  --token TOKEN     Auth token (auto-generated and saved if omitted)\n` +
        `  -d, --daemon      Install these flags as a background daemon (pm2/oxmgr)\n` +
        `                    (same as: ay serve install <flags>)\n` +
        `  --local           Explicitly use Portless (the default for HTTP mode)\n` +
        `                    ${portlessConsoleUrl()}\n` +
        `  --allow-spawn     Deprecated no-op — the console can always spawn agents\n` +
        `  --tls-cert FILE   TLS certificate PEM\n` +
        `  --tls-key  FILE   TLS private key PEM\n\n` +
        `Subcommands:\n` +
        `  ay serve install    install as background daemon (oxmgr; pm2 fallback on Windows without the winfix build)\n` +
        `  ay serve status     show daemon/server status (add --json for scripts)\n` +
        `                      install and status print the token and links in full\n` +
        `                      on a terminal and mask them when stdout is not one;\n` +
        `                      --show prints them anyway (the token is also in\n` +
        `                      ~/.agent-yes/.serve-token)\n` +
        `  ay serve start      start the installed daemon\n` +
        `  ay serve stop       stop the installed daemon\n` +
        `  ay serve restart    restart the installed daemon (e.g. after an upgrade)\n` +
        `  ay serve uninstall  remove daemon\n` +
        `  ay serve logs       view daemon logs\n` +
        `  ay serve join-secret [--webrtc URL]\n` +
        `                      print AY_ROOM + AY_JOIN_SECRET for members of this\n` +
        `                      host's room (mints the secret; the room then requires it)\n` +
        `                      (\`ay share invite --member\` writes it to a 0600 file instead)\n` +
        `  ay serve join-secret --new [--sighost H]\n` +
        `                      mint a fresh fleet token with no creator: prints\n` +
        `                      AY_ROOM_URL=… and AY_JOIN_SECRET=… (env-file lines only);\n` +
        `                      writes no file. Every member then runs, with both in its env:\n` +
        `                        AY_NAME=<name> ay serve --webrtc --join\n\n` +
        `Once running, connect from another machine:\n` +
        `  ay ls   <token>@<host>:<port>\n` +
        `  ay remote add <alias> http://<token>@<host>:<port>\n`,
    );
    return 0;
  }

  // A bare first word is a subcommand. An unknown one (a typo, or a subcommand
  // this version lacks) must fail fast: falling through would start a
  // foreground server with the word ignored — which is how `ay serve restart`
  // used to "hang" forever while the old daemon kept running.
  {
    const first = rest[0];
    const { SERVE_SUBCOMMANDS } = await import("./serveRust.ts");
    if (
      first !== undefined &&
      !first.startsWith("-") &&
      first !== "join-secret" &&
      !SERVE_SUBCOMMANDS.has(first)
    ) {
      const hint = first === "share" ? " (did you mean --share?)" : "";
      process.stderr.write(
        `ay serve: unknown subcommand '${first}'${hint}\n` +
          `  subcommands: ${[...SERVE_SUBCOMMANDS].filter((x) => x !== "healthcheck").join(", ")}, join-secret\n` +
          `  run 'ay serve --help' for flags\n`,
      );
      return 2;
    }
  }

  // An installed daemon starts in ownHome(), only for bun to find no .env there.
  // It works in the user's home: a relative directory it is asked for is there.
  const { SERVE_SUBCOMMANDS: subcommands } = await import("./serveRust.ts");
  const daemonDir =
    !subcommands.has(rest[0] ?? "") && startedInOwnHome() ? process.cwd() : undefined;
  if (daemonDir !== undefined) {
    try {
      process.chdir(homedir());
    } catch {
      /* it has none: stay */
    }
  }

  // An installed daemon gets its room link from ROOM_LINK_ENV next to a bare
  // --webrtc, not from its command line (see install). Take it out of
  // process.env, so no agent this server spawns inherits it, and put it
  // back on the flag for the parsers below. Subcommands leave it alone:
  // `install` forwards ay's settings from this env (daemonEnv).
  {
    const { SERVE_SUBCOMMANDS } = await import("./serveRust.ts");
    const envLink = process.env[ROOM_LINK_ENV];
    if (envLink !== undefined && !SERVE_SUBCOMMANDS.has(rest[0] ?? "")) {
      delete process.env[ROOM_LINK_ENV];
      rest = withRoomLink(rest, envLink);
    }
  }

  // Rust first, like `ay <cli>`: an invocation `ayrs serve` can express runs
  // the Rust daemon; the rest stays here. See ts/serveRust.ts for the split.
  // `--no-rust` is stripped for the parsers below either way.
  {
    const { planRustServe, joinRefusal, SERVE_SUBCOMMANDS } = await import("./serveRust.ts");
    const plan = planRustServe(rest);
    if (plan.kind === "rust-only") {
      const { ensureAyrsBinary } = await import("./rustBinary.ts");
      const ayrs = await ensureAyrsBinary();
      if (ayrs) return runAyrsServe(ayrs, plan.argv, plan.ice);
      process.stderr.write(
        `ay serve: ${plan.feature} needs the Rust daemon (ayrs), which was not found ` +
          `(bun run build:rs, or reinstall)\n`,
      );
      return 1;
    }
    if (plan.kind === "rust") {
      const { ensureAyrsBinary } = await import("./rustBinary.ts");
      const ayrs = await ensureAyrsBinary();
      if (ayrs) return runAyrsServe(ayrs, plan.argv, plan.ice);
      process.stderr.write(
        `ay serve: ayrs binary not found — running the TypeScript server ` +
          `(bun run build:rs, or reinstall, to get the Rust daemon)\n`,
      );
    } else {
      // Never let the TypeScript server quietly host its own room instead. A
      // daemon install is judged by the flags its daemon will run. (Judge the
      // argv as given: plan.rest has --no-rust stripped.)
      const refusal = joinRefusal(rest);
      // A daemon install keeps --no-rust: it is what the daemon must run with
      // (`ay share rm` pins a TypeScript daemon, and its room, this way). The
      // daemon's own foreground run strips it here.
      if (rest[0] !== "install") rest = plan.rest;
      if (refusal !== null) {
        process.stderr.write(`ay serve: ${refusal}: joining rooms needs the Rust daemon\n`);
        return 1;
      }
      // Say which server runs and why, so a daemon log (and `ay share`'s
      // choice of room file) never leaves the operator guessing. Subcommands
      // and the explicit opt-outs are not "fallbacks", so stay quiet there.
      const optedOut = plan.reason === "--no-rust" || plan.reason === "AGENT_YES_NO_RUST=1";
      if (!optedOut && !SERVE_SUBCOMMANDS.has(rest[0] ?? "")) {
        process.stderr.write(`ay serve: running the TypeScript server (${plan.reason})\n`);
      }
    }
  }

  // Daemon subcommands
  const sub = rest[0];
  if (sub === "status") return cmdServeStatus(rest.slice(1));
  if (sub === "start" || sub === "stop" || sub === "restart") return cmdServeStartStop(sub);
  if (sub === "healthcheck") {
    // oxmgr --health-cmd liveness probe. Exit non-zero only when the heartbeat is
    // demonstrably stale (event loop wedged), so the manager restarts us. A
    // missing/just-started/unparseable heartbeat is treated as healthy to avoid
    // flapping a daemon that simply hasn't stamped yet.
    try {
      const raw = (await readFile(heartbeatPath(), "utf-8")).trim();
      const ts = Number(raw);
      // Only declare unhealthy on a VALID, genuinely-old stamp. Empty/partial/NaN
      // (Number("") === 0!) is treated as healthy so a torn read or a not-yet-
      // written file can't trigger a false restart. (Writes are atomic via
      // temp+rename, so a torn read shouldn't happen — this is belt-and-braces.)
      const age = Date.now() - ts;
      if (raw.length > 0 && Number.isFinite(ts) && ts > 0 && age > HEARTBEAT_STALE_MS) {
        process.stderr.write(`unhealthy: serve heartbeat stale by ${age}ms\n`);
        return 1;
      }
    } catch {
      /* no heartbeat yet — treat as healthy */
    }
    return 0;
  }
  if (sub === "install" || sub === "uninstall" || sub === "logs") {
    return cmdServeDaemon(sub, rest.slice(1), opts);
  }

  const y = yargs(rest)
    .usage("Usage: ay serve [options]")
    .option("port", { type: "number", description: "Bypass Portless and listen on a fixed port" })
    .option("host", {
      type: "string",
      default: "127.0.0.1",
      description: "Interface to bind (use 0.0.0.0 to expose)",
    })
    .option("token", { type: "string", description: "Auth token (auto-generated if omitted)" })
    .option("tls-cert", { type: "string", description: "TLS certificate file (PEM)" })
    .option("tls-key", { type: "string", description: "TLS private key file (PEM)" })
    .option("http", {
      type: "boolean",
      description: "Serve the HTTP API + web console on --port (default mode)",
    })
    .option("webrtc", {
      type: "string",
      description:
        "Share over WebRTC: bare flag mints a room+link, or pass a https://…/room/#… link to join that room. Needs no port unless combined with --http",
    })
    .option("share", {
      type: "string",
      description: "Legacy alias for --http --webrtc",
    })
    .option("daemon", {
      alias: "d",
      type: "boolean",
      default: false,
      description: "Install as a background daemon (same as: ay serve install <flags>)",
    })
    .option("local", {
      type: "boolean",
      default: false,
      description: `Use Portless at ${portlessConsoleUrl()} (default for HTTP mode)`,
    })
    .option("allow-spawn", {
      type: "boolean",
      default: false,
      description: "Deprecated no-op — the console can always spawn agents",
    })
    .option("mcp", {
      type: "string",
      description:
        "Relay this machine's agents to cloud MCP clients via https://agent-yes.com/mcp (needs `ay share mcp login`); bare flag uses agent-yes.com",
    })
    .option("mcp-read-only", {
      type: "boolean",
      default: false,
      description: "With --mcp: refuse ay_send / ay_spawn from MCP clients",
    })
    .option("takeover", {
      type: "boolean",
      default: false,
      description:
        "If another ay serve already hosts this home's WebRTC room, stop it and take the room",
    })
    .help(false)
    .version(false)
    .exitProcess(false);

  const argv = await y.parseAsync();

  // --daemon/-d: install these exact flags as the background daemon instead of
  // serving in the foreground (sugar for `ay serve install <flags>`).
  if (argv.daemon) {
    const fwd = rest.filter((a) => a !== "--daemon" && a !== "-d");
    return cmdServeDaemon("install", fwd);
  }

  const wantWebrtc = argv.webrtc !== undefined || argv.share !== undefined;
  // --mcp, like --webrtc, needs no listener of its own: alone it serves no HTTP.
  const wantMcp = argv.mcp !== undefined;
  const wantHttp =
    argv.http === true ||
    argv.share !== undefined ||
    (argv.webrtc === undefined && argv.mcp === undefined);
  // Resolve --webrtc/--share's value to the internal webrtc:// form up front, so a
  // bad link fails before any port is bound or lock taken. A value that LOOKS like
  // a room link but doesn't parse must fail LOUDLY: the old check gated on the
  // `webrtc://` scheme alone, so every https://…/room/#… link — the shape actually
  // printed to operators — fell through to the mint-a-fresh-room path. `--webrtc
  // <someone else's link>` then served its OWN room while the operator believed it
  // had joined theirs. Empty string = the bare flag, which mints by design.
  const webrtcArg = (argv.webrtc ?? argv.share) as string | undefined;
  let explicitRoomUrl: string | undefined;
  if (typeof webrtcArg === "string" && webrtcArg !== "") {
    explicitRoomUrl = (isWebrtcSpec(webrtcArg) && toWebrtcUrl(webrtcArg)) || undefined;
    if (!explicitRoomUrl) {
      process.stderr.write(
        // Up to the fragment only: a malformed link still carries its secret.
        `ay serve: --webrtc: not a room link: ${webrtcArg.replace(/#.*/, "#…")}\n` +
          `  want  https://agent-yes.com/room/#room=<id>&s=e1.<secret>\n` +
          `  or a bare --webrtc to mint a room of your own\n`,
      );
      return 1;
    }
  }
  const fixedPort = typeof argv.port === "number";
  let usePortless = wantHttp && !fixedPort;
  if (argv.local === true && fixedPort) {
    process.stderr.write("ay serve: --local and --port cannot be used together\n");
    return 1;
  }
  if (usePortless && process.env[PORTLESS_CHILD_ENV] !== "1" && process.env.PORTLESS !== "0") {
    const portless = findPortless();
    if (portless) return runWithPortless(rest, portless, daemonDir);
    // Portless is optional: warn once and serve plain HTTP on loopback instead of
    // exiting (which would crash-loop under a process manager).
    process.stderr.write(
      "ay serve: Portless not found; serving plain HTTP on localhost instead of local HTTPS. " +
        "Install it with `npm install -g portless` to get https://agent-yes.localhost.\n",
    );
    usePortless = false;
  }

  // `ay serve` takes only flags (plus the install/uninstall/logs subcommands
  // handled above). A bare word like `ay serve share` is silently dropped into
  // argv._ by yargs and would otherwise start in the wrong mode — most often
  // it's a typo for the `--share` flag — so warn instead of quietly ignoring it.
  const stray = (argv._ as Array<string | number>).map(String);
  if (stray.length) {
    const hint = stray.includes("share") ? " (did you mean --share?)" : "";
    process.stderr.write(
      `ay serve: ignoring unknown argument${stray.length > 1 ? "s" : ""}: ${stray.join(" ")}${hint}\n`,
    );
  }

  // Drop the AGENT_YES_PID we may have inherited from the shell/agent that
  // launched us. A serve daemon outlives that agent, but the env var sticks for
  // our whole lifetime; if left in place, freshAgentEnv() aside, any descendant
  // we spawn would be recorded with parent_pid = that long-dead agent, mis-rooting
  // the subagent tree. Clearing it once at startup makes console spawns clean
  // top-level agents regardless of the spawn path.
  delete process.env.AGENT_YES_PID;

  const port = (argv.port as number | undefined) ?? (Number(process.env.PORT) || DEFAULT_PORT);
  const host = (argv.host as string) ?? "127.0.0.1";
  const tokenFlag = typeof argv.token === "string" ? argv.token : undefined;
  const certPath = typeof argv["tls-cert"] === "string" ? argv["tls-cert"] : undefined;
  const keyPath = typeof argv["tls-key"] === "string" ? argv["tls-key"] : undefined;

  if ((certPath && !keyPath) || (!certPath && keyPath)) {
    process.stderr.write("ay serve: --tls-cert and --tls-key must both be provided\n");
    return 1;
  }
  const useHttps = !!(certPath && keyPath);
  const scheme = useHttps ? "https" : "http";

  // Modes: --http (HTTP listener + web console), --webrtc (port-free WebRTC
  // share), or both. Bare `ay serve` stays HTTP-only; --share keeps its old
  // meaning (HTTP + WebRTC) for existing invocations.

  // Singleton WebRTC host per ~/.agent-yes: a second host joining the SAME
  // persisted room (~/.agent-yes/.share-room) fights the first over every
  // viewer connection — seen live as an unloadable share link plus the managed
  // daemon crash-looping under the health watchdog while an orphaned manual
  // `ay serve --webrtc` held the room. Fail fast with a pointer to the owner
  // instead of contending. HTTP-only serves skip this (port collisions already
  // fail naturally with EADDRINUSE). AGENT_YES_NO_SERVE_LOCK=1 opts out for
  // exotic multi-room setups (explicit webrtc:// URLs to different rooms).
  let releaseHostLock: (() => Promise<void>) | null = null;
  if (wantWebrtc && process.env.AGENT_YES_NO_SERVE_LOCK !== "1") {
    const lock = await acquireWebrtcHostLock({ takeover: argv.takeover === true });
    if (!lock.ok) {
      const o: ServeLockOwner | null = lock.owner;
      const since = o ? new Date(o.started_at).toLocaleString() : "unknown";
      process.stderr.write(
        `ay serve: another instance${o ? ` (pid ${o.pid}, started ${since})` : ""} already hosts this home's WebRTC room\n` +
          `  ay serve status              # inspect it\n` +
          `  ay serve --webrtc --takeover # stop it and take the room\n` +
          `  AGENT_YES_NO_SERVE_LOCK=1    # opt out (multi-room setups only)\n`,
      );
      return 1;
    }
    releaseHostLock = lock.release;
  }

  if (wantHttp && host !== "127.0.0.1" && host !== "localhost") {
    process.stderr.write(
      "ay serve: warning: binding to non-loopback — ensure your network is trusted or use Tailscale/VPN\n",
    );
  }

  const token = await loadOrCreateToken(tokenFlag);
  // Spawning is always allowed: a connected console already has full read-write
  // control over every running agent (it writes straight to their stdin), so it
  // can already make an agent do anything — gating /api/spawn behind a flag or a
  // y/N prompt bought no real safety. We just log each spawn so the host sees it.
  // (--allow-spawn is still accepted as a no-op for older invocations.)

  // Agents retitle their terminal by writing OSC 0/2 (\x1b]2;name\x07) into the
  // PTY stream we log; surfacing the most recent one lets the console label list
  // rows without streaming every log. Cached per (size, mtime) — the UI polls
  // /api/ls every few seconds and exited agents' logs never change again.
  const titleCache = new Map<string, { size: number; mtimeMs: number; title: string | null }>();
  const logTitle = async (logFile: string | null | undefined): Promise<string | null> => {
    if (!logFile) return null;
    try {
      const fh = await open(logFile, "r");
      try {
        const { size, mtimeMs } = await fh.stat();
        const hit = titleCache.get(logFile);
        if (hit && hit.size === size && hit.mtimeMs === mtimeMs) return hit.title;
        const len = Math.min(size, 65536);
        const buf = Buffer.allocUnsafe(len);
        const { bytesRead } = await fh.read(buf, 0, len, size - len);
        const text = buf.toString("utf-8", 0, bytesRead);
        // eslint-disable-next-line no-control-regex
        const oscTitleRe = /\x1b\][02];([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
        let title: string | null = null;
        for (let m; (m = oscTitleRe.exec(text));) if (m[1]!.trim()) title = m[1]!.trim();
        // Defense-in-depth: this title is remote-controlled text (an agent sets its
        // own terminal title) that the web console renders. The console escapes it,
        // but strip C0/C1 control bytes and cap the length at the SOURCE too, so a
        // hostile title can't smuggle control characters into any current/future
        // sink. Quotes are left intact (legitimate titles contain them) and handled
        // by the console's HTML escaper.
        if (title) {
          // eslint-disable-next-line no-control-regex
          title =
            title
              .replace(/[\x00-\x1f\x7f-\x9f]/g, "")
              .slice(0, 256)
              .trim() || null;
        }
        titleCache.set(logFile, { size, mtimeMs, title });
        return title;
      } finally {
        await fh.close();
      }
    } catch {
      return null;
    }
  };

  // Per-agent federated terminal preview: last ~12 rendered TUI lines for the
  // /api/graph feed's renderHints.preview (rgui draws them as a real TUI card —
  // see lib/rgui src/render/terminalPreview.ts). Cached per (size, mtime) like
  // logTitle so a 5s feed poll over a big fleet stays cheap. Coarse redaction at
  // the SOURCE: secret-shaped lines are dropped to "···" and long credential-ish
  // blobs masked — the feed is token-gated, but tails travel to other rgui hosts.
  const previewCache = new Map<string, { size: number; mtimeMs: number; lines: string[] | null }>();
  const SECRETISH =
    /(api[-_]?key|secret|token|password|passwd|bearer|authorization|private[-_]?key)\s*[=:]/i;
  const logPreviewLines = async (logFile: string | null | undefined): Promise<string[] | null> => {
    if (!logFile) return null;
    try {
      const { size, mtimeMs } = await stat(logFile);
      const hit = previewCache.get(logFile);
      if (hit && hit.size === size && hit.mtimeMs === mtimeMs) return hit.lines;
      const raw = await renderLogTailLines(logFile, 12);
      const lines =
        raw?.map((ln) =>
          SECRETISH.test(ln) ? "···" : ln.replace(/[A-Za-z0-9+/_-]{40,}/g, "····").slice(0, 160),
        ) ?? null;
      while (lines?.length && !lines[lines.length - 1]!.trim()) lines.pop();
      previewCache.set(logFile, { size, mtimeMs, lines });
      return lines;
    } catch {
      return null;
    }
  };

  // Per-agent task progress ({done,total}) parsed from the agent's rendered TUI
  // screen (the durable raw log). Cached per (size, mtime) exactly like logTitle:
  // re-parse only when the log grew, so the 1s tick stays cheap even though each
  // parse renders a log window through xterm. Works for every CLI — the source is
  // the drawn todo block, not a CLI-specific session file. See extractTaskCounts.
  const taskCache = new Map<
    string,
    { size: number; mtimeMs: number; tasks: { done: number; total: number } | null }
  >();
  const logTasks = async (
    logFile: string | null | undefined,
  ): Promise<{ done: number; total: number } | null> => {
    if (!logFile) return null;
    try {
      const { size, mtimeMs } = await stat(logFile);
      const hit = taskCache.get(logFile);
      if (hit && hit.size === size && hit.mtimeMs === mtimeMs) return hit.tasks;
      const tasks = await extractTaskCounts(logFile);
      taskCache.set(logFile, { size, mtimeMs, tasks });
      return tasks;
    } catch {
      return null;
    }
  };

  // Per-agent status badges/flags (see badges.ts) matched against the agent's
  // rendered screen — e.g. an active /goal Stop-hook loop. Cached per
  // (size, mtime) exactly like logTasks. Extend BADGE_DEFS in badges.ts to
  // surface more patterns (error banners, other flags); no server changes
  // needed beyond that.
  const badgeCache = new Map<string, { size: number; mtimeMs: number; badges: string[] }>();
  const logBadges = async (logFile: string | null | undefined): Promise<string[]> => {
    if (!logFile) return [];
    try {
      const { size, mtimeMs } = await stat(logFile);
      const hit = badgeCache.get(logFile);
      if (hit && hit.size === size && hit.mtimeMs === mtimeMs) return hit.badges;
      const badges = await extractBadges(logFile);
      badgeCache.set(logFile, { size, mtimeMs, badges });
      return badges;
    } catch {
      return [];
    }
  };

  // Per-agent live status description from the rendered screen. Claude Code
  // paints a spinner/status line while working; surfacing it lets the left panel
  // show "what it's doing" without opening the terminal.
  const statusTextCache = new Map<
    string,
    { size: number; mtimeMs: number; statusText: string | null }
  >();
  const logStatusText = async (logFile: string | null | undefined): Promise<string | null> => {
    if (!logFile) return null;
    try {
      const { size, mtimeMs } = await stat(logFile);
      const hit = statusTextCache.get(logFile);
      if (hit && hit.size === size && hit.mtimeMs === mtimeMs) return hit.statusText;
      const lines = await renderLogTailLines(logFile, 40);
      const statusText = lines ? parseStatusText(lines) : null;
      statusTextCache.set(logFile, { size, mtimeMs, statusText });
      return statusText;
    } catch {
      return null;
    }
  };

  // Per-agent "waiting on you" detection: the agent is parked on an interactive
  // menu it did NOT auto-resolve (config `needsInput` patterns). Same source and
  // classifier as `ay ls` / `ay status`, so the console's dot matches the CLI's
  // needs_input. Cached per (size, mtime) exactly like logTitle/logTasks — each
  // miss renders a log window through xterm, so the 1s list tick stays cheap on
  // an idle fleet. Returns the pending question text (surfaced in the UI), or
  // null when the agent isn't blocked.
  const niCache = new Map<string, { size: number; mtimeMs: number; question: string | null }>();
  const logNeedsInput = async (
    logFile: string | null | undefined,
    cli: string,
  ): Promise<string | null> => {
    if (!logFile) return null;
    try {
      const { size, mtimeMs } = await stat(logFile);
      const hit = niCache.get(logFile);
      if (hit && hit.size === size && hit.mtimeMs === mtimeMs) return hit.question;
      const ni = await extractNeedsInput(logFile, cli);
      const question = ni?.question ?? null;
      niCache.set(logFile, { size, mtimeMs, question });
      return question;
    } catch {
      return null;
    }
  };

  // Per-repo git snapshot for the list, served from cache and refreshed in the
  // background while a client is connected, soonest for the repo of an agent some
  // viewer has open. See repoGitStatus.ts.
  const gitStatus = createRepoGitStatus({
    isOpen: (pid) => {
      const since = Date.now() - PRESENCE_TTL_MS;
      for (const v of presence.values()) if (v.agent === String(pid) && v.ts >= since) return true;
      return false;
    },
  });

  // Denoised "last meaningful stdin" tracking — drives the console's stdin flash
  // and the `stdin` sort order. The FIFO's mtime alone is too noisy: xterm forwards
  // the agent TUI's terminal-protocol auto-replies (cursor-position / device-
  // attributes reports) to stdin, so a mere resize/redraw would bump it and the row
  // would false-flash. So we stamp what WE write, split two ways: `meaningfulStdinAt`
  // skips those auto-replies; `anyDaemonWriteAt` records every write we make. A FIFO
  // mtime NEWER than any write we made can only be a local `ay send` (which writes
  // the FIFO directly, bypassing us) — always meaningful — so it still counts. See
  // resolveLastStdinAt below and the /api/send handler that stamps these.
  const meaningfulStdinAt = new Map<number, number>();
  const anyDaemonWriteAt = new Map<number, number>();
  // isMeaningfulSendInput (ts/terminalReply.ts) spots payloads that are purely such
  // auto-replies — incl. the DECXCPR `ESC[?r;cR` form and bursts of several
  // replies concatenated in one chunk — so they never count as meaningful.
  // Stamp both maps after a daemon FIFO write, keyed off the FIFO's post-write mtime
  // (so `anyDaemonWriteAt` is exactly our write's mtime — an external write bumps it
  // strictly higher, which is how resolveLastStdinAt tells them apart with no clock skew).
  const noteStdinWrite = async (pid: number, fifo: string, meaningful: boolean) => {
    // Meaningful input also stamps the shared marker, so `ay ls` and the Rust
    // server see it without this daemon's in-memory maps.
    if (meaningful) await touchInputActivity(pid);
    const mt = await stat(fifo)
      .then((s) => s.mtimeMs)
      .catch(() => null);
    if (mt == null) return;
    anyDaemonWriteAt.set(pid, mt);
    if (meaningful) meaningfulStdinAt.set(pid, mt);
  };
  // last_stdin_at for a record: newest of (a) the last meaningful write we made and
  // (b) a FIFO write we did NOT make (a local `ay send`, always meaningful). A mtime
  // at/below our last write means the newest write was ours → use the meaningful stamp
  // (which excludes auto-replies); a strictly newer mtime is an external real write.
  const resolveLastStdinAt = async (r: { pid: number; fifo_file?: string | null }) => {
    const meaningful = meaningfulStdinAt.get(r.pid) ?? null;
    if (!r.fifo_file) return meaningful;
    const mtime = await stat(r.fifo_file)
      .then((s) => s.mtimeMs)
      .catch(() => null);
    if (mtime == null) return meaningful;
    return mtime > (anyDaemonWriteAt.get(r.pid) ?? 0) ? mtime : meaningful;
  };

  // One agent record decorated for the console: the latest OSC title + a git
  // snapshot (skipped for exited agents — their repo state is no longer live).
  const withMeta = async (r: Awaited<ReturnType<typeof listRecords>>[number]) => {
    // The stored `status` field lags (the wrapper's idle mirror is fire-and-forget),
    // so the console showed agents as "active" long after they went quiet. Derive
    // the LIVE status here — same liveness+log-mtime basis as `ay ls` — so the
    // console's dot (and the browser tab glyph) flips to idle in step with `ay ls`.
    const status = await deriveLiveStatus(r);
    // "Waiting on you": alive, quiet, but parked on an unanswered menu. Checked
    // only for live agents, and skipped when unresponsive (the Rust wedge signal
    // wins) — mirroring deriveLiveState's precedence in `ay ls` so the console's
    // dot and the CLI agree.
    const question =
      status !== "exited" && !r.unresponsive ? await logNeedsInput(r.log_file, r.cli) : null;
    // Last-active time: newest of the output log (or stream event file) mtime,
    // meaningful stdin / terminal keystroke activity, and started_at — matching
    // `ay ls`'s local IDLE clock so remote and local views agree.
    const outputAt =
      r.mode === "stream"
        ? ((await stat(eventFile(r))
            .then((s) => s.mtimeMs)
            .catch(() => null)) ??
          (r.log_file
            ? await stat(r.log_file)
                .then((s) => s.mtimeMs)
                .catch(() => null)
            : null))
        : r.log_file
          ? await stat(r.log_file)
              .then((s) => s.mtimeMs)
              .catch(() => null)
          : null;
    // Last-stdin time: when this agent was last fed MEANINGFUL input — a real
    // keystroke (activity/<pid>.stdin), the console composer, or an `ay send`
    // (local or remote) — but NOT the TUI's terminal-protocol auto-replies,
    // which would otherwise make a resize or redraw look like input. Null for
    // exited agents.
    const fifoStdinAt = status !== "exited" ? await resolveLastStdinAt(r) : null;
    const termStdinAt = status !== "exited" ? await readTerminalStdinAt(r.pid) : null;
    const lastStdinAt =
      fifoStdinAt !== null || termStdinAt !== null
        ? Math.max(fifoStdinAt ?? Number.NEGATIVE_INFINITY, termStdinAt ?? Number.NEGATIVE_INFINITY)
        : null;
    const inputAt = status !== "exited" ? await lastInputAt(r.pid) : null;
    const lastActiveAt = pickLastActive(r.started_at, outputAt, lastStdinAt, inputAt);
    // Where the agent works now (its shells' cwd, sampled by the Rust wrapper),
    // not just where it was spawned: the console labels and groups agents by it.
    const where = await resolveWorkDir(r);
    return {
      ...r,
      ...where,
      last_active_at: lastActiveAt,
      // Output-only mtime (log / stream events), kept separate so status
      // snapshots' `log_mtime_ms` is not bumped by stdin.
      last_output_at: outputAt,
      // Server clock at observation: lets a client with a skewed clock compute
      // idle time against this host's own time.
      observed_at: Date.now(),
      // Newest delivered input of either kind (human `.stdin`, automated `.input`),
      // matching the Rust server; `is_user_typing` below stays `.stdin`-only.
      last_stdin_at: newestInputAt(lastStdinAt, inputAt),
      // Precedence: exited stays exited; the Rust supervisor's unresponsive flag is
      // an authoritative wedge signal (`stuck`); then a blocked menu (`needs_input`);
      // else the base live status — so the console's dot matches `ay ls`. (A dead
      // agent is never unresponsive — Rust clears the flag on exit.)
      status:
        status === "exited" ? status : r.unresponsive ? "stuck" : question ? "needs_input" : status,
      // The pending menu/question text when needs_input, for the console to show
      // WHAT the agent is waiting on. Null otherwise.
      question,
      title: await logTitle(r.log_file),
      status_text: status === "exited" ? null : await logStatusText(r.log_file),
      git:
        status === "exited"
          ? null
          : gitStatus.ask(where.workdir, {
              pid: r.pid,
              log: r.mode === "stream" ? eventFile(r) : r.log_file,
              outputAt,
            }),
      // Task progress from the rendered todo block (null when none detected → no
      // badge). Skipped for exited agents — their screen is no longer live.
      tasks: status === "exited" ? null : await logTasks(r.log_file),
      // Status flags matched against the rendered screen (see badges.ts) — e.g.
      // an active /goal loop. [] when none matched or for exited agents. The
      // time-derived "typing" chip (user typing at the terminal) is appended
      // from the stdin-activity marker, not the screen — same chip `ay ls` shows.
      badges:
        status === "exited"
          ? []
          : await logBadges(r.log_file).then(async (b) =>
              (await isUserTyping(r.pid)) ? [...b, TYPING_BADGE.id] : b,
            ),
      // Per-agent resource window (CPU-seconds/RSS/procs) from the background
      // sampler. Null until the sampler's first pass lands; the console degrades
      // to a transparent backdrop.
      res: serveSampler.resField(r.pid),
    };
  };

  // Multi-peer presence blackboard: viewerId -> what that viewer is watching +
  // its viewport/selection. Purely cosmetic ("who else is looking at this agent"),
  // never a security surface — viewers self-report. Pruned by TTL on read.
  const presence = new Map<
    string,
    {
      viewer: string;
      agent: string;
      cols: number;
      rows: number;
      sel: string | null;
      cap: SizeCap | null;
      ts: number;
    }
  >();
  const PRESENCE_TTL_MS = 12_000;

  // ── Shared cap store (3a: multi-daemon size negotiation) ────────────────────
  // Presence is in-memory PER DAEMON, so multiple `ay serve` processes (the HTTP
  // daemon + each `--webrtc share` daemon) used to negotiate independently and
  // fight over the single winsize file (cross-process last-writer-wins). Instead
  // every daemon publishes each viewer's size cap to a SHARED on-disk store —
  // ~/.agent-yes/caps/<pid>/<daemon>:<viewer> — and negotiation reads the WHOLE
  // store (all daemons' viewers + the local-tty cap, 3b). Deterministic min +
  // read-before-write means every daemon converges on the same winsize instead of
  // clobbering each other. Lock-free: one writer per file (a daemon owns its own
  // viewers' entries), short TTL prunes tabs that vanished without a clean clear.
  const CAP_TTL_MS = 12_000;
  const daemonTag = `d${process.pid}`; // unique per daemon process
  const capsDir = (pid: number) => path.join(agentYesHome(), "caps", String(pid));
  const capFile = (pid: number, key: string) =>
    path.join(capsDir(pid), key.replace(/[^\w.:-]/g, "_"));
  const publishCap = async (pid: number, viewer: string, cap: SizeCap, role: string) => {
    try {
      await mkdir(capsDir(pid), { recursive: true });
      await writeFile(
        capFile(pid, `${daemonTag}:${viewer}`),
        `${cap.cols} ${cap.rows} ${Date.now()} ${role}\n`,
      );
    } catch {
      /* best-effort */
    }
  };
  const withdrawCap = async (pid: number, viewer: string) => {
    await unlink(capFile(pid, `${daemonTag}:${viewer}`)).catch(() => {});
  };
  // Read every live cap for a pid across ALL daemons; prune expired files.
  // `local` = the operator terminal's cap (role "local"), which bounds the nego floor.
  const readSharedCaps = async (
    pid: number,
  ): Promise<{ caps: SizeCap[]; local: SizeCap | null }> => {
    let local: SizeCap | null = null;
    let files: string[];
    try {
      files = await readdir(capsDir(pid));
    } catch {
      return { caps: [], local };
    }
    const now = Date.now();
    const caps: SizeCap[] = [];
    for (const f of files) {
      const fp = path.join(capsDir(pid), f);
      try {
        const parts = (await readFile(fp, "utf-8")).trim().split(/\s+/);
        const ts = Number(parts[2]);
        if (!Number.isFinite(ts) || now - ts > CAP_TTL_MS) {
          await unlink(fp).catch(() => {}); // stale (its writer vanished) — prune
          continue;
        }
        const cap = sanitizeCap({ cols: Number(parts[0]), rows: Number(parts[1]) });
        if (cap) caps.push(cap);
        if (cap && parts[3] === "local") local = cap;
      } catch {
        /* unreadable/racing — skip */
      }
    }
    return { caps, local };
  };

  // ── PTY size negotiation — tmux's "smallest client wins" ──────────────────
  // Writable viewers report their readable capacity (`cap`) alongside their
  // presence; we resize the agent's PTY to the elementwise min across live caps
  // (see sizeNego.ts), so a phone gets a grid it can read while wider viewers
  // letterbox the shared canvas. Uses the same winsize-file + SIGWINCH path as
  // POST /api/resize. When the last cap leaves (viewer switched agent, tab
  // died → TTL), the size is withdrawn: the file is deleted ONLY if its content
  // is still our own last write (so `ay attach`'s pushed size is never
  // clobbered) and the wrapper falls back to the real tty size.
  //
  // Two guards keep the withdraw from CAUSING the churn it exists to undo:
  //  • grace: quick switch-away-and-back (⌘↑/⌘↓ cycling) must not reflow the
  //    TUI twice, so the last negotiated size lingers NEGO_WITHDRAW_GRACE_MS
  //    after the final cap leaves before the file is removed.
  //  • headless agents (console-spawned, `ps -o tty=` says "??") have NO real
  //    terminal to yield to — withdrawing would drop the wrapper to its 80×24
  //    default and visibly shrink every future open. For them the negotiated
  //    size persists until the next viewer arrives.
  const negoApplied = new Map<number, { cols: number; rows: number; content: string }>();
  const negoTimers = new Map<number, ReturnType<typeof setTimeout>>();
  const negoCapsGoneAt = new Map<number, number>(); // pid → when the last cap left
  const NEGO_DEBOUNCE_MS = 350;
  const NEGO_WITHDRAW_GRACE_MS = 30_000;
  // Does the agent have a real controlling terminal? Darwin/Linux `ps` prints
  // "??"/"?" for none. Errors (ps missing, pid gone) and Windows report
  // "no tty" — the safe side, since withdrawing is what needs a tty to exist.
  const hasRealTty = (pid: number): boolean => {
    if (process.platform === "win32") return false;
    try {
      const out = execFileSync("ps", ["-o", "tty=", "-p", String(pid)], {
        timeout: 2000,
        env: ownEnv(),
      })
        .toString()
        .trim();
      return out !== "" && !out.includes("?");
    } catch {
      return false;
    }
  };
  const winsizePathFor = (pid: number) =>
    path.join(
      process.env.AGENT_YES_HOME ?? path.join(homedir(), ".agent-yes"),
      "winsize",
      String(pid),
    );
  const applyNego = async (pid: number) => {
    negoTimers.delete(pid);
    // Negotiate over the SHARED cap store — every daemon's viewers (+ the local
    // tty cap, 3b) — so all daemons compute the same min and converge.
    const { caps, local } = await readSharedCaps(pid);
    const eff = negotiateSize(caps, local);
    const file = winsizePathFor(pid);
    const prev = negoApplied.get(pid);
    try {
      if (eff) {
        negoCapsGoneAt.delete(pid); // caps are back — cancel any pending withdraw
        // RECONCILE the winsize to the negotiated min. Compare against the ACTUAL
        // winsize on disk — NOT the last value we ourselves negotiated (`prev`) — so
        // that a drift introduced by a FOREIGN writer gets healed: `ay attach`'s
        // direct fallback, a `force:true` resize, or an old console can pin the file
        // to some other size, and with no subsequent cap change the old prev-only dead
        // band never corrected it → a stale size (e.g. 80×24) lingered forever
        // (grocy's design gap). The ±1-cell band still absorbs a viewer's open-time
        // capacity jitter AND makes a sibling daemon's identical write a no-op (no
        // cross-daemon same-size thrash). The 5s grow-back sweep re-runs this, so a
        // foreign write is reconciled within ~5s even without a cap change.
        let curr: { cols: number; rows: number } | null = null;
        try {
          const parts = (await readFile(file, "utf-8")).trim().split(/\s+/);
          const c = Number(parts[0]);
          const r = Number(parts[1]);
          if (Number.isFinite(c) && Number.isFinite(r)) curr = { cols: c, rows: r };
        } catch {
          /* no winsize file yet — treat as drift and write it */
        }
        if (curr && Math.abs(curr.cols - eff.cols) <= 1 && Math.abs(curr.rows - eff.rows) <= 1) {
          // Already at (≈) the negotiated size — nothing to correct.
          negoApplied.set(pid, { cols: eff.cols, rows: eff.rows, content: "" });
          return;
        }
        const content = `${eff.cols} ${eff.rows} ${Date.now()}\n`;
        // Trace the negotiated resize + this daemon's identity (multi-daemon topology:
        // the HTTP daemon and each --webrtc share daemon each negotiate off the shared
        // store; the trace shows which one wrote, so a resize-fight is diagnosable).
        // `correct=` shows the drifted size we healed (a foreign write), if any.
        process.stderr.write(
          `[api/resize] pid=${pid} ${eff.cols}x${eff.rows} src=presence-nego ` +
            `daemon=${daemonTag} caps=${caps.length}` +
            (curr ? ` correct=${curr.cols}x${curr.rows}` : ``) +
            `\n`,
        );
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, content);
        negoApplied.set(pid, { ...eff, content });
      } else {
        if (!prev) return;
        // Headless agent: nothing to yield to — keep the negotiated size until
        // the next viewer shows up (the wrapper would otherwise snap to 80×24).
        if (!hasRealTty(pid)) return;
        // Grace: hold the size briefly so ⌘-cycling away and back doesn't
        // reflow the TUI twice. The 5s sweep re-runs this until it expires.
        const gone = negoCapsGoneAt.get(pid);
        if (!gone) {
          negoCapsGoneAt.set(pid, Date.now());
          return;
        }
        if (Date.now() - gone < NEGO_WITHDRAW_GRACE_MS) return;
        negoApplied.delete(pid);
        negoCapsGoneAt.delete(pid);
        try {
          // withdraw only what we wrote — a different content means ay attach
          // (or a direct /api/resize) owns the size now; leave it alone.
          if ((await readFile(file, "utf-8")) !== prev.content) return;
          await unlink(file);
        } catch {
          return; // already gone — nothing to signal
        }
      }
      try {
        process.kill(pid, "SIGWINCH");
      } catch {
        /* agent gone */
      }
    } catch {
      /* best-effort: a failed write just leaves the previous size in place */
    }
  };
  const scheduleNego = (pid: number) => {
    if (!Number.isFinite(pid) || pid <= 0 || negoTimers.has(pid)) return;
    negoTimers.set(
      pid,
      setTimeout(() => void applyNego(pid), NEGO_DEBOUNCE_MS),
    );
  };
  // TTL grow-back sweep: a viewer that vanished without clearing its presence
  // (tab killed, phone locked) stops refreshing; once its entry expires the
  // negotiated size must be recomputed even though no presence POST arrives.
  setInterval(() => {
    for (const pid of negoApplied.keys()) scheduleNego(pid);
  }, 5_000);

  // The whole API as a plain handler: served over HTTP by Bun.serve (--http)
  // and called in-process by the WebRTC bridge (--webrtc) — the latter needs
  // no TCP port at all.
  const apiFetch = async (
    req: Request,
    srv?: { upgrade: (r: Request, o?: unknown) => boolean },
  ): Promise<Response> => {
    const url = new URL(req.url);
    const p = url.pathname;

    // CORS preflight for the embeddable terminal routes carries no auth header —
    // answer it before the auth gate.
    if (req.method === "OPTIONS" && isTermCorsPath(p)) return termCorsPreflight();

    const authResult = authorizeRequest(req, token);
    if (!authResult) {
      return withTermCors(req, new Response("Unauthorized", { status: 401 }))!;
    }
    // A scoped token is confined to its bound agent + capability; the master token
    // is unrestricted (existing behavior).
    if (authResult.kind === "scoped") {
      const denied = await scopedGate(authResult.scope, req.method, p);
      if (denied) return withTermCors(req, denied)!;
    }

    // GET /api/mux — WebSocket request multiplexer. HTTP/1.1 gives a browser
    // ~6 concurrent same-origin connections and no multiplexing, so console
    // bursts (a palette query fans out ~20 tail reads + a history search)
    // queue behind each other for seconds. The mux carries {id, method, path,
    // body} frames over ONE socket and answers {id, status, text} — each frame
    // is dispatched through THIS same handler (with the socket's token), so
    // there is exactly one API surface. Streams (SSE) don't fit req/res
    // frames and stay on EventSource; the handler refuses them.
    if (p === "/api/mux" && srv && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const muxToken = url.searchParams.get("token") || "";
      if (srv.upgrade(req, { data: { muxToken } })) return undefined as unknown as Response;
      return new Response("expected websocket", { status: 426 });
    }

    // GET /api/ls
    if (req.method === "GET" && p === "/api/ls") {
      const keyword = url.searchParams.get("keyword") ?? undefined;
      const opts = defaultOpts({
        all: url.searchParams.get("all") === "1",
        active: url.searchParams.get("active") === "1",
      });
      try {
        const records = await listRecords(keyword, opts);
        return Response.json(await Promise.all(records.map(withMeta)));
      } catch (e) {
        return new Response((e as Error).message, { status: 500 });
      }
    }

    // Both /api/asks routes below share this: "every project" is derived the
    // same way `ay ls` aggregates across projects — the distinct `cwd`s in
    // the live-agent registry — since there is no separate "registered
    // projects" list to read; a project this host has never run an agent in
    // has nothing to aggregate anyway.
    const liveProjectRoots = async (): Promise<string[]> => {
      const records = await listRecords(undefined, defaultOpts({ all: true }));
      return [...new Set(records.map((r) => r.cwd).filter(Boolean))];
    };

    // GET /api/asks — the `/ask` decision panel (A7): every `blocked-by-human`
    // task across every project this host's agents have registered, one
    // human-facing list.
    if (req.method === "GET" && p === "/api/asks") {
      try {
        const asks = await listAsks(await liveProjectRoots());
        return Response.json(asks);
      } catch (e) {
        return new Response((e as Error).message, { status: 500 });
      }
    }

    // POST /api/asks/answer  body {projectRoot, taskId, choice?, acknowledged?}
    // — the closed loop's single request: `answerAsk()` clears the block and
    // (for human/decision-kind tasks) advances the transition atomically, so
    // there is no intermediate state visible to a second request. As a
    // best-effort follow-up (never blocks the response on it), if the task's
    // owner resolves to a currently-live agent IN THIS SAME PROJECT, the
    // answer is written straight into that agent's terminal via the exact
    // same FIFO mechanism `/api/send` already uses — the real-time half of
    // the closed loop, for whichever agent happens to be alive and watching
    // right now.
    if (req.method === "POST" && p === "/api/asks/answer") {
      let raw: unknown;
      try {
        raw = await req.json();
      } catch {
        return new Response("invalid JSON body", { status: 400 });
      }
      // Type-validate every field explicitly — an untyped JS client (or a
      // bug) can send a non-string projectRoot/taskId or a truthy
      // non-boolean `acknowledged`, which would otherwise surface as an
      // opaque 500 deep inside answerAsk() instead of a clean 400
      // (codex-review nitpick).
      if (typeof raw !== "object" || raw === null) {
        return new Response("body must be a JSON object", { status: 400 });
      }
      const body = raw as Record<string, unknown>;
      const { projectRoot, taskId, choice, acknowledged, expectedBlockRev } = body;
      if (typeof projectRoot !== "string" || !projectRoot) {
        return new Response("projectRoot must be a non-empty string", { status: 400 });
      }
      if (typeof taskId !== "string" || !taskId) {
        return new Response("taskId must be a non-empty string", { status: 400 });
      }
      if (choice !== undefined && typeof choice !== "string") {
        return new Response("choice must be a string", { status: 400 });
      }
      if (acknowledged !== undefined && typeof acknowledged !== "boolean") {
        return new Response("acknowledged must be a boolean", { status: 400 });
      }
      if (expectedBlockRev !== undefined && !Number.isSafeInteger(expectedBlockRev)) {
        // A boundary route must never forward NaN/Infinity/fractional values
        // into the store's blockRev comparison — those can never legitimately
        // equal a real blockRev (always a safe, non-negative integer), so
        // letting them through just produces a confusing rejection deep
        // inside answerAsk() instead of a clean 400 here (codex-review
        // Important).
        return new Response("expectedBlockRev must be a safe integer", { status: 400 });
      }
      // Scoped to the SAME live-agent-derived project set GET/api/asks
      // aggregates over — not merely "a store happens to exist here"
      // (codex-review Important: hasTodoStore() alone still let a caller
      // target any readable/writable ay todo store path on the host, not
      // just ones actually surfaced by this API).
      const registeredRoots = await liveProjectRoots();
      if (!registeredRoots.includes(projectRoot)) {
        return new Response(`no registered project at ${projectRoot}`, { status: 404 });
      }
      let result: Awaited<ReturnType<typeof answerAsk>>;
      try {
        result = await answerAsk(projectRoot, taskId, { choice, acknowledged, expectedBlockRev });
      } catch (e) {
        return new Response((e as Error).message, { status: 400 });
      }
      const { record: rec, answerText } = result;
      // Best-effort, fire-and-forget: the task is already correctly updated
      // above regardless of whether this succeeds. Deliberately NOT awaited —
      // a stalled FIFO write must never hang the response, which is the
      // whole point of "best-effort" (codex-review Important: an earlier
      // version awaited this, so a stuck agent could hang answerAsk's caller
      // even though the todo state had already been updated). This is a real,
      // accepted limitation, not a bug: if owner resolution or the FIFO
      // write fails, there is no retry queue here — the durable, correct
      // outcome is that the task's stored state already reflects the
      // answer (see answerAsk's own doc comment), and the owning agent will
      // pick it up on its own next normal check (`ay todo get`, a reconcile
      // pass, etc.) rather than through a guaranteed real-time push. A
      // persistent notification-retry mechanism would be new scope well
      // beyond this route.
      if (rec.owner) {
        // Scoped to THIS project's cwd — an unscoped search could match a
        // same-named owner in a DIFFERENT project and write the answer into
        // the wrong agent's terminal (codex-review Important).
        resolveOne(rec.owner, defaultOpts({ all: true, cwdScope: projectRoot }))
          .then((owner) => {
            if (!owner.fifo_file) return;
            // `answerText` comes from answerAsk()'s own validated result, NOT
            // re-derived from the raw request body here — the earlier
            // version recomputed `choice ?? "acknowledged"` independently,
            // which had the SAME unvalidated-choice gap answerAsk() itself
            // just fixed (codex-review Important). Also strip terminal
            // control sequences AND collapse newlines: even a genuinely
            // validated choice option is free text set at ask-creation time
            // and could still contain control bytes or embedded newlines
            // that inject extra "typed" lines/escape sequences into the
            // live agent's terminal via this raw IPC write (codex-review
            // Important).
            const safeAnswerText = removeControlCharacters(answerText).replace(/[\r\n]+/g, " ");
            return writeToIpc(owner.fifo_file, `[/ask] ${taskId} answered: ${safeAnswerText}\n`);
          })
          .catch(() => {
            // owner not currently live / not resolvable / FIFO write failed —
            // best-effort only, nothing to report back to this request.
          });
      }
      return Response.json(rec);
    }

    // GET /api/search?q= — chat-history search across every agent's log.
    // v1 ("simple" scope, by design): no sidecar index yet — each agent's raw
    // log TAIL (SEARCH_TAIL_BYTES) is rendered through the same headless-xterm
    // path the reader uses (so TUI redraw spam collapses into real transcript
    // lines) and cached by (size, mtime); only agents whose log moved re-render.
    // Requests scan newest-first under a time budget and return partial:true
    // when the budget ran out before the fleet was covered — the console just
    // re-queries and hits the now-warm cache. Upgrade path: an incremental
    // transcript sidecar + full-history index (see the /api/ws pattern).
    if (req.method === "GET" && p === "/api/search") {
      const q = (url.searchParams.get("q") || "").trim();
      if (q.length < 2) return Response.json({ hits: [], scanned: 0, total: 0, partial: false });
      const ql = q.toLowerCase();
      const budget = Math.min(3000, Number(url.searchParams.get("budget_ms")) || 900);
      const t0 = Date.now();
      try {
        const records = await listRecords(undefined, defaultOpts({ all: true }));
        // newest activity first — the log mtime is the stop/activity clock.
        const stats = await Promise.all(
          records.map(async (r) => ({
            r,
            st: r.log_file ? await stat(r.log_file).catch(() => null) : null,
          })),
        );
        const live = stats
          .filter((x) => x.st)
          .sort((a, b) => (b.st!.mtimeMs || 0) - (a.st!.mtimeMs || 0));
        const hits: unknown[] = [];
        let scanned = 0;
        let partial = false;
        for (const { r, st } of live) {
          if (hits.length >= SEARCH_MAX_HITS) break;
          if (Date.now() - t0 > budget) {
            partial = true;
            break;
          }
          const key = String(r.pid);
          let ent = searchTextCache.get(key);
          if (!ent || ent.size !== st!.size || ent.mtimeMs !== st!.mtimeMs) {
            try {
              const fh = await open(r.log_file!, "r");
              let buf: Uint8Array;
              try {
                if (st!.size <= SEARCH_TAIL_BYTES) {
                  const data = await fh.readFile();
                  buf = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
                } else {
                  const tmp = Buffer.alloc(SEARCH_TAIL_BYTES);
                  const { bytesRead } = await fh.read(
                    tmp,
                    0,
                    SEARCH_TAIL_BYTES,
                    st!.size - SEARCH_TAIL_BYTES,
                  );
                  buf = new Uint8Array(tmp.buffer, 0, bytesRead);
                }
              } finally {
                await fh.close();
              }
              const geom = (await readPtysize(r.pid).catch(() => null)) ?? undefined;
              const lines = await renderRawLogLines(buf, geom ?? undefined);
              ent = { size: st!.size, mtimeMs: st!.mtimeMs, text: lines.join("\n") };
              searchTextCache.set(key, ent);
              // bound the cache: drop the oldest entries past the cap
              if (searchTextCache.size > SEARCH_CACHE_MAX) {
                const k = searchTextCache.keys().next().value;
                if (k !== undefined) searchTextCache.delete(k);
              }
            } catch {
              continue; // unreadable log — skip this agent
            }
          } else {
            // refresh LRU position
            searchTextCache.delete(key);
            searchTextCache.set(key, ent);
          }
          scanned++;
          const tl = ent.text.toLowerCase();
          const idx = tl.lastIndexOf(ql); // latest occurrence reads most relevant
          if (idx < 0) continue;
          const from = Math.max(0, idx - 60);
          const snippet = ent.text
            .slice(from, idx + ql.length + 60)
            .replace(/\s+/g, " ")
            .trim();
          hits.push({ pid: r.pid, cli: r.cli, cwd: r.cwd, snippet, match_at: idx });
        }
        return Response.json({ hits, scanned, total: live.length, partial });
      } catch (e) {
        return new Response((e as Error).message, { status: 500 });
      }
    }

    // GET /api/ls/subscribe — SSE: throttled live deltas of the agent list.
    // The console used to re-poll /api/ls every 3s; this streams the SAME records
    // (incl. each agent's OSC title) but only what CHANGED since the last tick, so
    // an idle fleet costs ~nothing on the wire. The first event is a full snapshot
    // ({ full:true, upsert:[all] }); each later event carries { upsert:[changed
    // records], remove:[gone pids] }. listRecords is a couple of JSONL reads and
    // logTitle is cached by (size,mtime), so the 1s tick stays cheap.
    if (req.method === "GET" && p === "/api/ls/subscribe") {
      const keyword = url.searchParams.get("keyword") ?? undefined;
      const opts = defaultOpts({
        all: url.searchParams.get("all") === "1",
        active: url.searchParams.get("active") === "1",
      });
      const enc = new TextEncoder();
      const stream = new ReadableStream({
        async start(ctrl) {
          let closed = false;
          const send = (obj: unknown) => {
            try {
              ctrl.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
            } catch {
              /* stream already closed */
            }
          };
          // pid -> JSON of the last record we sent, for cheap change detection.
          const sent = new Map<number, string>();
          const compute = async () => {
            const records = await listRecords(keyword, opts);
            return Promise.all(records.map(withMeta));
          };
          const tick = async (first: boolean) => {
            if (closed) return;
            // Transient read error → skip this tick, retry on the next.
            const list = await compute().catch(() => null);
            if (!list) return;
            const upsert: typeof list = [];
            const seen = new Set<number>();
            for (const r of list) {
              seen.add(r.pid);
              // `observed_at` is restamped every poll: keep it out of the comparison
              // (it is still in the payload sent).
              const j = lsRowChangeKey(r);
              if (sent.get(r.pid) !== j) {
                upsert.push(r);
                sent.set(r.pid, j);
              }
            }
            const remove: number[] = [];
            for (const pid of sent.keys())
              if (!seen.has(pid)) {
                remove.push(pid);
                sent.delete(pid);
              }
            if (first) send({ full: true, upsert: list, remove: [] });
            else if (upsert.length || remove.length) send({ upsert, remove });
          };

          const disconnectGit = gitStatus.connect();
          req.signal.addEventListener("abort", disconnectGit);
          if (req.signal.aborted) disconnectGit();
          await tick(true);
          const timer = setInterval(() => void tick(false), 1000);
          const heartbeat = setInterval(() => {
            try {
              ctrl.enqueue(enc.encode(": ping\n\n"));
            } catch {
              /* closed */
            }
          }, 15_000);
          req.signal.addEventListener("abort", () => {
            closed = true;
            clearInterval(timer);
            clearInterval(heartbeat);
            try {
              ctrl.close();
            } catch {
              /* already closed */
            }
          });
        },
      });
      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
    }

    // GET /api/edges — recent inter-agent relationship edges for the /rgui + /w
    // wire view. Two directional, ephemeral edge sets:
    //   reads — agent `by` read/tailed agent `target` (from ~/.agent-yes/reads.jsonl)
    //   sends — agent `by` sent `target` a message/key/select (from the per-cwd
    //           outbox logs); carries the send `kind` so the UI can style it.
    // Both are last-minute windows the client fades out by `at`.
    if (req.method === "GET" && p === "/api/edges") {
      try {
        const [reads, sends] = await Promise.all([recentReadEdges(), recentMessageEdges()]);
        return Response.json({ reads, sends });
      } catch (e) {
        return new Response((e as Error).message, { status: 500 });
      }
    }

    // GET /api/graph — the fleet as a read-only federated rgui graph envelope
    // (org.rgui.graph.v1 — see lib/rgui src/core/federation.ts) so other rgui
    // hosts (otoji.org etc.) can mirror it. A REDACTED projection of /api/ls:
    // pid, cli type, status and the parent/subagent shape only — no cwd, prompt,
    // question, or terminal bytes ever leave through this route. CORS-open on
    // purpose: read-only + redacted, and the serve token still gates it like
    // every /api route (hand out the feed URL with ?token=). The newest codex
    // agent is ALSO exposed under the shared demo-chain id
    // ay://agent-yes/codex-agent so cross-system edges have a stable target.
    if (req.method === "GET" && p === "/api/graph") {
      try {
        const records = await listRecords(undefined, defaultOpts());
        // ONE namespace for the whole feed: ns == `${producer.app}://${producer.origin}`
        // == every node id's prefix, so a consumer can enforce "a feed only
        // speaks for its own namespace" with a plain prefix check. The machine
        // name is metadata (producer.deviceId/label), NOT part of the namespace —
        // the shared demo-chain id ay://agent-yes/codex-agent must live in the
        // same ns as the rest of the fleet or enforcement would drop it.
        const origin = "agent-yes";
        const ns = `ay://${origin}`;
        const textIn = { id: "text-in", label: "text", kind: "text" };
        const textOut = { id: "text-out", label: "text", kind: "text" };
        // otoji environment-node adoption: agents also carry an `env` input fed
        // by ONE host environment node (below) — "this fleet runs on this
        // machine". Only the HOST is published as an environment; worktree envs
        // stay local-only (their cwd paths are exactly what this route redacts).
        const envIn = { id: "env", label: "env", kind: "environment" };
        const envOut = { id: "env", label: "env", kind: "environment" };
        const envNodeId = `${ns}/env-${hostname()}`;
        const byWrapper = new Map(records.map((r) => [r.wrapper_pid ?? r.pid, r.pid]));
        const nid = (pid: number) => `${ns}/${pid}`;
        // renderHints.preview: the REAL agent TUI tail (redacted in
        // logPreviewLines), drawn by rgui's federatedTerminalPreview as a live
        // terminal card on the mirroring host
        // renderHints.embed: the publisher's own single-agent live view — the
        // consumer iframes it over the node rect (preview stays the LOD
        // fallback). Carries the serve token: the feed itself is gated by the
        // same token, so its consumers hold it already.
        const embedBase = `${url.protocol}//${url.host}`;
        // node size mirrors the agent's REAL PTY aspect so a consumer that
        // derives height from width (otoji chain slots) shows the embed with no
        // letterboxing. Terminal cells are ~1:2 (w:h), so px aspect = cols/(2*rows).
        const NODE_W = 520;
        const sizeOf = async (pid: number) => {
          const s = await readPtysize(pid).catch(() => null);
          const aspect = s?.cols && s?.rows ? s.cols / (2 * s.rows) : 2;
          return { w: NODE_W, h: Math.round(Math.min(NODE_W * 2, Math.max(96, NODE_W / aspect))) };
        };
        const hintsOf = async (r: (typeof records)[number]) => {
          const embed = {
            url: `${embedBase}/r/#node=${r.pid}&embed&k=${encodeURIComponent(token)}`,
          };
          const lines = await logPreviewLines(r.log_file);
          if (!lines?.length) return { embed };
          const title = (await logTitle(r.log_file)) ?? `${r.cli} #${r.pid}`;
          return { embed, preview: { kind: "terminal", title, status: r.status, lines } };
        };
        const nodes = await Promise.all(
          records.map(async (r, i) => ({
            id: nid(r.pid),
            app: "agent-yes",
            type: `${r.cli}-agent`,
            title: `${r.cli} #${r.pid}`,
            category: "agent-yes",
            owner: `agent-yes:${hostname()}`,
            status: r.status,
            parent:
              r.parent_pid && byWrapper.has(r.parent_pid)
                ? nid(byWrapper.get(r.parent_pid)!)
                : undefined,
            pos: { x: (i % 8) * (NODE_W + 64), y: Math.floor(i / 8) * 480 },
            size: await sizeOf(r.pid),
            inputs: [textIn, envIn],
            outputs: [textOut],
            renderHints: await hintsOf(r),
            // What this agent is actually permitted to do, stamped at spawn (see
            // ts/agentPermissions.ts). Carried on the node so the viewer can badge
            // the env edge — "skip" means the CLI's confirmation gate is off, i.e.
            // this agent edits and executes with no human in the loop. Null for
            // agents registered before the stamp existed, which the viewer renders
            // as "unknown" rather than as safe.
            configPublic: {
              permissions: r.permissions ?? null,
              permissionBadge: permissionBadge(r.permissions),
            },
          })),
        );
        // The host environment node: identity + capability flags only (no cwd,
        // no load numbers — health telemetry stays behind /api/host).
        nodes.push({
          id: envNodeId,
          app: "agent-yes",
          type: "environment",
          title: `env @ ${hostname()}`,
          category: "environment",
          owner: `agent-yes:${hostname()}`,
          status: "active",
          parent: undefined,
          pos: { x: -NODE_W - 96, y: 0 },
          size: { w: NODE_W, h: 160 },
          inputs: [],
          outputs: [envOut],
          renderHints: undefined,
          configPublic: {
            scope: "native-device",
            runtime: "native",
            caps: {
              send: true,
              kill: true,
              spawn: true,
              spawnHook: hasSpawnHook(),
              provision: hasProvisionHook(),
              skipPermissions: allowsSkipPermissions(),
            },
          },
        } as unknown as (typeof nodes)[number]); // configPublic is envelope-legal but absent from the agent-node literal type
        const codex = records
          .filter((r) => r.cli === "codex")
          .sort((a, b) => (b.last_active_at ?? 0) - (a.last_active_at ?? 0))[0];
        nodes.push({
          id: "ay://agent-yes/codex-agent",
          app: "agent-yes",
          type: "codex-agent",
          title: "Codex Agent",
          category: "agent-yes",
          owner: `agent-yes:${hostname()}`,
          status: codex?.status ?? "offline",
          parent: undefined,
          pos: { x: 0, y: -560 },
          size: codex ? await sizeOf(codex.pid) : { w: NODE_W, h: 260 },
          inputs: [textIn, envIn],
          outputs: [textOut],
          renderHints: codex ? await hintsOf(codex) : undefined,
        });
        const present = new Set(nodes.map((n) => n.id));
        const edges: {
          source: { node: string; port: string; type: string };
          target: { node: string; port: string; type: string };
          status: string;
          label?: string;
        }[] = (await recentReadEdges())
          .filter((e) => e.by !== e.target && present.has(nid(e.target)) && present.has(nid(e.by)))
          .map((e) => ({
            source: { node: nid(e.target), port: "text-out", type: "text" },
            target: { node: nid(e.by), port: "text-in", type: "text" },
            status: "readonly",
            label: "reads",
          }));
        // env wiring: host environment → each ROOT agent (children inherit the
        // environment through containment — wiring every agent would be noise)
        for (const n of nodes) {
          if (n.id === envNodeId || n.parent) continue;
          edges.push({
            source: { node: envNodeId, port: "env", type: "environment" },
            target: { node: n.id, port: "env", type: "environment" },
            status: "readonly",
          });
        }
        return Response.json(
          {
            kind: "rgui-federated-graph",
            schema: "org.rgui.graph.v1",
            producer: {
              app: "ay",
              origin,
              deviceId: hostname(),
              label: `agent-yes fleet @ ${hostname()}`,
            },
            revision: Date.now(),
            ts: Date.now(),
            graph: { nodes, edges },
            capabilities: {
              nodeTypes: [...new Set(nodes.map((n) => n.type))],
              portTypes: ["text", "environment"],
            },
          },
          { headers: { "Access-Control-Allow-Origin": "*" } },
        );
      } catch (e) {
        return new Response((e as Error).message, { status: 500 });
      }
    }

    // GET /api/whoami — this host's device label (user@host), so a remote
    // console can tag each agent with the machine it came from. Unlike codehost,
    // `ay serve --share` carries no per-agent device id; the viewer fetches this
    // once per room and stamps it. os.userInfo()/hostname() are cross-platform
    // (Windows included), so every machine reports a name, not just Unix ones.
    if (req.method === "GET" && p === "/api/whoami") {
      let user = "";
      try {
        // Bun's userInfo() doesn't always throw on a uid with no /etc/passwd
        // entry (arbitrary-uid / minimal containers) — it can return the literal
        // "unknown". Treat that (and "") as a miss so the fallbacks run; without
        // this a root container surfaced as `unknown@host`, not `root@host`.
        const u = userInfo().username;
        if (u && u !== "unknown") user = u;
      } catch {
        /* userInfo can still throw outright on some platforms */
      }
      user ||= process.env.USER || process.env.LOGNAME || process.env.USERNAME || "";
      // Last resort on Unix: resolve the uid against the passwd db directly,
      // which returns `root` for uid 0 even when the env carries no USER.
      if (!user && process.platform !== "win32") {
        try {
          user = execFileSync("id", ["-un"], { encoding: "utf8", env: ownEnv() }).trim();
        } catch {
          /* no `id` on PATH — leave user blank, host-only label */
        }
      }
      const host = hostname();
      return Response.json({ host: user ? `${user}@${host}` : host });
    }

    // GET /api/version — the running daemon's package version, so a re-run of
    // `ay serve install` can tell whether the live daemon is stale and roll it
    // forward. A daemon too old to expose this just 404s → treated as outdated.
    if (req.method === "GET" && p === "/api/version") {
      return Response.json(serveVersionPayload());
    }

    // GET /api/spawn-config — read-only disclosure of WHETHER a host-local spawn
    // hook is configured. Deliberately returns only a boolean, never the hook
    // body: the hook is arbitrary local code and console/room clients holding the
    // share token are not necessarily host admins. Setting it stays host-local
    // (edit ~/.agent-yes/config.json) — there is no PUT.
    if (req.method === "GET" && p === "/api/spawn-config") {
      return Response.json({
        hasSpawnHook: hasSpawnHook(),
        hasProvisionHook: hasProvisionHook(),
        // the CLIs /api/spawn accepts, so the console can render a picker
        // instead of a free-text field (unknown values 400 anyway)
        clis: SUPPORTED_CLIS,
        spawnOptions: spawnOptionNames,
      });
    }

    if (req.method === "GET" && p === "/api/schedule-summary") {
      try {
        const { scheduleSummary } = await import("./schedule.ts");
        return Response.json(await scheduleSummary(), { headers: { "Cache-Control": "no-store" } });
      } catch {
        return new Response("Schedule unavailable", { status: 503 });
      }
    }

    // GET /api/host — this machine as an ENVIRONMENT: identity + live health
    // (load, memory) + what the environment permits (capability flags, otoji
    // environment-node style). The /rgui viewer renders it as the host env node
    // every agent implicitly runs inside. Read-only, token-gated like the rest;
    // loadavg is [0,0,0] on Windows — the viewer treats that as "n/a".
    if (req.method === "GET" && p === "/api/host") {
      return Response.json({
        host: hostname(),
        platform: platform(),
        arch: arch(),
        cpus: cpus().length,
        loadavg: loadavg(),
        mem: { total: totalmem(), free: freemem() },
        uptime: uptime(),
        resources: serveSampler.resourcesField(),
        caps: {
          send: true, // the console can always drive agent stdin
          kill: true,
          spawn: true, // /api/spawn is always on; hooks below shape it
          spawnHook: hasSpawnHook(),
          provision: hasProvisionHook(),
          // Whether this environment permits spawning agents with the CLI's own
          // permission gate disabled. Host-enforced in /api/spawn — a client
          // that asks anyway gets a 403, not a downgrade.
          skipPermissions: allowsSkipPermissions(),
        },
      });
    }

    // GET /api/ws — every workspace under the codehost layout
    // (<wsRoot>/<owner>/<repo>/tree/<branch>) with live-agent counts. This is
    // what the console's ⌘K "/ws" browser renders: unlike /api/ls it also shows
    // workspaces with NO agents in them, so you can spawn into an idle checkout.
    // Read-only and cheap (a directory walk, no git); per-workspace git state is
    // fetched lazily via /api/ws/status below. 501 mirrors the fork path when
    // codehost/provision isn't installed on this host.
    if (req.method === "GET" && p === "/api/ws") {
      const ws = await import("./ws.ts");
      try {
        await ws.loadProvision();
      } catch (e) {
        return new Response((e as Error).message, { status: 501 });
      }
      try {
        const { wsRoot, workspaces } = await ws.collectWorkspaces();
        return Response.json({ schema: ws.WS_JSON_SCHEMA, wsRoot, workspaces });
      } catch (e) {
        return new Response(`workspace walk failed: ${(e as Error).message}`, { status: 500 });
      }
    }

    // GET /api/ws/status?path=<dir> — one workspace's git state (dirty / ahead /
    // behind / no-upstream) + live-agent count. The path must sit inside the
    // workspace root: this endpoint runs `git status` on the directory, and a
    // console client with the share token is not necessarily a host admin, so it
    // must not be able to probe arbitrary host paths.
    if (req.method === "GET" && p === "/api/ws/status") {
      const dirRaw = url.searchParams.get("path");
      if (!dirRaw) return new Response("missing ?path=<workspace dir>", { status: 400 });
      const ws = await import("./ws.ts");
      let prov: Awaited<ReturnType<typeof ws.loadProvision>>;
      try {
        prov = await ws.loadProvision();
      } catch (e) {
        return new Response((e as Error).message, { status: 501 });
      }
      const wsRoot = prov.resolveWsRoot(getProvisionRoot());
      const dir = path.resolve(dirRaw);
      if (!ws.isPathInside(wsRoot, dir))
        return new Response(`path is outside the workspace root ${wsRoot}`, { status: 400 });
      if (!existsSync(path.join(dir, ".git")))
        return new Response(`not a workspace checkout (no .git): ${dir}`, { status: 404 });
      try {
        const workspace = await ws.workspaceStatus(dir);
        if (workspace.gitError) throw new Error(workspace.gitError);
        return Response.json({ schema: ws.WS_JSON_SCHEMA, workspace });
      } catch (e) {
        return new Response(`git status failed: ${(e as Error).message}`, { status: 502 });
      }
    }

    // GET /api/ws/repos — the repos this host can provision from: every
    // owner/repo already present under the workspace layout (with its
    // provisioned branches), plus — best-effort — the repos `gh repo list` can
    // see with this host's auth. gh being missing/unauthenticated must never
    // fail the endpoint (two-account gh setups break routinely); the UI gets
    // `gh.ok=false` + a short reason and still renders the local repos.
    if (req.method === "GET" && p === "/api/ws/repos") {
      const ws = await import("./ws.ts");
      try {
        await ws.loadProvision();
      } catch (e) {
        return new Response((e as Error).message, { status: 501 });
      }
      let wsRoot: string;
      let workspaces: Awaited<ReturnType<typeof ws.collectWorkspaces>>["workspaces"];
      try {
        ({ wsRoot, workspaces } = await ws.collectWorkspaces());
      } catch (e) {
        return new Response(`workspace walk failed: ${(e as Error).message}`, { status: 500 });
      }
      const byRepo = new Map<
        string,
        { owner: string; repo: string; local: boolean; branches: { name: string; path: string }[] }
      >();
      for (const w of workspaces) {
        const key = `${w.owner}/${w.repo}`;
        const entry = byRepo.get(key) ?? {
          owner: w.owner,
          repo: w.repo,
          local: true,
          branches: [],
        };
        entry.branches.push({ name: w.branch, path: w.path });
        byRepo.set(key, entry);
      }
      // gh repo list is slow (network + up to 10s timeout) and the UI hits this
      // endpoint on every form open / host switch — memoize the gh side briefly.
      const gh: { ok: boolean; error?: string } = { ok: false };
      let ghRepos: string[] = [];
      const memo = ghRepoListMemo;
      if (memo && performance.now() - memo.t < 60_000) {
        gh.ok = memo.ok;
        if (memo.error) gh.error = memo.error;
        ghRepos = memo.repos;
      } else {
        const r = await runCapture(
          ["gh", "repo", "list", "--limit", "200", "--json", "nameWithOwner"],
          { timeoutMs: 10_000 },
        );
        if (r.ok) {
          try {
            ghRepos = (JSON.parse(r.stdout) as { nameWithOwner: string }[]).map(
              (x) => x.nameWithOwner,
            );
            gh.ok = true;
          } catch {
            gh.error = "gh returned unparseable JSON";
          }
        } else {
          gh.error = (r.stderr.trim() || "gh unavailable").slice(0, 200);
        }
        ghRepoListMemo = { t: performance.now(), ok: gh.ok, repos: ghRepos, error: gh.error };
      }
      for (const nameWithOwner of ghRepos) {
        const [owner, repo] = nameWithOwner.split("/");
        if (owner && repo && !byRepo.has(nameWithOwner))
          byRepo.set(nameWithOwner, { owner, repo, local: false, branches: [] });
      }
      const repos = [...byRepo.values()].sort((a, b) =>
        // provisioned repos first, then alphabetical — the picker's natural order
        a.local !== b.local
          ? a.local
            ? -1
            : 1
          : `${a.owner}/${a.repo}`.localeCompare(`${b.owner}/${b.repo}`),
      );
      return Response.json({ schema: ws.WS_JSON_SCHEMA, wsRoot, repos, gh });
    }

    // GET /api/ws/branches?repo=<owner>/<repo> — the branches a provision of
    // that repo could target. Remote branches come from `git ls-remote --heads
    // origin` run inside an existing local checkout (uses that checkout's
    // credentials), falling back to `gh api .../branches` when the repo has no
    // local checkout yet. Local-only branches (provisioned but never pushed)
    // are merged in. The repo param is strictly validated and passed as argv —
    // these endpoints are reachable with just a share token.
    if (req.method === "GET" && p === "/api/ws/branches") {
      const repoParam = url.searchParams.get("repo") ?? "";
      const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repoParam);
      // "." / ".." pass the charset but would traverse the `gh api repos/…` URL
      if (!m || m[1] === "." || m[1] === ".." || m[2] === "." || m[2] === "..")
        return new Response("missing/invalid ?repo=<owner>/<repo>", { status: 400 });
      const [, owner, repo] = m as unknown as [string, string, string];
      const ws = await import("./ws.ts");
      let prov: Awaited<ReturnType<typeof ws.loadProvision>>;
      try {
        prov = await ws.loadProvision();
      } catch (e) {
        return new Response((e as Error).message, { status: 501 });
      }
      const wsRoot = prov.resolveWsRoot(getProvisionRoot());
      // Provisioned local checkouts of this repo (branch → path). A clone of
      // `ay box` is none: git is not run in it (ts/gitLook.ts), nor is it a
      // place for an agent without the box.
      const localByBranch = new Map<string, string>();
      try {
        for (const w of await ws.walkWorkspaces(wsRoot)) {
          if (w.owner === owner && w.repo === repo && !(await inBoxClone(w.path)))
            localByBranch.set(w.branch, w.path);
        }
      } catch {
        /* no local checkouts is fine */
      }
      let remote: string[] = [];
      let source = "";
      let error: string | undefined;
      const anchor = localByBranch.values().next().value as string | undefined;
      if (anchor) {
        const r = await runCapture(["git", "-C", anchor, "ls-remote", "--heads", "origin"]);
        if (r.ok) {
          remote = [...r.stdout.matchAll(/\trefs\/heads\/(.+)/g)].map((x) => x[1]!.trim());
          source = "ls-remote";
        } else {
          error = (r.stderr.trim() || "git ls-remote failed").slice(0, 200);
        }
      }
      if (!source) {
        const r = await runCapture([
          "gh",
          "api",
          `repos/${owner}/${repo}/branches`,
          "--paginate",
          "--jq",
          ".[].name",
        ]);
        if (r.ok) {
          remote = r.stdout
            .split("\n")
            .map((s) => s.trim())
            .filter(Boolean);
          source = "gh";
          error = undefined;
        } else if (!error) {
          error = (r.stderr.trim() || "gh unavailable").slice(0, 200);
        }
      }
      const names = [...new Set([...remote, ...localByBranch.keys()])].sort((a, b) =>
        a.localeCompare(b),
      );
      const branches = names.map((name) => ({
        name,
        remote: remote.includes(name),
        provisioned: localByBranch.has(name),
        ...(localByBranch.has(name) ? { path: localByBranch.get(name)! } : {}),
      }));
      return Response.json({
        schema: ws.WS_JSON_SCHEMA,
        repo: `${owner}/${repo}`,
        source: source || "local-only",
        branches,
        ...(error ? { error } : {}),
      });
    }

    // GET /api/notes
    if (req.method === "GET" && p === "/api/notes") {
      const notes = await readNotes();
      return Response.json(Object.fromEntries(notes));
    }

    // GET /api/status/:keyword
    const statusM = /^\/api\/status\/(.+)$/.exec(p);
    if (req.method === "GET" && statusM) {
      const keyword = decodeURIComponent(statusM[1]!);
      try {
        const record = await resolveOne(keyword, defaultOpts({ all: true }));
        const snap = await snapshotStatus(record);
        const body = scopedStatusBody(
          authResult.kind === "scoped" ? authResult.scope : undefined,
          record,
          snap,
        );
        if (!body) return new Response("scoped token: not bound to this agent", { status: 403 });
        return Response.json(body);
      } catch (e) {
        return new Response((e as Error).message, { status: 404 });
      }
    }

    // GET /api/read/:keyword?mode=cat|tail|head&n=N  — static log read
    const readM = /^\/api\/read\/(.+)$/.exec(p);
    if (req.method === "GET" && readM) {
      const keyword = decodeURIComponent(readM[1]!);
      const mode = (url.searchParams.get("mode") ?? "tail") as "cat" | "tail" | "head";
      const n = parseInt(url.searchParams.get("n") ?? "96", 10) || 96;
      try {
        const record = await resolveOne(keyword, defaultOpts());
        if (!record.log_file)
          return new Response(`pid ${record.pid}: no log_file`, { status: 404 });
        const buf = await readLogForRender(record.log_file);
        const size = await readPtysize(record.pid);
        const text = await renderRawLog(buf, { mode, n, cols: size?.cols, rows: size?.rows });
        return new Response(text, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
      } catch (e) {
        return new Response((e as Error).message, { status: 404 });
      }
    }

    // GET /api/size/:keyword — the agent's current PTY size, so the console can
    // render the existing buffer at the agent's real width before adapting.
    const sizeM = /^\/api\/size\/(.+)$/.exec(p);
    if (req.method === "GET" && sizeM) {
      const keyword = decodeURIComponent(sizeM[1]!);
      try {
        const record = await resolveOne(keyword, defaultOpts());
        const size = await readPtysize(record.pid);
        return Response.json({
          pid: record.pid,
          cols: size?.cols ?? null,
          rows: size?.rows ?? null,
          // Enough identity for a widget's title bar without exposing /api/ls to a
          // scoped token (it's bound to this pid anyway — no extra info leaked).
          cwd: record.cwd,
          cli: record.cli,
          // This host negotiates the PTY size from viewer capacities (presence
          // `cap`) — a capable console should report its cap instead of pushing
          // /api/resize directly, so viewers stop fighting last-writer-wins.
          nego: true,
        });
      } catch (e) {
        return new Response((e as Error).message, { status: 404 });
      }
    }

    // ── Widget sensor broker routes (`ay widget`) ───────────────────────────
    // A scoped token binds to one viewer id (scope.pid); "*" means any. Enforce
    // that binding on the per-viewer routes (scopedGate already required 'read').
    const scopedSub = authResult.kind === "scoped" ? authResult.scope.pid : null;
    const boundOk = (vid: string) => !scopedSub || scopedSub === "*" || scopedSub === vid;

    // POST /api/widget/register {id?, url, title, caps} → { viewerId }
    if (req.method === "POST" && p === "/api/widget/register") {
      let b: { id?: string; url?: string; title?: string; caps?: string[] };
      try {
        b = (await req.json()) as typeof b;
      } catch {
        return new Response("invalid JSON body", { status: 400 });
      }
      // A scoped token pins the id to its subject (so a page can't register as
      // another viewer); "*"/master lets the widget pick (its provided id or a new one).
      const id =
        scopedSub && scopedSub !== "*"
          ? scopedSub
          : typeof b.id === "string" && b.id
            ? b.id
            : widgetNewId();
      widgetViewers.set(id, {
        id,
        url: String(b.url ?? ""),
        title: String(b.title ?? ""),
        caps: Array.isArray(b.caps) ? b.caps.filter((c) => typeof c === "string") : [],
        lastSeen: Date.now(),
      });
      return Response.json({ viewerId: id });
    }

    // GET /api/widget/list → live viewers (id, url, title, caps, age)
    if (req.method === "GET" && p === "/api/widget/list") {
      const now = Date.now();
      return Response.json(
        widgetLive().map((v) => ({
          id: v.id,
          url: v.url,
          title: v.title,
          caps: v.caps,
          age: Math.round((now - v.lastSeen) / 1000),
        })),
      );
    }

    // GET /api/widget/poll/:viewerId  (SSE) — the widget's command channel + heartbeat
    const pollM = /^\/api\/widget\/poll\/(.+)$/.exec(p);
    if (req.method === "GET" && pollM) {
      const vid = decodeURIComponent(pollM[1]!);
      if (!boundOk(vid)) return new Response("token not bound to this viewer", { status: 403 });
      const enc = new TextEncoder();
      let hb: ReturnType<typeof setInterval> | null = null;
      const stream = new ReadableStream({
        start(controller) {
          const push = (obj: unknown) => {
            try {
              controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
            } catch {
              /* stream closed */
            }
          };
          widgetPushers.set(vid, push);
          const touch = () => {
            const v = widgetViewers.get(vid);
            if (v) v.lastSeen = Date.now();
          };
          touch();
          hb = setInterval(() => {
            try {
              controller.enqueue(enc.encode(": ping\n\n"));
              touch();
            } catch {
              /* closed */
            }
          }, 15_000);
          const cleanup = () => {
            if (hb) clearInterval(hb);
            if (widgetPushers.get(vid) === push) widgetPushers.delete(vid);
          };
          req.signal.addEventListener("abort", cleanup);
        },
        cancel() {
          if (hb) clearInterval(hb);
        },
      });
      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
    }

    // POST /api/widget/result {cmdId, ok, data?, error?} — widget → CLI result
    if (req.method === "POST" && p === "/api/widget/result") {
      let b: { cmdId?: string; ok?: boolean; data?: unknown; error?: string };
      try {
        b = (await req.json()) as typeof b;
      } catch {
        return new Response("invalid JSON body", { status: 400 });
      }
      const resolve = b.cmdId ? widgetWaiters.get(b.cmdId) : undefined;
      if (resolve) {
        widgetWaiters.delete(b.cmdId!);
        resolve({ ok: b.ok === true, data: b.data, error: b.error });
      }
      return Response.json({ ok: true });
    }

    // POST /api/widget/read {viewer, kind, args?} — CLI issues a read to a viewer
    if (req.method === "POST" && p === "/api/widget/read") {
      let b: { viewer?: string; kind?: string; args?: unknown };
      try {
        b = (await req.json()) as typeof b;
      } catch {
        return new Response("invalid JSON body", { status: 400 });
      }
      if (!b.viewer || !b.kind) return new Response("missing viewer/kind", { status: 400 });
      // A scoped token needs the 'screenshot' cap for that kind (scopedGate already
      // required 'read'); the master token is unrestricted.
      if (
        authResult.kind === "scoped" &&
        b.kind === "screenshot" &&
        !authResult.scope.caps.includes("screenshot")
      )
        return new Response("scoped token lacks 'screenshot'", { status: 403 });
      const vid = widgetResolve(b.viewer);
      if (!vid) return new Response(`no online viewer matching "${b.viewer}"`, { status: 404 });
      if (!boundOk(vid)) return new Response("token not bound to this viewer", { status: 403 });
      const push = widgetPushers.get(vid);
      if (!push) return new Response("viewer offline", { status: 409 });
      const cmdId = `c${++widgetCmdSeq}_${Date.now()}`;
      // Screenshot waits on a human one-time consent, so it gets a longer window.
      const readTimeoutMs = b.kind === "screenshot" ? 30_000 : 10_000;
      const result = await new Promise<{ ok: boolean; data?: unknown; error?: string }>(
        (resolve) => {
          const timer = setTimeout(() => {
            widgetWaiters.delete(cmdId);
            resolve({ ok: false, error: "timeout" });
          }, readTimeoutMs);
          widgetWaiters.set(cmdId, (r) => {
            clearTimeout(timer);
            resolve(r);
          });
          push({ cmdId, kind: b.kind, args: b.args ?? {} });
        },
      );
      const v = widgetViewers.get(vid);
      return Response.json({
        viewer: vid,
        url: v?.url ?? "",
        ts: Math.floor(Date.now() / 1000),
        kind: b.kind,
        ...(result.ok ? { data: result.data } : { error: result.error ?? "failed" }),
      });
    }

    // GET /api/events/:keyword — SSE streaming of normalized AyEvent JSONL
    const eventsM = /^\/api\/events\/(.+)$/.exec(p);
    if (req.method === "GET" && eventsM) {
      const keyword = decodeURIComponent(eventsM[1]!);
      try {
        const record = await resolveOne(keyword, defaultOpts());
        const { eventFile } = await import("./stream/state.ts");
        const eventsPath = eventFile(record);
        let cleanup = () => {};
        const stream = new ReadableStream({
          async start(ctrl) {
            const enc = new TextEncoder();
            const sendEvent = (line: string) => {
              const t = line.trim();
              if (!t) return;
              try {
                const parsed = JSON.parse(t);
                ctrl.enqueue(enc.encode(`data: ${JSON.stringify(parsed)}\n\n`));
              } catch {}
            };
            const ping = () => ctrl.enqueue(enc.encode(": ping\n\n"));
            let offset = 0;
            let pending = "";
            let closed = false;

            const initBuf = await readFile(eventsPath).catch(() => Buffer.alloc(0));
            const start = Math.max(0, initBuf.length - 256 * 1024);
            let initText = new TextDecoder().decode(initBuf.slice(start));
            let skipped = 0;
            if (start > 0) {
              const nl = initText.indexOf("\n");
              if (nl !== -1) {
                skipped = nl + 1;
                initText = initText.slice(skipped);
              } else {
                initText = "";
              }
            }
            const lastNl = initText.lastIndexOf("\n");
            if (lastNl !== -1) {
              for (const line of initText.slice(0, lastNl).split("\n")) sendEvent(line);
              offset = start + skipped + lastNl + 1;
            } else {
              offset = initBuf.length;
            }

            const heartbeat = setInterval(() => {
              if (!closed) ping();
            }, 15_000);
            let reading = false;
            const poll = setInterval(async () => {
              if (closed || reading) return;
              reading = true;
              try {
                const fh = await open(eventsPath, "r").catch(() => null);
                if (!fh) return;
                try {
                  const { size } = await fh.stat();
                  if (size < offset) {
                    offset = 0;
                    pending = "";
                  }
                  if (size > offset) {
                    const buf = Buffer.alloc(Math.min(size - offset, 256 * 1024));
                    const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
                    offset += bytesRead;
                    pending += buf.subarray(0, bytesRead).toString("utf8");
                    let nl: number;
                    while ((nl = pending.indexOf("\n")) !== -1) {
                      const line = pending.slice(0, nl);
                      pending = pending.slice(nl + 1);
                      sendEvent(line);
                    }
                  }
                } finally {
                  await fh.close().catch(() => {});
                }
              } finally {
                reading = false;
              }
            }, 60);

            cleanup = () => {
              if (closed) return;
              closed = true;
              clearInterval(heartbeat);
              clearInterval(poll);
            };
          },
          cancel() {
            cleanup();
          },
        });
        req.signal.addEventListener("abort", () => cleanup(), { once: true });
        return new Response(stream, {
          headers: {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive",
          },
        });
      } catch (e) {
        return new Response(String(e), { status: 404 });
      }
    }

    // GET /api/tail/:keyword  — SSE streaming
    const tailM = /^\/api\/tail\/(.+)$/.exec(p);
    if (req.method === "GET" && tailM) {
      const keyword = decodeURIComponent(tailM[1]!);
      // raw=1 streams the unmodified PTY bytes (ANSI/cursor control intact) so a
      // browser xterm.js can render the real terminal; default stays ANSI-stripped.
      const raw = url.searchParams.get("raw") === "1";
      try {
        const record = await resolveOne(keyword, defaultOpts());
        if (!record.log_file)
          return new Response(`pid ${record.pid}: no log_file`, { status: 404 });
        const logPath = record.log_file;

        // Assigned inside start(); called by BOTH the stream's cancel() and the
        // req.signal abort listener, so client-disconnect teardown can't leak.
        let cleanup = () => {};
        const stream = new ReadableStream({
          async start(ctrl) {
            const enc = new TextEncoder();
            const send = (text: string) =>
              ctrl.enqueue(enc.encode(`data: ${JSON.stringify(text)}\n\n`));
            const ping = () => ctrl.enqueue(enc.encode(": ping\n\n"));

            // Initial tail. Raw: replay the last ~64 KB of PTY bytes (enough to
            // contain a recent full-screen redraw so xterm converges fast).
            const initBuf = await readFile(logPath).catch(() => Buffer.alloc(0));
            if (raw)
              send(new TextDecoder().decode(initBuf.slice(Math.max(0, initBuf.length - 65536))));
            else send(await renderRawLog(initBuf, { mode: "tail", n: 96 }));

            let offset = initBuf.length;
            let closed = false;

            const heartbeat = setInterval(() => {
              if (closed) {
                clearInterval(heartbeat);
                return;
              }
              ping();
            }, 15_000);

            // eslint-disable-next-line no-control-regex
            const ansiRe =
              /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
            // eslint-disable-next-line no-control-regex
            const ctrlRe = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

            // Stream only the bytes appended since `offset` (incremental read,
            // not a full re-read), driven by fs.watch for near-instant echo with
            // a short fallback poll in case the watcher misses an event. The old
            // 300 ms full-file poll was the dominant typing-echo latency.
            const fh = await open(logPath, "r").catch(() => null);
            let reading = false;
            const flush = async (viaPoll = false) => {
              if (closed || reading || !fh) return;
              reading = true;
              try {
                const { size } = await fh.stat();
                if (size < offset) offset = size; // truncated/rotated
                if (size > offset) {
                  // The safety-net poll found appended bytes the watcher never
                  // announced — suspicious: the watcher may be dead (a
                  // long-lived daemon can reach a state where fs.watch
                  // callbacks stop firing process-wide; observed alongside the
                  // node-datachannel native-stack pathologies), leaving every
                  // keystroke echo riding the slow poll (~500ms felt lag). But
                  // a HEALTHY watcher's callback may merely be queued behind
                  // this very tick (sparse append landing just before the poll,
                  // with lastWatcherFireAt stale from an idle stretch) — so
                  // verify before demoting: give it 100ms to fire, and only
                  // then demote this stream to the fast poll it would have used
                  // had watch() failed outright.
                  if (
                    viaPoll &&
                    watcher &&
                    !demoteCheck &&
                    Date.now() - lastWatcherFireAt > POLL_WATCHED - 50
                  ) {
                    const suspectAt = Date.now();
                    demoteCheck = setTimeout(() => {
                      demoteCheck = null;
                      if (closed || !watcher) return;
                      if (lastWatcherFireAt >= suspectAt) return; // fired since — healthy
                      try {
                        watcher.close();
                      } catch {
                        /* already dead */
                      }
                      watcher = null;
                      clearInterval(poller);
                      poller = setInterval(() => void flush(true), POLL_UNWATCHED);
                    }, 100);
                  }
                  const len = size - offset;
                  const buf = Buffer.allocUnsafe(len);
                  const { bytesRead } = await fh.read(buf, 0, len, offset);
                  offset += bytesRead;
                  const chunk = buf.subarray(0, bytesRead);
                  if (raw) {
                    send(new TextDecoder().decode(chunk));
                  } else {
                    const text = new TextDecoder()
                      .decode(chunk)
                      .replace(ansiRe, "")
                      .replace(ctrlRe, "");
                    if (text.trim()) send(text.trimStart());
                  }
                }
              } catch {
                /* log gone */
              } finally {
                reading = false;
              }
            };

            let lastWatcherFireAt = Date.now(); // grace at open — see demotion above
            let demoteCheck: ReturnType<typeof setTimeout> | null = null;
            let watcher: ReturnType<typeof watch> | null = null;
            try {
              watcher = watch(logPath, () => {
                lastWatcherFireAt = Date.now();
                void flush();
              });
            } catch {
              /* fs.watch unsupported — the fallback poll below still works */
            }
            // When fs.watch is live it already gives instant echo, so the poll is
            // only a safety net → 500ms. Without a watcher it IS the primary path
            // → keep it at 60ms for low typing-echo latency. This matters when many
            // /api/tail streams are open at once (the /rgui viewer opens one per
            // node): N × a 60ms poll each was needless load on the event loop.
            // (If the watcher turns out to be dead, flush() demotes to 60ms.)
            const POLL_WATCHED = 500;
            const POLL_UNWATCHED = 60;
            let poller = setInterval(
              () => void flush(true),
              watcher ? POLL_WATCHED : POLL_UNWATCHED,
            );

            // Tear down on client disconnect via BOTH the req.signal 'abort'
            // listener and the stream's cancel() — whichever the runtime fires
            // (Bun uses abort here; other runtimes/paths may only cancel). `closed`
            // makes it idempotent so it runs exactly once and never leaks the
            // heartbeat/poller/fs-watcher/fd, however many /api/tail streams churn
            // (the /rgui viewer opens+drops one per node while panning/zooming).
            cleanup = () => {
              if (closed) return;
              closed = true;
              clearInterval(heartbeat);
              clearInterval(poller);
              if (demoteCheck) clearTimeout(demoteCheck);
              try {
                watcher?.close();
              } catch {
                /* already closed */
              }
              void fh?.close().catch(() => {});
              try {
                ctrl.close();
              } catch {
                /* already closed */
              }
            };
            req.signal.addEventListener("abort", cleanup);
          },
          cancel() {
            cleanup();
          },
        });

        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          },
        });
      } catch (e) {
        return new Response((e as Error).message, { status: 404 });
      }
    }

    // POST /api/send  body: {keyword, msg, code?, from?}
    if (req.method === "POST" && p === "/api/send") {
      let body: {
        keyword: string;
        expectedPid?: number;
        expectedCli?: string;
        expectedAgentId?: string;
        expectedStartedAt?: number;
        msg?: string;
        code?: string;
        from?: MailParty | null;
        interrupt?: boolean;
        answer?: { reqId?: string; req_id?: string; choice: string };
        /** Set by a viewer forwarding its terminal's raw bytes — see the record
         * below. Absent from every `ay send`, and from older consoles. */
        raw?: boolean;
      };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return new Response("invalid JSON body", { status: 400 });
      }
      const { keyword, code = "enter", from = null, raw = false } = body;
      let msg = body.msg ?? "";
      // A message from a shared room names the room, not our alias for it, in
      // its reply hint; fill ours in (ts/roomReplyAlias.ts).
      if (
        !raw &&
        /^<ay-(?:remote-)?msg(?:-[0-9a-f]{8})? /.test(msg) &&
        /(?:<|&lt;)alias-for-room-/.test(msg)
      ) {
        const { fillRoomAlias, roomAliases } = await import("./roomReplyAlias.ts");
        const aliases = await roomAliases();
        msg = fillRoomAlias(msg, (room) => aliases.get(room));
      }
      if (!keyword || typeof keyword !== "string") {
        return new Response("missing keyword", { status: 400 });
      }
      // A scoped interactive token may only write to the agent it's bound to
      // (the gate already confirmed canSend; bind the pid now that we have the body).
      if (authResult.kind === "scoped" && !(await scopedKeywordOk(keyword, authResult.scope))) {
        return new Response("scoped token: not bound to this agent", { status: 403 });
      }
      try {
        const record = await resolveOne(keyword, defaultOpts());
        const mismatch = sendTargetMismatch(record, body);
        if (mismatch) return new Response(mismatch, { status: 409 });
        if (!record.fifo_file)
          return new Response(`pid ${record.pid}: no fifo_file`, { status: 409 });
        const recordWireInbox = () =>
          recordWireSendInbox({
            record,
            from,
            msg,
            code,
            raw,
            stream: record.mode === "stream",
          });
        const recheckLocked = () =>
          recheckGuardedSendTarget(record, body, {
            resolve: (kw) => resolveOne(kw, defaultOpts({ active: true })),
            alive: isPidAlive,
          });
        if (record.mode === "stream") {
          const { randomUUID } = await import("node:crypto");
          const lines: string[] = [];
          if (body.answer?.choice) {
            const reqId = body.answer.reqId ?? body.answer.req_id ?? "";
            lines.push(JSON.stringify({ type: "ay_answer", reqId, choice: body.answer.choice }));
          }
          const wantsInterrupt =
            Boolean(body.interrupt) ||
            ["ctrl-c", "ctrl+c", "esc", "escape"].includes(code.toLowerCase());
          if (wantsInterrupt) {
            lines.push(
              JSON.stringify({
                type: "control_request",
                request_id: randomUUID(),
                request: { subtype: "interrupt" },
              }),
            );
          }
          let receiptId: string | undefined;
          if (msg) {
            receiptId = randomUUID();
            lines.push(
              JSON.stringify({
                type: "user",
                uuid: receiptId,
                message: { role: "user", content: msg },
              }),
            );
          }
          if (!lines.length) return new Response("empty stream payload", { status: 400 });
          let streamGone: string | null = null;
          await withIpcLock(record.pid, async () => {
            streamGone = await recheckLocked();
            if (streamGone) return;
            await writeToIpc(record.fifo_file!, lines.join("\n") + "\n");
          });
          if (streamGone) return new Response(streamGone, { status: 409 });
          // Delivered stream input: stamp the shared `.input` marker (never `.stdin`).
          await touchInputActivity(record.pid);
          await recordWireInbox();
          return Response.json({
            ok: true,
            pid: record.pid,
            cli: record.cli,
            cwd: record.cwd,
            agentId: record.agent_id,
            mode: "stream",
            receiptId,
          });
        }
        // A viewer's xterm answering the TUI's cursor/DA query: the wrapper
        // already answered, so a second reply is only a stray-byte risk.
        if (isRedundantViewerReply(raw, msg)) return Response.json({ ok: true, dropped: "reply" });
        const trailing = controlCodeFromName(code.toLowerCase());
        const fifo = record.fifo_file;
        // Same one-paste delivery `ay send` uses locally (ts/bracketedPaste.ts):
        // a remote send arrives here as a plain body and is written into a TUI
        // that would otherwise have to segment the burst by timing. NOT for a
        // `raw` write — that IS the viewer's terminal, already framing its own
        // pastes, and re-framing would nest the markers.
        const text =
          !raw &&
          shouldFramePaste({
            supported: Boolean((await cliDefaults())[record.cli]?.bracketedPaste),
            body: msg,
            isSlashCommand: isSlashCommand(msg),
          })
            ? framePaste(msg)
            : msg;
        // One transaction: the body and its Enter must reach the agent with
        // nothing spliced between them. The ~200ms settle gap below is a wide
        // window for another writer (a second viewer, an `ay send`) to land
        // bytes mid-message — see ts/ipcLock.ts.
        let ptyGone: string | null = null;
        await withIpcLock(
          record.pid,
          async () => {
            ptyGone = await recheckLocked();
            if (ptyGone) return;
            if (text && trailing) {
              await writeToIpc(fifo, text);
              await new Promise((r) => setTimeout(r, 200));
              // The settle gap is long enough for a guarded target to exit or be
              // replaced; don't send its Enter to whatever now owns the fifo.
              ptyGone = await recheckLocked();
              if (ptyGone) return;
              await writeToIpc(fifo, trailing);
            } else {
              await writeToIpc(fifo, text + trailing);
            }
          },
          (why) =>
            process.stderr.write(
              `warning: /api/send writing pid ${record.pid} without the input lock (${why})\n`,
            ),
        );
        if (ptyGone) return new Response(ptyGone, { status: 409 });
        // Record this write for the stdin flash / sort. A payload that is purely a
        // terminal auto-reply (xterm answering the TUI's cursor/DA query, forwarded
        // over this same wire) is protocol noise, not input — stamp anyDaemonWriteAt
        // but not the "meaningful" time, so a resize/redraw can't trip the flash.
        await noteStdinWrite(record.pid, record.fifo_file, isMeaningfulSendInput(msg));
        // Record the recipient's inbox on THIS host (the sender records its own
        // outbox on its host). The sender crossed the wire, so `from.cwd` names a
        // path on another machine — mark it remote so the peer's cwd isn't misread
        // as local. Only real message bodies are logged. Best-effort.
        //
        // A console forwards its terminal's stdin over this same endpoint — every
        // keystroke, xterm's own answers to the TUI's queries, and SGR mouse
        // reports — and marks those writes `raw`. `shouldRecord` drops them: the
        // mailbox is a message log, and mouse/keypress shapes are exactly the ones
        // no byte-level predicate may claim (ts/messageLog.ts).
        await recordWireInbox();
        return Response.json({
          ok: true,
          pid: record.pid,
          cli: record.cli,
          cwd: record.cwd,
          agentId: record.agent_id ?? undefined,
        });
      } catch (e) {
        return new Response((e as Error).message, { status: 404 });
      }
    }

    // POST /api/kill  body {keyword}  — force-kill a stuck agent. The console can
    // already send keystrokes (Ctrl+C, /exit) via /api/send; this is the escalation
    // for an agent too wedged to respond to those: a real SIGKILL of its process
    // GROUP (wrapper + CLI + children), via the pgid the reaper recorded. The >1
    // guards are critical — process.kill(-1)/kill(0) would signal far too much.
    if (req.method === "POST" && p === "/api/kill") {
      let body: { keyword?: string };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return new Response("invalid JSON body", { status: 400 });
      }
      const keyword = body.keyword;
      if (!keyword || typeof keyword !== "string")
        return new Response("missing keyword", { status: 400 });
      if (process.platform === "win32")
        return new Response("force-kill unsupported on a Windows serve", { status: 501 });
      try {
        const record = await resolveOne(keyword, defaultOpts({ all: true }));
        const { forceKill, forceKillTargets } = await import("./forceKill.ts");
        const { killed } = forceKill(await forceKillTargets(record));
        await updateGlobalPidStatus(record.pid, {
          status: "exited",
          exit_reason: "force-killed via console",
        }).catch(() => {});
        return Response.json({ ok: true, pid: record.pid, killed });
      } catch (e) {
        return new Response((e as Error).message, { status: 404 });
      }
    }

    // POST /api/restart  body {keyword, fresh?} — the console-native `ay restart`:
    // stop the agent (if live) then relaunch it RESUMING its session. Restart is a
    // multi-second flow (graceful /exit → wait for exit → relaunch) that must
    // OUTLIVE this request and must NOT be a child of the agent it restarts — so we
    // kick it off as a detached `agent-yes restart` and return immediately; the
    // console sees the old→new pid swap over /api/ls/subscribe. This is why restart
    // is a real server action and not a prompt typed into the agent.
    if (req.method === "POST" && p === "/api/restart") {
      let body: { keyword?: string; fresh?: boolean };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return new Response("invalid JSON body", { status: 400 });
      }
      const keyword = body.keyword;
      if (!keyword || typeof keyword !== "string")
        return new Response("missing keyword", { status: 400 });
      try {
        const record = await resolveOne(keyword, defaultOpts({ all: true }));
        // It would refuse, and nobody would see that.
        if (await lostBox(record))
          return new Response(
            `pid ${record.pid} is an agent of ay box. On a terminal, \`ay restart ${record.pid}\` ` +
              `names the command that goes on with it in its box.`,
            { status: 409 },
          );
        // By its pid it is the same agent from anywhere. In its own directory,
        // bun would run what a boxed agent has written there.
        const boxed = (await import("./box/fork.ts")).findRecordByAgent(record);
        const cwd = boxed || (await inBoxClone(record.cwd)) ? ownCwd() : record.cwd;
        const args = ["restart", String(record.pid)];
        if (body.fresh) args.push("--fresh");
        // Resolve `ay` to an absolute command — same as the /api/spawn path below.
        // The detached daemon (oxmgr/launchd/pm2) usually has a PATH WITHOUT
        // ~/.bun/bin and ~/.cargo/bin, so a bare "agent-yes"/"ay" fails with
        // "Executable not found in $PATH" — the exact error the console surfaced on
        // restart. Prefer PATH; fall back to re-running THIS process's own ay entry
        // (process.argv[1]) — always present, since the daemon is itself an `ay serve`.
        // Where `ay` is the native command, bun gets the JavaScript entry behind it.
        const ayBin = ayScriptOnPath(process.argv[1]);
        const ayCmd =
          process.platform === "win32" && ayBin.toLowerCase().endsWith(".exe")
            ? [ayBin]
            : [process.execPath, ayBin];
        // On Windows, run it through the window-less launcher's agent mode: no
        // console window that steals focus, and the restart (and the agent it
        // relaunches) outlives this daemon — see spawnHiddenDetached.ts.
        // undefined off Windows / when not installed → raw command.
        const spawnHidden = findSpawnHiddenLauncher();
        const restartArgv = [...ayCmd, ...args];
        const child = spawnHidden
          ? await spawnHiddenDetached(spawnHidden, restartArgv, {
              cwd,
              env: selfEnv(),
            })
          : Bun.spawn(restartArgv, {
              cwd,
              env: selfEnv(),
              detached: true,
              stdio: ["ignore", "ignore", "ignore"],
            });
        child.unref();
        return Response.json({ ok: true, pid: record.pid });
      } catch (e) {
        return new Response((e as Error).message, { status: 404 });
      }
    }

    // POST /api/resize/:keyword  body {cols, rows, force?, viewer?} — size the agent.
    //
    // DEFAULT (3d): report {cols,rows} as a size CAP into the negotiation (publishCap
    // + scheduleNego) — the smallest-client-wins path every other viewer uses — NOT a
    // raw winsize write. A raw write is last-writer-wins: a secondary view (console
    // tab, widget) sizing the shared PTY to its own window clobbered the agent's
    // terminal and every other viewer. As a cap, this caller's size is just one input
    // to the min; a one-shot cap fades on TTL if not renewed (a live viewer renews via
    // its presence heartbeat, so its size stays without any raw push).
    //
    // FORCE escape hatch — TRIPLE-LOCKED: master token AND body.force===true, traced
    // src=api-resize-FORCED. The operator's diagnostic override for when negotiation
    // misbehaves (kept deliberately usable). A scoped token can NEVER force — force:true
    // from a scoped token silently falls through to a cap report (no raw write, no
    // privilege leak).
    const resizeM = /^\/api\/resize\/(.+)$/.exec(p);
    if (req.method === "POST" && resizeM) {
      const keyword = decodeURIComponent(resizeM[1]!);
      let body: { cols?: number; rows?: number; force?: boolean; viewer?: string };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return new Response("invalid JSON body", { status: 400 });
      }
      const cols = Math.max(1, Math.floor(Number(body.cols) || 0));
      const rows = Math.max(1, Math.floor(Number(body.rows) || 0));
      if (!cols || !rows) return new Response("missing cols/rows", { status: 400 });
      try {
        const record = await resolveOne(keyword, defaultOpts());
        const originTrace =
          `auth=${authResult.kind} origin=${req.headers.get("origin") ?? "-"} ` +
          `ref=${req.headers.get("referer") ?? "-"} ` +
          `ua=${(req.headers.get("user-agent") ?? "-").slice(0, 80)}`;
        // FORCE: master + force:true → raw winsize write that BYPASSES negotiation.
        if (body.force === true && authResult.kind === "master") {
          process.stderr.write(
            `[api/resize] pid=${record.pid} ${cols}x${rows} src=api-resize-FORCED ${originTrace}\n`,
          );
          const file = winsizePathFor(record.pid);
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, `${cols} ${rows} ${Date.now()}\n`);
          try {
            process.kill(record.pid, "SIGWINCH");
          } catch {
            /* agent gone */
          }
          return Response.json({ ok: true, pid: record.pid, cols, rows, forced: true });
        }
        // DEFAULT: report a cap into the negotiation (no raw clobber).
        const cap = sanitizeCap({ cols, rows });
        if (!cap) return new Response("missing cols/rows", { status: 400 });
        const viewer =
          (body.viewer ? String(body.viewer).slice(0, 64) : "") ||
          (authResult.kind === "scoped" ? `api:${authResult.scope.pid}` : "api-resize");
        process.stderr.write(
          `[api/resize] pid=${record.pid} ${cols}x${rows} src=api-resize-cap viewer=${viewer} ${originTrace}\n`,
        );
        await publishCap(record.pid, viewer, cap, "viewer");
        scheduleNego(record.pid);
        return Response.json({ ok: true, pid: record.pid, cols, rows, mode: "cap" });
      } catch (e) {
        return new Response((e as Error).message, { status: 404 });
      }
    }

    // POST /api/presence  body {viewer, agent, cols, rows, sel?} — a viewer
    // self-reports which agent it's watching + its viewport (agent=null clears).
    // POST /api/perf-beacon — a viewer that MEASURED slowness reports it here.
    // The console beacons (60s cadence, only when its window saw connect.fail
    // or p95 ≥ its slow threshold) over whatever transport it already has —
    // local fetch, /api/mux, or the room's WebRTC channel — so a slow PHONE
    // lands in the same place as a slow same-PC tab. Rows append to
    // <AGENT_YES_HOME>/perf-beacons.jsonl: purely local (no cloud/telemetry
    // service), and anything headless — an agent tailing the file, a cron —
    // can watch for slowness without driving a browser. Size-capped by
    // truncate-to-recent so it can't grow unbounded.
    if (req.method === "POST" && p === "/api/perf-beacon") {
      let b: { summary?: unknown; build?: string; ua?: string; room?: string; viewer?: string };
      try {
        b = (await req.json()) as typeof b;
      } catch {
        return new Response("invalid JSON body", { status: 400 });
      }
      try {
        const home = process.env.AGENT_YES_HOME ?? path.join(homedir(), ".agent-yes");
        const file = path.join(home, "perf-beacons.jsonl");
        const line = JSON.stringify({
          t: Date.now(),
          room: String(b.room ?? "").slice(0, 64),
          viewer: String(b.viewer ?? "").slice(0, 64),
          build: String(b.build ?? "").slice(0, 16),
          ua: String(b.ua ?? "").slice(0, 120),
          summary: b.summary ?? null,
        });
        await mkdir(home, { recursive: true });
        await appendFile(file, line + "\n");
        // cap: keep the newest half once the file passes 4MB
        const st = await stat(file).catch(() => null);
        if (st && st.size > 4 * 1024 * 1024) {
          const txt = await readFile(file, "utf-8");
          await writeFile(file, txt.slice(Math.floor(txt.length / 2)).replace(/^[^\n]*\n/, ""));
        }
      } catch {
        /* best-effort — a failed beacon write must never error the viewer */
      }
      return new Response(null, { status: 204 });
    }

    if (req.method === "POST" && p === "/api/presence") {
      let b: {
        viewer?: string;
        agent?: string | number | null;
        cols?: number;
        rows?: number;
        sel?: string;
        cap?: { cols?: number; rows?: number };
      };
      try {
        b = (await req.json()) as typeof b;
      } catch {
        return new Response("invalid JSON body", { status: 400 });
      }
      const viewer = String(b.viewer ?? "").slice(0, 64);
      if (!viewer) return new Response("missing viewer", { status: 400 });
      // A scoped token may only report presence/caps for the agent it's bound to.
      if (
        authResult.kind === "scoped" &&
        b.agent != null &&
        String(b.agent) !== authResult.scope.pid
      )
        return new Response("scoped token: not bound to this agent", { status: 403 });
      // The agent this viewer WAS on — if the entry moves (agent switch) or
      // clears, that agent's negotiated size must be recomputed (grow-back).
      const prevAgent = presence.get(viewer)?.agent;
      const cap = sanitizeCap(b.cap);
      if (b.agent == null) presence.delete(viewer);
      else
        presence.set(viewer, {
          viewer,
          agent: String(b.agent),
          cols: Math.max(0, Math.floor(Number(b.cols) || 0)),
          rows: Math.max(0, Math.floor(Number(b.rows) || 0)),
          sel: typeof b.sel === "string" ? b.sel.slice(0, 200) : null,
          cap,
          ts: Date.now(),
        });
      // Mirror this viewer's SIZE cap into the shared cap store so sibling daemons
      // negotiate off it too. A cleared/agent-switched/cap-less viewer withdraws its
      // cap (from the old agent) so its size stops counting immediately, not on TTL.
      if (prevAgent != null && String(prevAgent) !== String(b.agent ?? ""))
        await withdrawCap(Number(prevAgent), viewer);
      if (b.agent != null) {
        if (cap) await publishCap(Number(b.agent), viewer, cap, "viewer");
        else await withdrawCap(Number(b.agent), viewer);
        scheduleNego(Number(b.agent));
      }
      if (prevAgent != null && String(prevAgent) !== String(b.agent ?? ""))
        scheduleNego(Number(prevAgent));
      return new Response(null, { status: 204 });
    }
    // GET /api/presence — all live viewers (TTL-pruned), for "who's watching".
    if (req.method === "GET" && p === "/api/presence") {
      const now = Date.now();
      const live: unknown[] = [];
      for (const [k, v] of presence) {
        if (now - v.ts > PRESENCE_TTL_MS) presence.delete(k);
        else live.push(v);
      }
      return Response.json(live);
    }

    // POST /api/spawn  body {cli, cwd?, from?, prompt?} — launch a new agent.
    // `from` (a GitHub URL / owner/repo@branch / owner/repo/tree/branch) is
    // resolved to a ready worktree via codehost/provision (the shared workspace
    // standard); otherwise `cwd` is resolved against the workspace root and
    // created if missing (Layer-0 plain-dir provisioning — no more ENOENT 500).
    if (req.method === "POST" && p === "/api/spawn") {
      let body: {
        cli?: string;
        model?: unknown;
        advisor?: unknown;
        effort?: unknown;
        args?: unknown;
        cwd?: string;
        from?: string;
        prompt?: string;
        yes?: boolean;
        create?: boolean;
        branch?: string; // raw-clone path only (github specs embed the branch in `from`)
        fork?: { fromCwd?: string; branch?: string };
      };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return new Response("invalid JSON body", { status: 400 });
      }
      if (!body || typeof body !== "object" || Array.isArray(body))
        return new Response("Expected a spawn object", { status: 400 });
      const cli = String(body.cli ?? "claude");
      if (!SUPPORTED_CLIS.includes(cli as never))
        return new Response(`unsupported cli: ${cli}`, { status: 400 });
      let vendorArgs: string[];
      try {
        vendorArgs = spawnOptionArgs(cli, body);
      } catch (e) {
        return new Response((e as Error).message, { status: 400 });
      }
      const prompt = String(body.prompt ?? "");

      // Capability enforcement, BEFORE admission control and any provisioning: a
      // request that this environment will never honour must fail immediately,
      // not after cloning a repo. `yes` appends the CLI's own "yolo" flag, which
      // disables its confirmation gate — so a restricted environment refuses it
      // outright rather than silently downgrading to a safe spawn (which would
      // hand back an agent that looks like what was asked for and isn't). The
      // environment declares the cap on its env node / GET /api/host, and it is
      // enforced HERE, host-side, the way agentShare's default-deny is: a client
      // cannot ask its way past it. Issue #236.
      const wantsSkipPermissions = body.yes === true;
      if (wantsSkipPermissions && !allowsSkipPermissions()) {
        return new Response(
          `this environment does not permit skip-permissions agents ` +
            `(caps.skipPermissions=false) — spawn without \`yes\`, or set ` +
            `"allowSkipPermissions": true in ~/.agent-yes/config.json ` +
            `(or AGENT_YES_ALLOW_SKIP_PERMISSIONS=1) on the host`,
          { status: 403 },
        );
      }

      // Admission control BEFORE any provisioning (clone/worktree) so a capped
      // request fails fast without doing expensive work. Enforces the optional
      // concurrency cap + memory floor that keep a fan-out of agents from
      // driving the host into the OOM-killer. 429 = back-pressure, retry later.
      const reject = await spawnRejectionReason();
      if (reject) return new Response(reject, { status: 429 });

      // Resolve the working directory. A `from` source is provisioned (clone /
      // worktree) through codehost/provision; a plain `cwd` is resolved to the
      // workspace root and mkdir-p'd so a missing dir no longer ENOENTs.
      let cwd: string;
      let provisioned: { action: string; folder: string } | null = null;
      const fork =
        body.fork &&
        typeof body.fork.fromCwd === "string" &&
        body.fork.fromCwd.trim() &&
        typeof body.fork.branch === "string" &&
        body.fork.branch.trim()
          ? { fromCwd: body.fork.fromCwd.trim(), branch: body.fork.branch.trim() }
          : null;
      // A fork request that didn't resolve to a valid source must fail LOUDLY, not
      // silently fall through to the plain-`cwd` branch below — that would spawn
      // the agent in the workspace root (≈ where `ay serve` runs) instead of a
      // worktree off the intended branch, which looks like the agent "ignoring"
      // the fork. An empty/garbled fork object is a client bug; surface it as 400.
      if (body.fork != null && !fork)
        return new Response("fork requires a non-empty fromCwd and branch", { status: 400 });
      if (fork && (await inBoxClone(fork.fromCwd)))
        return new Response(`cannot fork ${fork.fromCwd}: ${NOT_IN_A_CLONE}`, { status: 409 });
      const from = typeof body.from === "string" ? body.from.trim() : "";
      if (fork) {
        // Fork the anchor agent's branch into a new sibling worktree via
        // codehost/provision (git worktree off HEAD, no clone), then spawn the
        // agent there. The fork is clean — committed work only; the source's
        // uncommitted changes stay put (codehost forkWorktree defaults wip:false,
        // and we don't opt in).
        let prov: {
          forkWorktree: (o: { fromCwd: string; branch: string; wsRoot?: string }) => Promise<{
            ok: boolean;
            folder: string;
            action: string;
            error?: string;
            spec?: { owner: string; repo: string };
          }>;
        };
        try {
          prov = (await importProvisionModule()) as typeof prov;
        } catch (e) {
          return new Response(
            `fork needs a provision implementation — '@snomiao/ws-provision' (bundled ` +
              `dependency) or a bun-linked 'codehost': ${(e as Error).message}`,
            { status: 501 },
          );
        }
        // koho-style provision gate — runs BEFORE the worktree + setup-repo.sh so
        // it can select the git identity for this fork; its exit code overrides
        // the allowlist. When no hook is configured, falls through to the allowlist
        // check after the fork resolves owner/repo.
        const forkOrigin = originOwnerRepo(fork.fromCwd);
        const forkHook = await runProvisionHook(fork.fromCwd, {
          KOHO_ACTION: "fork",
          KOHO_FROM_CWD: fork.fromCwd,
          KOHO_BRANCH: fork.branch,
          KOHO_OWNER: forkOrigin?.owner ?? "",
          KOHO_REPO: forkOrigin?.repo ?? "",
          KOHO_WS_ROOT: getProvisionRoot() ?? "",
        });
        if (forkHook.ran && !forkHook.ok)
          return new Response(
            `provision hook denied this fork (exit ${forkHook.code})` +
              (forkHook.detail ? `:\n${forkHook.detail}` : ""),
            { status: 403 },
          );
        let result: {
          ok: boolean;
          folder: string;
          action: string;
          error?: string;
          spec?: { owner: string; repo: string };
        };
        try {
          const wsRoot = getProvisionRoot();
          result = await prov.forkWorktree({
            fromCwd: fork.fromCwd,
            branch: fork.branch,
            ...(wsRoot ? { wsRoot } : {}),
          });
        } catch (e) {
          return new Response(`fork failed: ${(e as Error).message}`, { status: 502 });
        }
        if (!result?.ok) return new Response(result?.error ?? "fork failed", { status: 502 });
        // Allowlist gate — only when a provision hook did NOT already gate this
        // (a configured hook overrides the allowlist). The fork runs setup-repo.sh
        // (code exec), the same risk surface as `from`.
        if (
          !forkHook.ran &&
          result.spec &&
          !isProvisionAllowed(result.spec.owner, result.spec.repo)
        )
          return new Response(
            `forking '${result.spec.owner}/${result.spec.repo}' is not allowed — add the owner ` +
              `to provisionAllowlist in ~/.agent-yes/config.json (or "*" to allow all), ` +
              `or set a provisionHook to gate it yourself`,
            { status: 403 },
          );
        cwd = result.folder;
        provisioned = { action: result.action, folder: result.folder };
      } else if (from && parseGitUrl(from)) {
        // Non-GitHub git URL (gitlab, self-hosted, …): raw `git clone` into the
        // standard layout <wsRoot>/<owner>/<repo>/tree/<branch> — no provision
        // module, no setup-repo.sh. Same admission gates as the github path:
        // provision hook first (it may select credentials), else the allowlist.
        const gitSrc = parseGitUrl(from)!;
        const branch = typeof body.branch === "string" ? body.branch.trim() : "";
        // the branch lands in a filesystem path (tree/<branch>) — no empty/./..
        // segments, no option-looking names
        const badBranch = (b: string) =>
          b.startsWith("-") || b.split("/").some((s) => !s || s === "." || s === "..");
        if (branch && badBranch(branch))
          return new Response(`invalid branch name: ${branch}`, { status: 400 });
        const gitHook = await runProvisionHook(getProvisionRoot() ?? homedir(), {
          KOHO_ACTION: "from",
          KOHO_SOURCE: from,
          KOHO_OWNER: gitSrc.owner,
          KOHO_REPO: gitSrc.repo,
          KOHO_BRANCH: branch,
          KOHO_WS_ROOT: getProvisionRoot() ?? "",
        });
        if (gitHook.ran) {
          if (!gitHook.ok)
            return new Response(
              `provision hook denied '${gitSrc.owner}/${gitSrc.repo}' (exit ${gitHook.code})` +
                (gitHook.detail ? `:\n${gitHook.detail}` : ""),
              { status: 403 },
            );
        } else if (!isProvisionAllowed(gitSrc.owner, gitSrc.repo)) {
          return new Response(
            `provisioning '${gitSrc.owner}/${gitSrc.repo}' is not allowed — add the owner to ` +
              `provisionAllowlist in ~/.agent-yes/config.json (or "*" to allow all), ` +
              `or set a provisionHook to gate it yourself`,
            { status: 403 },
          );
        }
        const wsRootDir = getProvisionRoot() ?? path.join(homedir(), "ws");
        const base = path.join(wsRootDir, gitSrc.owner, gitSrc.repo, "tree");
        const destFor = (b: string) => path.join(base, b);
        if (branch && existsSync(path.join(destFor(branch), ".git"))) {
          // already provisioned — reuse; a fetch/pull is the agent's business
          cwd = destFor(branch);
          provisioned = { action: "existing", folder: cwd };
        } else {
          const tmp = path.join(base, `.clone-${process.pid}-${Date.now().toString(36)}`);
          try {
            await mkdir(base, { recursive: true });
          } catch (e) {
            return new Response(`cannot create ${base}: ${(e as Error).message}`, { status: 500 });
          }
          const cloneMs = 300_000;
          let created = false;
          let r = await runCapture(
            branch
              ? ["git", "clone", "--branch", branch, "--", gitSrc.url, tmp]
              : ["git", "clone", "--", gitSrc.url, tmp],
            { timeoutMs: cloneMs },
          );
          if (!r.ok && branch && body.create === true) {
            // branch may not exist yet — clone the default and branch off it
            await rm(tmp, { recursive: true, force: true }).catch(() => {});
            r = await runCapture(["git", "clone", "--", gitSrc.url, tmp], { timeoutMs: cloneMs });
            if (r.ok) {
              const co = await runCapture(["git", "-C", tmp, "checkout", "-b", branch]);
              if (!co.ok) r = co;
              else created = true;
            }
          }
          if (!r.ok) {
            await rm(tmp, { recursive: true, force: true }).catch(() => {});
            return new Response(
              `git clone failed: ${(r.stderr.trim() || "unknown").slice(0, 500)}` +
                (branch && body.create !== true
                  ? "\n(if the branch doesn't exist yet, retry with create:true)"
                  : ""),
              { status: 502 },
            );
          }
          const head = await runCapture(["git", "-C", tmp, "rev-parse", "--abbrev-ref", "HEAD"]);
          let actual = branch || (head.ok ? head.stdout.trim() : "") || "main";
          if (badBranch(actual)) actual = "main";
          const dest = destFor(actual);
          if (existsSync(dest)) {
            // raced/already there — keep the existing checkout, drop ours
            await rm(tmp, { recursive: true, force: true }).catch(() => {});
          } else {
            try {
              await mkdir(path.dirname(dest), { recursive: true });
              await rename(tmp, dest);
            } catch (e) {
              await rm(tmp, { recursive: true, force: true }).catch(() => {});
              return new Response(`cannot place checkout at ${dest}: ${(e as Error).message}`, {
                status: 500,
              });
            }
          }
          cwd = dest;
          provisioned = { action: created ? "cloned+new-branch" : "cloned", folder: dest };
        }
      } else if (from) {
        type Spec = { owner: string; repo: string; branch: string };
        let prov: {
          parseSource?: (s: string) => Spec | null;
          parseSpec: (s: string) => Spec | null;
          provision: (
            spec: Spec,
            opts?: { wsRoot?: string },
          ) => Promise<{
            ok: boolean;
            folder: string;
            action: string;
            error?: string;
            reason?: string;
          }>;
          createBranch?: (
            spec: Spec,
            opts?: { wsRoot?: string },
          ) => Promise<{
            ok: boolean;
            folder: string;
            action: string;
            error?: string;
            reason?: string;
          }>;
        };
        try {
          prov = (await importProvisionModule()) as typeof prov;
        } catch (e) {
          return new Response(
            `spawn-from needs a provision implementation — '@snomiao/ws-provision' (bundled ` +
              `dependency) or a bun-linked 'codehost': ${(e as Error).message}`,
            { status: 501 },
          );
        }
        // Malformed input (e.g. bad %-encoding) must surface as 400, not a 500.
        let spec: Spec | null;
        try {
          spec =
            typeof prov.parseSource === "function"
              ? prov.parseSource(from)
              : prov.parseSpec(normalizeGithubSource(from));
        } catch {
          spec = null;
        }
        if (!spec) return new Response(`unrecognized spawn source: ${from}`, { status: 400 });
        // Provisioning clones the repo and runs its setup script (dependency
        // installs + package lifecycle hooks = code execution on the host), so it
        // is gated. A koho-style provision hook, when configured, runs first (to
        // select the git identity for the clone) and its exit code IS the gate,
        // overriding the allowlist; otherwise the owner/repo allowlist gates it
        // (empty allowlist = deny all).
        const fromHook = await runProvisionHook(getProvisionRoot() ?? homedir(), {
          KOHO_ACTION: "from",
          KOHO_SOURCE: from,
          KOHO_OWNER: spec.owner,
          KOHO_REPO: spec.repo,
          KOHO_BRANCH: spec.branch,
          KOHO_WS_ROOT: getProvisionRoot() ?? "",
        });
        if (fromHook.ran) {
          if (!fromHook.ok)
            return new Response(
              `provision hook denied '${spec.owner}/${spec.repo}' (exit ${fromHook.code})` +
                (fromHook.detail ? `:\n${fromHook.detail}` : ""),
              { status: 403 },
            );
        } else if (!isProvisionAllowed(spec.owner, spec.repo)) {
          return new Response(
            `provisioning '${spec.owner}/${spec.repo}' is not allowed — add the owner to ` +
              `provisionAllowlist in ~/.agent-yes/config.json (or "*" to allow all), ` +
              `or set a provisionHook to gate it yourself`,
            { status: 403 },
          );
        }
        let result: {
          ok: boolean;
          folder: string;
          action: string;
          error?: string;
          reason?: string;
        };
        try {
          const wsRoot = getProvisionRoot();
          result = await prov.provision(spec, wsRoot ? { wsRoot } : undefined);
          // `create:true` = the "ay ws new --create" semantics: when the branch
          // doesn't exist on the remote, branch it off the default locally.
          // Runs INSIDE the hook/allowlist gate above — same repo, same risk.
          if (
            !result?.ok &&
            body.create === true &&
            result?.reason === "branch-not-found" &&
            typeof prov.createBranch === "function"
          ) {
            result = await prov.createBranch(spec, wsRoot ? { wsRoot } : undefined);
          }
        } catch (e) {
          return new Response(`provision failed: ${(e as Error).message}`, { status: 502 });
        }
        if (!result?.ok)
          return new Response(
            (result?.error ?? "provision failed") +
              (result?.reason === "branch-not-found" && body.create !== true
                ? "\n(branch missing on the remote — retry with create:true to branch off the default)"
                : ""),
            { status: 502 },
          );
        cwd = result.folder;
        provisioned = { action: result.action, folder: result.folder };
      } else {
        cwd = resolveSpawnCwd(body.cwd);
        try {
          await mkdir(cwd, { recursive: true });
        } catch (e) {
          return new Response(`cannot create cwd ${cwd}: ${(e as Error).message}`, { status: 500 });
        }
      }
      // Whoever names a repository only does not know what is at its default branch.
      if (provisioned && (await inBoxClone(cwd)))
        return new Response(`${cwd} is ${NOT_IN_A_CLONE}`, { status: 409 });
      process.stderr.write(
        `→ console spawned:  ay ${cli}${prompt ? ` -- "${prompt.slice(0, 60)}"` : ""}  (cwd: ${cwd}${provisioned ? `, ${provisioned.action}` : ""})\n`,
      );
      // Resolve `ay` to an absolute command. The detached daemon (oxmgr/launchd/
      // pm2) usually has a PATH WITHOUT ~/.bun/bin, so a bare "ay" fails with
      // "Executable not found in $PATH: ay". Prefer PATH; fall back to re-running
      // THIS process's own ay entry (process.argv[1]) — always present, since the
      // daemon is itself an `ay serve`. Where `ay` is the native command, bun
      // gets the JavaScript entry behind it.
      const ayBin = ayScriptOnPath(process.argv[1]);
      const ayCmd =
        process.platform === "win32" && ayBin.toLowerCase().endsWith(".exe")
          ? [ayBin]
          : [process.execPath, ayBin];
      // `-y` goes BEFORE the prompt separator so it is parsed as an agent-yes
      // flag (global flags precede the CLI's own args), and only after the
      // capability check above has allowed it.
      const agentArgv = [
        ...ayCmd,
        ...(wantsSkipPermissions ? ["-y"] : []),
        cli,
        ...vendorArgs,
        ...(prompt ? ["--", prompt] : []),
      ];
      // don't leak our Claude Code session into the agent
      const agentEnv = freshAgentEnv();
      // Correlation id: the spawn response returns the `ay` LAUNCHER pid, which is
      // NOT the agent's registered pid — so the caller can't find the agent it just
      // spawned. Mint a 12-hex id (the agent_id format), inject it as
      // AGENT_YES_AGENT_ID, and return it. Both runtimes adopt it as their agent_id
      // (instead of minting a random one) and strip it from the wrapped CLI's env so
      // subagents don't inherit and collide. The caller can then address the agent
      // immediately: `ay <verb> <remote>:<agentId>`.
      const agentId = randomBytes(6).toString("hex");
      // On Windows, start the agent through the window-less launcher's agent mode
      // (`ay-spawn-hidden --detach`): no console window that grabs focus — the
      // exact annoyance when spawning an agent from the web console — and the
      // agent leaves this daemon's Job Objects and process tree, so a daemon
      // restart or `oxmgr stop` doesn't kill it (see spawnHiddenDetached.ts).
      // undefined off Windows / when the launcher isn't installed → fall back to
      // the raw argv. `child.pid` is the agent's pid, or the launcher's pid when an
      // old launcher forced the fallback; `agentId` remains the stable handle the
      // console addresses by.
      const spawnHidden = findSpawnHiddenLauncher();
      // Detach the agent into its OWN session (setsid). When `ay serve` runs WITH a
      // controlling terminal (started in a shell rather than as a headless daemon),
      // an undetached child inherits the daemon's session + controlling tty and lands
      // in a *background* process group. The first terminal op it makes then raises
      // SIGTTOU/SIGTTIN → the child is STOPPED before emitting any output (console
      // renders nothing), and the stop hits the whole group — freezing `ay serve`
      // itself. `detached: true` (setsid) gives the agent a fresh session with no
      // controlling terminal, immune to both. Matches the restart/openBrowser paths.
      try {
        const hook = getSpawnHook();
        if (hook) {
          // Host-local spawn hook (trusted local code, never network-writable). We
          // run it via POSIX `sh -c` then `exec "$@"` the real agent — the agent
          // argv is passed as positional params ($1…), so the prompt is NEVER
          // shell-parsed (no quoting/injection surface). `set -e` aborts the spawn
          // if any hook step fails. No `-l`: we don't re-source rc files here (the
          // env is already the recovered login-shell env via freshAgentEnv). cwd
          // and cli are exposed as env for the hook to consume.
          const shell = process.env.AGENT_YES_SPAWN_SHELL?.trim() || "/bin/sh";
          const script = `set -e\n${hook}\nexec "$@"`;
          const errPath = path.join(
            agentYesHome(),
            `spawn-hook-${process.pid}-${performance.now().toString(36).replace(".", "")}.err`,
          );
          // File-backed stderr never blocks the child (a pipe we stop draining
          // after exec would), and bounds our read to the first few KB.
          const hookArgv = [shell, "-c", script, "ay-spawn", ...agentArgv];
          const hookEnv = {
            ...agentEnv,
            AGENT_YES_CWD: cwd,
            AGENT_YES_CLI: cli,
            AGENT_YES_AGENT_ID: agentId,
          };
          // Handshake window: surface an EARLY hook/provision failure synchronously.
          // If the child exits non-zero within the window, the hook failed before the
          // agent settled — return the captured stderr. If it's still alive after
          // the window, `exec` succeeded (or the agent is running) → detach and
          // report success. We can't always attribute a failure to the hook vs the
          // agent, so we just surface the captured output.
          const windowMs = Number(process.env.AGENT_YES_SPAWN_HOOK_TIMEOUT_MS) || 5000;
          // Through the launcher, `--wait-ms` keeps it up for the same window so an
          // early exit code still reaches `child.exited`. Bun writes a file target
          // without truncating it, so clear what a fallback attempt left behind.
          const child = spawnHidden
            ? await spawnHiddenDetached(spawnHidden, hookArgv, {
                cwd,
                env: hookEnv,
                waitMs: windowMs,
                stderr: () => {
                  try {
                    unlinkSync(errPath);
                  } catch {
                    /* nothing to clear */
                  }
                  return Bun.file(errPath);
                },
              })
            : Bun.spawn(hookArgv, {
                cwd,
                detached: true,
                env: hookEnv,
                stdin: "ignore",
                stdout: "ignore",
                stderr: Bun.file(errPath),
              });
          const exitCode = await Promise.race([
            child.exited,
            new Promise<null>((r) => setTimeout(() => r(null), windowMs)),
          ]);
          if (exitCode !== null && exitCode !== 0) {
            let detail = "";
            try {
              detail = (await Bun.file(errPath).text()).slice(0, 4096);
            } catch {
              /* no stderr captured */
            }
            await unlink(errPath).catch(() => {});
            return new Response(
              `spawn hook failed (exit ${exitCode})${detail ? `:\n${detail.trimEnd()}` : ""}`,
              { status: 502 },
            );
          }
          child.unref();
          // Clean up the stderr sidecar. On POSIX the running agent may still hold
          // the fd; unlinking an open file is harmless (the inode lives until
          // close), so a brief delay is enough to keep early-failure reads valid.
          setTimeout(() => void unlink(errPath).catch(() => {}), 60_000).unref?.();
          return Response.json({
            ok: true,
            pid: child.pid,
            agentId,
            cli,
            cwd,
            hook: true,
            ...(provisioned ? { provisioned } : {}),
          });
        }
        const env = selfEnv({ ...agentEnv, AGENT_YES_AGENT_ID: agentId });
        const child = spawnHidden
          ? await spawnHiddenDetached(spawnHidden, agentArgv, { cwd, env })
          : Bun.spawn(agentArgv, {
              cwd,
              detached: true,
              env,
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
            });
        child.unref();
        return Response.json({
          ok: true,
          pid: child.pid,
          agentId,
          cli,
          cwd,
          ...(provisioned ? { provisioned } : {}),
        });
      } catch (e) {
        return new Response((e as Error).message, { status: 500 });
      }
    }

    // ---- Single-agent view-only shares (docs/agent-sharing.md, Option X) ------
    // Mint / list / revoke scoped share rooms. Reachable by whoever already holds
    // full control of this host (the local token or the master fleet room) — a
    // scoped viewer can't reach these (its scopedFetch 403s /api/share*).

    // POST /api/share  body {agent, perm?}  → mint a fresh view-only room for ONE
    // agent and return its share link.
    if (req.method === "POST" && p === "/api/share") {
      let body: { agent?: string; perm?: "r" | "rw" };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return new Response("invalid JSON body", { status: 400 });
      }
      if (!body.agent) return new Response("agent required", { status: 400 });
      const perm = body.perm ?? "r";
      if (perm !== "r" && perm !== "rw")
        return new Response(`invalid perm ${perm} (want r or rw)`, { status: 400 });
      try {
        const { createScopedShare } = await import("./agentShare.ts");
        const share = await createScopedShare({
          agent: body.agent,
          perm,
          localFetch: apiFetch,
          apiToken: token,
        });
        return Response.json(share);
      } catch (e) {
        const msg = (e as Error).message;
        const status = /too many active shares/.test(msg)
          ? 409
          : /no agent matched|no stable/.test(msg)
            ? 404
            : 500;
        return new Response(msg, { status });
      }
    }

    // GET /api/shares  → active scoped shares (for the manage/revoke UI).
    if (req.method === "GET" && p === "/api/shares") {
      const { listShares } = await import("./agentShare.ts");
      return Response.json(listShares());
    }

    // DELETE /api/share/:shareId  → revoke (close the room).
    const revokeM = /^\/api\/share\/([^/]+)$/.exec(p);
    if (req.method === "DELETE" && revokeM) {
      const { revokeShare } = await import("./agentShare.ts");
      const ok = revokeShare(decodeURIComponent(revokeM[1]!));
      return new Response(ok ? "revoked" : "no such share", { status: ok ? 200 : 404 });
    }

    // POST /api/expose  body {port}  → share 127.0.0.1:<port> through the edge
    // relay and return {url, claim} (a fresh single-use claim link each call).
    if (req.method === "POST" && p === "/api/expose") {
      let body: { port?: number; relay?: string };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return new Response("invalid JSON body", { status: 400 });
      }
      const port = Number(body.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return new Response("valid port required", { status: 400 });
      }
      try {
        const { ensureExposure } = await import("./expose.ts");
        const h = await ensureExposure(port, body.relay);
        return Response.json({
          id: h.id,
          port: h.port,
          url: h.url,
          claim: h.mintClaim(),
          createdAt: h.createdAt,
        });
      } catch (e) {
        return new Response(`expose failed: ${(e as Error).message}`, { status: 502 });
      }
    }

    // GET /api/exposes  → active port exposures (for the console's ports manager).
    if (req.method === "GET" && p === "/api/exposes") {
      const { listExposures } = await import("./expose.ts");
      return Response.json(listExposures());
    }

    // DELETE /api/expose/:port  → revoke (the URL then answers 502).
    const unexposeM = /^\/api\/expose\/(\d+)$/.exec(p);
    if (req.method === "DELETE" && unexposeM) {
      const { stopExposure } = await import("./expose.ts");
      const ok = stopExposure(Number(unexposeM[1]));
      return new Response(ok ? "revoked" : "no such exposure", { status: ok ? 200 : 404 });
    }

    return new Response("Not Found", { status: 404 });
  };

  // Web console: the lab UI served straight from the package, so --http needs
  // no separate proxy and no agent-yes.com. Static routes are unauthenticated
  // (the page holds no secrets); the page carries the token via the #k= link
  // and sends it on every /api call.
  const uiDir = packageUiDir();
  // Defense-in-depth CSP for the console document served by --http (mirrors the
  // one in lab/ui/cf/worker.ts — keep them in sync). The console renders remote
  // host-supplied agent metadata, so we constrain where an injection could send
  // data even though output is escaped. connect-src allows any wss: so custom
  // signaling hosts still work; 'self' covers same-origin /api + EventSource.
  const CONSOLE_CSP = [
    "default-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.jsdelivr.net https://static.cloudflareinsights.com",
    "connect-src 'self' https://s.agent-yes.com https://agent-yes.com https://cloudflareinsights.com wss:",
    "worker-src 'self'",
    "manifest-src 'self'",
  ].join("; ");
  // The /r (rgui) page is embeddable: its #node=<pid>&embed view is the
  // federation renderHints.embed target, iframed by OTHER rgui hosts over the
  // node rect — so frame-ancestors opens up, unlike the console's 'none'.
  const RGUI_CSP = CONSOLE_CSP.replace("frame-ancestors 'none'", "frame-ancestors *")
    // #feed= mirrors fetch OTHER rgui hosts' envelopes (federation consumers):
    // otoji.org in prod, localhost/loopback for wrangler-dev feeds
    .replace(
      "connect-src 'self'",
      "connect-src 'self' https://otoji.org http://127.0.0.1:* http://localhost:*",
    );
  const serveUiFile = async (name: string, type: string, csp = CONSOLE_CSP): Promise<Response> => {
    try {
      const buf = await readFile(path.join(uiDir, name));
      const headers: Record<string, string> = { "Content-Type": type };
      if (type.includes("text/html")) headers["Content-Security-Policy"] = csp;
      return new Response(buf, { headers });
    } catch {
      return new Response("UI assets not found in this install — use the /api endpoints", {
        status: 404,
      });
    }
  };
  // POST /cb/<cap> — the PUBLIC visitor-callback route for `ay callback`
  // embeds. Authentication is the signed capability itself (send-only, one
  // agent, hard expiry), NEVER the serve token, so it lives outside apiFetch's
  // checkAuth gate. One-way and info-tight by design: responses carry ok/fail
  // only — no pid, cwd, or agent details leak to the public page. CORS is
  // wide open on purpose (snippets are embedded on third-party report sites).
  const CB_CORS: Record<string, string> = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
  const cbJson = (status: number, body: Record<string, unknown>): Response =>
    Response.json(body, { status, headers: CB_CORS });
  // Per-capability rate limit: a public page must not be able to flood an
  // agent's stdin. Sliding window, in-memory (a daemon restart resets it —
  // acceptable for a limiter, the capability signature is the real gate).
  const CB_RATE_MAX = 6;
  const CB_RATE_WINDOW_MS = 60_000;
  const cbRecent = new Map<string, number[]>();
  const handleCallback = async (req: Request, p: string): Promise<Response> => {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CB_CORS });
    if (req.method !== "POST") return cbJson(405, { error: "POST only" });
    const cap = p.slice("/cb/".length);
    const secret = loadCallbackSecretReadOnly();
    // No secret on this host = no capability was ever minted here: 404, and
    // never mint one as a side effect of unauthenticated traffic.
    if (!secret) return cbJson(404, { error: "unknown" });
    const v = verifyCapability(secret, cap, Date.now());
    if (!v.ok) {
      // Expired is surfaced distinctly (the widget tells the visitor to ask
      // for a re-issue); malformed and badsig are indistinguishable 404s.
      if (v.reason === "expired") return cbJson(410, { expired: true });
      return cbJson(404, { error: "unknown" });
    }
    if (isCallbackRevoked(v.payload.id)) return cbJson(410, { expired: true });
    const now = Date.now();
    const recent = (cbRecent.get(v.payload.id) ?? []).filter((t) => now - t < CB_RATE_WINDOW_MS);
    if (recent.length >= CB_RATE_MAX) return cbJson(429, { error: "rate limited" });
    recent.push(now);
    cbRecent.set(v.payload.id, recent);
    let msg: string;
    try {
      const body = (await req.json()) as { msg?: unknown };
      msg = String(body?.msg ?? "").trim();
    } catch {
      return cbJson(400, { error: "invalid JSON body" });
    }
    if (!msg) return cbJson(400, { error: "empty message" });
    if (Buffer.byteLength(msg, "utf8") > MAX_CALLBACK_MSG_BYTES)
      return cbJson(413, { error: "message too large" });
    try {
      const record = await resolveOne(v.payload.agent, defaultOpts());
      // The capability names ONE agent_id; resolveOne matching anything else
      // (prefix collisions aside, ids are full here) would be a scope break.
      if (record.agent_id !== v.payload.agent || !record.fifo_file)
        return cbJson(409, { error: "agent unavailable" });
      const framed = frameVisitorMessage(v.payload.id, msg);
      const cbFifo = record.fifo_file;
      await withIpcLock(
        record.pid,
        async () => {
          await writeToIpc(cbFifo, framed);
          await new Promise((r) => setTimeout(r, 200));
          await writeToIpc(cbFifo, controlCodeFromName("enter"));
        },
        (why) =>
          process.stderr.write(
            `warning: callback writing pid ${record.pid} without the input lock (${why})\n`,
          ),
      );
      await noteStdinWrite(record.pid, record.fifo_file, true);
      await recordInbox({
        at: Date.now(),
        // A stranger on the public callback page. The framing in `body` says so
        // to a reader; `origin` says so to the listing.
        origin: "visitor",
        from: null,
        to: { pid: record.pid, cli: record.cli, cwd: record.cwd, agent_id: record.agent_id },
        body: framed,
        confirmed: true,
        wrapped: true,
        remote: "wire",
      });
      return cbJson(200, { ok: true });
    } catch {
      // resolveOne threw = the target agent is gone. Same shape as any other
      // delivery failure — the public page learns nothing about the host.
      return cbJson(409, { error: "agent unavailable" });
    }
  };
  const httpFetch = async (
    req: Request,
    srv?: { upgrade: (r: Request, o?: unknown) => boolean },
  ): Promise<Response> => {
    const p = new URL(req.url).pathname;
    if (req.method === "GET" && (p === "/" || p === "/index.html"))
      return serveUiFile("index.html", "text/html; charset=utf-8");
    // /r — the rgui forest page (built to lab/ui/rgui/dist by scripts/build-rgui.ts),
    // served here so renderHints.embed URLs work with no extra host. Relative
    // asset paths need the trailing slash, so bare /r redirects.
    if (req.method === "GET" && p === "/r") return Response.redirect("/r/", 302);
    if (req.method === "GET" && (p === "/r/" || p === "/r/index.html"))
      return serveUiFile("rgui/dist/index.html", "text/html; charset=utf-8", RGUI_CSP);
    if (req.method === "GET" && p === "/r/main.js")
      return serveUiFile("rgui/dist/main.js", "text/javascript; charset=utf-8");
    if (req.method === "GET" && p === "/r/main.js.map")
      return serveUiFile("rgui/dist/main.js.map", "application/json");
    if (
      req.method === "GET" &&
      (p === "/device-sync.js" || p === "/device-transfer.js" || p === "/sync-storage.js")
    )
      return serveUiFile(p.slice(1), "text/javascript; charset=utf-8");
    if (req.method === "GET" && p === "/room-client.js")
      return serveUiFile("room-client.js", "text/javascript; charset=utf-8");
    if (req.method === "GET" && p === "/console-logic.js")
      return serveUiFile("console-logic.js", "text/javascript; charset=utf-8");
    if (req.method === "GET" && p === "/stream-view.js")
      return serveUiFile("stream-view.js", "text/javascript; charset=utf-8");
    // rtc.js is a STATIC import of the console module (import { RTCClient }) — a
    // 401 here fails the whole module link and the console never boots.
    if (req.method === "GET" && p === "/rtc.js")
      return serveUiFile("rtc.js", "text/javascript; charset=utf-8");
    if (req.method === "GET" && p === "/e2e.js")
      return serveUiFile("e2e.js", "text/javascript; charset=utf-8");
    if (req.method === "GET" && p === "/qrcode.js")
      return serveUiFile("qrcode.js", "text/javascript; charset=utf-8");
    // The PWA / preview Service Worker. Without it, --http never registers a SW
    // (so the in-console P2P preview can't proxy). Served at the console root so
    // its scope covers /p/<src>/<port>/*.
    if (req.method === "GET" && p === "/sw.js")
      return serveUiFile("sw.js", "text/javascript; charset=utf-8");
    if (req.method === "GET" && p === "/manifest.webmanifest")
      return serveUiFile("manifest.webmanifest", "application/manifest+json");
    if (req.method === "GET" && p === "/icon.svg") return serveUiFile("icon.svg", "image/svg+xml");
    // Self-hosted xterm (lab/ui/vendor/*, #317). The page loads these
    // same-origin and render-blocking, so a 401 here — which is what the
    // token-gated API fallthrough returned — leaves the terminal pane on
    // "connecting…" forever with `Terminal is not defined`. Allowlisted by
    // basename (no directory walk): the CSS and the pinned xterm builds only.
    if (req.method === "GET" && p.startsWith("/vendor/")) {
      const name = p.slice("/vendor/".length);
      const type = vendorAssetType(name);
      if (type) return serveUiFile(`vendor/${name}`, type);
      return new Response("not found", { status: 404 });
    }
    if (req.method === "GET" && p === "/favicon.ico") return new Response(null, { status: 204 });
    if (p.startsWith("/cb/")) return handleCallback(req, p);
    // CORS-open the embeddable terminal routes (tail/size/send) so a cross-origin
    // report page can reach this daemon; the token is still required for a 200.
    return withTermCors(req, await apiFetch(req, srv)) as Response;
  };

  const serverOpts: any = {
    hostname: host,
    port,
    idleTimeout: 0, // never time out SSE/tail streams
    fetch: (req: Request, srv: unknown) =>
      httpFetch(req, srv as { upgrade: (r: Request, o?: unknown) => boolean }),
    // /api/mux frames — each one re-enters apiFetch as a synthetic Request
    // carrying the socket's token, so auth and routing stay single-sourced.
    websocket: {
      // Bun's per-socket idle cap; the console reconnects lazily on drop, but
      // don't let a quiet-but-alive console churn sockets every 2 minutes.
      idleTimeout: 960,
      message: async (ws: any, raw: string | Buffer) => {
        let m: { id?: number; method?: string; path?: string; body?: unknown };
        try {
          m = JSON.parse(String(raw));
        } catch {
          return; // not a mux frame — drop
        }
        const { id, method, path, body } = m || {};
        if (!id || typeof path !== "string" || !path.startsWith("/api/")) return;
        try {
          const tok = ws.data?.muxToken || "";
          const u =
            "http://mux.internal" +
            path +
            (tok ? (path.includes("?") ? "&" : "?") + "token=" + encodeURIComponent(tok) : "");
          const req = new Request(u, {
            method: method || "GET",
            headers: body != null ? { "content-type": "application/json" } : undefined,
            body: body != null ? JSON.stringify(body) : undefined,
          });
          const res = await apiFetch(req);
          // Streams can't ride a req/res frame — refuse instead of buffering an
          // endless SSE body (subscribe stays on EventSource client-side).
          if ((res.headers.get("content-type") || "").includes("text/event-stream")) {
            try {
              await res.body?.cancel();
            } catch {
              /* already closed */
            }
            ws.send(JSON.stringify({ id, status: 501, text: "streams not supported over mux" }));
            return;
          }
          const text = await res.text();
          ws.send(JSON.stringify({ id, status: res.status, text }));
        } catch (e) {
          try {
            ws.send(JSON.stringify({ id, status: 599, text: String((e as Error)?.message ?? e) }));
          } catch {
            /* socket gone */
          }
        }
      },
    },
  };
  if (useHttps) {
    serverOpts.tls = { cert: Bun.file(certPath!), key: Bun.file(keyPath!) };
  }

  let server: ReturnType<typeof Bun.serve> | null = null;
  if (wantHttp) {
    // A daemon restart can race the previous instance's port release (TIME_WAIT
    // / slow shutdown), so a single Bun.serve would EADDRINUSE and the daemon
    // would exit 1 straight into another restart. Retry with backoff first so a
    // restart self-heals; only give up (and let the manager back off) if the
    // port stays held — e.g. by an unrelated/stale process.
    for (let attempt = 0; ; attempt++) {
      try {
        server = Bun.serve(serverOpts);
        break;
      } catch (e) {
        const inUse = (e as { code?: string }).code === "EADDRINUSE";
        if (inUse && attempt < 5) {
          await Bun.sleep(Math.min(2000, 250 * 2 ** attempt));
          continue;
        }
        if (inUse) {
          // The port is wedged by something we can't evict — classically a dead
          // serve whose spawned child agents inherited its listen-socket handle
          // (on Windows the socket lacks non-inheritable/CLOEXEC semantics, so it
          // survives the parent and keeps :port LISTENING under a defunct PID).
          // Exiting here just feeds a pm2 restart loop that can never re-bind.
          // When WebRTC is also requested, degrade to WebRTC-only instead: the
          // console still reaches this machine peer-to-peer with no port, so the
          // daemon stays useful and stops crash-looping. Only give up when
          // there's no WebRTC transport to fall back to (pure --http).
          if (wantWebrtc) {
            process.stderr.write(
              `ay serve: port ${port} is still in use after retries — continuing WebRTC-only ` +
                `(HTTP API disabled). Free the port and restart to re-enable HTTP, ` +
                `or pick another with --port N.\n`,
            );
            server = null;
            break;
          }
          process.stderr.write(
            `ay serve: port ${port} is still in use after retries — pick another with --port N,\n` +
              `or run a port-free WebRTC-only share with: ay serve --webrtc\n`,
          );
          return 1;
        }
        throw e;
      }
    }

    // Start the per-agent resource sampler (left-panel heatmap data). Prime the
    // first bucket immediately so the first /api/ls already carries `res`. The
    // sampler reads the live wrapper pids through listRecords (same registry the
    // /api/ls handler consults), so both agree on the fleet.
    serveSampler.startSampler(async () =>
      (await listRecords(undefined, defaultOpts({ all: true }))).map((r) => r.pid),
    );

    // server is null only when we degraded to WebRTC-only above (port wedged);
    // skip the HTTP connection banner since nothing is listening on the port.
    if (server) {
      process.stdout.write(
        serveBanner({
          scheme,
          host,
          uiHost: host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host,
          port: server.port,
          token,
          tokenFile: tokenFlag ? null : tokenPath(),
          portless: usePortless,
          https: useHttps,
          tty: !!process.stdout.isTTY,
        }),
      );
    }
  }

  // --webrtc / --share: bridge to a WebRTC room so the agent-yes.com console
  // can reach this machine peer-to-peer. The bridge calls apiFetch in-process,
  // so without --http no port is opened at all. Bare flag mints a room; a
  // webrtc:// value joins an explicit one.
  let closeShare: (() => void) | undefined; // closes WebRTC peers on shutdown
  if (wantWebrtc) {
    // Validated (and normalized to webrtc://) up front, alongside wantWebrtc.
    const explicitUrl = explicitRoomUrl;
    try {
      const { startShare, loadOrCreateShareRoom } = await import("./share.ts");
      const linkFile = path.join(
        process.env.AGENT_YES_HOME ?? path.join(homedir(), ".agent-yes"),
        ".share-link",
      );
      // Announce the link — reused for the initial share and for any auto-rotation
      // (when the signaling server rejects a stale persisted room).
      const announce = async (room: string, link: string, joinLink: string, rotated: boolean) => {
        const lead = rotated
          ? "the room was rejected by signaling (stale generation) — rotated to a fresh link"
          : "shared over WebRTC — open this link (the token is eaten from the URL on open)";
        if (process.stdout.isTTY) {
          const persistNote = explicitUrl
            ? "\n"
            : `  (persistent room — same link across restarts; delete ~/.agent-yes/.share-room to rotate)\n\n`;
          process.stdout.write(
            `${wantHttp ? "\n" : ""}${lead}:\n  ${link}\n` +
              `\nto attach ANOTHER machine to this room, open this there (or paste it into\n` +
              `\`ay serve --webrtc\`) — one machine per link:\n  ${joinLink}\n` +
              persistNote,
          );
          // Offer to open the console (default yes) on the FIRST share only —
          // an auto-rotation shouldn't pop a fresh tab from under the operator.
          if (!rotated) {
            const { offerOpenInBrowser } = await import("./openBrowser.ts");
            await offerOpenInBrowser(link);
          }
        } else {
          // Non-TTY (daemon/journal/CI): the link embeds the room secret S, so never
          // write it to a log stream. Stash it in a 0600 file and point there instead.
          try {
            await writeFile(linkFile, `${link}\n${joinLink}\n`, { mode: 0o600 });
          } catch {
            /* best effort */
          }
          process.stdout.write(
            `${wantHttp ? "\n" : ""}${rotated ? "rotated WebRTC room" : "shared over WebRTC"} · room ${room} — the link carries a secret, so it is NOT logged.\n` +
              `  read it from ${linkFile} (mode 0600); delete ~/.agent-yes/.share-room to rotate\n\n`,
          );
        }
      };
      // No explicit webrtc:// URL → reuse the persisted room (minted once and
      // saved like the serve token), so the link is stable across restarts.
      // Only the persisted path may auto-rotate (onRotate set); an explicit URL
      // is the operator's choice and must not be silently changed.
      const { room, link, joinLink, close } = await startShare({
        url: explicitUrl ?? (await loadOrCreateShareRoom()),
        localFetch: apiFetch,
        apiToken: token,
        onRotate: explicitUrl
          ? undefined
          : (info) => announce(info.room, info.link, info.joinLink, true),
      });
      closeShare = close;
      await announce(room, link, joinLink, false);
    } catch (e) {
      process.stderr.write(`ay serve --webrtc failed: ${(e as Error).message}\n`);
      if (!wantHttp) {
        // Release promptly so the manager's instant respawn doesn't have to
        // wait out the stale window to reclaim the host lock.
        await releaseHostLock?.().catch(() => {});
        return 1; // nothing else is running
      }
    }
  }

  // --mcp: relay this machine's agents to the remote MCP endpoint. The relay
  // dials out with the device token from `ay share mcp login` and answers each tool
  // call through apiFetch in-process (ts/mcpRelay.ts), like the WebRTC bridge.
  // It never ends the server: without a login (or after a revocation) it waits
  // for `ay share mcp login`, so a supervised daemon doesn't crash-loop.
  let closeMcp: (() => void) | undefined;
  if (wantMcp) {
    const { DEFAULT_MCP_RELAY, keepMcpRelay, loadMcpDevice, relayOrigin } =
      await import("./mcpRelay.ts");
    let relay: string;
    try {
      relay = relayOrigin(
        typeof argv.mcp === "string" && argv.mcp !== "" ? argv.mcp : DEFAULT_MCP_RELAY,
      );
    } catch (e) {
      process.stderr.write(`ay serve --mcp: ${(e as Error).message}\n`);
      await releaseHostLock?.().catch(() => {});
      return 1;
    }
    const { getInstalledPackage } = await import("./versionChecker.ts");
    const readOnly = argv["mcp-read-only"] === true;
    const keeper = keepMcpRelay({
      relay,
      load: () => loadMcpDevice(relay),
      localFetch: apiFetch,
      apiToken: token,
      readOnly,
      version: getInstalledPackage().version,
      log: (m) => process.stderr.write(`ay serve --mcp: ${m}\n`),
      onReady: ({ name }) =>
        process.stdout.write(
          `relaying "${name}" to ${relay}/mcp${readOnly ? " (read-only)" : ""}` +
            ` — add that URL as a remote MCP server in your MCP client\n`,
        ),
    });
    closeMcp = keeper.close;
  }

  // Liveness heartbeat (WebRTC daemons only — that's where the native stack can
  // freeze the loop). If the event loop wedges, this interval stops firing, the
  // file goes stale, and oxmgr's --health-cmd (ay serve healthcheck) restarts us.
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  if (wantWebrtc) {
    const stamp = () => {
      try {
        // Atomic: write a temp file then rename over the target, so a concurrent
        // `ay serve healthcheck` reader never sees a truncated/partial timestamp.
        const tmp = `${heartbeatPath()}.tmp`;
        writeFileSync(tmp, String(Date.now()));
        renameSync(tmp, heartbeatPath());
      } catch {
        /* best effort */
      }
    };
    stamp();
    heartbeat = setInterval(stamp, HEARTBEAT_WRITE_MS);
  }

  process.stdout.write(`(Ctrl-C to stop)\n`);

  const shutdown = (resolve: () => void) => {
    stopOutput();
    if (heartbeat) clearInterval(heartbeat);
    closeShare?.();
    closeMcp?.();
    // Close any scoped single-agent share rooms so viewers get an immediate drop.
    void import("./agentShare.ts").then((m) => m.revokeAllShares()).catch(() => {});
    server?.stop();
    // Gate exit on the lock release: resolve() ends cmdServe and the process,
    // and an un-awaited rm would race that exit — leaving a lock the next host
    // (a manager's instant respawn) must wait a full stale window to steal.
    void Promise.resolve(releaseHostLock?.())
      .catch(() => {})
      .then(resolve);
  };
  await new Promise<void>((resolve) => {
    process.on("SIGINT", () => shutdown(resolve));
    process.on("SIGTERM", () => shutdown(resolve));
  });

  return 0;
}
