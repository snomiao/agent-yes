// Pure, DOM-free logic for the agent-yes console (lab/ui/index.html).
//
// Extracted into its own ES module so it can be unit-tested in vitest
// (tests/ui-logic/console-logic.spec.ts) while the browser imports it directly
// — no build step. Everything here is a pure function of its arguments: no
// document/window/localStorage access, no Date.now() except via an injected
// `now` so age() is deterministic under test.

// An agent entry as surfaced by /api/ls (the fields this module reads):
//   { cli, cwd, title, status_text, prompt, status, started_at, pid, _host }

// claude is the default CLI — show the cli name only when it differs, so the
// common case stays uncluttered and the identity (repo/branch) leads instead.
export const cliLabel = (e) =>
  e.cli && e.cli !== "claude" ? e.cli + (e.codex_profile ? "@" + e.codex_profile : "") : "";

// Collapse an arbitrary burst of notifications into one callback on the next
// animation frame. ResizeObserver/window.resize/pointermove can all fire many
// times before the browser can paint; doing xterm measurements in each handler
// creates forced-layout work that competes with terminal input and output.
// The injected frame functions keep this DOM-free and deterministic in tests.
export function createFrameScheduler(
  run,
  requestFrame = (cb) => requestAnimationFrame(cb),
  cancelFrame = (id) => cancelAnimationFrame(id),
) {
  let frame = null;
  let disposed = false;
  const flush = () => {
    frame = null;
    if (!disposed) run();
  };
  return {
    schedule() {
      if (disposed || frame !== null) return;
      frame = requestFrame(flush);
    },
    flush() {
      if (disposed) return;
      if (frame !== null) cancelFrame(frame);
      frame = null;
      run();
    },
    dispose() {
      disposed = true;
      if (frame !== null) cancelFrame(frame);
      frame = null;
    },
  };
}

// Spots output the WebGL renderer handles badly. It caches one bitmap per glyph
// AND colour, so output with an unbounded set of colours (per-character
// truecolor gradients) never hits the cache and re-uploads atlas pages every
// frame, dropping to a few fps. Ordinary output, even a busy truecolor TUI,
// adds almost no pages once warm. Call the result for each page added; it
// returns true once `limit` were added within `windowMs`. The window is long
// because a thrashing renderer is slow, and so adds pages slowly too.
export function createAtlasGuard(limit = 8, windowMs = 5000) {
  let added = [];
  return (now) => {
    added = added.filter((t) => now - t < windowMs);
    added.push(now);
    return added.length >= limit;
  };
}

// Resize has two very different kinds of work. While the pointer/window is
// moving, keep the display responsive with at most one cheap callback per
// frame. Expensive layout (xterm font metrics, overlays, tree wires) runs once
// only after notifications have been quiet for `settleMs`.
export function createSettledFrameScheduler(
  onFrame,
  onSettle,
  settleMs = 120,
  requestFrame = (cb) => requestAnimationFrame(cb),
  cancelFrame = (id) => cancelAnimationFrame(id),
  setTimer = (cb, ms) => setTimeout(cb, ms),
  clearTimer = (id) => clearTimeout(id),
) {
  let frame = null;
  let timer = null;
  let disposed = false;
  const frameRun = () => {
    frame = null;
    if (!disposed) onFrame();
  };
  const settleRun = () => {
    timer = null;
    if (!disposed) onSettle();
  };
  return {
    schedule() {
      if (disposed) return;
      if (frame === null) frame = requestFrame(frameRun);
      if (timer !== null) clearTimer(timer);
      timer = setTimer(settleRun, settleMs);
    },
    flush() {
      if (disposed) return;
      if (frame !== null) cancelFrame(frame);
      if (timer !== null) clearTimer(timer);
      frame = timer = null;
      onFrame();
      onSettle();
    },
    dispose() {
      disposed = true;
      if (frame !== null) cancelFrame(frame);
      if (timer !== null) clearTimer(timer);
      frame = timer = null;
    },
  };
}

// Windows daemons report cwds with backslashes (C:\Users\…\tree\main); every
// cwd parser/comparator below assumes forward slashes, so normalize once here.
// Without this a Windows host's agents parse no owner/repo/branch and render as
// a bare "user@host://" with no path identity.
export function normCwd(cwd) {
  return (cwd || "").replace(/\\/g, "/");
}

// Where an agent works: the dir its shells run in (`workdir`, sampled by the
// wrapper and sent by serve), else the dir it was spawned in. A lane spawned in
// one dir that cds into a worktree is shown, grouped and searched by the
// worktree, not by where it started.
export function agentDir(e) {
  return (e && (e.workdir || e.cwd)) || "";
}

// Parse owner/repo/branch from a cwd like .../ws/<owner>/<repo>/tree/<branch>.
// A cwd inside a git submodule keeps trailing path after the worktree branch
// (e.g. .../tree/share/lib/bot, where lib/bot is a submodule). The owner/repo/
// branch still describe the superproject worktree — git itself resolves a
// submodule cwd's identity to the superproject — so we surface the submodule's
// leaf dir as `sub` to keep nested repos distinguishable. `sub` is "" when the
// cwd is the worktree root.
export function repoBranch(e) {
  const m = /\/([^/]+)\/([^/]+)\/tree\/([^/]+)(\/.*)?$/.exec(normCwd(agentDir(e)));
  if (!m) return null;
  const sub = (m[4] || "").split("/").filter(Boolean).pop() || "";
  return { owner: m[1], repo: m[2], branch: m[3], sub };
}

// Identity string for the left panel. cap=true → repo/branch each clipped to
// 3 chars for the compact one-line view (e.g. "age/mai").
export function ident(e, cap) {
  const rb = repoBranch(e);
  if (!rb) return "";
  const c = (s) => (cap && s.length > 3 ? s.slice(0, 3) : s);
  const sub = rb.sub ? `→${rb.sub}` : "";
  return `${c(rb.repo)}/${c(rb.branch)}${sub}`;
}

// ---- device-aware identity (multi-room) -----------------------------------
// When several machines' agents are aggregated into one list, an agent's full
// identity is user@host:owner/repo/branch. The device (user@host) comes from the
// codehost peer label on `_host`; the path (owner/repo/branch) from the cwd.

// Split a codehost device label into { user, host }. "alice@laptop" → both parts;
// "laptop" (no @) → host only; "" / missing → both empty (a local/unknown device).
export function deviceParts(host) {
  if (!host) return { user: "", host: "" };
  const at = String(host).indexOf("@");
  return at >= 0
    ? { user: String(host).slice(0, at), host: String(host).slice(at + 1) }
    : { user: "", host: String(host) };
}

// The five identity fields, in display order, for one agent.
export function identFields(e) {
  const d = deviceParts(e._host);
  const rb = repoBranch(e) || { owner: "", repo: "", branch: "", sub: "" };
  return {
    user: d.user,
    host: d.host,
    owner: rb.owner,
    repo: rb.repo,
    branch: rb.branch,
    sub: rb.sub,
  };
}

const IDENT_ORDER = ["user", "host", "owner", "repo", "branch", "sub"];

// Precompute, over the whole shown list: which fields are uniform (identical for
// every agent — so they can be omitted) and whether any device info exists at
// all (if not, we render the legacy path-only identity, no user@host: prefix).
export function identContext(entries) {
  const fields = entries.map(identFields);
  const uniform = {};
  for (const f of IDENT_ORDER) uniform[f] = new Set(fields.map((x) => x[f])).size <= 1;
  const anyDevice = fields.some((x) => x.user || x.host);
  return { uniform, anyDevice };
}

// Per-field clip for the compact identity. Was 3, which turned every row into
// an unreadable "sno/age/mai" — three-letter stubs distinguish nothing a human
// can name, and the field-blanking below already removes what is uniform, so
// what survives is exactly the part worth reading. 12 fits the common repo and
// branch names whole ("agent-yes", "CapsLockX", "main") and still bounds a
// long feature-branch name so the title column keeps its room.
export const IDENT_CAP = 12;

// Build an agent's compact identity against a precomputed identContext. Each
// field is clipped to `cap` chars (compact one-liner) and BLANKED when uniform
// across the list — but the separators (@ : / /) are kept so the string stays
// machine-parseable: e.g. all on one device → "@:agent-yes/main", a mixed-device
// list → "alice@laptop:agent-yes/main". A purely local list (no devices anywhere)
// falls back to the legacy "owner/repo/branch" with no device prefix.
//
// `parent` is this row's tree parent entry (a subagent's superagent), when it
// has one. A field that matches the parent's is ALSO blanked: the nesting
// already conveys it, so a subagent in the same worktree as its parent shows
// only what differs — often just the submodule leaf (e.g. "//→bot"), or nothing
// at all (hidden by hasIdent) when it's the very same checkout.
export function compactIdent(e, ctx, cap = IDENT_CAP, parent = null) {
  const m = identFields(e);
  const p = parent ? identFields(parent) : null;
  const clip = (s) => (cap && s.length > cap ? s.slice(0, cap) : s);
  const blank = (f) => ctx.uniform[f] || (p != null && p[f] === m[f]);
  const v = (f) => (blank(f) ? "" : clip(m[f]));
  // Submodule leaf is shown in full (the finest-grain distinguisher) and joined
  // with → rather than / so it reads as "inside that worktree".
  const sub = blank("sub") ? "" : m.sub;
  const path = `${v("owner")}/${v("repo")}/${v("branch")}${sub ? `→${sub}` : ""}`;
  return ctx.anyDevice ? `${v("user")}@${v("host")}:${path}` : path;
}

