/**
 * The CLI viewer's signaling decisions, as pure functions.
 *
 * Every way a WebRTC join can fail used to surface as one thing: a 25 s
 * "connect timeout", followed by a hint that blamed a sandbox. The server
 * actually tells the viewer which it is — `welcome.hostPresent:false` when no
 * host is attached, a 1008 close with a reason when the join is rejected — and
 * the handshake itself has observable phases (socket open, offer received,
 * channel confirmed). Keeping that bookkeeping here, away from the socket and
 * peer-connection plumbing in webrtcRemote.ts, makes each branch testable
 * without a network, and keeps the sandbox hint for the one case it is true.
 */

/** Where the join was when it failed; drives the operator-facing explanation. */
export type ConnectPhase =
  /** The signaling WebSocket never opened. The only phase a sandbox explains. */
  | "ws-not-open"
  /** The socket opened but no host is attached to the room / none offered. */
  | "no-host"
  /** The signaling server rejected the join (wrong secret, room not open…). */
  | "rejected"
  /** Signaling worked and the host offered, but no data channel came up. */
  | "ice-timeout";

export class ConnectError extends Error {
  constructor(
    readonly phase: ConnectPhase,
    message: string,
  ) {
    super(message);
    this.name = "ConnectError";
  }
}

/** The viewer's progress through the join, updated by the caller. */
export interface SignalState {
  opened: boolean;
  offered: boolean;
  confirmed: boolean;
}

export type SignalAction =
  | { kind: "ignore" }
  | { kind: "fail"; error: ConnectError }
  /** The first offer: build the peer connection and answer it. */
  | { kind: "offer"; sdp: string; iceServers: any[]; from?: string }
  /** A second offer — two hosts in one room. Answering both breaks the handshake. */
  | { kind: "duplicate-offer" }
  /** A host candidate: `queue` when it arrived before the offer (the Rust host
   *  may trickle candidates first), else apply it. */
  | { kind: "candidate"; candidate: any; queue: boolean };

/** Classify one signaling frame against the current state. */
export function reduceSignal(state: SignalState, m: any): SignalAction {
  if (!m || typeof m !== "object") return { kind: "ignore" };
  switch (m.type) {
    case "welcome":
      // The browser console fails fast on this; the CLI used to wait out the
      // whole timeout and then blame the network.
      if (m.hostPresent === false)
        return {
          kind: "fail",
          error: new ConnectError("no-host", "the room is open but no host is attached to it"),
        };
      return { kind: "ignore" };
    case "offer":
      if (state.offered) return { kind: "duplicate-offer" };
      return { kind: "offer", sdp: m.sdp, iceServers: m.iceServers || [], from: m.from };
    case "candidate":
      return { kind: "candidate", candidate: m.candidate, queue: !state.offered };
    default:
      return { kind: "ignore" };
  }
}

/** The error for a socket that closed before the channel was confirmed. */
export function closeError(state: SignalState, code: number, reason: string): ConnectError {
  const why = `signaling closed (code ${code}${reason ? `: ${reason}` : ""})`;
  if (!state.opened) return new ConnectError("ws-not-open", `${why} before the socket opened`);
  // 1008 is the server's policy-violation close: bad secret, room not open.
  // Any close that carries a reason is the server explaining itself.
  if (code === 1008 || reason) return new ConnectError("rejected", why);
  if (!state.offered) return new ConnectError("no-host", `${why} before the host offered`);
  return new ConnectError("ice-timeout", `${why} during the WebRTC handshake`);
}

/** The error for the connect deadline expiring. */
export function timeoutError(state: SignalState, timeoutMs: number): ConnectError {
  const s = `${Math.round(timeoutMs / 1000)}s`;
  if (!state.opened) return new ConnectError("ws-not-open", `signaling did not open within ${s}`);
  if (!state.offered) return new ConnectError("no-host", `no host answered the join within ${s}`);
  return new ConnectError("ice-timeout", `no WebRTC data channel came up within ${s}`);
}

/** The error for a WebSocket `error` event. */
export function socketError(state: SignalState, detail: string): ConnectError {
  return state.opened
    ? new ConnectError("rejected", `signaling error after connect: ${detail}`)
    : new ConnectError("ws-not-open", `signaling error: ${detail}`);
}

/**
 * How the signaling server words refusing a hello older than the room's
 * minimum agent-yes version (lab/ui/cf/roomRouting.ts outdatedReason).
 */
export const OUTDATED_REASON = /agent-yes \S+\+ required/;

/**
 * The operator-facing explanation. `sandboxHint` is the HTTPS-probe-derived
 * note from signalingHint.ts and is consulted ONLY for a socket that never
 * opened: every later phase proves the WebSocket upgrade worked, so blaming a
 * sandbox or proxy there would be wrong — and sent one reader down exactly
 * that path.
 */
