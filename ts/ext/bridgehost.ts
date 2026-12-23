// Hub-less mode, console side: answers the page console's hub routes from inside
// the agent-yes.com console tab. Agents are reached through the console's own
// connections (window.__ayBridge); channel membership and history live in the
// userscript's storage, shared by every tab of this browser and never by a page.
// Routes answer with the hub's shapes, so the panel doesn't know which it talks to.
// See docs/ext.md ("Without a hub").

import { consentAllows, type BridgeReq, type Consent } from "./bridge.ts";
import { channelsFor, chLabel, type ChEntry, type Channel } from "./chan.ts";
import { formatEnvelope, newMsgId, type ExtCtx } from "./envelope.ts";
import { ExtState, type JobResult } from "./state.ts";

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

/**
 * The eval command for one grant: post the code on that grant's own channel, hold
 * the mesh while the tab runs it, then read the result the console posted back.
 */
export function chEvalCmd(link: string, key: string): string {
  const t = `eval-${key}-${roomTag(link)}`;
  return (
    `ay ch join '${link}' --as ${t} >/dev/null 2>&1; ` +
    `ay ch send ${t} '<js>' && (ay ch sync ${t} --quiet & p=$!; sleep 20; kill $p); ay ch read ${t} | tail -n 3`
  );
}

/**
 * Secrets rotate (an agent leaves, a grant ends) and `ay ch join` refuses a topic
 * already bound to another channel, so each topic names its room too.
 */
const roomTag = (link: string) => /\/([0-9a-z]+)#/i.exec(link)?.[1]?.slice(0, 6) ?? "0";
/** The `ay ch` topic an agent joins to answer into page channel `id` over `link`. */
export const chTopic = (id: string, link = "") => `page-${id}-${roomTag(link)}`;

/**
 * The reply command for a page channel reached over `ay ch` (works with any `ay`
 * that has `ay ch`, 1.30x+): join once, write the answer, then hold the mesh long
 * enough for the console tab to receive it. Nothing stores it in between.
 */
export function chReplyCmd(link: string, id: string, name = "agent"): string {
  const t = chTopic(id, link);
  const n = name.replace(/[^\w .:-]/g, "").slice(0, 40) || "agent";
  return (
    `ay ch join '${link}' --as ${t} --name '${n}' >/dev/null 2>&1; ` +
    `ay ch send ${t} "..." && (ay ch sync ${t} --quiet & p=$!; sleep 15; kill $p)`
  );
}

type Stored = Record<string, { kind: Channel["kind"]; key: string; agents: string[] }>;
type Res = { status: number; data: any };

/** How the leader lets agents answer: a reply command per channel, and a hook when membership drops. */
export type ReplyPath = {
  /** The reply command for `c`, labelled with the agent it goes to. */
  replyFor(c: Channel, as?: string): Promise<string>;
  /** An agent left `c`: forget its reply secret so the old one stops working. */
  rotate?(c: Channel): void;
  /** The eval command for one grant (its own channel); absent → no eval in this mode. */
  evalFor?(g: { tabId: string; agentId: string }): Promise<string>;
  /** A grant ended (revoked, sent without eval, expired): close its channel, drop its secret. */
  dropGrant?(g: { tabId: string; agentId: string }): void;
};

export class BridgeHost {
  constructor(
    private kv: KV,
    private bridge: ConsoleBridge,
    private now: () => number = Date.now,
    private replies: ReplyPath = { replyFor: async () => BRIDGE_REPLY },
  ) {
    this.state = new ExtState(now);
  }
  /** Eval grants, as the hub keeps them: per tab and agent, pinned to the origin, idle-expiring. */
  readonly state: ExtState;