// The full, uncapped identity for a hover title — every field shown, device
// prefix only when this agent actually has device info.
export function fullIdent(e) {
  const m = identFields(e);
  const sub = m.sub ? `→${m.sub}` : "";
  const path = `${m.owner}/${m.repo}/${m.branch}${sub}`;
  return m.user || m.host ? `${m.user}@${m.host}:${path}` : path;
}

// True when a compact identity carries at least one real character (not just
// separators) — used to decide whether to render the identity span at all.
export function hasIdent(s) {
  return /[^@:/]/.test(s || "");
}

// Count of distinct devices (user@host) present in the list. >1 means "not
// alone" → worth showing the device tag in the detailed view.
export function deviceCount(entries) {
  const set = new Set();
  for (const e of entries) {
    const { user, host } = deviceParts(e._host);
    if (user || host) set.add(user + "@" + host);
  }
  return set.size;
}

// Derive codehost-style mnemonic tags from a cwd like .../ws/<owner>/<repo>/tree/<wt>.
export function tagsFor(e) {
  const t = [];
  const rb = repoBranch(e);
  if (rb) {
    t.push(["repo", `${rb.owner}/${rb.repo}`], ["wt", rb.branch]);
    if (rb.sub) t.push(["sub", rb.sub]); // submodule leaf, when cwd is nested
  }
  const cli = cliLabel(e);
  if (cli) t.push(["cli", cli]);
  if (e._host) t.push(["host", e._host]); // codehost rooms: which machine
  return t;
}

// Compact git indicator from the record's `git` snapshot (server-side
// `git status --porcelain=v2 --branch`): "±3" real changed files, "⑂2"
// submodule pin-bumps, "⊙1" submodule internal dirt, "↑1" ahead, "↓2" behind.
// Pins/sub-dirt are split out of "±" so submodule drift (constant in a repo with
// many submodules) never buries the real file edits. Returns "" when there's no
// git info or the tree is clean and in sync, so a tidy repo adds no noise. Branch
// itself is shown via the path identity.
export function gitLabel(e) {
  const g = e.git;
  if (!g) return "";
  const parts = [];
  if (g.changed > 0) parts.push("±" + g.changed);
  if (g.pins > 0) parts.push("⑂" + g.pins);
  if (g.subDirty > 0) parts.push("⊙" + g.subDirty);
  if (g.ahead > 0) parts.push("↑" + g.ahead);
  if (g.behind > 0) parts.push("↓" + g.behind);
  return parts.join(" ");
}

// ---- host resources (the room row's CPU/mem chip) ---------------------------

// CPU as a share of the machine's cores. loadavg is a run-queue length, so on an
// N-core box a load of N is exactly saturated = 100%; values above that are real
// oversubscription and are deliberately NOT clamped — "320%" is the useful
// signal. Null when the host didn't report enough to compute it.
export function cpuPct(h) {
  const load = h?.loadavg?.[0];
  return h?.cpus && Number.isFinite(load) ? Math.round((load / h.cpus) * 100) : null;
}

// Memory USED as a share of total. Prefers `available` over `free`: on macOS
// `free` counts only wholly-free pages and ignores reclaimable inactive ones, so
// it reads as ~99% used on a perfectly healthy machine (the two differ by ~20x
// in practice). Falls back to `free` for daemons that don't send `available`.
export function memPct(h) {
  const total = h?.mem?.total;
  if (!total) return null;
  const avail = Number.isFinite(h.mem.available) ? h.mem.available : h.mem.free;
  return Number.isFinite(avail) ? Math.round(((total - avail) / total) * 100) : null;
}

// Label + severity for a room's resource chip, given every host serving it. A
// room can hold several machines (a codehost room) and one number cannot
// honestly describe N of them, so the chip reports the WORST and the caller's
// tooltip breaks it down per host.
//
// Returns { label, warn }. An EMPTY label means "render nothing" — a daemon that
// stubs mem to 0 and reports no loadavg must not leave a stray empty chip.
// `warn` marks genuine pressure: at or past core saturation, or memory nearly
// exhausted — same "only shout when it means something" rule as the git chip.
export function resLabel(stats) {
  const list = (stats || []).filter(Boolean);
  const cpus = list.map(cpuPct).filter((v) => v !== null);
  const mems = list.map(memPct).filter((v) => v !== null);
  const cpu = cpus.length ? Math.max(...cpus) : null;
  const mem = mems.length ? Math.max(...mems) : null;
  const label = [cpu === null ? "" : `cpu ${cpu}%`, mem === null ? "" : `mem ${mem}%`]
    .filter(Boolean)
    .join(" · ");
  return { label, warn: (cpu !== null && cpu >= 100) || (mem !== null && mem >= 90) };
}

// Task-progress badge ("2/5") from the agent's parsed todo block (e.tasks =
// { done, total }, computed live in /api/ls). Empty string when no todo block was
// confidently detected — the badge is omitted entirely, never shown as "0/0".
// Why a share room is not connecting, from RTCClient.connect()'s error, as a
// short row label plus a tooltip that says what to do. null when the error is
// not one we can explain (the row then just shows "offline").
export function roomFailHint(err) {
  const m = String(err ?? "");
  if (!m) return null;
  if (/room not open/.test(m))
    return {
      label: "not hosted",
      tip:
        "No host has ever opened this room: the link is stale (or the daemon " +
        "hosts a different room). Run `ay serve status` on the host and open " +
        "the share link it prints.",
    };
  if (/room rejected/.test(m))
    return {
      label: "link rejected",
      tip:
        "The signaling server rejected this link (" +
        m.replace(/^room rejected: /, "") +
        "): the room was rotated. Get the current link with `ay serve status`.",
    };
  if (/no host in room|that host left/.test(m))
    return { label: "host offline", tip: "The room exists but no host is in it right now." };
  if (/no network path/.test(m))
    return {
      label: "unreachable",
      tip:
        "The host answered but no network path opened (NAT/firewall). For a " +
        "host behind NAT (e.g. Docker): ay serve install --webrtc " +
        "--ice-public-ip auto --ice-udp-port 47000 and publish that UDP port, " +
        "or give it a TURN relay (CF_TURN_KEY_ID + CF_TURN_API_TOKEN).",
    };
  if (/old agent-yes|old unencrypted/.test(m)) return { label: "upgrade host", tip: m };
  return null;
}

// ---- agent-yes versions of a room's hosts ---------------------------------
// A host's version is what its own /api/version says once connected, else
// what it reported in its room hello (the roster, lab/ui/cf/roomRouting.ts).
// A host is marked when it is older than the newest host in its room, or than
// the release this page was built from (index.html's AY_VERSION, "" unknown).

const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

// -1 / 0 / 1 like a sort comparator; null when either is not a version. A
// prerelease sorts below its release (the order roomRouting.ts uses too).
export function compareVersions(a, b) {
  const x = VERSION_RE.exec(String(a ?? ""));
  const y = VERSION_RE.exec(String(b ?? ""));
  if (!x || !y) return null;
  for (let i = 1; i <= 3; i++) {
    const d = Number(x[i]) - Number(y[i]);
    if (d) return Math.sign(d);
  }
  if (!x[4] || !y[4]) return x[4] ? -1 : y[4] ? 1 : 0;
  const p = x[4].split(".");
  const q = y[4].split(".");
  for (let i = 0; i < Math.max(p.length, q.length); i++) {
    if (p[i] === undefined) return -1;
    if (q[i] === undefined) return 1;
    const pn = /^\d+$/.test(p[i]);
    const qn = /^\d+$/.test(q[i]);
    if (pn && qn && Number(p[i]) !== Number(q[i])) return Math.sign(Number(p[i]) - Number(q[i]));
    if (pn !== qn) return pn ? -1 : 1;
    if (!pn && p[i] !== q[i]) return p[i] < q[i] ? -1 : 1;
  }
  return 0;
}

const UPDATE_HOW =
  "restart it (agent-yes updates itself when it starts), or run " +
  "bun add -g agent-yes@latest (or npm install -g agent-yes@latest) on it";

