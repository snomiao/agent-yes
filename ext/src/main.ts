// ay ext userscript: the in-page ay console. See docs/ext.md.
import { GM_getTab, GM_getValue, GM_saveTab, GM_setValue, GM_xmlhttpRequest } from "$";
import { runJob } from "./runner";
import { selectionToMd } from "./selection";
import { css } from "./style";

declare const __AY_EXT_ORIGIN__: string;

type Agent = {
  agentId: string;
  pid: number;
  cli: string;
  cwd: string;
  title: string;
  status?: string;
};
type Ctx = { src: string; title: string; md: string };
type Grant = {
  tabId: string;
  agentId: string;
  origin: string;
  expiresAt: number;
  msgIds: string[];
};
type LogEntry = { at: number; kind: string; agentId?: string; detail: string; ok?: boolean };

const ORIGIN = () => (GM_getValue<string>("origin", "") || __AY_EXT_ORIGIN__).replace(/\/$/, "");
const API = () => `${ORIGIN()}/agent-yes/api/ext`;
const token = () => GM_getValue<string>("token", "");
const IS_LANDING = !!document.querySelector('meta[name="ay-ext-landing"]');

// ---------- http ---------------------------------------------------------------

function call<T = any>(
  route: string,
  body?: unknown,
  timeout = 15_000,
): Promise<{ status: number; data: T }> {
  return new Promise((resolve) => {
    GM_xmlhttpRequest({
      method: body === undefined ? "GET" : "POST",
      url: `${API()}/${route}`,
      headers: {
        "content-type": "application/json",
        "x-ay-ext-token": token(),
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

async function pair(): Promise<boolean> {
  const r = await call<{ token?: string }>("pair", {});
  if (r.status === 200 && r.data.token) {
    GM_setValue("token", r.data.token);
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

const host = document.createElement("ay-ext-root");
host.style.cssText = "all:initial;position:fixed;z-index:2147483647;inset:auto 0 0 auto;";
const root = host.attachShadow({ mode: "closed" });
root.innerHTML = `<style>${css}</style>
<button class="fab" part="fab" title="ay console (Alt+A)">ay<span class="dot"></span></button>
<section class="panel" hidden>
  <header>
    <strong>ay console</strong>
    <span class="pill" data-k="conn">…</span>
    <span class="grow"></span>
    <button class="icon" data-k="gear" title="Settings">⚙</button>
    <button class="icon" data-k="close" title="Close (Esc)">✕</button>
  </header>
  <div class="settings" hidden>
    <label>Hub <input data-k="origin" placeholder="https://host"></label>
    <div class="row"><button data-k="save">Save</button><button data-k="unpair" class="ghost">Unpair</button><button data-k="pairbtn" class="ghost">Pair</button></div>
    <p class="mut">Hotkey Alt+A. Unpair forgets the token in this browser.</p>
  </div>
  <div class="unpaired" hidden>
    <p>Not paired with the ay hub.</p>
    <div class="row"><button data-k="pair">Pair now</button><a data-k="landing" target="_blank">Open ext page</a></div>
    <p class="mut" data-k="pairerr"></p>
  </div>
  <div class="main">
    <div class="row">
      <select data-k="agent"></select>
      <button class="icon" data-k="refresh" title="Refresh agents">↻</button>
    </div>
    <div class="grant" hidden>
      <span>⚡ eval granted to <b data-k="gagent"></b> · <span data-k="gexp"></span></span>
      <button class="ghost sm" data-k="revoke">Revoke</button>
    </div>
    <div class="ctxs"></div>
    <div class="row"><button class="ghost sm" data-k="addsel" title="Add the current page selection">+ selection</button><span class="mut sm" data-k="selhint"></span></div>
    <textarea data-k="text" rows="3" placeholder="Message to the agent… (⌘/Ctrl+Enter to send)"></textarea>
    <div class="row">
      <label class="chk"><input type="checkbox" data-k="eval"> allow eval in this tab</label>
      <span class="grow"></span>
      <button data-k="send">Send</button>
    </div>
    <p class="status" data-k="status"></p>
    <nav class="tabs"><button data-t="reply" class="on">Reply</button><button data-t="log">Eval log</button><button data-t="sent">Sent</button></nav>
    <pre class="out" data-p="reply"></pre>
    <div class="out log" data-p="log" hidden></div>
    <pre class="out" data-p="sent" hidden></pre>
  </div>
</section>`;

const $ = <T extends Element = HTMLElement>(k: string) =>
  root.querySelector(`[data-k="${k}"]`) as unknown as T;
const fab = root.querySelector(".fab") as HTMLButtonElement;
const panel = root.querySelector(".panel") as HTMLElement;
const ctxBox = root.querySelector(".ctxs") as HTMLElement;
const grantBox = root.querySelector(".grant") as HTMLElement;

// Keep page hotkeys (GitHub "s", YouTube "k", …) from seeing our typing.
for (const ev of ["keydown", "keyup", "keypress"])
  host.addEventListener(ev, (e) => e.stopPropagation());

// ---------- state ----------------------------------------------------------------

let agents: Agent[] = [];
let ctxs: Ctx[] = [];
let grants: Grant[] = [];
let evalLog: LogEntry[] = [];
let lastRange: Range | null = null;
let tab: "reply" | "log" | "sent" = "reply";

const originKey = `evalAllowed:${location.origin}`;
$<HTMLInputElement>("eval").checked = GM_getValue<boolean>(originKey, false);
$<HTMLAnchorElement>("landing").href = `${ORIGIN()}/agent-yes/ext/`;

document.addEventListener("selectionchange", () => {
  const s = window.getSelection();
  if (!s || s.isCollapsed || s.rangeCount === 0) return;
  const r = s.getRangeAt(0);
  if (host.contains(r.commonAncestorContainer)) return;
  lastRange = r.cloneRange();
  $("selhint").textContent =
    `${s.toString().trim().slice(0, 40)}${s.toString().length > 40 ? "…" : ""}`;
});

function status(msg: string, kind: "" | "ok" | "err" = "") {
  const el = $("status");
  el.textContent = msg;
  el.className = `status ${kind}`;
}

function captureSelection(): boolean {
  let md: string | null = null;
  const s = window.getSelection();
  if (s && !s.isCollapsed && !host.contains(s.anchorNode)) md = selectionToMd(s);
  if (!md && lastRange) {
    const tmp = document.createElement("div");
    tmp.appendChild(lastRange.cloneContents());
    const sel = {
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => lastRange!,
      toString: () => tmp.innerText,
    } as unknown as Selection;
    md = selectionToMd(sel);
  }
  if (!md) return false;
  if (ctxs.some((c) => c.md === md)) return true;
  ctxs.push({ src: location.href, title: document.title, md });
  lastRange = null;
  $("selhint").textContent = "";
  renderCtxs();
  return true;
}

function renderCtxs() {
  ctxBox.innerHTML = "";
  ctxs.forEach((c, i) => {
    const d = document.createElement("div");
    d.className = "ctx";
    const p = document.createElement("div");
    p.className = "ctxmd";
    p.textContent = c.md.length > 220 ? `${c.md.slice(0, 220)}…` : c.md;
    const x = document.createElement("button");
    x.className = "icon sm";
    x.textContent = "✕";
    x.title = "Remove";
    x.onclick = () => {
      ctxs.splice(i, 1);
      renderCtxs();
    };
    const meta = document.createElement("div");
    meta.className = "mut sm";
    meta.textContent = `${c.md.length} chars · Markdown`;
    d.append(x, p, meta);
    ctxBox.append(d);
  });
}

function agentLabel(a: Agent) {
  const dir = a.cwd.split("/").filter(Boolean).slice(-2).join("/");
  const t = a.title.replace(/^[^\w]+/, "").slice(0, 40);
  return `${a.cli} · ${dir}${t ? ` · ${t}` : ""} (${a.agentId.slice(0, 6)})`;
}

async function loadAgents() {
  const r = await call<Agent[]>("agents");
  if (r.status === 401) return showPaired(false);
  if (r.status !== 200) return setConn(false, r.data && (r.data as any).error);
  setConn(true);
  agents = r.data;
  const sel = $<HTMLSelectElement>("agent");
  const prev = sel.value || GM_getValue<string>("agent", "");
  sel.innerHTML = "";
  if (agents.length === 0) sel.innerHTML = `<option value="">no running agents</option>`;
  for (const a of agents) {
    const o = document.createElement("option");
    o.value = a.agentId;
    o.textContent = agentLabel(a);
    sel.append(o);
  }
  if (agents.some((a) => a.agentId === prev)) sel.value = prev;
}

function setConn(ok: boolean, why?: string) {
  const p = $("conn");
  p.textContent = ok ? "connected" : why || "offline";
  p.className = `pill ${ok ? "ok" : "bad"}`;
}

function showPaired(paired: boolean) {
  (root.querySelector(".unpaired") as HTMLElement).hidden = paired;
  (root.querySelector(".main") as HTMLElement).hidden = !paired;
  if (!paired) {
    setConn(false, "unpaired");
    grants = [];
    renderGrant();
  }
}

function fmtLeft(ms: number) {
  const m = Math.max(0, Math.round(ms / 60000));
  return m >= 1 ? `expires in ${m}m` : "expires in <1m";
}

function renderGrant() {
  const agentId = $<HTMLSelectElement>("agent").value;
  const g = grants.find((x) => x.agentId === agentId) ?? grants[0];
  fab.classList.toggle("live", grants.length > 0);
  grantBox.hidden = !g;
  if (!g) return;
  const a = agents.find((x) => x.agentId === g.agentId);
  $("gagent").textContent = a ? agentLabel(a) : g.agentId;
  $("gexp").textContent = fmtLeft(g.expiresAt - Date.now());
  grantBox.dataset.agent = g.agentId;
}

function renderLog() {
  const box = root.querySelector('[data-p="log"]') as HTMLElement;
  const rows = evalLog
    .filter((e) => e.kind !== "msg")
    .slice()
    .reverse();
  box.innerHTML = rows.length ? "" : `<p class="mut">No eval activity in this tab yet.</p>`;
  for (const e of rows) {
    const d = document.createElement("div");
    d.className = `le ${e.kind} ${e.ok === false ? "bad" : ""}`;
    d.textContent = `${new Date(e.at).toLocaleTimeString()} ${e.kind}${e.agentId ? ` ${e.agentId.slice(0, 6)}` : ""}: ${e.detail}`;
    box.append(d);
  }
}

// ---------- reply tail -------------------------------------------------------------

let tailTimer = 0;
async function refreshTail() {
  const agentId = $<HTMLSelectElement>("agent").value;
  if (!agentId || panel.hidden || tab !== "reply") return;
  const r = await call<{ text: string }>(`tail?agent=${agentId}&n=40`);
  if (r.status === 200) {
    const pre = root.querySelector('[data-p="reply"]') as HTMLElement;
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8;
    pre.textContent = r.data.text.replace(/\s+$/, "") || "(no output yet)";
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  }
}

// ---------- poll loop (eval jobs) ---------------------------------------------------

let polling = false;
let flashTimer = 0;
async function pollLoop() {
  if (polling) return;
  polling = true;
  let fails = 0;
  while (tabWantsPoll && token()) {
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
  }
  polling = false;
}

// ---------- actions ------------------------------------------------------------------

async function send() {
  const agentId = $<HTMLSelectElement>("agent").value;
  const text = $<HTMLTextAreaElement>("text").value;
  const allowEval = $<HTMLInputElement>("eval").checked;
  if (!agentId) return status("Pick an agent first.", "err");
  if (!text.trim() && ctxs.length === 0)
    return status("Nothing to send — type a message or add a selection.", "err");
  const btn = $<HTMLButtonElement>("send");
  btn.disabled = true;
  status("Sending…");
  await tabReady;
  const r = await call<{ msgId: string; envelope: string; grant: Grant | null; error?: string }>(
    "msg",
    { tabId, url: location.href, title: document.title, agentId, ctx: ctxs, text, allowEval },
    45_000,
  );
  btn.disabled = false;
  if (r.status !== 200) return status(`Send failed: ${r.data.error ?? r.status}`, "err");
  GM_setValue("agent", agentId);
  GM_setValue("did_send", true);
  if (allowEval) GM_setValue("did_grant", true);
  status(`Sent as ${r.data.msgId}${allowEval ? " — eval granted" : ""}.`, "ok");
  (root.querySelector('[data-p="sent"]') as HTMLElement).textContent = r.data.envelope;
  ctxs = [];
  renderCtxs();
  $<HTMLTextAreaElement>("text").value = "";
  grants = grants.filter((g) => g.agentId !== agentId);
  if (r.data.grant) grants.push(r.data.grant);
  renderGrant();
  if (allowEval || grants.length) {
    setTabPoll(true);
    void pollLoop();
  }
  setTimeout(refreshTail, 1500);
}

async function revoke(agentId?: string) {
  await tabReady;
  await call("revoke", { tabId, agentId, why: "revoked in console" });
  GM_setValue("did_revoke", true);
  grants = grants.filter((g) => agentId && g.agentId !== agentId);
  renderGrant();
  status("Eval grant revoked.", "ok");
}

function open(withSelection = true) {
  panel.hidden = false;
  GM_setValue("did_open", true);
  if (withSelection) captureSelection();
  if (token()) {
    void loadAgents().then(renderGrant);
    void refreshTail();
    clearInterval(tailTimer);
    tailTimer = window.setInterval(refreshTail, 3000);
  }
  showPaired(!!token());
  $<HTMLTextAreaElement>("text").focus();
}
function close() {
  panel.hidden = true;
  clearInterval(tailTimer);
}

// The FAB must not steal the page selection before we read it.
fab.addEventListener("pointerdown", (e) => e.preventDefault());
fab.addEventListener("click", () => (panel.hidden ? open() : close()));
$("addsel").addEventListener("pointerdown", (e) => e.preventDefault());
$("addsel").addEventListener("click", () => {
  if (!captureSelection()) status("Select something on the page first.", "err");
});
$("close").addEventListener("click", close);
$("send").addEventListener("click", send);
$("refresh").addEventListener("click", () => loadAgents().then(renderGrant));
$("agent").addEventListener("change", () => {
  renderGrant();
  void refreshTail();
});
$("revoke").addEventListener("click", () => revoke(grantBox.dataset.agent));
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
$("gear").addEventListener("click", () => {
  const s = root.querySelector(".settings") as HTMLElement;
  s.hidden = !s.hidden;
  $<HTMLInputElement>("origin").value = ORIGIN();
});
$("save").addEventListener("click", () => {
  GM_setValue("origin", $<HTMLInputElement>("origin").value.trim());
  status("Saved.", "ok");
  void loadAgents();
});
$("unpair").addEventListener("click", () => {
  GM_setValue("token", "");
  showPaired(false);
  status("");
});
const doPair = async () => {
  $("pairerr").textContent = "Pairing…";
  if (await pair()) {
    $("pairerr").textContent = "";
    showPaired(true);
    void loadAgents();
  } else
    $("pairerr").textContent = `Could not reach the hub at ${ORIGIN()} — is \`ay ext up\` running?`;
};
$("pair").addEventListener("click", doPair);
$("pairbtn").addEventListener("click", doPair);
for (const b of root.querySelectorAll<HTMLButtonElement>(".tabs button"))
  b.addEventListener("click", () => {
    tab = b.dataset.t as typeof tab;
    for (const x of root.querySelectorAll<HTMLButtonElement>(".tabs button"))
      x.classList.toggle("on", x === b);
    for (const p of root.querySelectorAll<HTMLElement>("[data-p]")) p.hidden = p.dataset.p !== tab;
    if (tab === "reply") void refreshTail();
  });

document.addEventListener(
  "keydown",
  (e) => {
    if (e.altKey && e.code === "KeyA" && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      panel.hidden ? open() : close();
    } else if (e.key === "Escape" && !panel.hidden && e.composedPath().includes(host)) close();
  },
  true,
);
setInterval(() => grants.length && renderGrant(), 30_000);

// ---------- landing page integration -------------------------------------------------

async function landing() {
  const pill = document.getElementById("ay-ext-status");
  if (!token()) await pair();
  const r = await call<any>("state");
  const paired = r.status === 200;
  if (pill) {
    pill.textContent = paired
      ? "installed · paired"
      : r.status === 401
        ? "installed · pairing failed"
        : "installed · hub unreachable";
    pill.className = `pill ${paired ? "ok" : "warn"}`;
  }
  const done: Record<string, boolean> = {
    install: true,
    pair: paired,
    open: GM_getValue("did_open", false),
    send: GM_getValue("did_send", false),
    grant: GM_getValue("did_grant", false),
    revoke: GM_getValue("did_revoke", false),
  };
  for (const li of document.querySelectorAll<HTMLElement>("#ay-ext-steps li"))
    li.classList.toggle("done", !!done[li.dataset.step ?? ""]);
  const live = document.getElementById("ay-ext-live");
  if (live && paired) {
    const s = r.data;
    const esc = (x: string) =>
      x.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
    const now = Date.now();
    live.innerHTML = `<table><tr><th>tab</th><th>page</th><th>eval grant</th></tr>${
      s.tabs
        .map((t: any) => {
          const gs = s.grants.filter((g: any) => g.tabId === t.tabId);
          return `<tr><td>${t.tabId}${t.tabId === tabId ? " (this)" : ""}</td><td>${esc(t.url)}</td><td>${
            gs
              .map((g: any) => `${g.agentId.slice(0, 6)} · ${fmtLeft(g.expiresAt - now)}`)
              .join("<br>") || "—"
          }</td></tr>`;
        })
        .join("") ||
      `<tr><td colspan="3" class="mut">No tabs connected. A tab connects when you send from it with allow eval.</td></tr>`
    }</table>
    <p class="mut" style="margin:8px 0 0">Recent: ${
      s.log
        .slice(-6)
        .reverse()
        .map((e: any) =>
          esc(`${new Date(e.at).toLocaleTimeString()} ${e.kind} ${e.detail}`.slice(0, 120)),
        )
        .join("<br>") || "—"
    }</p>`;
  }
}

// ---------- boot -----------------------------------------------------------------------

(document.body ?? document.documentElement).appendChild(host);
void tabReady.then(() => {
  if (tabWantsPoll && token()) void pollLoop();
});
if (IS_LANDING) {
  void tabReady.then(landing);
  setInterval(landing, 4000);
}
