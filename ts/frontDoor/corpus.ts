/**
 * The generator of the front door's fixtures (docs/front-door.md, "The proof").
 *
 *   bun ts/frontDoor/corpus.ts --write
 *
 * rewrites tests/fixtures/front-door/decisions.jsonl (command lines and states,
 * each with the decision of ts/frontDoor/reference.ts), probes.json (vectors
 * for the predicates behind the probes) and sources.txt (a hash of each file
 * whose logic the front door re-implements), and rs/src/ay-help.txt (`ay help`,
 * which the binary prints itself). ts/frontDoor/reference.spec.ts fails when a
 * committed file differs from what this one generates.
 *
 * Deterministic: a fixed seed, its own generator of pseudo-random numbers, no
 * clock. Only the vectors built from real directory trees touch the file
 * system, in a temporary directory, and they record nothing machine-specific.
 *
 * A change to one of the launcher's lists adds lines and leaves every other
 * line as it is: groups A to E walk the live tables in table order, group F
 * draws only from literal lists written here, each list with a random stream
 * of its own, and a case's id is a hash of its content, never a position.
 */
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentYesFlagNames } from "../parseCliArgs.ts";
import { helpText, NOTIFY_HELP } from "../subcommands.ts";
import { compareVersions } from "../versionChecker.ts";
import {
  ALL_CLEAR,
  REPO_ROOT,
  TABLES,
  type BunStartInput,
  type ConfigFile,
  type Decision,
  type Platform,
  type Probes,
  type UpdateInput,
  bunStartState,
  configState,
  cwdOccupiedState,
  decide,
  envFilesState,
  exeDirConfigState,
  homeDirState,
  installLabelSpec,
  jsoncLiteOk,
  resolvePosix,
  spawnGateState,
  updateState,
} from "./reference.ts";

export const SEED = 20261205;
export const FIXTURE_DIR = path.join(REPO_ROOT, "tests", "fixtures", "front-door");
/** What the binary prints as it is. */
export const HELP_FILES: Record<string, () => string> = {
  "rs/src/ay-help.txt": helpText,
  "rs/src/ay-notify-help.txt": () => NOTIFY_HELP,
};

// ---------------------------------------------------------------------------
// Random streams
// ---------------------------------------------------------------------------