  private grantKeys() {
    return new Set([...this.state.grants.values()].map((g) => `${g.tabId} ${g.agentId}`));
  }
  /** Tell the reply path about grants that disappeared since `before`. */
  private dropped(before: Set<string>) {
    const now = this.grantKeys();
    for (const k of before)
      if (!now.has(k)) {
        const [tabId, agentId] = k.split(" ") as [string, string];
        this.replies.dropGrant?.({ tabId, agentId });
      }
  }
  /** Expire idle grants and gone tabs; call every few seconds. */
  sweep() {
    const before = this.grantKeys();
    this.state.sweep();
    this.dropped(before);
  }
  /**
   * Code an agent posted on its grant channel: run it in the granted tab (as a job
   * that tab's poll picks up) and resolve with the result.
   */
  evalFromChannel(
    tabId: string,
    agentId: string,
    code: string,
    timeoutMs = 30_000,
  ): Promise<JobResult> {
    const r = this.state.resolveGrant(tabId, { pid: null, agentId });
    if (!("grant" in r)) return Promise.resolve({ ok: false, error: r.error });
    return this.state.enqueue(r.grant, `j${newMsgId()}`, code, timeoutMs);
  }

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
  /** Add an entry to a channel's history (also used for replies arriving over `ay ch`). */
  append(id: string, e: ChEntry) {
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
        this.sweep();
        return { status: 200, data: this.state.snapshot() };
      case "poll": {
        const tabId = String(a.tab ?? "");
        if (!tabId || tabId !== req.tabId) return { status: 400, data: { error: "tab required" } };
        this.state.seeTab(tabId, String(a.url ?? ""), a.title ? String(a.title) : "");
        const jobs = this.state.take(tabId);
        return {
          status: 200,
          data: {
            jobs: jobs.map((j) => ({
              jobId: j.jobId,
              agentId: j.agentId,
              code: j.code,
              timeoutMs: j.timeoutMs,
            })),
            grants: this.state.grantsFor(tabId),
            log: this.state.log.filter((e) => e.tabId === tabId).slice(-30),
          },
        };
      }
      case "result": {
        const ok = this.state.finish(String(a.jobId), {
          ok: !!a.ok,
          value: a.value,
          error: a.error ? String(a.error) : undefined,
          logs: Array.isArray(a.logs) ? a.logs.map(String) : undefined,
        });
        return { status: 200, data: { ok } };
      }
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
      case "revoke": {
        // A page revokes only its own tab's grants.
        const before = this.grantKeys();
        const n = this.state.revoke(
          { tabId: req.tabId, agentId: a.agentId ? String(a.agentId) : undefined },
          String(a.why ?? "revoked by user"),
        );
        this.dropped(before);
        return { status: 200, data: { revoked: n } };
      }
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
    if (route === "ch/leave" && changed) this.replies.rotate?.(c);
    if (route === "ch/join" && a.announce && agent) {
      const mid = newMsgId();
      const envelope = formatEnvelope({
        id: mid,
        from: "you (browser)",
        ch: chLabel(c),
        to: next,
        reply: await this.replies.replyFor(c, `${agent.cli} ${agentId.slice(0, 6)}`),
        ctx: [],
        src: a.url ? String(a.url) : undefined,
        title: a.title ? String(a.title) : undefined,
        text:
          "You were connected to this page (dragged in from the agent-yes console). " +
          "Messages in this channel now reach you; answer with the reply command.",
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
    const tabId = String(a.tabId);
    const evalOn = !!a.allowEval && !!this.replies.evalFor;
    // Grant (or, without the box, revoke) before delivery, as the hub does.
    const before = this.grantKeys();
    for (const id of targets)
      this.state.recordMsg({
        msgId: mid,
        tabId,
        url: String(a.url),
        title: a.title ? String(a.title) : undefined,
        agentId: id,
        pid: rows.find((r) => r.agentId === id)?.pid ?? null,
        evalAllowed: evalOn,
      });
    this.dropped(before);
    const envelopeFor = async (id: string) =>
      formatEnvelope({
        id: mid,
        from: "you (browser)",
        ch: chLabel(c),
        to: targets,
        reply: await this.replies.replyFor(
          c,
          `${rows.find((r) => r.agentId === id)?.cli ?? "agent"} ${id.slice(0, 6)}`,
        ),
        ctx,
        src: String(a.url),
        title: a.title ? String(a.title) : undefined,
        text,
        evalAllowed: evalOn,
        // Each agent gets its own grant channel; nobody else can use it.
        evalCmd: evalOn ? await this.replies.evalFor!({ tabId, agentId: id }) : undefined,
      });
    const results = await Promise.all(
      targets.map(async (id) =>
        this.bridge.send(id, await envelopeFor(id)).then(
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
        grants: this.state.grantsFor(tabId),
      },
    };
  }
}
