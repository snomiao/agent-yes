/**
 * `ay reply <nonce>` — who to answer, resolved from the recipient's own inbox.
 *
 * Every `<ay-msg-NONCE …>` envelope names a route back in its `reply=` attribute
 * (`ay send <id> "..."`). Resolving the route from the recipient's own delivery
 * record (`ts/messageLog.ts` inbox) lets a local agent answer by NONCE with an
 * exact local sender identity (`agent_id` or legacy `pid`) rather than trusting
 * text inside the message body.
 *
 * Messages that arrived over `/api/send` (`rec.remote`) do not yet carry
 * server-verified remote transport provenance, so `resolveReplyRoute` fails
 * closed on remote deliveries and asks the caller to inspect the message and
 * reply explicitly with `ay send`.
 *
 * The nonce is a LOOKUP KEY, not a credential: the record is only visible to the
 * agent the message was delivered to (matched on its own identity), so knowing
 * someone else's nonce grants nothing. Pure + fs-free so the match rules are
 * testable without a registry; the CLI glue lives in cmdReply (subcommands.ts).
 */

import { partyMatches, type MessageRecord } from "./messageLog.ts";

/** Wire nonce shape — fixed-width hex, same check buildEnvelope enforces. */
export function isNonce(value: string | undefined): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}$/i.test(value);
}

/** Does this stored body open with the envelope for `nonce`? */
function bodyHasNonce(body: string, nonce: string): boolean {
  return new RegExp(`^\\s*<ay-(?:remote-)?msg-${nonce}[\\s>]`, "i").test(body);
}

/**
 * Targets carry `sentAt` (the message timestamp). A legacy `pid` target: a live
 * process with that PID that started AFTER `sentAt` is a recycled PID, not the
 * sender. An `agent_id` target also names the sender's pid: another live holder
 * of the id that was already running at `sentAt` is a surviving duplicate, not
 * the sender; only the original pid or a post-send restart may answer.
 */
export type ExactLocalTarget =
  | { kind: "agent_id"; value: string; senderPid?: number; sentAt: number }
  | { kind: "pid"; value: number; sentAt: number };

/** The replying agent's own identity; `started_at` bounds legacy PID-matched inbox records. */
export type ReplySelf = {
  agent_id?: string | null;
  pid?: number | null;
  started_at?: number | null;
};

export type ReplyRoute =
  | { ok: true; target: string; remote: false; local: ExactLocalTarget }
  | { ok: false; error: string; /** No delivery record for the nonce (yet). */ missing?: true };

/** Same party identity: the pid when both carry one, then agent_id, else the pid. */
function sameParty(a: MessageRecord["from"], b: MessageRecord["from"]): boolean {
  if (!a || !b) return !a && !b;
  // Two different processes are never one party, even under a shared agent_id.
  if (typeof a.pid === "number" && typeof b.pid === "number" && a.pid !== b.pid) return false;
  if (a.agent_id && b.agent_id) return a.agent_id === b.agent_id;
  if (a.agent_id || b.agent_id) return false;
  return typeof a.pid === "number" && a.pid === b.pid;
}

/** Does this inbox record represent a remote/wire delivery? */
function isWireRecord(rec: MessageRecord): boolean {
  return Boolean(rec.remote || rec.origin === "wire");
}

/**
 * Resolve the reply target for `nonce` among `inbox` records delivered to `me`.
 *
 * Newest match wins only when every match names the SAME local sender; two
 * different senders (or any collision involving an unroutable or remote sender)
 * sharing a nonce is refused rather than guessed — answering the wrong agent is
 * worse than asking.
 */
