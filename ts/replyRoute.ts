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
 * Redact inline credentials (`token@host:port…`, URL `#secret` fragments, or
 * `webrtc://<room>:<secret>`) before printing a reply target in diagnostics.
 */
export function redactReplyTarget(target: string): string {
  return target
    .replace(/^([^/@\s]+)@/, "***@")
    .replace(/(:\/\/)([^/@\s]+)@/, "$1***@")
    .replace(/^(webrtc:\/\/[^/?#:]+):[^/?#]+/i, "$1:***")
    .replace(/#.*$/, "#***");
}

function redactDiagnosticText(text: string): string {
  return text
    .replace(/(^|\s|:\/\/)([^/@\s'"]+)@/g, "$1***@")
    .replace(/(webrtc:\/\/[^/?#:\s'"]+):[^/?#\s'"]+/gi, "$1:***")
    .replace(/#[^\s'"]*/g, "#***");
}

/**
 * Whether `target` has the shape of a configured remote alias target
 * (`<alias>:<keyword>` or `<alias>:<member>:<keyword>`), and never a CLI flag,
 * a bare local PID/agent_id, an inline URL (`http(s)://…`, `webrtc://…`), or a
 * direct `token@host:port` spec (which could exfiltrate a reply to an
 * untrusted host named by the sender).
 */
export function isRemoteReplyTarget(target: string): boolean {
  if (!target || target.startsWith("-")) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) return false;
  if (target.includes("@")) return false;
  const colon = target.indexOf(":");
  if (colon <= 0 || colon >= target.length - 1) return false;
  const alias = target.slice(0, colon);
  if (alias.includes("/")) return false;
  return true;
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
  if (!m)
    return {
      ok: false,
      error: `its reply route is not an \`ay send\` command: ${redactDiagnosticText(cmd)}`,
    };
  const target = m[1]!;
  if (/[<>]/.test(target))
    return {
      ok: false,
      error: `its reply route still has a placeholder (${redactReplyTarget(target)}) — this host has no alias for the sender's host/room; add one, or reply with a full \`ay send\` target`,
    };
  if (!isRemoteReplyTarget(target))
    return {
      ok: false,
      error: `its reply route (${redactReplyTarget(target)}) is not a configured remote alias target — use \`ay send\` explicitly`,
    };
  return { ok: true, target };
}

export type ExactLocalTarget = { kind: "agent_id"; value: string } | { kind: "pid"; value: number };

export type ReplyRoute =
  | { ok: true; target: string; remote: true }
  | { ok: true; target: string; remote: false; local: ExactLocalTarget }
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

  const targets = new Map<
    string,
    { target: string; remote: true } | { target: string; remote: false; local: ExactLocalTarget }
  >();
  const unroutableErrors: string[] = [];
  for (const rec of hits) {
    if (rec.remote) {
      const r = replyTargetFromEnvelope(rec.body, nonce);
      if (!r.ok) {
        unroutableErrors.push(r.error);
        continue;
      }
      const fromId = rec.from?.agent_id || (rec.from?.pid ? String(rec.from.pid) : "");
      if (fromId) {
        const trailing = r.target.slice(r.target.lastIndexOf(":") + 1);
        if (trailing !== fromId) {
          unroutableErrors.push(
            `its reply target (${redactReplyTarget(r.target)}) does not match recorded sender ${fromId}`,
          );
          continue;
        }
      }
      targets.set(`remote:${fromId}:${r.target}`, { target: r.target, remote: true });
      continue;
    }
    const from = rec.from;
    if (from?.agent_id) {
      if (from.agent_id.startsWith("-")) {
        unroutableErrors.push(`invalid local sender target (${from.agent_id})`);
      } else {
        targets.set(`local:agent_id:${from.agent_id}`, {
          target: from.agent_id,
          remote: false,
          local: { kind: "agent_id", value: from.agent_id },
        });
      }
    } else if (from?.pid && Number.isInteger(from.pid) && from.pid > 0) {
      targets.set(`local:pid:${from.pid}`, {
        target: String(from.pid),
        remote: false,
        local: { kind: "pid", value: from.pid },
      });
    } else {
      unroutableErrors.push("it has no agent sender (a human shell or the console wrote it)");
    }
  }
  if (targets.size === 0)
    return { ok: false, error: `cannot reply to ${nonce}: ${unroutableErrors.at(-1)}` };
  if (targets.size > 1 || unroutableErrors.length > 0) {
    const names = [
      ...[...targets.values()].map((t) => redactReplyTarget(t.target)),
      ...(unroutableErrors.length > 0 ? ["unroutable sender"] : []),
    ];
    return {
      ok: false,
      error: `nonce ${nonce} matches different senders (${names.join(", ")}) — use \`ay send <target> …\` explicitly`,
    };
  }
  return { ok: true, ...[...targets.values()][0]! };
}