// One host's version chip: null when its version is unknown, else
// { label, old, tip }. `room`: the known versions of every host in its room.
export function hostVersionMark(ver, room = [], page = "") {
  if (compareVersions(ver, ver) === null) return null;
  let newest = ver;
  for (const v of room) if (compareVersions(v, newest) > 0) newest = v;
  const fromPage = compareVersions(page, newest) > 0;
  const ref = fromPage ? page : newest;
  if (compareVersions(ver, ref) >= 0) return { label: ver, old: false, tip: `agent-yes ${ver}` };
  const than = fromPage ? `this console's build (${ref})` : `the newest host in this room (${ref})`;
  return {
    label: ver,
    old: true,
    tip: `agent-yes ${ver} is older than ${than}. Update: ${UPDATE_HOW}.`,
  };
}

// A room row's version chip from its hosts [{ name, ver }]: null when none has
// a known version; else the version, or the "lowest–highest" range, `old` when
// any host is marked, and a tooltip with one line per host.
export function roomVersionMark(hosts, page = "") {
  const known = (hosts || []).filter((h) => h && compareVersions(h.ver, h.ver) !== null);
  if (!known.length) return null;
  const vers = known.map((h) => h.ver).sort(compareVersions);
  const lo = vers[0];
  const hi = vers[vers.length - 1];
  const marks = known.map((h) => ({ name: h.name, m: hostVersionMark(h.ver, vers, page) }));
  return {
    label: compareVersions(lo, hi) === 0 ? lo : `${lo}–${hi}`,
    old: marks.some((x) => x.m.old),
    tip: marks.map((x) => `${x.name || "host"}: ${x.m.tip}`).join("\n"),
  };
}

export function taskLabel(e) {
  const t = e.tasks;
  if (!t || typeof t.total !== "number" || t.total <= 0) return "";
  return `${t.done}/${t.total}`;
}

// Display metadata for status flags matched server-side against an agent's
// screen (ts/badges.ts BADGE_DEFS — matching runs server-side; the API sends
// just the matched ids in e.badges). Keep the label/title text here in sync
// with ts/badges.ts. An id with no entry still renders (falls back to the raw
// id), so a newly-added server-side badge is never silently dropped.
export const BADGE_META = {
  "goal-active": { label: "goal", title: "A /goal Stop-hook loop is active on this agent" },
  "session-limit": {
    label: "limit",
    title: "Usage session limit hit — waiting for the reset time shown on screen",
  },
  retrying: {
    label: "retry",
    title: "Waiting for the API — the CLI is auto-retrying on its own backoff (no action needed)",
  },
  typing: {
    label: "typing",
    title: "The user is typing at this agent's terminal — ay send backs off until they pause",
  },
  // Dynamic footer counters: the wire id carries the captured footer text
  // after a ":" ("shells:4 shells") and "$1" below is substituted with it,
  // so the chip reads exactly like the CLI footer ("1 shell", "PR #310").
  shells: {
    label: "$1",
    title: "Background shells running in this session ($1 in the CLI footer)",
  },
  monitors: {
    label: "$1",
    title: "Active Monitor watchers in this session ($1 in the CLI footer)",
  },
  "bg-agents": {
    label: "$1",
    title: "Background subagents running in this session ($1 in the CLI footer)",
  },
  pr: {
    label: "$1",
    title: "This session is linked to a GitHub pull request ($1 in the CLI footer)",
  },
};

// Status-flag chips ("badges") matched against the agent's screen — e.g. an
// active /goal loop. [] when e.badges is missing/empty. Returns
// { id, label, title } objects ready for the caller to render as chips.
// Dynamic ids ("shells:4 shells") resolve their meta by the part before the
// ":" and substitute the rest into "$1" in the label/title; the returned id
// stays the raw wire value so chips key uniquely.
export function badgesFor(e) {
  return (e.badges || []).map((raw) => {
    const i = raw.indexOf(":");
    const base = i === -1 ? raw : raw.slice(0, i);
    const arg = i === -1 ? "" : raw.slice(i + 1);
    const meta = BADGE_META[base] || { label: raw, title: raw };
    const sub = (s) => (s.includes("$1") ? s.replace("$1", arg) : s);
    return { id: raw, label: sub(meta.label), title: sub(meta.title) };
  });
}

// Time since the agent was last active ("12s" / "5m" / "3h") — measured from
// its last stdout write (last_active_at, the log file's mtime), so a long-lived
// but quiet agent reads as stale rather than "new". Falls back to started_at
// when the server hasn't stamped a last-active time (e.g. freshly spawned, no
// log yet). `now` is injectable so tests don't depend on the wall clock; the
// browser calls age(e) and gets Date.now().
export function age(e, now = Date.now()) {
  const at = e.last_active_at ?? e.started_at;
  if (!at) return "";
  const s = Math.max(0, (now - at) / 1000);
  if (s < 60) return Math.floor(s) + "s";
  if (s < 3600) return Math.floor(s / 60) + "m";
  // Hours stop being a unit anyone converts in their head after a couple of
  // days: "2196h" is a row that has been dead for three months, and the column
  // exists so the eye can rank rows by recency. Days from 48h, weeks from 14d.
  if (s < 48 * 3600) return Math.floor(s / 3600) + "h";
  if (s < 14 * 86400) return Math.floor(s / 86400) + "d";
  return Math.floor(s / (7 * 86400)) + "w";
}

