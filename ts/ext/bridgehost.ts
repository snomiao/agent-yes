// Hub-less mode, console side: answers the page console's hub routes from inside
// the agent-yes.com console tab. Agents are reached through the console's own
// connections (window.__ayBridge); channel membership and history live in the
// userscript's storage, shared by every tab of this browser and never by a page.
// Routes answer with the hub's shapes, so the panel doesn't know which it talks to.
// See docs/ext.md ("Without a hub").

import { consentAllows, type BridgeReq, type Consent } from "./bridge.ts";
import { channelsFor, chLabel, type ChEntry, type Channel } from "./chan.ts";
import { formatEnvelope, newMsgId, type ExtCtx } from "./envelope.ts";

/** What the console exports (lab/ui/index.html, window.__ayBridge). */
export type ConsoleBridge = {
  agents(): BridgeAgent[];
  send(ref: string, text: string): Promise<boolean>;
  read(ref: string, n?: number): Promise<string>;
};
export type BridgeAgent = {
  key: string;
  agentId: string | null;
  pid: number;
  cli: string;
  cwd: string;
  title: string;
  status: string;
  host: string;
  readonly: boolean;
};

/** The userscript's shared storage (GM values in the browser, a Map in tests). */
export type KV = { get<T>(k: string, d: T): T; set(k: string, v: unknown): void };

export const K_CHANNELS = "bridge:chs";
export const K_CONSENT = "bridge:consent";
export const kHistory = (id: string) => `bridge:hist:${id}`;
/** History kept per channel in storage. */
export const HISTORY_KEEP = 200;

/** In the envelope, where a hub would name `ay ext say`: the page shows the terminal. */
export const BRIDGE_REPLY = "answer in your terminal: the page shows it";

type Stored = Record<string, { kind: Channel["kind"]; key: string; agents: string[] }>;
type Res = { status: number; data: any };

export class BridgeHost {
  constructor(
    private kv: KV,
    private bridge: ConsoleBridge,
    private now: () => number = Date.now,
  ) {}

  private chs(): Stored {
    return this.kv.get<Stored>(K_CHANNELS, {});
  }
  private members(id: string): string[] {
    return this.chs()[id]?.agents ?? [];
  }
  private setMembers(c: Channel, agents: string[]) {
    const all = this.chs();
    if (agents.length) all[c.id] = { kind: c.kind, key: c.key, agents };
    else delete all[c.id];
    this.kv.set(K_CHANNELS, all);
  }
  history(id: string): ChEntry[] {
    return this.kv.get<ChEntry[]>(kHistory(id), []);
  }
  private append(id: string, e: ChEntry) {
    this.kv.set(kHistory(id), [...this.history(id), e].slice(-HISTORY_KEEP));
  }
  /** Live agents the console can address by agent id. */
  private live(): BridgeAgent[] {
    return this.bridge.agents().filter((a) => a.agentId && a.status !== "exited");
  }
  private describe(id: string, rows: BridgeAgent[]) {
    const a = rows.find((r) => r.agentId === id);
    return {
      agentId: id,
      cli: a?.cli ?? "?",
      cwd: a?.cwd ?? "",
      title: (a?.title ?? "").replace(/\s+/g, " ").trim(),
      alive: !!a,
    };
  }
  /** One of the three channels of `url`; a page can't name any other. */
  private pageChannel(url: unknown, chId: unknown): Channel | null {
    try {
      return channelsFor(String(url)).find((c) => c.id === chId) ?? null;
    } catch {
      return null;
    }
  }

