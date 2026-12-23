// Ext channel identity: which three channels a page belongs to, their ids and
// labels. Pure (no fs, no node:crypto), so the hub and the browser-side bridge
// compute the same ids. Storage lives in channels.ts.

import type { ExtCtx } from "./envelope.ts";
import { sha256Hex } from "./sha256.ts";

export type ChKind = "all" | "origin" | "url";
export type Channel = { id: string; kind: ChKind; key: string };

export type ChEntry = {
  mid: string;
  t: number;
  from: { kind: "user" | "agent"; agentId?: string; label: string };
  text: string;
  ctx?: ExtCtx[];
  src?: string;
  /** Agent ids it was delivered to. */
  to: string[];
  eval?: boolean;
};

function hash8(s: string): string {
  return sha256Hex(s).slice(0, 8);
}

export function channel(kind: ChKind, key = ""): Channel {
  if (kind === "all") return { id: "all", kind, key: "" };
  return { id: `${kind === "origin" ? "o" : "u"}-${hash8(key)}`, kind, key };
}

/** The three channels a page belongs to, narrowest first. */
export function channelsFor(url: string): Channel[] {
  const u = new URL(url);
  // `#` with nothing after it is the same page as no hash at all.
  const href = u.hash ? u.href : u.href.replace(/#$/, "");
  return [channel("url", href), channel("origin", u.origin), channel("all")];
}

/** What goes in the envelope's `ch` attribute. */
export function chLabel(c: Channel): string {
  return c.kind === "all" ? "all" : `${c.kind} ${c.key}`;
}

export function replyCmd(c: Channel): string {
  return `ay ext say ${c.id} "..."`;
}
