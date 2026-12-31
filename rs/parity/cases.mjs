#!/usr/bin/env node
// Writes rs/parity.json: the invocations of the `ay` commands that the binary
// answers itself, for rs/parity/run.mjs to run against the TypeScript.
//
//   node rs/parity/cases.mjs           write the file
//   node rs/parity/cases.mjs --check   fail unless the file is up to date
//
// Everything a case sees is made up: a registry, logs and event files under
// the run's own HOME. Only the pids are real, of stand-in processes run.mjs
// starts, because a live agent is a live pid. run.mjs fills in:
//
//   {{pid:a}}       pid of stand-in "a" (`sleep`; a, b, c and r1 to r24);
//                   {{fifo:a}} its FIFO, which it keeps open like a wrapper
//                   does; {{fifo:none}} a FIFO nobody reads
//   {{ms:-9000}}    that many seconds from the start of the run, in epoch ms
//   {{s:-9000.5}}   the same in epoch seconds
//
// Ages sit in the middle of what the output shows (2h30m for "2h"), so that a
// slow machine does not move them.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "parity.json");
const HOUR = 3600;
const STATE = "../home/.agent-yes"; // beside the case's directory: its HOME
const GONE = [4194501, 4194502]; // above any pid_max
const MANY = 24; // stand-ins r1 to r24

const cases = [];
const add = (name, args, more = {}) => {
  // run.mjs finds a case by its name in what the runner prints.
  if (name.includes("  ") || cases.some((one) => one.name === name))
    throw new Error(`a name for one case, with single spaces: ${name}`);
  cases.push({ name, args, ...more });
};

// ── the made-up world ────────────────────────────────────────────────────────

/** A registry line. Field order is the order the wrappers write. */
const agent = (name, more = {}) => ({
  pid: `{{pid:${name}}}`,
  cli: "claude",
  prompt: `work on ${name}`,
  cwd: `/srv/demo/${name}`,
  log_file: `<HOME>/logs/${name}.raw.log`,
  fifo_file: `{{fifo:${name}}}`,
  status: "active",
  exit_code: null,
  exit_reason: null,
  started_at: "{{ms:-9000}}",
  wrapper_pid: null,
  agent_id: `${Buffer.from(name.padEnd(6, "0")).toString("hex").slice(0, 12)}`,
  ...more,
});
/** Placeholders for numbers must not stay quoted. */
const line = (doc) => JSON.stringify(doc).replace(/"(\{\{(?:pid|ms|s):[^}]*\}\})"/g, "$1");
const lines = (...docs) => docs.map((d) => (typeof d === "string" ? d : line(d)) + "\n").join("");

// Gives files their time, "file seconds" each: utimes and not touch, because a
// fraction of a second has to show up in log_mtime_ms.
const TOUCH =
  "node -e \"for (let a = process.argv.slice(1); a.length; a = a.slice(2)) require('fs').utimesSync(a[0], +a[1], +a[1])\"";

/**
 * Agents, their logs (by path under HOME) and other files of the state
 * directory. `at` gives a file's age in seconds; a log without one is as old
 * as 2h30m, and one an hour in the future reads as "active, 0s ago".
 */
function world({ agents = [], logs = {}, state = {}, files = {}, at = {} }) {
  const out = { ...files };
  if (agents.length) out[`${STATE}/pids.jsonl`] = lines(...agents);
  for (const [name, text] of Object.entries(state)) out[`${STATE}/${name}`] = text;
  const ages = [];
  for (const [name, text] of Object.entries(logs)) {
    out[`../home/logs/${name}`] = text;
    ages.push(`<HOME>/logs/${name}`, `{{s:${at[name] ?? -2.5 * HOUR}}}`);
  }
  return { files: out, ...(ages.length ? { setup: [`${TOUCH} ${ages.join(" ")}`] } : {}) };
}

const ACTIVE = HOUR;
// Only a value that fits the ages below is masked (8000 s and up, 70000 s and
// up, and -600 s): another unit or another clock still shows up.
const age = [
  ['"age_ms":(?:[89]|10|[789][01]|10[01])\\d{6}(?!\\d)', '"age_ms":<N>'],
  ['"age_ms":-[2-5]\\d{5}(?!\\d)', '"age_ms":<N>'],
  ['"idle_for_s": (?:[89]|10|[789][01]|10[01])\\d{3}(?!\\d)', '"idle_for_s": <N>'],
];
const reads = `cat <HOME>/.agent-yes/reads.jsonl | sed 's/"at":[0-9]*/"at":<T>/'`;
const crlf = (...rows) => rows.join("\r\n") + "\r\n";

const SPINNER = crlf("some earlier output", "✻ Baking… (12s · esc to interrupt)");
const MENU = crlf("Do you want to proceed?", "❯ 1. Yes", "  2. No, tell Claude what to do");
const DONE = crlf("All 12 tests passed", "✻ Worked for 2m 3s", "", "────────", "? for shortcuts");
const TODO = crlf(
  "● Update Todos",
  "  ⎿  ☒ parse",
  "     ◼ render",
  "     ◻ test",
  "✻ Baking… (1s)",
);
const FOOTER = crlf("last words", "  ⏸ plan mode on · 2 shells · ← 3 agents", "/goal active");
const WIDE = crlf("日本語の出力が続いています ".repeat(12) + "😀".repeat(30));

/** `ESC [ … ` */
const csi = (...seqs) => seqs.map((s) => `\x1b[${s}`).join("");
// How Claude Code draws: a frame is written over the last one, rows cleared
// and text placed by column.
const frame = (i) =>
  `${csi("?2026h")}\r${csi("6A", "2K")}● Read(file ${i})\r\n${csi("2K")}  ⎿  ✅ ok 🚀${csi("30G")}| col 30\r\n` +
  `${csi("2K")}\r\n${csi("2K", "31m")}✻${csi("1C")}Baking…${csi("m")} (${i}s · esc to interrupt)\r\n` +
  `${csi("2K")}${"─".repeat(200)}\r\n${csi("2K")}❯ \r\n${csi("2K")}  ? for shortcuts${csi("?2026l")}`;
const FRAMES = "\r\n".repeat(6) + [1, 2, 3].map(frame).join("");
// How codex does: finished rows are pushed up inside a scroll region.
const inserted = (rows) =>
  Array.from(
    { length: rows },
    (_, i) =>
      `${csi("1;44r", "44;1H")}\r\n${csi("K")}● finished row ${i} ✅${csi("r", "47;1H", "K")}› Ask` +
      `${csi("49;1H", "K")}  ? for shortcuts${csi("47;3H")}`,
  ).join("");
/** A whole screen with an input box: each row is written at its place. */
const drawn = (...rows) =>
  csi("?25l") +
  [...rows, "─".repeat(200), "❯ ", "─".repeat(200)]
    .map((row, at) => `${csi(`${at + 1};1H`, "K")}${row}`)
    .join("") +
  csi("?25h");
const FULLSCREEN =
  `before\r\n${csi("?1049h", "H", "2J")}title${csi("3;5H")}Do you want to proceed?` +
  `${csi("5;5H")}❯ 1. Yes${csi("6;7H")}2. No${csi("7;1f")}👩‍💻 ✅${csi("7;9f")}|`;

const fleet = world({
  agents: [
    agent("a", { wrapper_pid: 4194401, started_at: "{{ms:-90000}}" }),
    agent("b", { cli: "codex", parent_pid: 4194401, started_at: "{{ms:-80000}}", prompt: null }),
    agent("c", {
      cwd: "<HOME>/projects/deep/tree/main",
      parent_pid: 4194401,
      started_at: "{{ms:-70000}}",
      prompt:
        "a rather long prompt that goes on and on until the column is full, with 日本語 and 😀 in it, and then some more",
      log_file: null,
    }),
    agent("gone", {
      pid: GONE[0],
      status: "exited",
      exit_code: 3,
      exit_reason: "crashed",
      started_at: "{{ms:-100000}}",
    }),
  ],
  logs: { "a.raw.log": SPINNER, "b.raw.log": DONE, "gone.raw.log": DONE },
  at: { "a.raw.log": ACTIVE },
  state: { "notes.jsonl": lines({ pid: "{{pid:b}}", note: "reviews the PR", updated_at: 1 }) },
});

// ── ls ───────────────────────────────────────────────────────────────────────

add("ls: no registry", ["ls"]);
add("ls --json: no registry", ["ls", "--json"]);
add("ls: a word nothing matches", ["ls", "nothing"], fleet);
for (const [name, ...args] of [
  ["the fleet as a forest, with note, activity and hints"],
  ["with exited agents", "--all"],
  ["by keyword", "codex"],
  ["by path part", "deep"],
  ["by pid", "{{pid:a}}"],
  ["only live processes", "--active"],
  ["under a directory", "--cwd", "/srv/demo"],
  ["under a directory, one word", "--cwd=/srv/demo/a/.."],
  ["idle for an hour", "--idle-over", "1h"],
  ["idle for longer than anyone", "--idle-over", "30d"],
  ["a duration of nothing", "--idle-over", "0s"],
  ["local only", "--local"],
])
  add(`ls: ${name}`, ["ls", ...args], fleet);
add("list: the other name", ["list", "--all"], fleet);
add("ls: only exited agents", ["ls", "--all", "gone"], fleet);
add("ls: a table as wide as the terminal", ["ls", "--all"], { ...fleet, tty: "stdout" });
add("ls --json: the fleet", ["ls", "--json", "--all"], { ...fleet, normalize: age });
add("ls --json --idle-over", ["ls", "--json", "--idle-over", "90m"], { ...fleet, normalize: age });

const screens = {
  "a menu waits for an answer": { log: MENU },
  "wedged behind a busy marker": { log: SPINNER },
  "a todo list": { log: TODO, at: ACTIVE },
  "footer badges": { log: FOOTER },
  "wide text": { log: WIDE },
  "a draft in the input box": { log: crlf("done", "────────", "❯ my draft", "────────") },
  "an empty log": { log: "" },
  "no log file at all": { log: null },
  "a CLI without patterns": { log: MENU, cli: "somecli" },
  "a codex menu": { log: crlf("Allow command?", "› 1. Yes", "  2. No"), cli: "codex" },
  "flagged unresponsive": { log: DONE, unresponsive: true },
  "waiting for its quota": {
    log: DONE,
    quota_wait: { until: "{{ms:7000}}", next_at: "{{ms:3000}}", attempt: 2 },
  },
  "nobody reads its input": { log: DONE, fifo_file: "{{fifo:none}}" },
  "nobody reads its input, and a menu": { log: MENU, fifo_file: "{{fifo:none}}" },
  "busy, so nobody asks about its input": { log: DONE, at: ACTIVE, fifo_file: "{{fifo:none}}" },
  "just started, so nobody asks either": {
    log: null,
    fifo_file: "{{fifo:none}}",
    started_at: "{{ms:600}}",
  },
  "its FIFO is not recorded": { log: DONE, fifo_file: undefined },
  "a process that is gone, not marked": { log: DONE, pid: GONE[0] },
  "frames drawn over each other": { log: FRAMES },
  "a full screen": { log: FULLSCREEN },
  "rows pushed up in a scroll region": { log: inserted(60), cli: "codex" },
  "a menu after a cursor that was never saved": { log: MENU + csi("u") + "x" },
  "a menu with other digits": { log: crlf("Which?", "❯ ٣. Yes") },
  "without an id": { log: DONE, agent_id: undefined },
  "fields this port does not know": { log: DONE, zeta: { b: 1, a: [2, "x"] }, 7: "seven" },
};
for (const [name, { log, at, ...fields }] of Object.entries(screens)) {
  const one = world({
    agents: [
      agent("a", { title: "a title", ...fields, ...(log === null ? { log_file: null } : {}) }),
    ],
    logs: log === null ? {} : { "a.raw.log": log },
    at: { "a.raw.log": at ?? -2.5 * HOUR },
  });
  const who = String(fields.pid ?? "{{pid:a}}");
  const settle = name.startsWith("just started") ? [["\\d+s ", "<S> "]] : [];
  add(`status: ${name}`, ["status", who], { ...one, normalize: age });
  add(`ls: ${name}`, ["ls"], { ...one, normalize: settle });
  add(`ls --json: ${name}`, ["ls", "--json"], { ...one, normalize: age });
}

/** What the agent's wrapper said last of its turns, for a turn that is over unless `turn` says else. */
const TURN = `${STATE}/activity/{{pid:a}}.turn`;
const turnIs = (turn) => {
  const over = { agent_id: agent("a").agent_id, state: "idle", since: "{{ms:-5000}}" };
  return { [TURN]: line({ ...over, idle_start: null, idle_end: null, ...turn }) };
};
for (const [name, turn, more] of [
  ["is over", {}],
  ["is over, but it has no log", {}, { log_file: null }],
  ["is over since a moment ago", { since: "{{ms:3600}}" }],
  ["goes on", { state: "working" }],
  ["is over, for an agent without an id", { agent_id: null }],
  ["is of another agent", { agent_id: "another" }],
  ["is of an earlier process", { agent_id: null, since: "{{ms:-9500}}" }],
  ["is in a state nobody knows", { state: "asleep" }],
])
  for (const [command, ...args] of [
    ["status", "{{pid:a}}"],
    ["ls", "--json"],
  ])
    // Its log is not there: how old that is would decide otherwise, after a minute.
    add(`${command}: its turn ${name}`, [command, ...args], {
      ...world({ agents: [agent("a", more)], files: turnIs(turn) }),
      normalize: age,
    });

// The binary draws with a terminal of its own (rs/src/terminal.rs).
const seldom = world({
  agents: [agent("a")],
  logs: { "a.raw.log": MENU + `\x1b(0lqk\x1b(B x${csi("3b")}` },
});
for (const command of ["ls", "status", "tail"])
  add(
    `${command}: line drawing, and a character repeated`,
    [command, ...(command === "ls" ? [] : ["{{pid:a}}"])],
    { ...seldom, normalize: age },
  );

// A menu on the last rows, the cursor saved near their right end, and a few
// characters that wrap and so scroll: it goes back one row higher.
const wrapped = (up) =>
  `${"\r\n".repeat(47)}Do you want to proceed?\r\n❯ 1. Yes${csi("50;190H")}\x1b7${"x".repeat(20)}\x1b8` +
  csi(`${up}A`, "2K");
for (const [name, log] of [
  ["a cursor saved before the screen scrolled, up 1", wrapped(1)],
  ["a cursor saved before the screen scrolled, up 2", wrapped(2)],
  ["a title with the end of a string in it", `\x1b]0;a\u009c${MENU}\x07`],
  ["a kitty string with a letter beyond ASCII", `\x1b_Gé${MENU}\x1b\\`],
])
  add(`status: ${name}`, ["status", "{{pid:a}}"], {
    ...world({ agents: [agent("a")], logs: { "a.raw.log": log } }),
    normalize: age,
  });

