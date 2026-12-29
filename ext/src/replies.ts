// Hub-less replies (docs/ext.md, "Without a hub"): each page channel with members
// gets its own end-to-end encrypted `ay ch` channel. The leader console tab holds
// it open; agents get its invite in the envelope's reply command, and whatever
// they post lands in the page channel's history. The secret lives only in this
// script's storage (never in a page, a log or the eval log) and is replaced
// whenever an agent leaves the page channel.
import {
  GM_addValueChangeListener,
  GM_deleteValue,
  GM_getValue,
  GM_removeValueChangeListener,
  GM_setValue,
} from "$";
import AyChannel from "../../ts/channels/browser.ts";
import { deriveRoom, formatChannelLink } from "../../ts/channels/link.ts";
import type { Channel } from "../../ts/ext/chan.ts";
import {
  K_CHANNELS,
  chEvalCmd,
  chReplyCmd,
  type BridgeHost,
  type ReplyPath,
} from "../../ts/ext/bridgehost.ts";
import { randomHex } from "../../lab/ui/e2e.js";

const SIGHOST = "s.agent-yes.com";
type Secret = { room: string; s: string };
const kSecret = (id: string) => `bridge:sec:${id}`;
const kSeen = (id: string) => `bridge:seen:${id}`;

async function secretFor(id: string): Promise<Secret> {
  const cur = GM_getValue<Secret | null>(kSecret(id), null);
  if (cur?.room && cur.s) return cur;
  const s = randomHex(32);
  const sec = { room: await deriveRoom(s), s };
  GM_setValue(kSecret(id), sec);
  return sec;
}

/** The reply path the leader hands to BridgeHost, and the channels it keeps open. */
export function startReplies(host: BridgeHost): { path: ReplyPath; stop: () => void } {
  const open = new Map<string, { ch: AyChannel; s: string }>();

  async function ingest(id: string, ch: AyChannel) {
    const seen = GM_getValue<string>(kSeen(id), "");
    const fresh = (await ch.messages()).filter(
      (m) => m.author !== ch.author && !m.deleted && m.text && m.hlc > seen,
    );
    if (!fresh.length) return;
    GM_setValue(kSeen(id), fresh[fresh.length - 1]!.hlc);
    for (const m of fresh)
      host.append(id, {
        mid: m.id.slice(0, 8),
        t: Date.now(),
        from: { kind: "agent", label: m.name || "agent" },
        text: m.text,
        to: [],
      });
  }

  async function ensure(id: string) {
    const sec = await secretFor(id);
    const cur = open.get(id);
    if (cur?.s === sec.s) return;
    cur?.ch.close();
    const ch = new AyChannel({
      room: sec.room,
      s: sec.s,
      sighost: SIGHOST,
      name: "page",
      role: "human",
    });
    open.set(id, { ch, s: sec.s });
    ch.on("message", () => void ingest(id, ch));
    await ch.start().catch(() => {});
    void ingest(id, ch);
  }

  /** Open a channel for every page channel with members; close the rest. */
  function sync() {
    const chs = GM_getValue<Record<string, { agents: string[] }>>(K_CHANNELS, {});
    const want = new Set(
      Object.entries(chs)
        .filter(([, v]) => v.agents?.length)
        .map(([id]) => id),
    );
    for (const [id, o] of open)
      if (!want.has(id)) {
        o.ch.close();
        open.delete(id);
      }
    for (const id of want) void ensure(id);
  }
  sync();
  const lid = GM_addValueChangeListener(K_CHANNELS, () => sync());

  // Eval grants: one channel per (tab, agent). Whatever that agent posts there is
  // code for the granted tab; the result goes back on the same channel.
  const grants = new Map<string, { ch: AyChannel; seen: string; busy: boolean }>();
  const gkey = (g: { tabId: string; agentId: string }) => `${g.tabId}-${g.agentId.slice(0, 12)}`;
  async function openGrant(g: { tabId: string; agentId: string }) {
    const k = gkey(g);
    const sec = await secretFor(`grant:${k}`);
    if (grants.has(k)) return sec;
    const ch = new AyChannel({
      room: sec.room,
      s: sec.s,
      sighost: SIGHOST,
      name: "page",
      role: "human",
    });
    const st = { ch, seen: "", busy: false };
    grants.set(k, st);
    const onMsg = async () => {
      if (st.busy) return;
      st.busy = true;
      try {
        const fresh = (await ch.messages()).filter(
          (m) => m.author !== ch.author && !m.deleted && m.text && m.hlc > st.seen,
        );
        for (const m of fresh) {
          st.seen = m.hlc;
          const r = await host.evalFromChannel(g.tabId, g.agentId, m.text);
          // Results stay on this channel; the page's eval log shows code and outcome.
          await ch.send(JSON.stringify(r).slice(0, 16_000)).catch(() => {});
        }
      } finally {
        st.busy = false;
      }
    };
    ch.on("message", () => void onMsg());
    await ch.start().catch(() => {});
    // Messages already in the replica (from before this tab led) are not replayed.
    st.seen = (await ch.messages()).at(-1)?.hlc ?? "";
    return sec;
  }
  const sweeper = setInterval(() => host.sweep(), 5_000);

  const path: ReplyPath = {
    async evalFor(g) {
      const sec = await openGrant(g);
      return chEvalCmd(formatChannelLink({ sighost: SIGHOST, room: sec.room, s: sec.s }), gkey(g));
    },
    dropGrant(g) {
      const k = gkey(g);
      grants.get(k)?.ch.close();
      grants.delete(k);
      GM_deleteValue(kSecret(`grant:${k}`));
    },
    async replyFor(c: Channel, as?: string) {
      const sec = await secretFor(c.id);
      void ensure(c.id);
      return chReplyCmd(
        formatChannelLink({ sighost: SIGHOST, room: sec.room, s: sec.s }),
        c.id,
        as,
      );
    },
    rotate(c: Channel) {
      GM_deleteValue(kSecret(c.id));
      GM_deleteValue(kSeen(c.id));
      open.get(c.id)?.ch.close();
      open.delete(c.id);
    },
  };
  return {
    path,
    stop: () => {
      clearInterval(sweeper);
      for (const g of grants.values()) g.ch.close();
      grants.clear();
      for (const o of open.values()) o.ch.close();
      open.clear();
      GM_removeValueChangeListener(lid);
    },
  };
}
