// Ext channels: chat history + agent membership at three levels for any page.
//
//   all     one channel shared by every page
//   origin  every page on the same origin           (id o-<hash>)
//   url     this exact URL, hash included            (id u-<hash>)
//
// A message to a channel is delivered to every member agent. Membership and
// history live under <agentYesHome>/ext/ (channels.json + ch/<id>.jsonl), so
// they survive hub restarts. Not the `ay ch` WebRTC mesh: these never leave the
// machine.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import path from "path";

export {
  channel,
  channelsFor,
  chLabel,
  replyCmd,
  type ChEntry,
  type ChKind,
  type Channel,
} from "./chan.ts";
import type { ChEntry, Channel, ChKind } from "./chan.ts";
import { channel } from "./chan.ts";

const HISTORY_READ_MAX = 500;

export class ChannelStore {
  private meta: Record<string, { kind: ChKind; key: string; agents: string[] }>;

  constructor(private dir: string) {
    mkdirSync(path.join(dir, "ch"), { recursive: true });
    const f = this.metaFile();
    this.meta = existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : {};
  }

  private metaFile() {
    return path.join(this.dir, "channels.json");
  }

  private save() {
    const f = this.metaFile();
    writeFileSync(`${f}.tmp`, JSON.stringify(this.meta, null, 1));
    renameSync(`${f}.tmp`, f);
  }

  /** Remember a channel so `u-…`/`o-…` ids resolve later. */
  touch(c: Channel): Channel {
    if (!this.meta[c.id]) {
      this.meta[c.id] = { kind: c.kind, key: c.key, agents: [] };
      this.save();
    }
    return c;
  }

  /**
   * Resolve a reference: `all`, a known id (`u-1a2b3c4d`), `url:<url>`,
   * `origin:<origin>`, or a bare http(s) URL (its url channel).
   */
  resolve(ref: string): Channel | null {
    if (ref === "all") return this.touch(channel("all"));
    const m = this.meta[ref];
    if (m) return { id: ref, kind: m.kind, key: m.key };
    try {
      if (ref.startsWith("url:")) return this.touch(channel("url", new URL(ref.slice(4)).href));
      if (ref.startsWith("origin:"))
        return this.touch(channel("origin", new URL(ref.slice(7)).origin));
      if (/^https?:\/\//.test(ref)) return this.touch(channel("url", new URL(ref).href));
    } catch {}
    return null;
  }

  members(id: string): string[] {
    return [...(this.meta[id]?.agents ?? [])];
  }

  join(c: Channel, agentId: string): boolean {
    this.touch(c);
    const a = this.meta[c.id]!.agents;
    if (a.includes(agentId)) return false;
    a.push(agentId);
    this.save();
    return true;
  }

  leave(c: Channel, agentId: string): boolean {
    const a = this.meta[c.id]?.agents;
    const i = a?.indexOf(agentId) ?? -1;
    if (!a || i < 0) return false;
    a.splice(i, 1);
    this.save();
    return true;
  }

  /** Drop agents that are no longer running from every channel. */
  prune(alive: Set<string>): string[] {
    const gone = new Set<string>();
    for (const m of Object.values(this.meta))
      m.agents = m.agents.filter((a) => (alive.has(a) ? true : (gone.add(a), false)));
    if (gone.size) this.save();
    return [...gone];
  }

  private historyFile(id: string) {
    return path.join(this.dir, "ch", `${id}.jsonl`);
  }

  append(c: Channel, e: ChEntry): void {
    this.touch(c);
    appendFileSync(this.historyFile(c.id), `${JSON.stringify(e)}\n`);
  }

  history(id: string, opts: { since?: number; limit?: number } = {}): ChEntry[] {
    const f = this.historyFile(id);
    if (!existsSync(f)) return [];
    const rows: ChEntry[] = [];
    for (const line of readFileSync(f, "utf8").split("\n")) {
      if (!line) continue;
      try {
        const e = JSON.parse(line) as ChEntry;
        if (opts.since == null || e.t > opts.since) rows.push(e);
      } catch {}
    }
    return rows.slice(-(opts.limit ?? HISTORY_READ_MAX));
  }

  clear(id: string): void {
    writeFileSync(this.historyFile(id), "");
  }

  list(): (Channel & { agents: string[] })[] {
    return Object.entries(this.meta).map(([id, m]) => ({
      id,
      kind: m.kind,
      key: m.key,
      agents: [...m.agents],
    }));
  }
}
