// End-to-end: the built userscript in headless Chromium ↔ a real hub ↔ a stub `ay`.
// Covers the whole lifecycle: pair → select → send → eval grant → `ay ext eval`
// → wrong-agent refusal → revoke → send without eval → unpair.
//
//   bun ext/e2e/run.ts        (after `ay ext build`)
//
// Uses an isolated AGENT_YES_HOME and port; touches no real agent.

import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { chromium } from "playwright";

const repo = path.resolve(import.meta.dirname, "../..");
const home = mkdtempSync(path.join(tmpdir(), "ay-ext-e2e-"));
const port = 5399;
const sent = path.join(home, "sent.txt");

// Stub `ay`: one fake agent; `send` appends stdin to a file; `tail` prints it.
const stub = path.join(home, "ay-stub");
writeFileSync(
  stub,
  `#!/usr/bin/env bun
const [cmd, ...rest] = process.argv.slice(2);
const fs = require("fs");
if (cmd === "ls") console.log(JSON.stringify([{ agent_id: "a1b2c3d4e5f6", pid: 1111, cli: "claude", cwd: "/repo/alpha", title: "demo", status: "idle" }]));
else if (cmd === "send") { fs.appendFileSync(${JSON.stringify(sent)}, (await Bun.stdin.text()) + "\\n---\\n"); }
else if (cmd === "tail") { try { process.stdout.write(fs.readFileSync(${JSON.stringify(sent)}, "utf8")); } catch {} }
`,
);
chmodSync(stub, 0o755);

const env = {
  ...process.env,
  AGENT_YES_HOME: home,
  AY_EXT_PORT: String(port),
  AY_EXT_AY_BIN: stub,
  AY_EXT_ORIGIN: `http://127.0.0.1:${port}`,
};
const hub = Bun.spawn(
  ["bun", path.join(repo, "ts/cli.ts"), "ext", "serve", "--port", String(port)],
  { env, stdout: "ignore", stderr: "inherit" },
);
const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 50; i++) {
  try {
    if ((await fetch(`${base}/agent-yes/api/ext/version`)).ok) break;
  } catch {}
  await Bun.sleep(100);
}

