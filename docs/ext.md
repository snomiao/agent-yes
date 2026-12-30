# `ay ext` — talk to agents from any web page (plan)

> Status: **implemented (local / tailnet).** Code: `ts/ext/` (hub, CLI, envelope,
> grant state), `ext/` (userscript). Tests: `ts/ext/*.spec.ts`, `ext/e2e/run.ts`
> (headless Chromium + real hub + stub `ay`, full lifecycle).

## Quick start

```bash
ay ext up        # build if needed, start the hub, mount it on the tailnet
# open https://<tailnet-host>/agent-yes/ext/ → Install (Tampermonkey / Violentmonkey)
ay ext dev       # same, plus rebuild on change; install dev.user.js instead
ay ext down      # unmount + stop
```

Layout on the tailnet host (other services share the host, so everything is under
`/agent-yes/`): page + scripts at `/agent-yes/ext/`, JSON API at
`/agent-yes/api/ext/*`. The hub binds `127.0.0.1:5262` (`AY_EXT_PORT`).

`AY_EXT_BASE` moves the whole layout to another base, so a branch deployment
runs beside main's: with `AY_EXT_BASE=/agent-yes-ext` the hub answers under
`/agent-yes-ext/ext/` and `/agent-yes-ext/api/ext/`, and `ay ext build` bakes the
base into the userscript, which then installs as a separate script
(`ay ext — agent console [agent-yes-ext]`) with its own storage. The console a
page keeps open (see below) is `<base>/w/`, as on agent-yes.com.

## agent-yes.com/ext/

The published copy. `https://agent-yes.com/ext/` serves the page and
`agent-yes.user.js` (built by `ext/hosted.ts` during the site deploy, from
`lab/ui/cf/build-assets.sh`). The script installs and updates from there and keeps
`https://agent-yes.com/w/` open as its console. It needs nothing else installed:
with no hub it reaches your agents through that console tab (see "Without a hub").

A hub is optional, for agents the console can't reach or to skip the console tab:

```bash
npm i -g agent-yes
ay ext up        # hub on http://127.0.0.1:5262/agent-yes; no local build needed
```

An npm install has no userscript source, so `ay ext up` only starts the hub, and
the hub's own `/agent-yes/ext/` redirects to agent-yes.com. A hub that answers (or
one set in the panel's settings) always wins over the console bridge. A hub on
another machine (a tailnet URL) goes in the settings, and the console then follows
that hub (`<hub>/w/`).

## Without a hub

The console tab (agent-yes.com/w/, which already holds your WebRTC rooms) does
what the hub does: agent list, channels, sends, the terminal tab, replies and eval
grants. Page consoles reach it through the userscript's own storage:

```
page tab   ── GM "bridge:req" { id, at, tabId, origin, op, args } ──▶ leader console tab
           ◀── GM "bridge:res:<id>" { status, data } ─────────────────
leader     ── window.__ayBridge.send/read/agents ──▶ the console's own connections
agents     ── `ay ch` (E2E) ──▶ replies and eval code ──▶ leader ──▶ page
```

- **A hub has to say it is one.** Another program may hold the hub's port. The
  script asks for `version`, without its token, before anything else; a server that
  doesn't answer like a hub counts as no hub.
- **Secrets stay in the console origin.**
  - The console exports a command-only `window.__ayBridge`: `agents()`,
    `send(ref, text)`, `read(ref, n)` and `onChange(cb)`.
  - No token, room secret or transport is reachable through it.
  - Read-only shares refuse sends.
- **One bus, invisible to pages.**
  - Requests and answers are values in the userscript's storage, which pages
    can't read or write.
  - Nothing goes over `postMessage`, `BroadcastChannel` or DOM attributes.
  - The leader checks every request: op whitelist, ids, age, a 512 KiB cap, a
    per-tab rate limit, duplicates dropped, and an origin taken from the
    userscript (never the page) with URLs limited to it.
- **Consent per site.**
  - The first use on a site asks in the panel ("Allow this site"), and only a
    real click grants it; the official ext page is the one exception.
  - Settings list the allowed sites with a Revoke button for each.
  - A page sees and posts to only its own origin's channels and `all`.
  - It can type into, or read, only agents connected to it.
- **One leader.**
  - Console tabs share a lease in the userscript's storage (2 s beat, 6 s
    stale).
  - A visible tab takes it from a hidden one, since Chrome throttles background
    tabs.
