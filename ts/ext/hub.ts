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
import { formatEnvelope, newMsgId, type ExtCtx } from "./envelope.ts";
import { landingHtml } from "./landing.ts";
import { ExtState } from "./state.ts";

export const DEFAULT_PORT = 5262;
export const PAGE_PREFIX = "/agent-yes/ext";
export const API_PREFIX = "/agent-yes/api/ext";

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

function ayBin(): string {
  return process.env.AY_EXT_AY_BIN || "ay";
}

async function runAy(args: string[], stdin?: string, timeoutMs = 30_000) {
  const p = Bun.spawn([ayBin(), ...args], {
    stdin: stdin == null ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AGENT_YES_PID: "", NO_COLOR: "1" },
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
};

let agentsCache: { at: number; rows: AgentRow[] } | null = null;
async function listAgents(): Promise<AgentRow[]> {
  if (agentsCache && Date.now() - agentsCache.at < 3000) return agentsCache.rows;
  const r = await runAy(["ls", "--json", "--active", "--local"]);
  let rows: AgentRow[] = [];
  try {
    rows = JSON.parse(r.out);
  } catch {}
  agentsCache = { at: Date.now(), rows };
  return rows;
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
  const m = built.match(/\/\/ ==UserScript==[\s\S]*?\/\/ ==\/UserScript==/);
  if (!m) throw new Error("built userscript has no metadata block");
  const meta = m[0]
    .replace(/^(\/\/ @name\s+)(.*)$/m, "$1$2 (dev)")
    .replace(/^\/\/ @(updateURL|downloadURL).*\n/gm, "")
    .replace(/^(\/\/ @namespace\s+)(.*)$/m, "$1$2/dev");
  return `${meta}

// Dev loader: fetches the latest build on every page load, so a \`vite build --watch\`
// rebuild is live on the next reload — no reinstall.
(function () {
  "use strict";
  const url = ${JSON.stringify(scriptUrl)} + "?t=" + Date.now();
  GM_xmlhttpRequest({
    method: "GET",
    url,
    headers: { "cache-control": "no-cache" },
    onload(r) {
      if (r.status !== 200) return console.warn("[ay ext dev] build fetch", r.status);
      const body = r.responseText.replace(/\\/\\/ ==UserScript==[\\s\\S]*?\\/\\/ ==\\/UserScript==/, "");
      try { eval(body); } catch (e) { console.error("[ay ext dev] eval failed", e); }
    },
    onerror(e) { console.warn("[ay ext dev] hub unreachable", e); },
  });
  void ${JSON.stringify(versionUrl)};
})();
`;
}

export type HubOpts = { port?: number; host?: string; distDir?: string; publicOrigin?: string };

export function startHub(opts: HubOpts = {}) {
  const port = opts.port ?? DEFAULT_PORT;
  const distDir = opts.distDir ?? findDistDir();
  const state = new ExtState();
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
      if (!p.startsWith(`${API_PREFIX}/`)) return new Response("not found", { status: 404 });
      const route = p.slice(API_PREFIX.length + 1);
      if (!originAllowed(req.headers.get("origin")))
        return json({ error: "web pages may not call the ext API" }, 403);

      if (route === "version") {
        const f = path.join(distDir, "agent-yes.user.js");
        return json({ mtime: existsSync(f) ? statSync(f).mtimeMs : null });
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
            })),
          );
        }
        case "msg": {
          const {
            tabId,
            url: src,
            title,
            agentId,
            ctx,
            text,
            allowEval,
          } = body as {
            tabId: string;
            url: string;
            title?: string;
            agentId: string;
            ctx: ExtCtx[];
            text: string;
            allowEval: boolean;
          };
          if (!tabId || !src || !agentId)
            return json({ error: "tabId, url, agentId required" }, 400);
          const agent = (await listAgents()).find((a) => a.agent_id === agentId);
          if (!agent) return json({ error: `agent ${agentId} is not running` }, 404);
          const msgId = newMsgId();
          const envelope = formatEnvelope({
            id: msgId,
            ctx: Array.isArray(ctx) ? ctx : [],
            src,
            title,
            text: String(text ?? ""),
            evalAllowed: !!allowEval,
          });
          // Grant before delivery: an agent may read the message (and eval) before
          // `ay send` returns. Fire-and-forget so a busy agent can't stall the page.
          const grant = state.recordMsg({
            msgId,
            tabId,
            url: src,
            title,
            agentId,
            pid: agent.pid,
            evalAllowed: !!allowEval,
          });
          const r = await runAy(
            ["send", agentId, "--stdin", "--raw", "--force", "--no-wait"],
            envelope,
          );
          if (r.code !== 0) {
            state.revoke({ msgId }, "delivery failed");
            return json({ error: (r.err || r.out).trim() || `ay send exited ${r.code}` }, 502);
          }
          console.log(`${new Date().toISOString()} msg ${msgId} → ${agentId} eval=${!!allowEval}`);
          return json({
            msgId,
            envelope,
            grant: grant && { ...grant, expiresAt: state.expiresAt(grant) },
          });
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
        case "tail": {
          const agentId = url.searchParams.get("agent") ?? "";
          if (!/^[0-9a-f]{6,}$/.test(agentId)) return json({ error: "agent required" }, 400);
          const r = await runAy([
            "tail",
            agentId,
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
  return { server, state, port: server.port };
}
