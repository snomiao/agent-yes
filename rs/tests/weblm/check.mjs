// One disposable offline browser, a throwaway host and a Unix socket.
import { chromium } from "playwright";
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { runInNewContext } from "node:vm";
import { readFileSync, writeFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
// Pass a built agent-yes binary or dist/agent-yes.js to test the shipped entry.
const cli = resolve(process.argv[2] || "rs/target/debug/agent-yes");
const program = cli.endsWith(".js") ? process.execPath : cli;
const prefix = cli.endsWith(".js") ? [cli] : [];
process.chdir(import.meta.dirname);
const cwd = mkdtempSync(join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "wl-cc-"));
const socket = join(cwd, "mock.sock"),
  exec = promisify(execFile);
const home = join(cwd, "home");
const env = {
  HOME: cwd,
  AGENT_YES_HOME: home,
  AGENT_YES_NO_UPDATE: "1",
  PATH: cwd,
  TMPDIR: cwd,
  SOCKET: socket,
  RECHROME_URL: "invalid",
  RECH_ON: "remote",
  PLAYWRIGHT_MCP_PROFILE_DIRECTORY: "wrong",
};
const run = (args, profile = "Test 1") =>
  exec(program, [...prefix, ...args], {
    env: { ...env, RECHROME_PROFILE: profile },
    cwd,
    timeout: 48000,
  });
const base = "https://claude.ai/code",
  id = "session_01Example",
  other = "cse_Example_2";
const first = base + "/" + id;
let browser,
  context,
  current,
  scenario,
  seen = 0,
  opened = 0,
  attempts = 0,
  actions = 0,
  failed = false;
const tabs = new Map(),
  profiles = new Map(),
  loads = [];
const server = createServer(async (req, res) => {
  try {
    let body = "";
    for await (const b of req) body += b;
    const { session, kind, script, profile } = JSON.parse(body);
    attempts++;
    if (kind === "open") {
      opened++;
      if (!tabs.has(session)) {
        const p = await context.newPage(),
          pages = [];
        const scoped = { pages: () => pages };
        const page = new Proxy(p, {
          get(target, k) {
            if (k === "context") return () => scoped;
            assert.ok(
              ["url", "isClosed", "goto", "evaluate"].includes(k),
              "unexpected operation " + String(k),
            );
            if (k === "evaluate" && scenario === "swap")
              return async (...args) => {
                const result = await target.evaluate(...args);
                await target.evaluate(() =>
                  history.replaceState(null, "", "/code/session_switched"),
                );
                return result;
              };
            const prop = target[k];
            return typeof prop === "function" ? prop.bind(target) : prop;
          },
        });
        pages.push(page);
        if (scenario === "occupied") await p.setContent("<main>private draft</main>");
        tabs.set(session, { p, page, pages });
        profiles.set(session, profile);
      }
      current = tabs.get(session);
      assert.equal(profiles.get(session), profile);
      res.end("{}");
      return;
    }
    assert.equal(kind, "run-code");
    assert.equal(profiles.get(session), profile);
    const { page } = tabs.get(session);
    if (scenario === "transport") {
      res.end(JSON.stringify({ isError: true, result: "private diagnostic" }));
      return;
    }
    const result = await runInNewContext("(" + script + ")", Object.create(null))(page);
    if (scenario === "tamper") result.id = id + "X";
    res.end(JSON.stringify({ result: JSON.stringify(result), title: "private diagnostic" }));
  } catch (e) {
    failed = true;
    console.error(e);
    res.writeHead(500);
    res.end();
  }
});
async function launch(args, profile = "Test 1") {
  let result;
  try {
    result = await run(["weblm", "claude", ...args, "--json"], profile);
    result.code = 0;
  } catch (e) {
    result = e;
  }
  assert.equal(result.stderr, "");
  assert.equal(result.stdout.trim().split("\n").length, 1);
  assert.doesNotMatch(
    result.stdout,
    /private diagnostic|private tool|wrong user|hidden reply|private draft/,
  );
  const data = JSON.parse(result.stdout);
  assert.equal(result.code, data.ok ? 0 : 2, JSON.stringify(data));
  assert.equal(failed, false);
  return data;
}
const check = (label) => console.log("PASS", ++seen, label);
const tail = (session = id, profile) => launch(["tail", session], profile);
const ls = () => launch(["ls"]);
const err = (error) => ({ ok: false, error });
const answer = (status = "idle", text = "Latest\nnext line", session = id) => ({
  ok: true,
  id: session,
  status,
  text,
});
const html = (status = "idle", msg = "Latest<br>next line", sid = id) =>
  '<nav><a aria-current="page" href="/code/' +
  sid +
  '">Selected</a></nav><main data-session-id="' +
  sid +
  '">' +
  '<span data-testid="session-status">' +
  status +
  "</span>" +
  '<section data-message-author-role="assistant">Older</section>' +
  '<section data-message-author-role="user">wrong user<span class="font-claude-response">wrong user</span></section>' +
  '<section data-message-author-role="assistant" data-message-id="reply-new">' +
  '<div data-testid="thinking">private tool</div><div class="standard-markdown">' +
  msg +
  "<button>Copy</button><span hidden>hidden reply</span></div>" +
  '<div data-testid="tool-result"><div class="markdown">private tool</div></div></section>' +
  '<section data-role="assistant" hidden>hidden reply</section>' +
  '<section data-role="user">wrong user</section><textarea>private draft</textarea></main>';
