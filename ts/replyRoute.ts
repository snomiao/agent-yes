/**
 * `ay reply <nonce>` — who to answer, resolved from the recipient's own inbox.
 *
 * Every `<ay-msg-NONCE …>` envelope names a route back in its `reply=` attribute
 * (`ay send <id> "..."`). That route is only as good as the sender's knowledge:
 * across hosts it is a placeholder the receiver must hand-fill. The receiver, by
 * contrast, knows exactly how a message reached it — it holds the delivery record
 * (ts/messageLog.ts inbox) — so replying by NONCE lets the receiving side resolve
 * the route and keeps envelopes short.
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

function decodeXml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#13;/g, "\r")
    .replace(/&#10;/g, "\n")
    .replace(/&#9;/g, "\t")
    .replace(/&amp;/g, "&");
}

/** Does this stored body open with the envelope for `nonce`? */
function bodyHasNonce(body: string, nonce: string): boolean {
  return new RegExp(`^\\s*<ay-(?:remote-)?msg-${nonce}[\\s>]`, "i").test(body);
}

/**
 * The route named in a stored envelope's `reply='ay send <target> "..."'`, or a
 * reason it is unusable. Used for messages that crossed a host boundary: there
 * the sender's own cwd/pid mean nothing here, but the receiving daemon already
 * filled in this host's alias for the room/remote before the message was stored.
 */
export function replyTargetFromEnvelope(
  body: string,
  nonce: string,
): { ok: true; target: string } | { ok: false; error: string } {
  const open = new RegExp(`^\\s*<ay-(?:remote-)?msg-${nonce}\\s([^>]*)>`, "i").exec(body);
  const attr = open && /\breply='([^']*)'/.exec(open[1]!);
  if (!attr) return { ok: false, error: "its envelope carries no reply route" };
  const cmd = decodeXml(attr[1]!).trim();
  const m = /^ay send (\S+) "\.\.\."$/.exec(cmd);
  if (!m) return { ok: false, error: `its reply route is not an \`ay send\` command: ${cmd}` };
  const target = m[1]!;
  if (/[<>]/.test(target))
    return {
      ok: false,
      error: `its reply route still has a placeholder (${target}) — this host has no alias for the sender's host/room; add one, or reply with a full \`ay send\` target`,
    };
  return { ok: true, target };
}

export type ReplyRoute =
  | { ok: true; target: string; remote: boolean }
  | { ok: false; error: string };

/**
 * Resolve the reply target for `nonce` among `inbox` records delivered to `me`.
 *
 * Newest match wins only when every match names the SAME target; two different
 * senders sharing a nonce (32-bit collision) is refused with both candidates
 * rather than guessed — answering the wrong agent is worse than asking.
 */
export function resolveReplyRoute(
  inbox: MessageRecord[],
  me: { agent_id?: string | null; pid?: number | null },
  nonce: string,
): ReplyRoute {
  const hits = inbox.filter((rec) => {
    if (!partyMatches(rec.to, me.agent_id, me.pid)) return false;
    if (rec.nonce) return rec.nonce.toLowerCase() === nonce.toLowerCase();
    return Boolean(rec.remote) && bodyHasNonce(rec.body, nonce);
  });
  if (hits.length === 0)
    return {
      ok: false,
      error: `no message ${nonce} was delivered to you (it may be older than the mailbox keeps — see \`ay msgs --in\`)`,
    };

  const targets = new Map<string, { target: string; remote: boolean }>();
  let lastError = "";
  for (const rec of hits) {
    if (rec.remote) {
      const r = replyTargetFromEnvelope(rec.body, nonce);
      if (r.ok) targets.set(r.target, { target: r.target, remote: true });
      else lastError = r.error;
      continue;
    }
    const from = rec.from;
    const target = from?.agent_id || (from?.pid ? String(from.pid) : "");
    if (target) targets.set(target, { target, remote: false });
    else lastError = "it has no agent sender (a human shell or the console wrote it)";
  }
  if (targets.size === 0) return { ok: false, error: `cannot reply to ${nonce}: ${lastError}` };
  if (targets.size > 1)
    return {
      ok: false,
      error: `nonce ${nonce} matches different senders (${[...targets.keys()].join(", ")}) — use \`ay send <target> …\` explicitly`,
    };
  return { ok: true, ...[...targets.values()][0]! };
}
