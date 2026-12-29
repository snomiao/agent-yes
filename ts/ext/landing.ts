// The hub's landing page (<base>/ext/). Static HTML; the installed userscript
// recognises it by <meta name="ay-ext-landing"> and fills in the live parts
// (pair status, connected tabs, grants) because only it holds the token.

/** Shared by the ext page and the self-hosted guide. */
export const PAGE_CSS = `:root{--bg:#f7f7f5;--fg:#1c1c1a;--mut:#6b6b66;--card:#fff;--line:#e3e2dc;--acc:#2f6f4f;--acc-fg:#fff;--warn:#9a5b00;--bad:#a33;--code:#efeee9}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#151514;--fg:#ecebe6;--mut:#9a9993;--card:#1f1f1d;--line:#33322f;--acc:#5fb48a;--acc-fg:#0d1a13;--warn:#e0a54a;--bad:#e07070;--code:#2a2a27}}
:root[data-theme="dark"]{--bg:#151514;--fg:#ecebe6;--mut:#9a9993;--card:#1f1f1d;--line:#33322f;--acc:#5fb48a;--acc-fg:#0d1a13;--warn:#e0a54a;--bad:#e07070;--code:#2a2a27}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:860px;margin:0 auto;padding:32px 16px 80px}
h1{font-size:28px;margin:0 0 4px}h2{font-size:18px;margin:32px 0 10px}
.sub{color:var(--mut);margin:0 0 24px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px;margin:12px 0}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
a.btn,button.btn{display:inline-block;background:var(--acc);color:var(--acc-fg);border:0;border-radius:8px;padding:9px 14px;font-weight:600;text-decoration:none;cursor:pointer;font-size:14px}
a.btn.alt{background:transparent;color:var(--fg);border:1px solid var(--line)}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;background:var(--code);border-radius:5px}
code{padding:1px 5px}pre{padding:12px;overflow-x:auto;margin:8px 0}
ol.steps{padding-left:0;list-style:none;counter-reset:s;margin:0}
ol.steps li{counter-increment:s;padding:8px 0 8px 36px;position:relative;border-top:1px solid var(--line)}
ol.steps li:first-child{border-top:0}
ol.steps li::before{content:counter(s);position:absolute;left:0;top:8px;width:24px;height:24px;border-radius:50%;border:1px solid var(--line);text-align:center;font-size:12px;line-height:22px;color:var(--mut)}
ol.steps li.done::before{content:"✓";background:var(--acc);color:var(--acc-fg);border-color:var(--acc)}
.pill{display:inline-block;padding:2px 9px;border-radius:99px;font-size:12px;border:1px solid var(--line);color:var(--mut)}
.pill.ok{border-color:var(--acc);color:var(--acc)}.pill.warn{border-color:var(--warn);color:var(--warn)}
table{width:100%;border-collapse:collapse;font-size:13px}td,th{text-align:left;padding:6px 4px;border-top:1px solid var(--line);vertical-align:top;word-break:break-all}
th{color:var(--mut);font-weight:500}
.try{border-left:3px solid var(--acc);padding:4px 14px}
.mut{color:var(--mut)}
a{color:var(--acc)}
.hint{margin:10px 0 0;padding:8px 10px;border:1px solid var(--warn);border-radius:8px;color:var(--warn)}
`;

