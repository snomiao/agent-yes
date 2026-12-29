// The `<ay-msg-$id>` envelope ext channels deliver to agents (docs/ext.md).
// Same header as `ay send` (`from`, `t`, `reply`; see buildEnvelope in
// ts/subcommands.ts) plus `ch` (which channel) and `to` (who else got it).
// Pure and dependency-free.

export type ExtCtx = { src: string; title?: string; md?: string };

export type EnvelopeInput = {
  id: string;
  /** `you (browser)` for the user, `<cli> <agentId>` for an agent. */
  from: string;
  t?: Date | number;
  /** e.g. `url https://example.com/p#x`, `origin https://example.com`, `all`. */
  ch: string;
  /** Every recipient's agent id (the receiver included). */
  to: string[];
  /** The command that replies into the channel. */
  reply: string;
  ctx: ExtCtx[];
  /** Page the message was sent from; carried even without a selection. */
  src?: string;
  title?: string;
  text: string;
  evalAllowed: boolean;
  /** The eval command to show instead of `ay ext eval <id> <js>` (hub-less grants). */
  evalCmd?: string;
};

/** Per-block cap for selected Markdown (chars). */
export const CTX_MAX = 64 * 1024;
/** Recipients named before the rest are only counted. */
export const AUDIENCE_NAMED = 3;

const MSG_ID_RE = /^[0-9a-f]{8}$/;

export function newMsgId(rand: () => number = Math.random): string {
  let s = "";
  for (let i = 0; i < 8; i++) s += Math.floor(rand() * 16).toString(16);
  return s;
}

export function isMsgId(s: string): boolean {
  return MSG_ID_RE.test(s);
}

export function shortId(agentId: string): string {
  return agentId.slice(0, 6);
}

/** `a, b, c` — or `a, b, c and 4 more` past AUDIENCE_NAMED. */
export function audience(ids: string[], named = AUDIENCE_NAMED): string {
  if (ids.length === 0) return "no agents";
  const shown = ids.slice(0, named).map(shortId).join(", ");
  return ids.length > named ? `${shown} and ${ids.length - named} more` : shown;
}

export function envelopeTime(at: Date | number = new Date()): string {
  return new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function escapeAttr(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r?\n/g, " ");
}

/** Keep body text from closing (or forging) this message's tags. */
export function escapeBody(s: string, id: string): string {
  return s.replace(new RegExp(`<(/?)(ay-(?:msg|ext-ctx)-${id})`, "g"), "<\\$1$2");
}

export function truncate(s: string, max = CTX_MAX): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n… (truncated, ${s.length - max} more chars)`;
}

export function evalHint(id: string): string {
  return `ay ext eval ${id} <js>`;
}

export function formatEnvelope(m: EnvelopeInput): string {
  if (!isMsgId(m.id)) throw new Error(`bad msg id: ${m.id}`);
  const id = m.id;
  const head =
    `<ay-msg-${id} from="${escapeAttr(m.from)}" t="${envelopeTime(m.t)}" ch="${escapeAttr(m.ch)}"` +
    ` to="${escapeAttr(audience(m.to))}" reply='${escapeAttr(m.reply)}'>`;
  const evalAttr = m.evalAllowed ? ` eval="${escapeAttr(m.evalCmd ?? evalHint(id))}"` : "";
  const attrs = (c: { src: string; title?: string }) =>
    ` src="${escapeAttr(c.src)}"${c.title ? ` title="${escapeAttr(c.title)}"` : ""}${evalAttr}`;
  const parts = [head];
  const blocks = m.ctx.filter((c) => c.md && c.md.trim());
  if (blocks.length === 0) {
    if (m.src) parts.push(`<ay-ext-ctx-${id}${attrs({ src: m.src, title: m.title })} />`);
  } else {
    for (const c of blocks) {
      parts.push(`<ay-ext-ctx-${id}${attrs(c)}>`);
      parts.push(escapeBody(truncate(c.md!.trim()), id));
      parts.push(`</ay-ext-ctx-${id}>`);
    }
  }
  if (m.text.trim()) parts.push(escapeBody(m.text.trim(), id));
  parts.push(`</ay-msg-${id}>`);
  return parts.join("\n");
}
