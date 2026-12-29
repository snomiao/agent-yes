// End-to-end: the built userscript in headless Chromium ↔ a real hub ↔ a stub `ay`.
// Covers the lifecycle: pair → channels (page / site / all) → join agents →
// select + send → broadcast `to` (named ≤3, "and N more" past that) → stacked
// avatars → eval grant → `ay ext eval` → agent replies with `ay ext say` → hash
// change moves the page channel → revoke → dev build supersedes prod → unpair.
//
//   bun ext/e2e/run.ts        (builds its own bundle)
//
// Uses an isolated AGENT_YES_HOME and port; touches no real agent.

import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { chromium } from "playwright";

const repo = path.resolve(import.meta.dirname, "../..");
const home = mkdtempSync(path.join(tmpdir(), "ay-ext-e2e-"));
const port = 5399;
const AGENTS = [
  "a1a1a1a1a1a1",
  "b2b2b2b2b2b2",
  "c3c3c3c3c3c3",
  "d4d4d4d4d4d4",
  "e5e5e5e5e5e5",
  "f6f6f6f6f6f6",
];
const pidOf = (id: string) => String(1111 * (AGENTS.indexOf(id) + 1));
const inbox = (id: string) => path.join(home, `sent-${id}.txt`);

// Stub `ay`: six fake agents; `send <id>` appends stdin to that agent's inbox.
const stub = path.join(home, "ay-stub");
writeFileSync(
  stub,
  `#!/usr/bin/env bun
const [cmd, ...rest] = process.argv.slice(2);
const fs = require("fs");
const ids = ${JSON.stringify(AGENTS)};
if (cmd === "ls") console.log(JSON.stringify(ids.map((id, i) => ({ agent_id: id, pid: 1111 * (i + 1), cli: "claude", cwd: "/repo/alpha" + i, title: "demo " + i, status: "idle" }))));
else if (cmd === "send") {
  // Like the real one: the keyword is an agent id or a pid.
  const to = /^\\d+$/.test(rest[0]) ? ids[Number(rest[0]) / 1111 - 1] : rest[0];
  fs.appendFileSync(${JSON.stringify(home)} + "/sent-" + to + ".txt", (await Bun.stdin.text()) + "\\n---\\n");
}
else if (cmd === "tail") process.stdout.write("terminal of " + rest[0] + "\\n");
`,
);
chmodSync(stub, 0o755);

// Build our own bundle: ext/dist belongs to whatever `ay ext dev` is serving.
const dist = path.join(home, "dist");
const vb = Bun.spawnSync(["bun", "x", "vite", "build", "--bypass-lock"], {
  cwd: path.join(repo, "ext"),
  env: {
    ...process.env,
    AY_EXT_OUT: dist,
    AY_EXT_ORIGIN: `http://127.0.0.1:${port}`,
    AY_EXT_BASE: "",
  },
});
if (vb.exitCode !== 0) throw new Error(`vite build failed:\n${vb.stderr}`);