const git = [
  "git init -q -b topic repo",
  "git -C repo -c user.name=t -c user.email=t commit -q --allow-empty -m one",
  "touch repo/new",
];
const inRepo = world({ agents: [agent("a", { cwd: "<CWD>/repo" })], logs: { "a.raw.log": DONE } });
add("ls: branch and changes of the agent's repository", ["ls"], {
  ...inRepo,
  setup: [...git, ...inRepo.setup],
});
// Two repositories, one of them with two agents, and a directory without one.
const twoRepos = world({
  agents: [
    agent("a", { cwd: "<CWD>/repo" }),
    agent("b", { cwd: "<CWD>/other" }),
    agent("c", { cwd: "<CWD>/repo/deep" }),
    agent("r1", { cwd: "<CWD>/plain" }),
  ],
  logs: { "a.raw.log": DONE, "b.raw.log": DONE, "c.raw.log": DONE, "r1.raw.log": DONE },
  files: { "repo/deep/file": "", "plain/file": "" },
});
add("ls: two repositories, one with two agents", ["ls"], {
  ...twoRepos,
  setup: [...git, "git init -q -b second other", "touch other/1 other/2", ...twoRepos.setup],
});
// More than the binary asks at the same time (MOST_GITS in rs/src/cli_read.rs).
const many = Array.from({ length: MANY }, (_, i) => `r${i + 1}`);
const manyRepos = world({
  agents: many.map((name, i) =>
    agent(name, { cwd: `<CWD>/${name}`, started_at: `{{ms:${-9000 - i}}}` }),
  ),
  logs: Object.fromEntries(many.map((name) => [`${name}.raw.log`, DONE])),
});
add(`ls: ${MANY} repositories`, ["ls"], {
  ...manyRepos,
  setup: [
    `for i in $(seq ${MANY}); do git init -q -b "topic$i" "r$i" && touch "r$i/new"; done`,
    ...manyRepos.setup,
  ],
});
const asleep = world({
  agents: [agent("a", { cwd: "<CWD>" }), agent("b", { cwd: "<HOME>" })],
  logs: { "a.raw.log": DONE, "b.raw.log": DONE },
  files: { "bin/git": "#!/bin/sh\nexec sleep 300\n" },
});
add("ls: a git that does not answer", ["ls"], {
  ...asleep,
  setup: ["chmod +x bin/git", ...asleep.setup],
  env: { PATH: "<CWD>/bin:{{env:PATH}}" },
  timeout: 60,
});
const unlocked = world({
  agents: [agent("a", { cwd: "<CWD>" })],
  logs: { "a.raw.log": DONE },
  files: {
    "bin/git":
      '#!/bin/sh\n[ "$1" = rev-parse ] && exec pwd\necho "# branch.head locks=$GIT_OPTIONAL_LOCKS"\n',
  },
});
add("ls: git takes no lock", ["ls"], {
  ...unlocked,
  setup: ["chmod +x bin/git", ...unlocked.setup],
  env: { PATH: "<CWD>/bin:{{env:PATH}}" },
});
const observed = world({
  agents: [agent("a")],
  logs: { "a.raw.log": DONE },
  state: {
    "workdir/{{pid:a}}.json": line({
      workdir: "<HOME>/logs",
      at: 1234,
      agent_id: agent("a").agent_id,
    }),
  },
});
add("ls: working somewhere else than started", ["ls"], observed);
add("ls --json: working somewhere else than started", ["ls", "--json", "logs"], {
  ...observed,
  normalize: age,
});
add("status: working somewhere else than started", ["status", "logs"], {
  ...observed,
  normalize: age,
});

const oddNumbers = world({
  agents: [agent("a")],
  logs: { "a.raw.log": DONE },
  state: {
    "activity/{{pid:a}}.stdin": "{{ms:-8000}}.5\n",
    "workdir/{{pid:a}}.json": line({
      workdir: "<HOME>/logs",
      at: 1234.5,
      agent_id: agent("a").agent_id,
    }),
  },
});
add("ls --json: times with a fraction", ["ls", "--json"], { ...oddNumbers, normalize: age });
const typing = world({
  agents: [agent("a")],
  logs: { "a.raw.log": DONE },
  state: { "activity/{{pid:a}}.stdin": "{{ms:3600}}", "activity/{{pid:a}}.input": "{{ms:-7000}}" },
});
add("ls: somebody types at its terminal", ["ls"], typing);

const here = { files: { ".agent-yes/keep": "" } };
const localDocs = lines(
  {
    _id: "x",
    pid: "{{pid:a}}",
    cli: "claude",
    cwd: "<CWD>",
    startedAt: "{{ms:-9000}}",
    logFile: null,
  },
  { _id: "y", pid: "{{pid:b}}", cli: "codex", cwd: "<CWD>", startedAt: "{{ms:-8000}}" },
  { _id: "x", title: "later", status: "idle" },
  { _id: "y", $$deleted: true },
);
const perDirectory = { ...here, files: { ".agent-yes/pid-records.jsonl": localDocs } };
add("ls: the directory's own registry", ["ls"], perDirectory);
add("ls --json: the directory's own registry", ["ls", "--json"], {
  ...perDirectory,
  normalize: age,
});
add("ls: this directory", ["ls", "."], perDirectory);
add("status: this directory", ["status", "."], { ...perDirectory, normalize: age });

const patched = world({
  agents: [
    agent("a"),
    { pid: "{{pid:a}}", status: "idle", mode: "tui" },
    "not json",
    "[1]",
    '{"cli":"no pid"}',
    { pid: "{{pid:a}}", title: "new" },
  ],
  logs: { "a.raw.log": DONE },
});
add("ls --json: several lines about one agent", ["ls", "--json"], { ...patched, normalize: age });

// Two runs of the same JavaScript, which today prints the value: this proves that
// the binary leaves the decision to it, and not that the value is kept back.
add("ls --json: a record with a sender_token_hash is left to the JavaScript", ["ls", "--json"], {
  ...world({ agents: [agent("a", { sender_token_hash: "00" })], logs: { "a.raw.log": DONE } }),
  normalize: age,
  handback: "whether to show the field is the JavaScript's to say: it does, until PR #763",
});
for (const command of ["ls", "status"])
  add(`${command}: a record of process 0`, [command, ...(command === "ls" ? [] : ["claude"])], {
    ...world({ agents: [agent("a", { pid: 0 })], logs: { "a.raw.log": DONE } }),
    normalize: age,
    handback: "JavaScript finds that process alive",
  });

const events = (...list) => lines(...list);
const streams = {
  idle: events(
    { type: "session", sessionId: "s", model: "m" },
    { type: "turn_start" },
    { type: "turn_end", costUsd: 0.03125 },
  ),
  "asks for a permission": events(
    { type: "turn_end", costUsd: 1.5 },
    { type: "turn_start" },
    { type: "needs_permission", reqId: "r", tool: "Bash", input: { z: 1, a: "x" }, options: [] },
  ),
  asks: events({ type: "needs_input", reqId: "r", question: "Color?" }),
  failed: events({ type: "error", message: "overloaded" }) + '{"type":"turn_end"',
  working: events({ type: "text", text: "hi" }),
};
for (const [name, text] of Object.entries(streams)) {
  const one = world({
    agents: [agent("a", { mode: "stream" })],
    logs: { "a.raw.log": "you: hello\nagent: hi there\n", "a.events.jsonl": text },
  });
  add(`status: a stream session, ${name}`, ["status", "{{pid:a}}"], { ...one, normalize: age });
  add(`ls: a stream session, ${name}`, ["ls"], one);
  add(`ls --json: a stream session, ${name}`, ["ls", "--json"], { ...one, normalize: age });
}
// The last cost of a long session, a few MB and then 40 MB before its end.
for (const [size, more] of [
  [3e6, {}],
  [4e7, { handback: "further back than the binary looks; the JavaScript has an index" }],
]) {
  const one = world({
    agents: [agent("a", { mode: "stream" })],
    logs: { "a.raw.log": "you: hello\n", "a.events.jsonl": "" },
  });
  const grow =
    "const w = (s) => require('fs').appendFileSync(process.argv[1], s), t = { type: 'text', text: 'x'.repeat(980) };" +
    "w(JSON.stringify({ type: 'turn_end', costUsd: 0.25 }) + String.fromCharCode(10));" +
    `w((JSON.stringify(t) + String.fromCharCode(10)).repeat(${size / 1000}));` +
    "w(JSON.stringify({ type: 'needs_input', question: 'Color?' }) + String.fromCharCode(10))";
  const setup = [`node -e "${grow}" <HOME>/logs/a.events.jsonl`, ...one.setup];
  add(`ls: a stream session of ${size / 1e6} MB`, ["ls"], { ...one, setup, ...more });
  if (!more.handback)
    add(`status: a stream session of ${size / 1e6} MB`, ["status", "{{pid:a}}"], {
      ...one,
      setup,
      normalize: age,
    });
}
// What it waits for is further from the end than what is read at first.
for (const [name, asked, queued] of [
  ["a question of 300 KB", 3e5, 0],
  ["2 MB of messages after its question", 1, 2e6],
]) {
  const one = world({
    agents: [agent("a", { mode: "stream" })],
    logs: { "a.raw.log": "you: hello\n", "a.events.jsonl": "" },
  });
  const write =
    "const w = (e) => require('fs').appendFileSync(process.argv[1], JSON.stringify(e) + String.fromCharCode(10));" +
    `w({ type: 'needs_permission', reqId: 'r', tool: 'Bash', input: { command: 'x'.repeat(${asked}) }, options: [] });` +
    `w({ type: 'user', id: 'u', text: 'y'.repeat(${queued}) })`;
  const setup = [`node -e "${write}" <HOME>/logs/a.events.jsonl`, ...one.setup];
  add(`ls: a stream session with ${name}`, ["ls"], { ...one, setup });
  add(`status: a stream session with ${name}`, ["status", "{{pid:a}}"], {
    ...one,
    setup,
    normalize: age,
  });
}
const unmarked = world({
  agents: [agent("a")],
  logs: { "a.raw.log": "text\n", "a.events.jsonl": streams.idle },
  at: { "a.events.jsonl": -HOUR * 1.5 },
});
add("ls --json: a stream session the registry forgot to mark", ["ls", "--json"], {
  ...unmarked,
  // The 1h30m of its events, and not the 2h30m of its log.
  normalize: [['"idle_for_s": 5[4-9]\\d\\d(?!\\d)', '"idle_for_s": 5<N>']],
});

const remotes = {
  ...fleet,
  files: {
    ...fleet.files,
    [`${STATE}/remotes.yaml`]:
      "remotes:\n  far:\n    url: http://127.0.0.1:1\n    token: made-up\n",
  },
};
add("ls --local with a remote configured", ["ls", "--local"], remotes);
add("ls --local: a remote with a number for a name", ["ls", "--local"], {
  ...fleet,
  files: {
    ...fleet.files,
    [`${STATE}/remotes.yaml`]:
      "remotes:\n  123:\n    url: http://127.0.0.1:1\n    token: made-up\n",
  },
  handback: "names are text to JavaScript",
});

// What other machines said of their agents (`/api/ls`), some hours ago.
const theirs = [
  {
    pid: 501,
    cli: "claude",
    prompt: "their work, told at such length that it does not fit into the column, with 日本語 😀",
    cwd: "/srv/far/app",
    workdir: "/srv/far/app",
    workdir_source: "spawn",
    status: "needs_input",
    question: "Proceed?",
    started_at: "{{ms:-90000}}",
    last_active_at: "{{ms:-13000}}",
    last_stdin_at: null,
    observed_at: "{{ms:-11766}}",
    wrapper_pid: 500,
    parent_pid: null,
    tasks: { done: 2, total: 5 },
    badges: ["goal-active", "shells:4 shells", "from-a-later-version:1"],
    git: { branch: "topic", dirty: true, changed: 3, pins: 1, subDirty: 1, ahead: 2, behind: 4 },
  },
  // Its child, of an older version, in a room with several machines.
  { pid: 502, cli: "codex", cwd: "<HOME>/x", status: "idle", parent_pid: 500, member: "laptop" },
  {
    pid: 503,
    cli: "opencode",
    prompt: null,
    cwd: "/srv/far/app",
    workdir: "/srv/far/other",
    workdir_source: "observed",
    status: "stopped",
    started_at: "{{ms:-90000}}",
    last_stdin_at: "{{ms:-20000}}",
    tasks: null,
    badges: [],
    git: { branch: null, dirty: false, changed: 0, pins: 0, subDirty: 0, ahead: 0, behind: 0 },
  },
];
/**
 * A machine with these remotes: `at`, when each last answered with `records`,
 * `failing` since when, `left` for how long nobody is to ask it again.
 */
function knowing(remotes, base = fleet) {
  const files = { ...base.files };
  const saved = Object.entries(remotes).map(
    ([alias, { token = "made-up" }]) =>
      `  ${JSON.stringify(alias)}:\n    url: http://127.0.0.1:1\n    token: ${token}\n`,
  );
  files[`${STATE}/remotes.yaml`] = `remotes:\n${saved.join("")}`;
  const health = { gone: { streak: 1, lastFailedAt: 1 }, "not right": { streak: "many" } };
  for (const [alias, { at = null, records = [], failing, raw, asked }] of Object.entries(remotes)) {
    const error = failing && { message: "refused", since: failing, lastTriedAt: failing };
    const file = `${STATE}/remotes/${encodeURIComponent(alias)}`;
    if (raw !== "")
      files[`${file}.cache.json`] =
        raw ?? line({ version: 1, alias, fetchedAt: at, records, error: error ?? null });
    // Whoever is told to ask it leaves that to the one with this pid.
    if (asked) files[`${file}.refresh.lock`] = "{{pid:c}}";
    else health[alias] = { streak: 9, lastFailedAt: "{{ms:-10}}" };
  }
  files[`${STATE}/remote-health.json`] = line(health);
  return { ...base, files, after: ["cat <HOME>/.agent-yes/remote-health.json"] };
}
const far = { at: "{{ms:-9000}}", records: theirs, failing: "{{ms:-5000}}" };
const fleetAge = [...age, ['"ageMs": (?:9|10)\\d{6}(?!\\d)', '"ageMs": <N>']];
for (const [name, where, ...args] of [
  ["what a remote said last", knowing({ far })],
  ["remotes that are asked again", knowing({ far: { ...far, failing: null, asked: true } })],
  [
    "remotes that never answered",
    knowing({ "a b/é": { raw: "" }, far: { failing: "{{ms:-5000}}" } }),
  ],
  ["remotes whose last answer cannot be read", knowing({ far: { raw: "{" }, near: { raw: "[]" } })],
  ["a remote's answer of another version", knowing({ far: { raw: '{"version":2,"records":[]}' } })],
  ["a remote, by keyword", knowing({ far }), "codex"],
  ["a remote, with exited agents", knowing({ far }), "--all"],
  ["a remote, idle for an hour", knowing({ far }), "--idle-over", "1h"],
  ["a remote, idle for longer than anyone", knowing({ far }), "--idle-over", "30d"],
  ["a remote, and this directory only", knowing({ far }, perDirectory), "."],
  ["a remote, under a directory", knowing({ far }), "--cwd", "/srv/demo/a"],
  ["all remotes, under a directory", knowing({ far }), "--all-remotes", "--cwd", "/srv/far/app"],
  ["a remote, the latest only", knowing({ far }), "--latest", "--idle-over", "1h"],
  ["a remote and no agent", knowing({ far: { at: "{{ms:-9000}}" } }, {})],
  ["all remotes, of which there is none", fleet, "--all-remotes"],
])
  add(`ls: ${name}`, ["ls", ...args], where);