/** mulberry32 over a 32-bit state. */
function mulberry32(state: number): () => number {
  let a = state >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A stream of its own for each name, seeded with SEED and the name. */
function stream(name: string): { int(n: number): number; pick<T>(list: readonly T[]): T } {
  const h = createHash("sha256").update(`${SEED}:${name}`).digest();
  const next = mulberry32(h.readUInt32LE(0));
  return {
    int: (n) => Math.floor(next() * n),
    pick: (list) => list[Math.floor(next() * list.length)]!,
  };
}

// ---------------------------------------------------------------------------
// The decisions fixture
// ---------------------------------------------------------------------------

type Delta = Partial<Probes>;
interface Case {
  group: string;
  args: string[];
  probes: Delta;
}

/** One instance per PRE form of T5 (ts/frontDoor/reference.ts), in table order. */
function preInstances(): string[][] {
  const value: Record<string, string> = {
    timeout: "5s",
    "idle-action": "/exit",
    robust: "true",
    auto: "no",
    prompt: "hello",
  };
  return TABLES.pre.map((f) =>
    f.value === "none"
      ? [f.token]
      : f.value === "joined"
        ? [`${f.token}${value[f.id]}`]
        : [f.token, value[f.id]!],
  );
}

/** PRE forms whose value breaks a rule of P1 to P3. */
const BAD_PRE: string[][] = [
  ["--robust", "maybe"],
  ["--robust=yes"],
  ["--auto", "maybe"],
  ["--auto=true"],
  ["--timeout", "-5s"],
  ["--timeout=5s\n"],
  ["-t", "5s\r"],
  ["--prompt"],
  ["-p", "claude"],
  ["--idle-action", "codex"],
];

function groupA(): Case[] {
  const clis = TABLES.clis;
  const others = ["ls", "read", "nosuchcli", "", "help", "claude-yes", "--", "CLAUDE"];
  const singles = preInstances();
  const pairs: string[][] = [];
  for (let i = 0; i < 30; i++) {
    const a = singles[i % singles.length]!;
    const b = singles[(i * 7 + 3) % singles.length]!;
    pairs.push([...a, ...b]);
  }
  const prefixes = [...singles, ...BAD_PRE, ...pairs];
  const out: Case[] = [];
  for (const prefix of prefixes)
    for (const word of [...clis, ...others])
      out.push({ group: "A", args: [...prefix, word], probes: {} });
  const posts: string[][] = [
    [],
    ["-c"],
    ["--model", "opus"],
    ["-h"],
    ["-V"],
    ["codex"],
    ["--timeout", "5s"],
    ["--no-rust"],
    ["--verbose"],
    ["--cwd", "/x"],
  ];
  const tails: string[][] = [
    [],
    ["--"],
    ["--", "fix it"],
    ["--", "help"],
    ["--", "--version"],
    ["--", "--rust"],
    ["--", "--cli=x"],
    ["--", "--output-format", "stream-json"],
  ];
  for (const prefix of [[], ["-y"], ["--timeout", "5s", "-c"]])
    for (const post of posts)
      for (const tail of tails)
        out.push({ group: "A", args: [...prefix, "claude", ...post, ...tail], probes: {} });
  for (const cli of clis)
    for (const tail of tails) out.push({ group: "A", args: [cli, ...tail], probes: {} });
  return out;
}

/** The words of a `const NAME = new Set([...])` in ts/subcommands.ts, as the launcher lists them. */
function subcommandWords(): string[] {
  const source = readFileSync(path.join(REPO_ROOT, "ts", "subcommands.ts"), "utf8");
  return ["SUBCOMMANDS", "MANAGER_SUBCOMMANDS"].flatMap((name) => {
    const m = new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\)`).exec(source);
    if (!m) throw new Error(`no ${name} in ts/subcommands.ts`);
    return [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!);
  });
}

/** Where an option decides who answers, or its value looks like another machine. */
const READS = [
  ["ls", "-w", "x"],
  ["ls", "--watch", "--interval=1", "--hosts"],
  ["ls", "--all-remotes", "--json"],
  ["ls", "--all-remotes", "--waitFor=all"],
  ["tail", "-f", "x"],
  ["tail", "x", "--until", "a: b", "--fail-on", "a@b", "--timeout", "5m", "--count", "2"],
  ["tail", "x", "--until=a:b", "-i", "-q", "--match-backlog"],
  ["tail", "x", "--until", "a", "--regex"],
  ["cat", "--range", "1:5", "x"],
  ["cat", "--range", "1:5", "h:x"],
  ["head", "-n", "5", "a@b"],
  ["read", "x", "--remote", "h"],
  ["read", "x", "--reconnect-timeout=5"],
  ["notify", "watch", "--unread"],
  ["notifyd", "status"],
  ["notifyd", "run"],
  ["notifyd", "once"],
  ["todo", "ls", "--format", "json"],
  ["select", "x", "2", "--wait", "--timeout", "5"],
  ["select", "--timeout", "5", "h:x", "2"],
];

function groupB(): Case[] {
  return subcommandWords()
    .flatMap((w) => [[w], [w, "x"], ["-y", w], ["--timeout", "5s", w]])
    .concat(READS, [["mod", "run", "sample", "--version", "--"]])
    .map((args) => ({ group: "B", args, probes: {} }));
}

function groupC(): Case[] {
  const out: Case[] = [];
  const kebab = (n: string) => n.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
  const camel = (n: string) => n.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
  // The raw names, as the launcher's parser holds them (ts/parseCliArgs.ts).
  const names = agentYesFlagNames();
  for (const n of names) {
    const forms = new Set([`--${n}`, `--no-${n}`, `--${n}=x`, `--${n.toUpperCase()}`]);
    if (kebab(n) !== n) forms.add(`--${kebab(n)}`);
    if (camel(n) !== n) forms.add(`--${camel(n)}`);
    for (const form of forms) {
      out.push({ group: "C", args: [form, "claude"], probes: {} });
      out.push({ group: "C", args: ["claude", form], probes: {} });
      out.push({ group: "C", args: ["claude", "--", form], probes: {} });
    }
  }
  return out;
}

function groupD(): Case[] {
  return TABLES.anywhere.flatMap((t) => {
    const token = t.endsWith("=") ? `${t}x` : t;
    return [[token], ["claude", token], ["claude", "--", token], ["-y", token, "claude"]].map(
      (args) => ({ group: "D", args, probes: {} }),
    );
  });
}

/** Every case of ts/buildRustArgs.spec.ts, and what machines send. */
const KNOWN_SHAPES: string[][] = [
  ["--timeout", "1h"],
  ["--timeout", "30s", "--verbose", "--robust", "true"],
  ["--timeout", "5m"],
  ["--verbose"],
  ["-c"],
  ["--timeout", "1h", "--verbose", "-c", "--robust", "true"],
  ["--rust", "--timeout", "30s"],
  ["--rust=true", "--verbose"],
  ["--verbose", "--rust", "--timeout", "5m"],
  ["--timeout", "30s", "claude"],
  ["--cli=codex", "--timeout", "30s"],
  ["--cli", "codex", "--timeout", "30s"],
  ["claude", "--cwd", "../qa1", "--", "do", "the", "thing"],
  ["-c", "codex"],
  ["codex", "-c"],
  ["codex", "-c", "model=x"],
  ["-c", "codex", "-c", "model=x"],
  ["codex", "--cwd", "/tmp/x"],
  ["--cwd", "/tmp/x", "--", "ask", "claude"],
  ["--swarm", "my-topic"],
  ["--swarm=my-topic"],
  ["--swarm"],
  ["--timeout", "30s"],
  ["--timeout", "1h", "--", "do", "the", "thing"],
  ["-p", "hello world"],
  ["--some-flag", "-1"],
  ["--rust", "--rust", "--verbose"],
  ["--swarm-topic", "my-topic"],
  ["-p", "use claude to fix"],
  ["rebuild", "and", "analyze", "problems"],
  ["--rust", "--timeout", "1h"],
  ["--rust", "--timeout", "30s", "--verbose"],
  ["--rust", "-c"],
  ["--rust", "--timeout", "5m", "--", "fix", "all", "bugs"],
  ["--rust", "claude", "--timeout", "1h"],
  ["--rust", "--swarm", "my-project", "--timeout", "1h"],
  ["--rust", "--timeout", "2m", "--verbose", "-p", "hello"],
  ["--rust", "--auto=no", "--timeout", "10m"],
  ...["claude", "codex", "qwen"].map((cli) => ["--timeout", "1m", cli]),
  // ayrs (rs/src/serve/control.rs), the TypeScript serve daemon (ts/serve.ts), `ay restart`.
  ["--yes", "claude", "--model", "x", "--", "p"],
  ["-y", "claude", "--", "p"],
  ["--cli=claude", "--continue"],
  ["claude", "--", "p"],
  ["claude", "--model", "x", "--", "p"],
  ["-y", "codex", "--", "p"],
  // H1 alone in its long spelling (`-h` alone is a case of group F).
  ["--help"],
];

function groupE(): Case[] {
  return KNOWN_SHAPES.map((args) => ({ group: "E", args, probes: {} }));
}

/** Group F's own literal lists: they do not grow with the tables. */
const F_LISTS: Record<string, string[]> = {
  pre: [
    "--timeout",
    "-t",
    "--idle-timeout",
    "--idle-action",
    "--robust",
    "-r",
    "--continue",
    "-c",
    "--auto",
    "--install",
    "--queue",
    "--use-skills",
    "--yes",
    "-y",
    "--prompt",
    "-p",
    "--timeout=5s",
    "--auto=no",
    "--robust=true",
    "--prompt=hi",
  ],
  values: ["5s", "1m", "true", "false", "yes", "no", "hello world", "/exit", "0"],
  clis: ["claude", "codex", "qwen", "bash", "glm", "cursor"],
  subcommands: ["ls", "read", "send", "serve", "help", "status", "setup", "kill"],
  known: [
    "--verbose",
    "--detach",
    "--attach",
    "--stream",
    "--tray",
    "--no-rust",
    "--logFile",
    "--exit-on-idle",
  ],
  unknown: ["--model", "--foo", "--dangerously-skip-permissions", "-m", "--max-turns", "--print"],
  dash: ["--"],
  bare: ["fix", "it", "the bug", "claude-yes", "CLAUDE"],
  awkward: ["", " ", "a\nb", "日本語", "help", "true", "false", "42", "-", "---", "-v", "-h", "-V"],
};
const F_KINDS = [
  "pre",
  "pre",
  "values",
  "clis",
  "clis",
  "subcommands",
  "known",
  "unknown",
  "dash",
  "bare",
  "awkward",
];

/** 3,000 command lines that no earlier case has (`taken` holds their keys). */
function groupF(taken: Set<string>): Case[] {
  const length = stream("F:length");
  const kind = stream("F:kind");
  const lists = Object.fromEntries(Object.keys(F_LISTS).map((k) => [k, stream(`F:${k}`)]));
  const out: Case[] = [];
  const mine = new Set(taken);
  while (out.length < 3000) {
    const len = length.int(8);
    const args: string[] = [];
    for (let i = 0; i < len; i++) {
      const k = kind.pick(F_KINDS);
      args.push(lists[k]!.pick(F_LISTS[k]!));
    }
    const key = JSON.stringify([args, {}]);
    if (mine.has(key)) continue;
    mine.add(key);
    out.push({ group: "F", args, probes: {} });
  }
  return out;
}

/** Every probe's other values, one at a time (group G). */
export const PROBE_VALUES: { [K in keyof Probes]: Probes[K][] } = {
  platform: ["darwin", "win32"],
  killSwitch: [true],
  homeKnown: [false],
  pkg: ["unreadable", "name", "version", "unmapped", "git", "path"],
  version: ["1.320.2"],
  build: ["debug"],
  cwdGone: [true],
  bunStart: ["bunfig", "global-bunfig", "env", "config-file"],
  envUtf8: [false],
  envFiles: ["present", "install-vars"],
  installLabel: ["npm", "pnpm", "npx", "bunx", "pnpm dlx", "yarn", "project", "unknown", "source"],
  noExec: [true],
  verboseEnv: [true],
  debugEnv: [true],
  trayEnv: [true],
  dyldEnv: [true],
  nested: [true],
  attachEnv: [true],
  stdoutTty: [false],
  spawnGate: ["configured", "ay-home-empty"],
  updatedEnv: [true],
  update: ["check-due", "install-due"],
  homeDir: [false],
  migrated: [false],
  config: ["legacy-ts", "unreadable", "shape", "schema", "extra-cli", "patterns"],
  configStreamClis: [["claude"], ["codex", "qwen"]],
  exeDirConfig: [true],
  cwdOccupied: [true],
  parentInferable: [true],
  cliFound: [false],
  stdoutKind: ["fifo", "socket", "other"],
  colourEnv: [true],
};

const ELIGIBLE: string[][] = [
  ["claude"],
  ["claude", "--", "fix it"],
  ["-y", "claude"],
  ["--timeout", "5s", "codex"],
  ["-c", "claude", "--model", "opus"],
  ["--auto=no", "qwen", "--", "go"],
  ["-p", "hi", "bash"],
  ["--robust", "false", "claude", "-c"],
  ["--use-skills", "--queue", "cursor"],
  ["--install", "glm"],
  ["--idle-action", "/exit", "codex", "--", "x"],
  ["claude", "codex", "is", "slow"],
];
const VERSION_LINES: string[][] = [
  ["--version"],
  ["-v"],
  ["claude", "--", "--version"],
  ["-y", "claude", "--version"],
];

function groupG(): Case[] {
  const out: Case[] = [];
  const keys = Object.keys(PROBE_VALUES) as (keyof Probes)[];
  for (const args of [...ELIGIBLE, ...VERSION_LINES])
    for (const key of keys)
      for (const value of PROBE_VALUES[key])
        out.push({ group: "G", args, probes: { [key]: value } });
  // Pairs that only mean something together.
  const fixed: Delta[] = [
    { platform: "darwin", trayEnv: true },
    { platform: "darwin", dyldEnv: true },
    { nested: true, stdoutTty: false },
    { nested: true, attachEnv: true },
    { platform: "win32", envFiles: "present" },
    { stdoutTty: false, cliFound: false },
  ];
  for (const probes of fixed) out.push({ group: "G", args: ["claude"], probes });
  // S6 never forks a help or version request to the CLI.
  for (const args of [
    ["codex", "-V"],
    ["claude", "-V", "--", "go"],
  ])
    out.push({ group: "G", args, probes: { stdoutTty: false } });
  // S4, S4a and S6 on more lines, and beside the rules next to them, so that their order is pinned.
  const neighbours: Delta[] = [
    ...fixed.slice(0, 4),
    { platform: "darwin", stdoutTty: false, nested: true },
    { debugEnv: true, platform: "darwin", trayEnv: true },
    { platform: "darwin", trayEnv: true, dyldEnv: true },
    { platform: "darwin", dyldEnv: true, envFiles: "present" },
    { envFiles: "present", nested: true, stdoutTty: false },
    { nested: true, stdoutTty: false, spawnGate: "configured" },
    { nested: true, stdoutTty: false, attachEnv: true, spawnGate: "configured" },
  ];
  for (const args of [ELIGIBLE[0]!, ELIGIBLE[2]!, ELIGIBLE[5]!, ELIGIBLE[10]!])
    for (const probes of neighbours) out.push({ group: "G", args, probes });
  const pairs = stream("G:pairs");
  for (let n = 0; n < 100; n++) {
    const args = pairs.pick([...ELIGIBLE, ...VERSION_LINES]);
    const a = pairs.pick(keys);
    let b = pairs.pick(keys);
    while (b === a) b = pairs.pick(keys);
    out.push({
      group: "G",
      args,
      probes: {
        [a]: pairs.pick(PROBE_VALUES[a] as readonly unknown[]),
        [b]: pairs.pick(PROBE_VALUES[b] as readonly unknown[]),
      },
    });
  }
  return out;
}

/** The probes of a case, in the key order of ALL_CLEAR, so that ids and lines are stable. */
function ordered(delta: Delta): Delta {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(ALL_CLEAR)) if (key in delta) out[key] = delta[key as keyof Probes];
  return out as Delta;
}

export interface FixtureCase {
  id: string;
  args: string[];
  probes: Delta;
  decision: Decision;
}

/** Every case, deduplicated (the first group keeps it), with its decision. */
export function corpus(): FixtureCase[] {
  const seen = new Set<string>();
  const out: FixtureCase[] = [];
  const add = (cases: Case[]) => {
    for (const c of cases) {
      const probes = ordered(c.probes);
      const key = JSON.stringify([c.args, probes]);
      if (seen.has(key)) continue;
      seen.add(key);
      const id = `${c.group}-${createHash("sha1").update(key).digest("hex").slice(0, 10)}`;
      const decision = decide("ay", c.args, { ...ALL_CLEAR, ...probes });
      out.push({ id, args: c.args, probes, decision });
    }
  };
  add([...groupA(), ...groupB(), ...groupC(), ...groupD(), ...groupE()]);
  add(groupF(seen));
  add(groupG());
  return out;
}

/** The text of decisions.jsonl. */
export function decisionsText(cases: FixtureCase[] = corpus()): string {
  const header = {
    format: 2,
    generator: "ts/frontDoor/corpus.ts",
    seed: SEED,
    cases: cases.length,
    allClear: ALL_CLEAR,
    tables: {
      clis: TABLES.clis,
      knownFlagNames: TABLES.knownFlagNames,
      pre: TABLES.pre,
      anywhere: TABLES.anywhere,
      envFileModes: TABLES.envFileModes,
      bunEnvPrefixes: TABLES.bunEnvPrefixes,
      patternKeys: TABLES.patternKeys,
    },
  };
  const lines = cases.map(({ id, args, probes, decision }) =>
    JSON.stringify({ id, command: "ay", args, probes, ...decision }),
  );
  return [JSON.stringify(header), ...lines].join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// The probes fixture
// ---------------------------------------------------------------------------

/** One entry of a directory tree a vector builds: a directory, a file with its text, or a link. */
export type TreeEntry =
  | { path: string; dir: true }
  | { path: string; text: string }
  | { path: string; link: string };

/** Build `tree` under `base`. Link targets that start with `/` are taken from `base`. */
export function buildTree(base: string, tree: TreeEntry[]): void {
  for (const e of tree) {
    const p = path.join(base, e.path);
    mkdirSync(path.dirname(p), { recursive: true });
    if ("dir" in e) mkdirSync(p, { recursive: true });
    else if ("text" in e) writeFileSync(p, e.text);
    else symlinkSync(e.link.startsWith("/") ? path.join(base, e.link) : e.link, p);
  }
}

/** `{T}` in an env value or a path is the vector's base directory. */
export function inBase(base: string, value: string): string {
  return value.split("{T}").join(base);
}

const VERSION_CASES: [string, string][] = [
  ["1.0.0", "1.0.0"],
  ["2.3.4", "2.3.4"],
  ["2.0.0", "1.0.0"],
  ["1.1.0", "1.0.0"],
  ["1.0.1", "1.0.0"],
  ["1.0.0", "2.0.0"],
  ["1.0", "1.0.0"],
  ["1.0.1", "1.0"],
  ["1.290.6-beta.719.1", "1.290.5"],
  ["1.2.3-beta.1", "1.2.3"],
  ["1.2.3-beta.2", "1.2.3-beta.10"],
  ["1.0.0-alpha", "1.0.0-beta"],
  ["1.0.0-1", "1.0.0-alpha"],
  ["1.0.0-alpha", "1.0.0-alpha.1"],
  ["1.0.0-beta.1", "1.0.0-beta.1"],
  ["", "1.0.0"],
  ["latest", "1.0.0"],
  ["1.0.0", "^1.0.0"],
  ["1.2.3-9007199254740992", "1.2.3-9007199254740993"],
  ["1.2.9007199254740993", "1.2.9007199254740992"],
  ["1.02.3", "1.2.3"],
  ["1.0.0-01", "1.0.0-1"],
  ["1.0.0-002", "1.0.0-10"],
  ["1.2.3+build.5", "1.2.3"],
  ["v1.2.4", "1.2.3"],
  [" 1.2.3 ", "1.2.3"],
  ["1.2.3-", "1.2.3"],
  ["1..2", "1.2"],
];

function compareVersionVectors(): [string, string, number][] {
  const s = stream("probes:compareVersions");
  const parts = ["0", "1", "2", "10", "01", "320"];
  const pre = ["", "-beta", "-beta.1", "-beta.10", "-alpha", "-1", "-ci.5", "-beta.881.1", "-x.y"];
  const gen = () =>
    `${s.pick(["", "v"])}${s.pick(parts)}.${s.pick(parts)}${s.pick(["", `.${s.pick(parts)}`])}${s.pick(pre)}${s.pick(["", "", "+b.1"])}`;
  const out: [string, string][] = [...VERSION_CASES];
  for (let i = 0; i < 200; i++) out.push([gen(), gen()]);
  return out.map(([a, b]) => [a, b, compareVersions(a, b)]);
}

function updateVectors(): (UpdateInput & { expected: string })[] {
  const now = 1_800_000_000_000;
  const caches: (string | null)[] = [
    null,
    "not json",
    "[]",
    "null",
    `{"checkedAt":"${now}","latestVersion":"9.9.10"}`,
    `{"checkedAt":${now - 3_600_000},"latestVersion":"9.9.10"}`,
    `{"checkedAt":${now - 3_599_999},"latestVersion":"9.9.10"}`,
    `{"checkedAt":${now + 60_000},"latestVersion":"9.9.10"}`,
    `{"checkedAt":${now},"latestVersion":10}`,
    `{"checkedAt":${now}}`,
    `{"checkedAt":${now},"latestVersion":"9.9.9"}`,
    `{"checkedAt":${now},"latestVersion":"9.9.8"}`,
    `{"checkedAt":${now},"latestVersion":"9.9.9-beta.1"}`,
    `{"checkedAt":${now},"latestVersion":"garbage"}`,
  ];
  const out: (UpdateInput & { expected: string })[] = [];
  for (const cache of caches)
    for (const install of [null, "bun", "npm"] as const)
      for (const writable of [true, false]) {
        const u: UpdateInput = {
          nowMs: now,
          cache,
          noUpdate: null,
          updated: null,
          installed: "9.9.9",
          install,
          writable,
        };
        out.push({ ...u, expected: updateState(u) });
      }
  for (const [noUpdate, updated] of [
    ["1", null],
    ["", null],
    [null, "9.9.10"],
  ] as const) {
    const u: UpdateInput = {
      nowMs: now,
      cache: null,
      noUpdate,
      updated,
      installed: "9.9.9",
      install: "bun",
      writable: true,
    };
    out.push({ ...u, expected: updateState(u) });
  }
  return out;
}

interface LabelVector {
  name: string;
  tree: TreeEntry[];
  root: string;
  env: Record<string, string>;
  expected: string;
}

const PKG = (
  bin: Record<string, string> = { "agent-yes": "dist/agent-yes.js", ay: "dist/agent-yes.js" },
) => JSON.stringify({ name: "agent-yes", version: "9.9.9", bin });

/** POSIX layouts, built and evaluated for real. Paths are relative to the vector's base. */
const LABEL_LAYOUTS: Omit<LabelVector, "expected">[] = [
  {
    name: "bun global",
    tree: [{ path: "home/.bun/install/global/node_modules/agent-yes/package.json", text: PKG() }],
    root: "home/.bun/install/global/node_modules/agent-yes",
    env: {},
  },
  {
    name: "bun global, BUN_INSTALL_GLOBAL_DIR",
    tree: [{ path: "g/node_modules/agent-yes/package.json", text: PKG() }],
    root: "g/node_modules/agent-yes",
    env: { BUN_INSTALL_GLOBAL_DIR: "{T}/g" },
  },
  {
    name: "npm global",
    tree: [
      { path: "usr/lib/node_modules/agent-yes/package.json", text: PKG() },
      { path: "usr/lib/node_modules/agent-yes/dist/agent-yes.js", text: "" },
      { path: "usr/bin/ay", link: "../lib/node_modules/agent-yes/dist/agent-yes.js" },
    ],
    root: "usr/lib/node_modules/agent-yes",
    env: {},
  },
  {
    name: "npm prefix without the command",
    tree: [{ path: "usr/lib/node_modules/agent-yes/package.json", text: PKG() }],
    root: "usr/lib/node_modules/agent-yes",
    env: {},
  },
  {
    name: "pnpm 10",
    tree: [
      {
        path: "pnpm/global/5/.pnpm/agent-yes@9.9.9/node_modules/agent-yes/package.json",
        text: PKG(),
      },
    ],
    root: "pnpm/global/5/.pnpm/agent-yes@9.9.9/node_modules/agent-yes",
    env: {},
  },
  {
    name: "pnpm 11, shim target line",
    tree: [
      {
        path: "pnpm/store/v11/links/agent-yes/9.9.9/h/node_modules/agent-yes/package.json",
        text: PKG(),
      },
      {
        path: "pnpm/bin/ay",
        text: "#!/bin/sh\n# cmd-shim-target={T}/pnpm/store/v11/links/agent-yes/9.9.9/h/node_modules/agent-yes/dist/agent-yes.js\n",
      },
    ],
    root: "pnpm/store/v11/links/agent-yes/9.9.9/h/node_modules/agent-yes",
    env: { PNPM_HOME: "{T}/pnpm" },
  },
  {
    name: "pnpm, $basedir script",
    tree: [
      { path: "p/global/node_modules/agent-yes/package.json", text: PKG() },
      {
        path: "p/agent-yes",
        text: '#!/bin/sh\nexec bun "$basedir/global/node_modules/agent-yes/dist/agent-yes.js" "$@"\n',
      },
    ],
    root: "p/global/node_modules/agent-yes",
    env: { PNPM_HOME: "{T}/p" },
  },
  {
    name: "pnpm script rewritten by the launcher",
    tree: [
      { path: "p/global/node_modules/agent-yes/package.json", text: PKG() },
      {
        path: "p/bin/ay",
        text: '#!/bin/sh\nAGENT_YES_PACKAGE_ROOT="$basedir/../global/node_modules/agent-yes"\nexec "$basedir/../global/node_modules/agent-yes/rustify/ay" "$@"\n',
      },
    ],
    root: "p/global/node_modules/agent-yes",
    env: { PNPM_HOME: "{T}/p" },
  },
  {
    name: "pnpm store, PNPM_HOME naming nothing",
    tree: [
      { path: "s/store/v10/links/agent-yes/x/node_modules/agent-yes/package.json", text: PKG() },
    ],
    root: "s/store/v10/links/agent-yes/x/node_modules/agent-yes",
    env: { PNPM_HOME: "{T}/nothing" },
  },
  {
    name: "npx",
    tree: [{ path: "cache/_npx/abc/node_modules/agent-yes/package.json", text: PKG() }],
    root: "cache/_npx/abc/node_modules/agent-yes",
    env: {},
  },
  {
    name: "bunx",
    tree: [
      { path: "tmp/bunx-1000-agent-yes@latest/node_modules/agent-yes/package.json", text: PKG() },
    ],
    root: "tmp/bunx-1000-agent-yes@latest/node_modules/agent-yes",
    env: {},
  },
  {
    name: "pnpm dlx",
    tree: [{ path: "cache/pnpm/dlx/xyz/node_modules/agent-yes/package.json", text: PKG() }],
    root: "cache/pnpm/dlx/xyz/node_modules/agent-yes",
    env: {},
  },
  {
    name: "yarn",
    tree: [{ path: "home/.config/yarn/global/node_modules/agent-yes/package.json", text: PKG() }],
    root: "home/.config/yarn/global/node_modules/agent-yes",
    env: {},
  },
  {
    name: "project",
    tree: [{ path: "proj/node_modules/agent-yes/package.json", text: PKG() }],
    root: "proj/node_modules/agent-yes",
    env: {},
  },
  {
    name: "a root outside node_modules",
    tree: [{ path: "src/agent-yes/package.json", text: PKG() }],
    root: "src/agent-yes",
    env: {},
  },
  {
    name: "a symlinked package directory",
    tree: [
      { path: "home/.bun/install/global/node_modules/agent-yes/package.json", text: PKG() },
      {
        path: "proj/node_modules/agent-yes",
        link: "/home/.bun/install/global/node_modules/agent-yes",
      },
    ],
    root: "proj/node_modules/agent-yes",
    env: {},
  },
  {
    name: "an unreadable package.json",
    tree: [
      { path: "usr/lib/node_modules/agent-yes/package.json", text: "{" },
      { path: "usr/bin/ay", link: "../lib/node_modules/agent-yes/dist/agent-yes.js" },
    ],
    root: "usr/lib/node_modules/agent-yes",
    env: {},
  },
];

/** A fresh temporary directory, real path (macOS's /private). */
export function tempBase(prefix: string): string {
  return realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function envIn(base: string, env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, inBase(base, v)]));
}

function labelVectors(): LabelVector[] {
  return LABEL_LAYOUTS.map((v) => {
    const base = tempBase("fd-label-");
    try {
      buildTree(
        base,
        v.tree.map((e) => ("text" in e ? { ...e, text: inBase(base, e.text) } : e)),
      );
      return { ...v, expected: installLabelSpec(path.join(base, v.root), envIn(base, v.env)) };
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}

/** Windows layouts, written by hand from ts/globalInstaller.ts (npm's prefix and its .cmd shim). */
const LABEL_WINDOWS = [
  {
    name: "npm global, Windows",
    tree: [
      { path: "npm/node_modules/agent-yes/package.json", text: PKG() },
      {
        path: "npm/ay.cmd",
        text: '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\agent-yes\\dist\\agent-yes.js" %*\r\n',
      },
    ],
    root: "npm/node_modules/agent-yes",
    env: {},
    expected: "npm",
    windows: true,
  },
  {
    name: "a prefix whose .cmd names another package, Windows",
    tree: [
      { path: "npm/node_modules/agent-yes/package.json", text: PKG() },
      { path: "npm/ay.cmd", text: '"%dp0%\\node_modules\\other\\cli.js" %*\r\n' },
    ],
    root: "npm/node_modules/agent-yes",
    env: {},
    expected: "project",
    windows: true,
  },
];

const SPAWN_GATE: Parameters<typeof spawnGateState>[0][] = [
  { maxAgents: undefined, minFreeMb: undefined, ayHome: undefined, config: undefined },
  { maxAgents: "4", minFreeMb: undefined, ayHome: undefined, config: undefined },
  { maxAgents: " ", minFreeMb: undefined, ayHome: undefined, config: undefined },
  { maxAgents: "0", minFreeMb: undefined, ayHome: undefined, config: undefined },
  { maxAgents: "abc", minFreeMb: undefined, ayHome: undefined, config: undefined },
  { maxAgents: undefined, minFreeMb: "512", ayHome: undefined, config: undefined },
  { maxAgents: undefined, minFreeMb: undefined, ayHome: "", config: undefined },
  { maxAgents: undefined, minFreeMb: undefined, ayHome: undefined, config: "{}" },
  { maxAgents: undefined, minFreeMb: undefined, ayHome: undefined, config: '{"maxAgents":1}' },
  { maxAgents: undefined, minFreeMb: undefined, ayHome: undefined, config: '{"maxAgents":0}' },
  { maxAgents: undefined, minFreeMb: undefined, ayHome: undefined, config: '{"maxAgents":0.5}' },
  { maxAgents: undefined, minFreeMb: undefined, ayHome: undefined, config: '{"minFreeMb":100}' },
  { maxAgents: undefined, minFreeMb: undefined, ayHome: undefined, config: '{"maxAgents":"3"}' },
  { maxAgents: undefined, minFreeMb: undefined, ayHome: undefined, config: "[]" },
  { maxAgents: undefined, minFreeMb: undefined, ayHome: undefined, config: "{" },
  { maxAgents: undefined, minFreeMb: undefined, ayHome: undefined, config: null },
  { maxAgents: undefined, minFreeMb: undefined, ayHome: undefined, config: '{"spawnWaitMs":5}' },
];

/** Pids of the cwdOccupied vectors: 4242 is alive, every other pid is not. */
export const LIVE_PID = 4242;
const PIDS: { pids: string | null | undefined; noCwdWarn?: string; cwd: string }[] = [
  { pids: undefined, cwd: "/w/a" },
  { pids: null, cwd: "/w/a" },
  { pids: "", cwd: "/w/a" },
  { pids: '{"pid":4242,"cwd":"/w/a"}\n', cwd: "/w/a" },
  { pids: '{"pid":4242,"cwd":"/w/a"}\n', cwd: "/w/a", noCwdWarn: "1" },
  { pids: '{"pid":4242,"cwd":"/w/b"}\n', cwd: "/w/a" },
  { pids: '{"pid":4243,"cwd":"/w/a"}\n', cwd: "/w/a" },
  { pids: '{"pid":4242,"cwd":"/w/a"}\n{"pid":4242,"status":"exited"}\n', cwd: "/w/a" },
  { pids: '{"pid":4242,"cwd":"/w/b"}\n{"pid":4242,"cwd":"/w/a"}\n', cwd: "/w/a" },
  { pids: '{"pid":4242,"cwd":"/w/a/"}\n', cwd: "/w/a" },
  { pids: '{"pid":4242,"cwd":"/w/./b/../a"}\n', cwd: "/w/a" },
  { pids: 'garbage\n{"pid":"4242","cwd":"/w/a"}\n  \n', cwd: "/w/a" },
  { pids: '{"pid":4242}\n', cwd: "/w/a" },
  { pids: '{"pid":4242,"cwd":"a"}\n', cwd: "/w" },
  { pids: '{"pid":0,"cwd":"/w/a"}\n', cwd: "/w/a" },
  { pids: '{"pid":-5,"cwd":"/w/a"}\n', cwd: "/w/a" },
];

function cwdVectors() {
  return PIDS.map((v) => ({
    ...v,
    pids: v.pids === undefined ? "absent" : v.pids,
    live: [LIVE_PID],
    expected: cwdOccupiedState({
      noCwdWarn: v.noCwdWarn,
      pids: v.pids,
      alive: (pid) => pid === LIVE_PID,
      cwd: v.cwd,
    }),
  }));
}

const SCHEMA = '"$schema":"https://example.com/s.json"';
const YAML_SCHEMA = "# yaml-language-server: $schema=https://example.com/s.json\n";
const CONFIGS: { name: string; legacyTs?: boolean; files: ConfigFile[] }[] = [
  { name: "none", files: [] },
  { name: "legacy config.ts", legacyTs: true, files: [] },
  {
    name: "json with schema",
    files: [{ place: "home", name: ".agent-yes.config.json", text: `{${SCHEMA}}` }],
  },
  {
    name: "json without schema",
    files: [{ place: "cwd", name: ".agent-yes.config.json", text: "{}" }],
  },
  {
    name: "json in dist, no schema needed",
    files: [{ place: "dist", name: ".agent-yes.config.json", text: "{}" }],
  },
  { name: "json broken", files: [{ place: "home", name: ".agent-yes.config.json", text: "{" }] },
  { name: "json array", files: [{ place: "home", name: ".agent-yes.config.json", text: "[]" }] },
  { name: "unreadable", files: [{ place: "cwd", name: ".agent-yes.config.yml", text: null }] },
  {
    name: "extra cli",
    files: [
      { place: "home", name: ".agent-yes.config.json", text: `{${SCHEMA},"clis":{"mycli":{}}}` },
    ],
  },
  {
    name: "patterns",
    files: [
      {
        place: "home",
        name: ".agent-yes.config.json",
        text: `{${SCHEMA},"clis":{"claude":{"ready":["x"]}}}`,
      },
    ],
  },
  {
    name: "defaultArgs not strings",
    files: [
      {
        place: "home",
        name: ".agent-yes.config.json",
        text: `{${SCHEMA},"clis":{"claude":{"defaultArgs":[1]}}}`,
      },
    ],
  },
  {
    name: "defaultArgs stream",
    files: [
      {
        place: "home",
        name: ".agent-yes.config.json",
        text: `{${SCHEMA},"clis":{"claude":{"defaultArgs":["--output-format=stream-json"]},"codex":{"defaultArgs":["-m","x"]}}}`,
      },
    ],
  },
  {
    name: "clis not a mapping",
    files: [{ place: "home", name: ".agent-yes.config.json", text: `{${SCHEMA},"clis":[]}` }],
  },
  {
    name: "cli entry not a mapping",
    files: [
      { place: "home", name: ".agent-yes.config.json", text: `{${SCHEMA},"clis":{"claude":3}}` },
    ],
  },
  {
    name: "clis null",
    files: [{ place: "home", name: ".agent-yes.config.json", text: `{${SCHEMA},"clis":null}` }],
  },
  {
    name: "yaml with schema",
    files: [
      {
        place: "cwd",
        name: ".agent-yes.config.yaml",
        text: `${YAML_SCHEMA}clis:\n  claude:\n    defaultArgs: [--model, opus]\n`,
      },
    ],
  },
  {
    name: "yaml without schema",
    files: [{ place: "cwd", name: ".agent-yes.config.yml", text: "clis: {}\n" }],
  },
  { name: "yaml empty", files: [{ place: "dist", name: ".agent-yes.config.yml", text: "" }] },
  {
    name: "yaml comments only",
    files: [{ place: "dist", name: ".agent-yes.config.yml", text: "# nothing\n" }],
  },
  {
    name: "yaml duplicate keys",
    files: [{ place: "dist", name: ".agent-yes.config.yml", text: "a: 1\na: 2\n" }],
  },
  {
    name: "yaml tab indentation",
    files: [{ place: "dist", name: ".agent-yes.config.yml", text: "clis:\n\tclaude: {}\n" }],
  },
  {
    name: "yaml anchors",
    files: [
      {
        place: "dist",
        name: ".agent-yes.config.yml",
        text: "base: &b {defaultArgs: [-x]}\nclis:\n  claude: *b\n",
      },
    ],
  },
  {
    name: "yaml merge key",
    files: [
      {
        place: "dist",
        name: ".agent-yes.config.yml",
        text: "base: &b {defaultArgs: [-x]}\nclis:\n  claude:\n    <<: *b\n",
      },
    ],
  },
  {
    name: "yaml two documents",
    files: [{ place: "dist", name: ".agent-yes.config.yml", text: "a: 1\n---\nb: 2\n" }],
  },
  {
    name: "yaml tag",
    files: [{ place: "dist", name: ".agent-yes.config.yml", text: "a: !!str 1\n" }],
  },
  {
    name: "yaml yes/no keys",
    files: [{ place: "dist", name: ".agent-yes.config.yml", text: "yes: no\n" }],
  },
  {
    name: "yaml numeric key",
    files: [{ place: "dist", name: ".agent-yes.config.yml", text: "1: a\n" }],
  },
  {
    name: "yaml scalar",
    files: [{ place: "dist", name: ".agent-yes.config.yml", text: "hello\n" }],
  },
  {
    name: "json first of three",
    files: [
      { place: "home", name: ".agent-yes.config.yml", text: "broken: [\n" },
      { place: "home", name: ".agent-yes.config.json", text: `{${SCHEMA}}` },
    ],
  },
];

/** The JSON value of a pattern key of T9, in the shape ts/configShared.ts compiles. */
export function patternValue(key: string): unknown {
  return key === "typingRespond" ? { y: ["x"] } : key === "resumeCommand" ? "x" : ["x"];
}

/** One vector per pattern key of T9, so that a key missing from a port's table fails a vector. */
const PATTERN_CONFIGS = () =>
  TABLES.patternKeys.map((key) => ({
    name: `pattern key ${key}`,
    files: [
      {
        place: "cwd" as const,
        name: ".agent-yes.config.json" as const,
        text: `{${SCHEMA},"clis":{"codex":${JSON.stringify({ [key]: patternValue(key) })}}}`,
      },
    ],
  }));

function configVectors() {
  return [...CONFIGS, ...PATTERN_CONFIGS()].map((c: (typeof CONFIGS)[number]) => ({
    ...c,
    legacyTs: Boolean(c.legacyTs),
    expected: configState({ legacyTs: Boolean(c.legacyTs), files: c.files }),
  }));
}

const JSONC: string[] = [
  "{}",
  "\uFEFF{}",
  '{"a":1,}',
  '{"a":[1,2,],}',
  "// c\n{}",
  "/* c */{}",
  "/* open {}",
  '{"a":"// not a comment"}',
  '{"a":"\\"/*"}',
  "[]",
  "1",
  "",
  "{",
  '{"a":1}\n// trailing',
  '{"a":1 /* x */ ,}',
  '{"a":"x",\n}',
];

function envFileVectors() {
  const sets: { files: Record<string, string | null>; nodeEnv?: string }[] = [
    { files: {} },
    { files: { ".env": "A=1\n" } },
    { files: { ".env.local": "PNPM_HOME=x\n" } },
    { files: { ".env.production": "B=1" } },
    { files: { ".env.staging": "B=1" } },
    { files: { ".env.staging": "B=1" }, nodeEnv: "staging" },
    { files: { ".env.test.local": "BUN_INSTALL_GLOBAL_DIR=/x" } },
    { files: { ".env": null } },
    { files: { ".env.example": "A=1" } },
  ];
  return sets.map((s) => ({ ...s, expected: envFilesState(s.files, s.nodeEnv) }));
}

function bunStartVectors() {
  const base: BunStartInput = {
    cwdBunfig: false,
    xdgConfigHome: null,
    xdgBunfig: false,
    homeBunfig: false,
    env: {},
    configFiles: [],
  };
  const sets: { input: BunStartInput; platform: Platform }[] = [
    { input: base, platform: "linux" },
    { input: { ...base, cwdBunfig: true }, platform: "linux" },
    { input: { ...base, xdgConfigHome: "/x", xdgBunfig: true }, platform: "linux" },
    { input: { ...base, xdgConfigHome: null, xdgBunfig: true }, platform: "linux" },
    { input: { ...base, homeBunfig: true }, platform: "darwin" },
    { input: { ...base, env: { BUN_OPTIONS: "--preload x" } }, platform: "linux" },
    { input: { ...base, env: { BUN_INSTALL: "/b" } }, platform: "linux" },
    { input: { ...base, env: { NODE_ENV: "production" } }, platform: "linux" },
    { input: { ...base, env: { NODE_OPTIONS: "" } }, platform: "linux" },
    { input: { ...base, env: { MIMALLOC_VERBOSE: "1" } }, platform: "linux" },
    { input: { ...base, env: { ICU_DATA: "/i" } }, platform: "linux" },
    { input: { ...base, env: { bun_options: "x" } }, platform: "win32" },
    { input: { ...base, env: { bun_options: "x" } }, platform: "linux" },
    { input: { ...base, configFiles: [{ "package.json": '{"name":"x",}' }] }, platform: "linux" },
    { input: { ...base, configFiles: [{}, { "tsconfig.json": "{" }] }, platform: "linux" },
    { input: { ...base, configFiles: [{ "jsconfig.json": null }] }, platform: "linux" },
  ];
  return sets.map((s) => ({ ...s, expected: bunStartState(s.input, s.platform) }));
}

const HOME_DIRS: { name: string; tree: TreeEntry[] }[] = [
  { name: "a directory", tree: [{ path: "h/.agent-yes", dir: true }] },
  { name: "a file", tree: [{ path: "h/.agent-yes", text: "" }] },
  {
    name: "a link to a directory",
    tree: [
      { path: "d", dir: true },
      { path: "h/.agent-yes", link: "/d" },
    ],
  },
  { name: "a dangling link", tree: [{ path: "h/.agent-yes", link: "/missing" }] },
  { name: "nothing", tree: [{ path: "h", dir: true }] },
];

function homeDirVectors() {
  return HOME_DIRS.map((v) => {
    const base = tempBase("fd-home-");
    try {
      buildTree(base, v.tree);
      return { ...v, expected: homeDirState(path.join(base, "h")) };
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}

const EXE_DIRS: { name: string; tree: TreeEntry[] }[] = [
  { name: "nothing", tree: [{ path: "e", dir: true }] },
  { name: "json", tree: [{ path: "e/.agent-yes.config.json", text: "{}" }] },
  { name: "yaml", tree: [{ path: "e/.agent-yes.config.yaml", text: "" }] },
  { name: "a dangling link", tree: [{ path: "e/.agent-yes.config.yml", link: "/missing" }] },
  { name: "another name", tree: [{ path: "e/agent-yes.config.json", text: "{}" }] },
];

function exeDirVectors() {
  return EXE_DIRS.map((v) => {
    const base = tempBase("fd-exe-");
    try {
      buildTree(base, v.tree);
      return { ...v, expected: exeDirConfigState(path.join(base, "e")) };
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}

const RESOLVE: [string, string][] = [
  ["/w", "/w/a"],
  ["/w", "a"],
  ["/w", "./a/"],
  ["/w", "a/../b"],
  ["/w/x", "../../../a"],
  ["/w", ""],
  ["/w", "/a//b/./c/.."],
  ["/", "."],
];

/** Whether the sections built from real directory trees can be generated here. */
export const REAL_TREES = process.platform !== "win32";

/** The sections built from real trees (generated off Windows only). */
export const TREE_SECTIONS = ["installLabel", "homeDir", "exeDirConfig"] as const;

/** probes.json as a value. Off Windows the tree sections are built for real; on Windows they are omitted. */
export function probesVectors(): Record<string, unknown> {
  return {
    format: 1,
    generator: "ts/frontDoor/corpus.ts",
    seed: SEED,
    compareVersions: compareVersionVectors(),
    update: updateVectors(),
    ...(REAL_TREES ? { installLabel: [...labelVectors(), ...LABEL_WINDOWS] } : {}),
    spawnGate: SPAWN_GATE.map((s) => ({
      ...s,
      maxAgents: s.maxAgents ?? null,
      minFreeMb: s.minFreeMb ?? null,
      ayHome: s.ayHome ?? null,
      config: s.config === undefined ? "absent" : s.config,
      expected: spawnGateState(s),
    })),
    cwdOccupied: cwdVectors(),
    config: configVectors(),
    jsoncLite: JSONC.map((t) => [t, jsoncLiteOk(t)]),
    envFiles: envFileVectors(),
    bunStart: bunStartVectors(),
    ...(REAL_TREES ? { homeDir: homeDirVectors(), exeDirConfig: exeDirVectors() } : {}),
    resolve: RESOLVE.map(([cwd, p]) => [cwd, p, resolvePosix(cwd, p)]),
  };
}

export function probesText(): string {
  return JSON.stringify(probesVectors(), null, 1) + "\n";
}

// ---------------------------------------------------------------------------
// sources.txt
// ---------------------------------------------------------------------------

/** The files whose logic the front door re-implements instead of calling. */
export const MIRRORED_SOURCES = [
  "agent-yes.config.ts",
  "ts/agentYesHome.ts",
  "ts/cli.ts",
  "ts/commandModules.ts",
  "ts/configLoader.ts",
  "ts/configShared.ts",
  "ts/cwdConflictWarn.ts",
  "ts/cwdGuard.ts",
  "ts/execReplace.ts",
  "ts/globalInstaller.ts",
  "ts/globalPidIndex.ts",
  "ts/launchRuntime.ts",
  "ts/logger.ts",
  "ts/nativeMigration.ts",
  "ts/postbuild.ts",
  "ts/spawnGate.ts",
  "ts/spawnerAncestry.ts",
  "ts/tray.ts",
  "ts/versionChecker.ts",
  "ts/workspaceConfig.ts",
];

/** sha256 of a file's text with every \r\n made \n. */
export function sourceHash(file: string): string {
  const text = readFileSync(path.join(REPO_ROOT, file), "utf8").replace(/\r\n/g, "\n");
  return createHash("sha256").update(text).digest("hex");
}

export function sourcesText(): string {
  return (
    [...MIRRORED_SOURCES]
      .sort()
      .map((f) => `${sourceHash(f)}  ${f}`)
      .join("\n") + "\n"
  );
}

// ---------------------------------------------------------------------------

function main(): void {
  if (!process.argv.includes("--write")) {
    process.stderr.write("usage: bun ts/frontDoor/corpus.ts --write\n");
    process.exit(2);
  }
  if (!REAL_TREES) {
    process.stderr.write(
      "corpus.ts --write builds real directory trees: run it on Linux or macOS\n",
    );
    process.exit(2);
  }
  mkdirSync(FIXTURE_DIR, { recursive: true });
  const cases = corpus();
  writeFileSync(path.join(FIXTURE_DIR, "decisions.jsonl"), decisionsText(cases));
  writeFileSync(path.join(FIXTURE_DIR, "probes.json"), probesText());
  writeFileSync(path.join(FIXTURE_DIR, "sources.txt"), sourcesText());
  for (const [file, text] of Object.entries(HELP_FILES))
    writeFileSync(path.join(REPO_ROOT, file), text());
  process.stdout.write(
    `wrote ${cases.length} cases, probes.json and sources.txt to ${FIXTURE_DIR}, and ${Object.keys(HELP_FILES).join(", ")}\n`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
