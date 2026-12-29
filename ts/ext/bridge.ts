// Hub-less mode: the agent-yes.com console tab does what the hub does, and page
// consoles reach it through the userscript's own storage (GM values), which pages
// can't read or write. This module is the pure part both ends share: who leads
// among console tabs, what a request may look like, and how fast a tab may send.
// See docs/ext.md ("Without a hub").

/** One console tab's claim to serve the bridge. */
export type Lease = { id: string; visible: boolean; at: number };

/** A lease older than this is dead: its tab closed, crashed or is frozen. */
export const LEASE_STALE_MS = 6_000;
/** How often the leader renews its lease. */
export const LEASE_BEAT_MS = 2_000;

/**
 * Should console tab `me` lead now, given the current lease? A visible tab takes
 * over from a hidden one: Chrome throttles timers in background tabs, so a hidden
 * leader answers slowly.
 */
export function shouldLead(
  cur: Lease | null | undefined,
  me: { id: string; visible: boolean },
  now: number,
): boolean {
  if (!cur || typeof cur.at !== "number" || now - cur.at > LEASE_STALE_MS) return true;
  if (cur.id === me.id) return true;
  return me.visible && !cur.visible;
}

export const BRIDGE_OPS = [
  "agents",
  "ch",
  "ch/join",
  "ch/leave",
  "ch/history",
  "ch/send",
  "ch/list",
  "term/send",
  "tail",
  "state",
  "revoke",
  "poll",
  "result",
] as const;
export type BridgeOp = (typeof BRIDGE_OPS)[number];

export type BridgeReq = {
  id: string;
  at: number;
  tabId: string;
  /** The requesting page's origin, read by the userscript, never by the page. */
  origin: string;
  op: BridgeOp;
  args: Record<string, unknown>;
};

/** Requests bigger than this are refused (selections are capped well below it). */
export const MAX_REQ_BYTES = 512 * 1024;
/** Requests older than this when the leader sees them are dropped, not replayed. */
export const MAX_REQ_AGE_MS = 30_000;

const ID_RE = /^[0-9a-z]{6,40}$/i;
const AGENT_RE = /^[0-9a-f]{6,64}$/;

/** A request from the bus, checked field by field; null when anything is off. */
export function validateReq(x: unknown, now: number): BridgeReq | null {
  if (!x || typeof x !== "object") return null;
  const r = x as Partial<BridgeReq>;
  if (typeof r.id !== "string" || !ID_RE.test(r.id)) return null;
  if (typeof r.tabId !== "string" || !ID_RE.test(r.tabId)) return null;
  if (typeof r.at !== "number" || now - r.at > MAX_REQ_AGE_MS || r.at - now > 5_000) return null;
  if (typeof r.op !== "string" || !(BRIDGE_OPS as readonly string[]).includes(r.op)) return null;
  if (typeof r.origin !== "string") return null;
  let origin: string;
  try {
    origin = new URL(r.origin).origin;
  } catch {
    return null;
  }
  if (origin !== r.origin || !/^https?:$/.test(new URL(origin).protocol)) return null;
  const args = r.args && typeof r.args === "object" ? r.args : {};
  let size = 0;
  try {
    size = JSON.stringify(args).length;
  } catch {
    return null;
  }
  if (size > MAX_REQ_BYTES) return null;
  const agentId = (args as { agentId?: unknown }).agentId;
  if (agentId != null && (typeof agentId !== "string" || !AGENT_RE.test(agentId))) return null;
  // A page may only act on its own URL's channels.
  const url = (args as { url?: unknown }).url;
  if (url != null) {
    if (typeof url !== "string") return null;
    try {
      if (new URL(url).origin !== origin) return null;
    } catch {
      return null;
    }
  }
  return { id: r.id, at: r.at, tabId: r.tabId, origin, op: r.op as BridgeOp, args };
}

/** At most `max` requests per tab in any `windowMs`. */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  constructor(
    private max = 30,
    private windowMs = 10_000,
  ) {}
  allow(tabId: string, now: number): boolean {
    const recent = (this.hits.get(tabId) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.max) {
      this.hits.set(tabId, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(tabId, recent);
    return true;
  }
}

/** Request ids already handled, so a re-delivered value isn't run twice. */
export class SeenIds {
  private seen = new Map<string, number>();
  constructor(private ttlMs = MAX_REQ_AGE_MS * 2) {}
  /** True the first time `id` shows up (within the TTL). */
  first(id: string, now: number): boolean {
    for (const [k, t] of this.seen) if (now - t > this.ttlMs) this.seen.delete(k);
    if (this.seen.has(id)) return false;
    this.seen.set(id, now);
    return true;
  }
}

/**
 * Is this the answer of an ay hub's `version` route? Any program can hold the hub's
 * port, so this is asked (without the token) before a server gets the token or its
 * errors are taken for the hub's. It tells programs apart; it doesn't authenticate.
 */
export function isHubVersion(status: number, data: unknown): boolean {
  if (status !== 200 || !data || typeof data !== "object") return false;
  const v = data as { pid?: unknown; mtime?: unknown };
  return typeof v.pid === "number" && (v.mtime === null || typeof v.mtime === "number");
}

/** Origins the user let use the console's agents, with when they said so. */
export type Consent = Record<string, number>;

export function consentAllows(consent: Consent | null | undefined, origin: string): boolean {
  return !!consent && typeof consent[origin] === "number";
}
export function grantConsent(consent: Consent | null | undefined, origin: string, now: number) {
  return { ...consent, [origin]: now };
}
export function revokeConsent(consent: Consent | null | undefined, origin: string): Consent {
  const next = { ...consent };
  delete next[origin];
  return next;
}
