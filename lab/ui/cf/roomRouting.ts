// Routing decisions for the signaling Room (worker.ts), kept free of Durable
// Object APIs so they can be unit tested (tests/ui-logic/room-routing.spec.ts).
//
// A star room has hosts (`ay serve --webrtc`) and clients (the console, `ay
// connect`). It used to have exactly one host: every host was the peer "host",
// and every client frame went to all of them, so a second host in a room broke
// answering for every viewer. A host that says `multi: true` in its hello is a
// room MEMBER instead:
//
// - it has its own peer id, `h-<hostId>` (stable across the host's periodic
//   re-hello, so viewers keep their connection to it), and a display name;
// - joining requires the room's host token, a second secret that viewers do not
//   hold (see deriveHostToken in lab/ui/e2e.js), once a member has pinned one;
// - a client that also says `multi: true` gets the member roster in its welcome
//   and host-join / host-leave afterwards. It asks each member it wants for a
//   connection with `{type:"join", to}` (the member then gets the usual
//   peer-join and offers), and addresses that member with `to` from then on;
// - a client that does not (an older console or CLI) talks to one host only,
//   the longest-present one, exactly as before.
//
// Host frames carry `from` so a viewer can tell the members apart.
//
// Versions (rustify docs/updates.md, "Peer levels"). A hello may carry `ver`,
// the agent-yes version of the program saying it; a web page sends its build's
// version when it knows it. The roster and host-join pass a member's on, so a
// viewer can show it and mark an old one.
//
// MIN_AY_VERSION (a Worker variable, see worker.ts) is the oldest agent-yes a
// room admits. Unset, every hello is admitted as before. Set, a hello that is
// older, or that has no `ver` (every agent-yes before this field), is refused
// with a reason that names the version and how to update. Web pages say
// `web: true` and are not held to it: the console is deployed with this Worker
// (or served by an `ay serve`, which the minimum covers when it hosts), so a
// minimum raised past the deployed console would lock everyone out of it. Like
// the protocol pin, this keeps out honest, outdated peers; it is not auth.

export type Attach = {
  authed: boolean;
  role?: "host" | "client";
  peer?: string;
  mesh?: boolean;
  /** Host or client that understands multi-host rooms. */
  multi?: boolean;
  /** Host display name (AY_NAME or hostname). */
  name?: string;
  /** When the socket said hello (host order for older clients). */
  since?: number;
  /** Older client: the one host it was handed to. */
  host?: string;
  /** The agent-yes version its hello reported, when it sent one. */
  ver?: string;
};

export type Sock<S> = { s: S; a: Attach | null };

export type Effect<S> =
  | { kind: "send"; to: S; msg: unknown }
  | { kind: "close"; to: S; code: number; reason: string }
  | { kind: "attach"; to: S; value: Attach };

export type Stored = {
  token?: string;
  proto?: number;
  mesh?: boolean;
  hostToken?: string;
};

export type HelloResult<S> = { effects: Effect<S>[]; store?: Partial<Stored> };

const NAME_MAX = 64;
const HOST_ID = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * Close code for a HOST refused for its version. Not 1008: a host reads 1008
 * as a room pinned to another generation and rotates to a fresh room
 * (ts/share.ts, rs/src/serve/share.rs), which would be refused as well and
 * lose its link. On any other code it reconnects, and gets in once updated.
 * A viewer is refused with 1008, whose reason the console and `ay` show.
 */
export const OUTDATED_HOST = 4426;

const VER_MAX = 32;
const VERSION =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const NUMERIC = /^\d+$/;
const ZERO_PADDED = /^0\d+$/;

function parseVersion(version: string) {
  const match = VERSION.exec(version);
  if (match?.[4]?.split(".").some((id) => ZERO_PADDED.test(id))) return null;
  return match;
}

// Numeric identifiers are unbounded in SemVer. Compare digit strings exactly.
function compareNumbers(a: string, b: string): number {
  return Math.sign(a.length - b.length) || (a < b ? -1 : a > b ? 1 : 0);
}

/** A hello's `ver` as kept and passed on: short, from a safe alphabet, else "". */
export function cleanVersion(raw: unknown): string {
  const v = typeof raw === "string" ? raw.trim() : "";
  return v.length <= VER_MAX && /^[0-9A-Za-z.+-]+$/.test(v) ? v : "";
}

/** -1, 0 or 1; null when either is not a version. A prerelease sorts below its release. */
export function compareVersions(a: string, b: string): number | null {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return null;
  for (let i = 1; i <= 3; i++) {
    const d = compareNumbers(x[i]!, y[i]!);
    if (d) return d;
  }
  if (!x[4] || !y[4]) return x[4] ? -1 : y[4] ? 1 : 0;
  const p = x[4].split(".");
  const q = y[4].split(".");
  for (let i = 0; i < Math.max(p.length, q.length); i++) {
    const s = p[i];
    const t = q[i];
    if (s === undefined) return -1;
    if (t === undefined) return 1;
    const sn = NUMERIC.test(s);
    const tn = NUMERIC.test(t);
    if (sn && tn && s !== t) return compareNumbers(s, t);
    if (sn !== tn) return sn ? -1 : 1;
    if (!sn && s !== t) return s < t ? -1 : 1;
  }
  return 0;
}

