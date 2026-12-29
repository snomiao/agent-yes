// Hub-less mode in the userscript (docs/ext.md, "Without a hub"). Pages talk to
// the agent-yes.com console tab through this script's own storage: a request is
// one GM value, its answer another. Pages can't read or write either, and no
// postMessage, BroadcastChannel or DOM attribute carries anything.
//
//   page tab    → GM "bridge:req"        { id, at, tabId, origin, op, args }
//   leader tab  → GM "bridge:res:<id>"   { status, data }
//
// One console tab leads (a lease in GM "bridge:lease"); a visible tab takes it
// from a hidden one, since Chrome throttles background tabs.
import {
  GM_addValueChangeListener,
  GM_deleteValue,
  GM_getValue,
  GM_removeValueChangeListener,
  GM_setValue,
  unsafeWindow,
} from "$";
import {
  LEASE_BEAT_MS,
  RateLimiter,
  SeenIds,
  shouldLead,
  validateReq,
  type Lease,
} from "../../ts/ext/bridge.ts";
import {
  BridgeHost,
  type ConsoleBridge,
  type KV,
  type ReplyPath,
} from "../../ts/ext/bridgehost.ts";
import { startReplies } from "./replies";

const K_REQ = "bridge:req";
const K_LEASE = "bridge:lease";
const kRes = (id: string) => `bridge:res:${id}`;
const rid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

const kv: KV = {
  get: <T>(k: string, d: T) => GM_getValue<T>(k, d),
  set: (k, v) => GM_setValue(k, v),
};

/** Is a console tab leading right now (a fresh lease)? */
export function bridgeLive(now = Date.now()): boolean {
  const l = GM_getValue<Lease | null>(K_LEASE, null);
  return !!l && now - l.at < 6_000;
}

/**
 * Send one hub route over the bus; resolves with the hub-shaped answer, or status 0
 * when no console tab answers in time. Re-posts once (the leader drops duplicates)
 * in case two tabs wrote the request key at the same moment.
 */
export function bridgeCall<T>(
  tabId: string,
  route: string,
  body?: unknown,
  timeout = 15_000,
): Promise<{ status: number; data: T }> {
  const [path, query = ""] = route.split("?");
  const args: Record<string, unknown> = Object.fromEntries(new URLSearchParams(query));
  if (body && typeof body === "object") Object.assign(args, body);
  const req = { id: rid(), at: Date.now(), tabId, origin: location.origin, op: path, args };
  return new Promise((resolve) => {
    let done = false;
    const finish = (r: { status: number; data: any }) => {
      if (done) return;
      done = true;
      clearTimeout(t1);
      clearTimeout(t2);
      GM_removeValueChangeListener(lid);
      try {
        GM_deleteValue(kRes(req.id));
      } catch {}
      resolve(r);
    };
    const lid = GM_addValueChangeListener(kRes(req.id), (_k, _o, v) => {
      if (v && typeof v === "object") finish(v as { status: number; data: any });
    });
    const t1 = setTimeout(() => GM_setValue(K_REQ, { ...req, at: Date.now() }), 3_000);
    const t2 = setTimeout(
      () =>
        finish({
          status: 0,
          data: { error: "no agent-yes console tab answered" },
        }),
      timeout,
    );
    GM_setValue(K_REQ, req);
  });
}

/**
 * Run the leader side in an agent-yes.com console tab: hold the lease while this
 * tab should lead, and answer requests through the console's window.__ayBridge.
 */
export function startBridgeLeader(): () => void {
  const consoleBridge = (unsafeWindow as any).__ayBridge as ConsoleBridge | undefined;
  if (!consoleBridge?.agents) return () => {};
  const me = rid();
  // Replies travel over per-channel `ay ch` channels this tab holds open.
  let replies: ReturnType<typeof startReplies> | null = null;
  const path: ReplyPath = {
    replyFor: (c, as) => replies!.path.replyFor(c, as),
    rotate: (c) => replies?.path.rotate?.(c),
    evalFor: (g) => replies!.path.evalFor!(g),
    dropGrant: (g) => replies?.path.dropGrant?.(g),
  };
  const host = new BridgeHost(kv, consoleBridge, Date.now, path);
  replies = startReplies(host);
  const limiter = new RateLimiter();
  const seen = new SeenIds();
  let leading = false;
  const beat = () => {
    const now = Date.now();
    const visible = !document.hidden;
    leading = shouldLead(GM_getValue<Lease | null>(K_LEASE, null), { id: me, visible }, now);
    if (leading) GM_setValue(K_LEASE, { id: me, visible, at: now } satisfies Lease);
  };
  beat();
  const timer = setInterval(beat, LEASE_BEAT_MS);
  document.addEventListener("visibilitychange", beat);
  const lid = GM_addValueChangeListener(K_REQ, async (_k, _o, raw) => {
    if (!leading) return;
    const now = Date.now();
    const req = validateReq(raw, now);
    if (!req || !seen.first(req.id, now)) return;
    const res = limiter.allow(req.tabId, now)
      ? await host.handle(req).catch((e) => ({ status: 500, data: { error: String(e) } }))
      : { status: 429, data: { error: "too many requests from this tab" } };
    GM_setValue(kRes(req.id), res);
  });
  return () => {
    replies?.stop();
    clearInterval(timer);
    document.removeEventListener("visibilitychange", beat);
    GM_removeValueChangeListener(lid);
    const l = GM_getValue<Lease | null>(K_LEASE, null);
    if (l?.id === me) GM_deleteValue(K_LEASE);
  };
}