export function describeConnectFailure(
  err: Error,
  host: string,
  sandboxHint: (cause: string) => Promise<string>,
): Promise<string> {
  const phase = err instanceof ConnectError ? err.phase : "ws-not-open";
  const cause = err.message;
  switch (phase) {
    case "no-host":
      return Promise.resolve(
        `no host in the room at ${host}: ${cause}\n` +
          `  The signaling server is reachable and accepted the join — the daemon on the\n` +
          `  other machine is not attached to this room. There, run \`ay share ls\`:\n` +
          `  if it shows a different room or link, the room rotated (or the daemon was\n` +
          `  reinstalled) and this saved remote is stale — re-add it with the new link.`,
      );
    case "rejected":
      if (OUTDATED_REASON.test(cause))
        return Promise.resolve(
          `join refused by the signaling host ${host}: ${cause}\n` +
            `  This agent-yes is older than the room admits. Update it: bun add -g\n` +
            `  agent-yes@latest (or npm install -g agent-yes@latest). With automatic\n` +
            `  updates on, it also updates itself the next time it starts.`,
        );
      return Promise.resolve(
        `join rejected by the signaling host ${host}: ${cause}\n` +
          `  The room id or secret in this saved remote no longer matches what the host\n` +
          `  serves (it rotated, or the link was copied from a different machine).\n` +
          `  On the host run \`ay share ls\` and re-add the remote with that link.`,
      );
    case "ice-timeout":
      return Promise.resolve(
        `WebRTC handshake with the host behind ${host} failed: ${cause}\n` +
          `  Signaling worked and the host answered, so this is not a sandbox or proxy\n` +
          `  problem — the two machines could not open a data channel. Usual cause: a\n` +
          `  host behind Docker Desktop or another symmetric NAT. There, publish one UDP\n` +
          `  port and set AGENT_YES_ICE_UDP_PORT + AGENT_YES_ICE_PUBLIC_IPS, or set\n` +
          `  AGENT_YES_SIGNAL_RELAY=1 on both ends to relay through the signaling server.`,
      );
    default:
      return sandboxHint(cause);
  }
}

// ---------------------------------------------------------------------------
// Rooms with several hosts (lab/ui/cf/roomRouting.ts)
// ---------------------------------------------------------------------------

/** One host serving a room: its signaling peer id and display name. */
export interface RoomMember {
  peer: string;
  name: string;
  /** The agent-yes version it reported to the room, when the server passed one on. */
  ver?: string;
}

/** A roster entry or host-join from the signaling server, as a member. */
export function rosterMember(h: any): RoomMember {
  const m: RoomMember = { peer: String(h.peer), name: String(h.name ?? "") };
  if (typeof h.ver === "string" && h.ver) m.ver = h.ver;
  return m;
}

/**
 * The sender of a host frame. A signaling server without multi-host rooms
 * does not tag host frames; its one host is "host".
 */
export function memberOf(m: any): string {
  return typeof m?.from === "string" && m.from ? m.from : "host";
}

/**
 * Which members a `<alias>:<keyword>` reference names, when the keyword starts
 * with a member's name (`<alias>:<member>:<keyword>`). Returns the member and
 * the rest of the keyword, or null when the first segment names no member.
 */
export function splitMemberKeyword(
  keyword: string,
  members: RoomMember[],
): { member: RoomMember; keyword: string | undefined } | null {
  const i = keyword.indexOf(":");
  const head = i === -1 ? keyword : keyword.slice(0, i);
  const member = members.find((m) => m.name === head || m.peer === head);
  if (!member) return null;
  const rest = i === -1 ? "" : keyword.slice(i + 1);
  return { member, keyword: rest || undefined };
}

/**
 * The members a viewer should talk to: everyone but the machine it runs on
 * (a member listing its own room would show its agents twice), unless that
 * would leave nobody.
 */
export function otherMembers(members: RoomMember[], selfName: string): RoomMember[] {
  const others = members.filter((m) => m.name !== selfName);
  return others.length ? others : members;
}

/** `/api/ls` rows from several members, each row tagged with its member. */
export function mergeMemberLs(parts: { member: RoomMember; rows: unknown }[]): any[] {
  const out: any[] = [];
  for (const { member, rows } of parts)
    if (Array.isArray(rows))
      for (const r of rows)
        if (r && typeof r === "object") out.push({ ...r, member: member.name || member.peer });
  return out;
}

// ---------------------------------------------------------------------------
// `ay ls --hosts`: how long to wait for a room's members
// ---------------------------------------------------------------------------

/** Why a room probe stopped waiting (see waitForMembers). */
export type WaitOutcome = "settled" | "deadline" | "grace";

/**
 * Wait for a room's members the way `ay ls --hosts` does: until every member
 * has connected or failed (`settled`), but at most `timeoutMs` for the FIRST
 * one to answer (`first`), and then only `graceMs` more for the rest. The
 * signaling roster can list a sleeping macOS host as present (the OS keeps its
 * TCP connection alive through sleep); its ICE would take the full connect
 * timeout to fail, so without the grace one sleeper held every listing.
 * `after(ms, v)` is a timer that resolves to `v` (injected for tests).
 */
export async function waitForMembers(o: {
  settled: Promise<unknown>;
  first: Promise<unknown>;
  timeoutMs: number;
  graceMs: number;
  after: <T>(ms: number, v: T) => Promise<T>;
}): Promise<WaitOutcome> {
  const settled = o.settled.then(
    () => "settled" as const,
    () => "settled" as const,
  );
  const deadline = o.after(o.timeoutMs, "deadline" as const);
  const first = o.first.then(() => "first" as const);
  const why = await Promise.race([settled, first, deadline]);
  if (why !== "first") return why;
  return Promise.race([settled, o.after(o.graceMs, "grace" as const), deadline]);
}

/** A member that had not answered when the grace after the first answer ran out. */
export const NO_ANSWER = "no answer (offline or asleep)";

/**
 * Why a room member is not connected, for its `ay ls --hosts` row: null for
 * this machine's own member (never dialed), NO_ANSWER for one still silent
 * when the grace ran out, else its own failure, the room's, or the deadline.
 */
export function memberFailure(o: {
  dialed: boolean;
  /** No connection attempt has finished (none started, or still pending). */
  pending: boolean;
  outcome: WaitOutcome;
  connError: Error | null;
  roomError: Error | null;
  /** How long the probe actually waited. */
  waitedMs: number;
}): string | null {
  if (!o.dialed) return null;
  if (o.pending && o.outcome === "grace") return NO_ANSWER;
  const e = o.connError ?? o.roomError;
  if (e) return e.message.split("\n")[0]!;
  return `no answer within ${Math.round(o.waitedMs / 1000)}s`;
}