export function landingHtml(o: {
  pageBase: string;
  version: string | null;
  origin: string;
  /** The agent-yes.com copy: no dev build, and the hub runs on the visitor's machine. */
  hosted?: boolean;
}): string {
  // Managers watch these pages for `#url=` and open their own install dialog,
  // which works even when navigation interception of *.user.js does not.
  const via = (f: string) =>
    `https://www.tampermonkey.net/script_installation.php#url=${o.origin}${o.pageBase}/${f}`;
  const v = o.version ? `v${o.version}` : "not built";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="ay-ext-landing" content="1">
<title>ay ext</title>
<style>
${PAGE_CSS}</style>
</head>
<body>
<main>
<h1>ay ext</h1>
<p class="sub">An ay console on every web page: select content, send it to an agent, and optionally let that agent run JavaScript in the tab. <span class="pill">${v}</span></p>

<div class="card">
  <div class="row" style="justify-content:space-between">
    <div><strong>This browser</strong> <span id="ay-ext-status" class="pill warn">userscript not detected</span></div>
    <div class="row">
      <a class="btn" href="${o.pageBase}/agent-yes.user.js">Install</a>
${o.hosted ? "" : `      <a class="btn alt" href="${o.pageBase}/dev.user.js">Install dev build</a>\n`}
    </div>
  </div>
  <p id="ay-ext-hint" class="hint" hidden></p>
  <p class="mut" style="margin:10px 0 0">Install shows raw code instead of an install dialog? Use the manager's install page: <a href="${via("agent-yes.user.js")}">install</a>${o.hosted ? "" : ` · <a href="${via("dev.user.js")}">install dev build</a>`} (works with Tampermonkey and ScriptCat).</p>
  <p class="mut" style="margin:10px 0 0">Needs ScriptCat, Tampermonkey or Violentmonkey. In Chrome, the manager also needs “Allow User Scripts” turned on in its extension details. Still “userscript not detected” after installing or updating? Check that the script is switched on in the manager, then reload.${o.hosted ? "" : " The dev build fetches the latest build on every page load."}</p>
</div>

<h2>How to use it</h2>
<div class="card">
<ol class="steps" id="ay-ext-steps">
${
  o.hosted
    ? `  <li data-step="install"><strong>Install</strong> the userscript (button above), then reload this page.</li>
  <li data-step="console"><strong>Open your <a href="/w/">agent-yes console</a></strong> and connect your agents there as usual. The ext reaches them through that tab (it keeps one open), over the console's own end-to-end encrypted connections, and asks once per site before using them.</li>
  <li data-step="hub"><strong>Optional: a hub on this computer</strong>, for agents your console can't reach, or to skip the console tab. Everything stays on <code>127.0.0.1</code>.
<pre>npm i -g agent-yes
ay ext up</pre></li>`
    : `  <li data-step="install"><strong>Install</strong> the userscript (button above). It pairs with this hub the first time this page loads.</li>`
}
  <li data-step="open"><strong>Open the panel</strong> on any page: the <code>ay</code> button at the bottom right, or <kbd>Alt</kbd>+<kbd>A</kbd>. Drag its header to move it.</li>
  <li data-step="connect"><strong>Connect an agent</strong>: drag one from the <a href="${o.pageBase.replace(/\/ext$/, "")}/w/">console</a> onto the page, or pick it from <strong>+</strong> in the panel (agents that match the page come first). <em>Page</em>, <em>Site</em> and <em>All</em> choose who hears you: this URL, this origin, or every page.</li>
  <li data-step="send"><strong>Select and send</strong>: select text on the page, add it with <em>+ selection</em>, type, Send. Agents get it as Markdown and answer in <em>Chat</em>.</li>
  <li data-step="grant"><strong>Let an agent act</strong>: tick <em>allow eval in this tab</em> before sending, and that agent can run JavaScript here. Each run shows in <em>Eval log</em>; a send without the tick ends it.</li>
  <li data-step="watch"><strong>Watch agents work</strong>: each connected agent has a tab with its terminal; ✕ on the tab disconnects it from this page.</li>
</ol>
</div>

<h2>Try it here</h2>
<div class="card try" id="ay-ext-try">
  <h3 style="margin:4px 0">Sample: a small table</h3>
  <p>Select this section, open the console, and send it to an agent with “allow eval” ticked. Then ask the agent to <em>change the price of Pears to 9</em>.</p>
  <table id="ay-ext-sample"><tr><th>fruit</th><th>price</th></tr><tr><td>Apples</td><td>3</td></tr><tr><td>Pears</td><td id="pears">4</td></tr></table>
</div>

<h2>Live</h2>
<div class="card" id="ay-ext-live"><span class="mut">Live tabs and grants show up here once this browser is paired.</span></div>

<h2>For agents</h2>
<div class="card">
<pre>ay ext eval &lt;msg-id&gt; 'document.title'
ay ext eval &lt;msg-id&gt; - &lt;&lt;'JS'
const rows = $$('table tr').map(r =&gt; r.innerText);
return rows;
JS
ay ext ls                 # tabs, grants, expiry
ay ext revoke &lt;msg-id&gt;</pre>
<p class="mut">The code runs as an async function body. Helpers: <code>$</code>, <code>$$</code>, <code>sleep(ms)</code>, <code>waitFor(sel)</code>, <code>md(el)</code>, <code>log(...)</code>. A bare expression returns its value.</p>
</div>
</main>
</body>
</html>`;
}