// A hub left over from a crashed run would answer instead of ours, with its data.
Bun.spawnSync(["sh", "-c", `lsof -tiTCP:${port} -sTCP:LISTEN | xargs kill 2>/dev/null; true`]);
const env = {
  ...process.env,
  AGENT_YES_HOME: home,
  AY_EXT_PORT: String(port),
  AY_EXT_AY_BIN: stub,
  AY_EXT_DIST: dist,
  AY_EXT_BASE: "",
  AY_EXT_ORIGIN: `http://127.0.0.1:${port}`,
  AGENT_YES_PID: "",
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
const asAgent = (id: string) => ({ AGENT_YES_PID: pidOf(id) });
const msgs = (id: string) =>
  existsSync(inbox(id))
    ? readFileSync(inbox(id), "utf8")
        .split("\n---\n")
        .filter((s) => s.trim())
    : [];
const lastTo = (id: string) => msgs(id).pop() ?? "";

let failures = 0;
function check(name: string, ok: boolean, info?: unknown) {
  console.log(
    `${ok ? "✓" : "✗"} ${name}${ok || info === undefined ? "" : ` — ${typeof info === "string" ? info : JSON.stringify(info)}`}`,
  );
  if (!ok) failures++;
}

const built = readFileSync(path.join(dist, "agent-yes.user.js"), "utf8").replace(
  /\/\/ ==UserScript==[\s\S]*?\/\/ ==\/UserScript==/,
  "",
);
const prod = built;
const dev = `{ const AY_EXT_DEV = true;\n${built}\n}`;

const browser = await chromium.launch();
// Always stop our hub, even when a step throws.
process.on("exit", () => hub.kill());
const ctx = await browser.newContext();
// GM_xmlhttpRequest runs outside the page in a real manager (no page Origin); mirror that.
await ctx.exposeFunction(
  "__gmFetch",
  async (o: { method: string; url: string; headers: Record<string, string>; data?: string }) => {
    const r = await fetch(o.url, { method: o.method, headers: o.headers, body: o.data });
    return { status: r.status, responseText: await r.text() };
  },
);
await ctx.addInitScript(`window.__hubBase = ${JSON.stringify(base)}`);
await ctx.addInitScript(() => {
  const store: Record<string, unknown> = JSON.parse(localStorage.getItem("__gm") || "{}");
  store.origin ??= (window as any).__hubBase;
  const tabStore: Record<string, unknown> = JSON.parse(sessionStorage.getItem("__gmtab") || "{}");
  const w = window as any;
  w.GM_getValue = (k: string, d: unknown) => {
    const cur = { ...store, ...JSON.parse(localStorage.getItem("__gm") || "{}") };
    return k in cur ? cur[k] : d;
  };
  w.GM_setValue = (k: string, v: unknown) => {
    // localStorage: shared by every tab, like a manager's script storage.
    const old = store[k];
    queueMicrotask(() => {
      for (const l of w.__gmListeners?.values?.() ?? []) if (l.key === k) l.cb(k, old, v, false);
    });
    store[k] = v;
    localStorage.setItem(
      "__gm",
      JSON.stringify({ ...JSON.parse(localStorage.getItem("__gm") || "{}"), [k]: v }),
    );
  };
  // Value listeners (the hub-less bus). This harness has no second tab sharing the
  // storage, so they only see this page's own writes.
  const listeners = new Map<number, { key: string; cb: (...a: unknown[]) => void }>();
  let nextLid = 1;
  w.GM_addValueChangeListener = (key: string, cb: (...a: unknown[]) => void) => {
    listeners.set(nextLid, { key, cb });
    return nextLid++;
  };
  w.GM_removeValueChangeListener = (id: number) => listeners.delete(id);
  w.GM_deleteValue = (k: string) => {
    delete store[k];
    const cur = JSON.parse(localStorage.getItem("__gm") || "{}");
    delete cur[k];
    localStorage.setItem("__gm", JSON.stringify(cur));
  };
  w.unsafeWindow = window;
  w.__gmListeners = listeners;
  w.GM_getTab = (cb: (t: object) => void) => cb(tabStore);
  w.GM_saveTab = (t: object) => sessionStorage.setItem("__gmtab", JSON.stringify(t));
  w.__opened = [];
  w.GM_openInTab = (url: string, o: unknown) => w.__opened.push({ url, o });
  w.GM_xmlhttpRequest = (o: any) => {
    w.__gmFetch({ method: o.method, url: o.url, headers: o.headers, data: o.data }).then(
      o.onload,
      o.onerror,
    );
  };
  // Tests need to reach into the console's shadow root.
  const orig = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) {
    // Record what the page asked for (the ext must ask for "closed").
    (this as HTMLElement).dataset.e2eShadowMode = init.mode;
    return orig.call(this, { ...init, mode: "open" });
  };
});
// The shop enforces Trusted Types like gemini.google.com, so the whole flow
// (mount, selection, send, eval) runs under it.
await ctx.route("https://shop.example/**", (r) =>
  r.fulfill({
    contentType: "text/html",
    headers: { "content-security-policy": "require-trusted-types-for 'script'" },
    body: `<!doctype html><title>Shop</title><h1>Prices</h1><p id="intro">Today's <a href="/fruit">fruit</a> prices.</p>
<table id="t"><tr><th>fruit</th><th>price</th></tr><tr><td>Apples</td><td>3</td></tr><tr><td>Pears</td><td id="pears">4</td></tr></table>`,
  }),
);
const ttErrors: string[] = [];
const page = await ctx.newPage();
page.on("console", (m) => /Trusted/i.test(m.text()) && ttErrors.push(m.text()));
await page.goto("https://shop.example/prices");
await page.evaluate(prod);
await page.waitForSelector("ay-ext-root", { state: "attached" });

const sh = (sel: string) => page.locator(`ay-ext-root >> ${sel}`);
// Real (trusted) drags through CDP, as a user's drag from another window would be:
// the ext ignores synthetic DragEvents a page could forge.
const cdp = await ctx.newCDPSession(page);
async function trustedDrag(
  items: Record<string, string>,
  at: { x: number; y: number },
  types: ("dragEnter" | "dragOver" | "drop" | "dragCancel")[],
) {
  const data = {
    items: Object.entries(items).map(([mimeType, data]) => ({ mimeType, data })),
    dragOperationsMask: 1 | 2 | 16,
  };
  for (const type of types) await cdp.send("Input.dispatchDragEvent", { type, ...at, data });
}
// Polls with page.evaluate (CDP Runtime.evaluate): waitForFunction would eval the
// string inside the page, which the shop's Trusted Types policy refuses.
const waitShadow = async (src: string, timeout = 10_000) => {
  const expr = `(() => { const r = document.querySelector("ay-ext-root")?.shadowRoot; return !!r && (${src}); })()`;
  for (const end = Date.now() + timeout; !(await page.evaluate(expr));) {
    if (Date.now() > end) throw new Error(`waitShadow timed out: ${src}`);
    await page.waitForTimeout(50);
  }
};
const statusIs = (prefix: string) =>
  waitShadow(
    `r.querySelector('[data-k="status"]')?.textContent?.includes(${JSON.stringify(prefix)})`,
  );