// The gist of a spawn prompt for a one-line label: the `<ay-msg …>` provenance
// envelope (which a spawned agent's prompt carries, see rs/src/pid_store.rs
// wrap_spawn_prompt) is dropped so the header never becomes the title, then
// the first non-blank line, clipped.
export function promptGist(prompt, max = 120) {
  let s = String(prompt || "").trim();
  const m = /^<ay-msg [^\n]*>\n([\s\S]*?)\n<\/ay-msg [^\n]*>$/.exec(s);
  if (m) s = m[1];
  s = (s.split("\n").find((l) => l.trim()) || "").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

// One-line label for a row: what the agent is ABOUT, not what its footer says
// this second. The CLI's own terminal title first (Claude Code sets it to the
// conversation topic); then the operator's `ay note`; then the spawn prompt's
// gist; and only then the transient status line. That last one used to be the
// SECOND choice, so every agent without a title was labelled by whatever its
// footer said when the list was drawn — "Cogitated for 1m 15s · done 9:15 PM",
// "Remote Control not started here · …" — which says nothing about the task and
// changes under the reader's eyes.
//
// `remembered` is the last non-transient title this page saw for the agent
// (Claude alternates topic ↔ status in the title, so the topic was on screen a
// moment ago); it outranks the prompt gist because it is the CLI's own, newer
// summary of the conversation, and a human-launched session has no prompt.
export function rowTitle(e, remembered = "") {
  const title = (e.title || "").trim();
  return (
    (isTransientTitle(title) ? "" : title) ||
    (e.note || "").trim() ||
    String(remembered || "").trim() ||
    promptGist(e.prompt) ||
    title ||
    (e.status_text || "").trim()
  );
}

// Claude Code writes its terminal title from two different things: the
// conversation topic ("✳ Agy install") and, while it works or right after, its
// own status line — a spinner with a timer ("✽ Fiddle-faddling… (6m 50s · ↓
// 11.8k token)"), a completion stamp ("✻ Cogitated for 1m 15s · done 9:15 PM"),
// or the last assistant message ("● Remote Control not started here · …").
// The latter say nothing about the task and change under the reader's eyes, so
// rowTitle only lets them win when nothing better exists. Recognised by shape,
// not by verb list — the verbs are random.
export function isTransientTitle(t) {
  const s = String(t || "");
  return (
    /·\s*done\b/.test(s) || // "… for 1m 15s · done 9:15 PM"
    /…\s*\(\d+[smh]/.test(s) || // "Verb… (6m 50s · …)"
    /^[✳✻✽]?\s*●\s/.test(s) // "● <assistant message>"
  );
}

// Filter predicate: every space-separated token must match. A `key:value` token
// matches against the mnemonic tags (repo/wt/cli/host) or the explicit keys
// below; a bare token is a case-insensitive substring search over
// title/prompt/cli/cwd/status plus the device label (user@host) and room, so
// typing a hostname or username narrows without needing a tag.
export function matches(e, toks) {
  const hay =
    (e.title || "") +
    " " +
    (e.status_text || "") +
    " " +
    (e.prompt || "") +
    " " +
    e.cli +
    " " +
    agentDir(e) +
    " " +
    e.status +
    " " +
    (e._host || "") +
    " " +
    (e._room || "") +
    (e.git?.dirty ? " dirty" : "");
  return toks.every((tok) => {
    tok = tok.toLowerCase();
    const ci = tok.indexOf(":");
    if (ci > 0) {
      const k = tok.slice(0, ci),
        v = tok.slice(ci + 1);
      // room: / device: filter the aggregation by source and machine.
      if (k === "room")
        return String(e._room || "")
          .toLowerCase()
          .includes(v);
      if (k === "device" || k === "dev")
        return String(e._host || "")
          .toLowerCase()
          .includes(v);
      // user: matches just the username half of the device label ("alice@laptop"
      // → "alice"), unlike host:/device: which match the whole label.
      if (k === "user") return deviceParts(e._host).user.toLowerCase().includes(v);
      return tagsFor(e).some(([tk, tv]) => tk === k && tv.toLowerCase().includes(v));
    }
    return hay.toLowerCase().includes(tok);
  });
}

// Box-drawing rail prefix for a node given the "is-last-child?" flags of each
// ancestor (root→node). depth 0 → "". Shared by the agent forest and the layered
// room/peer tree so all rails line up: "│  ", "   " for ancestors, "├ "/"└ " here.
function railPrefix(ancestorsLast) {
  const depth = ancestorsLast.length;
  let s = "";
  for (let i = 0; i < depth - 1; i++) s += ancestorsLast[i] ? "   " : "│  ";
  if (depth > 0) s += ancestorsLast[depth - 1] ? "└ " : "├ ";
  return s;
}

// Stable ordered grouping: [[key, items[]], ...] in first-seen key order.
function groupBy(arr, keyFn) {
  const m = new Map();
  for (const e of arr) {
    const k = keyFn(e);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(e);
  }
  return [...m.entries()];
}

// Build the agent>subagent forest for ONE host's entries (pids are only unique
// per machine, so the caller must pre-scope by host). Primary link is the explicit
// spawn relationship (parent_pid === wrapper_pid). As a FALLBACK, an agent with no
// such parent whose cwd sits INSIDE another agent's cwd of the SAME worktree
// (owner/repo/branch) snaps under it — so a submodule/subdir agent nests under its
// superproject agent even without a parent_pid link. Returns root nodes
// { entry, children }; sibling/root order = input order. Cycles can't drop nodes:
// anything not reached from a root is appended as its own root.
function agentForestNodes(list) {
  const byWrapper = new Map();
  for (const e of list) if (e.wrapper_pid != null) byWrapper.set(e.wrapper_pid, e);
  const nodeOf = new Map(list.map((e) => [e, { entry: e, children: [] }]));

  const parentOf = new Map();
  // 1) explicit spawn link.
  for (const e of list) {
    const p = e.parent_pid != null ? byWrapper.get(e.parent_pid) : null;
    if (p && p !== e) parentOf.set(e, p);
  }
  // 2) cwd-containment fallback for the still-parentless. The closest ancestor
  //    (longest containing cwd) wins; same-worktree guard keeps an unrelated
  //    shared prefix (e.g. /Users/x/ws) from grouping strangers together.
  for (const e of list) {
    if (parentOf.has(e) || !agentDir(e)) continue;
    const rb = repoBranch(e);
    if (!rb) continue;
    const ecwd = normCwd(agentDir(e));
    let best = null;
    for (const c of list) {
      if (c === e || !agentDir(c) || !ecwd.startsWith(normCwd(agentDir(c)) + "/")) continue;
      const crb = repoBranch(c);
      if (!crb || crb.owner !== rb.owner || crb.repo !== rb.repo || crb.branch !== rb.branch)
        continue;
      if (!best || normCwd(agentDir(c)).length > normCwd(agentDir(best)).length) best = c;
    }
    if (best) parentOf.set(e, best);
  }
  // Attach, refusing any edge that would close a cycle (a pre-existing parent_pid
  // cycle, or a pid/cwd mix) — such nodes stay roots.
  const wouldCycle = (parent, child) => {
    for (let cur = parent, i = 0; cur && i < list.length + 1; cur = parentOf.get(cur), i++)
      if (cur === child) return true;
    return false;
  };
  const roots = [];
  for (const e of list) {
    const p = parentOf.get(e);
    if (p && p !== e && !wouldCycle(p, e)) nodeOf.get(p).children.push(nodeOf.get(e));
    else roots.push(nodeOf.get(e));
  }
  // Cycle safety: collect nodes reachable from roots; append the rest as roots.
  const seen = new Set();
  const mark = (n) => {
    if (seen.has(n)) return;
    seen.add(n);
    n.children.forEach(mark);
  };
  roots.forEach(mark);
  for (const e of list) if (!seen.has(nodeOf.get(e))) roots.push(nodeOf.get(e));
  return roots;
}

// ---- display sort order -----------------------------------------------------
// The console cycles a button through these; the chosen comparator runs over the
// flat entry list BEFORE layeredRows builds the room/peer/agent tree (which keeps
// the given order for siblings and first-seen order for room/peer groups). So
// sorting reorders roots and siblings without breaking the nesting.
export const SORT_MODES = ["state", "active", "stdin", "created", "identity"];

// Attention-first state ranking: someone scanning the fleet wants the agents that
// need them (needs_input) up top, then the wedged ones (stuck), then live work,
// then quiet/idle, then finished. Unknown states sort last.
const STATE_RANK = {
  needs_input: 0,
  stuck: 1,
  active: 2,
  running: 2,
  idle: 3,
  stopped: 4,
  exited: 4,
};
function stateRank(e) {
  const r = STATE_RANK[e.status];
  return r === undefined ? 5 : r;
}

// Git "busyness" for the state mode's secondary key: a dirty / ahead / behind
// repo outranks a clean one, and more outstanding changes rank higher. The +0.5
// for `dirty` breaks a 0-count tie toward the dirty tree.
function gitWeight(e) {
  const g = e.git || {};
  return (g.changed || 0) + (g.ahead || 0) + (g.behind || 0) + (g.dirty ? 0.5 : 0);
}

// Last-active instant for an entry: its last stdout write (last_active_at),
// falling back to started_at when the server hasn't stamped one yet.
function lastActive(e) {
  return e.last_active_at ?? e.started_at ?? 0;
}

// Return a NEW array sorted for display per `mode` (default "state"):
//   - "state":    attention-first state, then git busyness, then newest.
//   - "active":   most recently active first (last_active_at, i.e. stdout, desc).
//   - "stdin":    most recently FED first (last_stdin_at desc) — which agent was
//                 just driven/typed-into/`ay send`-ed. Agents never fed sort last.
//   - "created":  newest first (started_at desc).
//   - "identity": user@host:owner/repo/branch (alphabetical).
// Every comparator falls back to newest-first so order is total & deterministic.
export function sortEntries(entries, mode = "state") {
  const byNewest = (a, b) => (b.started_at || 0) - (a.started_at || 0);
  const byActive = (a, b) => lastActive(b) - lastActive(a) || byNewest(a, b);
  const byStdin = (a, b) => (b.last_stdin_at ?? 0) - (a.last_stdin_at ?? 0) || byNewest(a, b);
  const cmp =
    mode === "active"
      ? byActive
      : mode === "stdin"
        ? byStdin
        : mode === "created"
          ? byNewest
          : mode === "identity"
            ? (a, b) => fullIdent(a).localeCompare(fullIdent(b)) || byNewest(a, b)
            : (a, b) =>
                stateRank(a) - stateRank(b) || gitWeight(b) - gitWeight(a) || byNewest(a, b);
  return entries.slice().sort(cmp);
}

// Order entries as agent>subagent forests so a nested `ay` (one agent spawning
// another) renders indented under its parent. SCOPED PER HOST. Returns a NEW
// array in depth-first order; each entry is shallow-copied with `_branch` (a
// box-drawing tree prefix like "│  └ ") and `_depth`. A fleet with no nesting
// renders exactly as before (every row a root, empty `_branch`).
export function forestOrder(entries) {
  const out = [];
  for (const [, list] of groupBy(entries, (e) => e._host || "")) {
    const seen = new Set();
    const walk = (node, ancestorsLast) => {
      if (seen.has(node)) return; // break a pathological parent_pid cycle
      seen.add(node);
      out.push(
        Object.assign({}, node.entry, {
          _branch: railPrefix(ancestorsLast),
          _depth: ancestorsLast.length,
        }),
      );
      node.children.forEach((c, i) =>
        walk(c, ancestorsLast.concat(i === node.children.length - 1)),
      );
    };
    for (const r of agentForestNodes(list)) walk(r, []);
  }
  return out;
}

// Build the full console hierarchy — signalling-server > rooms > peers(hosts) >
// agents > subagents — and flatten it into ordered render rows, VSCode-explorer
// style: a container layer (room/peer) with a single node in its scope is HIDDEN
// (its children float up a level); a layer with ≥2 siblings becomes a tree with
// ├ └ │ rails. Agents always get their own row, with their subagent forest nested
// beneath. The server layer is implicit (always one) so it never shows.
//
// Returns [{ kind:'room'|'peer'|'agent', label, entry, branch, depth }] in
// display order. Headers (room/peer) are non-selectable; only 'agent' rows are.
// A purely local fleet (one room, one unlabelled host) yields only agent rows —
// identical to forestOrder — so the common case stays a plain agent tree.
export function layeredRows(entries, { showHost = false } = {}) {
  const multiRoom = new Set(entries.map((e) => e._room || "")).size > 1;

  // Container nodes carry a `kind`/`label` for headers; agent nodes carry an
  // `entry`. A hidden layer simply isn't created — its agents/peers attach to the
  // parent — which is what makes single-node layers vanish.
  const roomNodes = [];
  for (const [rid, re] of groupBy(entries, (e) => e._room || "")) {
    // Group by SOURCE, not by the device label. A label is not an identity: two
    // machines routinely report the same `user@host` — cloned images and
    // container fleets are the normal provisioning case, and several daemons on
    // one box report it too. Grouping by `_host` merged those into one peer
    // group, so their agents landed in a single PID forest and could be shown
    // parented to each other, and the layer then looked single-membered and was
    // hidden entirely — two machines rendered as unlabelled sibling rows with
    // nothing saying which box was which. `_src` is one machine by construction
    // (`<room>/<peerId>` for a codehost peer, the room id for an ay-share room).
    const peerGroups = groupBy(re, (e) => e._src || e._host || "");
    const multiPeer = peerGroups.length > 1;
    // Labels only have to be unique for READING; identity is `_src` above. When
    // two sources really do share a label, suffix a short slice of the source so
    // the operator can still tell the rows apart before sending a command to one.
    const labelCounts = new Map();
    for (const [, pe] of peerGroups) {
      const l = pe[0]?._host || "";
      if (l) labelCounts.set(l, (labelCounts.get(l) || 0) + 1);
    }
    const underRoom = [];
    for (const [src, pe] of peerGroups) {
      const agentNodes = agentForestNodes(pe).map(toAgentNode);
      const host = pe[0]?._host || "";
      const label = host && labelCounts.get(host) > 1 ? `${host} (${String(src).slice(-6)})` : host;
      if ((multiPeer || showHost) && label)
        underRoom.push({ kind: "peer", label, room: rid, host, src, children: agentNodes });
      else underRoom.push(...agentNodes); // single/unlabelled peer hidden
    }
    if (multiRoom && rid) roomNodes.push({ kind: "room", label: rid, children: underRoom });
    else roomNodes.push(...underRoom); // single room hidden
  }

  const rows = [];
  const seen = new Set();
  // parentAgent carries the nearest ancestor agent's entry down the walk so a
  // subagent row knows its superagent — used to omit identity fields the tree
  // nesting already conveys (see compactIdent). Room/peer headers are skipped.
  const walk = (node, ancestorsLast, parentAgent) => {
    if (seen.has(node)) return; // break a pathological parent_pid cycle
    seen.add(node);
    rows.push({
      kind: node.kind,
      label: node.label,
      entry: node.entry,
      room: node.room, // peer headers: (room,host) keys the connection-type cache
      host: node.host,
      // The peer's source id. `host` can repeat across machines, so anything
      // keying per-machine state off a header must use this, not (room,host).
      src: node.src,
      parentEntry: node.kind === "agent" ? parentAgent : null,
      branch: railPrefix(ancestorsLast),
      depth: ancestorsLast.length,
    });
    const nextParent = node.kind === "agent" ? node.entry : parentAgent;
    (node.children || []).forEach((c, i) =>
      walk(c, ancestorsLast.concat(i === node.children.length - 1), nextParent),
    );
  };
  for (const r of roomNodes) walk(r, [], null);
  return rows;
}

// Wrap an agent forest node { entry, children } into a layered-tree node.
function toAgentNode(n) {
  return { kind: "agent", entry: n.entry, children: n.children.map(toAgentNode) };
}

// When the subagent trees are folded away, each surviving root agent shows a
// summary chip of the descendants hidden beneath it. Given the FULL layeredRows
// output, returns a Map keyed by the root agent's `entry` →
// { total, working, lastActive }:
//   total      = alive (non-exited) descendant subagents, at every depth
//   working    = those whose status is "active"
//   lastActive = newest last_active_at (fallback started_at) among the alive
//                descendants, or null when none is stamped
// Descendants roll up to their nearest folded-away ancestor's root, so a folded
// tree summarizes its whole subtree in one chip. Roots with no alive descendant
// aren't in the map (no chip). Pure so tests can exercise it without a DOM.
export function foldSummaries(rows) {
  // Direct parent-agent entry → child agent entries (skip room/peer headers).
  const kids = new Map();
  for (const r of rows) {
    if (r.kind !== "agent" || !r.parentEntry) continue;
    const arr = kids.get(r.parentEntry) || [];
    arr.push(r.entry);
    kids.set(r.parentEntry, arr);
  }
  const summaries = new Map();
  for (const r of rows) {
    if (r.kind !== "agent" || r.parentEntry) continue; // roots only
    const acc = { total: 0, working: 0, lastActive: null };
    const stack = [...(kids.get(r.entry) || [])];
    const seen = new Set();
    while (stack.length) {
      const e = stack.pop();
      if (seen.has(e)) continue; // guard a pathological parent cycle
      seen.add(e);
      for (const c of kids.get(e) || []) stack.push(c);
      if (e.status === "exited") continue;
      acc.total++;
      if (e.status === "active") acc.working++;
      const at = e.last_active_at ?? e.started_at;
      if (at != null && (acc.lastActive == null || at > acc.lastActive)) acc.lastActive = at;
    }
    if (acc.total > 0) summaries.set(r.entry, acc);
  }
  return summaries;
}

// Next selection index when stepping the list by `dir` (+1 down / -1 up).
// No current selection (i<0) lands on the first (down) or last (up) row;
// otherwise clamps at the ends. Returns -1 for an empty list.
export function nextIndex(len, i, dir) {
  if (len <= 0) return -1;
  if (i < 0) return dir > 0 ? 0 : len - 1;
  return Math.max(0, Math.min(len - 1, i + dir));
}

// ---------------------------------------------------------------------------
// multi-viewer presence + shared-canvas geometry
// index.html keeps the DOM glue (measuring elements, applying transforms); the
// coordinate math lives here so it's unit-testable without a browser.
// ---------------------------------------------------------------------------

// ---- collaborative presence: peer focus + stdin flash ----------------------
// The left panel colour-codes who's on which agent: your own selection is blue
// (the .sel bar), every OTHER human peer's focus is yellow (.peerfocus), and a
// row pulses when its stdin was just written — independent of focus, since an
// `ay send` feeds an agent no one is looking at. These pure helpers own the
// bookkeeping so index.html only measures the DOM.

// Detect agents whose stdin just advanced. `seen` maps _key -> the last
// last_stdin_at we observed; given the current entries, return the _keys whose
// last_stdin_at is NEWER than what we'd seen (someone typed / `ay send` pushed),
// and fold the new values into `seen`. A key seen for the FIRST time never
// flashes (else every agent would pulse on initial load) — only a later bump
// does. Keys no longer present are pruned so `seen` can't grow without bound.
export function advanceStdinFlashes(entries, seen) {
  const fresh = [];
  const alive = new Set();
  for (const e of entries) {
    const key = e._key;
    if (!key) continue;
    alive.add(key);
    const at = e.last_stdin_at;
    if (typeof at !== "number") continue;
    const prev = seen.get(key);
    if (prev !== undefined && at > prev) fresh.push(key);
    if (prev === undefined || at > prev) seen.set(key, at);
  }
  for (const key of [...seen.keys()]) if (!alive.has(key)) seen.delete(key);
  return fresh;
}

// Summarize fleet presence for the peers badge + per-row chips. `records` is one
// entry per OTHER viewer currently watching an agent: { key, viewer } (key = the
// composite _key of the agent they're on). Returns { total, byKey }: `total`
// distinct viewers (the "N peers" badge), `byKey` a Map of _key -> how many
// peers watch that agent (the yellow per-row chip + .peerfocus trigger).
export function focusSummary(records) {
  const viewers = new Set();
  const byKey = new Map();
  for (const r of records) {
    if (!r || !r.key || !r.viewer) continue;
    viewers.add(r.viewer);
    byKey.set(r.key, (byKey.get(r.key) || 0) + 1);
  }
  return { total: viewers.size, byKey };
}

// Stable per-viewer hue (0..359) for colour-coding peers' selections.
export function hashHue(s) {
  let h = 0;
  for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 360;
}

// Encode an xterm selection (getSelectionPosition() → {start:{x,y}, end:{x,y}},
// y = ABSOLUTE buffer line) as "fromBottomRow,col-fromBottomRow,col". Viewers
// connect at different times so absolute rows don't align, but the live-tail
// content does — distance from the bottom is a shared coordinate. `bufferLen` is
// the buffer's line count. Returns null when there's no selection.
export function selFromBottom(s, bufferLen) {
  if (!s || !s.start || !s.end) return null;
  const last = (bufferLen || 1) - 1;
  return `${last - s.start.y},${s.start.x}-${last - s.end.y},${s.end.x}`;
}

// Parse "fbRow,col-fbRow,col" (rows = lines-from-bottom). null if malformed.
export function parseSel(selStr) {
  const m = /^(\d+),(\d+)-(\d+),(\d+)$/.exec(selStr || "");
  if (!m) return null;
  return { fa: +m[1], ca: +m[2], fb: +m[3], cb: +m[4] };
}

// Per-row spans for a peer selection, in OUR buffer rows, clipped to the visible
// viewport [vy, vy+myRows). fromBottom is mapped against OUR buffer bottom
// (myLast) so the same tail line matches across viewers of different scrollback
// depth. A selection is per-row: top row cA→edge, full-width middle, bottom row
// 0→cB. Columns are EXACT when widths match, proportional only as a fallback.
export function selSegments(sel, myLast, vy, myRows, peerCols, myCols) {
  if (!sel) return [];
  const sameW = (peerCols || myCols) === myCols;
  const mapC = (c) => (sameW ? c : Math.round((c / (peerCols || myCols)) * myCols));
  let rA = myLast - sel.fa,
    rB = myLast - sel.fb,
    cA = sel.ca,
    cB = sel.cb;
  if (rA > rB) (([rA, rB] = [rB, rA]), ([cA, cB] = [cB, cA])); // rA = top row
  const segs = [];
  const from = Math.max(rA, vy),
    to = Math.min(rB, vy + myRows - 1);
  for (let r = from; r <= to; r++) {
    // cA/cB are the PEER's columns, so they go through mapC; 0 and myCols are the
    // row's own edges, already in OUR space — mapping them would rescale our own
    // right edge (and could even invert the span when the peer is wider).
    const a = r === rA ? mapC(cA) : 0;
    const b = r === rB ? mapC(cB) : myCols;
    segs.push({ row: r, a: Math.min(a, b), b: Math.max(a, b) });
  }
  return segs;
}

// Shared-canvas fit: the CSS transform that fits a grid (gridW×gridH px) into a
// pane (paneW×paneH px). Near-1 → "none" so the driver / single viewer (whose
// grid already fits) stays crisp and unchanged; otherwise "scale(s)". The
// 0.985–1.04 band absorbs FitAddon's whole-cell rounding slack.
export function fitTransform(gridW, gridH, paneW, paneH) {
  if (!gridW || !gridH || paneW <= 0 || paneH <= 0) return "none";
  const s = Math.min(paneW / gridW, paneH / gridH);
  return s > 0.985 && s < 1.04 ? "none" : "scale(" + s.toFixed(4) + ")";
}

// Fit-by-FONT: the render font size that makes a gridW×gridH-px grid fill the
// pane. CSS transform:scale() breaks xterm's mouse→cell mapping (events arrive
// in visual px but xterm divides by the UNSCALED cell metrics, so drag
// selection lands 1/s off) — so the shared-canvas letterbox scales the font
// instead: layout, hit-testing, selection, and peer-overlay math all stay
// native, and glyphs render crisp at their real size rather than as shrunken
// canvas bitmaps. Returns the new font (fractional px is fine for xterm) or
// null when the current font already fits snugly — same 0.985–1.04 dead band
// as fitTransform, so the crisp driver path never churns. Callers re-measure
// after applying (cell metrics round per-font) and iterate to convergence.
export function fitFontSize(gridW, gridH, paneW, paneH, currentFont, min = 6, max = 64) {
  if (!gridW || !gridH || paneW <= 0 || paneH <= 0 || !(currentFont > 0)) return null;
  const s = Math.min(paneW / gridW, paneH / gridH);
  if (s > 0.985 && s < 1.04) return null;
  return Math.min(max, Math.max(min, currentFont * s));
}

// Residual centering after a font fit: translate-only, in whole px. Unlike a
// scale, a translate moves the element's rect with it, so xterm's
// event-coordinate math is unaffected (coords are taken relative to the rect).
export function centerOffset(gridW, gridH, paneW, paneH) {
  return {
    dx: Math.max(0, Math.round((paneW - gridW) / 2)),
    dy: Math.max(0, Math.round((paneH - gridH) / 2)),
  };
}

// Browser-tab title: "<glyph> <selected agent title> - agent-yes", or the bare
// console title when nothing is selected (blank/whitespace name). The leading
// glyph mirrors the agent's status dot — ⌨ needs_input ("your turn"), ⚠ stuck,
// ● active, ○ idle, ✗ exited — so the tab shows liveness at a glance even in a
// background tab; an unknown status adds no glyph.
export function statusGlyph(status) {
  return status === "needs_input"
    ? "⌨"
    : status === "stuck"
      ? "⚠"
      : status === "active"
        ? "●"
        : status === "idle"
          ? "○"
          : status === "exited"
            ? "✗"
            : "";
}
export function docTitle(name, status) {
  const n = name && String(name).trim();
  if (!n) return "agent-yes · console";
  const g = statusGlyph(status);
  return (g ? g + " " : "") + n + " - agent-yes";
}

// Relevance score for the Cmd+K omnibox — higher ranks first. Title hits beat
// cwd/prompt hits so the "quick title match" surfaces at the top; 0 means no
// title/cwd/prompt hit (such an agent only appears via a tail-content match,
// which the caller scores separately and ranks below these).
export function omniScore(e, query) {
  const q = String(query || "")
    .trim()
    .toLowerCase();
  if (!q) return 0;
  const title = (e.title || "").toLowerCase();
  if (title === q) return 100;
  if (title.startsWith(q)) return 80;
  if (title.includes(q)) return 60;
  if (agentDir(e).toLowerCase().includes(q)) return 40;
  if ((e.prompt || "").toLowerCase().includes(q)) return 20;
  return 0;
}

// ---- ordered keystroke delivery ------------------------------------------
//
// Every keystroke the terminal emits used to become its own fire-and-forget
// POST /api/send. Nothing tied those requests together, so a fast typist had
// several in flight at once — and independent requests have no ordering
// guarantee on ANY of the three transports the console uses (plain fetch, the
// /api/mux socket's request/response pairs, the WebRTC room's). Worse, the
// host resolves the target agent (`resolveOne`, disk I/O) before writing to
// its FIFO, so two requests that arrive in order can still reach the write in
// the other order. Nothing is dropped and nothing errors — the characters just
// land transposed, which is exactly how it was reported: typing "which is also
// the r" produced " which il sao sthe r".
//
// The fix is to never have two writes in flight for one agent. `push` queues,
// and a single drain loop sends one request at a time. While that request is
// out, the burst of typing behind it accumulates and goes as ONE payload, so
// the common case (typing faster than the round trip) gets fewer requests than
// before rather than more.
//
// Deliberately NOT a debounce: delaying input would hide the race behind added
// latency while leaving two concurrent writes possible whenever the delay was
// beaten. Serializing removes it.
export function createInputSender(send) {
  const queue = [];
  let draining = false;

  async function drain() {
    if (draining) return;
    draining = true;
    try {
      while (queue.length) {
        let msg = queue.shift();
        // Coalesce only an adjacent RUN of strings. A binary chunk (xterm's
        // onBinary, e.g. UTF-8 mouse reports) is passed through on its own so
        // it is never concatenated into a text payload — but it still holds
        // its place in the queue, so ordering is preserved across a mixed run.
        if (typeof msg === "string") {
          while (queue.length && typeof queue[0] === "string") msg += queue.shift();
        }
        try {
          await send(msg);
        } catch {
          // Same as the old fire-and-forget `.catch(() => {})`: a failed write
          // must not wedge the queue, or one dropped request would silently
          // stop the agent from receiving anything typed after it.
        }
      }
    } finally {
      draining = false;
    }
  }

  return {
    push(chunk) {
      queue.push(chunk);
      void drain();
    },
    /** Queue depth, for tests and the perf overlay. */
    pending() {
      return queue.length;
    },
  };
}

// ---- browser notifications on reliable non-idle -> idle transitions --------
// Pure, DOM-free state machine + safe title/permission helpers. The browser
// page (lab/ui/index.html) wires source snapshots, disconnect/reconnect
// invalidation, and window.Notification into these helpers.

const RELIABLE_NON_IDLE_STATUSES = new Set(["active", "running", "needs_input", "stuck"]);
const RELIABLE_STATUSES = new Set([...RELIABLE_NON_IDLE_STATUSES, "idle", "exited", "stopped"]);
const MAX_NOTIFICATION_TITLE_LEN = 80;
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;
const ASSISTANT_BULLET_RE = /^[✶✻✢✳✽✦✧✩✷✸✹✺✼·•●◐◓◒◑⏺]?\s*[●•⏺]\s*/;
const SECRET_TITLE_RE =
  /(?:api[-_]?key|secret|token|password|passwd|bearer|authorization|private[-_]?key)\s*[=:]|[?#&](?:k|token|access_token|api_key)=|\b(?:sk-[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})/i;
const SAFE_AGENT_ID_RE = /^[A-Za-z0-9_.:-]{1,40}$/;

// Sanitize a candidate agent title before placing it in a browser notification.
// Rejects multiline dumps, transient spinner/assistant-message titles,
// provenance envelopes, credential/token patterns, and exact echoes of prompt,
// status_text, or question text.
export function sanitizeNotificationTitle(raw, e = null, maxLen = MAX_NOTIFICATION_TITLE_LEN) {
  if (typeof raw !== "string") return "";
  if (/[\r\n]/.test(raw)) return "";
  const clean = raw
    .replace(ANSI_ESCAPE_RE, "")
    .replace(CONTROL_CHARS_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  if (isTransientTitle(clean) || ASSISTANT_BULLET_RE.test(clean)) return "";
  if (/<\/?ay-msg\b/i.test(clean)) return "";
  if (SECRET_TITLE_RE.test(clean)) return "";
  if (e && typeof e === "object") {
    const rawPrompt = String(e.prompt || "").trim();
    const gist = rawPrompt ? promptGist(rawPrompt) : "";
    if ((rawPrompt && clean === rawPrompt) || (gist && clean === gist)) return "";
    const statusText = String(e.status_text || "").trim();
    if (statusText && clean === statusText) return "";
    const qText =
      e.question && typeof e.question === "object"
        ? String(e.question.text || "").trim()
        : String(e.question || "").trim();
    if (qText && clean === qText) return "";
  }
  return clean.length > maxLen ? clean.slice(0, maxLen - 1) + "…" : clean;
}

// Safe notification title: prefers the console's existing non-transient agent
// title (live title -> remembered topic title -> sanitized operator note) and
// NEVER falls back to prompts, status_text, questions, transient assistant
// messages, credentials, or private cwd/repo paths. Only when no safe title
// exists does it fall back to an ID (PID / agent_id) or the generic "Agent".
export function idleNotificationTitle(e, remembered = "") {
  const safeTitle = sanitizeNotificationTitle(e?.title, e);
  if (safeTitle) return safeTitle;
  const safeRem = sanitizeNotificationTitle(remembered, e);
  if (safeRem) return safeRem;
  const safeNote = sanitizeNotificationTitle(e?.note, e);
  if (safeNote) return safeNote;
  const pid = e?.pid != null ? String(e.pid).trim() : "";
  if (/^\d+$/.test(pid)) return `PID ${pid}`;
  const aid = e?.agent_id != null ? String(e.agent_id).trim() : "";
  if (SAFE_AGENT_ID_RE.test(aid)) return aid;
  return "Agent";
}

function entryInstanceId(e) {
  if (e?.agent_id != null && String(e.agent_id).trim()) return "id:" + String(e.agent_id).trim();
  if (e?.started_at != null && String(e.started_at).trim()) return "at:" + String(e.started_at);
  return "";
}

function sameInstanceId(a, b) {
  return !a || !b || a === b;
}

function entryActivityAt(e) {
  let max = null;
  for (const v of [e?.last_active_at, e?.last_output_at, e?.last_stdin_at]) {
    if (typeof v === "number" && Number.isFinite(v) && (max === null || v > max)) max = v;
  }
  return max;
}

function isUnreliableEntry(e) {
  return !!(e?._cached || e?.cached || e?.stale || e?.status_reliable === false);
}

// Track per-source agent states so browser notifications fire ONCE only on a
// reliable non-idle -> idle transition for the same agent instance:
//   - Initial snapshot for any source establishes a baseline and emits [].
//   - Cached / degraded / unreliable snapshots invalidate the source baseline
//     and emit [].
//   - Disconnects (invalidateSource / invalidateAll) or full-snapshot stream
//     reconnects (rebaseline: true) clear the baseline so the first snapshot
//     after recovery re-baselines cleanly with [].
//   - A per-agent monotonic turn watermark (lastNotified.activityAt) survives
//     disconnect/reconnect so replayed/jittered snapshots for an already-
//     notified idle turn never emit a duplicate notification.
//   - Terminal ("exited"/"stopped") or unknown statuses never trigger on a
//     later "idle", and PID reuse (changed agent_id/started_at) re-baselines.
export function createIdleNotifier() {
  const sources = new Map(); // sourceId -> { baselined, states, titles, lastNotified }

  function ensureSource(sourceId) {
    const sid = String(sourceId || "");
    let src = sources.get(sid);
    if (!src) {
      src = {
        baselined: false,
        states: new Map(),
        titles: new Map(),
        lastNotified: new Map(),
      };
      sources.set(sid, src);
    }
    return src;
  }

  function invalidateSource(sourceId) {
    const sid = String(sourceId || "");
    const src = sources.get(sid);
    if (!src) return;
    src.baselined = false;
    src.states.clear();
    src.titles.clear();
    // Deliberately retain `lastNotified` across disconnects/reconnects so a
    // replayed or oscillating snapshot for an already-notified idle turn cannot
    // re-notify until new activity occurs or the agent instance changes.
  }

  function removeSource(sourceId) {
    sources.delete(String(sourceId || ""));
  }

  function invalidateAll() {
    for (const sid of sources.keys()) invalidateSource(sid);
  }

  function rememberTitle(key, title, sourceId) {
    const k = String(key || "");
    const clean = sanitizeNotificationTitle(title);
    if (!k || !clean) return;
    const sid =
      sourceId !== undefined
        ? String(sourceId || "")
        : k.includes("#")
          ? k.slice(0, k.lastIndexOf("#"))
          : "";
    const src = sources.get(sid);
    if (src) src.titles.set(k, clean);
  }

  function ingestSource(sourceId, entries, opts = {}) {
    const sid = String(sourceId || "");
    if (opts.cached || opts.reliable === false || !Array.isArray(entries)) {
      invalidateSource(sid);
      return [];
    }
    const src = ensureSource(sid);
    if (opts.rebaseline) {
      src.baselined = false;
      src.states.clear();
      src.titles.clear();
    }

    const byKey = new Map();
    for (const e of entries) {
      if (!e || typeof e !== "object") continue;
      const key = e._key || (e.pid != null ? `${sid}#${e.pid}` : "");
      if (!key) continue;
      byKey.set(String(key), e);
    }

    const nextStates = new Map();
    const nextTitles = new Map();
    const events = [];

    for (const [key, e] of byKey) {
      const prev = src.states.get(key);
      const instanceId = entryInstanceId(e);
      const activityAt = entryActivityAt(e);
      const sameInstance = !prev || sameInstanceId(prev.instanceId, instanceId);
      const prevNotif = src.lastNotified.get(key);
      if (prevNotif && !sameInstanceId(prevNotif.instanceId, instanceId)) {
        src.lastNotified.delete(key);
      }
      const prevTitle = sameInstance ? src.titles.get(key) || "" : "";
      const status = typeof e.status === "string" ? e.status.trim() : "";

      if (isUnreliableEntry(e) || !RELIABLE_STATUSES.has(status)) {
        if (prevTitle && !isUnreliableEntry(e)) nextTitles.set(key, prevTitle);
        continue;
      }

      if (status === "exited" || status === "stopped") {
        src.lastNotified.delete(key);
      }

      const safeCurrent = sanitizeNotificationTitle(e.title, e);
      const remembered = safeCurrent || sanitizeNotificationTitle(prevTitle, e);
      if (remembered) nextTitles.set(key, remembered);

      if (
        src.baselined &&
        sameInstance &&
        prev &&
        RELIABLE_NON_IDLE_STATUSES.has(prev.status) &&
        status === "idle"
      ) {
        const curNotif = src.lastNotified.get(key);
        const duplicateTurn = !!(
          curNotif &&
          sameInstanceId(curNotif.instanceId, instanceId) &&
          curNotif.activityAt !== null &&
          activityAt !== null &&
          activityAt <= curNotif.activityAt
        );
        if (!duplicateTurn) {
          events.push({
            key,
            sourceId: sid,
            pid: e.pid ?? null,
            title: idleNotificationTitle(e, remembered),
            body: "Idle",
            tag: `ay-idle:${key}`,
          });
          src.lastNotified.set(key, { instanceId, activityAt });
        }
      }

      nextStates.set(key, { status, instanceId });
    }

    src.states = nextStates;
    src.titles = nextTitles;
    src.baselined = true;
    return events;
  }

  return {
    ingestSource,
    rememberTitle,
    invalidateSource,
    removeSource,
    invalidateAll,
  };
}

// Compute browser Notification support + permission + effective active state.
// Never prompts for permission; strictly respects Notification.permission and
// the user's explicit opt-out preference (`pref === false`).
export function idleNotificationPermissionState({ NotificationCtor = null, pref = null } = {}) {
  if (typeof NotificationCtor !== "function") {
    return { supported: false, permission: "unsupported", active: false };
  }
  const raw = NotificationCtor.permission;
  const permission = raw === "granted" || raw === "denied" ? raw : "default";
  return {
    supported: true,
    permission,
    active: permission === "granted" && pref !== false,
  };
}

// Explicit user-gesture toggle handler for the console Settings menu. Requests
// browser permission ONLY when the user clicks while permission is "default",
// never when unsupported or already "denied".
export async function toggleIdleNotificationPref({ NotificationCtor = null, pref = null } = {}) {
  const cur = idleNotificationPermissionState({ NotificationCtor, pref });
  if (!cur.supported) {
    return { supported: false, permission: "unsupported", pref: false, active: false };
  }
  if (cur.permission === "denied") {
    return { supported: true, permission: "denied", pref: false, active: false };
  }
  if (cur.permission === "granted") {
    const nextPref = !cur.active;
    return { supported: true, permission: "granted", pref: nextPref, active: nextPref };
  }
  let result = "default";
  if (typeof NotificationCtor.requestPermission === "function") {
    try {
      const r = await Promise.resolve(NotificationCtor.requestPermission());
      if (r === "granted" || r === "denied") result = r;
    } catch {
      result = "default";
    }
  }
  const granted = result === "granted";
  return {
    supported: true,
    permission: result,
    pref: granted ? true : null,
    active: granted,
  };
}

// Deliver queued idle notification events via the browser Notification API,
// respecting browser permission and the user's toggle preference. Never throws
// if Notification is unsupported, denied, or rejects direct construction.
export function deliverIdleNotifications(
  events,
  { NotificationCtor = null, pref = null, onSelect = null } = {},
) {
  const st = idleNotificationPermissionState({ NotificationCtor, pref });
  if (!st.active || !Array.isArray(events) || !events.length) return 0;
  let sent = 0;
  for (const ev of events) {
    if (!ev || !ev.title) continue;
    try {
      // Static status label only — never pass prompt, status_text, question, or output.
      const n = new NotificationCtor(ev.title, { body: ev.body || "Idle", tag: ev.tag });
      if (typeof onSelect === "function" && n && typeof n === "object") {
        n.onclick = () => {
          onSelect(ev.key);
          try {
            if (typeof n.close === "function") n.close();
          } catch {}
        };
      }
      sent++;
    } catch {
      // Some mobile browsers disallow `new Notification(...)` directly.
    }
  }
  return sent;
}

// ---- overall console status in the browser tab title (static default) ------
// Uses ONLY the console's already-authorized minimal aggregate state (counts
// and connection health). Never includes agent titles, notes, repo paths,
// prompts, transcripts, or sensitive content; never presents disconnected,
// connecting, stale, cached, or unknown states as live success; and labels
// "idle" explicitly as idle rather than success.

export function fleetStatusSummary(
  entries,
  {
    sourceCount = 0,
    liveCount = 0,
    reliableLiveCount = null,
    cachedCount = 0,
    staleCount = 0,
    offlineCount = 0,
    connectingCount = 0,
    connecting = false,
    browserOffline = false,
    reliableSourceIds = null,
  } = {},
) {
  const counts = { needsInput: 0, stuck: 0, active: 0, idle: 0, exited: 0, unknown: 0 };
  if (browserOffline) {
    return { kind: "offline", label: "! offline", counts, degraded: true };
  }
  if (sourceCount <= 0) {
    return { kind: "none", label: "", counts, degraded: false };
  }

  const effectiveReliable =
    typeof reliableLiveCount === "number"
      ? Math.max(0, reliableLiveCount)
      : Math.max(0, liveCount - cachedCount - staleCount);

  if (effectiveReliable <= 0) {
    if (cachedCount > 0) {
      return { kind: "cached", label: "~ cached", counts, degraded: true };
    }
    if (connecting || connectingCount > 0) {
      return { kind: "connecting", label: "… connecting", counts, degraded: true };
    }
    return { kind: "offline", label: "! offline", counts, degraded: true };
  }

  const allowedSources =
    reliableSourceIds instanceof Set
      ? reliableSourceIds
      : Array.isArray(reliableSourceIds)
        ? new Set(reliableSourceIds)
        : null;

  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || typeof e !== "object") continue;
    if (allowedSources && !allowedSources.has(e._src)) continue;
    const status = typeof e.status === "string" ? e.status.trim() : "";
    if (status === "exited" || status === "stopped") {
      counts.exited++;
      continue;
    }
    if (isUnreliableEntry(e)) {
      counts.unknown++;
      continue;
    }
    if (status === "needs_input") counts.needsInput++;
    else if (status === "stuck") counts.stuck++;
    else if (status === "active" || status === "running") counts.active++;
    else if (status === "idle") counts.idle++;
    else counts.unknown++;
  }

  const degraded = offlineCount > 0 || staleCount > 0 || cachedCount > 0 || connectingCount > 0;
  const suffix =
    offlineCount > 0 || staleCount > 0
      ? " · partial"
      : cachedCount > 0
        ? " · cached"
        : connectingCount > 0
          ? " · syncing"
          : "";

  if (counts.needsInput > 0) {
    return {
      kind: "needs_input",
      label: `⌨ ${counts.needsInput} input${suffix}`,
      counts,
      degraded,
    };
  }
  if (counts.stuck > 0) {
    return { kind: "stuck", label: `⚠ ${counts.stuck} stuck${suffix}`, counts, degraded };
  }
  if (counts.active > 0) {
    return { kind: "active", label: `● ${counts.active} active${suffix}`, counts, degraded };
  }
  if (counts.unknown > 0) {
    return { kind: "unknown", label: `? unknown${suffix}`, counts, degraded: true };
  }
  if (counts.idle > 0) {
    return { kind: "idle", label: `○ ${counts.idle} idle${suffix}`, counts, degraded };
  }
  return { kind: "empty", label: `0 agents${suffix}`, counts, degraded };
}

// Static browser-tab title containing ONLY the minimal aggregate console
// status (no per-agent title, note, repo path, prompt, or session content).
// When `blinkPhase === 1` on a high-priority attention state ("needs_input" or
// "stuck"), renders an alternate attention frame while keeping the exact count,
// state word, and any degraded suffix readable; all other states stay static.
export function isAttentionFleetKind(kind) {
  return kind === "needs_input" || kind === "stuck";
}

export function consoleDocTitle({ fleet = null, blinkPhase = 0 } = {}) {
  const overall = String(fleet?.label || "").trim();
  if (!overall) return "agent-yes · console";
  if (blinkPhase === 1 && isAttentionFleetKind(fleet?.kind)) {
    const rest = overall.replace(/^[⌨⚠]\s*/, "");
    return `[${rest}] · agent-yes`;
  }
  return `${overall} · agent-yes`;
}

// Low-frequency presentation-layer controller for the console browser tab
// title. Keeps the title completely static unless:
//   - the overall fleet is in a high-priority attention state ("needs_input" or "stuck")
//   - the tab is hidden (backgrounded)
//   - reduced motion is NOT requested
//   - the user has not disabled tab blinking
// Stops its timer and snaps back to the static phase-0 title immediately on
// focus/visibility, state recovery, disconnect/cache/unknown, opt-out, or dispose.
export function createTabTitleController({
  setTitle,
  intervalMs = 1200,
  setTimer = (cb, ms) => setInterval(cb, ms),
  clearTimer = (id) => clearInterval(id),
}) {
  let timer = null;
  let phase = 0;
  let currentFleet = null;
  let disposed = false;

  function stopTimer() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    phase = 0;
  }

  function apply() {
    if (disposed || typeof setTitle !== "function") return;
    setTitle(consoleDocTitle({ fleet: currentFleet, blinkPhase: phase }));
  }

  return {
    update({ fleet = null, hidden = false, reducedMotion = false, enabled = true } = {}) {
      if (disposed) return;
      currentFleet = fleet;
      const shouldBlink =
        !!enabled && !reducedMotion && !!hidden && isAttentionFleetKind(fleet?.kind);
      if (!shouldBlink) {
        stopTimer();
        apply();
        return;
      }
      apply();
      if (timer === null) {
        timer = setTimer(() => {
          if (disposed) return;
          phase = phase === 0 ? 1 : 0;
          apply();
        }, intervalMs);
      }
    },
    isBlinking() {
      return timer !== null;
    },
    dispose() {
      disposed = true;
      stopTimer();
    },
  };
}