/** The minimum a Worker variable sets: a version, or "" (off) when unset or not one. */
export function minVersion(raw: unknown): string {
  const v = cleanVersion(raw);
  return parseVersion(v) ? v : "";
}

/**
 * The close reason for a hello older than `min` (or with no version). A close
 * reason holds 123 bytes, so the update hint shrinks to fit; with the versions
 * cut to 20 characters, at least `bun add -g agent-yes@latest` always does.
 */
export function outdatedReason(ver: string, min: string): string {
  const cut = (v: string) => v.slice(0, 20);
  const head = `agent-yes ${cut(min)}+ required, got ${cut(ver) || "none"}.`;
  const bun = "bun add -g agent-yes@latest";
  const how = `${bun} / npm i -g agent-yes@latest`;
  for (const tail of [` Restart to update, or: ${how}`, ` Update: ${how}`])
    if (head.length + tail.length <= 123) return head + tail;
  return `${head} Update: ${bun}`;
}

const isHost = (a: Attach | null | undefined): a is Attach => !!a?.authed && a.role === "host";
const isClient = (a: Attach | null | undefined): a is Attach => !!a?.authed && a.role === "client";

export type RosterEntry = { peer: string; name: string; ver?: string };

/** The member list a multi-host client sees, one entry per peer id. */
export function hostRoster<S>(socks: Sock<S>[]): RosterEntry[] {
  const seen = new Map<string, RosterEntry>();
  for (const { a } of socks)
    if (isHost(a) && a.peer)
      seen.set(a.peer, { peer: a.peer, name: a.name ?? "", ...(a.ver ? { ver: a.ver } : {}) });
  return [...seen.values()];
}

/** The host an older (single-host) client is handed to: the longest-present one. */
export function primaryHost<S>(socks: Sock<S>[]): string | undefined {
  let best: Attach | undefined;
  for (const { a } of socks)
    if (isHost(a) && (!best || (a.since ?? 0) < (best.since ?? 0))) best = a;
  return best?.peer;
}