const sessions =
  "<aside><nav><ul>" +
  '<li data-session-id="' +
  id +
  '" data-status="running"><a href="/code/' +
  id +
  '?from=cli&amp;m=0"><span data-testid="session-title">First</span><time>now</time></a></li>' +
  '<li><a href="/code/' +
  other +
  '/">Second</a><span role="status">Needs input</span></li>' +
  '<li><a href="/code/' +
  id +
  '">First</a></li><li><a href="/code/session_AA">Third</a></li>' +
  '<li><a href="/code/cse_B#view">Last</a><span data-testid="status-badge">Completed</span></li></ul></nav></aside>' +
  '<a href="https://claude.ai.other.invalid/code/session_Bad">bad</a>' +
  '<a href="/chat/session_Bad">bad</a><a href="/code/session_Bad/more">bad</a>' +
  '<a href="/code/session_Bad%2Fmore">bad</a><a href="/code/new">new</a>' +
  '<main><div data-testid="assistant-message"><a href="/code/session_Ignore">wrong user</a></div></main>';
try {
  assert.equal((await run(["mod", "ls"])).stdout.trim(), "profile  bundled\nprofile-codex  bundled\nprofile-claude  bundled\nprofile-agy  bundled\ncodex-cloud  bundled");
  await assert.rejects(run(["mod", "run", "weblm", "--help"]), { code: 1 });
  assert.equal((await run(["mod", "add", "weblm"])).stdout.trim(), "add weblm");
  check("the reader is absent until explicitly installed from this release");
  writeFileSync(
    join(cwd, "rech"),
    "#!" + process.execPath + "\n" + readFileSync("mock.cjs", "utf8"),
    { mode: 0o700 },
  );
  server.listen(socket);
  await once(server, "listening");
  browser = await chromium.launch({
    headless: true,
    args: [
      "--mute-audio",
      "--disable-background-networking",
      "--disable-extensions",
      "--disable-sync",
      "--disable-component-update",
      "--no-pings",
      "--host-resolver-rules=MAP * ~NOTFOUND",
    ],
  });
  context = await browser.newContext({ offline: true, serviceWorkers: "block", permissions: [] });
  await context.route("**/*", async (route) => {
    const req = route.request(),
      url = req.url();
    assert.equal(req.method(), "GET");
    assert.equal(req.resourceType(), "document");
    assert.ok([first, base, base + "/" + other].includes(url), "non-fixture navigation");
    loads.push(url);
    const body =
      url === base ? sessions : html("idle", "Latest<br>next line", url.split("/").pop());
    await route.fulfill({
      status: 200,
      contentType: "text/html",
      body: '<!doctype html><meta charset="utf-8">' + body,
    });
  });
  await context.exposeFunction("recordChange", () => {
    actions++;
  });
  await context.addInitScript(() => {
    for (const key of ["click", "beforeinput", "input", "keydown", "submit", "paste", "focusin"])
      window.addEventListener(key, () => window.recordChange(), true);
  });
  for (const args of [
    ["tail", id + "?x"],
    ["tail", "../new"],
    ["tail", "session_*"],
    ["tail", "--help"],
    ["send", id, "anything"],
    ["wake"],
    ["ls", "extra"],
    ["call", id],
  ])
    assert.equal((await launch(args)).ok, false);
  for (const profile of ["", "--on", "a/b", "x\n"])
    assert.deepEqual(await tail(id, profile), err("profile_required"));
  assert.equal(attempts, 0);
  check("invalid arguments, missing profiles and write commands never reach the browser");
  assert.deepEqual(await tail(), answer());
  assert.deepEqual(loads, [first]);
  check(
    "first read opens only the exact background session and returns the last visible assistant reply",
  );
  const target = current;
  const put = async (body) => target.p.setContent(body);
  await put(html("working", "Progress <strong>now</strong><pre>α\n  β</pre>"));
  assert.deepEqual(await tail(), answer("working", "Progress now\nα\n  β"));
  assert.deepEqual(loads, [first]);
  check("reuses the tab and preserves line breaks, code indentation and Unicode");
  await put(
    html(
      "idle",
      '<div style="display:contents"><span style="display:contents">Nested ' +
        '<div style="display:contents"><strong>reply</strong></div><br>next line' +
        '<span hidden style="display:contents">hidden reply</span>' +
        '<span aria-hidden="true" style="display:contents">hidden reply</span>' +
        '<span style="display:contents;visibility:hidden">hidden reply</span>' +
        '<span style="display:none">hidden reply</span>' +
        '<span data-testid="tool-result" style="display:contents">private tool</span>' +
        "</span></div>",
    ).replace(
      "</main>",
      '<section data-role="assistant" style="display:contents"><span>hidden reply</span></section></main>',
    ),
  );
  assert.deepEqual(await tail(), answer("idle", "Nested reply\nnext line"));
  check("visible replies traverse nested display:contents without hidden or tool text");
  await put(html("", "working. Needs input. Completed."));
  assert.deepEqual(await tail(), answer("unknown", "working. Needs input. Completed."));
  check("status is never derived from assistant prose");
  await put(
    html("working").replace(
      "</main>",
      '<div data-testid="permission-request">Confirm</div></main>',
    ),
  );
  assert.deepEqual(await tail(), answer("needs_input"));
  check("visible permission request takes priority");
  await put(
    '<main><div data-testid="assistant-message"><div class="font-claude-response">Streamed</div></div><button aria-label="Stop generating">stop</button></main>',
  );
  assert.deepEqual(await tail(), answer("working", "Streamed"));
  check("nested assistant markup and an explicit generation control");
  await put(
    html("idle").replace(
      "</main>",
      '<section data-message-author-role="assistant" data-message-id="reply-new">second</section></main>',
    ),
  );
  assert.deepEqual(await tail(), err("ambiguous_reply"));
  await put(html("idle", "Latest", id + "2"));
  assert.deepEqual(await tail(), err("wrong_session"));
  check("ambiguous replies and stale DOM identity fail closed");
  await put(html());
  target.pages.push(target.page);
  assert.deepEqual(await tail(), err("ambiguous_tab"));
  target.pages.pop();
  await target.p.evaluate(() => history.replaceState(null, "", "/code/session_01ExampleExtra"));
  assert.deepEqual(await tail(), err("wrong_session"));
  assert.equal(loads.length, 1);
  check("duplicate tabs and prefix collisions refuse without navigation");
  await target.p.evaluate(() =>
    history.replaceState(null, "", "/code/session_01Example?from=cli&m=0"),
  );
  assert.deepEqual(await tail(), answer());
  check("query parameters on an exact tab do not change its identity");
  await put('<main><input type="password"></main>');
  assert.deepEqual(await tail(), err("login"));
  await put('<main data-testid="session-not-found">absent</main>');
  assert.deepEqual(await tail(), err("not_found"));
  check("login and unavailable sessions are explicit failures");
  await put(html());
  scenario = "transport";
  assert.deepEqual(await tail(), err("browser_failed"));
  scenario = "tamper";
  assert.deepEqual(await tail(), err("wrong_session"));
  scenario = "";
  check("browser diagnostics stay private and transport response IDs are rechecked");
  scenario = "swap";
  assert.deepEqual(await tail(), err("wrong_session"));
  scenario = "";
  await target.p.evaluate(() => history.replaceState(null, "", "/code/session_01Example"));
  await put(
    '<div data-session-id="session_01ExampleOld"><main><section data-role="assistant">wrong user</section></main></div>',
  );
  assert.deepEqual(await tail(), err("wrong_session"));
  await put(html());
  check("a page switch during read and a stale outer session container cannot leak a reply");
  scenario = "occupied";
  assert.deepEqual(await tail(id, "Other profile"), err("wrong_session"));
  scenario = "";
  check("a nonempty blank tab is never replaced");
  assert.deepEqual(await tail(other), answer("idle", "Latest\nnext line", other));
  assert.notEqual(current, target);
  assert.deepEqual(await tail(id, "Test 2"), answer());
  assert.notEqual(current, target);
  check("cse_ IDs supported with separate tabs per profile and ID");
  assert.deepEqual(await ls(), {
    ok: true,
    sessions: [
      { id, title: "First", status: "working" },
      { id: other, title: "Second", status: "needs_input" },
      { id: "session_AA", title: "Third", status: "unknown" },
      { id: "cse_B", title: "Last", status: "idle" },
    ],
  });
  check("session list distinguishes statuses, ignores non-session links, deduplicates by exact ID");
  const index = current;
  await index.p.setContent(sessions + '<nav><a href="/code/' + id + '">Different</a></nav>');
  assert.deepEqual(await ls(), err("conflicting_sessions"));
  await index.p.setContent('<main data-testid="session-list-empty">Empty</main>');
  assert.deepEqual(await ls(), { ok: true, sessions: [] });
  check("conflicting titles fail and explicit empty state succeeds");
  await put(
    '<main><div data-role="user">wrong user</div><div data-testid="tool-result">private tool</div></main>',
  );
  assert.deepEqual(await tail(), err("no_reply"));
  check("missing assistant message never returns a user or tool turn");
  assert.equal(actions, 0);
  assert.equal(attempts, 2 * opened);
  assert.deepEqual(loads, [first, base + "/" + other, first, base]);
  assert.ok(
    readdirSync(join(home, "modules")).every(
      (s) =>
        s === "weblm.json" ||
        s === ".lock" ||
        /^weblm-[a-f0-9]{32}\.js$/.test(s) ||
        /^weblm-claude-[a-f0-9]{20}\.lock$/.test(s),
    ),
  );
  check("no clicks, input, submissions, focus changes or persisted transcripts");
  await run(["mod", "rm", "weblm"]);
  assert.equal((await run(["mod", "ls"])).stdout.trim(), "profile  bundled\nprofile-codex  bundled\nprofile-claude  bundled\nprofile-agy  bundled\ncodex-cloud  bundled");
  await assert.rejects(run(["mod", "run", "weblm", "--help"]), { code: 1 });
  check("removal disables the reader");
} finally {
  server.close();
  await browser?.close();
  rmSync(cwd, { recursive: true, force: true });
}