- **Replies.**
  - Each page channel with members gets its own end-to-end encrypted `ay ch`
    channel, held open by the leader.
  - The envelope's `reply` joins it, sends and syncs for a few seconds. This
    works with any `ay` that has `ay ch`.
  - The secret is replaced when an agent leaves.
- **Eval.**
  - Grants work as with the hub: per tab and agent, pinned to the origin, 30
    minutes idle, and ended by a send without the box or a revoke.
  - Each grant has its own channel, given only to that agent in the `eval`
    attribute.
  - Code posted there runs only in the granted tab, through the panel's usual
    poll and result loop. The result goes back on that channel and every run
    shows in the Eval log.
  - An ended grant closes its channel and forgets its secret.
- **Only real input drives the panel.**
  - The panel sits in a closed shadow root.
  - A capture listener drops every untrusted event, so a page can't tick
    "allow eval", press Send or connect an agent.
  - Drops and the Alt+A hotkey require `isTrusted`.
- **The console can't be framed:** `frame-ancestors 'none'` on /w/.

## Goal

A userscript ("the ext") that injects a small **ay console** into every page
the user visits. From it the user can:

1. pick an agent session (`ay ls` rows),
2. select content on the page — it is captured, converted to Markdown, and
   attached with its source URL,
3. type a message and send both to the agent,
4. optionally tick **allow eval**, which lets that agent run JavaScript **in
   that tab** through `ay ext eval <sessionRef> <code>` so it can read the
   page, click, fill forms, and report back.

Dev loop: the userscript is built with **vite-plugin-monkey** and served at
`https://<tailnet-host>/agent-yes/ext/dev.user.js` (via `tailscale serve`), so
installing it once in Tampermonkey/Violentmonkey gives live reload.

## Message format

What the agent receives on stdin (one `ay send`):

```xml
<ay-msg-7f3a>
<ay-ext-ctx-7f3a src="https://example.com/docs/page#section" title="Page title" eval="ay ext eval 7f3a <js>">
## Selected heading

Selected paragraph converted to **Markdown**, with [links](https://example.com/x)
and `code` kept.
</ay-ext-ctx-7f3a>

What the user typed in the console.
</ay-msg-7f3a>
```

- `$id` is a short random id per message (8 hex chars). It is also the **tab
  handle**: `ay ext eval 7f3a …` targets the tab that sent message `7f3a`.
  Suffixing tags with the id keeps nested/pasted `</ay-msg>` text in page
  content from closing the envelope early.
- Several `<ay-ext-ctx-$id>` blocks are allowed (multiple selections, added one
  at a time with "+ add selection").
- The `eval` attribute is present **only** when allow-eval was ticked. Its
  absence tells the agent it has no browser access for this message.
- Text inside the ctx block is escaped so it cannot contain the closing tag
  (`</ay-ext-ctx-$id>` → `<\/ay-ext-ctx-$id>`).
- No selection → no ctx block; the msg still carries `src` via a bare
  `<ay-ext-ctx-$id src="…" />` so the agent knows which page it came from.

Selection → Markdown: clone the `Range` contents into a detached fragment,
absolutize `href`/`src` against `location.href`, then run **turndown** (+ GFM
plugin for tables/strikethrough). Cap at 64 KiB per block; truncate with a
`… (truncated, N more chars)` marker.

## Pieces

```
browser tab                         host
┌──────────────────────┐   HTTPS    ┌──────────────────────────────┐
│ userscript (ext/)    │──────────▶ │ ay ext hub  /api/ext/*       │
│  shadow-DOM console  │  GM_xhr    │  ├ ls, send, tail (via `ay`)  │
│  selection→md        │◀────────── │  ├ grant table (msg id→tab)   │
│  eval runner         │  SSE/long  │  └ eval queue per tab         │
└──────────────────────┘  poll      └──────────────▲───────────────┘
                                                   │ HTTP (local)
                                    agent ── `ay ext eval 7f3a "<js>"`
```

### 1. Userscript (`ext/`)

- `ext/` package: `vite.config.ts` with `vite-plugin-monkey`, entry
  `ext/src/main.ts`. `@match *://*/*`, `@grant GM_xmlhttpRequest`,
  `GM_getValue`/`GM_setValue`, `@connect` for the serve host.
- UI mounted in a **closed shadow root** on a custom element `<ay-console>` so
  page CSS can't break it and it can't break the page. Hotkey to toggle
  (default `Alt+A`), plus a small floating button.