export function onHello<S>(
  self: S,
  msg: Record<string, unknown>,
  stored: Stored,
  socks: Sock<S>[],
  now: number,
  uuid: () => string,
  /** MIN_AY_VERSION, raw from the Worker's environment. */
  minAyVersion?: unknown,
): HelloResult<S> {
  const reject = (reason: string, code = 1008): HelloResult<S> => ({
    effects: [{ kind: "close", to: self, code, reason }],
  });
  const role: "host" | "client" = msg.role === "host" ? "host" : "client";
  const token = String(msg.token ?? "");
  const proto = Number(msg.v ?? 1);
  const mesh = msg.mesh === true;
  const multi = !mesh && msg.multi === true;
  const hostToken = typeof msg.hostToken === "string" ? msg.hostToken : "";
  const ver = cleanVersion(msg.ver);
  // Before anything else, so a refused hello can neither open the room nor
  // replace a member that is in it.
  const min = minVersion(minAyVersion);
  if (min && msg.web !== true && !((compareVersions(ver, min) ?? -1) >= 0))
    return reject(outdatedReason(ver, min), role === "host" ? OUTDATED_HOST : 1008);
  const store: Partial<Stored> = {};
  if (stored.token === undefined) {
    // Opening the room: a star room must be opened by its host; a mesh room
    // is opened by whoever arrives first (all peers are equal).
    if (!mesh && role !== "host") return reject("room not open");
    Object.assign(store, { token, proto, mesh });
  } else {
    if (stored.token !== token) return reject("forbidden"); // token never echoed
    if ((stored.proto ?? 1) !== proto) return reject("protocol mismatch");
    if ((stored.mesh ?? false) !== mesh) return reject("room mode mismatch");
  }
  if (role === "host" && !mesh) {
    if (stored.hostToken) {
      if (hostToken !== stored.hostToken) return reject("forbidden");
    } else if (hostToken) {
      // The first member to present a host token pins it, in a new room or in
      // one that single hosts have used so far. From then on the view token
      // alone no longer lets anyone host here.
      store.hostToken = hostToken;
    }
  }

  const effects: Effect<S>[] = [];
  let peer: string;
  if (mesh || role === "client") peer = uuid().slice(0, 8);
  else if (multi) {
    const id = typeof msg.hostId === "string" && HOST_ID.test(msg.hostId) ? msg.hostId : "";
    peer = `h-${id || uuid().slice(0, 8)}`;
  } else peer = "host";
  const name = role === "host" && typeof msg.name === "string" ? msg.name.slice(0, NAME_MAX) : "";
  const attach: Attach = { authed: true, role, peer, mesh, since: now };
  if (multi) attach.multi = true;
  if (name) attach.name = name;
  if (ver) attach.ver = ver;

  // A member re-saying hello (its periodic refresh, or a restart) replaces
  // its own previous socket instead of becoming a second member.
  if (multi && role === "host") {
    for (const o of socks)
      if (o.s !== self && isHost(o.a) && o.a.peer === peer)
        effects.push({ kind: "close", to: o.s, code: 4000, reason: "replaced" });
  }
  const others = socks.filter(
    (o) => o.s !== self && !effects.some((e) => e.kind === "close" && e.to === o.s),
  );

  // Older client: bound to one host for the whole handshake.
  if (role === "client" && !mesh && !multi) {
    const h = primaryHost(others);
    if (h) attach.host = h;
  }
  effects.push({ kind: "attach", to: self, value: attach });

  if (mesh) {
    // In a mesh, tell the newcomer who is already here (roster) and announce it
    // to everyone else, so both sides can open a direct DataChannel.
    const roster = others.filter((o) => o.a?.authed && o.a.peer).map((o) => o.a!.peer!);
    effects.push({
      kind: "send",
      to: self,
      msg: { type: "welcome", peer, role, v: proto, mesh, peers: roster },
    });
    for (const o of others)
      if (o.a?.authed) effects.push({ kind: "send", to: o.s, msg: { type: "peer-join", peer } });
    return { effects, store };
  }

  if (role === "host") {
    effects.push({ kind: "send", to: self, msg: { type: "welcome", peer, role, v: proto, mesh } });
    if (multi) {
      // Tell every multi-host viewer about the member; each one that wants it
      // asks with a join. A member re-saying hello is announced again, which a
      // viewer already connected to it ignores.
      for (const o of others)
        if (isClient(o.a) && o.a.multi)
          effects.push({
            kind: "send",
            to: o.s,
            msg: { type: "host-join", peer, name, ...(ver ? { ver } : {}) },
          });
    }
    return { effects, store };
  }

  // hostPresent lets a client FAST-FAIL a previously-opened star room whose
  // host has since left (see rtc.js).
  const hostPresent = others.some((o) => isHost(o.a));
  const welcome: Record<string, unknown> = {
    type: "welcome",
    peer,
    role,
    v: proto,
    mesh,
    hostPresent,
  };
  if (multi) welcome.hosts = hostRoster(others);
  effects.push({ kind: "send", to: self, msg: welcome });
  // An older client is joined to its one host right away; a multi-host one
  // picks its members from the roster and sends a join to each.
  if (!multi)
    for (const o of others)
      if (isHost(o.a) && o.a.peer === attach.host)
        effects.push({ kind: "send", to: o.s, msg: { type: "peer-join", peer } });
  return { effects, store };
}

/** A relayed frame (offer / answer / candidate / relay) from an authed socket. */
export function onFrame<S>(
  self: Attach,
  msg: Record<string, unknown>,
  socks: Sock<S>[],
): Effect<S>[] {
  const out: Effect<S>[] = [];
  const send = (pred: (a: Attach) => boolean) => {
    for (const o of socks) if (o.a?.authed && pred(o.a)) out.push({ kind: "send", to: o.s, msg });
  };
  msg.from = self.peer; // tag so the recipient can reply/route back
  const to = typeof msg.to === "string" ? msg.to : "";
  if (self.mesh) {
    if (to) send((a) => a.peer === to);
  } else if (self.role === "client") {
    // A client reaches hosts only, never another viewer.
    if (msg.type === "join") {
      // A multi-host viewer asking one member for a connection.
      for (const o of socks)
        if (isHost(o.a) && o.a.peer === to)
          out.push({ kind: "send", to: o.s, msg: { type: "peer-join", peer: self.peer } });
    } else if (to) send((a) => a.role === "host" && a.peer === to);
    else if (self.host) send((a) => a.role === "host" && a.peer === self.host);
    else send((a) => a.role === "host");
  } else if (to) {
    send((a) => a.role === "client" && a.peer === to);
  }
  return out;
}

/** A socket went away. `socks` no longer includes it. */
export function onClose<S>(self: Attach, socks: Sock<S>[]): Effect<S>[] {
  const out: Effect<S>[] = [];
  if (!self.authed) return out;
  if (self.mesh) {
    for (const o of socks)
      if (o.a?.authed)
        out.push({ kind: "send", to: o.s, msg: { type: "peer-leave", peer: self.peer } });
  } else if (self.role === "client") {
    for (const o of socks)
      if (isHost(o.a))
        out.push({ kind: "send", to: o.s, msg: { type: "peer-leave", peer: self.peer } });
  } else if (self.multi) {
    // A replaced socket's member is still here under the same peer id.
    if (socks.some((o) => isHost(o.a) && o.a.peer === self.peer)) return out;
    for (const o of socks)
      if (isClient(o.a) && o.a.multi)
        out.push({ kind: "send", to: o.s, msg: { type: "host-leave", peer: self.peer } });
  }
  return out;
}