  /** Serve one validated request. Consent is per origin and checked first. */
  async handle(req: BridgeReq): Promise<Res> {
    const consent = this.kv.get<Consent>(K_CONSENT, {});
    if (!consentAllows(consent, req.origin))
      return {
        status: 401,
        data: { error: "this site isn't allowed to use your console's agents" },
      };
    const a = req.args as Record<string, any>;
    switch (req.op) {
      case "state":
        return { status: 200, data: { tabs: [], grants: [], pending: [], log: [] } };
      case "agents":
        return {
          status: 200,
          data: this.live().map((r) => ({
            agentId: r.agentId,
            pid: r.pid,
            cli: r.cli,
            cwd: r.cwd,
            title: r.title.replace(/\s+/g, " ").trim(),
            status: r.status,
            ...(r.host ? { remote: r.host } : {}),
          })),
        };
      case "ch": {
        let chs: Channel[];
        try {
          chs = channelsFor(String(a.url));
        } catch {
          return { status: 400, data: { error: "url required" } };
        }
        const rows = this.live();
        return {
          status: 200,
          data: chs.map((c) => {
            const last = this.history(c.id).at(-1);
            return {
              ...c,
              label: chLabel(c),
              members: this.members(c.id).map((id) => this.describe(id, rows)),
              lastAt: last?.t ?? null,
              lastFrom: last?.from.kind ?? null,
            };
          }),
        };
      }
      case "ch/history": {
        // Only the requesting page's own channels.
        const c = this.pageChannelById(req.origin, String(a.id ?? ""));
        if (!c) return { status: 403, data: { error: "not this page's channel" } };
        const since = Number(a.since || 0);
        return { status: 200, data: this.history(c).filter((e) => !since || e.t > since) };
      }
      case "ch/list": {
        const rows = this.live();
        return {
          status: 200,
          data: Object.entries(this.chs())
            .filter(([, v]) => this.ownChannel(req.origin, v))
            .map(([id, v]) => ({
              id,
              kind: v.kind,
              key: v.key,
              agents: v.agents,
              label: chLabel({ id, kind: v.kind, key: v.key }),
              members: v.agents.map((x) => this.describe(x, rows)),
              messages: this.history(id).length,
            })),
        };
      }
      case "ch/join":
      case "ch/leave":
        return this.joinLeave(req.op, a);
      case "ch/send":
        return this.send(a);
      case "term/send": {
        const agentId = String(a.agentId ?? "");
        const text = String(a.text ?? "");
        if (!agentId || !text.trim())
          return { status: 400, data: { error: "agentId and text required" } };
        if (!this.connectedHere(a.url, agentId))
          return { status: 403, data: { error: "that agent isn't connected to this page" } };
        try {
          await this.bridge.send(agentId, text);
          return { status: 200, data: { ok: true } };
        } catch (e) {
          return { status: 502, data: { error: String((e as Error).message ?? e) } };
        }
      }
      case "tail": {
        const agentId = String(a.agent ?? "");
        if (!this.connectedHere(a.url, agentId))
          return { status: 403, data: { error: "that agent isn't connected to this page" } };
        try {
          return {
            status: 200,
            data: { text: await this.bridge.read(agentId, Number(a.n) || 40) },
          };
        } catch (e) {
          return { status: 502, data: { error: String((e as Error).message ?? e), text: "" } };
        }
      }
      case "revoke":
        return { status: 200, data: { revoked: 0 } };
    }
    return { status: 404, data: { error: `no route ${req.op}` } };
  }

  /** A channel id that belongs to a page on `origin` (all, that origin, or one of its URLs). */
  private pageChannelById(origin: string, id: string): string | null {
    if (id === "all") return id;
    const v = this.chs()[id];
    if (v) return this.ownChannel(origin, v) ? id : null;
    // No stored members yet: still let the page read its own origin channel's history.
    return channelsFor(origin + "/")[1]!.id === id ? id : null;
  }
  private ownChannel(origin: string, v: { kind: Channel["kind"]; key: string }): boolean {
    if (v.kind === "all") return true;
    try {
      return new URL(v.key).origin === origin;
    } catch {
      return false;
    }
  }
  private connectedHere(url: unknown, agentId: string): boolean {
    try {
      return channelsFor(String(url)).some((c) => this.members(c.id).includes(agentId));
    } catch {
      return false;
    }
  }

