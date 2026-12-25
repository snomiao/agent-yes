// `ay ext serve` — the hub between the in-page ay console (userscript) and agents.
//
//   <base>/ext/            landing page: install, pair, lifecycle, live state
//   <base>/ext/agent-yes.user.js   the built userscript (ext/dist)
//   <base>/ext/dev.user.js         dev loader: re-fetches the build on each page load
//   <base>/api/ext/*       JSON API (token-guarded), see docs/ext.md
//
// Bind loopback only; reach it over the tailnet with `tailscale serve`
// (`ay ext up` mounts both prefixes).

import { randomBytes } from "crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "fs";
import path from "path";
import { agentYesHome } from "../agentYesHome.ts";
import { selfCommand } from "../ayScript.ts";
import {
  type ChEntry,
  ChannelStore,
  channelsFor,
  chLabel,
  replyCmd,
  type Channel,
} from "./channels.ts";
import { formatEnvelope, newMsgId, type ExtCtx } from "./envelope.ts";
import { GUIDE_CSP, guideHtml } from "./guide.ts";
import { landingHtml } from "./landing.ts";
import { ExtState } from "./state.ts";
import { ownValue, selfEnv } from "../ownEnv.ts";

export const DEFAULT_PORT = 5262;
/** Mount base. A branch deployment runs beside main under its own, e.g. AY_EXT_BASE=/agent-yes-ext. */
export const ROOT_PREFIX = `/${(process.env.AY_EXT_BASE || "/agent-yes").replace(/^\/+|\/+$/g, "")}`;
export const PAGE_PREFIX = `${ROOT_PREFIX}/ext`;
export const API_PREFIX = `${ROOT_PREFIX}/api/ext`;
const DEFAULT_API_PREFIX = "/agent-yes/api/ext";
/**
 * The published ext page; a hub with no local build sends visitors there, to
 * install a script that then runs in their browser: not to where a .env file says.
 */
export const HOSTED_PAGE = (ownValue("AY_EXT_HOSTED") || "https://agent-yes.com/ext").replace(
  /\/+$/,
  "",
);

export function extHome(): string {
  return path.join(agentYesHome(), "ext");
}

export function tokenFile(): string {
  return path.join(extHome(), "token");
}

export function loadOrCreateToken(rotate = false): string {
  const f = tokenFile();
  if (!rotate && existsSync(f)) {
    const t = readFileSync(f, "utf8").trim();
    if (t) return t;
  }
  mkdirSync(extHome(), { recursive: true });
  const t = randomBytes(24).toString("hex");
  writeFileSync(f, `${t}\n`, { mode: 0o600 });
  chmodSync(f, 0o600);
  return t;
}

/** Where the built userscript lives (ext/dist next to the repo's ts/ or dist/). */
export function findDistDir(): string {
  if (process.env.AY_EXT_DIST) return process.env.AY_EXT_DIST;
  const here = import.meta.dirname;
  for (const rel of ["../../ext/dist", "../ext/dist", "../../../ext/dist"]) {
    const p = path.resolve(here, rel);
    if (existsSync(p)) return p;
  }
  return path.resolve(here, "../../ext/dist");
}

/**
 * The `ay` to run: AY_EXT_AY_BIN, else the same CLI this hub runs from. Not a PATH
 * lookup: a global `ay` linked to a checkout vanishes while that checkout rebuilds
 * dist/, and every call in that window failed.
 */
const ayCmd = () => (process.env.AY_EXT_AY_BIN ? [process.env.AY_EXT_AY_BIN] : selfCommand());

async function runAy(args: string[], stdin?: string, timeoutMs = 30_000) {
  const p = Bun.spawn([...ayCmd(), ...args], {
    stdin: stdin == null ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...selfEnv(), AGENT_YES_PID: "", NO_COLOR: "1" },
  });
  // Never await the pipes on the timeout path (see CLAUDE.md): just kill + report.
  const timer = setTimeout(() => p.kill(), timeoutMs);
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  clearTimeout(timer);
  return { code, out, err };
}