- Console contents: session picker (from `/api/ls`, filter box), list of
  captured selections (each removable), textarea, **allow eval** checkbox
  (default **off**, remembered per origin), Send.
- Replies: the console shows the session's recent output (`/api/tail/<id>`)
  so the user sees the agent's answer without switching to the terminal.
- All network goes through `GM_xmlhttpRequest` (bypasses page CSP/CORS; the
  page never sees the token).
- Config stored with `GM_setValue`: serve base URL, bearer token (pasted once,
  or fetched from a pairing flow, see §Security).
- Not in iframes by default (`@noframes`).

### 2. Hub API (`ay ext serve`, `ts/ext/hub.ts`)

A small standalone Bun server rather than new `ay serve` routes: it keeps the
browser bridge out of the Rust/TS serve mirror and drives agents through the
`ay` CLI (`ls --json`, `send --raw --no-wait`, `tail --plain`). Routes, all under
`/agent-yes/api/ext/`, guarded by the ext token (`x-ay-ext-token`) and refused when
the request carries a web-page `Origin` (only extension contexts — GM_xhr — and
local processes may call it):

| route                          | who calls   | does                                                                      |
| ------------------------------ | ----------- | ------------------------------------------------------------------------- |
| `POST pair`                    | userscript  | returns the token; needs `x-ay-ext-pair: 1` and no page Origin |
| `GET agents`                   | userscript  | running agents (`ay ls --json --active`)                                 |
| `GET tail?agent=`              | userscript  | the agent's recent output, shown in the console's Reply tab              |
| `POST /api/ext/msg`            | userscript  | records msg `$id` + grant first, then `ay send --raw --no-wait` the envelope |
| `GET /api/ext/poll?tab=<tabId>`| userscript  | long-poll / SSE: pending eval jobs for this tab                           |
| `POST /api/ext/result`         | userscript  | `{jobId, ok, value \| error, logs}`                                       |
| `POST /api/ext/eval`           | `ay ext eval` | `{ref, code, timeoutMs}` → waits for the result, returns it             |
| `GET /api/ext/tabs`            | `ay ext ls` | live tabs + grants                                                        |
| `POST /api/ext/revoke`         | both        | drop a grant                                                              |

State is in-memory (`ts/ext/state.ts`); grants die with the hub, by design.

### 3. CLI (`ay ext …`)

Added `"ext"` to `MANAGER_SUBCOMMANDS` in `ts/subcommands.ts` **and** the mirror in
`rs/src/cli.rs`.

```bash
ay ext eval <ref> <code>      # run JS in the tab behind msg/tab <ref>; prints JSON result
ay ext eval <ref> -           # code from stdin (multi-line scripts)
ay ext ls                     # connected tabs, their url, granted sessions, expiry
ay ext revoke <ref>           # drop a grant
ay ext up | down | status     # hub lifecycle + tailscale serve mounts
ay ext dev                    # up + `vite build --watch`
ay ext build                  # build ext/dist/agent-yes.user.js
ay ext serve [--port N]       # hub in the foreground
ay ext unpair                 # rotate the token (every browser re-pairs)
```

- `<ref>` = msg id (`7f3a`) or tab id. Resolves the *latest* grant on that tab.
- The caller's own session id is taken from the env the agent runs in
  (`AGENT_YES_ID`-style, as `ay send` already does for sender ancestry) and
  **must match** the grant's session — another agent can't reuse a grant.
- Output: `{"ok":true,"value":…}` JSON on stdout; non-zero exit + message on
  error / timeout (default 30 s, `--timeout`). Values are structured-cloned to
  JSON; DOM nodes are serialized as `outerHTML` (truncated); promises awaited.
- Help text tells agents the common recipes: `document.title`,
  `document.querySelector(…).innerText`, click, fill.

## Channels

Every page belongs to three channels (`ts/ext/channels.ts`):

| level  | id           | who hears it                                   |
| ------ | ------------ | ---------------------------------------------- |
| url    | `u-<hash8>`  | agents that joined this exact URL (hash included; a bare `#` counts as none) |
| origin | `o-<hash8>`  | agents that joined this origin                 |
| all    | `all`        | agents that joined the all-pages channel       |

- Agents join from the console (member chips / "+ agent") or with
  `ay ext ch join <ch> [agent]`; exited agents are pruned automatically.
