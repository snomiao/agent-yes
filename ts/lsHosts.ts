import { mkdir, readFile, rename, writeFile } from "fs/promises";
import { arch as osArch, hostname as osHostname, platform as osPlatform } from "os";
import path from "path";
import { agentYesHome } from "./agentYesHome.ts";
import { humanizeAge } from "./remoteCache.ts";
import { MASK, maskRemoteUrl, type RemoteConfig } from "./remotes.ts";
import { compareVersions } from "./versionChecker.ts";
import { isWebrtcSpec, parseWebrtcLink } from "./webrtcLink.ts";
import type { MemberProbe, RoomProbe } from "./webrtcRemote.ts";
import { ownFetch } from "./ownFetch.ts";

/**
 * `ay ls --hosts`: one row per machine this one can see, instead of their
 * agents — `local`, every saved remote, and every member of a WebRTC room
 * with several hosts (`<alias>:<member>`, the same address `ay send` takes).
 *
 * Plain `ay ls` folds a room's members into the remote's section and says
 * nothing about a member that did not answer; finding out which machines are
 * in a room and which are up meant `ay ls <alias>:<member>` one by one. This
 * is a LIVE probe on purpose: a cached "online" is the stale-looks-live case
 * ts/remoteCache.ts exists to prevent. Every probe has a deadline, so a dead
 * remote is a row saying so, never a hang.
 *
 * No secret is ever placed in a row: the row type has no field for a room
 * link or token, http URLs go through maskRemoteUrl, and every error string
 * is scrubbed of the remote's secrets before it is kept.
 */

export type HostKind = "local" | "http" | "webrtc" | "member";
/** `error`: the host answered but refused (HTTP 4xx/5xx, join rejected). `self`: this machine's room member. */
export type HostState = "online" | "offline" | "error" | "self";

export interface HostRow {
  /** `local`, `<alias>`, or `<alias>:<member>`. */
  host: string;
  kind: HostKind;
  /** The saved remote this row belongs to (null for `local`). */
  remote: string | null;
  /** A room member's display name (member rows). */
  member: string | null;
  /** A room member's signaling peer id (member rows). */
  peer: string | null;
  /** This machine (the `local` row, or its own member of a room). */
  self: boolean;
  state: HostState;
  /** Agents its /api/ls lists (running ones, as `ay ls` shows). */
  agents: number | null;
  /**
   * agent-yes version, from GET /api/version; for a room member that did not
   * answer, the version it reported to the room.
   */
  version: string | null;
  /** Its agent-yes is older than this machine's. */
  older: boolean;
  /** From GET /api/host. */
  hostname: string | null;
  platform: string | null;
  arch: string | null;
  /** An http remote's base URL with any secret masked. Never set for a WebRTC room. */
  url: string | null;
  /** Room rows: how many members the room lists. */
  members: number | null;
  /** A remembered member that is no longer in the room: when it last was. */
  lastSeenAt: number | null;
  /** Why it is offline or in error (one line, secrets scrubbed). */
  error: string | null;
}

export interface HostInfo {
  agents: number | null;
  version: string | null;
  hostname: string | null;
  platform: string | null;
  arch: string | null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** Pick the fields a hosts row shows from raw /api/ls, /api/version, /api/host JSON. */
export function hostInfo(ls: unknown, version: unknown, host: unknown): HostInfo {
  const v = version && typeof version === "object" ? (version as Record<string, unknown>) : {};
  const h = host && typeof host === "object" ? (host as Record<string, unknown>) : {};
  return {
    agents: Array.isArray(ls) ? ls.length : null,
    version: str(v.version),
    hostname: str(h.host),
    platform: str(h.platform),
    arch: str(h.arch),
  };
}

/**
 * The secrets a saved remote carries: its token, its URL when that embeds one
 * (a room link, a userinfo token), and a room link's view and join secrets.
 */
export function secretsOf(cfg: RemoteConfig): string[] {
  const out = [cfg.token, maskRemoteUrl(cfg.url) === cfg.url ? "" : cfg.url];
  const link = roomLink(cfg.url);
  if (link) out.push(link.s);
  // A host link's join secret (`j1.<hex>`): parseWebrtcLink does not return it.
  out.push(...(cfg.url.match(/j1\.[0-9a-z]+/gi) ?? []));
  return out.filter((s) => s.length >= 4);
}

/** A saved remote's room, or null for an http remote or a link that does not parse (it throws). */
export function roomLink(url: string): ReturnType<typeof parseWebrtcLink> {
  if (!isWebrtcSpec(url)) return null;
  try {
    return parseWebrtcLink(url);
  } catch {
    return null;
  }
}

/** Replace every occurrence of each secret with MASK (longest first, so a link masks whole). */
export function scrubSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const s of [...secrets].sort((a, b) => b.length - a.length))
    if (s) out = out.split(s).join(MASK);
  return out;
}