add("ls: a remote, as wide as the terminal", ["ls"], { ...knowing({ far }), tty: "stdout" });
for (const [name, where, ...args] of [
  ["all remotes", knowing({ far, near: { asked: true } })],
  ["all remotes, under a directory", knowing({ far }), "--cwd", "/srv/far/other"],
  ["all remotes, idle for an hour", knowing({ far }), "--idle-over", "1h"],
  ["all remotes, of which there is none", fleet],
])
  add(`ls --json: ${name}`, ["ls", "--json", "--all-remotes", ...args], {
    ...where,
    normalize: fleetAge,
  });
add("ls --json: a remote, not asked for", ["ls", "--json"], {
  ...knowing({ far }),
  normalize: age,
});
// An agent that works with one of several Codex logins, here and there.
const loggedIn = world({
  agents: [agent("a", { cli: "codex", codex_profile: "work" }), agent("b", { cli: "codex" })],
  logs: { "a.raw.log": DONE, "b.raw.log": DONE },
});
const theyToo = [...theirs, { ...theirs[1], pid: 504, codex_profile: "home" }];
const withThem = knowing({ far: { ...far, records: theyToo } }, loggedIn);
add("ls: a Codex login", ["ls"], loggedIn);
add("ls: a Codex login, by its name", ["ls", "work"], loggedIn);
add("ls: a Codex login, here and on a remote", ["ls"], withThem);
add("ls --json: a Codex login", ["ls", "--json"], { ...loggedIn, normalize: age });
add("ls --json: a Codex login, here and on a remote", ["ls", "--json", "--all-remotes"], {
  ...withThem,
  normalize: fleetAge,
});
const inTwoRepos = knowing({ far }, twoRepos);
add("ls: a remote, and repositories here", ["ls"], {
  ...inTwoRepos,
  setup: [...git, "git init -q -b second other", "touch other/1 other/2", ...twoRepos.setup],
});
// Asked a moment ago, which only a setup can say.
const NOW =
  "node -e \"const f = process.argv[1], fs = require('fs'); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('0.125', Date.now()))\"";
const fresh = knowing({ far: { at: 0.125, records: theirs, asked: true } });
add("ls: what a remote said a moment ago", ["ls"], {
  ...fresh,
  setup: [...fresh.setup, `${NOW} <HOME>/.agent-yes/remotes/far.cache.json`],
  normalize: [["cached \\d+s ago\\n", "cached <S> ago\n"]],
});
const farFuture = { ...theirs[2], last_active_at: 1e15 };
add("ls --json: a remote's agent in the year 33658", ["ls", "--json", "--all-remotes"], {
  ...knowing({ far: { at: "{{ms:-9000}}", records: [farFuture] } }),
  normalize: fleetAge,
  handback: "only JavaScript writes such a date",
});
for (const token of ["007", "0b1101", "!private made-up"])
  add(`ls: a remote with the token ${token}`, ["ls"], {
    ...knowing({ far: { ...far, token } }),
    normalize: [["\\(node:\\d+\\)", "(node:<PID>)"]],
    handback: "the languages differ in what is text",
  });
add("ls: a remote's agent without a status", ["ls"], {
  ...knowing({ far: { at: "{{ms:-9000}}", records: [{ pid: 1, cli: "claude", cwd: "/x" }] } }),
  handback: "JavaScript says undefined",
});

// ── ps ───────────────────────────────────────────────────────────────────────

const vitals = [
  // What the machine does between the two runs is not the command's doing.
  ["load [\\d.]+ [\\d.]+ [\\d.]+ \\((\\d+) cpu, [\\d.]+x\\)", "load <L> ($1 cpu)"],
  ["mem [\\d.]+(\\w+)/", "mem <M>/"],
  ["swap [\\d.]+\\w+/([\\d.]+\\w+)( FULL)?", "swap <M>/$1"],
  ["   zombies \\d+", ""],
  ["-( +)unmanaged.*", "- unmanaged <…>"],
  [" {2,}", "  "],
  ['"load": \\[[^\\]]*\\]', '"load": [<L>]'],
  ['"(memAvailableBytes|swapFreeBytes|zombies)": \\d+', '"$1": <N>'],
  ['("unattributed": \\{)[^}]*\\}', "$1<…>}"],
];
const ps = (name, args) =>
  add(`ps: ${name}`, ["ps", "--interval", "0.1", ...args], { ...fleet, normalize: vitals });
add("ps: no registry", ["ps"]);
add("ps --json: no registry", ["ps", "--json"]);
add("ps: a word nothing matches", ["ps", "nothing"], fleet);
ps("the fleet", ["--sort", "pid"]);
ps("with exited agents", ["--all", "--sort=pid"]);
ps("as a tree", ["--tree"]);
ps("as JSON", ["--json", "--sort", "pid"]);
ps("by keyword", ["codex"]);

// ── status, by the rest of its command line ──────────────────────────────────

const twins = world({
  agents: [
    agent("a", { cwd: "/srv/demo/twin" }),
    agent("b", { cwd: "/srv/demo/twin", started_at: "{{ms:-8000}}" }),
  ],
  logs: { "a.raw.log": DONE, "b.raw.log": DONE },
});
/** What every command that resolves one agent says when it cannot. */
const unresolved = {
  "no word": [[], fleet],
  "no such agent": [["zzzzzzzz"], fleet],
  "a typo in the path": [["dmeo"], fleet],
  "an unknown id": [["abcdefabcdef"], fleet],
  "several matches": [["twin"], twins],
  "an empty registry": [["a"], {}],
};
for (const command of ["status", "tail", "cat", "read", "head", "result", "note"])
  for (const [name, [args, where]] of Object.entries(unresolved))
    add(`${command}: ${name}`, [command, ...args], where);
add("status: an id that exited", ["status", agent("gone").agent_id], { ...fleet, normalize: age });
add("tail: an id that exited", ["tail", agent("gone").agent_id], fleet);
add("status: an id", ["status", agent("b").agent_id], { ...fleet, normalize: age });
add("status: the start of an id", ["status", agent("b").agent_id.slice(0, 5)], {
  ...fleet,
  normalize: age,
});
add("status --latest", ["status", "twin", "--latest"], { ...twins, normalize: age });
add("status --cwd", ["status", "claude", "--cwd", "/srv/demo/a"], { ...fleet, normalize: age });
add("status: an exited agent", ["status", String(GONE[0])], { ...fleet, normalize: age });
add("status: two words in one argument", ["status", "demo codex"], { ...fleet, normalize: age });
add("status: a note", ["status", "codex"], { ...fleet, normalize: age });
const wedged = world({
  agents: [agent("a")],
  logs: { "a.raw.log": SPINNER },
  at: { "a.raw.log": -90 },
});
for (const ms of ["0x10", "1e3", "1e9", "soon"])
  add(`status: AGENT_YES_STUCK_MS=${ms}`, ["status", "{{pid:a}}"], {
    ...wedged,
    env: { AGENT_YES_STUCK_MS: ms },
    normalize: age,
  });

// ── tail, cat, read, head ────────────────────────────────────────────────────

const long = Array.from({ length: 130 }, (_, i) => `row ${i + 1}`);
const book = world({
  agents: [
    agent("a"),
    agent("b", { log_file: null }),
    agent("c", { log_file: "<HOME>/logs" }),
    agent("gone", { pid: GONE[0], status: "exited" }),
  ],
  logs: { "a.raw.log": crlf(...long), "gone.raw.log": crlf("its last words") },
  state: { "notes.jsonl": lines({ pid: "{{pid:a}}", note: "a note", updated_at: 1 }) },
});
const read = (command, name, args, where = book) =>
  add(`${command}: ${name}`, [command, ...args], { ...where, after: [reads] });
for (const command of ["tail", "cat", "read", "head"]) {
  read(command, "the window it shows by itself", ["{{pid:a}}"]);
  read(command, "-n", ["{{pid:a}}", "-n", "5"]);
}
for (const [name, ...args] of [
  ["-n5", "-n5"],
  ["-n more than there is", "-n", "1000"],
  ["--last", "--last", "3"],
  ["--head", "--head=3"],
  ["--range", "--range=10:12"],
  ["--range as two words", "--range", "10:12"],
  ["--range backwards", "--range=12:10"],
  ["--range past the end", "--range=129:500"],
  ["--range outside", "--range=500:600"],
  ["--range that is none", "--range=x"],
  ["--before-line", "--before-line", "50", "--limit", "4"],
  ["--before-line at the top", "--before-line", "1"],
  ["--plain", "--plain"],
])
  read("tail", name, ["{{pid:a}}", ...args]);
read("tail", "no log recorded", ["{{pid:b}}"]);
read("cat", "the log is a directory", ["{{pid:c}}"]);
read("tail", "an exited agent", [String(GONE[0])]);
read("cat", "an exited agent", [String(GONE[0])]);
read("cat", "an exited agent, --all", [String(GONE[0]), "--all"]);
read("read", "--latest", ["claude", "--latest"]);
const oneLog = (text, more = {}, state = {}) =>
  world({ agents: [agent("a", more)], logs: text === null ? {} : { "a.raw.log": text }, state });
read("tail", "the log file is gone", ["{{pid:a}}"], oneLog(null));
read("tail", "an empty log", ["{{pid:a}}"], oneLog(""));
read(
  "tail",
  "ten rows above the input box",
  ["{{pid:a}}"],
  oneLog(
    crlf(...long.slice(0, 40), "────────────", "> ", "────────────", "> ● Agent(x)", "footer"),
  ),
);
read(
  "cat",
  "a screen drawn with cursor moves",
  ["{{pid:a}}"],
  oneLog("one\r\ntwo\r\n\x1b[1A\x1b[2Kchanged\r\n\x1b[31mred\x1b[0m 日本 \x1b[10Gx\r\n"),
);
read(
  "cat",
  "wrapped at the recorded terminal width",
  ["{{pid:a}}"],
  oneLog(crlf("x".repeat(100)), {}, { "ptysize/{{pid:a}}": "40 10" }),
);
read("cat", "frames drawn over each other", ["{{pid:a}}"], oneLog(FRAMES));
read("cat", "a full screen", ["{{pid:a}}"], oneLog(FULLSCREEN));
read("cat", "rows pushed up in a scroll region", ["{{pid:a}}"], oneLog(inserted(60)));
for (const size of ["2 1", "1 1", "0 0", "500 200"])
  read(
    "cat",
    `a recorded terminal of ${size}`,
    ["{{pid:a}}"],
    oneLog(DONE, {}, { "ptysize/{{pid:a}}": size }),
  );
read("tail", "more rows than are kept", ["{{pid:a}}"], {
  ...oneLog(""),
  setup: [`yes 'row\r' | head -n 60000 > <HOME>/logs/a.raw.log`],
});
read(
  "tail",
  "a stream session",
  ["{{pid:a}}"],
  oneLog("you: hi\nagent: hello\n\n", { mode: "stream" }),
);
read("tail", "an empty stream session", ["{{pid:a}}"], oneLog("", { mode: "stream" }));
for (const [name, pid] of [
  ["read by an agent", "4194402"],
  ["read by an agent, its pid with a fraction", " 4194402.0"],
])
  add(`tail: ${name}`, ["tail", "{{pid:a}}"], {
    ...world({
      agents: [agent("a"), agent("b", { wrapper_pid: 4194402 })],
      logs: { "a.raw.log": DONE },
    }),
    env: { AGENT_YES_PID: pid },
    after: [reads],
  });

// ── result, note ─────────────────────────────────────────────────────────────

const withResult = (text) =>
  world({
    agents: [agent("a"), agent("gone", { pid: GONE[0], status: "exited" })],
    logs: { "a.raw.log": DONE },
    state: text === null ? {} : { "results/{{pid:a}}.json": text },
  });
const result = (name, text, args = ["{{pid:a}}"]) =>
  add(`result: ${name}`, ["result", ...args], withResult(text));
result("none yet", null);
result("none, and the agent is gone", null, [String(GONE[0])]);
result(
  "an envelope in its own order",
  '{"pid":1,"written_at":1700000000000,"result":{"z":1.50,"a":[1e21,{"y":null,"b":"\\u00e9"}],"10":1,"2":2}}\n',
);
result("a text", '{"written_at":1,"result":"done"}');
const hundred = Array.from({ length: 100 }, (_, i) => `"key ${i % 98}":${i}`);
result("a hundred keys, two of them twice", `{"result":{${hundred}}}`);
result("without a time", '{"result":true}');
result("a file that is not JSON", "{");

