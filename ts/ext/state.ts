// In-memory state of the ext hub: connected tabs, sent messages, eval grants and
// pending eval jobs. Pure (clock injected) so the lifecycle is unit-testable;
// ts/ext/hub.ts wires it to HTTP. Everything dies with the hub process — a grant
// is never meant to outlive the session that made it.

export const GRANT_IDLE_MS = 30 * 60 * 1000;
/** A tab that hasn't polled for this long is treated as closed. */
export const TAB_GONE_MS = 60 * 1000;

export type Tab = { tabId: string; url: string; origin: string; title: string; lastSeen: number };

export type Grant = {
  tabId: string;
  agentId: string;
  pid: number | null;
  origin: string;
  createdAt: number;
  renewedAt: number;
  msgIds: string[];
};

export type Job = {
  jobId: string;
  tabId: string;
  agentId: string;
  code: string;
  createdAt: number;
  timeoutMs: number;
  dispatched: boolean;
};

export type JobResult = { ok: boolean; value?: unknown; error?: string; logs?: string[] };

export type LogEntry = {
  at: number;
  kind: "msg" | "eval" | "grant" | "revoke";
  tabId: string;
  agentId?: string;
  detail: string;
  ok?: boolean;
};

export class ExtState {
  tabs = new Map<string, Tab>();
  /** msgId → the tab it came from and every agent it was delivered to. */
  msgs = new Map<string, { tabId: string; agentIds: string[]; at: number }>();
  grants = new Map<string, Grant>();
  jobs = new Map<string, Job>();
  log: LogEntry[] = [];
  private waiters = new Map<string, (r: JobResult) => void>();

  constructor(
    private now: () => number = Date.now,
    private idleMs = GRANT_IDLE_MS,
    private goneMs = TAB_GONE_MS,
  ) {}

  private key(tabId: string, agentId: string) {
    return `${tabId}|${agentId}`;
  }

  private push(e: Omit<LogEntry, "at">) {
    this.log.push({ at: this.now(), ...e });
    if (this.log.length > 500) this.log.splice(0, this.log.length - 500);
  }

  seeTab(tabId: string, url: string, title = ""): Tab {
    let origin = "";
    try {
      origin = new URL(url).origin;
    } catch {}
    const t = { tabId, url, origin, title, lastSeen: this.now() };
    this.tabs.set(tabId, t);
    return t;
  }

  /**
   * Record delivery of a message to one agent (call once per recipient of a
   * broadcast); creates/renews that agent's grant or (no eval) revokes it.
   */
  recordMsg(m: {
    msgId: string;
    tabId: string;
    url: string;
    title?: string;
    agentId: string;
    pid: number | null;
    evalAllowed: boolean;
  }): Grant | null {
    const tab = this.seeTab(m.tabId, m.url, m.title);
    const rec = this.msgs.get(m.msgId) ?? { tabId: m.tabId, agentIds: [], at: this.now() };
    if (!rec.agentIds.includes(m.agentId)) rec.agentIds.push(m.agentId);
    this.msgs.set(m.msgId, rec);
    this.push({ kind: "msg", tabId: m.tabId, agentId: m.agentId, detail: m.msgId });
    const k = this.key(m.tabId, m.agentId);
    if (!m.evalAllowed) {
      if (this.grants.has(k))
        this.revoke({ tabId: m.tabId, agentId: m.agentId }, "sent without eval");
      return null;
    }
    const g = this.grants.get(k);
    if (g && g.origin === tab.origin) {
      g.renewedAt = this.now();
      g.pid = m.pid ?? g.pid;
      g.msgIds.push(m.msgId);
      return g;
    }
    const ng: Grant = {
      tabId: m.tabId,
      agentId: m.agentId,
      pid: m.pid,
      origin: tab.origin,
      createdAt: this.now(),
      renewedAt: this.now(),
      msgIds: [m.msgId],
    };
    this.grants.set(k, ng);
    this.push({ kind: "grant", tabId: m.tabId, agentId: m.agentId, detail: tab.origin });
    return ng;
  }

  expiresAt(g: Grant): number {
    return g.renewedAt + this.idleMs;
  }

  /** Revoke matching grants; fails their queued jobs. Returns how many. */
  revoke(q: { tabId?: string; agentId?: string; msgId?: string }, why: string): number {
    let tabId = q.tabId;
    let agentId = q.agentId;
    let agentIds: string[] | null = agentId ? [agentId] : null;
    if (q.msgId) {
      const m = this.msgs.get(q.msgId);
      if (!m) return 0;
      tabId = m.tabId;
      agentIds = m.agentIds;
    }
    let n = 0;
    for (const [k, g] of this.grants) {
      if ((tabId && g.tabId !== tabId) || (agentIds && !agentIds.includes(g.agentId))) continue;
      this.grants.delete(k);
      n++;
      this.push({ kind: "revoke", tabId: g.tabId, agentId: g.agentId, detail: why });
      for (const j of this.jobs.values())
        if (j.tabId === g.tabId && j.agentId === g.agentId)
          this.finish(j.jobId, { ok: false, error: `grant revoked: ${why}` });
    }
    return n;
  }