const firstLine = (s: string) => s.split("\n")[0]!;

const emptyRow = (host: string, kind: HostKind, remote: string | null): HostRow => ({
  host,
  kind,
  remote,
  member: null,
  peer: null,
  self: false,
  state: "offline",
  agents: null,
  version: null,
  older: false,
  hostname: null,
  platform: null,
  arch: null,
  url: null,
  members: null,
  lastSeenAt: null,
  error: null,
});

/** This machine: its own agent count and identity, no probe needed. */
export function localRow(agents: number | null, version: string | null): HostRow {
  return {
    ...emptyRow("local", "local", null),
    self: true,
    state: "online",
    agents,
    version,
    hostname: osHostname(),
    platform: osPlatform(),
    arch: osArch(),
  };
}

/** What one http remote said (or did not). */
export interface HttpProbe {
  /** It answered /api/ls at all, with any HTTP status. False: unreachable or timed out. */
  answered: boolean;
  /** The /api/ls HTTP status, when it answered. */
  status: number | null;
  /** Why it did not answer, or the body of a refusal. */
  error: string | null;
  ls: unknown;
  version: unknown;
  host: unknown;
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/**
 * GET /api/ls, /api/version and /api/host of an http remote in parallel, each
 * bounded by `timeoutMs`. Never throws. A daemon too old for /api/host (or
 * /api/version) just leaves those fields null.
 */
export async function probeHttpRemote(
  cfg: RemoteConfig,
  timeoutMs: number,
  fetchImpl: FetchLike = ownFetch,
): Promise<HttpProbe> {
  const base = cfg.url.replace(/\/+$/, "");
  const get = (p: string) =>
    fetchImpl(`${base}${p}`, {
      headers: { Authorization: `Bearer ${cfg.token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
  const json = async (p: string) => {
    try {
      const r = await get(p);
      return r.ok ? ((await r.json()) as unknown) : null;
    } catch {
      return null;
    }
  };
  const [lsRes, version, host] = await Promise.all([
    get("/api/ls").then(
      async (r) => ({
        status: r.status,
        body: r.ok
          ? ((await r.json().catch(() => null)) as unknown)
          : await r.text().catch(() => ""),
      }),
      (e: unknown) => ({ status: null, body: null, error: String((e as Error)?.message ?? e) }),
    ),
    json("/api/version"),
    json("/api/host"),
  ]);
  if (lsRes.status === null)
    return {
      answered: false,
      status: null,
      error: "error" in lsRes ? lsRes.error : "did not answer",
      ls: null,
      version: null,
      host: null,
    };
  const ok = lsRes.status >= 200 && lsRes.status < 300;
  return {
    answered: true,
    status: lsRes.status,
    error: ok ? null : `HTTP ${lsRes.status}${lsRes.body ? `: ${String(lsRes.body)}` : ""}`,
    ls: ok ? lsRes.body : null,
    version,
    host,
  };
}

/** An http remote's row. */
export function httpRow(alias: string, cfg: RemoteConfig, p: HttpProbe): HostRow {
  const secrets = secretsOf(cfg);
  const info = hostInfo(p.ls, p.version, p.host);
  const ok = p.answered && p.error === null;
  return {
    ...emptyRow(alias, "http", alias),
    ...(ok ? info : { ...info, agents: null }),
    url: maskRemoteUrl(cfg.url),
    state: ok ? "online" : p.answered ? "error" : "offline",
    error: p.error === null ? null : scrubSecrets(firstLine(p.error), secrets).slice(0, 200),
  };
}

// ---------------------------------------------------------------------------
// WebRTC rooms
// ---------------------------------------------------------------------------

/** A member seen in a room's roster before, kept so a member that left still shows. */
export interface RememberedMember {
  peer: string;
  name: string;
  lastSeenAt: number;
}

/** How long a member that left the room keeps a row ("not in the room, seen 2d ago"). */
export const MEMBER_MEMORY_MS = 7 * 24 * 3600_000;

const memberKey = (m: { peer: string; name: string }) => m.name || m.peer;

/** This machine's member name, as ayrs reports it (same rule as webrtcRemote.ts). */
const selfMemberName = () => process.env.AY_NAME?.trim() || osHostname();

/**
 * The members to remember after a probe: everyone the roster listed (seen
 * now), plus earlier ones that are not back yet and were seen within
 * MEMBER_MEMORY_MS. Keyed by name, so a member that rejoined under a new peer
 * id replaces its old entry. Unchanged when the probe got no roster.
 */
export function rememberMembers(
  prev: RememberedMember[],
  probe: RoomProbe,
  now: number,
): RememberedMember[] {
  if (!probe.roster) return prev.filter((m) => now - m.lastSeenAt < MEMBER_MEMORY_MS);
  const next = new Map<string, RememberedMember>();
  for (const m of prev)
    if (now - m.lastSeenAt < MEMBER_MEMORY_MS && m.lastSeenAt <= now) next.set(memberKey(m), m);
  for (const { member } of probe.members)
    if (member.peer !== "host")
      next.set(memberKey(member), { peer: member.peer, name: member.name, lastSeenAt: now });
  return [...next.values()];
}

/** A room with one unnamed host (an older signaling server or a single-host room). */
function isSingleHostRoom(probe: RoomProbe): boolean {
  return probe.members.length === 1 && probe.members[0]!.member.peer === "host";
}

/**
 * A WebRTC remote's rows: one for the room, then one per member (roster
 * members first, then remembered members no longer in it). A single unnamed
 * host is folded into the room row — there is no member to address.
 */
export function webrtcRows(
  alias: string,
  cfg: RemoteConfig,
  probe: RoomProbe,
  remembered: RememberedMember[],
  local: HostRow,
  now: number,
): HostRow[] {
  const secrets = secretsOf(cfg);
  const scrub = (s: string | null) => (s === null ? null : scrubSecrets(firstLine(s), secrets));
  const room: HostRow = { ...emptyRow(alias, "webrtc", alias), members: probe.members.length };
  const anyOnline = probe.members.some((m) => m.connected);
  room.state = anyOnline ? "online" : probe.phase === "rejected" ? "error" : "offline";
  room.error = anyOnline ? null : scrub(probe.error);
  // What a member told the room it runs: its version when it does not answer.
  const said = (p: MemberProbe) => p.member.ver ?? null;

  if (isSingleHostRoom(probe)) {
    const m = probe.members[0]!;
    if (m.connected) Object.assign(room, hostInfo(m.ls, m.version, m.host));
    else room.error = scrub(m.error ?? probe.error);
    room.version ??= said(m);
    return [room];
  }

  const agents = probe.members
    .filter((m) => m.connected)
    .map((m) => hostInfo(m.ls, null, null).agents);
  room.agents = agents.some((a) => a !== null)
    ? agents.reduce<number>((sum, a) => sum + (a ?? 0), 0)
    : null;

  // A name two members share cannot address either; use the peer id there.
  const names = new Map<string, number>();
  for (const { member } of probe.members)
    if (member.name) names.set(member.name, (names.get(member.name) ?? 0) + 1);
  const label = (m: { peer: string; name: string }) =>
    `${alias}:${m.name && names.get(m.name) === 1 ? m.name : m.peer}`;

  const memberRow = (p: MemberProbe): HostRow => {
    const base: HostRow = {
      ...emptyRow(label(p.member), "member", alias),
      member: p.member.name || null,
      peer: p.member.peer,
      self: p.self,
    };
    if (p.connected) {
      const info = hostInfo(p.ls, p.version, p.host);
      return { ...base, state: "online", ...info, version: info.version ?? said(p) };
    }
    if (!p.dialed) {
      // This machine's own member: in the room, never dialed. Its agents are `local`.
      const { agents, version, hostname, platform, arch } = local;
      return { ...base, state: "self", agents, version, hostname, platform, arch };
    }
    return { ...base, state: "offline", version: said(p), error: scrub(p.error) };
  };
  const present = new Set(probe.members.map((m) => memberKey(m.member)));
  const gone = remembered
    .filter((m) => !present.has(memberKey(m)))
    .map((m): HostRow => ({
      ...emptyRow(`${alias}:${m.name || m.peer}`, "member", alias),
      member: m.name || null,
      peer: m.peer,
      self: m.name === selfMemberName(),
      lastSeenAt: m.lastSeenAt,
      error: probe.roster
        ? `not in the room (seen ${humanizeAge(now - m.lastSeenAt)} ago)`
        : `room not reached (seen ${humanizeAge(now - m.lastSeenAt)} ago)`,
    }));
  const byHost = (a: HostRow, b: HostRow) => a.host.localeCompare(b.host);
  return [room, ...probe.members.map(memberRow).sort(byHost), ...gone.sort(byHost)];
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

/** The human-only NOTE column: why a host is down, or what a room/self row means. */
export function hostNote(row: HostRow, rows: HostRow[]): string {
  if (row.error) return row.error;
  if (row.kind === "member" && row.state === "self") return "this machine (agents under local)";
  if (row.kind === "webrtc" && row.members !== null) {
    const mine = rows.filter((r) => r.kind === "member" && r.remote === row.remote);
    if (!mine.length) return "";
    const count = (s: HostState) => mine.filter((r) => r.state === s).length;
    const parts = [`${count("online")} online`];
    if (count("offline")) parts.push(`${count("offline")} offline`);
    if (count("error")) parts.push(`${count("error")} error`);
    if (count("self")) parts.push(`${count("self")} self`);
    return `${mine.length} member${mine.length === 1 ? "" : "s"}: ${parts.join(", ")}`;
  }
  return "";
}

const os = (r: HostRow) => (r.platform ? (r.arch ? `${r.platform}/${r.arch}` : r.platform) : "-");

/**
 * The `ay ls --hosts` table. `termWidth` truncates the NOTE column to fit a
 * terminal; null (output piped) keeps it whole — it is where "why" lives.
 */
export function formatHostsTable(rows: HostRow[], termWidth: number | null = null): string {
  const cols: [string, (r: HostRow) => string][] = [
    ["HOST", (r) => r.host],
    ["KIND", (r) => r.kind],
    ["STATE", (r) => r.state],
    ["AGENTS", (r) => (r.agents === null ? "-" : String(r.agents))],
    ["VERSION", (r) => (r.version ? (r.older ? `${r.version} (older)` : r.version) : "-")],
    ["OS", os],
    ["HOSTNAME", (r) => r.hostname ?? "-"],
    ["PEER", (r) => r.peer ?? "-"],
  ];
  const widths = cols.map(([h, f]) => Math.max(h.length, ...rows.map((r) => f(r).length)));
  const fixed = widths.reduce((a, b) => a + b, 0) + cols.length * 2;
  const noteW = termWidth === null ? Infinity : Math.max(20, termWidth - fixed - 1);
  const line = (cells: string[], note: string) =>
    (cells.map((c, i) => c.padEnd(widths[i]!)).join("  ") + "  " + note).trimEnd() + "\n";
  let out = line(
    cols.map(([h]) => h),
    "NOTE",
  );
  for (const r of rows) {
    const note = hostNote(r, rows);
    out += line(
      cols.map(([, f]) => f(r)),
      note.length > noteW ? note.slice(0, noteW - 1) + "…" : note,
    );
  }
  return out;
}

/** The `--json` shape: a flat array of rows, so a script can filter with one jq. */
export function formatHostsJson(rows: HostRow[]): string {
  return JSON.stringify(rows, null, 2) + "\n";
}

// ---------------------------------------------------------------------------
// Remembered room members (derived, disposable: like the snapshot caches)
// ---------------------------------------------------------------------------

export function membersPath(alias: string): string {
  return path.join(agentYesHome(), "remotes", `${encodeURIComponent(alias)}.members.json`);
}

/** The members remembered for this alias and room; [] when missing, corrupt, or another room. */
export async function readRememberedMembers(
  alias: string,
  room: string,
): Promise<RememberedMember[]> {
  try {
    const doc = JSON.parse(await readFile(membersPath(alias), "utf-8")) as any;
    if (doc?.version !== 1 || doc.room !== room || !Array.isArray(doc.members)) return [];
    return doc.members.filter(
      (m: any) =>
        m &&
        typeof m.peer === "string" &&
        typeof m.name === "string" &&
        typeof m.lastSeenAt === "number" &&
        Number.isFinite(m.lastSeenAt),
    );
  } catch {
    return [];
  }
}

/** tmp + rename, like the snapshot files. Best effort: callers ignore a failure. */
export async function writeRememberedMembers(
  alias: string,
  room: string,
  members: RememberedMember[],
): Promise<void> {
  const dest = membersPath(alias);
  await mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify({ version: 1, room, members }));
  await rename(tmp, dest);
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

/** The http fetch budget plain `ay ls` gives a remote (fetchRemoteRecordsRaw). */
export const HTTP_TIMEOUT_MS = 8000;

export interface LsHostsDeps {
  readRemotes: () => Promise<Map<string, RemoteConfig>>;
  /** This machine's running agent count. */
  localAgents: () => Promise<number>;
  localVersion: string | null;
  probeRoom: (link: string, opts: { timeoutMs: number; graceMs: number }) => Promise<RoomProbe>;
  probeHttp?: (cfg: RemoteConfig, timeoutMs: number) => Promise<HttpProbe>;
  now?: () => number;
}

export interface LsHostsOpts {
  /** Only this saved remote (and its members), or `local`. */
  only?: string;
  /**
   * Per remote: how long to wait for an answer (a room: for its first member).
   * Capped like plain `ay ls`: HTTP_TIMEOUT_MS for an http remote, the 25 s
   * WebRTC connect timeout for a room.
   */
  timeoutMs: number;
  /** A room: how long the other members get once one has answered. */
  graceMs: number;
  /**
   * Room probes: the member info requests (5 s each) after the grace, plus a
   * margin. A probe that overruns timeout + grace + this is cut off and its
   * remote reported as timed out.
   */
  slackMs?: number;
}

/** Every row, local first, then each saved remote in config order. Never throws for a remote. */
export async function collectHostRows(opts: LsHostsOpts, deps: LsHostsDeps): Promise<HostRow[]> {
  const now = deps.now ?? Date.now;
  const probeHttp = deps.probeHttp ?? ((cfg, ms) => probeHttpRemote(cfg, ms));
  const remotes = [...(await deps.readRemotes())].filter(
    ([alias]) => opts.only === undefined || alias === opts.only,
  );
  const local = localRow(await deps.localAgents().catch(() => null), deps.localVersion);
  if (opts.only === "local") return [local];
  // The grace and the member info requests come after the first answer.
  const hardMs = opts.timeoutMs + opts.graceMs + (opts.slackMs ?? 6000);
  // A remote whose probe misbehaves (throws, or overruns) still gets a row, in time.
  const bounded = <T>(p: Promise<T>): Promise<T | Error> =>
    new Promise((resolve) => {
      const t = setTimeout(
        () => resolve(new Error(`timed out after ${Math.ceil(hardMs / 1000)}s`)),
        hardMs,
      );
      p.then(
        (v) => (clearTimeout(t), resolve(v)),
        (e: unknown) => (clearTimeout(t), resolve(e instanceof Error ? e : new Error(String(e)))),
      );
    });
  const sections = await Promise.all(
    remotes.map(async ([alias, cfg]): Promise<HostRow[]> => {
      const link = roomLink(cfg.url);
      if (isWebrtcSpec(cfg.url) && !link)
        return [
          {
            ...emptyRow(alias, "webrtc", alias),
            state: "error",
            error: "malformed room link (re-add it: ay remote add)",
          },
        ];
      if (!link) {
        const p = await bounded(probeHttp(cfg, Math.min(opts.timeoutMs, HTTP_TIMEOUT_MS)));
        const failed = (error: string): HttpProbe => ({
          answered: false,
          status: null,
          error,
          ls: null,
          version: null,
          host: null,
        });
        return [httpRow(alias, cfg, p instanceof Error ? failed(p.message) : p)];
      }
      const remembered = await readRememberedMembers(alias, link.room);
      const res = await bounded(
        deps.probeRoom(cfg.url, { timeoutMs: opts.timeoutMs, graceMs: opts.graceMs }),
      );
      const probe: RoomProbe =
        res instanceof Error
          ? { members: [], error: res.message, phase: null, roster: false }
          : res;
      const t = now();
      const next = rememberMembers(remembered, probe, t);
      if (probe.roster) await writeRememberedMembers(alias, link.room, next).catch(() => {});
      return webrtcRows(alias, cfg, probe, next, local, t);
    }),
  );
  const rows = [...(opts.only === undefined ? [local] : []), ...sections.flat()];
  return markOlder(rows, deps.localVersion);
}

/** Mark each row whose agent-yes is older than this machine's (`localVersion`). */
export function markOlder(rows: HostRow[], localVersion: string | null): HostRow[] {
  return rows.map((r) => ({
    ...r,
    older: !!r.version && !!localVersion && compareVersions(r.version, localVersion) < 0,
  }));
}
