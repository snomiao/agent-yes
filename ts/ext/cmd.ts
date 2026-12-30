// `ay ext …` — the browser bridge. See docs/ext.md.

import { spawn, spawnSync } from "child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import { ownCwd, ownEnv, ownValue } from "../ownEnv.ts";
import { programInPath } from "../windowsPrograms.ts";
import {
  API_PREFIX,
  DEFAULT_PORT,
  PAGE_PREFIX,
  ROOT_PREFIX,
  extHome,
  findDistDir,
  HOSTED_PAGE,
  loadOrCreateToken,
  startHub,
} from "./hub.ts";
import { ownFetch } from "../ownFetch.ts";

const HELP = `Usage: ay ext <command> [args]

Talk to agents from any web page: an in-page ay console (userscript) sends the
selection + your message to an agent, and can grant that agent eval in the tab.

Commands:
  up                     build if needed, start the hub, mount it on the tailnet; prints the URL
  down                   unmount from the tailnet and stop the hub
  status                 hub, mounts, build, URL
  dev                    up + rebuild the userscript on every change (foreground)
  build                  build ext/dist/agent-yes.user.js
  serve [--port N]       run the hub in the foreground (default port ${DEFAULT_PORT})
  eval <ref> <code|->    run JS in the tab behind message/tab <ref>; prints JSON
  ls                     connected tabs and eval grants
  revoke <ref>           end the eval grant behind <ref>
  unpair                 rotate the token: every paired browser must pair again

Channels (every page has three: url — this exact URL incl. #hash, origin, all):
  say <ch> <text|->      post into a channel; every other member agent gets it
  ch [ls] [--json]       channels, members, message counts
  ch read <ch> [-n N]    recent history
  ch join <ch> [agent]   subscribe an agent (default: the calling agent)
  ch leave <ch> [agent]  unsubscribe
  ch clear <ch>          wipe a channel's history
  <ch> is the id from a message's reply='ay ext say <id> …' (u-…, o-…), "all",
  url:<url>, origin:<origin>, or a bare http(s) URL (its url channel).

eval:
  <ref> is the id in <ay-msg-ID> (also in the eval="…" attribute). The code runs
  as an async function body in that tab; a bare expression returns its value.
  Helpers: $(sel) $$(sel) sleep(ms) waitFor(sel, ms) md(el) log(...)
  --timeout <ms>  default 30000      --raw  print only the value
  It works only while the user's grant is live, and only for the agent the
  message was sent to.

Environment:
  AY_EXT_BASE=/path     mount base (default /agent-yes): <base>/ext/, <base>/api/ext/
  AY_EXT_GUIDE=1        also serve the self-hosted guide at <base>/
  AY_EXT_CONSOLE=<url>  also mount that \`ay serve\` console at <base>/w/
  AY_EXT_PORT=N         hub port (default ${DEFAULT_PORT})

Examples:
  ay ext eval 7f3a91c2 'document.title'
  ay ext eval 7f3a91c2 - <<'JS'
  $('#q').value = 'hello'; $('form').submit(); return 'ok'
  JS
`;

const port = () => Number(process.env.AY_EXT_PORT || DEFAULT_PORT);
const local = () => `http://127.0.0.1:${port()}`;
const pidFile = () => path.join(extHome(), "hub.pid");
const logFile = () => path.join(extHome(), "hub.log");

