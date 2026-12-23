// The self-hosted guide (<base>/, with AY_EXT_GUIDE=1): how to run agent-yes
// with every byte on your own server — console, API, ext hub — and nothing sent
// to agent-yes.com or any other third party. Served with a CSP that forbids
// every other origin, so the page itself is proof of what it says.

import { PAGE_CSS } from "./landing.ts";

/** Response headers for the guide: this page may load nothing from elsewhere. */
export const GUIDE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; " +
  "connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'";

const esc = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export function guideHtml(o: { base: string; origin: string; port: number }): string {
  const base = esc(o.base);
  const origin = esc(o.origin);
  const host = esc(o.origin.replace(/^https?:\/\//, ""));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>agent-yes, self-hosted</title>
<style>${PAGE_CSS}
.hero{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;margin:18px 0}
.hero a.card{display:block;text-decoration:none;color:inherit;margin:0}
.hero a.card:hover{border-color:var(--acc)}
.hero b{display:block;font-size:16px;margin-bottom:2px}
.flow{font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre;overflow-x:auto;background:var(--code);border-radius:8px;padding:14px}
td:first-child{white-space:nowrap;word-break:normal}
.ok{color:var(--acc)}.warn{color:var(--warn)}
</style>
</head>
<body>
<main>
<h1>agent-yes, self-hosted</h1>
<p class="sub">Everything on this host, under <code>${base}/</code>: the console, its API and the browser
extension's hub. In the setup below, nothing goes to agent-yes.com or any other third party: no
signaling, no metrics, no update checks.</p>

<div class="hero">
  <a class="card" href="${base}/w/"><b>Console →</b><span class="mut">Your agents: list, terminals, send, spawn. <code>${base}/w/</code></span></a>
  <a class="card" href="${base}/ext/"><b>Browser extension →</b><span class="mut">An ay console on every web page; drag agents in from the console. <code>${base}/ext/</code></span></a>
</div>

<h2>What talks to what</h2>
<div class="flow">browser ──https──▶ ${host}${base}/w/        ay serve --port N   (console + /api, same origin)
browser ──https──▶ ${host}${base}/ext/      ay ext hub :${o.port}      (userscript, pairing, channels)
                       │
                       └── both run on this machine and talk to agents through local files and
                           sockets under ~/.agent-yes; no outbound connections</div>
<p class="mut">The console in this mode talks only to its own origin over HTTP. There is no WebRTC
room, so there is nothing to signal and no STUN.</p>

<h2>Run it</h2>
<ol class="steps">
<li><b>Install</b> the CLI and turn off the update check. It is the only thing that contacts the npm registry.
<pre>npm i -g agent-yes        # or build from source: bun install &amp;&amp; bun run build &amp;&amp; bun link
export AGENT_YES_NO_UPDATE=1   # put it where your daemons inherit it</pre></li>
<li><b>Console</b>: HTTP only, bound to loopback.
<pre>ay serve --port 5263</pre></li>
<li><b>HTTPS in front.</b> Use it even when the browser and the server are the same machine (see below).
<pre># tailnet (this page):
tailscale serve --bg --set-path ${base}/w http://127.0.0.1:5263

# or local-only HTTPS with Portless (https://agent-yes.localhost/):
ay serve --local</pre></li>
<li><b>Extension hub</b>: serves this guide, the userscript and its API, and mounts the console under the same base.
<pre>AY_EXT_BASE=${base} AY_EXT_GUIDE=1 AY_EXT_CONSOLE=http://127.0.0.1:5263 ay ext up</pre></li>
<li><b>Install the userscript</b> from <a href="${base}/ext/">${base}/ext/</a> (ScriptCat, Tampermonkey or
Violentmonkey). It pairs when that page loads.</li>
</ol>

<h2>Why HTTPS, even locally</h2>
<div class="card">
<ul>
<li>The console token and your agents' terminals cross the wire. Over plain HTTP, anything on the
path can read or rewrite them and type into your agents: another process, a browser extension
proxy, a captive Wi-Fi, a LAN neighbour.</li>
<li>Browsers keep service workers, clipboard and WebRTC for secure contexts.</li>
<li><a href="https://tailscale.com/kb/1312/serve">tailscale serve</a> gives you a real certificate on the tailnet.
Portless gives <code>https://agent-yes.localhost/</code> on one machine. Both keep the HTTP server on loopback.</li>
</ul>
</div>

<h2>Staying local: what to leave off</h2>
<p class="mut">These features exist, but each reaches a server outside this host. Leave them off for a fully local setup.</p>
<table>
<tr><th>Feature</th><th>Reaches</th><th>Local setup</th></tr>
<tr><td>Agent update check</td><td>registry.npmjs.org</td><td class="ok">off with <code>AGENT_YES_NO_UPDATE=1</code> (skipped automatically in a git checkout)</td></tr>
<tr><td>Native binary download</td><td>github.com releases</td><td class="ok">only when no <code>ayrs</code> binary is installed; build it with <code>cd rs &amp;&amp; cargo build --release</code></td></tr>
<tr><td><code>ay serve --webrtc</code></td><td>signaling at s.agent-yes.com; STUN at Google and Cloudflare</td><td class="warn">don't use it. <code>--sighost</code> moves signaling to your own Worker, but STUN is still hard-coded today</td></tr>
<tr><td>Console: share an agent</td><td>s.agent-yes.com</td><td class="warn">don't use it</td></tr>
<tr><td>Console: expose a port</td><td>agent-yes.com relay</td><td class="warn">don't use it</td></tr>
<tr><td>Console: codehost rooms</td><td>signal.codehost.dev, Google STUN</td><td class="warn">opt-in; don't add one</td></tr>
<tr><td><code>ay serve --mcp</code></td><td>agent-yes.com/mcp</td><td class="ok">off unless passed</td></tr>
<tr><td>TURN</td><td>rtc.live.cloudflare.com</td><td class="ok">off unless <code>CF_TURN_KEY_ID</code> / <code>CF_TURN_API_TOKEN</code> are set</td></tr>
<tr><td>Message webhook</td><td>your URL</td><td class="ok">off unless <code>AGENT_YES_MESSAGE_WEBHOOK</code> is set</td></tr>
</table>
<p class="mut">There is no telemetry, analytics or crash reporting. The console's performance beacon posts to
its own <code>/api</code> and lands in <code>~/.agent-yes/perf-beacons.jsonl</code>.</p>

<h2>Check it yourself</h2>
<div class="card">
<p>This page is served with <code>Content-Security-Policy: default-src 'none'</code>, so it cannot load anything
from another origin. Open your browser's network panel on the console and the extension pages: every
request goes to <code>${origin}</code>.</p>
<p class="mut" id="sw"></p>
</div>
</main>
<script>
// Older layouts served the console at ${base}/ itself; its service worker would
// still answer for this page and ${base}/ext/. Drop that registration.
(async () => {
  try {
    const regs = await navigator.serviceWorker?.getRegistrations?.() ?? [];
    const stale = regs.filter((r) => new URL(r.scope).pathname === ${JSON.stringify(`${o.base}/`)});
    for (const r of stale) await r.unregister();
    if (stale.length) document.getElementById("sw").textContent =
      "Removed an old service worker that answered for " + ${JSON.stringify(`${o.base}/`)} + ".";
  } catch {}
})();
</script>
</body>
</html>`;
}