check(
  "console button injected (prod, no dev badge)",
  (await sh(".fab").count()) === 1 && (await sh(".devtag").count()) === 0,
);

// pair
await sh(".fab").click();
check("unpaired view shown first", await sh(".unpaired").isVisible());
await sh('[data-k="pair"]').click();
await waitShadow(`r.querySelectorAll(".chs button").length === 3`);
const chTabs = await sh(".chs button").allTextContents();
check("three channels: Page / Site / All", chTabs.join("|") === "Page0|Site0|All0", chTabs);
// It asks for a console first, and opens one when nobody answers.
await page
  .waitForFunction(() => (window as any).__opened.length > 0, null, { timeout: 120_000 })
  .catch(() => {});
const opened = await page.evaluate(() => (window as any).__opened.map((x: any) => x.url));
check(
  "no console heartbeat → opens the console in a background tab, once",
  opened.length === 1 && opened[0] === `${base}/agent-yes/w/`,
  opened,
);
check("no avatars while nobody is connected", !(await sh('[data-k="avatars"]').isVisible()));

// join one agent to the page channel from the console
check(
  "panel has no title text, tabs start with Chat · Eval log · +",
  !((await sh("header").textContent()) ?? "").includes("ay console") &&
    (await sh(".tabs button").allTextContents()).join("|") === "Chat|Eval log|+",
  await sh(".tabs button").allTextContents(),
);
await sh(".tabs .plus").click();
await waitShadow(`r.querySelectorAll(".addlist .cand").length === ${AGENTS.length}`);
check("[+] lists every running agent", true);
await sh('[data-k="addq"]').fill("a1a1");
await waitShadow(`r.querySelectorAll(".addlist .cand").length === 1`);
await sh('[data-k="addq"]').press("Enter");
await waitShadow(`r.querySelector(".chs button.on .n")?.textContent === "1"`);
check(
  "agent joined the page channel and got a terminal tab",
  (await sh(".tabs button.agent").first().getAttribute("data-t")) === AGENTS[0] &&
    !(await sh(".addmenu").isVisible()),
);
await sh(".tabs button.agent").first().click();
await waitShadow(`r.querySelector('[data-p="term"]').textContent.includes("terminal of")`);
check("its tab shows the agent's terminal", await sh('[data-p="term"]').isVisible());
check(
  "the terminal doesn't wrap (scrolls sideways)",
  (await page.evaluate(
    `getComputedStyle(document.querySelector("ay-ext-root").shadowRoot.querySelector('[data-k="term"]')).whiteSpace`,
  )) === "pre",
);
await sh('[data-k="termin"]').fill("ls -la");
await sh('[data-k="termin"]').press("Enter");
for (let i = 0; i < 30 && lastTo(AGENTS[0]!) !== "ls -la"; i++) await page.waitForTimeout(100);
check(
  "typing under the terminal goes straight to that agent",
  lastTo(AGENTS[0]!) === "ls -la",
  lastTo(AGENTS[0]!),
);
await sh('.tabs button[data-t="chat"]').click();

// drop page content onto the panel: sent at once as context, no message needed
const sentBefore = msgs(AGENTS[0]!).length;
{
  const box = (await sh(".panel").boundingBox())!;
  await trustedDrag(
    {
      "text/html": '<p>Pears are <b>cheap</b>, see <a href="/fruit">fruit</a></p>',
      "text/plain": "Pears are cheap, see fruit",
    },
    { x: box.x + box.width / 2, y: box.y + box.height / 2 },
    ["dragEnter", "dragOver", "drop"],
  );
}
for (let i = 0; i < 30 && msgs(AGENTS[0]!).length === sentBefore; i++)
  await page.waitForTimeout(100);
const dropEnv = lastTo(AGENTS[0]!);
check(
  "content dropped on the panel arrives as context, links absolutized",
  dropEnv.includes("**cheap**") &&
    dropEnv.includes("(https://shop.example/fruit)") &&
    /<ay-ext-ctx-[0-9a-f]{8} src=/.test(dropEnv),
  dropEnv,
);
check(
  "its avatar sits on the input box",
  (await sh(".av").count()) === 1 &&
    ((await sh(".avn").textContent()) ?? "").includes("1 listening in Page"),
);