// Async on purpose: this process also serves the page's GM requests, so a
// blocking spawn would starve the tab's poll and every eval would time out.
async function ayExt(args: string[], extra: Record<string, string> = {}, input?: string) {
  const p = Bun.spawn(["bun", path.join(repo, "ts/cli.ts"), "ext", ...args], {
    env: { ...env, ...extra },
    stdin: input == null ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { stdout, stderr, status };
}

let failures = 0;
function check(name: string, ok: boolean, info?: unknown) {
  console.log(
    `${ok ? "✓" : "✗"} ${name}${ok || info === undefined ? "" : ` — ${typeof info === "string" ? info : JSON.stringify(info)}`}`,
  );
  if (!ok) failures++;
}

const script = readFileSync(path.join(repo, "ext/dist/agent-yes.user.js"), "utf8");
const browser = await chromium.launch();
const page = await browser.newPage();
if (process.env.E2E_DEBUG) page.on("console", (m) => console.log("page:", m.text()));
// GM_xmlhttpRequest runs outside the page in a real manager (no page Origin); mirror that.
await page.exposeFunction(
  "__gmFetch",
  async (o: { method: string; url: string; headers: Record<string, string>; data?: string }) => {
    if (process.env.E2E_DEBUG) console.log("gm", o.method, o.url.replace(base, ""));
    const r = await fetch(o.url, { method: o.method, headers: o.headers, body: o.data });
    return { status: r.status, responseText: await r.text() };
  },
);
await page.addInitScript(`window.__hubBase = ${JSON.stringify(base)}`);
await page.addInitScript(() => {
  const store: Record<string, unknown> = JSON.parse(sessionStorage.getItem("__gm") || "{}");
  store.origin ??= (window as any).__hubBase;
  const tabStore: Record<string, unknown> = JSON.parse(sessionStorage.getItem("__gmtab") || "{}");
  const w = window as any;
  w.GM_getValue = (k: string, d: unknown) => (k in store ? store[k] : d);
  w.GM_setValue = (k: string, v: unknown) => {
    store[k] = v;
    sessionStorage.setItem("__gm", JSON.stringify(store));
  };
  w.GM_getTab = (cb: (t: object) => void) => cb(tabStore);
  w.GM_saveTab = (t: object) => sessionStorage.setItem("__gmtab", JSON.stringify(t));
  w.GM_xmlhttpRequest = (o: any) => {
    w.__gmFetch({ method: o.method, url: o.url, headers: o.headers, data: o.data }).then(
      o.onload,
      o.onerror,
    );
  };
  // Tests need to reach into the console's shadow root.
  const orig = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) {
    return orig.call(this, { ...init, mode: "open" });
  };
});
await page.route("https://shop.example/**", (r) =>
  r.fulfill({
    contentType: "text/html",
    body: `<!doctype html><title>Shop</title><h1>Prices</h1><p id="intro">Today's <a href="/fruit">fruit</a> prices.</p>
<table id="t"><tr><th>fruit</th><th>price</th></tr><tr><td>Apples</td><td>3</td></tr><tr><td>Pears</td><td id="pears">4</td></tr></table>`,
  }),
);
await page.goto("https://shop.example/prices");
await page.addScriptTag({
  content: script.replace(/\/\/ ==UserScript==[\s\S]*?\/\/ ==\/UserScript==/, ""),
});

const sh = (sel: string) => page.locator(`ay-ext-root >> ${sel}`);
check("console button injected", (await sh(".fab").count()) === 1);

// pair
await sh(".fab").click();
check("unpaired view shown first", await sh(".unpaired").isVisible());
await sh('[data-k="pair"]').click();
await page.waitForFunction(() => {
  const r = document.querySelector("ay-ext-root")?.shadowRoot;
  return (
    r &&
    !(r.querySelector(".main") as HTMLElement).hidden &&
    (r.querySelector('[data-k="agent"]') as HTMLSelectElement).options.length > 0
  );
});
check(
  "paired and agents listed",
  (await sh('[data-k="agent"] option').first().textContent())?.includes("a1b2c3") ?? false,
);

// select + capture
await sh('[data-k="close"]').click();
await page.evaluate(() => {
  const r = document.createRange();
  r.setStartBefore(document.getElementById("intro")!);
  r.setEndAfter(document.getElementById("t")!);
  const s = getSelection()!;
  s.removeAllRanges();
  s.addRange(r);
});
await sh(".fab").click();
check(
  "selection captured as markdown",
  ((await sh(".ctxmd").first().textContent()) ?? "").includes("| fruit | price |"),
);

// send with eval
await sh('[data-k="text"]').fill("Change the price of Pears to 9.");
await sh('[data-k="eval"]').check();
await sh('[data-k="send"]').click();
await page.waitForFunction(() =>
  document
    .querySelector("ay-ext-root")
    ?.shadowRoot?.querySelector('[data-k="status"]')
    ?.textContent?.startsWith("Sent"),
);
const env1 = readFileSync(sent, "utf8");
const msgId = env1.match(/<ay-msg-([0-9a-f]{8})>/)?.[1] ?? "";
check("envelope delivered", !!msgId, env1);
check(
  "ctx has src + eval attr",
  env1.includes(`src="https://shop.example/prices"`) &&
    env1.includes(`eval="ay ext eval ${msgId} &lt;js&gt;"`),
  env1,
);
check("links absolutized", env1.includes("(https://shop.example/fruit)"), env1);
check(
  "user text after ctx",
  /<\/ay-ext-ctx-\w+>\nChange the price of Pears to 9\.\n<\/ay-msg-/.test(env1),
  env1,
);
check("grant banner visible", await sh(".grant").isVisible());
await page.screenshot({ path: path.join(repo, "tmp/e2e-granted.png") });

// eval as the agent
let r = await ayExt(
  [
    "eval",
    msgId,
    'document.querySelector("#pears").textContent = "9"; return $$("td").map(td => td.textContent)',
  ],
  { AGENT_YES_PID: "1111" },
);
check(
  "ay ext eval runs in the tab",
  r.status === 0 && r.stdout.includes('"9"'),
  r.stdout + r.stderr,
);
check("page DOM changed", (await page.textContent("#pears")) === "9");
r = await ayExt(["eval", msgId, "document.title", "--raw"], { AGENT_YES_PID: "1111" });
check("expression form + --raw", r.stdout.trim() === "Shop", r.stdout + r.stderr);
r = await ayExt(
  ["eval", msgId, "-"],
  { AGENT_YES_PID: "1111" },
  "log('hi'); throw new Error('boom')",
);
check("errors reported, exit 1", r.status === 1 && r.stdout.includes("boom"), r.stdout);

// another agent can't use it
r = await ayExt(["eval", msgId, "1"], { AGENT_YES_PID: "2222" });
check("other agent refused", r.status === 1 && r.stdout.includes("another agent"), r.stdout);

// eval log shows activity
await sh('nav.tabs button[data-t="log"]').click();
await page.waitForTimeout(300);
check("eval log lists runs", ((await sh('[data-p="log"]').textContent()) ?? "").includes("eval"));

r = await ayExt(["ls"]);
check(
  "ay ext ls shows the grant",
  r.stdout.includes("a1b2c3d4e5f6") && r.stdout.includes("expires in"),
  r.stdout,
);

// revoke from the console
await sh('[data-k="revoke"]').click();
await page.waitForTimeout(300);
r = await ayExt(["eval", msgId, "1"], { AGENT_YES_PID: "1111" });
check("revoked grant refuses eval", r.status === 1 && r.stdout.includes("revoked"), r.stdout);

// send without eval: no grant
await sh('[data-k="eval"]').uncheck();
await sh('[data-k="text"]').fill("Thanks, just read it.");
await sh('[data-k="send"]').click();
await page.waitForTimeout(800);
const env2 =
  readFileSync(sent, "utf8")
    .split("---")
    .filter((s) => s.trim())
    .pop() ?? "";
const msg2 = env2.match(/<ay-msg-([0-9a-f]{8})>/)?.[1] ?? "";
check("no-eval envelope has no eval attr", !!msg2 && !env2.includes("eval="), env2);
r = await ayExt(["eval", msg2, "1"], { AGENT_YES_PID: "1111" });
check("no grant without the checkbox", r.status === 1, r.stdout);

// re-grant, then CLI revoke
await sh('[data-k="eval"]').check();
await sh('[data-k="text"]').fill("ok, go ahead");
await sh('[data-k="send"]').click();
await page.waitForTimeout(800);
const msg3 =
  (readFileSync(sent, "utf8").match(/<ay-msg-([0-9a-f]{8})>/g) ?? []).pop()?.slice(8, 16) ?? "";
r = await ayExt(["eval", msg3, "location.href", "--raw"], { AGENT_YES_PID: "1111" });
check(
  "re-granted eval works",
  r.stdout.trim() === "https://shop.example/prices",
  r.stdout + r.stderr,
);
r = await ayExt(["revoke", msg3]);
check("ay ext revoke", r.status === 0, r.stdout);

// a web page cannot call the API
const evil = await fetch(`${base}/agent-yes/api/ext/pair`, {
  method: "POST",
  headers: { origin: "https://evil.example", "x-ay-ext-pair": "1" },
});
check("page-origin pair refused", evil.status === 403);

// unpair: token rotation drops the browser
r = await ayExt(["unpair"]);
await sh('[data-k="refresh"]').click();
await page.waitForTimeout(500);
check("rotated token → console unpaired", await sh(".unpaired").isVisible());

await page.screenshot({ path: path.join(repo, "tmp/e2e-final.png") });
await browser.close();
hub.kill();
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