const envelope = `sed 's/"written_at":[0-9]*/"written_at":<T>/' <HOME>/.agent-yes/results/*.json`;
for (const [name, args, more = {}] of [
  ["an object", ['{"status":"done","b":1.50,"10":1,"2":{"x":null},"é":"\\u65e5"}']],
  ["a list, and --pid", ["--pid", "4242", "[1, -0, 1e21]"], { env: {} }],
  ["a text", ["all tests pass"]],
  ["one word of several", ["all", "tests", "pass"]],
  ["a number", ["42"]],
  [
    "over an older one",
    ["{}"],
    { files: { [`${STATE}/results/4242.json`]: "older and longer\n" } },
  ],
  ["piped", [], { stdin: '{"a":1}' }],
  ["piped, and -", ["-", "--pid", "4343"], { stdin: "\n \u00a0 done, all\n tests pass \n" }],
  ["nothing piped", [], {}],
  ["blanks piped", [], { stdin: " \n" }],
  ["null piped", [], { stdin: "null" }],
  ["piped, but there is a text", ["-", "{}"], { stdin: "[]", handback: "it knows which counts" }],
  ["--pid without a number", ["--pid", "-", "5"], { stdin: "{}", handback: "that is no pid" }],
  ["half a pair piped", [], { stdin: '["\\ud800"]', handback: "it gets what was read" }],
  [
    "piped, and a file where the directory should be",
    [],
    { stdin: "{}", files: { [`${STATE}/results`]: "" }, handback: "it says why" },
  ],
  ["nobody's", ["{}"], { env: {}, handback: "the JavaScript says what is missing" }],
  ["what serde does not read", ['"\\ud800"'], { handback: "yargs takes the quotes off" }],
  ["half a pair", ['["\\ud800"]'], { handback: "only JavaScript has such strings" }],
  [
    "nothing, over an older one",
    ["null"],
    { files: { [`${STATE}/results/4242.json`]: "older\n" } },
  ],
  [
    "a file where the directory should be",
    ["{}"],
    {
      files: { [`${STATE}/results`]: "" },
      handback: "the error's text is the JavaScript runtime's",
    },
  ],
])
  add(`result set: ${name}`, ["result", "set", ...args], {
    env: { AGENT_YES_PID: "4242" },
    after: [envelope],
    ...more,
  });

// ── waiting ──────────────────────────────────────────────────────────────────

/** Something that happens while the command waits. */
const later = (seconds, command) => `{ sleep ${seconds}; ${command}; } >/dev/null 2>&1 &`;
const busy = world({
  agents: [agent("a"), agent("gone", { pid: GONE[0], status: "exited", exit_code: 3 })],
  logs: { "a.raw.log": SPINNER, "gone.raw.log": DONE },
  at: { "a.raw.log": ACTIVE },
});
const waits = (name, args, during = [], more = {}) =>
  add(name, args.concat("--interval", "0.5"), {
    ...busy,
    setup: [...busy.setup, ...during],
    normalize: [...age, ['"log_mtime_ms":[\\d.]+', '"log_mtime_ms":<T>']],
    ...more,
  });
const LOG = "<HOME>/logs/a.raw.log";
const quoted = (text) =>
  JSON.stringify(text).slice(1, -1).replaceAll("\\u001b", "\\033").replaceAll("'", "'\\''");
/** The agent prints `text`. */
const prints = (text) => `printf '${quoted(text)}' >> ${LOG}`;
/** On a screen of its own: "esc to interrupt" above it would say that it works. */
const asks = prints(csi("2J", "H") + MENU);
const quiet = `touch -d '2 hours ago' ${LOG} || touch -t 202001010000 ${LOG}`;
const oddNote = `echo '{"pid":{{pid:a}},"note":5}' > <HOME>/.agent-yes/notes.jsonl`;
const deposits = `mkdir <HOME>/.agent-yes/results && echo '{"written_at":1,"result":{"ok":true}}' > <HOME>/.agent-yes/results/{{pid:a}}.json`;
for (const flag of ["--wait", "--wait-idle"]) {
  const status = (name, ...more) =>
    waits(`status ${flag}: ${name}`, ["status", ...more[0], flag], ...more.slice(1));
  status("an agent that is gone", [String(GONE[0])]);
  status("until the time is over", ["{{pid:a}}", "--timeout", "1s"]);
  status("a question", ["{{pid:a}}", "--timeout=8s"], [later(3, asks)]);
  status("quiet", ["{{pid:a}}"], [later(3, quiet)]);
  const idled = (from, to) => ({
    files: {
      ...busy.files,
      ...turnIs({ state: "working", idle_start: `{{ms:${from}}}`, idle_end: `{{ms:${to}}}` }),
    },
  });
  status("a turn that ended between two looks", ["{{pid:a}}"], [], idled(3600, 3602));
  status("a turn that ended before", ["{{pid:a}}", "--timeout", "1s"], [], idled(-4000, -3000));
  status(
    "a note that is no text",
    ["{{pid:a}}", "--timeout", "7s"],
    [later(3, oddNote), later(9, asks)],
    { handback: "it gets the rest of the wait" },
  );
}
for (const command of ["status", "result"])
  waits(
    `${command} --wait: the rest of one that another ay began`,
    [command, String(GONE[0]), "--wait", "--timeout", "1h"],
    [],
    { env: { AGENT_YES_WAITED: '{"pid":{{pid:a}},"ms":3599000}' } },
  );
waits(
  "status --wait: the rest of one, with half a character",
  ["status", String(GONE[0]), "--wait", "--timeout", "1h"],
  [],
  {
    env: {
      AGENT_YES_WAITED: '{"pid":{{pid:a}},"ms":3599000,"printed":{"activity":"\\ud83d"}}',
    },
    handback: "only JavaScript has such strings",
  },
);
for (const [time, handback] of [
  ["500"],
  ["0.01m"],
  ["1 s", "a time with a space"],
  ["soon", "no time"],
])
  waits(
    `status --wait --timeout ${time}`,
    ["status", "{{pid:a}}", "--wait", "--timeout", time],
    [],
    {
      ...(handback ? { handback } : {}),
    },
  );
waits("status --timeout without a wait", ["status", "{{pid:a}}", "--timeout", "1h"]);
waits("result --wait: an agent that is gone", ["result", String(GONE[0]), "--wait"]);
waits("result --wait: until the time is over", [
  "result",
  "{{pid:a}}",
  "--wait",
  "--timeout",
  "1s",
]);
waits("result --wait: an envelope", ["result", "{{pid:a}}", "--wait"], [later(3, deposits)]);

// ── following ────────────────────────────────────────────────────────────────

const follows = (name, args, during = [], { where = book, ...more } = {}) =>
  add(name, args, { ...where, setup: [...where.setup, ...during], after: [reads], ...more });
// The brackets keep the shell that runs this line out of it.
const ctrlC = "pkill -INT -f '[t]ail -f {{pid:a}}'";
follows(
  "tail -f: rows once they are complete, and the last one as it is",
  ["tail", "-f", "{{pid:a}}", "-n", "3"],
  [
    later(3, prints("✻ Baking… 1s\r✻ Baking… 2s")),
    later(4, prints(`\r${csi("2K")}● Done ✅\r\n\r\nnext`)),
    later(6, ctrlC),
  ],
);
follows(
  "tail -f: a full screen, and back from it",
  ["tail", "-f", "{{pid:a}}", "-n", "1"],
  [later(3, prints(FULLSCREEN)), later(4, prints(`${csi("?1049l")}after it\r\n`)), later(6, ctrlC)],
);
follows(
  "tail -f: from a full screen on, and back from it",
  ["tail", "-f", "{{pid:a}}", "-n", "1"],
  [later(3, prints(`${csi("?1049l")}after it\r\n`)), later(5, ctrlC)],
  { where: oneLog(crlf(...long) + FULLSCREEN) },
);
follows(
  "tail -f: a history that is cleared and drawn again",
  ["tail", "-f", "{{pid:a}}", "-n", "1"],
  [
    later(3, prints(`${csi("2J")}${csi("3J")}${csi("H")}${crlf(...long)}and more\r\n`)),
    later(5, ctrlC),
  ],
);
follows(
  "tail -f: rows pushed up in a scroll region",
  ["tail", "-f", "{{pid:a}}", "-n", "1"],
  [later(3, prints(inserted(3))), later(5, ctrlC)],
  { where: oneLog(inserted(60)) },
);
follows(
  "tail -f: rows that are drawn above an input box",
  ["tail", "-f", "{{pid:a}}", "-n", "5"],
  [
    later(3, prints(drawn("● Read(file 1)", "", "● Read(file 2)", "✻ Baking… 1s"))),
    later(4, prints(drawn("● Read(file 1)", "", "● Read(file 2)", "✻ Baking… 2s"))),
    later(5, prints(drawn("", "● Read(file 2)", "", "✻ Worked for 3s"))),
    later(8, ctrlC),
  ],
  { where: oneLog(csi("?1049h") + drawn("● Read(file 1)", "", "✻ Baking… 0s")) },
);
follows(
  "tail -f: a stream session",
  ["tail", "-f", "{{pid:a}}", "-n", "1"],
  [later(3, prints("agent: it is\nyou: th")), later(4, prints("anks\n")), later(6, ctrlC)],
  { where: oneLog("you: hi\nagent: hello\n\n", { mode: "stream" }) },
);
follows(
  "tail -f: on a terminal, as it comes",
  ["tail", "-f", "{{pid:a}}", "-n", "1"],
  [later(3, prints(`${csi("31m")}red${csi("m")}\x07 \r${csi("3C")}!\r\n  last words\r\n`))],
  { tty: true, stdin: [["last words", "\x03"]] },
);

const until = (name, options, ...more) =>
  follows(`tail --until: ${name}`, ["tail", "{{pid:a}}", "-n", "2", ...options], ...more);
const passes = later(3, prints("2 FAILED\r\nall tests passed\r\nand"));
until("a row that comes", ["--until", "tests passed"], [passes]);
until("-q", ["--until=tests passed", "-q", "--timeout", "1h"], [passes]);
until("--fail-on", ["--until", "tests passed", "--fail-on", "FAILED"], [passes]);
until(
  "--count",
  ["--until", "ROW 1", "-i", "--count", "3", "--match-backlog"],
  [later(3, prints("row 131\r\nrow 132\r\n"))],
);
until(
  "a row that is not complete",
  ["--until", "Continue?", "--timeout", "8s"],
  [later(5, prints("Continue? "))],
);
// Logs that are too long to be written here.
const oldRows = (count) => `seq ${count} | sed 's/^/old /; s/$/\\r/' >> ${LOG}`;
until(
  "a cursor that was saved in a long log",
  ["--until", "DONE", "--timeout", "4s"],
  [
    oldRows(21_000),
    prints(`${csi("2J", "H")}prompt:\r\nlast job: DONE\r\nfooter${csi("1;8H", "?1049h")}`),
    later(3, prints(csi("?1049l"))),
  ],
);
until(
  "a long log that is cleared and drawn again",
  ["--until", "old 7000", "--timeout", "4s"],
  [
    oldRows(8_000),
    `{ printf '${quoted(csi("2J", "3J", "H"))}'; cat ${LOG}; } > <HOME>/again`,
    later(3, `cat <HOME>/again >> ${LOG}`),
  ],
);
until(
  "a row that is drawn above an input box",
  ["--until", "is done", "--timeout", "20s"],
  [later(3, prints(drawn("● Read(file 1)", "", "● All is done")))],
  { where: oneLog(csi("?1049h") + drawn("● Read(file 1)", "", "✻ Baking… 0s")) },
);
until(
  "text in the input box",
  ["--until", "is done", "--timeout", "4s"],
  [later(1, prints(`${csi("5;1H", "K")}❯ is it? is done`))],
  { where: oneLog(csi("?1049h") + drawn("● Read(file 1)", "", "✻ Baking… 0s")) },
);
until("until the time is over", ["--until", "row", "--count", "2", "--timeout", "1s"]);
until("the rows before it do not count", ["--until", "row 130", "--timeout", "1s"]);
until("--match-backlog", ["--until", "row 130", "--match-backlog"]);
until("--match-backlog -q", ["--until", "row 1", "--match-backlog", "-q"]);
until("--fail-on in the backlog", ["--until", "row", "--fail-on", "130", "--match-backlog", "-q"]);
until(
  "a row of a stream session",
  ["--until", "is"],
  [later(3, prints("agent: it is\r\nyou: thanks"))],
  { where: oneLog("you: hi\nagent: this is it\n", { mode: "stream" }) },
);
until("--regex", ["--until", "row 1.0", "--regex", "--match-backlog"], [], {
  handback: "JavaScript's regular expressions",
});
until("no time", ["--until", "x", "--timeout", "soon"], [], { handback: "no time" });
follows("head --until: --match-backlog", [
  "head",
  "{{pid:a}}",
  "-n",
  "2",
  "--until",
  "row",
  "--match-backlog",
]);
follows("cat --until: an agent that is gone", ["cat", String(GONE[0]), "--all", "--until", "row"]);
// It leaves the rows as text at another path, the last ones too.
const ending = world({
  agents: [agent("a", { pid: 4194403 })],
  logs: { "a.raw.log": crlf(...long) },
});
const REGISTRY = "<HOME>/.agent-yes/pids.jsonl";
for (const [name, ...before] of [
  ["the last words of an agent that ends"],
  ["a row that only the final log completes", later(2, prints("so far\r\nGood Bye"))],
])
  follows(
    `tail --until: ${name}`,
    ["tail", "demo/a", "-n", "2", "--until", "Bye."],
    [
      ...before,
      `sleep 100 >/dev/null 2>&1 & pid=$!; sed "s/4194403/$pid/" ${REGISTRY} > <HOME>/new; mv <HOME>/new ${REGISTRY}; ` +
        later(
          3,
          `printf 'row 129\nrow 130\nso far\nGood Bye.\n' > <HOME>/logs/a.log; rm ${LOG}; kill $pid`,
        ),
    ],
    {
      where: ending,
      after: [],
      normalize: [["\\[pid \\d+", "[pid <N>"]],
    },
  );

for (const [name, ...options] of [
  ["-i without --until", "-i"],
  ["--match-backlog without --until", "--match-backlog"],
  ["--timeout without --until", "--timeout", "5s"],
  ["--fail-on without --until", "--fail-on", "x"],
  ["--count without --until", "--count", "2", "-f"],
  ["--count 0", "--until", "x", "--count", "0"],
  ["--until nothing", "--until", ""],
  ["--fail-on nothing", "--until", "x", "--fail-on="],
])
  add(`tail: ${name}`, ["tail", "{{pid:a}}", ...options], book);

const noted = (state = {}) => world({ agents: [agent("a")], logs: { "a.raw.log": DONE }, state });
const store = `sed 's/"updated_at":[0-9]*/"updated_at":<T>/' <HOME>/.agent-yes/notes.jsonl`;
const note = (name, args, state) =>
  add(`note: ${name}`, ["note", ...args], { ...noted(state), after: [store] });