// select + send with eval
await sh('[data-k="close"]').click();
await page.evaluate(() => {
  const r = document.createRange();
  r.setStartBefore(document.getElementById("intro")!);
  r.setEndAfter(document.getElementById("t")!);
  getSelection()!.removeAllRanges();
  getSelection()!.addRange(r);
});
await sh(".fab").click();
check(
  "selection captured as markdown",
  ((await sh(".ctxs .ctxmd").first().textContent()) ?? "").includes("| fruit | price |"),
);
await sh('[data-k="text"]').fill("Change the price of Pears to 9.");
await sh('[data-k="eval"]').check();
await sh('[data-k="send"]').click();
await statusIs("Sent");
const env1 = lastTo(AGENTS[0]!);
const msgId = env1.match(/<ay-msg-([0-9a-f]{8}) /)?.[1] ?? "";
const pageCh = env1.match(/reply='ay ext say (u-[0-9a-f]{8})/)?.[1] ?? "";
check(
  "envelope delivered with the ay-msg header",
  !!msgId && /from="you \(browser\)" t="\d{4}-\d\d-\d\dT[\d:]+Z"/.test(env1),
  env1,
);
check(
  "ch + to + reply attributes",
  env1.includes('ch="url https://shop.example/prices"') && env1.includes('to="a1a1a1"') && !!pageCh,
  env1,
);
check(
  "ctx has src + eval attr",
  env1.includes(`src="https://shop.example/prices"`) &&
    env1.includes(`eval="ay ext eval ${msgId} &lt;js&gt;"`),
  env1,
);
check("links absolutized", env1.includes("(https://shop.example/fruit)"), env1);
check(
  "history shows the message → a1a1a1",
  ((await sh(".hist .m .to").last().textContent()) ?? "").includes("a1a1a1"),
);
check("grant banner visible", await sh("div.grant:not(.le)").isVisible());
await page.screenshot({ path: path.join(repo, "tmp/e2e-granted.png") });

// eval as the agent
let r = await ayExt(
  [
    "eval",
    msgId,
    'document.querySelector("#pears").textContent = "9"; return $$("td").map(td => td.textContent)',
  ],
  asAgent(AGENTS[0]!),
);
check(
  "ay ext eval runs in the tab",
  r.status === 0 && r.stdout.includes('"9"'),
  r.stdout + r.stderr,
);
check("page DOM changed", (await page.textContent("#pears")) === "9");
r = await ayExt(["eval", msgId, "document.title", "--raw"], asAgent(AGENTS[0]!));
check("expression form + --raw", r.stdout.trim() === "Shop", r.stdout + r.stderr);
r = await ayExt(["eval", msgId, "1"], asAgent(AGENTS[1]!));
check(
  "an agent that didn't get the message is refused",
  r.status === 1 && r.stdout.includes("another agent"),
  r.stdout,
);

// the agent replies into the channel
const a1Before = msgs(AGENTS[0]!).length;
r = await ayExt(["say", pageCh, "Done — Pears is 9 now."], asAgent(AGENTS[0]!));
check("ay ext say", r.status === 0, r.stdout + r.stderr);
await waitShadow(
  `[...r.querySelectorAll(".hist .m.agent .mt")].some(e => e.textContent.includes("Pears is 9"))`,
);
check("agent reply shows in the page history", true);
check("sender doesn't get its own reply", msgs(AGENTS[0]!).length === a1Before);

// site channel: six listeners → "and 3 more"; avatars stack with +N
for (const id of AGENTS) await ayExt(["ch", "join", "origin:https://shop.example", id]);
await sh(".chs button >> nth=1").click();
await waitShadow(`r.querySelector(".chs button.on .n")?.textContent === "6"`);
check(
  "stacked avatars: five + '+1'",
  (await sh(".av:not(.more)").count()) === 5 && (await sh(".av.more").textContent()) === "+1",
);
check(
  "avatar caption counts listeners",
  ((await sh(".avn").textContent()) ?? "").includes("6 listening in Site"),
);
await page.screenshot({ path: path.join(repo, "tmp/e2e-avatars.png") });
await sh('[data-k="eval"]').uncheck();
await sh('[data-k="text"]').fill("Everyone on this site: hello");
await sh('[data-k="send"]').click();
await statusIs("Sent");
const env2 = lastTo(AGENTS[5]!);
check(
  "broadcast reached all six",
  AGENTS.every((id) => lastTo(id).includes("Everyone on this site")),
  AGENTS.map((id) => msgs(id).length),
);
check(
  "to names three, counts the rest",
  env2.includes('to="a1a1a1, b2b2b2, c3c3c3 and 3 more"') &&
    env2.includes('ch="origin https://shop.example"'),
  env2,
);
check(
  "history line says 'and 3 more'",
  ((await sh(".hist .m .to").last().textContent()) ?? "").includes("c3c3c3 and 3 more"),
);
check("a send without eval revoked the page grant", !(await sh("div.grant:not(.le)").isVisible()));
const siteCh = env2.match(/reply='ay ext say (o-[0-9a-f]{8})/)?.[1] ?? "";
r = await ayExt(["say", siteCh, "b2 here"], asAgent(AGENTS[1]!));
check(
  "agent say reaches the other five",
  r.stdout.includes("a1a1a1, c3c3c3, d4d4d4 and 2 more") &&
    !lastTo(AGENTS[1]!).includes("b2 here") &&
    lastTo(AGENTS[2]!).includes('from="claude b2b2b2b2b2b2"'),
  r.stdout,
);

// all channel with nobody listening
await sh(".chs button >> nth=2").click();
await sh('[data-k="text"]').fill("anyone?");
await sh('[data-k="send"]').click();
await statusIs("no agent is listening");
check(
  "all channel with no members keeps the message",
  ((await sh(".hist .m .to").last().textContent()) ?? "").includes("no agents"),
);

r = await ayExt(["ch", "ls"]);
check(
  "ay ext ch ls",
  r.stdout.includes("origin https://shop.example") &&
    r.stdout.includes("url https://shop.example/prices"),
  r.stdout,
);
r = await ayExt(["ch", "read", siteCh]);
check(
  "ay ext ch read",
  r.stdout.includes("Everyone on this site") && r.stdout.includes("b2 here"),
  r.stdout,
);

// a hash change is another page channel
await sh(".chs button >> nth=0").click();
await page.evaluate(() => (location.hash = "#sec2"));
await page.waitForTimeout(1800);
check(
  "hash change → new, empty page channel",
  (await sh(".chs button >> nth=0").textContent()) === "Page0" &&
    (await sh(".chs button >> nth=1").textContent()) === "Site6",
);

// re-grant, then revoke from the console
await page.evaluate(() => (location.hash = ""));
await page.waitForTimeout(1800);
await sh('[data-k="eval"]').check();
await sh('[data-k="text"]').fill("ok, go ahead");
await sh('[data-k="send"]').click();
await statusIs("eval granted");
const msg3 = lastTo(AGENTS[0]!).match(/<ay-msg-([0-9a-f]{8}) /)?.[1] ?? "";
r = await ayExt(["eval", msg3, "location.pathname", "--raw"], asAgent(AGENTS[0]!));
check("re-granted eval works", r.stdout.trim() === "/prices", r.stdout + r.stderr);
await sh('[data-k="revoke"]').click();
await page.waitForTimeout(300);
r = await ayExt(["eval", msg3, "1"], asAgent(AGENTS[0]!));
check("revoked grant refuses eval", r.status === 1 && r.stdout.includes("revoked"), r.stdout);
r = await ayExt(["ch", "leave", pageCh, AGENTS[0]!]);
check("ay ext ch leave", r.status === 0 && r.stdout.includes("no agents"), r.stdout);

// drag an agent row out of the agent-yes console and drop it on the page
const AT = { x: 120, y: 120 };
await trustedDrag({ "text/plain": "just text" }, AT, ["dragEnter", "dragOver"]);
await trustedDrag({ "text/plain": "just text" }, AT, ["dragCancel"]);
check("a plain-text drag shows no drop zone", !(await sh(".drop").isVisible()));
const AGENT_MIME = "application/x-agent-yes-agent";
const dropped = JSON.stringify({
  v: 1,
  agentId: null,
  pid: Number(pidOf(AGENTS[5]!)),
  cli: "claude",
});
// A page forging the drag (an untrusted DragEvent carrying the agent MIME) gets nothing.
const before5 = msgs(AGENTS[5]!).length;
await page.evaluate(
  ([type, data]) => {
    const dt = new DataTransfer();
    dt.setData(type as string, data as string);
    for (const t of ["dragenter", "dragover", "drop"])
      document.body.dispatchEvent(
        new DragEvent(t, { dataTransfer: dt, bubbles: true, cancelable: true }),
      );
  },
  [AGENT_MIME, dropped] as const,
);
await page.waitForTimeout(600);
check(
  "a forged (untrusted) agent drop is ignored",
  !(await sh(".drop").isVisible()) && msgs(AGENTS[5]!).length === before5,
);
await trustedDrag({ [AGENT_MIME]: dropped }, AT, ["dragEnter", "dragOver"]);
check("dragging an agent over the page shows the drop zone", await sh(".drop").isVisible());
await trustedDrag({ [AGENT_MIME]: dropped }, AT, ["dragCancel"]);
await page.waitForTimeout(400);
check("the drop zone goes away when the drag leaves", !(await sh(".drop").isVisible()));
await trustedDrag({ [AGENT_MIME]: dropped }, AT, ["dragEnter", "dragOver", "drop"]);
for (let i = 0; i < 30 && !lastTo(AGENTS[5]!).includes("You were connected"); i++)
  await page.waitForTimeout(100);
check(
  "dropped agent (pid only) is told it was connected to this page",
  lastTo(AGENTS[5]!).includes("You were connected") && lastTo(AGENTS[5]!).includes('ch="url '),
  lastTo(AGENTS[5]!),
);
r = await ayExt(["ch", "ls", "--json"]);
check(
  "dropped agent joined the page channel",
  (JSON.parse(r.stdout) as { id: string; agents: string[] }[]).some(
    (c) => c.id === pageCh && c.agents.includes(AGENTS[5]!),
  ),
  r.stdout,
);
await page.waitForTimeout(300);
check(
  "console shows the drop result",
  /is now connected to this page/.test((await sh('[data-k="status"]').textContent()) ?? ""),
  await sh('[data-k="status"]').textContent(),
);
await ayExt(["ch", "leave", pageCh, AGENTS[5]!]);

// closing an agent's tab disconnects it from the channel
await ayExt(["ch", "join", pageCh, AGENTS[1]!]);
await waitShadow(
  `[...r.querySelectorAll(".tabs button.agent")].some((b) => b.dataset.t === "${AGENTS[1]}")`,
);
await sh(".tabs button.agent .x").first().click();
await waitShadow(`!r.querySelector(".tabs button.agent")`);
r = await ayExt(["ch", "ls", "--json"]);
check(
  "✕ on an agent tab disconnects it",
  !(JSON.parse(r.stdout) as { id: string; agents: string[] }[]).some(
    (c) => c.id === pageCh && c.agents.includes(AGENTS[1]!),
  ),
  r.stdout,
);

// the panel drags by its header and keeps the spot
const before = await sh(".panel").boundingBox();
const hb = (await sh("header").boundingBox())!;
await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
await page.mouse.down();
await page.mouse.move(hb.x + hb.width / 2 - 200, hb.y + hb.height / 2 - 100, { steps: 5 });
await page.mouse.up();
const after = await sh(".panel").boundingBox();
const saved = await page.evaluate(`JSON.parse(localStorage.getItem("__gm") || "{}").panelPos`);
check(
  "dragging the header moves the panel and remembers where",
  !!before &&
    !!after &&
    before.x - after.x > 150 &&
    !!saved &&
    Math.abs((saved as any).x - after.x) < 2,
  { before, after, saved },
);

// a web page cannot call the API
const evil = await fetch(`${base}/agent-yes/api/ext/pair`, {
  method: "POST",
  headers: { origin: "https://evil.example", "x-ay-ext-pair": "1" },
});
check("page-origin pair refused", evil.status === 403);

// dev supersedes prod, whichever loads first; prod unloads completely
await page.evaluate(() => ((window as any).__prodTimers = performance.now()));
await page.evaluate(dev);
await page.waitForTimeout(300);
const roots = await page.evaluate(() =>
  [...document.querySelectorAll("ay-ext-root")].map((e) => (e as HTMLElement).dataset.build),
);
check("dev loaded after prod → only dev remains", roots.join() === "dev", roots);
check("dev badge on the button", (await sh(".devtag").count()) === 1);
await page.evaluate(dev);
await page.waitForTimeout(300);
check(
  "a second dev instance replaces the first (one console)",
  (await page.locator("ay-ext-root").count()) === 1,
);
await page.keyboard.press("Alt+KeyA");
await page.waitForTimeout(300);
const panels = await page.evaluate(
  () =>
    [...document.querySelectorAll("ay-ext-root")].filter(
      (e) => !e.shadowRoot!.querySelector(".panel")!.hasAttribute("hidden"),
    ).length,
);
check("Alt+A opens exactly one panel", panels === 1, panels);
await page.keyboard.press("Alt+KeyA");
const p2 = await ctx.newPage();
await p2.goto("https://shop.example/other");
await p2.evaluate(prod);
await p2.waitForTimeout(300);
check(
  "prod never starts while dev is active (shared storage)",
  (await p2.locator("ay-ext-root").count()) === 0,
);
await p2.close();

// Trusted Types pages (gemini.google.com sends require-trusted-types-for
// 'script'): a string into innerHTML / eval / Function throws there.
await ctx.route("https://tt.example/**", (r) =>
  r.fulfill({
    contentType: "text/html",
    headers: { "content-security-policy": "require-trusted-types-for 'script'" },
    body: `<!doctype html><title>TT</title><p>strict page</p>`,
  }),
);
const loadTT = async () => {
  const p = await ctx.newPage();
  p.on(
    "console",
    (m) =>
      /Trusted|eval failed/i.test(m.text()) &&
      ttErrors.push(`${m.text()} @${m.location().url}:${m.location().lineNumber}`),
  );
  p.on("pageerror", (e) => ttErrors.push(String(e)));
  await p.goto("https://tt.example/app");
  return p;
};
const p3 = await loadTT();
await p3.evaluate(`localStorage.clear()`);
await p3.evaluate(prod);
await p3.waitForTimeout(300);
check(
  "Trusted Types page: the console still mounts",
  (await p3.locator("ay-ext-root").count()) === 1,
  ttErrors,
);
await p3.keyboard.press("Alt+KeyA");
await p3.waitForTimeout(200);
check(
  "Trusted Types page: the panel opens",
  await p3.locator("ay-ext-root >> .panel").isVisible(),
  ttErrors,
);
await p3.close();
// The dev loader evals the fetched bundle; on these pages that needs a TrustedScript.
const loader = await (await fetch(`${base}/agent-yes/ext/dev.user.js`)).text();
const p4 = await loadTT();
await p4.evaluate(loader);
await p4
  .waitForSelector('ay-ext-root[data-build="dev"]', { state: "attached", timeout: 5_000 })
  .catch(() => {});
check(
  "Trusted Types page: the dev loader runs the build",
  (await p4.locator('ay-ext-root[data-build="dev"]').count()) === 1,
  ttErrors,
);
await p4.close();
check("Trusted Types page: no TT violations", ttErrors.length === 0, ttErrors);

// the ext page says when prod is installed but switched off because dev is loaded
const lp = await ctx.newPage();
await lp.goto(`${base}/agent-yes/ext/`);
await lp.evaluate(prod);
await lp.evaluate(dev);
await lp.waitForSelector("#ay-ext-hint:not([hidden])", { timeout: 8_000 }).catch(() => {});
check(
  "ext page hints that prod is installed but off while dev is loaded",
  ((await lp.locator("#ay-ext-hint").textContent()) ?? "").includes(
    "prod build is installed too",
  ) && (await lp.locator("#ay-ext-hint").isVisible()),
  await lp.locator("#ay-ext-hint").textContent(),
);
await lp.close();

// a page can't drive the panel: untrusted events are dropped, the root is closed
check(
  "the panel asks for a closed shadow root",
  (await page.evaluate(() =>
    document.querySelector("ay-ext-root")?.getAttribute("data-e2e-shadow-mode"),
  )) === "closed",
);
{
  if (!(await sh(".panel").isVisible())) await sh(".fab").click();
  const sentBefore = msgs(AGENTS[0]!).length;
  const evalBefore = await sh('[data-k="eval"]').isChecked();
  await page.evaluate(() => {
    const r = document.querySelector("ay-ext-root")!.shadowRoot!;
    const box = r.querySelector('[data-k="eval"]') as HTMLInputElement;
    box.click();
    const ta = r.querySelector("textarea") as HTMLTextAreaElement;
    ta.value = "forged by the page";
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    (r.querySelector('[data-k="send"]') as HTMLButtonElement | null)?.click();
    ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
  });
  await page.waitForTimeout(800);
  check(
    "synthetic clicks and keys can't tick allow-eval or send",
    msgs(AGENTS[0]!).length === sentBefore &&
      (await sh('[data-k="eval"]').isChecked()) === evalBefore,
    { sent: msgs(AGENTS[0]!).length - sentBefore },
  );
  await page.evaluate(() => {
    const ta = document.querySelector("ay-ext-root")!.shadowRoot!.querySelector("textarea")!;
    ta.value = "";
  });
}

// the agent-yes.com copy: page + script from the site, hub on this machine
const hostedDir = path.join(home, "hosted");
const hbuild = Bun.spawnSync(
  ["bun", path.join(repo, "ext/hosted.ts"), hostedDir, "https://site.example"],
  { env: process.env },
);
check("hosted build succeeds", hbuild.exitCode === 0, hbuild.stderr.toString().slice(-400));
const hostedScript = readFileSync(path.join(hostedDir, "agent-yes.user.js"), "utf8");
check(
  "hosted script installs and updates from the site",
  hostedScript.includes("// @updateURL    https://site.example/ext/agent-yes.user.js") &&
    !hostedScript.includes("dev.user.js"),
);
await ctx.route("https://site.example/ext/", (r) =>
  r.fulfill({
    contentType: "text/html",
    body: readFileSync(path.join(hostedDir, "index.html"), "utf8"),
  }),
);
const hosted = hostedScript.replace(/\/\/ ==UserScript==[\s\S]*?\/\/ ==\/UserScript==/, "");
const hp = await ctx.newPage();
await hp.goto("https://site.example/ext/");
check(
  "hosted page offers no dev build",
  (await hp.locator('a[href$="dev.user.js"]').count()) === 0,
);
await hp.evaluate(hosted);
await hp
  .waitForFunction(
    () => document.getElementById("ay-ext-status")?.textContent?.includes("paired"),
    null,
    { timeout: 8_000 },
  )
  .catch(() => {});
check(
  "hosted page pairs with the local hub",
  ((await hp.locator("#ay-ext-status").textContent()) ?? "").includes("installed · paired") &&
    (await hp.locator('#ay-ext-steps li[data-step="hub"].done').count()) === 1,
  await hp.locator("#ay-ext-status").textContent(),
);
await hp
  .waitForFunction(() => (window as any).__opened.length > 0, null, { timeout: 120_000 })
  .catch(() => {});
check(
  "hosted script keeps the site's console open",
  (await hp.evaluate(() => (window as any).__opened.map((x: any) => x.url))).includes(
    "https://site.example/w/",
  ),
  await hp.evaluate(() => (window as any).__opened),
);
await hp.close();
// no hub running: the page says how to start one
const np = await ctx.newPage();
await np.goto("https://site.example/ext/");
await np.evaluate(() =>
  // A fresh browser: nothing paired yet (the page above paired this origin with the hub).
  localStorage.setItem("__gm", JSON.stringify({ origin: "http://127.0.0.1:9", token: "" })),
);
await np.evaluate(hosted);
await np.waitForSelector("#ay-ext-hint:not([hidden])", { timeout: 8_000 }).catch(() => {});
check(
  "hosted page without a hub says to run `ay ext up`",
  ((await np.locator("#ay-ext-hint").textContent()) ?? "").includes("ay ext up"),
  await np.locator("#ay-ext-hint").textContent(),
);
{
  // The official page recorded consent for its own site; settings list it, and Revoke drops it.
  const nsh = (sel: string) => np.locator(`ay-ext-root >> ${sel}`);
  await nsh(".fab").click();
  await nsh('[data-k="gear"]').click();
  const sites = await nsh('[data-k="sites"]').textContent();
  check(
    "settings list the sites allowed to use the console",
    (sites ?? "").includes("https://site.example"),
    sites,
  );
  await nsh('[data-k="sites"] button').first().click();
  check(
    "revoking a site removes it",
    ((await nsh('[data-k="sites"]').textContent()) ?? "").includes("None yet."),
    await nsh('[data-k="sites"]').textContent(),
  );
}
await np.close();

// another program holds the hub's port: it isn't taken for a hub, and never gets the token
{
  const seen: { path: string; token: string | null }[] = [];
  const foreign = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      seen.push({ path: new URL(req.url).pathname, token: req.headers.get("x-ay-ext-token") });
      return Response.json({ error: "not yours" }, { status: 403 });
    },
  });
  const visit = async (token: string) => {
    const p = await ctx.newPage();
    await p.goto("https://site.example/ext/");
    await p.evaluate((gm) => localStorage.setItem("__gm", JSON.stringify(gm)), {
      origin: `http://127.0.0.1:${foreign.port}`,
      token,
    });
    await p.evaluate(hosted);
    await p.waitForSelector("#ay-ext-hint:not([hidden])", { timeout: 8_000 }).catch(() => {});
    const gm = await p.evaluate(() => JSON.parse(localStorage.getItem("__gm") || "{}"));
    const pill = await p.locator("#ay-ext-status").textContent();
    await p.close();
    return { gm, pill };
  };
  const fresh = await visit("");
  check(
    "another program on the hub's port: a new browser uses the console instead",
    fresh.gm.token === "bridge" && (fresh.pill ?? "").includes("no console tab yet"),
    { token: fresh.gm.token, pill: fresh.pill },
  );
  await visit("a-real-hub-token");
  check(
    "it is asked only who it is, and never gets the hub token",
    seen.length > 0 && seen.every((r) => r.path.endsWith("/version") && !r.token),
    seen.map((r) => ({ path: r.path, token: !!r.token })),
  );
  foreign.stop(true);
}