- A message is delivered to every live member (fire-and-forget `ay send --raw`),
  appended to `<home>/ext/ch/<id>.jsonl`, and shown in the console history.
- The envelope is the `ay send` header plus `ch` and `to`:
  `<ay-msg-N from t ch to reply>`. `to` names up to three recipients and counts
  the rest (`a1b2c3, d4e5f6, 0a0b0c and 2 more`); the console's history uses the
  same rule, with the full list on hover.
- Agents answer with `ay ext say <ch> <text>` (the `reply` attribute). It reaches
  every other member and the page; the sender never gets its own message.
- The console stacks the avatars of every agent listening on the page (any of
  the three channels) at the top left of the input; the active channel's
  listeners are full colour, the rest dimmed, overflow collapses into `+N`.
- Eval grants apply per recipient: a message sent with "allow eval" grants it
  to each agent that received it, in that tab only.

## Drag an agent onto a page

Agent rows in the console (`<base>/w/`) are draggable. The drag carries
`application/x-agent-yes-agent` (JSON: `agentId`, `pid`, `cli`, `name`, `title`,
`cwd`) plus a `text/plain` fallback. The userscript watches `dragenter` /
`dragover` on every page; when that type is in the drag it shows a full-page
drop zone. A drop calls `ch/join` for the page's url channel with
`announce: true`: the hub joins the agent (by id, or by pid when the row had no
id), delivers it an `<ay-msg-…>` saying it is now connected to the page, and
logs that in the channel history.

Agents on a configured remote (`ay remote`, e.g. the WebRTC room the console
uses) can be connected too: the hub refreshes `ay ls --all-remotes` in the
background and addresses them as `<remote>:<agent id>`. A remote whose
`ay serve` predates the identity-guarded send gets the message as keystrokes
(`--raw-keys`), as the console types it. Not yet: a remote agent's reply
(`ay ext say` runs on its own machine) and its terminal tab.

## Trusted Types pages

Some pages (gemini.google.com) send `require-trusted-types-for 'script'`, and
the manager runs userscripts under it: a string into `innerHTML`, `eval` or
`Function` throws. The bundle routes every such sink through one policy,
`ay-ext` (`ext/src/tt.ts`); the dev loader evals the fetched build through its
own `ay-ext-dev` policy. turndown's import-time `DOMParser` probe is removed at
build time (it only ever gets DOM nodes). A page that also restricts policy
names (`trusted-types` without ours) still refuses the console.

## Self-hosted layout

With `AY_EXT_GUIDE=1` and `AY_EXT_CONSOLE=<url>`, `ay ext up` mounts a whole
deployment under one base. (`AY_EXT_CONSOLE` and `AY_EXT_ORIGIN` count only as
your shell exports them, not from a `.env` file.)

| Path | Served by |
| --- | --- |
| `<base>/` | the hub: a self-hosted guide (CSP `default-src 'none'`) |
| `<base>/w/` | `ay serve --port N`: the console |
| `<base>/ext/`, `<base>/api/ext/` | the hub |

The console sits at `/w/` so its service worker's scope stays out of `/ext/`:
a worker re-fetching `*.user.js` hides the response from the userscript
manager, which then shows raw JS instead of its install dialog.

## Dev and prod side by side

The dev loader defines `AY_EXT_DEV` before evaluating the build. A dev console
removes any prod console on the page and a prod console stands down when a dev
one exists (they coordinate through `ay-ext-root[data-build]`, the only thing
two userscripts reliably share). The dev console shows a purple `dev` badge.

## Background operation

Chrome MV3 service workers have no `RTCPeerConnection`, and a userscript has no
background context at all — it lives in pages. The options:

1. **Hub over HTTPS (current).** Works with no page open; reaches the agents
   this host's `ay` can address.
2. **A relay page.** One long-lived tab (the web console at `<base>/w/`) holds the WebRTC
   rooms; page consoles forward through it. Works with a userscript; the tab
   must stay open.
   When no console tab has stamped its heartbeat for 3 minutes, a page asks for one. If
   the last one said it closed, a page opens a new one in the background after a minute
   without an answer (15 seconds when you open the panel). Otherwise it waits 15
   minutes, since a hidden tab on a busy computer can be that slow. After opening one
   it waits 10 minutes before it may open another, doubling up to 6 hours until you
   look at a console tab. The settings can turn this off.