async function api(
  route: string,
  body?: unknown,
  timeoutMs = 10_000,
): Promise<{ status: number; data: any }> {
  const r = await ownFetch(`${local()}${API_PREFIX}/${route}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", "x-ay-ext-token": loadOrCreateToken() },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}

async function hubUp(): Promise<boolean> {
  try {
    const r = await ownFetch(`${local()}${API_PREFIX}/version`, {
      signal: AbortSignal.timeout(1500),
    });
    return r.ok;
  } catch {
    return false;
  }
}

export function tailnetHost(): string | null {
  const r = spawnSync(programInPath("tailscale"), ["status", "--json"], {
    encoding: "utf8",
    env: ownEnv(),
  });
  if (r.status !== 0) return null;
  try {
    return (JSON.parse(r.stdout).Self?.DNSName ?? "").replace(/\.$/, "") || null;
  } catch {
    return null;
  }
}

function publicBase(): string {
  const h = ownValue("AY_EXT_ORIGIN") || (tailnetHost() ? `https://${tailnetHost()}` : local());
  return h.replace(/\/$/, "");
}

function extDir(): string {
  return path.dirname(findDistDir());
}

function build(watch = false): number {
  const dir = extDir();
  if (!existsSync(path.join(dir, "vite.config.ts"))) {
    console.error(`ay ext: no userscript source at ${dir}`);
    return 1;
  }
  if (!existsSync(path.join(dir, "node_modules"))) {
    const i = spawnSync("bun", ["install"], { cwd: dir, stdio: "inherit", env: ownEnv() });
    if (i.status !== 0) return i.status ?? 1;
  }
  const r = spawnSync("bun", ["x", "vite", "build", ...(watch ? ["--watch"] : [])], {
    cwd: dir,
    stdio: "inherit",
    env: { ...ownEnv(), AY_EXT_ORIGIN: publicBase(), AY_EXT_BASE: ROOT_PREFIX },
  });
  return r.status ?? 1;
}

/**
 * tailscale serve mounts. The page + API always; with AY_EXT_GUIDE=1 the hub also
 * takes <base>/ (the self-hosted guide), and AY_EXT_CONSOLE=<url> puts that
 * `ay serve` console at <base>/w/ — a whole self-hosted deployment under one base.
 * The mounts stay, so not to where a .env file points.
 */
function mounts(): [string, string][] {
  const hub = (p: string): [string, string] => [p, `http://127.0.0.1:${port()}${p}`];
  const m = [hub(PAGE_PREFIX), hub(API_PREFIX)];
  if (process.env.AY_EXT_GUIDE === "1") m.push(hub(ROOT_PREFIX));
  const consoleUrl = ownValue("AY_EXT_CONSOLE");
  if (consoleUrl) m.push([`${ROOT_PREFIX}/w`, consoleUrl]);
  return m;
}

function mount(on: boolean): boolean {
  let ok = true;
  for (const [prefix, target] of mounts()) {
    const args = on
      ? ["serve", "--bg", "--set-path", prefix, target]
      : ["serve", "--https=443", "--set-path", prefix, "off"];
    const r = spawnSync(programInPath("tailscale"), args, { encoding: "utf8", env: ownEnv() });
    if (r.status !== 0) {
      ok = false;
      console.error(`tailscale ${args.join(" ")}: ${(r.stderr || r.stdout).trim()}`);
    }
  }
  return ok;
}

async function up(): Promise<number> {
  // A checkout builds its own userscript; an npm install has no source and uses
  // the one on agent-yes.com, which talks to this hub on 127.0.0.1.
  const hosted = !existsSync(path.join(extDir(), "vite.config.ts"));
  if (!hosted && !existsSync(path.join(findDistDir(), "agent-yes.user.js"))) {
    const b = build();
    if (b !== 0) return b;
  }
  if (!(await hubUp())) {
    mkdirSync(extHome(), { recursive: true });
    const fd = openSync(logFile(), "a");
    const child = spawn(process.execPath, [process.argv[1]!, "ext", "serve"], {
      detached: true,
      stdio: ["ignore", fd, fd],
      // It runs on, for the agents of this home, where this command then looks for
      // it: with these settings also from a .env file, but not with the rest of one.
      env: {
        ...ownEnv(process.env, /^(AY_EXT_(PORT|BASE|GUIDE)|AGENT_YES_HOME)$/),
        AGENT_YES_PID: "",
      },
      cwd: ownCwd(),
    });
    child.unref();
    closeSync(fd);
    for (let i = 0; i < 40 && !(await hubUp()); i++) await Bun.sleep(150);
    if (!(await hubUp())) {
      console.error(`ay ext: hub did not start — see ${logFile()}`);
      return 1;
    }
    // The pid of whatever answers on the port (a failed start must not overwrite it).
    try {
      const v = (await (await ownFetch(`${local()}${API_PREFIX}/version`)).json()) as {
        pid?: number;
      };
      writeFileSync(pidFile(), `${v.pid ?? child.pid}\n`);
    } catch {}
  }
  if (hosted) {
    console.log(`ay ext hub is up on ${local()}${ROOT_PREFIX}/`);
    console.log(`install the userscript from ${HOSTED_PAGE}/`);
    return 0;
  }
  if (tailnetHost()) mount(true);
  console.log(`ay ext is up: ${publicBase()}${PAGE_PREFIX}/`);
  return 0;
}

async function down(): Promise<number> {
  if (tailnetHost()) mount(false);
  // Ask the hub on our port for its pid: the pid file can name a start that
  // failed (port in use) while an older hub keeps serving.
  const pids = new Set<number>();
  try {
    const r = await ownFetch(`${local()}${API_PREFIX}/version`, {
      signal: AbortSignal.timeout(1500),
    });
    const pid = Number(((await r.json()) as { pid?: number }).pid);
    if (pid) pids.add(pid);
  } catch {}
  if (existsSync(pidFile())) pids.add(Number(readFileSync(pidFile(), "utf8").trim()));
  for (const pid of pids)
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  for (let i = 0; i < 30 && (await hubUp()); i++) await Bun.sleep(100);
  console.log("ay ext is down");
  return 0;
}

function fmtAgo(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`;
}

export async function cmdExt(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case undefined:
    case "help":
    case "-h":
    case "--help":
      process.stdout.write(HELP);
      return 0;
    case "serve": {
      const i = rest.indexOf("--port");
      const h = startHub({
        port: i >= 0 ? Number(rest[i + 1]) : port(),
        publicOrigin: publicBase(),
      });
      console.log(`ay ext hub on http://127.0.0.1:${h.port}${PAGE_PREFIX}/`);
      await new Promise(() => {});
      return 0;
    }
    case "build":
      return build(rest.includes("--watch"));
    case "up":
      return up();
    case "down":
      return down();
    case "dev": {
      const u = await up();
      if (u !== 0) return u;
      console.log(`dev loader: ${publicBase()}${PAGE_PREFIX}/dev.user.js — rebuilding on change`);
      return build(true);
    }
    case "status": {
      const running = await hubUp();
      const built = existsSync(path.join(findDistDir(), "agent-yes.user.js"));
      const ts =
        spawnSync(programInPath("tailscale"), ["serve", "status"], {
          encoding: "utf8",
          env: ownEnv(),
        }).stdout ?? "";
      console.log(`hub:     ${running ? `running on ${local()}` : "stopped"}`);
      console.log(`build:   ${built ? findDistDir() : "not built"}`);
      console.log(
        `tailnet: ${ts.includes(PAGE_PREFIX) && ts.includes(API_PREFIX) ? "mounted" : "not mounted"}`,
      );
      console.log(`url:     ${publicBase()}${PAGE_PREFIX}/`);
      return running ? 0 : 1;
    }
    case "unpair":
      loadOrCreateToken(true);
      console.log("token rotated — every browser must reopen the ext page to pair again");
      return 0;
    case "ls": {
      if (!(await hubUp())) return (console.error("ay ext: hub is not running (ay ext up)"), 1);
      const { data } = await api("state");
      if (rest.includes("--json")) return (console.log(JSON.stringify(data, null, 2)), 0);
      const now = Date.now();
      console.log(`tabs (${data.tabs.length})`);
      for (const t of data.tabs)
        console.log(`  ${t.tabId}  ${t.url}  seen ${fmtAgo(now - t.lastSeen)} ago`);
      console.log(`grants (${data.grants.length})`);
      for (const g of data.grants)
        console.log(
          `  tab ${g.tabId} → agent ${g.agentId}  ${g.origin}  msgs ${g.msgIds.join(",")}  expires in ${fmtAgo(g.expiresAt - now)}`,
        );
      return 0;
    }
    case "say": {
      const [ref, ...parts] = rest;
      let text = parts.join(" ");
      if (!ref || !text) return (console.error("usage: ay ext say <ch> <text|->"), 1);
      if (text === "-") text = await new Response(Bun.stdin.stream()).text();
      if (!(await hubUp())) return (console.error("ay ext: hub is not running (ay ext up)"), 1);
      const { status, data } = await api(
        "ch/say",
        { ref, text, callerPid: process.env.AGENT_YES_PID || null },
        60_000,
      );
      if (status !== 200) return (console.error(`ay ext say: ${data.error ?? status}`), 1);
      const { audience } = await import("./envelope.ts");
      console.log(
        `→ ${data.channel.label}: delivered to ${audience(data.entry.to)}${data.failed.length ? `; failed: ${data.failed.join(", ")}` : ""}`,
      );
      return 0;
    }
    case "ch": {
      if (!(await hubUp())) return (console.error("ay ext: hub is not running (ay ext up)"), 1);
      const [op = "ls", ref, arg] = rest;
      const { audience } = await import("./envelope.ts");
      if (op === "ls" || op === "--json") {
        const { data } = await api("ch/list");
        if (rest.includes("--json")) return (console.log(JSON.stringify(data, null, 2)), 0);
        if (!data.length)
          console.log("no channels yet — send from a page, or: ay ext ch join <url>");
        for (const c of data)
          console.log(
            `${c.id.padEnd(10)} ${c.label}\n           ${c.messages} msgs · members: ${c.members.map((m: any) => `${m.cli} ${m.agentId.slice(0, 6)}`).join(", ") || "none"}`,
          );
        return 0;
      }
      if (!ref) return (console.error(`usage: ay ext ch ${op} <ch>`), 1);
      if (op === "read") {
        const i = rest.indexOf("-n");
        const n = i >= 0 ? Number(rest[i + 1]) : 30;
        const { status, data } = await api(`ch/read?ref=${encodeURIComponent(ref)}&n=${n}`);
        if (status !== 200) return (console.error(`ay ext ch read: ${data.error}`), 1);
        console.log(`# ${data.channel.label} (${data.channel.id})`);
        for (const e of data.entries) {
          const sel = e.ctx?.length ? ` [+${e.ctx.length} selection]` : "";
          console.log(
            `${new Date(e.t).toLocaleTimeString()} ${e.from.label}${sel} → ${audience(e.to)}\n  ${e.text.replace(/\n/g, "\n  ")}`,
          );
        }
        return 0;
      }
      if (op === "join" || op === "leave") {
        const { status, data } = await api(`ch/${op}`, {
          ref,
          agentId: arg,
          callerPid: process.env.AGENT_YES_PID || null,
        });
        if (status !== 200) return (console.error(`ay ext ch ${op}: ${data.error}`), 1);
        console.log(
          `${op === "join" ? "joined" : "left"} ${data.channel.label} (${data.channel.id}) — members: ${audience(data.members)}`,
        );
        return 0;
      }
      if (op === "clear") {
        const { status, data } = await api("ch/clear", { ref });
        if (status !== 200) return (console.error(`ay ext ch clear: ${data.error}`), 1);
        console.log("cleared");
        return 0;
      }
      return (console.error(`ay ext ch: unknown op ${op}`), 1);
    }
    case "revoke": {
      const ref = rest[0];
      if (!ref) return (console.error("usage: ay ext revoke <msg-id|tab-id>"), 1);
      const { data } = await api(
        "revoke",
        /^[0-9a-f]{8}$/.test(ref)
          ? { ref, why: "revoked via CLI" }
          : { tabId: ref, why: "revoked via CLI" },
      );
      console.log(`revoked ${data.revoked ?? 0} grant(s)`);
      return data.revoked ? 0 : 1;
    }
    case "eval": {
      const args = [...rest];
      let timeoutMs = 30_000;
      let raw = false;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--timeout") {
          timeoutMs = Number(args[i + 1]);
          args.splice(i, 2);
          i--;
        } else if (args[i] === "--raw") {
          raw = true;
          args.splice(i, 1);
          i--;
        }
      }
      const [ref, ...codeParts] = args;
      let code = codeParts.join(" ");
      if (!ref || !code) return (console.error("usage: ay ext eval <ref> <code|->"), 1);
      if (code === "-") code = await new Response(Bun.stdin.stream()).text();
      if (!(await hubUp())) return (console.error("ay ext: hub is not running (ay ext up)"), 1);
      const { status, data } = await api(
        "eval",
        { ref, code, timeoutMs, callerPid: process.env.AGENT_YES_PID || null },
        timeoutMs + 5000,
      );
      if (raw && data.ok) {
        console.log(
          typeof data.value === "string" ? data.value : JSON.stringify(data.value, null, 2),
        );
      } else console.log(JSON.stringify(data, null, 2));
      return status === 200 && data.ok ? 0 : 1;
    }
  }
  console.error(`ay ext: unknown command ${sub}\n`);
  process.stdout.write(HELP);
  return 1;
}