type AgentRow = {
  agent_id: string;
  pid: number;
  cli: string;
  cwd: string;
  title?: string;
  status?: string;
  state?: string;
  prompt?: string | null;
  /** Set for an agent on a configured remote (`ay remote`): reach it as `<remote>:<id>`. */
  remote?: string;
};

/**
 * One row per agent id, preferring a row that names its cli. Separate wrapper
 * processes can report the same agent id; `raw` keeps them all so a member picked
 * by pid (a console drag) still reaches that exact process.
 */
export function oneRowPerAgent<R extends { agent_id: string; cli?: string }>(rows: R[]): R[] {
  const by = new Map<string, R>();
  for (const r of rows) {
    const cur = by.get(r.agent_id);
    if (!cur || ((!cur.cli || cur.cli === "unknown") && r.cli && r.cli !== "unknown"))
      by.set(r.agent_id, r);
  }
  return [...by.values()];
}

/**
 * Agents on configured remotes (`ay ls --all-remotes`), e.g. a WebRTC room the
 * console also reaches. Slow, so it refreshes in the background and a request
 * never waits for it.
 */
export function remoteRows(listing: unknown): AgentRow[] {
  const remotes = (listing as { remotes?: Record<string, { records?: unknown }> })?.remotes;
  if (!remotes || typeof remotes !== "object") return [];
  const out: AgentRow[] = [];
  for (const [remote, v] of Object.entries(remotes) as [
    string,
    { records?: unknown; error?: unknown },
  ][]) {
    // An unreachable remote still reports its last cached rows: nothing there is reachable now.
    if (v?.error) continue;
    for (const r of Array.isArray(v?.records) ? (v.records as AgentRow[]) : [])
      if (r && typeof r.agent_id === "string" && r.status !== "exited")
        out.push({ ...r, cwd: r.cwd ?? (r as any).workdir ?? "", remote });
  }
  return out;
}
let remoteCache: { at: number; rows: AgentRow[]; inflight: Promise<void> | null } = {
  at: 0,
  rows: [],
  inflight: null,
};
const REMOTE_TTL_MS = 30_000;
/** Refresh the remote listing; `force` skips the TTL. Resolves when it is done. */
function refreshRemotes(force = false): Promise<void> {
  if (remoteCache.inflight) return remoteCache.inflight;
  if (process.env.AY_EXT_REMOTES === "0") return Promise.resolve();
  if (!force && Date.now() - remoteCache.at < REMOTE_TTL_MS) return Promise.resolve();
  remoteCache.inflight = runAy(["ls", "--json", "--active", "--all-remotes"], undefined, 60_000)
    .then((r) => {
      if (r.code === 0) remoteCache.rows = remoteRows(JSON.parse(r.out));
    })
    .catch(() => {})
    .finally(() => {
      remoteCache.at = Date.now();
      remoteCache.inflight = null;
      agentsCache = null;
    });
  return remoteCache.inflight;
}

let agentsCache: { at: number; rows: AgentRow[]; raw: AgentRow[]; ok: boolean } | null = null;
/** Running agents. `ok` is false when `ay ls` failed: the rows are then the last good ones. */
async function listAgentsResult() {
  if (agentsCache && Date.now() - agentsCache.at < 3000) return agentsCache;
  let raw: AgentRow[] | null = null;
  try {
    const r = await runAy(["ls", "--json", "--active", "--local"]);
    if (r.code === 0) raw = JSON.parse(r.out) as AgentRow[];
  } catch {}
  void refreshRemotes();
  // Local rows win; a remote row only adds an agent this host doesn't run.
  const withRemotes = (local: AgentRow[]) => {
    const ids = new Set(local.map((r) => r.agent_id));
    return [...local, ...oneRowPerAgent(remoteCache.rows.filter((r) => !ids.has(r.agent_id)))];
  };
  agentsCache = raw
    ? { at: Date.now(), rows: withRemotes(oneRowPerAgent(raw)), raw, ok: true }
    : {
        at: Date.now(),
        rows: agentsCache?.rows ?? [],
        raw: agentsCache?.raw ?? [],
        ok: false,
      };
  return agentsCache;
}
async function listAgents(): Promise<AgentRow[]> {
  return (await listAgentsResult()).rows;
}