  /** Drop expired grants and closed tabs. */
  sweep(): void {
    const t = this.now();
    for (const g of [...this.grants.values()])
      if (t > this.expiresAt(g))
        this.revoke({ tabId: g.tabId, agentId: g.agentId }, "expired (idle)");
    for (const tab of [...this.tabs.values()])
      if (t - tab.lastSeen > this.goneMs) {
        this.revoke({ tabId: tab.tabId }, "tab closed");
        this.tabs.delete(tab.tabId);
      }
    for (const j of [...this.jobs.values()])
      if (t - j.createdAt > j.timeoutMs) this.finish(j.jobId, { ok: false, error: "timeout" });
  }

  /** Resolve `ay ext eval <ref>`: ref is a msg id or a tab id. */
  resolveGrant(
    ref: string,
    caller: { pid: number | null; agentId?: string | null },
  ): { grant: Grant } | { error: string; status: number } {
    let tabId = ref;
    let agentIds: string[] | undefined;
    const m = this.msgs.get(ref);
    if (m) {
      tabId = m.tabId;
      agentIds = m.agentIds;
    }
    const cands = [...this.grants.values()].filter(
      (g) => g.tabId === tabId && (!agentIds || agentIds.includes(g.agentId)),
    );
    if (cands.length === 0) {
      const why = this.log
        .filter((e) => e.kind === "revoke" && e.tabId === tabId)
        .map((e) => e.detail)
        .pop();
      return {
        status: 403,
        error: `no eval grant for ${ref}${why ? ` (revoked: ${why})` : ""} — ask the user to send a message with "allow eval" ticked`,
      };
    }
    // An agent may only use a grant made for itself. A caller with no agent
    // identity is the owner at their own terminal, which is trusted.
    const mine =
      caller.pid == null && !caller.agentId
        ? cands
        : cands.filter(
            (g) =>
              (caller.agentId && g.agentId === caller.agentId) ||
              (caller.pid != null && g.pid === caller.pid),
          );
    if (mine.length === 0)
      return { status: 403, error: `eval grant for ${ref} belongs to another agent` };
    mine.sort((a, b) => b.renewedAt - a.renewedAt);
    const g = mine[0]!;
    const tab = this.tabs.get(g.tabId);
    if (!tab) return { status: 410, error: `tab for ${ref} is gone` };
    if (tab.origin !== g.origin)
      return {
        status: 403,
        error: `tab navigated to ${tab.origin}; the grant was for ${g.origin}`,
      };
    return { grant: g };
  }

  enqueue(g: Grant, jobId: string, code: string, timeoutMs: number): Promise<JobResult> {
    const j: Job = {
      jobId,
      tabId: g.tabId,
      agentId: g.agentId,
      code,
      createdAt: this.now(),
      timeoutMs,
      dispatched: false,
    };
    this.jobs.set(jobId, j);
    g.renewedAt = Math.max(g.renewedAt, this.now() - this.idleMs / 2); // keep alive mid-task, not forever
    return new Promise((res) => this.waiters.set(jobId, res));
  }

  /** Jobs to hand to a polling tab (marks them dispatched). */
  take(tabId: string): Job[] {
    const out: Job[] = [];
    for (const j of this.jobs.values())
      if (j.tabId === tabId && !j.dispatched) {
        j.dispatched = true;
        out.push(j);
      }
    return out;
  }

  finish(jobId: string, r: JobResult): boolean {
    const j = this.jobs.get(jobId);
    if (!j) return false;
    this.jobs.delete(jobId);
    this.push({
      kind: "eval",
      tabId: j.tabId,
      agentId: j.agentId,
      ok: r.ok,
      detail: `${j.code.slice(0, 200)} → ${r.ok ? JSON.stringify(r.value)?.slice(0, 200) : r.error}`,
    });
    this.waiters.get(jobId)?.(r);
    this.waiters.delete(jobId);
    return true;
  }

  grantsFor(tabId: string) {
    return [...this.grants.values()]
      .filter((g) => g.tabId === tabId)
      .map((g) => ({ ...g, expiresAt: this.expiresAt(g) }));
  }

  snapshot() {
    return {
      tabs: [...this.tabs.values()],
      grants: [...this.grants.values()].map((g) => ({ ...g, expiresAt: this.expiresAt(g) })),
      pending: [...this.jobs.values()].map(({ code, ...j }) => ({
        ...j,
        code: code.slice(0, 200),
      })),
      log: this.log.slice(-50),
    };
  }
}