note("set", ["{{pid:a}}", "fixes", "the", "build"]);
note("set, one argument", ["{{pid:a}}", 'says "hi" 日本']);
note("clear one that is not there", ["{{pid:a}}"]);
note("clear, and keep the others in order", ["{{pid:a}}"], {
  "notes.jsonl": lines(
    { pid: 9, note: "nine", updated_at: 1 },
    { pid: "{{pid:a}}", note: "mine", updated_at: 1 },
    { pid: 5, note: "five", updated_at: 1 },
    { pid: 9, note: "nine again", updated_at: 1 },
  ),
});
for (const [text, handback] of [[5, "JavaScript prints it as it is"], [false], [""]])
  add(`status: the note ${JSON.stringify(text)}`, ["status", "{{pid:a}}"], {
    ...noted({
      "notes.jsonl": lines(
        { pid: "{{pid:a}}", note: "text", updated_at: 1 },
        { pid: "{{pid:a}}", note: text, updated_at: 2 },
      ),
    }),
    normalize: age,
    ...(handback ? { handback } : {}),
  });
// It is left to the JavaScript before anything is written: that writes it once.
const odd = { "notes.jsonl": lines({ pid: "{{pid:a}}", note: "mine" }, { pid: 9, note: 9 }) };
for (const [name, args] of [
  ["tail: beside a note that is not text", ["tail", "{{pid:a}}"]],
  ["note: clear beside one that is not text", ["note", "{{pid:a}}"]],
])
  add(name, args, {
    ...noted(odd),
    after: [store, reads],
    handback: "JavaScript prints it as it is",
  });
add("note: a store that cannot be written", ["note", "{{pid:a}}", "x"], {
  ...noted({ "notes.jsonl/in-the-way": "" }),
  handback: "the error's text is the JavaScript runtime's",
});

// ── watching all of them ─────────────────────────────────────────────────────

/** An agent below the run's own HOME, which is what ends the watch of this run only. */
const atHome = (name, more = {}) => agent(name, { cwd: `<HOME>/work/${name}`, ...more });
const registers = (doc) => `printf '%s\\n' '${line(doc)}' >> <HOME>/.agent-yes/pids.jsonl`;
const watches = (name, args, during, more = {}) =>
  add(`ls --watch: ${name}`, ["ls", ...args, "--cwd", "<HOME>"], {
    ...world({
      agents: [atHome("a"), atHome("b", { started_at: "{{ms:-9600}}" })],
      logs: { "a.raw.log": SPINNER, "b.raw.log": DONE },
      at: { "a.raw.log": ACTIVE },
    }),
    normalize: [['"ts":\\d{13}(?!\\d)', '"ts":<T>']],
    ...more,
    setup: [
      `${TOUCH} <HOME>/logs/a.raw.log {{s:${ACTIVE}}} <HOME>/logs/b.raw.log {{s:-9000}}`,
      ...during,
      later(9, "pkill -INT -f '[l]s .*--cwd <HOME>'"),
    ],
  });
watches(
  "a question, an agent that joins, and one that ends",
  ["--watch"],
  [
    later(3, asks),
    later(5, registers(atHome("c", { cli: "codex", log_file: null, fifo_file: null }))),
    later(7, registers(atHome("b", { status: "exited", exit_code: 0 }))),
  ],
);
watches(
  "with those that have ended",
  ["-w", "--all", "--interval", "1"],
  [later(4, registers(atHome("b", { status: "exited", exit_code: 0 })))],
);
watches(
  "one that writes again",
  ["--watch"],
  [later(4, `printf '\\r\\nmore\\r\\n' >> <HOME>/logs/b.raw.log`)],
);
watches("nobody yet", ["codex", "--watch"], [later(4, registers(atHome("c", { cli: "codex" })))]);
watches(
  "a Codex login",
  ["--watch"],
  [later(4, registers(atHome("c", { cli: "codex", codex_profile: "work" })))],
);
// Only the sampled working directory is in scope. Once the agent leaves, the
// next log write must report it gone, even though the registry did not change.
const moved = line({ workdir: "<CWD>", at: 2345, agent_id: agent("a").agent_id });
watches(
  "a sampled working directory leaves the filter",
  ["--watch"],
  [later(4, `printf '%s\\n' '${moved}' > <HOME>/.agent-yes/workdir/{{pid:a}}.json && ${asks}`)],
  { files: { ...observed.files, "../home/logs/b.raw.log": "" } },
);
// A later unsupported record must never cause a replay of a large baseline.
const muchHistory =
  "const rows = Array.from({ length: 120 }, (_, i) => JSON.stringify({" +
  "pid: 5000000 + i, cli: 'claude', cwd: process.argv[1] + '/project'.repeat(120), " +
  "status: 'exited', started_at: 1700000000000 + i }) + String.fromCharCode(10));" +
  "require('fs').appendFileSync(process.argv[1] + '/.agent-yes/pids.jsonl', rows.join(''))";
watches(
  "the growing list no longer fits in the handover",
  ["--watch", "--all"],
  [
    later(3, `node -e "${muchHistory}" <HOME>`),
    later(6, registers(atHome("c", { cli: 5, log_file: null, fifo_file: null }))),
  ],
);
watches(
  "a stream session",
  ["--watch"],
  [
    later(
      4,
      `printf '%s\\n' '${line({ type: "needs_permission", reqId: "r", tool: "Bash", input: { command: "ls" }, options: [] })}' >> <HOME>/logs/a.events.jsonl`,
    ),
  ],
  {
    files: {
      [`${STATE}/pids.jsonl`]: lines(atHome("a", { mode: "stream" })),
      "../home/logs/a.raw.log": "you: hi\n",
      "../home/logs/b.raw.log": "",
      "../home/logs/a.events.jsonl": lines({ type: "user", text: "hi" }),
    },
  },
);
// From there on the JavaScript goes on, and says nothing twice.
watches(
  "an agent that only the JavaScript can read",
  ["--watch"],
  [later(4, registers(atHome("c", { cli: 5, log_file: null, fifo_file: null })))],
);
watches("the rest of one that another ay began", ["--watch"], [], {
  env: { AGENT_YES_WAITED: '{"agents":[]}' },
  handback: "only the JavaScript goes on with one",
});
add("ls --watch --idle-over", ["ls", "--watch", "--idle-over", "1h"]);

// ── what became of those it started ──────────────────────────────────────────

const edge = (seq, more = {}) => ({
  seq,
  ts: `{{ms:${seq - 4000}}}`,
  host: "box",
  parent_pid: "{{pid:a}}",
  parent_started_at: agent("a").started_at,
  child_pid: 500 + seq,
  cli: "codex",
  cwd: `/srv/demo/${seq}`,
  edge: "idle",
  prev_state: "active",
  state: "idle",
  question: null,
  ...more,
});
const asked = { edge: "needs_input", state: "needs_input", question: "Proceed?" };
const edges = [
  edge(1, { ...asked, tail: "1. Yes\n2. No", git_head: "0123abc" }),
  edge(2, { parent_started_at: "{{ms:-19000}}" }),
  edge(3, { tail: "", git_head: null, later: { 2: 1, b: [], 1: "é" } }),
  "",
  edge(4, { edge: "started" }),
  "[1]\nnull\nnot JSON",
  edge(5, { edge: "exited", state: "stopped", child_wrapper_pid: 2, tail: "Done ✅\n" }),
  edge(6, { question: 7 }),
];
const HALF_AN_EDGE = '{"seq":7,"ts":1,"host":"box"';
const NOTIFY = "<HOME>/.agent-yes/notify";
const ON_HOST = "$(uname -n | tr -c 'A-Za-z0-9._\\n-' _)"; // which the cases cannot know
const INBOX = `${NOTIFY}/inbox/here/{{pid:a}}.ndjson`;
/** Agent a's inbox, and how far its reader is with it. */
const inboxWith = (docs, { read, agents = [agent("a"), agent("b")], state = {} } = {}) => ({
  ...world({ agents, state: { "notify/a": lines(...docs) + HALF_AN_EDGE, ...state } }),
  setup: [
    `mkdir -p ${NOTIFY}/inbox/${ON_HOST} ${NOTIFY}/cursors/${ON_HOST}/{{pid:a}}`,
    `ln -s ${ON_HOST} ${NOTIFY}/inbox/here && mv ${NOTIFY}/a ${INBOX}`,
    ...(read ? [`echo '${read}' > ${NOTIFY}/cursors/${ON_HOST}/{{pid:a}}/parent.json`] : []),
  ],
  after: [`cd ${NOTIFY}/cursors/*/{{pid:a}} && tail -n 5 *.json /dev/null; ls ${NOTIFY}`],
});
const ofA = ["--parent", "{{pid:a}}"];
for (const [name, args, where = inboxWith(edges), more = {}] of [
  ["all", ["read", ...ofA]],
  ["as JSON", ["read", ...ofA, "--json"]],
  ["after one", ["read", ...ofA, "--since", "1"]],
  ["after none", ["read", "--since=0", ...ofA]],
  ["since a time", ["read", ...ofA, "--since-ts", "{{ms:-3997}}"]],
  ["the new ones", ["read", ...ofA, "--unread"], inboxWith(edges, { read: '{"seq":3}' })],
  [
    "a cursor that says nothing",
    ["read", ...ofA, "--unread"],
    inboxWith(edges, { read: '{"seq":"3"}' }),
  ],
  [
    "and remember it",
    ["read", ...ofA, "--unread", "--ack"],
    inboxWith(edges, { read: '{"seq":1}' }),
  ],
  ["never back", ["read", ...ofA, "--ack"], inboxWith(edges, { read: '{"seq":9}' })],
  ["for another reader", ["read", ...ofA, "--unread", "--ack", "--consumer", "../é x"]],
  [
    "with nothing new",
    ["read", ...ofA, "--unread", "--ack"],
    inboxWith(edges, { read: '{"seq":5}' }),
  ],
  ["of nobody's inbox", ["read", "--parent", "{{pid:b}}"]],
  ["an agent its own", ["read"], inboxWith(edges), { env: { AGENT_YES_PID: "{{pid:a}}" } }],
  ["outside an agent", ["read"]],
  ["outside an agent, as it is told", ["read"], inboxWith(edges), { env: { AGENT_YES_PID: "0" } }],
  ["of an agent that is gone", ["read", "--parent", "1"]],
  ["of a pid that is none", ["read", "--parent", "4294967296"]],
  [
    "of an agent known by its wrapper",
    ["read", "--parent", "{{pid:a}}"],
    inboxWith(edges, { agents: [agent("b", { wrapper_pid: "{{pid:a}}" })] }),
  ],
  [
    "of two agents with one pid",
    ["read", "--parent", "{{pid:a}}"],
    inboxWith(edges, { agents: [agent("a"), agent("b", { wrapper_pid: "{{pid:a}}" })] }),
  ],
  [
    "of an ended agent",
    ["read", ...ofA, "--postmortem"],
    inboxWith([edges[0], edges[2]], { agents: [] }),
  ],
  [
    "of which of two ended agents",
    ["read", ...ofA, "--postmortem"],
    inboxWith(edges, { agents: [] }),
  ],
  [
    "of the first of two ended agents",
    ["read", ...ofA, "--postmortem", "--started-at", "{{ms:-19000}}"],
    inboxWith(edges, { agents: [] }),
  ],
  [
    "of nobody in particular",
    ["read", ...ofA, "--postmortem"],
    inboxWith([edge(1, { parent_started_at: undefined })], { agents: [] }),
  ],
  [
    "a text that is not one",
    ["read", ...ofA],
    inboxWith([edge(1, { tail: 5 })]),
    { handback: "it throws" },
  ],
  [
    "half a character",
    ["read", ...ofA],
    inboxWith(['{"seq":1,"tail":"\\ud83d"}', edge(2)]),
    { handback: "only JavaScript has such a text" },
  ],
  ["cursor get", ["cursor", "get", ...ofA], inboxWith(edges, { read: '{"seq":3.5}' })],
  ["cursor get, of a new reader", ["cursor", "get", ...ofA]],
  ["cursor set", ["cursor", "set", "4", ...ofA], inboxWith(edges, { read: '{"seq":9}' })],
  ["cursor set, for another reader", ["cursor", "set", ...ofA, "4", "--consumer=x"]],
  ["cursor set, to nothing", ["cursor", "set", ...ofA]],
  ["cursor", ["cursor", ...ofA], inboxWith(edges), { env: { AGENT_YES_PID: "{{pid:a}}" } }],
  ["cursor, outside an agent", ["cursor"]],
  ["watch after its end", ["watch", ...ofA, "--postmortem"]],
  ["no verb", []],
  ["an unknown verb", ["reed", ...ofA]],
  ["help", ["help"]],
  ["read --help", ["read", "--help"]],
  ["-h", ["-h"]],
])
  add(`notify: ${name}`, ["notify", ...args], { ...where, ...more });

// The watch of this run only, and what it leaves.
const watchesInbox = (name, args, where, during, more = {}) =>
  add(`notify watch: ${name}`, ["notify", "watch", ...ofA, ...args], {
    ...where,
    normalize: [['"(ts|watch_pid)":\\d+', '"$1":<N>']],
    ...more,
    setup: [
      ...where.setup,
      ...during,
      later(8, `cat ${NOTIFY}/watchers/{{pid:a}}.json > ${NOTIFY}/beat`),
      later(9, "pkill -INT -f '[n]otify watch --parent {{pid:a}}'"),
    ],
    after: [`cat ${NOTIFY}/beat; ls ${NOTIFY}/watchers`, ...where.after],
  });
const tells = (...docs) =>
  `printf '%s\\n' ${docs.map((doc) => `'${typeof doc === "string" ? doc : line(doc)}'`).join(" ")} >> ${INBOX}`;