const EXT_ORIGIN_RE = /^(chrome-extension|moz-extension|safari-web-extension|extension):\/\//;

/** Browser pages must never drive the API: only extension contexts or no Origin. */
export function originAllowed(origin: string | null): boolean {
  return !origin || origin === "null" || EXT_ORIGIN_RE.test(origin);
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

/** The metadata block of the built script, re-labelled for the dev loader. */
export function devLoader(built: string, scriptUrl: string, versionUrl: string): string {
  const devUrl = scriptUrl.replace(/agent-yes\.user\.js$/, "dev.user.js");
  const m = built.match(/\/\/ ==UserScript==[\s\S]*?\/\/ ==\/UserScript==/);
  if (!m) throw new Error("built userscript has no metadata block");
  const meta = m[0]
    .replace(/^(\/\/ @name\s+)(.*)$/m, "$1$2 (dev)")
    // The loader updates itself from dev.user.js (its @version follows the build).
    .replace(/^(\/\/ @(?:updateURL|downloadURL)\s+).*$/gm, `$1${devUrl}`)
    .replace(/^(\/\/ @namespace\s+)(.*)$/m, "$1$2/dev");
  return `${meta}

// Dev loader: fetches the latest build on every page load, so a \`vite build --watch\`
// rebuild is live on the next reload — no reinstall.
(function () {
  "use strict";
  // Tell a prod build to stay off: shared storage (ScriptCat @storageName) for
  // later page loads, and a DOM marker for this one.
  document.documentElement.dataset.ayExtDev = "1";
  try { GM_setValue("devActiveAt", Date.now()); } catch {}
  const url = ${JSON.stringify(scriptUrl)} + "?t=" + Date.now();
  GM_xmlhttpRequest({
    method: "GET",
    url,
    headers: { "cache-control": "no-cache" },
    onload(r) {
      if (r.status !== 200) return console.warn("[ay ext dev] build fetch", r.status);
      const body = r.responseText.replace(/\\/\\/ ==UserScript==[\\s\\S]*?\\/\\/ ==\\/UserScript==/, "");
      const AY_EXT_DEV = true; // read by the bundle: dev badge, prod stands down
      // Trusted Types pages (require-trusted-types-for 'script') refuse a string eval.
      let src = body;
      try {
        const tt = globalThis.trustedTypes?.createPolicy?.("ay-ext-dev", { createScript: (s) => s });
        if (tt) src = tt.createScript(body);
      } catch {}
      try { eval(src); } catch (e) { console.error("[ay ext dev] eval failed", e); }
    },
    onerror(e) { console.warn("[ay ext dev] hub unreachable", e); },
  });
  void ${JSON.stringify(versionUrl)};
})();
`;
}

export type HubOpts = {
  port?: number;
  host?: string;
  distDir?: string;
  publicOrigin?: string;
  /** Where channels.json + ch/*.jsonl live (default: extHome()). */
  dataDir?: string;
};

export function startHub(opts: HubOpts = {}) {
  const port = opts.port ?? DEFAULT_PORT;
  const distDir = opts.distDir ?? findDistDir();
  const state = new ExtState();
  const store = new ChannelStore(opts.dataDir ?? extHome());

  /**
   * Running agents; also drops members that exited from every channel. Only on a
   * good listing, and only once an agent has been missing from two in a row, so a
   * failed or partial `ay ls` never disconnects anyone.
   */
  const missing = new Map<string, number>();
  const aliveAgents = async () => {
    const { rows, ok } = await listAgentsResult();
    if (!ok || !rows.length) return rows;
    const alive = new Set(rows.map((r) => r.agent_id));
    const keep = new Set(alive);
    for (const c of store.list())
      for (const id of c.agents) {
        if (alive.has(id)) {
          missing.delete(id);
          continue;
        }
        const n = (missing.get(id) ?? 0) + 1;
        missing.set(id, n);
        if (n < 2) keep.add(id);
      }
    for (const id of store.prune(keep)) missing.delete(id);
    return rows;
  };
  const describe = (id: string, rows: AgentRow[]) => {
    const a = rows.find((r) => r.agent_id === id);
    return {
      agentId: id,
      cli: a?.cli ?? "?",
      cwd: a?.cwd ?? "",
      title: (a?.title ?? "").replace(/\s+/g, " ").trim(),
      alive: !!a,
    };
  };
  /** One of the three channels of page `src` — a page can't post elsewhere. */
  const pageChannel = (src: unknown, chId: unknown): Channel | null => {
    try {
      const c = channelsFor(String(src)).find((x) => x.id === chId);
      return c ? store.touch(c) : null;
    } catch {
      return null;
    }
  };
  const callerAgent = async (pid: unknown) => {
    if (pid == null || pid === "") return null;
    return (await listAgentsResult()).raw.find((a) => a.pid === Number(pid)) ?? null;
  };
  /** agentId → the pid the user picked, for ids that several processes report. */
  const pins = new Map<string, number>();
  /** Fire-and-forget `ay send` to each target; returns the ids that failed. */
  /** The pid to address an agent by: `ay send/tail <agentId>` refuse when several processes report the id. */
  const agentRef = async (id: string) => {
    const { rows, raw } = await listAgentsResult();
    const pin = pins.get(id);
    if (pin && raw.some((r) => r.pid === pin && r.agent_id === id)) return String(pin);
    const row = rows.find((r) => r.agent_id === id);
    if (row?.remote) return `${row.remote}:${id}`;
    return String(row?.pid ?? id);
  };
  /**
   * `ay send` to one ref. A remote running an older `ay serve` has no
   * identity-guarded send; the user picked this agent (as the console, which
   * types unguarded, does), so retry such a remote target as plain keystrokes.
   */
  const sendTo = async (ref: string, text: string) => {
    const args = ["send", ref, "--stdin", "--raw", "--force", "--no-wait"];
    const r = await runAy(args, text);
    if (r.code === 0 || !ref.includes(":") || !/identity-guarded/.test(r.err + r.out)) return r;
    return runAy([...args, "--raw-keys"], text);
  };
  const deliver = async (targets: string[], envelope: string) => {
    const refs = new Map(
      await Promise.all(targets.map(async (id) => [id, await agentRef(id)] as const)),
    );
    const ref = (id: string) => refs.get(id)!;
    const rs = await Promise.all(targets.map((id) => sendTo(ref(id), envelope)));
    return targets.filter((_, i) => rs[i]!.code !== 0);
  };
  const pollers = new Map<string, () => void>();
  const token = () => loadOrCreateToken();
  setInterval(() => state.sweep(), 5000).unref?.();

  const wake = (tabId: string) => {
    pollers.get(tabId)?.();
    pollers.delete(tabId);
  };

  const builtScript = () => {
    const f = path.join(distDir, "agent-yes.user.js");
    return existsSync(f) ? readFileSync(f, "utf8") : null;
  };

  // Shown on the guide; set once Bun has bound the (possibly ephemeral) port.
  let hubPort = opts.port ?? DEFAULT_PORT;
  const server = Bun.serve({
    port,
    hostname: opts.host ?? "127.0.0.1",
    idleTimeout: 60,
    async fetch(req) {
      const url = new URL(req.url);
      const p = url.pathname;
      const pub = opts.publicOrigin || `${url.protocol}//${req.headers.get("host")}`;

      // ---- pages + scripts ---------------------------------------------------
      if (p === PAGE_PREFIX || p === `${PAGE_PREFIX}/` || p === `${PAGE_PREFIX}/index.html`) {
        if (p === PAGE_PREFIX) return Response.redirect(`${PAGE_PREFIX}/`, 302);
        const b = builtScript();
        // An npm install has no userscript build: install it from agent-yes.com,
        // which talks to this hub.
        if (!b) return Response.redirect(`${HOSTED_PAGE}/`, 302);
        const version = b?.match(/\/\/ @version\s+(\S+)/)?.[1] ?? null;
        return new Response(landingHtml({ pageBase: PAGE_PREFIX, version, origin: pub }), {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
      if (p.endsWith(".user.js"))
        console.log(
          `${new Date().toISOString()} get ${p.slice(PAGE_PREFIX.length + 1)} ${req.headers.get("user-agent")?.slice(0, 60) ?? ""}`,
        );
      if (p === `${PAGE_PREFIX}/agent-yes.user.js`) {
        const b = builtScript();
        if (!b) return new Response("not built — run `ay ext build`", { status: 503 });
        return new Response(b, {
          headers: {
            "content-type": "text/javascript; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      }
      if (p === `${PAGE_PREFIX}/dev.user.js`) {
        const b = builtScript();
        if (!b) return new Response("not built — run `ay ext build`", { status: 503 });
        return new Response(
          devLoader(b, `${pub}${PAGE_PREFIX}/agent-yes.user.js`, `${pub}${API_PREFIX}/version`),
          {
            headers: {
              "content-type": "text/javascript; charset=utf-8",
              "cache-control": "no-store",
            },
          },
        );
      }

      // ---- API ---------------------------------------------------------------
      if (p === ROOT_PREFIX) return Response.redirect(`${ROOT_PREFIX}/`, 302);
      if (p === `${ROOT_PREFIX}/`) {
        if (process.env.AY_EXT_GUIDE !== "1") return Response.redirect(`${PAGE_PREFIX}/`, 302);
        return new Response(guideHtml({ base: ROOT_PREFIX, origin: pub, port: hubPort }), {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": GUIDE_CSP,
            "cache-control": "no-store",
          },
        });
      }
      // The API also answers at the default base, so the agent-yes.com script and a
      // plain `ay ext eval` reach a hub that mounts its pages elsewhere.
      const api = [API_PREFIX, DEFAULT_API_PREFIX].find((a) => p.startsWith(`${a}/`));
      if (!api) return new Response("not found", { status: 404 });
      const route = p.slice(api.length + 1);
      if (!originAllowed(req.headers.get("origin")))
        return json({ error: "web pages may not call the ext API" }, 403);

      if (route === "version") {
        const f = path.join(distDir, "agent-yes.user.js");
        return json({ mtime: existsSync(f) ? statSync(f).mtimeMs : null, pid: process.pid });
      }
      if (route === "pair" && req.method === "POST") {
        // Only an extension context (no page Origin) gets here; it also must ask
        // explicitly, so a stray GET/form can't mint anything.
        if (req.headers.get("x-ay-ext-pair") !== "1")
          return json({ error: "missing pair header" }, 400);
        console.log(`${new Date().toISOString()} pair`);
        return json({ token: token() });
      }
      if (req.headers.get("x-ay-ext-token") !== token()) return json({ error: "unpaired" }, 401);

      const body = req.method === "POST" ? ((await req.json().catch(() => ({}))) as any) : {};

      switch (route) {
        case "agents": {
          const rows = await listAgents();
          return json(
            rows.map((r) => ({
              agentId: r.agent_id,
              pid: r.pid,
              cli: r.cli,
              cwd: r.cwd,
              title: (r.title ?? "").replace(/\s+/g, " ").trim(),
              status: r.status ?? r.state,
              ...(r.remote ? { remote: r.remote } : {}),
            })),
          );
        }
        case "ch": {
          // The page's three channels with live members, narrowest first.
          const page = url.searchParams.get("url") ?? "";
          let chs;
          try {
            chs = channelsFor(page);
          } catch {
            return json({ error: "url required" }, 400);
          }
          const rows = await aliveAgents();
          return json(
            chs.map((c) => {
              const last = store.history(c.id, { limit: 1 })[0];
              return {
                ...c,
                label: chLabel(c),
                members: store.members(c.id).map((id) => describe(id, rows)),
                lastAt: last?.t ?? null,
                lastFrom: last?.from.kind ?? null,
              };
            }),
          );
        }
        case "ch/history": {
          const id = url.searchParams.get("id") ?? "";
          const since = Number(url.searchParams.get("since") || 0) || undefined;
          return json(store.history(id, { since, limit: 200 }));
        }
        case "ch/join":
        case "ch/leave": {
          const c = body.ref ? store.resolve(String(body.ref)) : pageChannel(body.url, body.chId);
          if (!c) return json({ error: "unknown channel" }, 404);
          let alive = await aliveAgents();
          // An agent the console reaches on another machine: make sure the remote
          // listing is loaded before saying it isn't running anywhere.
          if (
            route === "ch/join" &&
            body.agentId &&
            !alive.some((a) => a.agent_id === String(body.agentId))
          ) {
            await refreshRemotes(true);
            alive = await aliveAgents();
          }
          const { raw } = await listAgentsResult();
          // A console drag carries the agent id and its pid (or only the pid).
          const byPid = body.pid ? raw.find((a) => a.pid === Number(body.pid)) : null;
          const caller = body.agentId || byPid ? null : await callerAgent(body.callerPid);
          const agentId = String(body.agentId ?? byPid?.agent_id ?? caller?.agent_id ?? "");
          if (!agentId) return json({ error: "agentId required (or run inside an agent)" }, 400);
          const picked = byPid?.agent_id === agentId ? byPid : null;
          const agent = picked ?? alive.find((a) => a.agent_id === agentId);
          if (route === "ch/join" && picked) pins.set(agentId, picked.pid);
          if (route === "ch/join" && !agent)
            return json(
              { error: `agent ${agentId} is not running on this host or a configured remote` },
              404,
            );
          const changed = route === "ch/join" ? store.join(c, agentId) : store.leave(c, agentId);
          if (route === "ch/join" && body.announce && agent) {
            // Dropped onto a page: tell the agent where it now listens.
            const mid = newMsgId();
            const text =
              "You were connected to this page (dragged in from the agent-yes console). " +
              "Messages in this channel now reach you; answer with the reply command.";
            const src = String(body.url ?? "");
            const title = body.title ? String(body.title) : undefined;
            const failed = await deliver(
              [agentId],
              formatEnvelope({
                id: mid,
                from: "you (browser)",
                ch: chLabel(c),
                to: store.members(c.id),
                reply: replyCmd(c),
                ctx: [],
                src: src || undefined,
                title,
                text,
                evalAllowed: false,
              }),
            );
            store.append(c, {
              mid,
              t: Date.now(),
              from: { kind: "user", label: "you" },
              text: `Connected ${agent.cli} ${agentId.slice(0, 6)} by drag and drop.`,
              src: src || undefined,
              to: failed.length ? [] : [agentId],
            });
          }
          return json({
            agentId,
            ok: true,
            changed,
            channel: { ...c, label: chLabel(c) },
            members: store.members(c.id),
          });
        }
        case "ch/send": {
          // The user, from a page, to one of that page's channels.
          const {
            tabId,
            url: src,
            title,
            chId,
            ctx,
            text,
            allowEval,
          } = body as {
            tabId: string;
            url: string;
            title?: string;
            chId: string;
            ctx: ExtCtx[];
            text: string;
            allowEval: boolean;
          };
          const c = pageChannel(src, chId);
          if (!tabId || !c)
            return json({ error: "tabId, url and one of the page's chId required" }, 400);
          const ctxs = Array.isArray(ctx) ? ctx : [];
          if (!String(text ?? "").trim() && !ctxs.length)
            return json({ error: "empty message" }, 400);
          let rows = await aliveAgents();
          // A member on a remote may be missing from a listing taken before the remote
          // one loaded: wait for that once rather than dropping the message.
          if (store.members(c.id).some((id) => !rows.some((a) => a.agent_id === id))) {
            await refreshRemotes(true);
            rows = await aliveAgents();
          }
          const targets = store.members(c.id).filter((id) => rows.some((a) => a.agent_id === id));
          const mid = newMsgId();
          // Grant before delivery: an agent may read the message (and eval) before
          // `ay send` returns. A send without the box revokes the targets' grants.
          for (const id of targets)
            state.recordMsg({
              msgId: mid,
              tabId,
              url: src,
              title,
              agentId: id,
              pid: rows.find((a) => a.agent_id === id)?.pid ?? null,
              evalAllowed: !!allowEval,
            });
          state.seeTab(tabId, src, title);
          const envelope = formatEnvelope({
            id: mid,
            from: "you (browser)",
            ch: chLabel(c),
            to: targets,
            reply: replyCmd(c),
            ctx: ctxs,
            src,
            title,
            text: String(text ?? ""),
            evalAllowed: !!allowEval,
          });
          const failed = await deliver(targets, envelope);
          for (const id of failed) state.revoke({ tabId, agentId: id }, "delivery failed");
          const entry: ChEntry = {
            mid,
            t: Date.now(),
            from: { kind: "user", label: "you" },
            text: String(text ?? ""),
            ctx: ctxs.length ? ctxs : undefined,
            src,
            to: targets.filter((id) => !failed.includes(id)),
            eval: !!allowEval || undefined,
          };
          store.append(c, entry);
          console.log(
            `${new Date().toISOString()} msg ${mid} ${c.id} → ${entry.to.length} eval=${!!allowEval}`,
          );
          return json({ entry, envelope, failed, grants: state.grantsFor(tabId) });
        }
        case "ch/say": {
          // An agent (or the owner's terminal) into a channel: every OTHER member gets it.
          const c = store.resolve(String(body.ref ?? ""));
          if (!c)
            return json(
              {
                error: `unknown channel ${body.ref} — use the id from the message's reply attribute`,
              },
              404,
            );
          const text = String(body.text ?? "");
          if (!text.trim()) return json({ error: "empty message" }, 400);
          const me = await callerAgent(body.callerPid);
          const rows = await aliveAgents();
          const targets = store
            .members(c.id)
            .filter((id) => id !== me?.agent_id && rows.some((a) => a.agent_id === id));
          const mid = newMsgId();
          const from = me ? `${me.cli} ${me.agent_id}` : "you (terminal)";
          const failed = await deliver(
            targets,
            formatEnvelope({
              id: mid,
              from,
              ch: chLabel(c),
              to: targets,
              reply: replyCmd(c),
              ctx: [],
              text,
              evalAllowed: false,
            }),
          );
          const entry: ChEntry = {
            mid,
            t: Date.now(),
            from: me
              ? {
                  kind: "agent",
                  agentId: me.agent_id,
                  label: `${me.cli} ${me.agent_id.slice(0, 6)}`,
                }
              : { kind: "user", label: "you (terminal)" },
            text,
            to: targets.filter((id) => !failed.includes(id)),
          };
          store.append(c, entry);
          return json({ entry, failed, channel: { ...c, label: chLabel(c) } });
        }
        case "ch/list": {
          const rows = await aliveAgents();
          return json(
            store.list().map((c) => ({
              ...c,
              label: chLabel(c),
              members: c.agents.map((id) => describe(id, rows)),
              messages: store.history(c.id).length,
            })),
          );
        }
        case "ch/read": {
          const c = store.resolve(String(url.searchParams.get("ref") ?? ""));
          if (!c) return json({ error: "unknown channel" }, 404);
          const n = Number(url.searchParams.get("n") || 30);
          return json({
            channel: { ...c, label: chLabel(c) },
            entries: store.history(c.id, { limit: n }),
          });
        }
        case "ch/clear": {
          const c = store.resolve(String(body.ref ?? ""));
          if (!c) return json({ error: "unknown channel" }, 404);
          store.clear(c.id);
          return json({ ok: true });
        }
        case "poll": {
          const tabId = url.searchParams.get("tab") ?? "";
          if (!tabId) return json({ error: "tab required" }, 400);
          state.seeTab(
            tabId,
            url.searchParams.get("url") ?? "",
            url.searchParams.get("title") ?? "",
          );
          let jobs = state.take(tabId);
          if (jobs.length === 0 && url.searchParams.get("wait") !== "0") {
            await new Promise<void>((res) => {
              const t = setTimeout(res, 20_000);
              pollers.get(tabId)?.();
              pollers.set(tabId, () => {
                clearTimeout(t);
                res();
              });
            });
            state.seeTab(
              tabId,
              url.searchParams.get("url") ?? "",
              url.searchParams.get("title") ?? "",
            );
            jobs = state.take(tabId);
          }
          return json({
            jobs: jobs.map((j) => ({
              jobId: j.jobId,
              agentId: j.agentId,
              code: j.code,
              timeoutMs: j.timeoutMs,
            })),
            grants: state.grantsFor(tabId),
            log: state.log.filter((e) => e.tabId === tabId).slice(-30),
          });
        }
        case "result": {
          const ok = state.finish(String(body.jobId), {
            ok: !!body.ok,
            value: body.value,
            error: body.error,
            logs: body.logs,
          });
          return json({ ok });
        }
        case "eval": {
          const { ref, code, timeoutMs = 30_000, callerPid = null, callerAgentId = null } = body;
          if (!ref || typeof code !== "string")
            return json({ error: "ref and code required" }, 400);
          state.sweep();
          const r = state.resolveGrant(String(ref), {
            pid: callerPid == null || callerPid === "" ? null : Number(callerPid),
            agentId: callerAgentId,
          });
          if ("error" in r) return json({ ok: false, error: r.error }, r.status);
          const jobId = newMsgId() + newMsgId();
          const done = state.enqueue(r.grant, jobId, code, Number(timeoutMs));
          wake(r.grant.tabId);
          const res = await done;
          console.log(`${new Date().toISOString()} eval ${ref} ok=${res.ok}`);
          return json(res, res.ok ? 200 : 422);
        }
        case "revoke": {
          const n = state.revoke(
            { tabId: body.tabId, agentId: body.agentId, msgId: body.ref ?? body.msgId },
            body.why ?? "revoked by user",
          );
          if (body.tabId) wake(body.tabId);
          return json({ revoked: n });
        }
        case "term/send": {
          // Type straight into a connected agent's terminal (the panel's agent tab).
          const agentId = String(body.agentId ?? "");
          const text = String(body.text ?? "");
          if (!/^[0-9a-f]{6,}$/.test(agentId) || !text.trim())
            return json({ error: "agentId and text required" }, 400);
          let chs: Channel[] = [];
          try {
            chs = channelsFor(String(body.url ?? ""));
          } catch {}
          if (!chs.some((c) => store.members(c.id).includes(agentId)))
            return json({ error: "that agent isn't connected to this page" }, 403);
          const r = await sendTo(await agentRef(agentId), text);
          console.log(`${new Date().toISOString()} term ${agentId.slice(0, 6)} ok=${r.code === 0}`);
          return r.code === 0
            ? json({ ok: true })
            : json({ error: (r.err || r.out).trim().split("\n")[0] || "send failed" }, 502);
        }
        case "tail": {
          const agentId = url.searchParams.get("agent") ?? "";
          if (!/^[0-9a-f]{6,}$/.test(agentId)) return json({ error: "agent required" }, 400);
          const r = await runAy([
            "tail",
            await agentRef(agentId),
            "--plain",
            "-n",
            url.searchParams.get("n") ?? "40",
          ]);
          return json({ text: r.out });
        }
        case "state":
          state.sweep();
          return json(state.snapshot());
      }
      return json({ error: `no route ${route}` }, 404);
    },
  });
  hubPort = server.port ?? hubPort;
  return { server, state, port: server.port };
}