export function resolveReplyRoute(
  inbox: MessageRecord[],
  me: ReplySelf,
  nonce: string,
): ReplyRoute {
  // A parked send logs a `queued` placeholder at queue time and a completed record at
  // drain time under the SAME nonce. Judge the message by its completed delivery: the
  // placeholder's earlier timestamp would let a duplicate session that started in
  // between pass the recipient started_at checks below. The placeholder is only
  // superseded by a completed record of the SAME delivery (nonce + sender + recipient),
  // so a colliding 8-char nonce from another sender/recipient never suppresses it. The
  // placeholder's earlier time is kept as the SENDER-side `sentAt`, so a sender PID
  // recycled between enqueue and drain is still caught.
  const senderSentAt = new Map<MessageRecord, number>();
  // An original parked placeholder is `queued` WITHOUT `queuedAt`; a completed delivery
  // the CLI itself queued is also `queued` but carries `queuedAt`, so it is a real record.
  const isPlaceholder = (r: MessageRecord) => r.submission === "queued" && r.queuedAt == null;
  const candidates = inbox.filter((rec) => {
    if (!isPlaceholder(rec) || typeof rec.nonce !== "string" || !rec.nonce) return true;
    let superseded = false;
    for (const done of inbox) {
      if (isPlaceholder(done) || typeof done.nonce !== "string") continue;
      if (done.nonce.toLowerCase() !== rec.nonce.toLowerCase()) continue;
      if (!sameParty(done.from, rec.from) || !sameParty(done.to, rec.to)) continue;
      superseded = true;
      senderSentAt.set(done, Math.min(senderSentAt.get(done) ?? done.at, rec.at, done.at));
    }
    return !superseded;
  });
  const hits = candidates.filter((rec) => {
    // A retired message was dropped unwritten: it was never delivered, so it is never routable.
    if (rec.submission === "retired") return false;
    if (!partyMatches(rec.to, me.agent_id, me.pid)) return false;
    // PID-only recipient match (no agent_id on either side): a record older than
    // this process predates it, so it belongs to an earlier holder of the PID.
    const byPidOnly = !(me.agent_id && rec.to?.agent_id);
    if (byPidOnly && typeof me.started_at === "number" && rec.at < me.started_at) return false;
    // Agent-id recipient match: another live holder of the id that was already
    // running when this was delivered is a surviving duplicate, not the intended
    // recipient. The original pid, or a post-delivery restart, still matches.
    if (
      !byPidOnly &&
      Number.isInteger(rec.to?.pid) &&
      (rec.to?.pid as number) > 0 &&
      me.pid !== rec.to!.pid &&
      typeof me.started_at === "number" &&
      me.started_at > 0 &&
      me.started_at <= rec.at
    )
      return false;
    if (typeof rec.nonce === "string" && rec.nonce)
      return rec.nonce.toLowerCase() === nonce.toLowerCase();
    return isWireRecord(rec) && bodyHasNonce(rec.body, nonce);
  });
  if (hits.length === 0)
    return {
      ok: false,
      error: `no message ${nonce} was delivered to you (it may be older than the mailbox keeps — see \`ay msgs --in\`)`,
      missing: true,
    };

  const targets = new Map<string, { target: string; remote: false; local: ExactLocalTarget }>();
  const unroutableErrors: string[] = [];
  for (const rec of hits) {
    if (isWireRecord(rec)) {
      unroutableErrors.push(
        `message ${nonce} arrived via remote delivery without verified transport provenance — inspect the message and reply explicitly with \`ay send\``,
      );
      continue;
    }
    if (rec.from_via === "env-uncorroborated" || rec.from_via === "env-unverified") {
      unroutableErrors.push(
        `message ${nonce} has an ${rec.from_via === "env-unverified" ? "unverified" : "uncorroborated"} sender attribution — inspect it and reply explicitly with \`ay send <target>\``,
      );
      continue;
    }
    const from = rec.from;
    if (from?.agent_id) {
      if (from.agent_id.startsWith("-")) {
        unroutableErrors.push(`invalid local sender target (${from.agent_id})`);
      } else {
        const senderPid =
          Number.isInteger(from.pid) && (from.pid as number) > 0 ? from.pid : undefined;
        const key = `local:agent_id:${from.agent_id}:${senderPid ?? ""}`;
        const prev = targets.get(key);
        const prevSentAt = prev?.local.kind === "agent_id" ? prev.local.sentAt : Infinity;
        targets.set(key, {
          target: from.agent_id,
          remote: false,
          local: {
            kind: "agent_id",
            value: from.agent_id,
            ...(senderPid !== undefined && { senderPid }),
            sentAt: Math.min(prevSentAt, rec.queuedAt ?? senderSentAt.get(rec) ?? rec.at),
          },
        });
      }
    } else if (from?.pid && Number.isInteger(from.pid) && from.pid > 0) {
      const key = `local:pid:${from.pid}`;
      const prev = targets.get(key);
      const prevSentAt = prev?.local.kind === "pid" ? prev.local.sentAt : Infinity;
      targets.set(key, {
        target: String(from.pid),
        remote: false,
        local: {
          kind: "pid",
          value: from.pid,
          sentAt: Math.min(prevSentAt, rec.queuedAt ?? senderSentAt.get(rec) ?? rec.at),
        },
      });
    } else {
      unroutableErrors.push("it has no agent sender (a human shell or the console wrote it)");
    }
  }
  if (targets.size === 0)
    return { ok: false, error: `cannot reply to ${nonce}: ${unroutableErrors.at(-1)}` };
  if (targets.size > 1 || unroutableErrors.length > 0) {
    const names = [
      ...[...targets.values()].map((t) => t.target),
      ...(unroutableErrors.length > 0 ? ["unroutable sender"] : []),
    ];
    return {
      ok: false,
      error: `nonce ${nonce} matches different senders (${names.join(", ")}) — use \`ay send <target> …\` explicitly`,
    };
  }
  return { ok: true, ...[...targets.values()][0]! };
}

/** Bounded retry knobs for {@link resolveReplyRouteWithRetry}. */
export type ReplyRetry = {
  retries?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

/** ~1.5 s in total: a fast-responding recipient can answer before the sender's
 * delivery confirmation lets it record the inbox row. */
export const DEFAULT_REPLY_RETRY = { retries: 6, delayMs: 250 };

/**
 * Resolve like {@link resolveReplyRoute}, but when the nonce is not in the inbox
 * yet re-read a few times: `ay send` writes the envelope before it records the
 * delivery, so an immediate reply can race the record. Only the "not delivered"
 * outcome retries; every other refusal is final.
 */
export async function resolveReplyRouteWithRetry(
  readInbox: () => Promise<MessageRecord[]>,
  me: ReplySelf,
  nonce: string,
  retry: ReplyRetry = {},
): Promise<ReplyRoute> {
  const retries = retry.retries ?? DEFAULT_REPLY_RETRY.retries;
  const delayMs = retry.delayMs ?? DEFAULT_REPLY_RETRY.delayMs;
  const sleep = retry.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let route = resolveReplyRoute(await readInbox(), me, nonce);
  for (let i = 0; i < retries && !route.ok && route.missing; i++) {
    await sleep(delayMs);
    route = resolveReplyRoute(await readInbox(), me, nonce);
  }
  return route;
}