// a first-time user pairs inside the open panel: replies must show without reopening it
{
  await ctx.route("https://fresh.example/**", (r) =>
    r.fulfill({ contentType: "text/html", body: "<!doctype html><title>Fresh</title><h1>Hi</h1>" }),
  );
  const f = await ctx.newPage();
  const fsh = (sel: string) => f.locator(`ay-ext-root >> ${sel}`);
  await f.goto("https://fresh.example/");
  await f.evaluate(prod);
  await fsh(".fab").click();
  await fsh('[data-k="pair"]').click();
  await fsh(".chs button").first().waitFor();
  const joined = await ayExt(["ch", "join", "https://fresh.example/", AGENTS[2]!]);
  const id = joined.stdout.match(/u-[0-9a-f]{8}/)?.[0] ?? "";
  await f.waitForTimeout(500);
  await ayExt(["say", id, "first reply"], asAgent(AGENTS[2]!));
  await fsh('[data-k="hist"] >> text=first reply')
    .waitFor({ timeout: 8_000 })
    .catch(() => {});
  check(
    "after pairing in the open panel, a reply shows without reopening it",
    ((await fsh('[data-k="hist"]').textContent()) ?? "").includes("first reply"),
    { id, hist: await fsh('[data-k="hist"]').textContent() },
  );
  await f.close();

  // With no hub, that button is the site's consent: it has to say so.
  await ctx.route("https://nohub.example/**", (r) =>
    r.fulfill({ contentType: "text/html", body: "<!doctype html><title>No hub</title>" }),
  );
  const n = await ctx.newPage();
  await n.goto("https://nohub.example/");
  await n.evaluate(() =>
    localStorage.setItem("__gm", JSON.stringify({ origin: "http://127.0.0.1:9", token: "" })),
  );
  await n.evaluate(prod);
  const nPair = n.locator('ay-ext-root >> [data-k="pair"]');
  await n.locator("ay-ext-root >> .fab").click();
  await n
    .locator("ay-ext-root >> text=Allow this site")
    .waitFor({ timeout: 8_000 })
    .catch(() => {});
  check(
    "with no hub, a new user is asked to allow the site, not to pair",
    (await nPair.textContent()) === "Allow this site",
    await nPair.textContent(),
  );
  await n.close();
}

// settings show the hub as a full base URL, not just the host
if (!(await sh(".panel").isVisible())) await sh(".fab").click();
await sh('[data-k="gear"]').click();
check(
  "settings show the hub's full base URL",
  (await sh('[data-k="origin"]').inputValue()) === `${base}/agent-yes/`,
  await sh('[data-k="origin"]').inputValue(),
);
await sh('[data-k="gear"]').click();

// unpair: token rotation drops the browser
await ayExt(["unpair"]);
await sh(".fab").click();
await page.waitForTimeout(200);
if (!(await sh(".panel").isVisible())) await sh(".fab").click();
await waitShadow(`!r.querySelector(".unpaired").hidden`).catch(() => {});
check("rotated token → console unpaired", await sh(".unpaired").isVisible());

await page.screenshot({ path: path.join(repo, "tmp/e2e-final.png") });
await browser.close();
hub.kill();
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
