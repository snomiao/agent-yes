// ay ext userscript: the in-page ay console. See docs/ext.md.
//
// Every page has three channels — this URL (hash included), this origin, and
// all pages. A message goes to every agent that joined the channel; agents
// reply with `ay ext say <ch>`, and everything lands in the channel history.
import {
  GM_addValueChangeListener,
  GM_getTab,
  GM_getValue,
  GM_openInTab,
  GM_saveTab,
  GM_setValue,
  GM_xmlhttpRequest,
  unsafeWindow,
} from "$";
import { audience } from "../../ts/ext/envelope.ts";
import { grantConsent, isHubVersion, revokeConsent, type Consent } from "../../ts/ext/bridge.ts";
import { K_CONSENT } from "../../ts/ext/bridgehost.ts";
import { bridgeCall, startBridgeLeader } from "./bridge";
import { runJob } from "./runner";
import { nodeToMd, selectionToMd } from "./selection";
import { css } from "./style";
import { trustedHTML } from "./tt";
import { rank } from "../../ts/ext/suggest.ts";
import { RELAY_CLOSED_ASKED_MS, RELAY_BEAT_MS, relayStep } from "../../ts/ext/relay.ts";

declare const __AY_EXT_ORIGIN__: string;
declare const __AY_EXT_BASE__: string;
declare const __AY_EXT_PAGE__: string;
declare const __AY_EXT_RELAY__: string;
// Defined by the dev loader (ts/ext/hub.ts devLoader) in the scope it evals us in.
declare const AY_EXT_DEV: boolean | undefined;
const IS_DEV = typeof AY_EXT_DEV !== "undefined" && AY_EXT_DEV === true;

type Agent = {
  agentId: string;
  pid: number;
  cli: string;
  cwd: string;
  title: string;
  status?: string;
};
type Member = { agentId: string; cli: string; cwd: string; title: string; alive: boolean };
type Chan = {
  id: string;
  kind: "url" | "origin" | "all";
  key: string;
  label: string;
  members: Member[];
  lastAt: number | null;
  lastFrom: "user" | "agent" | null;
};
type Ctx = { src: string; title: string; md: string };
type Entry = {
  mid: string;
  t: number;
  from: { kind: "user" | "agent"; agentId?: string; label: string };
  text: string;
  ctx?: Ctx[];
  src?: string;
  to: string[];
  eval?: boolean;
};
type Grant = {
  tabId: string;
  agentId: string;
  origin: string;
  expiresAt: number;
  msgIds: string[];
};
type LogEntry = { at: number; kind: string; agentId?: string; detail: string; ok?: boolean };

/** A dev build stamps this in the shared storage on every page load. */
const DEV_FRESH_MS = 10 * 60_000;
const devActive = () => Date.now() - GM_getValue<number>("devActiveAt", 0) < DEV_FRESH_MS;
/** Prod standing down for dev leaves this on <html>, so the dev build's ext page can say so. */
const prodStandby = () => (document.documentElement.dataset.ayExtProd = "standby");
/** Set by the dev loader on <html> before it fetches the build (no shared storage needed). */
const devPresent = () => document.documentElement.dataset.ayExtDev === "1";

/**
 * The hub's base URL, e.g. https://host/agent-yes-ext (no trailing slash). The
 * setting holds the whole URL; older installs stored only the origin.
 */
const HUB = () => {
  const hub = GM_getValue<string>("hub", "");
  if (hub) return hub.replace(/\/+$/, "");
  const origin = GM_getValue<string>("origin", "") || __AY_EXT_ORIGIN__;
  return `${origin.replace(/\/+$/, "")}${__AY_EXT_BASE__}`;
};

// A hub set in the settings brings its own console; the default is the build's.
const relayUrl = () => new URL(GM_getValue<string>("hub", "") ? `${HUB()}/w/` : __AY_EXT_RELAY__);
const isRelay = () => {
  const u = relayUrl();
  return (
    location.origin === u.origin &&
    [u.pathname, `${u.pathname}index.html`].includes(location.pathname)
  );
};
const relayBeat = () => GM_setValue("relayBeat", Date.now());
// A console tab says it's open at once, and again whenever a page asks. Not in start(),
// which waits on a timer: Chrome can run a hidden tab's timers minutes late.
if (isRelay()) {
  relayBeat();
  GM_addValueChangeListener("relayPing", relayBeat);
  window.addEventListener("pagehide", () => GM_setValue("relayClosed", Date.now()));
  window.addEventListener("pageshow", (e) => e.persisted && relayBeat());
}