const NO_DAEMON = "--no-ensure-daemon";
const whole = (docs, more) => {
  const where = inboxWith(docs, more);
  return { ...where, setup: [...where.setup, `echo >> ${INBOX}`] };
};
watchesInbox("what is new", [NO_DAEMON], whole(edges), [
  later(3, tells(edge(8, { ...asked, tail: "one\ntwo" }))),
  later(5, tells(edge(9, { parent_started_at: 5 }), edge(10))),
]);
watchesInbox(
  "from where its reader was, which it remembers",
  ["--unread", "--ack", "--json", NO_DAEMON, "--interval", "1"],
  whole(edges, { read: '{"seq":1}' }),
  [later(3, tells(edge(8)))],
);
watchesInbox("from a number on", ["--since", "3", NO_DAEMON, "--interval=0"], whole(edges), []);
watchesInbox("since a time", ["--since", "0", "--since-ts", "2500", NO_DAEMON], whole([]), [
  later(3, tells(edge(1, { ts: 1000 }), edge(2, { ts: 2500 }))),
  later(5, tells(edge(3, { ts: 2499 }), edge(4, { ts: 4000 }))),
]);
watchesInbox(
  "the new ones, whatever the time",
  ["--unread", "--since-ts", "2500", NO_DAEMON],
  whole([]),
  [later(3, tells(edge(1, { ts: 1000 })))],
);
watchesInbox("an inbox to come", [NO_DAEMON], whole([]), [`rm ${INBOX}`, later(4, tells(edge(1)))]);
// From there on the JavaScript goes on, and says nothing twice.
watchesInbox(
  "a text that only JavaScript has",
  ["--since", "0", NO_DAEMON, "--ack"],
  whole(edges),
  [
    later(4, tells(line(edge(8, { tail: "half X" })).replace("X", "\\ud83d"))),
    later(6, tells(edge(9))),
  ],
);
const daemon = (more = {}) => ({
  "notify/notifyd.lock/owner.json": line({
    pid: "{{pid:b}}",
    started_at: 5,
    ts: "{{ms:3600}}",
    token: "t",
    os_start: null,
    ...more,
  }),
});
watchesInbox("with its daemon", ["--since", "4"], whole(edges, { state: daemon() }), []);
const OWNER = `${NOTIFY}/notifyd.lock/owner.json`;
// When it started, as ts/procStartTime.ts tells it on Linux and on macOS.
const OF_B = `$(cut -d ' ' -f 22 /proc/{{pid:b}}/stat 2>/dev/null || ps -o lstart= -p {{pid:b}} | sed 's/^ *//; s/ *$//')`;
for (const [name, args, state, setup = []] of [
  ["none", ["status"], {}],
  ["", [], daemon()],
  ["one that is silent", ["status"], daemon({ ts: "{{ms:-40}}" })],
  ["one that is gone", ["status"], daemon({ pid: GONE[0] })],
  ["another program with its pid", ["status"], daemon({ os_start: "1" })],
  [
    "one that is known by its start",
    ["status"],
    daemon({ os_start: "X" }),
    [`sed "s/X/${OF_B}/" ${OWNER} > ${OWNER}.new`, `mv ${OWNER}.new ${OWNER}`],
  ],
  ["one that never said when", ["status"], daemon({ started_at: undefined })],
  ["what is not JSON", ["status"], { "notify/notifyd.lock/owner.json": "{" }],
  ["start, with one there", ["start"], daemon()],
  ["stop", ["stop"], daemon()],
  ["stop, without one", ["stop"], {}],
  ["stop, one without a token", ["stop"], daemon({ token: null })],
  ["an unknown verb", ["restart"], daemon()],
])
  add(`notifyd: ${name || "no verb"}`, ["notifyd", ...args], {
    ...world({ agents: [agent("a"), agent("b")], state }),
    ...(setup.length ? { setup } : {}),
    after: [`ls <HOME>/.agent-yes/notify 2>/dev/null`],
  });

// ── msgs ─────────────────────────────────────────────────────────────────────

const party = (name) => ({
  pid: `{{pid:${name}}}`,
  cli: "claude",
  cwd: `<CWD>`,
  agent_id: agent(name).agent_id,
});
const mail = {
  files: {
    [`${STATE}/pids.jsonl`]: lines(agent("a", { cwd: "<CWD>" }), agent("b", { cwd: "<CWD>" })),
    ".agent-yes/inbox.jsonl": lines({
      at: 1700000000000,
      from: party("b"),
      to: party("a"),
      body: "please review\nthe change",
      wrapped: true,
    }),
    ".agent-yes/outbox.jsonl": lines({
      at: 1700000060000,
      from: party("a"),
      origin: "shell",
      to: party("b"),
      kind: "key",
      body: "enter",
      confirmed: false,
      wrapped: false,
    }),
  },
};
add("msgs: nothing", ["msgs"]);
add("msgs: both ways", ["msgs", "{{pid:a}}"], mail);
add("msgs --json", ["msgs", "{{pid:a}}", "--json"], mail);
for (const options of ["--in", "--out", "--in --out", "-n 1", "-n1", "-n 0", "--in --out --json"])
  add(`msgs ${options}`, ["msgs", "{{pid:a}}", ...options.split(" ")], mail);
add("msgs: no such agent", ["msgs", "zzzzzzzz"], fleet);
add("msgs: one of several", ["msgs", "claude"], mail);
add("msgs --latest", ["msgs", "claude", "--latest"], mail);
add("msgs: the one of a directory", ["msgs", "claude", "--cwd=b"], {
  files: {
    [`${STATE}/pids.jsonl`]: lines(agent("a", { cwd: "<CWD>" }), agent("b", { cwd: "<CWD>/b" })),
    "b/.agent-yes/inbox.jsonl": mail.files[".agent-yes/outbox.jsonl"],
  },
});
add("msgs: an agent that has ended", ["msgs", String(GONE[0])], fleet);
add("msgs --all: an agent that has ended", ["msgs", String(GONE[0]), "--all"], fleet);
add("msgs: of the agent that asks", ["msgs"], { ...mail, env: { AGENT_YES_PID: "{{pid:a}}" } });

/** Of agent `a`, which got these. */
const got = (...messages) => ({
  files: {
    ...mail.files,
    ".agent-yes/outbox.jsonl": "",
    ".agent-yes/inbox.jsonl": lines(
      ...messages.map((it, at) => ({ at: 1700000000000 + at, to: party("a"), body: "hi", ...it })),
    ),
  },
});
const { agent_id: _, ...unnamed } = party("a");
const LETTERS = {
  "who sent them": got(
    ...["shell", "wire", "visitor", "wrapper", undefined].map((origin) => ({ from: null, origin })),
    ...["env", "ancestry", "env-uncorroborated", "env-unverified"].map((from_via) => ({
      from: party("b"),
      from_via,
    })),
    { from: null, kind: "auto-retry" },
    { from: null, kind: "key", origin: "shell" },
    {
      from: null,
      origin: "wire",
      sender_observed: { user: "alice", host: "alpha", cwd: "/repo/alpha", pid: 1111 },
    },
    {},
    { from: { pid: 1111, cli: "a-cli-with-a-very-long-name", cwd: "/repo/alpha" } },
  ),
  "what became of them": got(
    { from: null, submission: "queued", confirmed: false },
    { from: null, submission: "submitted", confirmed: false, remote: "far" },
    { from: null, submission: "retired", confirmed: true, remote: "" },
    { from: null, confirmed: null, kind: "select", queuedAt: 1700000000000, code: "esc" },
  ),
  "what they say": got(
    { from: null, body: " \n two  lines\r\n\n and\ta\u00a0tab \ufeff" },
    { from: null, body: "" },
    { from: null, body: "x".repeat(100) },
    { from: null, body: "x".repeat(101) },
    { from: null, body: "x".repeat(98) + "👍👍" },
    { from: null, body: "\u001b[31mred\u001b[0m \u0000 \u009b2Jit \u007f" },
    { from: { cli: "\u001b]0;a title\u0007", pid: 1111 }, remote: "\u001b[2Jfar" },
    { from: null, body: "\u009b".repeat(99) + "after all of these" },
  ),
  "when they came": got(
    ...[1700000000000, 1699963200000, 1700006400000, 0, -1, 1700000000000.9, 9e15, 1].map((at) => ({
      at,
      from: null,
    })),
  ),
  "whom they are for": got(
    { from: null, to: { ...party("a"), pid: 1111 }, body: "the same agent, started again" },
    { from: null, to: { ...party("a"), agent_id: "ffffffffffff" }, body: "another one" },
    { from: null, to: unnamed, body: "one without an id" },
    { from: null, to: { ...unnamed, agent_id: "" }, body: "one with an empty id" },
    { from: null, to: party("b"), body: "another one" },
    { from: null, to: null, body: "nobody" },
    { from: null, to: "a", body: "nobody" },
  ),
};
LETTERS["more than fifty"] = got(...Array.from({ length: 53 }, (_, at) => ({ body: `no. ${at}` })));
const atOnce = got({ from: party("b"), body: "got" });
atOnce.files[".agent-yes/outbox.jsonl"] = lines({
  at: 1700000000000,
  from: party("a"),
  to: party("b"),
  body: "sent",
});
LETTERS["sent and got at the same time"] = atOnce;
const nameless = got({ body: "for its pid" }, { to: unnamed, body: "without an id" });
nameless.files[`${STATE}/pids.jsonl`] = lines(
  agent("a", { cwd: "<CWD>", agent_id: undefined }),
  agent("b", { cwd: "<CWD>" }),
);
LETTERS["for an agent without an id"] = nameless;
for (const [name, letters] of Object.entries(LETTERS)) {
  add(`msgs: ${name}`, ["msgs", "{{pid:a}}"], { ...letters, env: { TZ: "UTC" } });
  add(`msgs --json: ${name}`, ["msgs", "{{pid:a}}", "--json"], letters);
}
add("msgs: in another time zone", ["msgs", "{{pid:a}}"], {
  ...LETTERS["when they came"],
  env: { TZ: "Asia/Tokyo" },
});
add("msgs: of a person", ["msgs"], {
  files: {
    ...fleet.files,
    ".agent-yes/outbox.jsonl": lines(
      { at: 1, from: null, to: party("a"), body: "by a person" },
      { at: 2, from: party("b"), to: party("a"), body: "by an agent" },
      { at: 3, to: party("a"), body: "by nobody knows whom" },
      { at: 4, from: null, body: "to nobody knows whom" },
    ),
    ".agent-yes/inbox.jsonl": lines({ at: 5, from: null, to: null, body: "to nobody" }),
  },
});
add("msgs: a broken log", ["msgs", "{{pid:a}}"], {
  files: {
    ...mail.files,
    ".agent-yes/inbox.jsonl": [
      "\ufeff" + JSON.stringify({ at: 1, from: null, to: party("a"), body: "the first" }),
      '{"at":2,"from":null,"to":',
      "[1]",
      "7",
      "null",
      "",
      JSON.stringify({ at: "3", from: null, to: party("a"), body: "a time that is text" }),
      JSON.stringify({ from: null, to: party("a"), body: "no time" }),
      JSON.stringify({ at: 5, from: null, body: "to nobody" }),
      "  " + JSON.stringify({ at: 6, from: null, to: party("a"), body: "the last" }) + " \r",
    ].join("\n"),
  },
});
for (const [name, args, more] of [
  ["half a message", ["-n", "1.5"]],
  ["two numbers", ["-n", "1", "-n", "2"]],
  ["an unknown option", ["--no-such"]],
  ["a message that is no text", [], got({ from: null, body: 7 })],
  ["a log that only the JavaScript can read", [], got({ from: null, body: "\ud800" })],
])
  add(`msgs: ${name}`, ["msgs", "{{pid:a}}", ...args], {
    ...mail,
    ...more,
    handback: "it knows what to do with it",
  });

// ── the errors of the commands that act ──────────────────────────────────────

const more = { send: ["hello"], key: ["enter"], select: ["1"] };
for (const command of ["key", "submit", "stop", "exit", "restart", "kill", "send", "select"])
  for (const [name, [args, where]] of Object.entries(unresolved)) {
    const text = more[command] ?? [];
    const help = command === "select" && !args.length && { handback: "it says how select is used" };
    add(`${command}: ${name}`, [command, ...args, ...(args.length ? text : [])], {
      ...where,
      ...help,
    });
  }
add("key: an unknown key", ["key", "{{pid:a}}", "nosuchkey"], fleet);
add("key: no key", ["key", "{{pid:a}}"], fleet);
add("stop: an unknown method", ["stop", "{{pid:a}}", "--method=no"], fleet);
add("stop: a pid with a fraction", ["stop", `${GONE[0]}.0`, "--all"], {
  ...fleet,
  handback: "a number to yargs",
});
add("kill: not a pid", ["kill", "abc"], fleet);
add("kill: an unknown option", ["kill", "{{pid:a}}", "--no-such"], {
  ...fleet,
  handback: "yargs prints its usage with the error",
});
add("kill: an exited agent", ["kill", String(GONE[0])], fleet);
add("send: no text", ["send", "{{pid:a}}"], fleet);
add("send: --stdin and a text", ["send", "{{pid:a}}", "x", "--stdin"], { ...fleet, stdin: "" });
add("send: --lines without --stdin", ["send", "{{pid:a}}", "x", "--lines"], fleet);
add("send: an exited agent", ["send", String(GONE[0]), "x"], fleet);

// ── select ───────────────────────────────────────────────────────────────────

// What an agent was sent, read out of the pipe that it holds open.
const typed = (name) =>
  "node -e \"const fs = require('fs'), { O_RDONLY, O_NONBLOCK } = fs.constants, sent = Buffer.alloc(4096);" +
  ` try { const n = fs.readSync(fs.openSync('{{fifo:${name}}}', O_RDONLY | O_NONBLOCK), sent);` +
  " console.log(JSON.stringify(sent.toString('latin1', 0, n))) } catch (error) { console.log(error.code) }\"";
// And what the log of the messages says about it, in whatever order.
const logged =
  "node -e \"try { const { at, sender_observed: by, ...rest } = JSON.parse(require('fs').readFileSync('.agent-yes/inbox.jsonl', 'utf8'));" +
  ' console.log(typeof at, Object.keys(by).sort(), JSON.stringify(Object.entries(rest).sort())) } catch (error) { console.log(error.code) }"';
const inMenu = (log, more = {}, state = {}) => ({
  ...world({
    agents: [agent("a", { cwd: "<CWD>", ...more }), agent("b", { cwd: "<CWD>/b" })],
    logs: { "a.raw.log": log, "b.raw.log": MENU },
    state,
  }),
  after: [typed("a"), typed("b"), logged],
});
const select = (name, log, args, { more, state, ...where } = {}) => {
  const whom = Number(args[0]) >= 0 ? ["{{pid:a}}"] : [];
  add(`select: ${name}`, ["select", ...whom, ...args], { ...inMenu(log, more, state), ...where });
};
const three = (at, rows = ["Yes", "No, ask again", "Cancel"]) =>
  rows.map((row, i) => `${at === i + 1 ? "❯" : " "} ${i + 1}. ${row}`);
const framed = (...rows) =>
  crlf(`╭${"─".repeat(40)}╮`, ...rows.map((row) => `│ ${row.padEnd(38)} │`), `╰${"─".repeat(40)}╯`);