  private async joinLeave(route: "ch/join" | "ch/leave", a: Record<string, any>): Promise<Res> {
    const c = this.pageChannel(a.url, a.chId);
    if (!c) return { status: 404, data: { error: "unknown channel" } };
    const rows = this.live();
    const byPid = a.pid ? rows.find((r) => r.pid === Number(a.pid)) : null;
    const agentId = String(a.agentId ?? byPid?.agentId ?? "");
    if (!agentId) return { status: 400, data: { error: "agentId required" } };
    const agent = rows.find((r) => r.agentId === agentId);
    if (route === "ch/join" && !agent)
      return { status: 404, data: { error: `agent ${agentId} isn't in your agent-yes console` } };
    const cur = this.members(c.id);
    const next =
      route === "ch/join"
        ? cur.includes(agentId)
          ? cur
          : [...cur, agentId]
        : cur.filter((x) => x !== agentId);
    const changed = next.length !== cur.length;
    this.setMembers(c, next);
    if (route === "ch/join" && a.announce && agent) {
      const mid = newMsgId();
      const envelope = formatEnvelope({
        id: mid,
        from: "you (browser)",
        ch: chLabel(c),
        to: next,
        reply: BRIDGE_REPLY,
        ctx: [],
        src: a.url ? String(a.url) : undefined,
        title: a.title ? String(a.title) : undefined,
        text:
          "You were connected to this page (dragged in from the agent-yes console). " +
          "Messages in this channel now reach you; the page shows your terminal.",
        evalAllowed: false,
      });
      let ok = true;
      try {
        await this.bridge.send(agentId, envelope);
      } catch {
        ok = false;
      }
      this.append(c.id, {
        mid,
        t: this.now(),
        from: { kind: "user", label: "you" },
        text: `Connected ${agent.cli} ${agentId.slice(0, 6)} by drag and drop.`,
        src: a.url ? String(a.url) : undefined,
        to: ok ? [agentId] : [],
      });
    }
    return {
      status: 200,
      data: {
        agentId,
        ok: true,
        changed,
        channel: { ...c, label: chLabel(c) },
        members: next,
      },
    };
  }

  private async send(a: Record<string, any>): Promise<Res> {
    const c = this.pageChannel(a.url, a.chId);
    if (!c || !a.tabId)
      return { status: 400, data: { error: "tabId, url and one of the page's chId required" } };
    const ctx: ExtCtx[] = Array.isArray(a.ctx) ? a.ctx : [];
    const text = String(a.text ?? "");
    if (!text.trim() && !ctx.length) return { status: 400, data: { error: "empty message" } };
    const rows = this.live();
    const targets = this.members(c.id).filter((id) => rows.some((r) => r.agentId === id));
    const mid = newMsgId();
    const envelope = formatEnvelope({
      id: mid,
      from: "you (browser)",
      ch: chLabel(c),
      to: targets,
      reply: BRIDGE_REPLY,
      ctx,
      src: String(a.url),
      title: a.title ? String(a.title) : undefined,
      text,
      // Eval grants need their own channel per grant (docs/ext.md); not in this mode yet.
      evalAllowed: false,
    });
    const results = await Promise.all(
      targets.map((id) =>
        this.bridge.send(id, envelope).then(
          () => true,
          () => false,
        ),
      ),
    );
    const failed = targets.filter((_, i) => !results[i]);
    const entry: ChEntry = {
      mid,
      t: this.now(),
      from: { kind: "user", label: "you" },
      text,
      ...(ctx.length ? { ctx } : {}),
      src: String(a.url),
      to: targets.filter((id) => !failed.includes(id)),
    };
    this.append(c.id, entry);
    return {
      status: 200,
      data: {
        entry,
        failed,
        grants: [],
        ...(a.allowEval ? { note: "eval needs the ay ext hub for now" } : {}),
      },
    };
  }
}