3. **A real MV3 extension with `chrome.offscreen`.** The only fully background
   WebRTC option in Chrome; needs an extension build instead of a userscript.

## Eval grant: semantics

"Eval is granted automatically after the user sends a message with allow-eval
checked":

- Grant key: `(tabId, sessionId)`; created by `POST /api/ext/msg` with
  `evalAllowed: true`.
- Scope: **only that tab**, **only that session**, **only while the tab stays
  on the same origin** (the runner refuses jobs if `location.origin` changed
  since the grant; a navigation within the origin keeps it).
- Lifetime: until the tab closes, the user unticks the box, presses "revoke"
  in the console, or **30 min of no new message** (each new allowed message
  renews it). Configurable.
- Visible: while a grant is live, the console button shows a badge; every eval
  run flashes it and is appended to a per-tab "eval log" in the console
  (code + result) the user can inspect.
- Messages sent **without** the box ticked revoke the grant for that session.

Runner: jobs execute in the page's main world (`unsafeWindow` /
`new Function` via `GM_addElement` script injection when CSP blocks eval;
fallback to the userscript sandbox with `unsafeWindow` access). Each job is
wrapped as an async function, has a timeout, and console output is captured
into `logs`.

## Security

This is remote code execution into a logged-in browser. Rules:

- Default off, per-message opt-in, scoped to one tab + one session, expiring.
- Token never exposed to the page (GM storage + GM_xhr only).
- Serve binds as today; the tailnet HTTPS mount is the transport. No public
  exposure.
- Pairing: the script calls `POST pair` (automatically on the ext page, or
  *Pair now* in the console). The ext token is separate from the `ay serve`
  token and only reaches ls/send/tail/eval. Web pages can't pair: a request
  with a page `Origin` is refused, and a custom header forces a CORS preflight
  that the hub never approves.
- The tailnet mount means any tailnet device can reach the hub; the token plus
  the Origin rule are what keep pages and other apps on the same host out.
- Denylist of origins where the console never injects (configurable; ships with
  none, but documented for banking etc.).
- Selected content is user-chosen and shown before sending; nothing is read
  from the page without a user action unless eval is granted.

## Dev setup

```bash
ay ext dev
# → vite (vite-plugin-monkey) on 127.0.0.1:5173
# → tailscale serve --bg --set-path /agent-yes/ext http://127.0.0.1:5173
# → install: https://<tailnet-host>/agent-yes/ext/dev.user.js
```

`dev.user.js` is generated by the hub from the built script's metadata block: a
loader that fetches the latest `agent-yes.user.js` with GM_xhr on every page load
and evals it, so `vite build --watch` output is live on reload without
reinstalling. (vite-plugin-monkey's own dev mode imports ES modules from the dev
server into the page, which page CSPs block on many sites.) Released builds are `agent-yes.user.js` attached to
GitHub releases (later).

## Build order (all done except 9: pairing hands out a separate ext token, not yet verb-scoped serve auth)

1. **Envelope + md** — `ext/src/envelope.ts` (format, escaping) and
   `ext/src/selection.ts` (range → md); unit tests with jsdom.
2. **Userscript skeleton** — vite-plugin-monkey config, shadow-DOM console,
   settings, ls + send via existing `/api/ls` and `/api/send`. Ships read-only
   value already (select → send).
3. **`ay ext dev`** — dev server + tailscale serve mount; verify install in
   Chrome via `rech`.
4. **Serve ext routes** in Rust (`rs/src/serve/ext.rs`), then TS mirror;
   contract tests.
5. **`ay ext eval / ls / revoke`** CLI + subcommand registration (TS + Rust).
6. **Runner** in the userscript: poll, execute, result, eval log, badge.
7. **Grant lifecycle** — expiry, origin pinning, revoke paths; tests.
8. **Reply view** — tail of the session in the console.
9. **Scoped ext token / pairing** (depends on the auth work).
10. Docs: README section, `ay ext --help`, SKILL.md note so agents know to use
    `ay ext eval` when they see an `eval=` attribute.

## Open questions

- Long-poll vs SSE for the tab channel (SSE is already used by
  `/api/ls/subscribe`; prefer it).
- Should eval also be offered through the WebRTC/room path for remote browsers?
  (Later — tailnet first.)
- Screenshots (`ay ext shot <ref>`) — needs html2canvas or a real extension;
  out of scope for the userscript MVP.