select("the option that the cursor is on", MENU, ["1"]);
select("one below", MENU, ["2"]);
select("one above", crlf("Proceed?", ...three(2)), ["1"]);
select("two below", crlf("Proceed?", ...three(1)), ["3", "--pace", "0"]);
select("in a frame", framed("Proceed?", ...three(1)), ["3"]);
select("with bullets", framed("Apply?", "❯ 1. Yes", "● 2. Always", "● 3. No"), ["2"]);
select("one that is not offered", MENU, ["3"]);
select("a size is no option", crlf("Clean up?", "❯ 1. Delete 3.5GB", "  2. Keep"), ["3"]);
select("one far from the cursor", crlf("  1. a", ...Array(12).fill("  …"), "❯ 2. b"), ["1"]);
select("no menu", DONE, ["1"]);
select("no menu, it works", MENU + SPINNER, ["1"]);
select("a question without numbers", crlf("Trust it?", "❯ No, exit", "  Yes, I trust it"), ["1"]);
select("on a screen of its own", FULLSCREEN, ["2"]);
select("codex", crlf("Which?", "  1. main", "› 2. develop"), ["1"], { more: { cli: "codex" } });
select("a CLI without menus", MENU, ["2"], { more: { cli: "somecli" } });
select("no log", MENU, ["2"], { more: { log_file: null } });
select("its log is gone", MENU, ["2"], { more: { log_file: "<HOME>/logs/gone.raw.log" } });
select("no FIFO", MENU, ["2"], { more: { fifo_file: undefined } });
for (const [name, fifo_file] of [
  ["nobody reads its input", "{{fifo:none}}"],
  ["its FIFO is gone", "{{fifo:gone}}"],
])
  select(name, MENU, ["2"], { more: { fifo_file }, handback: "it says why" });
select("the most recent of several", MENU, ["claude", "2", "--latest"], {
  more: { started_at: "{{ms:-9600}}" },
});
select("the one of a directory", MENU, ["claude", "2", "--cwd=b"]);
add("select: an exited agent", ["select", String(GONE[0]), "1"], fleet);
add("select: the name of a remote", ["select", "far", "1"], {
  ...remotes,
  handback: "it asks other machines",
});
add("select --all: an exited agent", ["select", String(GONE[0]), "1", "--all"], {
  ...fleet,
  handback: "nobody reads its input",
});
select("with --all, one of two has ended", MENU, ["claude", "2", "--all"], {
  more: { pid: GONE[0], status: "exited", exit_code: 0 },
});
for (const [name, ...args] of [
  ["no number"],
  ["the option 0", "0"],
  ["a word for the number", "two"],
  ["a number in another way", "0b10"],
  ["an unknown option", "2", "--no-such"],
])
  select(name, MENU, ["{{pid:a}}", ...args], { handback: "it says what is wrong, or reads it" });

/** By the agent `name`, which read what is to be answered so many seconds after the start. */
const by = (name, read) => ({
  env: { AGENT_YES_PID: `{{pid:${name}}}` },
  state: read && {
    "reads.jsonl": lines({
      by: `agent:{{pid:${name}}}`,
      target: "{{pid:a}}",
      at: `{{ms:${read}}}`,
    }),
  },
});
select("by an agent that has read it", MENU, ["2"], by("b", 3600));
select("by an agent that read it long ago", MENU, ["2"], {
  ...by("b", -3600),
  normalize: [["last read \\d{4}s ago", "last read <N>s ago"]],
});
select("by an agent that never read it", MENU, ["2"], by("b"));
select("by an agent that never read it, with --force", MENU, ["2", "--force"], by("b"));
select("by an agent that never read it, as its environment says", MENU, ["2"], {
  ...by("b"),
  env: { ...by("b").env, AGENT_YES_FORCE_SEND: "1" },
});
select("by an agent itself", MENU, ["1"], by("a", 3600));
const shell = line(agent("c", { cli: "bash", cwd: "<CWD>/c" }));
const inShell = {
  ...by("c"),
  setup: [...inMenu(MENU).setup, `echo '${shell}' >> <HOME>/.agent-yes/pids.jsonl`],
};
select("in a shell that ay runs", MENU, ["2"], inShell);
select("by somebody at a terminal", MENU, ["2"], { tty: "stdout" });
add("whoami: in a shell that ay runs", ["whoami"], { ...inMenu(MENU), ...inShell });
select("by an agent that works in a linked work tree", MENU, ["2"], {
  ...by("b", 3600),
  setup: [
    ...inMenu(MENU).setup,
    "git init -q && git -c user.name=a -c user.email=a@example.com commit -q --allow-empty -m x",
    "git worktree add -q b",
  ],
});
/** With more agents in the registry. */
const besides = (...records) => ({
  setup: [
    ...inMenu(MENU).setup,
    ...records.map(
      (it) => `echo '{"cli":"claude","status":"active",${it}}' >> <HOME>/.agent-yes/pids.jsonl`,
    ),
  ],
});
/** Those have the pid of the process which starts the command, since then. */
const parent = (...times) => {
  const its = `"pid":'$PPID',"wrapper_pid":4242,"cwd":"<CWD>/c"`;
  return besides(...times.map((time) => `${its},"started_at":${time}`));
};
select("by the agent that started it", MENU, ["2"], parent("{{ms:0}}"));
select("by the agent that started it, with --force", MENU, ["2", "--force"], parent("{{ms:0}}"));
select("by the agent that started it, as it says", MENU, ["2", "--force"], {
  ...parent("{{ms:0}}"),
  env: { AGENT_YES_PID: "4242" },
});
select("by a person whose shell has the pid of an old agent", MENU, ["2"], parent("{{ms:-9600}}"));
select(
  "by an agent that has the pid of an old one",
  MENU,
  ["2"],
  parent("{{ms:-9600}}", "{{ms:0}}"),
);
// What the registry says of the old one was written again since.
select("by an agent whose CLI was started again", MENU, ["2"], {
  ...besides(
    ...[4243, 4244, 4243].map(
      (pid) => `"pid":${pid},"wrapper_pid":4242,"cwd":"<CWD>/c","started_at":{{ms:${pid - 9600}}}`,
    ),
  ),
  env: { AGENT_YES_PID: "4242" },
  state: { "reads.jsonl": lines({ by: "agent:4244", target: "{{pid:a}}", at: "{{ms:3600}}" }) },
});
select("by an agent of the directory above", MENU, ["2", "--force"], {
  ...besides('"pid":{{pid:c}},"cwd":"<CWD>/..","started_at":{{ms:0}}'),
  env: { AGENT_YES_PID: "{{pid:c}}" },
});

// Somebody else is writing, for two seconds.
const LOCK = "<HOME>/.agent-yes/locks/ipc-{{pid:a}}.lock";
select("another one is writing", MENU, ["2"], {
  setup: [
    ...inMenu(MENU).setup,
    `mkdir -p ${LOCK}`,
    later(2, `printf theirs > {{fifo:a}}; rmdir ${LOCK}`),
  ],
});

// It takes what is typed, up to Enter, and goes on. `pauses` of over a second are told.
const takes = (pauses = false) =>
  "{ node -e \"let sent = '', last = Infinity, pauses = 0; setTimeout(process.exit, 30000, 1);" +
  " require('fs').createReadStream('{{fifo:a}}').on('data', (keys) => { sent += keys;" +
  " if (Date.now() - last > 1000) pauses++; last = Date.now(); if (last && !sent.endsWith(String.fromCharCode(13))) return;" +
  ` require('fs').writeFileSync('sent', JSON.stringify(${pauses ? "[sent, pauses]" : "sent"})); process.exit() })"` +
  ` && ${prints(csi("2J", "H") + DONE)}; } >/dev/null 2>&1 &`;
const goesOn = (pauses) => {
  const { setup } = inMenu(MENU);
  return { setup: [...setup, takes(pauses)], after: ["cat sent", logged] };
};
select("--wait: it goes on asking", MENU, ["2", "--wait", "--timeout", "1"]);
select("--wait: no time", MENU, ["2", "--wait", "--timeout=0"]);
select("--wait: until it goes on", MENU, ["2", "--wait"], goesOn());
select("--wait --pace: slowly", MENU, ["2", "--wait", "--pace", "3000"], goesOn(true));
select("--wait: a note that is no text", MENU, ["2", "--wait", "--timeout=1"], {
  state: { "notes.jsonl": `{"pid":{{pid:a}},"note":5}\n` },
  handback: "it prints such a note",
});

// ── ay help ──────────────────────────────────────────────────────────────────

for (const args of [["help"], ["--help"], ["-h"], [], ["help", "send"]])
  add(`ay ${args.join(" ")}`.trim(), args);
add("ay help: in an agent", ["help"], {
  ...fleet,
  env: { AGENT_YES_PID: "{{pid:a}}" },
  handback: "a section about that agent comes first",
});

// ── hist ─────────────────────────────────────────────────────────────────────

const at = (day, time) => `2024-0${day}T${time}.000Z`;
const said = (role, content, timestamp, more = {}) => ({
  type: role,
  message: { role, content },
  timestamp,
  ...more,
});
const blocks = [
  { type: "thinking", thinking: "hm" },
  { type: "text", text: " Two files.\n" },
  { type: "tool_use", name: "Bash", input: { command: "ls" } },
  { type: "tool_use" },
  { type: "text", text: "Done." },
];
const talk = [
  { type: "summary", summary: "not a turn" },
  said("user", "  fix the bug  ", at("3-01", "23:30:00")),
  said("assistant", blocks, at("3-01", "23:30:05")),
  said("user", [{ type: "tool_result", content: "alpha\nbeta" }], at("3-01", "23:30:06")),
  said("assistant", "found by a helper", at("3-01", "23:30:07"), { isSidechain: true }),
  "{ half a record",
  "[1,2]",
  said("user", `日本語 and 😀\n\n${"a long line\n".repeat(80)}`, at("3-02", "00:10:00")),
  said("assistant", `${"x".repeat(599)}😀 cut in the middle`, at("3-02", "00:10:00")),
  said("assistant", "no time"),
];
const rollout = (cwd, ...events) => [
  { type: "session_meta", timestamp: at("3-02", "08:00:00"), payload: { cwd } },
  ...events.map(([type, message, time]) => ({
    type: "event_msg",
    timestamp: time,
    payload: { type, message },
  })),
  { type: "response_item", payload: { type: "message", role: "user" } },
];
const CLAUDE = "../home/.claude/projects";
const CODEX = "../home/.codex/sessions/2024/03/02";
const ID = "0a1b2c3d-1111-4222-8333-444455556666";
const talks = {
  [`${CLAUDE}/-repo-alpha/${ID}.jsonl`]: [lines(...talk) + '{"type":"user","message":{"cont', 100],
  [`${CLAUDE}/-repo-alpha/${ID}/subagents/agent-a1.jsonl`]: [
    lines(said("user", "a helper's own", at("3-02", "00:20:00"))),
    300,
  ],
  [`${CLAUDE}/-repo-alpha/empty.jsonl`]: ["", 50],
  [`${CLAUDE}/-repo-alpha/notes.txt`]: ["no transcript\n", 50],
  [`${CLAUDE}/-repo-beta/ffffffff-1111-4222-8333-444455556666.jsonl`]: [
    lines(said("user", "about beta", at("3-02", "09:00:00"))),
    400,
  ],
  [`${CODEX}/rollout-2024-03-02T08-00-00-aaaa.jsonl`]: [
    lines(
      ...rollout(
        "/repo/alpha",
        ["user_message", " what is new?\n", at("3-02", "00:10:00")],
        ["token_count", "", at("3-02", "08:00:01")],
        ["agent_message", "Nothing.", at("3-02", "08:00:02")],
      ),
    ),
    200,
  ],
  [`${CODEX}/rollout-2024-03-02T09-00-00-bbbb.jsonl`]: [
    lines(...rollout("/repo/beta", ["user_message", "beta again", at("3-02", "09:00:01")])),
    150,
  ],
  [`${CODEX}/history.jsonl`]: [lines(...rollout("/repo/alpha", ["user_message", "no"])), 10],
};
/** Transcripts, each with its age in seconds. */
const told = (files, more = {}) => {
  const ages = Object.entries(files).flatMap(([name, [, ago]]) => [
    name.replace("../home", "<HOME>"),
    `{{s:-${ago}}}`,
  ]);
  return {
    files: Object.fromEntries(Object.entries(files).map(([name, [text]]) => [name, text])),
    setup: [`${TOUCH} ${ages.join(" ")}`],
    env: { TZ: "Asia/Tokyo" },
    ...more,
  };
};
const hist = (name, args, more) => add(`hist ${name}`, ["hist", ...args], told(talks, more));
const ALPHA = ["--cwd", "/repo/alpha"];
hist("in a directory", ALPHA);
hist("everywhere", ["--all"]);
hist("where nobody was", ["--cwd", "/repo/gamma"]);
hist("--all --json -n 0", ["--all", "--json", "-n", "0"]);
hist("-n 0", [...ALPHA, "-n", "0"]);
hist("-n3", [...ALPHA, "-n3"]);
hist("--json: nothing", ["--cwd", "/repo/gamma", "--json"]);
hist("--full", [...ALPHA, "--full"]);
hist("--tools", [...ALPHA, "--tools", "--json"]);
hist("--sidechains", [...ALPHA, "--sidechains", "-n", "20"]);
for (const source of ["claude", "codex"])
  hist(`--source ${source}`, ["--all", `--source=${source}`]);
for (const role of ["user", "assistant"]) hist(`--role ${role}`, [...ALPHA, "--role", role]);
hist("--before a time", [...ALPHA, "--before", at("3-02", "00:10:00")]);
hist("--before a day", [...ALPHA, "--before=2024-03-02"]);
for (const [name, place] of [
  ["its own cursor", `${at("3-02", "00:10:00")}|${ID}|`],
  ["a cursor of another session", `${at("3-02", "00:10:00")}|rollout-2024-03-02T08-00-00-aaaa|`],
])
  for (const offset of [0, 1000])
    hist(`--before ${name}, ${offset}`, [...ALPHA, "-n", "2", "--before", `${place}${offset}`]);
hist("--before what is no cursor", [...ALPHA, "--before", "a|b|c"], {
  handback: "an order only JavaScript has",
});
hist("--source of nobody", ["--source", "gemini"], { handback: "yargs has the message" });
hist("--help", ["--help"], { handback: "yargs lays its help out itself" });
const HERE = `<HOME>/.claude/projects/$(pwd -P | sed 's/[^a-zA-Z0-9]/-/g')`;
add("hist: in this directory", ["hist"], {
  setup: [
    `mkdir -p "${HERE}" && printf '%s\\n' '${line(said("user", "here", at("3-02", "00:20:00")))}' > "${HERE}/${ID}.jsonl"`,
  ],
});
add("history: no transcripts", ["history", "--all"]);
const histOf = (name, records, more = {}) =>
  add(
    `hist: ${name}`,
    ["hist", "--all"],
    told({ [`${CLAUDE}/-repo-alpha/${ID}.jsonl`]: [lines(...records), 100] }, { env: {}, ...more }),
  );