function start() {
  const API = () => `${HUB()}/api/ext`;
  const token = () => GM_getValue<string>("token", "");
  const IS_LANDING = !!document.querySelector('meta[name="ay-ext-landing"]');
  const KIND_NAME = { url: "Page", origin: "Site", all: "All" } as const;

  // ---------- http ---------------------------------------------------------------

  /**
   * Hub-less mode (docs/ext.md, "Without a hub"): no hub answered, so this browser's
   * agent-yes.com console tab serves the routes instead, over the script's storage.
   */
  const BRIDGE_TOKEN = "bridge";
  const usingBridge = () => token() === BRIDGE_TOKEN;
  const isOfficialPage = () => location.href.startsWith(`${__AY_EXT_PAGE__}/`);

  function call<T = any>(
    route: string,
    body?: unknown,
    timeout = 15_000,
  ): Promise<{ status: number; data: T }> {
    if (route === "pair") return hubCall<T>(route, body, timeout);
    if (usingBridge() || (!GM_getValue<string>("hub", "") && Date.now() < hubDownUntil))
      return bridgeCall<T>(tabId || "tab0000", route, body, timeout);
    return hubCall<T>(route, body, timeout).then((r) => {
      // The hub went away (and none is pinned in the settings): use the console. A
      // proxy in front of a stopped hub (tailscale serve, Portless) answers 502-504.
      const down = r.status === 0 || r.status === 502 || r.status === 503 || r.status === 504;
      if (!down || GM_getValue<string>("hub", "")) return r;
      hubDownUntil = Date.now() + 30_000;
      return bridgeCall<T>(tabId || "tab0000", route, body, timeout);
    });
  }
  let hubDownUntil = 0;
  /** Nothing is paired yet and no hub answered: the pair button allows this site instead. */
  let noHub = false;

  /**
   * Another program can hold the hub's port and answer for it. Ask who it is, without
   * the token, before sending anything; a server that isn't a hub counts as no hub.
   */
  let hubSeen = { api: "", at: 0 };
  let hubProbe: { api: string; ok: Promise<boolean> } | null = null;
  function hubAnswers(): Promise<boolean> {
    const api = API();
    if (hubSeen.api === api && Date.now() - hubSeen.at < 30_000) return Promise.resolve(true);
    if (hubProbe?.api === api) return hubProbe.ok;
    const ok = hubRequest("version", undefined, 5_000, false).then((r) => {
      const is = isHubVersion(r.status, r.data);
      if (is) hubSeen = { api, at: Date.now() };
      hubProbe = null;
      return is;
    });
    hubProbe = { api, ok };
    return ok;
  }

  async function hubCall<T = any>(
    route: string,
    body?: unknown,
    timeout = 15_000,
  ): Promise<{ status: number; data: T }> {
    if (!(await hubAnswers())) return { status: 0, data: { error: "no ay hub answered" } as any };
    return hubRequest<T>(route, body, timeout);
  }

  function hubRequest<T = any>(
    route: string,
    body: unknown,
    timeout: number,
    withToken = true,
  ): Promise<{ status: number; data: T }> {
    return new Promise((resolve) => {
      GM_xmlhttpRequest({
        method: body === undefined ? "GET" : "POST",
        url: `${API()}/${route}`,
        headers: {
          "content-type": "application/json",
          ...(withToken ? { "x-ay-ext-token": token() } : {}),
          ...(route === "pair" ? { "x-ay-ext-pair": "1" } : {}),
        },
        data: body === undefined ? undefined : JSON.stringify(body),
        timeout,
        onload: (r) => {
          let data: any = {};
          try {
            data = JSON.parse(r.responseText);
          } catch {}
          resolve({ status: r.status, data });
        },
        onerror: () => resolve({ status: 0, data: { error: "hub unreachable" } as any }),
        ontimeout: () => resolve({ status: 0, data: { error: "timeout" } as any }),
      });
    });
  }

  /**
   * Pair with the hub; when none answers (and none is set in the settings), use the
   * agent-yes.com console instead. That needs this site's consent, given only by a
   * real click or on the official ext page — never by a page asking on its own.
   */
  async function pair(trusted = false): Promise<boolean> {
    const r = await hubCall<{ token?: string }>("pair", {});
    if (r.status === 200 && r.data.token) {
      GM_setValue("token", r.data.token);
      return true;
    }
    const down = r.status === 0 || r.status === 502 || r.status === 503 || r.status === 504;
    if (down && !GM_getValue<string>("hub", "") && (trusted || isOfficialPage())) {
      GM_setValue(K_CONSENT, grantConsent(GM_getValue(K_CONSENT, {}), location.origin, Date.now()));
      GM_setValue("token", BRIDGE_TOKEN);
      return true;
    }
    return false;
  }

  // ---------- tab identity (survives same-tab navigation) -----------------------

  let tabId = "";
  let tabWantsPoll = false;
  const tabReady = new Promise<void>((res) => {
    try {
      GM_getTab((t: any) => {
        if (!t.ayTabId)
          t.ayTabId =
            Math.random().toString(16).slice(2, 10) + Math.random().toString(16).slice(2, 6);
        tabId = t.ayTabId;
        tabWantsPoll = !!t.ayPoll;
        GM_saveTab(t);
        res();
      });
    } catch {
      tabId = Math.random().toString(16).slice(2, 14);
      res();
    }
  });
  function setTabPoll(on: boolean) {
    tabWantsPoll = on;
    try {
      GM_getTab((t: any) => {
        t.ayPoll = on;
        GM_saveTab(t);
      });
    } catch {}
  }

  // ---------- DOM ----------------------------------------------------------------

  // One console per page. Dev beats prod (prod never starts when the dev loader's
  // marker or a dev console is present — see boot below); within a build the
  // newest instance takes over and the old one retires. The DOM is the only thing
  // two userscripts reliably share.
  const existing = [...document.querySelectorAll<HTMLElement>("ay-ext-root")];
  if (!IS_DEV && (devPresent() || existing.some((e) => e.dataset.build === "dev"))) return;
  for (const e of existing) e.remove();

  const host = document.createElement("ay-ext-root");
  host.dataset.build = IS_DEV ? "dev" : "prod";
  host.style.cssText = "all:initial;position:fixed;z-index:2147483647;inset:auto 0 0 auto;";
  const root = host.attachShadow({ mode: "closed" });
  // Only the user drives the panel. A page can't reach into the closed root, but it
  // can fire synthetic events at it (a focused field, the host): drop every one, so
  // no page can tick "allow eval", press Send or connect an agent on its own.
  for (const type of [
    "click",
    "dblclick",
    "auxclick",
    "contextmenu",
    "input",
    "beforeinput",
    "change",
    "submit",
    "keydown",
    "keyup",
    "keypress",
    "pointerdown",
    "pointerup",
    "mousedown",
    "mouseup",
    "paste",
    "dragover",
    "drop",
  ])
    root.addEventListener(
      type,
      (e) => {
        if (e.isTrusted) return;
        e.stopImmediatePropagation();
        e.preventDefault();
      },
      true,
    );
  /** The [+] menu's candidates → their join action (Enter picks the first). */
  const picks = new WeakMap<Element, () => Promise<void>>();
  root.innerHTML = trustedHTML(`<style>${css}</style>
  <button class="fab${IS_DEV ? " dev" : ""}" title="ay console${IS_DEV ? " (dev build)" : ""} (Alt+A)">ay<span class="dot"></span><span class="unread"></span>${IS_DEV ? '<span class="devtag">dev</span>' : ""}</button>
  <div class="drop" hidden><div class="dropcard"><div class="dropic">⇣</div><b data-k="droptitle">Drop to connect this agent to this page</b><div class="mut sm" data-k="dropsub"></div></div></div>
  <section class="panel" hidden>
    <header title="Drag to move · double-click to reset">
      ${IS_DEV ? '<span class="pill dev">dev</span>' : ""}
      <span class="pill" data-k="conn">…</span>
      <span class="grow"></span>
      <button class="icon" data-k="gear" title="Settings">⚙</button>
      <button class="icon" data-k="close" title="Close (Esc)">✕</button>
    </header>
    <div class="settings" hidden>
      <label>Hub <input data-k="origin" placeholder="https://host/agent-yes/"></label>
      <div class="row"><button data-k="save">Save</button><button data-k="unpair" class="ghost">Unpair</button><button data-k="pairbtn" class="ghost">Pair</button></div>
      <label class="chk"><input type="checkbox" data-k="keepw"> keep the agent-yes console open in a background tab</label>
      <div class="sites"><b class="sm">Sites allowed to use your agent-yes console's agents</b><div data-k="sites"></div></div>
    <p class="mut">Hotkey Alt+A. Unpair forgets the token in this browser.</p>
    </div>
    <div class="unpaired" hidden>
      <p data-k="unpairedmsg">Not paired with the ay hub.</p>
      <div class="row"><button data-k="pair">Pair now</button><a data-k="landing" target="_blank">Open ext page</a></div>
      <p class="mut" data-k="pairerr"></p>
    </div>
    <div class="main">
      <nav class="chs" data-k="chs"></nav>
      <div class="chkey mut sm" data-k="chkey"></div>
      <div class="grant" hidden>
        <span>⚡ eval in this tab: <b data-k="gagents"></b> · <span data-k="gexp"></span></span>
        <button class="ghost sm" data-k="revoke">Revoke</button>
      </div>
      <nav class="tabs" data-k="tabs"></nav>
      <div class="addmenu" data-k="addmenu" hidden>
        <input data-k="addq" placeholder="Find an agent… (best matches for this page first)">
        <div class="addlist" data-k="addlist"></div>
      </div>
      <div data-p="chat">
        <div class="hist" data-k="hist"></div>
        <div class="ctxs"></div>
        <div class="row"><button class="ghost sm" data-k="addsel" title="Add the current page selection">+ selection</button><span class="mut sm" data-k="selhint"></span></div>
        <div class="composer">
          <div class="avatars" data-k="avatars"></div>
          <textarea data-k="text" rows="2" placeholder="Message the channel… (⌘/Ctrl+Enter)"></textarea>
        </div>
        <div class="row">
          <label class="chk"><input type="checkbox" data-k="eval"> allow eval in this tab</label>
          <span class="grow"></span>
          <button data-k="send">Send</button>
        </div>
      </div>
      <div class="out log" data-p="log" hidden></div>
      <div data-p="term" hidden>
        <pre class="out term" data-k="term"></pre>
        <form class="termin" data-k="termform"><input data-k="termin" autocomplete="off" placeholder="Type into this agent's terminal… (Enter)"><button class="sm">Send</button></form>
      </div>
      <p class="status" data-k="status"></p>
    </div>
  </section>`);

  const $ = <T extends Element = HTMLElement>(k: string) =>
    root.querySelector(`[data-k="${k}"]`) as unknown as T;
  const fab = root.querySelector(".fab") as HTMLButtonElement;
  const panel = root.querySelector(".panel") as HTMLElement;
  const ctxBox = root.querySelector(".ctxs") as HTMLElement;
  const grantBox = root.querySelector(".grant") as HTMLElement;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  };

  /**
   * Stop this instance completely: timers, listeners, observer, poll loop and its
   * DOM. Runs when a newer console replaced ours, or (prod) when dev showed up.
   */
  let retired = false;
  const timers: number[] = [];
  const offs: (() => void)[] = [];
  function retire() {
    if (retired) return;
    retired = true;
    tabWantsPoll = false;
    clearInterval(openTimer);
    for (const t of timers) clearInterval(t);
    for (const off of offs) off();
    host.remove();
  }
  const every = (fn: () => void, ms: number) =>
    timers.push(window.setInterval(() => !retired && fn(), ms));
  function listen(target: EventTarget, type: string, fn: (e: any) => void, capture = false) {
    target.addEventListener(type, fn, capture);
    offs.push(() => target.removeEventListener(type, fn, capture));
  }
  const mo = new MutationObserver(() => {
    const devTookOver =
      !IS_DEV && (devPresent() || !!document.querySelector('ay-ext-root[data-build="dev"]'));
    if (devTookOver) prodStandby();
    if (!host.isConnected || devTookOver) retire();
  });
  mo.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-ay-ext-dev"],
  });
  offs.push(() => mo.disconnect());

  // Keep page hotkeys (GitHub "s", YouTube "k", …) from seeing our typing.
  for (const ev of ["keydown", "keyup", "keypress"])
    host.addEventListener(ev, (e) => e.stopPropagation());

  // ---------- state ----------------------------------------------------------------

  let agents: Agent[] = [];
  let chans: Chan[] = [];
  let active: Chan["kind"] = GM_getValue<Chan["kind"]>("chKind", "url");
  let hist: Entry[] = [];
  let histFor = "";
  let ctxs: Ctx[] = [];
  let grants: Grant[] = [];
  let evalLog: LogEntry[] = [];
  let lastRange: Range | null = null;
  /** "chat", "log", or the agent id whose terminal tab is open. */
  let tab = "chat";

  const originKey = `evalAllowed:${location.origin}`;
  $<HTMLInputElement>("eval").checked = GM_getValue<boolean>(originKey, false);
  $<HTMLAnchorElement>("landing").href = GM_getValue<string>("hub", "")
    ? `${HUB()}/ext/`
    : `${__AY_EXT_PAGE__}/`;

  const cur = () => chans.find((c) => c.kind === active);
  const seenKey = (id: string) => `seen:${id}`;
  const unread = (c: Chan) =>
    c.lastFrom === "agent" && (c.lastAt ?? 0) > GM_getValue<number>(seenKey(c.id), 0);
  const agentName = (id: string) => {
    const a = agents.find((x) => x.agentId === id) ?? cur()?.members.find((m) => m.agentId === id);
    return a ? `${a.cli} ${id.slice(0, 6)}` : id.slice(0, 6);
  };
  /** "repo/branch" for …/repo/tree/branch worktrees, else the last two folders. */
  const dirOf = (cwd: string) => {
    const p = cwd.split("/").filter(Boolean);
    const t = p.lastIndexOf("tree");
    return t > 0 && t === p.length - 2 ? `${p[t - 1]}/${p[t + 1]}` : p.slice(-2).join("/");
  };

  listen(document, "selectionchange", () => {
    const s = window.getSelection();
    if (!s || s.isCollapsed || s.rangeCount === 0) return;
    const r = s.getRangeAt(0);
    if (host.contains(r.commonAncestorContainer)) return;
    lastRange = r.cloneRange();
    const t = s.toString().trim();
    $("selhint").textContent = `${t.slice(0, 40)}${t.length > 40 ? "…" : ""}`;
  });

  function status(msg: string, kind: "" | "ok" | "err" = "") {
    const e = $("status");
    e.textContent = msg;
    e.className = `status ${kind}`;
  }

  function captureSelection(): boolean {
    let md: string | null = null;
    const s = window.getSelection();
    if (s && !s.isCollapsed && !host.contains(s.anchorNode)) md = selectionToMd(s);
    if (!md && lastRange) {
      const range = lastRange;
      const sel = {
        isCollapsed: false,
        rangeCount: 1,
        getRangeAt: () => range,
        toString: () => range.toString(),
      } as unknown as Selection;
      md = selectionToMd(sel);
    }
    if (!md) return false;
    if (!ctxs.some((c) => c.md === md))
      ctxs.push({ src: location.href, title: document.title, md });
    lastRange = null;
    $("selhint").textContent = "";
    renderCtxs();
    return true;
  }

  function renderCtxs() {
    ctxBox.replaceChildren();
    ctxs.forEach((c, i) => {
      const d = el("div", "ctx");
      const x = el("button", "icon sm", "✕");
      x.title = "Remove";
      x.onclick = () => {
        ctxs.splice(i, 1);
        renderCtxs();
      };
      d.append(
        x,
        el("div", "ctxmd", c.md.length > 220 ? `${c.md.slice(0, 220)}…` : c.md),
        el("div", "mut sm", `${c.md.length} chars · Markdown`),
      );
      ctxBox.append(d);
    });
  }

  // ---------- channels ----------------------------------------------------------------

  let chansSig = "";
  function renderChans() {
    // Polled every few seconds: rebuild only on change, or an open <select> closes under the user.
    const sig = JSON.stringify([
      active,
      chans.map((c) => [c.id, c.members.map((m) => [m.agentId, m.alive]), unread(c)]),
      agents.map((a) => a.agentId),
    ]);
    if (sig === chansSig) return;
    chansSig = sig;
    const nav = $("chs");
    nav.replaceChildren();
    for (const c of chans) {
      const b = el("button", c.kind === active ? "on" : "");
      b.append(el("span", "", KIND_NAME[c.kind]), el("span", "n", String(c.members.length)));
      if (unread(c) && c.kind !== active) b.append(el("span", "udot"));
      b.title = `${c.label}\n${c.members.length} agent(s) listening`;
      b.onclick = () => {
        chansSig = "";
        active = c.kind;
        GM_setValue("chKind", active);
        renderChans();
        void loadHistory(true);
      };
      nav.append(b);
    }
    const c = cur();
    $("chkey").textContent = c
      ? c.kind === "all"
        ? "every page · all agents in this channel"
        : c.key
      : "";
    renderTabs();
    renderAvatars();
    fab.classList.toggle("has-unread", chans.some(unread));
  }

  const AVATAR_MAX = 5;
  function avatarColor(id: string) {
    let h = 0;
    for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return `hsl(${h % 360} 55% 45%)`;
  }
  /** Every agent connected to this page (any of its three channels), stacked. */
  function renderAvatars() {
    const box = $("avatars");
    box.replaceChildren();
    const where = new Map<string, { m: Member; kinds: Chan["kind"][] }>();
    for (const c of chans)
      for (const m of c.members) {
        const w = where.get(m.agentId) ?? { m, kinds: [] };
        w.kinds.push(c.kind);
        where.set(m.agentId, w);
      }
    const all = [...where.values()].sort(
      (a, b) => Number(b.kinds.includes(active)) - Number(a.kinds.includes(active)),
    );
    box.hidden = all.length === 0;
    for (const { m, kinds } of all.slice(0, AVATAR_MAX)) {
      const a = el(
        "span",
        `av${kinds.includes(active) ? "" : " off"}${m.alive ? "" : " dead"}`,
        m.agentId.slice(0, 2),
      );
      a.style.background = avatarColor(m.agentId);
      a.title = `${m.cli} ${m.agentId}${kinds.includes(active) ? " — receives this message" : ""}\n${m.cwd}\nin: ${kinds.map((k) => KIND_NAME[k]).join(", ")}`;
      box.append(a);
    }
    if (all.length > AVATAR_MAX) {
      const more = el("span", "av more", `+${all.length - AVATAR_MAX}`);
      more.title = all
        .slice(AVATAR_MAX)
        .map(({ m }) => `${m.cli} ${m.agentId}`)
        .join("\n");
      box.append(more);
    }
    const n = all.filter((w) => w.kinds.includes(active)).length;
    box.append(
      el(
        "span",
        "avn mut sm",
        n ? `→ ${n} listening in ${KIND_NAME[active]}` : `nobody in ${KIND_NAME[active]}`,
      ),
    );
  }

  // ---------- tabs: Chat · Eval log · one terminal per connected agent · [+] ----------

  const isAgentTab = () => tab !== "chat" && tab !== "log";
  let tabsSig = "";
  function renderTabs() {
    const c = cur();
    const members = c?.members ?? [];
    if (isAgentTab() && !members.some((m) => m.agentId === tab)) tab = "chat";
    for (const p of root.querySelectorAll<HTMLElement>("[data-p]"))
      p.hidden = p.dataset.p !== (isAgentTab() ? "term" : tab);
    const sig = JSON.stringify([tab, c?.id, members.map((m) => [m.agentId, m.alive])]);
    if (sig === tabsSig) return;
    tabsSig = sig;
    const nav = $("tabs");
    nav.replaceChildren();
    const mk = (id: string, label: string, cls = "") => {
      const b = el("button", `${cls}${tab === id ? " on" : ""}`);
      b.dataset.t = id;
      b.append(el("span", "", label));
      b.onclick = () => selectTab(id);
      nav.append(b);
      return b;
    };
    mk("chat", "Chat");
    mk("log", "Eval log");
    for (const m of members) {
      const b = mk(
        m.agentId,
        `${dirOf(m.cwd) || m.agentId.slice(0, 6)} · ${m.cli}`,
        `agent${m.alive ? "" : " dead"}`,
      );
      const dot = el("i", "adot");
      dot.style.background = avatarColor(m.agentId);
      b.prepend(dot);
      b.title = `${m.cli} ${m.agentId}\n${m.cwd}\n${m.title}\nTerminal output · ✕ disconnects it from ${KIND_NAME[c!.kind]}`;
      const x = el("span", "x", "✕");
      x.title = `Disconnect from ${KIND_NAME[c!.kind]}`;
      x.onclick = (e) => {
        e.stopPropagation();
        void memberOp("ch/leave", m.agentId);
      };
      b.append(x);
    }
    const plus = el("button", "plus", "+");
    plus.title = "Connect an agent to this channel";
    plus.onclick = () => toggleAddMenu();
    nav.append(plus);
  }

  function selectTab(id: string) {
    tab = id;
    tabsSig = "";
    renderTabs();
    if (id === "log") renderLog();
    if (isAgentTab()) {
      GM_setValue("did_watch", true);
      $("term").textContent = "…";
      void refreshTerm();
    }
  }

  $("termform").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $<HTMLInputElement>("termin");
    const text = input.value;
    if (!isAgentTab() || !text.trim()) return;
    input.disabled = true;
    const r = await call<{ error?: string }>("term/send", {
      agentId: tab,
      url: location.href,
      text,
    });
    input.disabled = false;
    input.focus();
    if (r.status !== 200)
      return status(`Couldn't type into ${agentName(tab)}: ${r.data.error ?? r.status}`, "err");
    input.value = "";
    status(`Typed into ${agentName(tab)}.`, "ok");
    setTimeout(() => void refreshTerm(), 600);
  });

  const addMenu = () => $("addmenu");
  function toggleAddMenu(show = addMenu().hidden) {
    addMenu().hidden = !show;
    if (!show) return;
    $<HTMLInputElement>("addq").value = "";
    renderAddMenu();
    $<HTMLInputElement>("addq").focus();
    void loadAgents().then(renderAddMenu);
  }
  function renderAddMenu() {
    const list = $("addlist");
    list.replaceChildren();
    const taken = new Set(cur()?.members.map((m) => m.agentId) ?? []);
    const q = $<HTMLInputElement>("addq").value;
    const ranked = rank(
      agents.filter((a) => !taken.has(a.agentId)),
      { title: document.title, url: location.href },
      q,
    );
    if (!ranked.length)
      list.append(
        el("p", "mut sm", agents.length ? "No matching agents." : "No other agents running."),
      );
    ranked.slice(0, 60).forEach(({ agent: a, score }, i) => {
      const b = el("button", "cand");
      const dot = el("i", "adot");
      dot.style.background = avatarColor(a.agentId);
      b.append(
        dot,
        el("b", "", dirOf(a.cwd) || a.agentId.slice(0, 6)),
        el("span", "mut", ` ${a.cli} · ${a.agentId.slice(0, 6)}`),
      );
      if (!q && score > 0 && i < 3) b.append(el("span", "sug", "suggested"));
      const t = a.title.replace(/^[^\p{L}\p{N}]+/u, "");
      if (t) b.append(el("div", "ct mut sm", t));
      b.title = `${a.cli} ${a.agentId}\n${a.cwd}\n${a.title}`;
      const pick = async () => {
        toggleAddMenu(false);
        await memberOp("ch/join", a.agentId);
      };
      b.onclick = pick;
      picks.set(b, pick);
      list.append(b);
    });
  }
  $("addq").addEventListener("input", renderAddMenu);
  $("addq").addEventListener("keydown", (e) => {
    const first = root.querySelector(".addlist .cand") as HTMLElement | null;
    if (e.key === "Enter" && first) void picks.get(first)?.();
    if (e.key === "Escape") {
      e.stopPropagation();
      toggleAddMenu(false);
    }
  });
  root.addEventListener("pointerdown", (e) => {
    const t = e.target as Element;
    if (!addMenu().hidden && !t.closest?.(".addmenu, .tabs .plus")) toggleAddMenu(false);
  });

  async function memberOp(route: "ch/join" | "ch/leave", agentId: string) {
    const c = cur();
    if (!c) return;
    const pid = agents.find((a) => a.agentId === agentId)?.pid;
    const r = await call(route, { url: location.href, chId: c.id, agentId, pid });
    if (r.status !== 200)
      return status(
        `${route === "ch/join" ? "Join" : "Leave"} failed: ${r.data.error ?? r.status}`,
        "err",
      );
    if (route === "ch/join") GM_setValue("did_connect", true);
    status(
      `${agentName(agentId)} ${route === "ch/join" ? "joined" : "left"} ${KIND_NAME[c.kind]}.`,
      "ok",
    );
    await loadChans();
  }

  async function loadAgents() {
    const r = await call<Agent[]>("agents");
    if (r.status === 401) return showPaired(false);
    if (r.status !== 200) return setConn(false, (r.data as any)?.error);
    setConn(true);
    agents = r.data;
  }

  async function loadChans() {
    const r = await call<Chan[]>(`ch?url=${encodeURIComponent(location.href)}`);
    if (r.status === 401) return showPaired(false);
    if (r.status !== 200) return setConn(false, (r.data as any)?.error);
    setConn(true);
    chans = r.data;
    renderChans();
  }

  function renderEntry(e: Entry): HTMLElement {
    const d = el("div", `m ${e.from.kind}`);
    const h = el("div", "mh");
    h.append(
      el(
        "b",
        "",
        e.from.kind === "user" || !e.from.agentId ? e.from.label : agentName(e.from.agentId),
      ),
    );
    h.append(
      el(
        "span",
        "mut",
        ` · ${new Date(e.t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`,
      ),
    );
    const to = el("span", "to", ` → ${audience(e.to)}`);
    to.title = e.to.length ? e.to.map(agentName).join("\n") : "nobody was listening";
    h.append(to);
    if (e.eval) h.append(el("span", "ev", " ⚡"));
    d.append(h);
    if (e.text) d.append(el("div", "mt", e.text));
    for (const c of e.ctx ?? []) {
      const det = el("details");
      det.append(
        el("summary", "mut sm", `📎 selection · ${c.md.length} chars`),
        el("pre", "ctxmd", c.md),
      );
      d.append(det);
    }
    return d;
  }

  async function loadHistory(reset = false) {
    const c = cur();
    if (!c) return;
    if (reset || histFor !== c.id) {
      hist = [];
      histFor = c.id;
      $("hist").replaceChildren();
    }
    const since = hist.length ? hist[hist.length - 1]!.t : 0;
    const r = await call<Entry[]>(`ch/history?id=${c.id}&since=${since}`);
    if (r.status !== 200 || histFor !== c.id) return;
    const box = $("hist");
    if (!hist.length && !r.data.length) {
      box.replaceChildren();
      box.append(
        el(
          "p",
          "mut sm empty",
          c.members.length
            ? "No messages yet."
            : "No messages yet. Add an agent above so someone is listening.",
        ),
      );
    }
    if (r.data.length) box.querySelector(".empty")?.remove();
    const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 12;
    for (const e of r.data) {
      if (hist.some((x) => x.mid === e.mid)) continue;
      hist.push(e);
      box.append(renderEntry(e));
    }
    if (r.data.length && (atBottom || reset)) box.scrollTop = box.scrollHeight;
    if (hist.length) GM_setValue(seenKey(c.id), hist[hist.length - 1]!.t);
    c.lastAt = hist[hist.length - 1]?.t ?? c.lastAt;
    fab.classList.toggle("has-unread", chans.some(unread));
  }

  // ---------- connection / grants / log ----------------------------------------------

  function setConn(ok: boolean, why?: string) {
    const p = $("conn");
    p.textContent = ok ? "connected" : why || "offline";
    p.className = `pill ${ok ? "ok" : "bad"}`;
  }

  function showPaired(paired: boolean) {
    (root.querySelector(".unpaired") as HTMLElement).hidden = paired;
    // Through the console (chosen, or because the hub stopped answering): ask for this site.
    const viaConsole = usingBridge() || noHub || Date.now() < hubDownUntil;
    $("unpairedmsg").textContent = viaConsole
      ? "This site can't use the agents in your agent-yes console yet."
      : "Not paired with the ay hub.";
    $("pair").textContent = viaConsole ? "Allow this site" : "Pair now";
    (root.querySelector(".main") as HTMLElement).hidden = !paired;
    if (!paired) {
      setConn(false, "unpaired");
      grants = [];
      renderGrant();
    }
  }

  function renderGrant() {
    fab.classList.toggle("live", grants.length > 0);
    grantBox.hidden = grants.length === 0;
    if (!grants.length) return;
    $("gagents").textContent = audience(grants.map((g) => g.agentId));
    $("gagents").title = grants.map((g) => agentName(g.agentId)).join("\n");
    const m = Math.max(
      0,
      Math.round((Math.max(...grants.map((g) => g.expiresAt)) - Date.now()) / 60000),
    );
    $("gexp").textContent = m >= 1 ? `expires in ${m}m` : "expires in <1m";
  }

  function renderLog() {
    const box = root.querySelector('[data-p="log"]') as HTMLElement;
    const rows = evalLog
      .filter((e) => e.kind !== "msg")
      .slice()
      .reverse();
    box.replaceChildren();
    if (!rows.length) box.append(el("p", "mut", "No eval activity in this tab yet."));
    for (const e of rows)
      box.append(
        el(
          "div",
          `le ${e.kind} ${e.ok === false ? "bad" : ""}`,
          `${new Date(e.at).toLocaleTimeString()} ${e.kind}${e.agentId ? ` ${e.agentId.slice(0, 6)}` : ""}: ${e.detail}`,
        ),
      );
  }

  // ---------- terminal (agent output) --------------------------------------------------

  async function refreshTerm() {
    const agentId = isAgentTab() ? tab : "";
    if (!agentId || panel.hidden) return;
    const r = await call<{ text: string }>(`tail?agent=${agentId}&n=40`);
    if (r.status !== 200) return;
    const pre = $("term");
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8;
    pre.textContent = r.data.text.replace(/\s+$/, "") || "(no output yet)";
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  }

  // ---------- poll loop (eval jobs) ---------------------------------------------------

  let polling = false;
  let flashTimer = 0;
  async function pollLoop() {
    if (polling) return;
    polling = true;
    let fails = 0;
    while (tabWantsPoll && token() && !retired) {
      const q = new URLSearchParams({ tab: tabId, url: location.href, title: document.title });
      const r = await call<{
        jobs: { jobId: string; code: string; timeoutMs: number }[];
        grants: Grant[];
        log: LogEntry[];
      }>(`poll?${q}`, undefined, 30_000);
      if (r.status !== 200) {
        if (r.status === 401) break;
        fails++;
        await new Promise((res) => setTimeout(res, Math.min(30_000, 1000 * 2 ** fails)));
        continue;
      }
      fails = 0;
      grants = r.data.grants;
      evalLog = r.data.log;
      renderGrant();
      renderLog();
      for (const j of r.data.jobs) {
        fab.classList.add("flash");
        clearTimeout(flashTimer);
        flashTimer = window.setTimeout(() => fab.classList.remove("flash"), 1200);
        const res = await runJob(j.code, j.timeoutMs);
        await call("result", { jobId: j.jobId, ...res });
      }
      if (grants.length === 0 && r.data.jobs.length === 0) {
        setTabPoll(false);
        break;
      }
      // The console bridge answers at once (no long-poll): pace it.
      if (usingBridge() && r.data.jobs.length === 0)
        await new Promise((res) => setTimeout(res, 1_500));
    }
    polling = false;
  }

  // ---------- actions ------------------------------------------------------------------

  /** `dropped`: context dragged onto the panel, sent on its own without the composer. */
  async function send(dropped?: Ctx[]) {
    const c = cur();
    const text = dropped ? "" : $<HTMLTextAreaElement>("text").value;
    const sendCtx = dropped ?? ctxs;
    const allowEval = $<HTMLInputElement>("eval").checked;
    if (!c) return status("Not connected.", "err");
    if (!text.trim() && sendCtx.length === 0)
      return status("Nothing to send — type a message or add a selection.", "err");
    const btn = $<HTMLButtonElement>("send");
    btn.disabled = true;
    status("Sending…");
    await tabReady;
    const r = await call<{ entry: Entry; failed: string[]; grants: Grant[]; error?: string }>(
      "ch/send",
      {
        tabId,
        url: location.href,
        title: document.title,
        chId: c.id,
        ctx: sendCtx,
        text,
        allowEval,
      },
      45_000,
    );
    btn.disabled = false;
    if (r.status !== 200) return status(`Send failed: ${r.data.error ?? r.status}`, "err");
    GM_setValue("did_send", true);
    const to = r.data.entry.to;
    if (allowEval && to.length) GM_setValue("did_grant", true);
    status(
      to.length
        ? `Sent to ${audience(to)}${allowEval ? " — eval granted" : ""}${r.data.failed.length ? `; failed: ${audience(r.data.failed)}` : ""}.`
        : "Saved to the channel — no agent is listening here yet.",
      to.length && !r.data.failed.length ? "ok" : "err",
    );
    if (!dropped) {
      ctxs = [];
      renderCtxs();
      $<HTMLTextAreaElement>("text").value = "";
    }
    grants = r.data.grants;
    renderGrant();
    await loadHistory();
    if (grants.length) {
      setTabPoll(true);
      void pollLoop();
    }
  }

  async function revoke() {
    await tabReady;
    await call("revoke", { tabId, why: "revoked in console" });
    GM_setValue("did_revoke", true);
    grants = [];
    renderGrant();
    status("Eval revoked for this tab.", "ok");
  }

  let tick = 0;
  async function refreshOpen() {
    await loadChans();
    await loadHistory();
    if (++tick % 5 === 0) await loadAgents().then(renderChans);
    void refreshTerm();
  }

  // ---------- drag the panel by its header; the spot is kept across pages -------------
  type Pos = { x: number; y: number };
  function placePanel(p = GM_getValue<Pos | null>("panelPos", null)) {
    if (!p) {
      panel.style.left = panel.style.top = panel.style.right = panel.style.bottom = "";
      return;
    }
    const r = panel.getBoundingClientRect();
    const x = Math.max(0, Math.min(p.x, innerWidth - Math.min(r.width, innerWidth)));
    const y = Math.max(0, Math.min(p.y, innerHeight - Math.min(r.height, innerHeight)));
    Object.assign(panel.style, { left: `${x}px`, top: `${y}px`, right: "auto", bottom: "auto" });
  }
  const head = panel.querySelector("header") as HTMLElement;
  head.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || (e.target as Element).closest("button, input, select, a")) return;
    e.preventDefault();
    const r = panel.getBoundingClientRect();
    const dx = e.clientX - r.left;
    const dy = e.clientY - r.top;
    head.setPointerCapture(e.pointerId);
    head.classList.add("dragging");
    const move = (ev: PointerEvent) => placePanel({ x: ev.clientX - dx, y: ev.clientY - dy });
    const up = () => {
      head.removeEventListener("pointermove", move);
      head.classList.remove("dragging");
      const b = panel.getBoundingClientRect();
      GM_setValue("panelPos", { x: Math.round(b.left), y: Math.round(b.top) });
    };
    head.addEventListener("pointermove", move);
    head.addEventListener("pointerup", up, { once: true });
    head.addEventListener("pointercancel", up, { once: true });
  });
  head.addEventListener("dblclick", (e) => {
    if ((e.target as Element).closest("button")) return;
    GM_setValue("panelPos", null);
    placePanel(null);
  });
  listen(window, "resize", () => !panel.hidden && placePanel());

  let openTimer = 0;
  function open(withSelection = true) {
    panel.hidden = false;
    placePanel();
    GM_setValue("did_open", true);
    if (withSelection) captureSelection();
    showPaired(!!token());
    if (token()) {
      startRefresh();
      ensureRelay(true);
    } else
      // Say what the button will do: with no hub, it allows this site to use the console.
      void hubAnswers().then((ok) => {
        noHub = !ok && !GM_getValue<string>("hub", "");
        if (!token()) showPaired(false);
      });
    $<HTMLTextAreaElement>("text").focus();
  }
  /** Keep the open panel current; also after pairing in it, not only on the next open. */
  function startRefresh() {
    void loadAgents().then(refreshOpen);
    clearInterval(openTimer);
    if (!panel.hidden) openTimer = window.setInterval(refreshOpen, 2500);
  }
  function close() {
    panel.hidden = true;
    clearInterval(openTimer);
  }

  // The FAB must not steal the page selection before we read it.
  fab.addEventListener("pointerdown", (e) => e.preventDefault());
  fab.addEventListener("click", () => (panel.hidden ? open() : close()));
  $("addsel").addEventListener("pointerdown", (e) => e.preventDefault());
  $("addsel").addEventListener("click", () => {
    if (!captureSelection()) status("Select something on the page first.", "err");
  });
  $("close").addEventListener("click", close);
  $("send").addEventListener("click", () => void send());
  $("revoke").addEventListener("click", revoke);
  $<HTMLInputElement>("eval").addEventListener("change", (e) =>
    GM_setValue(originKey, (e.target as HTMLInputElement).checked),
  );
  $("text").addEventListener("keydown", (e) => {
    const k = e as KeyboardEvent;
    if (k.key === "Enter" && (k.metaKey || k.ctrlKey)) {
      k.preventDefault();
      void send();
    }
  });
  /** Per-site consent for the console bridge: list, and revoke one by one. */
  function renderSites() {
    const box = $("sites");
    box.replaceChildren();
    const consent = GM_getValue<Consent>(K_CONSENT, {});
    const origins = Object.keys(consent).sort();
    if (!origins.length) return void box.append(el("p", "mut sm", "None yet."));
    for (const o of origins) {
      const row = el("div", "row site");
      const b = el("button", "ghost sm", "Revoke");
      b.onclick = () => {
        GM_setValue(K_CONSENT, revokeConsent(GM_getValue<Consent>(K_CONSENT, {}), o));
        if (o === location.origin && usingBridge()) showPaired(false);
        renderSites();
      };
      row.append(el("code", "", o), b);
      box.append(row);
    }
  }
  $("gear").addEventListener("click", () => {
    const s = root.querySelector(".settings") as HTMLElement;
    s.hidden = !s.hidden;
    $<HTMLInputElement>("origin").value = `${HUB()}/`;
    if (!s.hidden) renderSites();
  });
  $("save").addEventListener("click", () => {
    const v = $<HTMLInputElement>("origin").value.trim().replace(/\/+$/, "");
    try {
      new URL(v);
    } catch {
      return status("Hub must be a URL like https://host/agent-yes/", "err");
    }
    GM_setValue("hub", v);
    status("Saved.", "ok");
    void refreshOpen();
  });
  $("unpair").addEventListener("click", () => {
    GM_setValue("token", "");
    showPaired(false);
    status("");
  });
  const doPair = async () => {
    $("pairerr").textContent = "Pairing…";
    if (await pair(true)) {
      $("pairerr").textContent = "";
      showPaired(true);
      startRefresh();
    } else
      $("pairerr").textContent = GM_getValue<string>("hub", "")
        ? `Could not reach the hub at ${HUB()}/ — is \`ay ext up\` running?`
        : "Could not pair.";
  };
  $("pair").addEventListener("click", doPair);
  $("pairbtn").addEventListener("click", doPair);

  listen(
    document,
    "keydown",
    (e) => {
      if (!e.isTrusted) return;
      if (e.altKey && e.code === "KeyA" && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        if (retired) return;
        panel.hidden ? open() : close();
      } else if (e.key === "Escape" && !panel.hidden && e.composedPath().includes(host)) {
        if (!addMenu().hidden) toggleAddMenu(false);
        else close();
      }
    },
    true,
  );
  // ---------- drop an agent from the agent-yes console ------------------------------
  // The console's agent rows drag out with AGENT_MIME. While one hovers the page we
  // show a drop zone; dropping joins that agent to this page's channel and tells it.
  const AGENT_MIME = "application/x-agent-yes-agent";
  const dropEl = root.querySelector(".drop") as HTMLElement;
  let dropHide = 0;
  // Only a real user drag counts: a page can dispatch a forged DragEvent whose
  // DataTransfer carries AGENT_MIME and so connect an agent to itself.
  const isAgentDrag = (e: DragEvent) => e.isTrusted && !!e.dataTransfer?.types.includes(AGENT_MIME);
  function showDrop(on: boolean) {
    clearTimeout(dropHide);
    if (!on) return void (dropEl.hidden = true);
    if (dropEl.hidden) {
      dropEl.hidden = false;
      $("droptitle").textContent = token()
        ? "Drop to connect this agent to this page"
        : "Pair ay ext first, then drop again";
      $("dropsub").textContent = location.host + location.pathname;
    }
    // dragleave fires for every child crossed; hide only once dragover stops.
    dropHide = window.setTimeout(() => (dropEl.hidden = true), 250);
  }
  for (const type of ["dragenter", "dragover"])
    listen(
      window,
      type,
      (e: DragEvent) => {
        if (retired || !isAgentDrag(e)) return;
        e.preventDefault();
        e.dataTransfer!.dropEffect = "link";
        showDrop(true);
      },
      true,
    );
  listen(
    window,
    "drop",
    (e: DragEvent) => {
      if (retired || !isAgentDrag(e)) return;
      e.preventDefault();
      e.stopPropagation();
      showDrop(false);
      let a: { agentId?: string | null; pid?: number; cli?: string } = {};
      try {
        a = JSON.parse(e.dataTransfer!.getData(AGENT_MIME) || "{}");
      } catch {}
      void connectDropped(a);
    },
    true,
  );
  // ---------- drop page content (selection, image, link) onto the panel or button -----
  // It goes to the current channel right away as context; no message needed.
  const CONTENT = ["text/html", "text/plain", "text/uri-list"];
  const isContentDrag = (e: DragEvent) =>
    e.isTrusted &&
    !e.dataTransfer?.types.includes(AGENT_MIME) &&
    CONTENT.some((t) => e.dataTransfer?.types.includes(t));
  function droppedMd(dt: DataTransfer): string {
    const plain = dt.getData("text/plain").trim();
    const sel = window.getSelection();
    // Dragging the page's own selection: convert that, with absolute links.
    if (plain && sel && !sel.isCollapsed && sel.toString().trim() === plain) {
      const md = selectionToMd(sel);
      if (md) return md;
    }
    const html = dt.getData("text/html");
    if (html) {
      const doc = new DOMParser().parseFromString(trustedHTML(html), "text/html");
      const md = nodeToMd(doc.body).trim();
      if (md) return md;
    }
    const uri = dt
      .getData("text/uri-list")
      .split("\n")
      .find((l) => l && !l.startsWith("#"));
    return plain || (uri ? `<${uri.trim()}>` : "");
  }
  for (const t of [panel, fab] as HTMLElement[]) {
    t.addEventListener("dragover", (e) => {
      if (!isContentDrag(e)) return;
      e.preventDefault();
      e.dataTransfer!.dropEffect = "copy";
      t.classList.add("dropping");
    });
    t.addEventListener("dragleave", () => t.classList.remove("dropping"));
    t.addEventListener("drop", (e) => {
      t.classList.remove("dropping");
      if (!isContentDrag(e)) return;
      e.preventDefault();
      e.stopPropagation();
      const md = droppedMd(e.dataTransfer!);
      if (panel.hidden) open(false);
      if (!md) return status("Nothing to send in that drop.", "err");
      void send([{ src: location.href, title: document.title, md }]);
    });
  }

  async function connectDropped(a: { agentId?: string | null; pid?: number; cli?: string }) {
    open(false);
    if (!token()) return;
    if (!chans.length) await loadChans();
    const page = chans.find((c) => c.kind === "url");
    if (!page) return status("This page has no channel yet; try again.", "err");
    const r = await call<{ agentId: string; changed: boolean; error?: string }>("ch/join", {
      url: location.href,
      chId: page.id,
      agentId: a.agentId || undefined,
      pid: a.pid,
      title: document.title,
      announce: true,
    });
    if (r.status !== 200) return status(`Couldn't connect: ${r.data.error ?? r.status}`, "err");
    GM_setValue("did_connect", true);
    active = "url";
    GM_setValue("chKind", active);
    await loadAgents();
    await loadChans();
    await loadHistory(true);
    status(
      `${agentName(r.data.agentId)} ${r.data.changed ? "is now connected to" : "was already on"} this page.`,
      "ok",
    );
  }

  every(() => grants.length && renderGrant(), 30_000);
  // Closed console: a light check for agent replies, shown as a dot on the button.
  every(() => panel.hidden && token() && !document.hidden && void loadChans(), 20_000);
  // SPA / hash navigation moves the page into another url channel.
  let lastHref = location.href;
  every(() => {
    if (location.href === lastHref) return;
    lastHref = location.href;
    if (!panel.hidden) void loadChans().then(() => loadHistory(true));
  }, 1000);

  // ---------- landing page integration -------------------------------------------------

  async function landing() {
    const pill = document.getElementById("ay-ext-status");
    if (!token()) await pair();
    const r = await call<any>("state", undefined, 4_000);
    const paired = r.status === 200;
    const viaConsole = usingBridge() || Date.now() < hubDownUntil;
    if (pill) {
      pill.textContent = paired
        ? `installed${IS_DEV ? " (dev)" : ""} · ${viaConsole ? "using your agent-yes console" : "paired"}`
        : r.status === 401
          ? "installed · pairing failed"
          : viaConsole
            ? "installed · no console tab yet"
            : "installed · hub unreachable";
      pill.className = `pill ${paired ? "ok" : "warn"}`;
    }
    const hint = document.getElementById("ay-ext-hint");
    if (hint) {
      const prodToo = IS_DEV && document.documentElement.dataset.ayExtProd === "standby";
      const noHub = r.status === 0;
      hint.hidden = !prodToo && !noHub;
      hint.textContent = noHub
        ? viaConsole
          ? `No agent-yes console tab answered. Open ${relayUrl().href} (the ext keeps one open), then reload this page. Or start a hub with \`ay ext up\` (after \`npm i -g agent-yes\`).`
          : `No hub answers at ${HUB()}/. Start it on this computer with \`ay ext up\` (install agent-yes first: \`npm i -g agent-yes\`), then reload this page. A hub elsewhere goes in the panel's settings.`
        : prodToo
          ? "The prod build is installed too. It is switched off on every page while the dev build is loaded, so only one console runs. Remove the dev build in your userscript manager to go back to prod."
          : "";
    }
    const done: Record<string, boolean> = {
      console: paired,
      hub: paired && !viaConsole,
      install: true,
      pair: paired,
      open: GM_getValue("did_open", false),
      send: GM_getValue("did_send", false),
      connect: GM_getValue("did_connect", false),
      grant: GM_getValue("did_grant", false),
      watch: GM_getValue("did_watch", false),
    };
    for (const li of document.querySelectorAll<HTMLElement>("#ay-ext-steps li"))
      li.classList.toggle("done", !!done[li.dataset.step ?? ""]);
    const live = document.getElementById("ay-ext-live");
    if (live && paired) {
      const chs = await call<any[]>("ch/list");
      const s = r.data;
      const esc = (x: string) =>
        x.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
      const now = Date.now();
      const chRows = (chs.data ?? [])
        .map(
          (c: any) =>
            `<tr><td>${c.id}</td><td>${esc(c.label)}</td><td>${esc(audience(c.members.map((m: any) => m.agentId)))}</td><td>${c.messages}</td></tr>`,
        )
        .join("");
      const tabRows = s.tabs
        .map((t: any) => {
          const gs = s.grants.filter((g: any) => g.tabId === t.tabId);
          return `<tr><td>${t.tabId}${t.tabId === tabId ? " (this)" : ""}</td><td>${esc(t.url)}</td><td>${
            gs
              .map(
                (g: any) =>
                  `${g.agentId.slice(0, 6)} · ${Math.round((g.expiresAt - now) / 60000)}m left`,
              )
              .join("<br>") || "—"
          }</td></tr>`;
        })
        .join("");
      live.innerHTML = trustedHTML(
        `<table><tr><th>channel</th><th>where</th><th>listening</th><th>msgs</th></tr>${
          chRows || `<tr><td colspan="4" class="mut">No channels yet.</td></tr>`
        }</table><table style="margin-top:12px"><tr><th>tab</th><th>page</th><th>eval grant</th></tr>${
          tabRows ||
          `<tr><td colspan="3" class="mut">No tabs connected. A tab connects when you send from it.</td></tr>`
        }</table>`,
      );
    }
  }

  // ---------- keep the console open -------------------------------------------------------
  // The web console (<base>/w/, as on agent-yes.com) holds the WebRTC rooms to agents; userscripts and MV3 workers
  // can't, so one console tab is kept alive. It stamps a heartbeat in the shared
  // storage; a page that finds it stale opens it in the background. ts/ext/relay.ts
  // decides when, so a slow or sleeping tab doesn't make pages open more of them.
  const keepW = () => GM_getValue<boolean>("keepW", true);
  $<HTMLInputElement>("keepw").checked = keepW();
  $<HTMLInputElement>("keepw").addEventListener("change", (e) =>
    GM_setValue("keepW", (e.target as HTMLInputElement).checked),
  );
  function ensureRelay(asked = false) {
    if (!keepW() || !token() || isRelay() || document.hidden) return;
    const now = Date.now();
    const opens = GM_getValue<number>("relayOpens", 0);
    const state = {
      beat: GM_getValue<number>("relayBeat", 0),
      closed: GM_getValue<number>("relayClosed", 0),
      opened: GM_getValue<number>("relayOpening", 0),
      ping: GM_getValue<number>("relayPing", 0),
      opens,
    };
    const step = relayStep(state, now, asked);
    if (step === "ping") GM_setValue("relayPing", now);
    // The user is waiting: look again as soon as the console has had time to answer.
    if (step === "ping" && asked)
      setTimeout(() => !retired && ensureRelay(true), RELAY_CLOSED_ASKED_MS + 100);
    if (step !== "open") return;
    GM_setValue("relayOpening", now);
    GM_setValue("relayOpens", opens + 1);
    const tab = GM_openInTab(relayUrl().href, { active: false, insert: true, setParent: true });
    // A closing tab's own goodbye often gets lost; the manager tells the opener reliably.
    if (tab) tab.onclose = () => GM_setValue("relayClosed", Date.now());
  }
  if (isRelay()) {
    const beat = () => {
      relayBeat();
      // The user is looking at it, so earlier tabs aren't piling up unseen.
      if (!document.hidden && GM_getValue<number>("relayOpens", 0)) GM_setValue("relayOpens", 0);
    };
    beat();
    every(beat, RELAY_BEAT_MS);
  } else {
    setTimeout(() => !retired && ensureRelay(), 3_000);
    every(ensureRelay, 20_000);
  }

  // ---------- boot -----------------------------------------------------------------------

  (document.body ?? document.documentElement).appendChild(host);
  void tabReady.then(() => {
    if (tabWantsPoll && token()) void pollLoop();
  });
  if (token()) void loadChans();
  // An agent-yes console page (it exports window.__ayBridge): serve the bridge
  // for pages in this browser when no hub answers them.
  {
    let tries = 0;
    const tryLead = () => {
      if (retired) return;
      if ((unsafeWindow as any).__ayBridge) {
        const stop = startBridgeLeader();
        window.addEventListener("pagehide", stop, { once: true });
      } else if (++tries < 20) setTimeout(tryLead, 500);
    };
    if (/\/w\/(index\.html)?$/.test(location.pathname)) tryLead();
  }
  if (IS_LANDING) {
    void tabReady.then(landing);
    every(landing, 4000);
  }
}

// Prod never starts while dev is active: the shared-storage stamp answers at
// once; without it (another manager, first load) wait one tick so a dev loader
// injected right after us can raise its DOM marker first.
if (IS_DEV) {
  GM_setValue("devActiveAt", Date.now());
  start();
} else if (!devActive())
  setTimeout(
    () =>
      !devPresent() && !document.querySelector('ay-ext-root[data-build="dev"]')
        ? start()
        : prodStandby(),
    30,
  );
else prodStandby();