histOf("a line longer than a block that is read", [
  said("user", "before", at("3-02", "01:00:00")),
  said("assistant", "é".repeat(100_000), at("3-02", "01:00:01")),
  said("user", "after", at("3-02", "01:00:02")),
]);
histOf("the other day in Greenwich", [said("user", "late", at("3-02", "23:59:59"))], {
  env: { TZ: "America/New_York" },
});
histOf("half a pair in a turn", [said("user", "\ud83d", at("3-02", "01:00:00"))], {
  handback: "only JavaScript has such strings",
});
histOf("a time of another form", [said("user", "x", "2024-03-02T01:00:00Z")], {
  handback: "an order only JavaScript has",
});
histOf("a time zone that has no file", [said("user", "x", at("3-02", "01:00:00"))], {
  env: { TZ: "Nowhere/Else" },
  handback: "JavaScript has a list of its own",
});
histOf("an empty time zone", [said("user", "x", at("3-02", "01:00:00"))], { env: { TZ: "" } });
histOf("a day that is none", [said("user", "x", "2024-02-31T01:00:00.000Z")], {
  handback: "what JavaScript takes it for",
});
const MOST = 41;
add(
  "hist: more sessions than are looked at",
  ["hist", "--all", "-n", "0"],
  told(
    Object.fromEntries(
      Array.from({ length: MOST }, (_, i) => [
        `${CLAUDE}/-repo-alpha/s${i}.jsonl`,
        [lines(said("user", `turn ${i}`, at("3-02", `01:00:${10 + i}`))), 1000 - i],
      ]),
    ),
  ),
);

// ── the shared list of tasks ─────────────────────────────────────────────────

const idOf = (name) => agent(name).agent_id;
const LONG_AGO = "2001-01-01T00:00:00.000Z";
/** A line of the store. Field order is the order `ay todo new` writes. */
const task = (n, more = {}) => ({
  _id: `T${n}`,
  kind: "code",
  state: "doing",
  summary: `task ${n}`,
  description: "",
  blockedBy: [],
  tags: [],
  satisfiedGates: [],
  verifyEvidence: [],
  createdAt: LONG_AGO,
  updatedAt: LONG_AGO,
  ...more,
});
const green = {
  link: "https://ci.example/7",
  gate: "verify-green",
  passedAt: LONG_AGO,
  validator: "dave",
  acceptanceCriteriaAtApproval: "it builds",
};
const tasks = [
  task(1, { owner: idOf("a"), tags: ["ui", "B side"], description: "more\nwords" }),
  task(2, {
    kind: "doc",
    state: "review",
    owner: "Alice",
    tags: ["ui"],
    targetTier: "canary-done",
    acceptanceCriteria: "it reads well",
    blockedBy: ["T1", "T9", "T99"],
  }),
  '{"_id":"T1","state":"merged","2":"a number for a key"}',
  "not JSON\n[1]\nnull\n5",
  task(3, { state: "done", owner: idOf("gone") }),
  task(4, {
    state: "verifying",
    owner: "bob",
    satisfiedGates: ["verify-green", "other"],
    verifyEvidence: [green, { gate: "other", validator: "erin" }],
  }),
  task(5, {
    kind: "question",
    state: "pending",
    owner: idOf("a"),
    summary: "日本語 😀",
    block: { type: "waiting-on-answer", agentId: idOf("gone"), question: "Which port?" },
  }),
  task(6, {
    kind: "human",
    state: "pending",
    blockRev: 2,
    block: {
      type: "blocked-by-human",
      who: "alice",
      options: ["yes", "no"],
      actionLink: "https://x.example/",
    },
  }),
  task(7, { owner: idOf("gone"), blockedBy: ["T3"] }),
  task(8, { kind: "doc", state: "drafting", owner: "carol", blockedBy: ["T3"], tags: ["a-b"] }),
  task(9, { owner: "carol", block: { type: "waiting-on-agent", agentId: idOf("b") } }),
  '{"_id":"T10","summary":"to be deleted"}\n{"_id":"T10","$$deleted":true}',
  task(11, {
    kind: "investigation",
    state: "reported",
    tags: ["ui", "ab"],
    block: { type: "blocked-by-external", signal: "the release" },
  }),
  task(12, { block: { type: "blocked-by-task", taskId: "T3" }, tags: ["1st"], owner: idOf("a") }),
  task(13, { state: "orphaned", owner: idOf("gone"), orphanedFrom: "doing" }),
  task(14, { blockedBy: ["T2", "T7"], tags: ["AB"] }),
];
const STORE = ".agent-yes/todos.jsonl";
const board = (docs = tasks, agents) => {
  const of = agents ?? [
    agent("a"),
    agent("b", { status: "idle" }),
    agent("c", { status: "idle" }),
    agent("gone", { pid: GONE[0], status: "exited", exit_code: 0 }),
  ];
  return world({ agents: of, files: docs ? { [STORE]: lines(...docs) } : {} });
};
const inTodo = (name, args, more = {}) =>
  add(`todo ${args[0] ?? ""}: ${name}`, ["todo", ...args], {
    ...board(),
    normalize: [["20[2-9]\\d-\\d\\d-\\d\\dT[\\d:.]{12}Z", "<NOW>"]],
    after: [`tail -n 4 ${STORE}; ls -A .agent-yes`],
    ...more,
  });
const JSON_TOO = ["--format", "json"];
const byAgent = (name) => ({ env: { AGENT_YES_PID: `{{pid:${name}}}` } });
const noList = { ...board(null) };
for (const verb of ["ls", "digest", "tree", "reconcile"]) {
  inTodo("all", [verb]);
  inTodo("as JSON", [verb, ...JSON_TOO]);
  inTodo("no list yet", [verb, "--format=table"], noList);
  inTodo("no list yet, as JSON", [verb, "--format=json"], noList);
}
for (const [name, args, more] of [
  ["of a kind", ["--kind", "code"]],
  ["in a state", ["--state=doing"]],
  ["of an owner", ["--owner", "aLiCe"]],
  ["my own", ["--owner", "me"], byAgent("a")],
  ["of anybody", ["--owner=none", "--tag", "UI"]],
  ["blocked", ["--blocked"]],
  ["that nobody has", ["--tag", "x"]],
  ["with none that waits for an agent", ["--state", "done"]],
])
  inTodo(name, ["ls", ...args], more);
for (const n of [1, 2, 4, 5, 6, 9, 11]) inTodo(`T${n}`, ["get", `T${n}`]);
inTodo("as JSON", ["get", "T4", ...JSON_TOO]);
inTodo("from one", ["tree", "T14"]);
inTodo("from one, as JSON", ["tree", "T14", ...JSON_TOO]);
inTodo(
  "tasks that share one",
  ["tree"],
  board([
    task(1, { blockedBy: ["T2", "T3"], owner: "alice" }),
    task(2, { blockedBy: ["T4"] }),
    task(3, { blockedBy: ["T4", "T5"] }),
    task(4, { blockedBy: ["T5"] }),
    task(5),
    task(6, { blockedBy: ["T4"] }),
  ]),
);
const words = ["fix", "the", "flaky", "test", "7"];
// prettier-ignore
const ALL_THERE_IS = [
  "a title", "--kind=doc", "--description", "two\nlines", "--tier", "shipped-done",
  "--acceptance-criteria", " it reads well ", "--owner", "alice",
  "--tag", "ui", "docs", "--dep", "T1", "--tag=x", "--dep", "T2", ...JSON_TOO,
];
for (const [name, args, more] of [
  ["the first one", [...words, "--kind", "code"], noList],
  ["with all there is", ALL_THERE_IS],
  ["by an agent", [...words, "--kind", "decision"], byAgent("b")],
  ["by an agent, for nobody", [...words, "--kind", "human", "--owner", "none"], byAgent("b")],
  [
    "by an agent that has no id",
    [...words, "--kind", "question"],
    {
      ...board(tasks, [agent("a", { agent_id: null })]),
      ...byAgent("a"),
    },
  ],
  [
    "after a line that has no end",
    [...words, "--kind", "investigation"],
    {
      files: { [STORE]: lines(task(1)) + '{"_id":"T2","sta' },
    },
  ],
  [
    "after ids that are no numbers",
    [...words, "--kind", "code"],
    {
      files: { [STORE]: lines(task(1), task("ODO"), task(41, { _id: "41" }), task("07")) },
    },
  ],
])
  inTodo(name, ["new", ...args], more);
for (const [name, ...args] of [
  ["a step that is free", "transition", "T1", "shipped"],
  ["a step that was approved", "transition", "T4", "done"],
  ["the next step", "approve", "T4", "verify-red", "erin", "--note", "it is red", "--link="],
  ["with criteria", "approve", "T2", "human-approved", "carol", ...JSON_TOO],
  ["twice", "approve", "T4", "verify-green", "erin"],
  ["what done means", "set-criteria", "T2", "it", "reads", "very well"],
  ["by a task", "block", "T1", "--type", "blocked-by-task", "--task", "T2"],
  ["by a person", "block", "T6", "--type=blocked-by-human", "--who", "bob", "--question", "Now?"],
  ["with a choice", "block", "T1", "--type=blocked-by-human", "--who=bob", "--options", "a", "b c"],
  ["by something else", "block", "T1", "--type", "blocked-by-external", "--signal", "the release"],
  ["by an agent", "block", "T1", "--type", "waiting-on-agent", "--agent", idOf("b"), ...JSON_TOO],
  ["one", "unblock", "T6"],
  ["one that is not blocked", "unblock", "T1"],
  ["add", "dep", "add", "T12", "T4"],
  ["add another", "dep", "add", "T2", "T11"],
  ["add one that is there", "dep", "add", "T2", "T1"],
  ["remove", "dep", "rm", "T2", "T9"],
  ["remove one that is not there", "dep", "rm", "T2", "T5"],
  ["for somebody", "claim", "T9", "--owner", "dave"],
  ["from one that has ended", "claim", "T7", "--owner=dave"],
  ["from one that is at it", "claim", "T1", "--owner=dave", "--force"],
])
  inTodo(name, args);
// Both have read the list when the owner changes.
const changes = `echo '{"_id":"T9","owner":"erin"}' >> ${STORE}; rmdir ${STORE}.writelock`;
inTodo("when somebody else was faster", ["claim", "T9", "--owner=dave"], {
  setup: [`mkdir ${STORE}.writelock`, later(2.5, changes)],
});
inTodo("for the agent itself", ["claim", "T9"], byAgent("b"));
inTodo("one's own", ["claim", "T1", "--owner", "me"], byAgent("a"));
inTodo("somewhere else", ["ls", "--root", "../home/list"], {
  files: { [STORE]: lines(task(1)), "../home/list/.agent-yes/todos.jsonl": lines(task(2)) },
});
inTodo("where the environment says", ["ls"], {
  files: { [STORE]: lines(task(1)), "../home/list/.agent-yes/todos.jsonl": lines(task(2)) },
  env: { AGENT_YES_TODO_ROOT: "../home/list" },
});
inTodo("in a worktree", ["new", ...words, "--kind=code"], {
  files: { "main/.agent-yes/todos.jsonl": lines(task(1)) },
  setup: [
    "git init -q main && git -C main -c user.name=a -c user.email=a@example.com commit -q --allow-empty -m x",
    "git -C main worktree add -q ../side && rm -rf .git && mv side/.git .git && mkdir -p .agent-yes",
  ],
  after: ["tail -n 4 main/.agent-yes/todos.jsonl; ls -A .agent-yes"],
});
// What does not work, or what only yargs can say.
for (const [name, args, more] of [
  ["no verb", []],
  ["help", ["--help"]],
  ["an unknown verb", ["lst"]],
  ["one that is not there", ["get", "T99"]],
  ["a word too many", ["get", "T1", "T2"]],
  ["none", ["new", "--kind", "code"]],
  ["no kind", ["new", ...words]],
  ["of a kind that is none", ["new", ...words, "--kind", "cod"]],
  ["for a dep that is not there", ["new", ...words, "--kind", "code", "--dep", "T99"]],
  ["for me, outside an agent", ["new", ...words, "--kind", "code", "--owner", "me"]],
  ["from one that is at it, without force", ["claim", "T1", "--owner=dave"]],
  ["one that is not approved", ["transition", "T2", "done"]],
  ["one that does not follow", ["transition", "T1", "done"]],
  ["one's own work", ["approve", "T4", "verify-green", "BOB"]],
  ["what is not the next step", ["approve", "T1", "verify-green", "alice"]],
  ["a circle", ["dep", "add", "T1", "T2"]],
  ["itself", ["dep", "add", "T1", "T1"]],
  ["by nothing", ["block", "T1", "--type", "waiting-on-agent"]],
  ["by nothing, where there is no list", ["block", "T1", "--type", "waiting-on-agent"], noList],
  ["with a link", ["block", "T1", "--type=blocked-by-human", "--who=a", "--action-link=http://x"]],
  ["of nothing", ["set-criteria", "T1", " "]],
  ["a gate", ["verify", "T4"]],
  ["another format", ["ls", "--format", "yaml"]],
  ["nowhere", ["ls", "--root", ""]],
  [
    "a record with a list for a text",
    ["get", "T1"],
    { files: { [STORE]: lines(task(1, { tags: "ui" })) } },
  ],
  [
    "a record of a newer version",
    ["ls"],
    {
      files: { [STORE]: lines(task(1, { block: { type: "waiting-on-moon" } })) },
    },
  ],
  ["a tag in another script", ["digest"], { files: { [STORE]: lines(task(1, { tags: ["é"] })) } }],
  ["what a stopped writer left", ["ls"], { files: { [`${STORE}~`]: lines(task(1)) } }],
  [
    "where a .env says",
    ["ls"],
    {
      files: { ".env": "AGENT_YES_TODO_ROOT=../home/list\n" },
    },
  ],
])
  inTodo(name, args, { handback: "it says what is wrong", ...more });

add("ls --help", ["ls", "--help"], { handback: "yargs lays its help out itself" });
add("ps --help", ["ps", "-h"], { handback: "yargs lays its help out itself" });
add("send --help", ["send", "--help"]);

for (const one of cases) {
  const [command] = one.args;
  if (command === "submit" && one.args.length > 1) one.handback = "delivery is the JavaScript's";
  if (command === "send") one.handback = "only a message to a live stream session is sent natively";
}
const spec = {
  "//": "Written by rs/parity/cases.mjs, run by rs/parity/run.mjs: edit those.",
  env: { TZ: "UTC", AGENT_YES_NO_UPDATE: "1" },
  cases,
};
const text = JSON.stringify(spec, null, 2) + "\n";
if (process.argv.includes("--check")) {
  if (fs.readFileSync(OUT, "utf8") === text) process.exit(0);
  console.error(
    "rs/parity.json is not what rs/parity/cases.mjs writes: run node rs/parity/cases.mjs",
  );
  process.exit(1);
}
fs.writeFileSync(OUT, text);
