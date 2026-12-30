#!/usr/bin/env bun
/**
 * The front door's end-to-end comparison (docs/front-door.md, "The end-to-end
 * comparison").
 *
 *   bun tests/front-door/e2e.ts --native none --runner <agent-yes runner> [--report <file>] [--keep]
 *   bun tests/front-door/e2e.ts --native none --only entry
 *
 * It lays out an installed package in a temporary directory T, in bun's global
 * layout, with the runner as the platform package's file, and runs the same
 * command lines on two legs, each in a home and a working directory of its
 * own, with an environment built from nothing. The stand-in CLI
 * (stand-in-cli.py, installed as `claude`) records everything about the
 * process the runner starts; the two legs' records, transcripts, exit codes,
 * files and process trees must agree.
 *
 * `--native none` (pull request A): both legs are the JavaScript command
 * (`T/bin-js/ay`, a link to dist/agent-yes.js). That proves the comparison
 * itself before there is a second implementation to compare. A control run
 * with AGENT_YES_NO_EXEC=1 must show a difference (bun stays above the
 * agent), or the script fails. The same run measures what pull request B
 * needs: what the runner inherits from bun against a runner started directly,
 * whether NODE_ENV changes anything, and what reaches the agent of a variable
 * whose value is not UTF-8.
 *
 * The entry check (`--only entry`, and part of every run on Linux): sampled
 * decisions of tests/fixtures/front-door/decisions.jsonl, run through the
 * built entry under bun with a stand-in runner that records its arguments.
 *
 *   bun tests/front-door/e2e.ts --native <agent-yes binary> [--launcher <launcher.cjs>] [--only matrix|relink|compare]

 * `--native <binary>` (pull request B): the binary is the platform package's
 * file and, hard-linked, the command `T/pm/bin/ay`. The JavaScript leg
 * (`T/bin-js/ay`) and the native leg run the same command lines and must
 * agree; the native leg must have started natively (no hand-back line) where
 * docs/front-door.md says so. Then the hand-back matrix: a root whose
 * `dist/agent-yes.js` only prints its arguments, through which every state
 * rule must hand back with its own reason code, and the all-clear state must
 * not. With `--launcher` (rustify's templates/npm/launcher.cjs), the relink
 * leg: the launcher's first run makes the command the binary, the
 * JavaScript's step after an update makes it the binary again, and the
 * binary then answers without bun on PATH.
 *
 * Nothing outside T is read for state or written. Linux and macOS only.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isNativeSubcommand } from "../../ts/frontDoor/reference.ts";

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(HERE, "..", "..");
const KEY = `${process.platform === "android" ? "linux" : process.platform}-${process.arch}`;

/** The banner line of the JavaScript (ts/logger.ts), docs/front-door.md "The banner line". */
export const BANNER = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d \[[^\]]*info[^\]]*\]: agent-yes v/;
/** ANSI escape sequences, for reading a terminal's transcript line by line. */
// oxlint-disable-next-line no-control-regex
const ANSI =
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>78DEHM]/g;
export const plain = (s: string) => s.replace(ANSI, "").replace(/\r/g, "");

// ---------------------------------------------------------------------------
// The layout
// ---------------------------------------------------------------------------

export interface Layout {
  T: string;
  version: string;
  /** The package's directory. */
  root: string;
  /** The platform package's runner file. */
  runner: string;
  /** The leg's bin directory: `T/bin-js` holds `ay -> <root>/dist/agent-yes.js`. */
  binJs: string;
  /** `T/bin`: the stand-in CLI. */
  bin: string;
  bun: string;
}

/** A fresh temporary directory, real path. */
export function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/**
 * An installed package under `<dir>/install/global/node_modules/agent-yes`
 * (bun's global layout, label "bun"), whose platform package holds `runner`.
 */
export function buildRoot(
  dir: string,
  version: string,
  runner: string,
): { root: string; runnerCopy: string } {
  const modules = path.join(dir, "install", "global", "node_modules");
  const root = path.join(modules, "agent-yes");
  mkdirSync(root, { recursive: true });
  const pkg = JSON.parse(readFileSync(path.join(REPO, "package.json"), "utf8"));
  pkg.version = version;
  pkg.bin = { ...pkg.bin, ay: "rustify/ay" };
  pkg.rustify = {
    bins: { ay: "agent-yes-native" },
    rootEnv: "AGENT_YES_PACKAGE_ROOT",
    launcher: 5,
    mode: "hybrid",
    helper: { "agent-yes-native": 7 },
    js: { ay: "dist/agent-yes.js" },
    extra: [],
  };
  pkg.optionalDependencies = {
    ...pkg.optionalDependencies,
    [`agent-yes-${KEY}`]: `npm:agent-yes@${version}-${KEY}`,
  };
  writeFileSync(path.join(root, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  cpSync(path.join(REPO, "dist"), path.join(root, "dist"), { recursive: true });
  for (const f of ["default.config.yaml", "agent-yes.config.schema.json"])
    copyFileSync(path.join(REPO, f), path.join(root, f));
  symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"));
  const pp = path.join(modules, `agent-yes-${KEY}`);
  mkdirSync(path.join(pp, "bin"), { recursive: true });
  writeFileSync(
    path.join(pp, "package.json"),
    JSON.stringify({ name: "agent-yes", version: `${version}-${KEY}` }) + "\n",
  );
  const runnerCopy = path.join(pp, "bin", "agent-yes-native");
  copyFileSync(runner, runnerCopy);
  chmodSync(runnerCopy, 0o755);
  mkdirSync(path.join(root, "rustify"));
  writeFileSync(path.join(root, "rustify", "package.json"), '{"type":"commonjs"}\n');
  // What the launcher leaves at the command's place: a hard link to the platform package's file.
  linkSync(runnerCopy, path.join(root, "rustify", "ay"));
  mkdirSync(path.join(dir, "bin"), { recursive: true });
  symlinkSync("../install/global/node_modules/agent-yes/rustify/ay", path.join(dir, "bin", "ay"));
  return { root, runnerCopy };
}

/** The version a runner reports (`agent-yes <version> rust (<build>)`). */
export function runnerVersion(runner: string): string {
  const out = spawnSync(runner, ["--version"], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin" },
  });
  const m = /agent-yes v?(\S+)/.exec(`${out.stdout}${out.stderr}`);
  if (!m) throw new Error(`cannot read the version of ${runner}: ${out.stdout}${out.stderr}`);
  return m[1]!;
}

/** T with the package laid out in bun's global layout, today's command and the stand-in CLI. */
export function buildLayout(runner: string, version: string): Layout {
  const T = tempDir("front-door-e2e-");
  const { root, runnerCopy } = buildRoot(path.join(T, "pm"), version, runner);
  const binJs = path.join(T, "bin-js");
  mkdirSync(binJs);
  symlinkSync(path.join(root, "dist", "agent-yes.js"), path.join(binJs, "ay"));
  const bin = path.join(T, "bin");
  mkdirSync(bin);
  copyFileSync(path.join(HERE, "stand-in-cli.py"), path.join(bin, "claude"));
  chmodSync(path.join(bin, "claude"), 0o755);
  return { T, version, root, runner: runnerCopy, binJs, bin, bun: process.execPath };
}

/** A home directory as 10.6 prepares it: .agent-yes, the migration marker, a fresh update cache. */
export function prepareHome(home: string, version: string): void {
  mkdirSync(path.join(home, ".agent-yes"), { recursive: true });
  writeFileSync(path.join(home, ".agent-yes", "native-migration-1"), `${version}\n`);
  mkdirSync(path.join(home, ".cache", "agent-yes"), { recursive: true });
  writeFileSync(
    path.join(home, ".cache", "agent-yes", "update-check.json"),
    JSON.stringify({ checkedAt: Date.now(), latestVersion: version }),
  );
}

/** The environment of a run, built from nothing. */
export function baseEnv(layout: Layout, legBin: string, home: string): Record<string, string> {
  return {
    PATH: [layout.bin, legBin, path.dirname(layout.bun), "/usr/bin", "/bin"].join(":"),
    HOME: home,
    TERM: "xterm-256color",
    LANG: "C.UTF-8",
    // The runs capture stdout, and a start whose stdout is not a terminal is
    // detached (S6) unless it opts into the foreground. The S6 rows of the
    // hand-back matrix unset it.
    AGENT_YES_ATTACH: "1",
  };
}

// ---------------------------------------------------------------------------
// One run
// ---------------------------------------------------------------------------

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** The pid of the process the script started (pty-run's child with a terminal). */
  started: number;
  probe: Record<string, any> | null;
  homeFiles: string[];
  workFiles: string[];
  pids: Record<string, unknown>[];
  updateCache: string | null;
  /** update-check.json before the run. */
  updateCacheBefore: string | null;
  timedOut: boolean;
}

export interface RunOptions {
  /** The program and its arguments. */
  argv: string[];
  /**
   * Bytes that are not UTF-8 in an argument: each `\u00ff` in an argument is
   * written as the byte ff by a `sh -c` wrapper (the script's runtime takes
   * strings only).
   */
  rawArgs?: boolean;
  env: Record<string, string>;
  cwd: string;
  home: string;
  tty: boolean;
  /** Wrap the start in `sh -c` that exports FRONT_DOOR_E2E_RAW as the bytes ff fe. */
  rawVariable?: boolean;
  /** Stop waiting for a probe: for runs that start no agent. */
  noAgent?: boolean;
  timeoutMs?: number;
  /**
   * The banner measurement: give the command a FIFO as stdout (`… | cat`)
   * instead of the socket that a spawn with stdio "pipe" gives under bun.
   */
  fifo?: boolean;
  /** Write here the kind of the command's own stdout (STDOUT_KIND), as the command itself finds it. */
  stdoutKindFile?: string;
}

/** The kinds of stdout the banner rules tell apart (docs/front-door.md, "The banner line"). */
export type StdoutKind = "terminal" | "fifo" | "socket" | "other";

/** POSIX sh that sets k to the kind of its own stdout: what the command it then execs inherits. */
const STDOUT_KIND =
  "if [ -t 1 ]; then k=terminal; elif [ -p /dev/stdout ]; then k=fifo; elif [ -S /dev/stdout ]; then k=socket; else k=other; fi";

function filesUnder(dir: string, base = dir): string[] {
  const out: string[] = [];
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries.sort()) {
    const p = path.join(dir, name);
    out.push(path.relative(base, p));
    try {
      if (statSync(p).isDirectory()) out.push(...filesUnder(p, base));
    } catch {}
  }
  return out;
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

export async function runOnce(o: RunOptions): Promise<RunResult> {
  mkdirSync(o.cwd, { recursive: true });
  const updateCacheBefore = readText(path.join(o.home, ".cache", "agent-yes", "update-check.json"));
  const pidFile = path.join(path.dirname(o.cwd), `${path.basename(o.cwd)}.pid`);
  let argv = o.argv;
  if (o.rawArgs) {
    // Each U+00FF of an argument becomes the byte ff; the rest is quoted as it is.
    const quote = (t: string) => `'${t.replace(/'/g, "'\\''")}'`;
    const words = argv.map((a) => a.split("\u00ff").map(quote).join(`"$(printf '\\377')"`));
    argv = ["/bin/sh", "-c", `exec ${words.join(" ")}`];
  }
  if (o.rawVariable)
    argv = [
      "/bin/sh",
      "-c",
      `FRONT_DOOR_E2E_RAW="$(printf '\\377\\376')"; export FRONT_DOOR_E2E_RAW; exec "$@"`,
      "sh",
      ...argv,
    ];
  if (o.stdoutKindFile !== undefined || o.fifo) {
    // kf is a variable of the shell, not of the environment: the command sees nothing of it.
    const check = o.stdoutKindFile !== undefined ? `${STDOUT_KIND}; printf %s "$k" >"$kf"; ` : "";
    const script = o.fifo
      ? `kf=$1; shift; { ${check}exec "$@"; } | cat`
      : `kf=$1; shift; ${check}exec "$@"`;
    argv = ["/bin/sh", "-c", script, "sh", o.stdoutKindFile ?? "", ...argv];
  }
  if (o.tty) argv = ["python3", path.join(HERE, "pty-run.py"), pidFile, ...argv];
  const child = spawn(argv[0]!, argv.slice(1), {
    cwd: o.cwd,
    env: o.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let changed = Date.now();
  child.stdout!.on("data", (d) => {
    stdout += d;
    changed = Date.now();
  });
  child.stderr!.on("data", (d) => {
    stderr += d;
    changed = Date.now();
  });
  const exited = new Promise<number | null>((resolve) =>
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 128 : null))),
  );
  let done = false;
  let code: number | null = null;
  void exited.then((c) => {
    done = true;
    code = c;
  });
  // The pid the stand-in stops its walk at.
  let started = o.tty ? 0 : child.pid!;
  // Generous: on a loaded machine bun alone can take tens of seconds to start.
  const deadline = Date.now() + (o.timeoutMs ?? 180_000);
  let timedOut = false;
  const probeFile = path.join(o.cwd, "probe.json");
  for (;;) {
    if (!started && existsSync(pidFile)) started = Number(readFileSync(pidFile, "utf8")) || 0;
    // (A run may remove its own working directory: the hand-back matrix's cwd-gone
    // row. It can go between the check and the write; macOS then fails the open
    // with EINVAL.)
    if (started && existsSync(o.cwd) && !existsSync(path.join(o.cwd, "stop-pid")))
      try {
        writeFileSync(path.join(o.cwd, "stop-pid"), String(started));
      } catch (e) {
        if (existsSync(o.cwd)) throw e;
      }
    if (done) break;
    if (
      !o.noAgent &&
      existsSync(probeFile) &&
      Date.now() - changed >= 300 &&
      !existsSync(path.join(o.cwd, "release"))
    )
      writeFileSync(path.join(o.cwd, "release"), "");
    if (Date.now() > deadline) {
      timedOut = true;
      child.kill("SIGKILL");
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  code = await exited;
  // The stand-in may still be waiting when the runner went first.
  if (existsSync(o.cwd) && !existsSync(path.join(o.cwd, "release")))
    writeFileSync(path.join(o.cwd, "release"), "");
  const pidsText = readText(path.join(o.home, ".agent-yes", "pids.jsonl"));
  const pids = (pidsText ?? "")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return { unparsed: l };
      }
    });
  const probeText = readText(probeFile);
  return {
    code,
    stdout,
    stderr,
    started,
    probe: probeText ? JSON.parse(probeText) : null,
    homeFiles: filesUnder(o.home),
    workFiles: filesUnder(o.cwd),
    pids,
    updateCache: readText(path.join(o.home, ".cache", "agent-yes", "update-check.json")),
    updateCacheBefore,
    timedOut,
  };
}

// ---------------------------------------------------------------------------
// Comparing two runs
// ---------------------------------------------------------------------------

interface Leg {
  name: string;
  home: string;
  work: string;
  bin: string;
}

/** Paths, pids and times replaced by tags. */
function tagger(layout: Layout, leg: Leg, r: RunResult) {
  const pairs: [string, string][] = [
    [leg.work, "<WORK>"],
    [leg.home, "<HOME>"],
    [leg.bin, "<LEGBIN>"],
    [layout.T, "<T>"],
  ];
  const pids = new Map<number, string>();
  if (r.started) pids.set(r.started, "<STARTED>");
  if (r.probe?.pid) pids.set(r.probe.pid, "<AGENT>");
  const sessions = new Map<string, string>();
  const text = (s: string) => {
    let out = s;
    for (const [from, to] of pairs) out = out.split(from).join(to);
    out = out.replace(/\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(\.\d+)?Z?/g, "<TIME>");
    // Each leg starts at a different time. Preserve sibling relationships and
    // session counts while ignoring the timestamp chosen for a log filename.
    out = out.replace(
      /(\.agent-yes[/\\])(\d{8}\.\d{6}\.\d{3}Z)(?=\.(?:raw\.log|log|lines\.log|debug\.log|session\.json|events\.jsonl|native\.jsonl)\b)/g,
      (_match, dir: string, stamp: string) => {
        if (!sessions.has(stamp)) sessions.set(stamp, `<SESSION-${sessions.size + 1}>`);
        return dir + sessions.get(stamp);
      },
    );
    // Not the build number of a CI version (1.2.3-ci.1111), which can equal a pid.
    for (const [pid, tag] of pids)
      out = out.replace(new RegExp(`(?<!-ci\\.)\\b${pid}\\b`, "g"), tag);
    return out;
  };
  const value = (v: unknown, key = ""): unknown => {
    // Numbers that can equal a pid: a Mac allows a user 2,088 processes.
    if (key === "limits") return v;
    // A random id per session (pids.jsonl agent_id).
    if (typeof v === "string") return key === "agent_id" ? "<ID>" : text(v);
    if (typeof v === "number") {
      if (pids.has(v)) return pids.get(v);
      if (/(_at|At|time|Time|ts)$/.test(key) || v > 1e12) return "<TIME>";
      if (key === "duration_ms" || key === "uptime_ms") return "<MS>";
      return v;
    }
    if (Array.isArray(v)) return v.map((x) => value(x, key));
    if (v && typeof v === "object")
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [text(k), value(x, k)]));
    return v;
  };
  return { text, value };
}

/** The transcript as compared: both streams, plain text, tags, the banner line left out. */
function transcript(r: RunResult, tag: (s: string) => string): string[] {
  return (
    plain(`${r.stdout}\n--- stderr ---\n${r.stderr}`)
      .split("\n")
      .map((l) => l.trimEnd())
      .filter((l) => l && !BANNER.test(l))
      // The trace lines of a hand-back (written under RUSTIFY_HANDBACK_TRACE on
      // the native leg only): item 6 reads them, the transcript leaves them out.
      .filter((l) => !/^agent-yes: hand-back: \S+$/.test(l) && l !== HELPER_LINE)
      .map(tag)
  );
}

/** The probe as compared: everything but the walk up the ancestors (item 5 reads that). */
function comparableProbe(r: RunResult, value: (v: unknown) => unknown, ignoreEnv: string[] = []) {
  if (!r.probe) return null;
  const {
    ancestors: _a,
    parentSignals: _s,
    parentLimits: _l,
    parentFdFlags: _f,
    ...rest
  } = r.probe;
  const env = Object.fromEntries(
    Object.entries(rest.env as Record<string, string>).filter(([k]) => !ignoreEnv.includes(k)),
  );
  return value({ ...rest, env });
}

export interface Difference {
  item: string;
  detail: string;
}

/** Items 1 to 5 of the comparison. */
export function compareRuns(
  layout: Layout,
  a: { leg: Leg; r: RunResult },
  b: { leg: Leg; r: RunResult },
  ignoreEnv: string[] = [],
): Difference[] {
  const ta = tagger(layout, a.leg, a.r);
  const tb = tagger(layout, b.leg, b.r);
  const out: Difference[] = [];
  const pa = JSON.stringify(comparableProbe(a.r, ta.value, ignoreEnv), null, 1);
  const pb = JSON.stringify(comparableProbe(b.r, tb.value, ignoreEnv), null, 1);
  if (pa !== pb) out.push({ item: "1 probe", detail: firstDifference(pa, pb) });
  if (a.r.code !== b.r.code)
    out.push({ item: "2 exit code", detail: `${a.r.code} != ${b.r.code}` });
  const xa = transcript(a.r, ta.text).join("\n");
  const xb = transcript(b.r, tb.text).join("\n");
  if (xa !== xb) out.push({ item: "3 transcript", detail: firstDifference(xa, xb) });
  const fa = { home: files(a.r.homeFiles, ta.text), work: files(a.r.workFiles, ta.text) };
  const fb = { home: files(b.r.homeFiles, tb.text), work: files(b.r.workFiles, tb.text) };
  if (fa.home !== fb.home) out.push({ item: "4 home files", detail: `${fa.home} != ${fb.home}` });
  if (fa.work !== fb.work) out.push({ item: "4 work files", detail: `${fa.work} != ${fb.work}` });
  if (a.r.updateCache !== a.r.updateCacheBefore || b.r.updateCache !== b.r.updateCacheBefore)
    out.push({ item: "4 update-check.json", detail: "changed by the run" });
  const ra = JSON.stringify(ta.value(a.r.pids));
  const rb = JSON.stringify(tb.value(b.r.pids));
  if (ra !== rb) out.push({ item: "4 pids.jsonl", detail: firstDifference(ra, rb) });
  const tree = (r: RunResult) =>
    r.probe
      ? `parent ${r.probe.ppid === r.started ? "is" : "is not"} the started process; bun above: ${(r.probe.ancestors as { comm?: string }[]).some((x) => x.comm === "bun")}`
      : "no probe";
  if (tree(a.r) !== tree(b.r))
    out.push({ item: "5 process tree", detail: `${tree(a.r)} != ${tree(b.r)}` });
  return out;
}

/**
 * File names as compared: tags for pids and paths, and bun's own transpiler
 * cache left out, the directories that hold it included: bun makes them when
 * it starts, and a native start runs no bun. The cache is keyed by content and
 * filled as bun goes: `.bun/install/cache` on Linux, `Library/Caches/bun` on
 * macOS.
 */
const BUN_CACHES = [path.join(".bun", "install", "cache"), path.join("Library", "Caches", "bun")];
/** By path segments: the cache, a file under it, or a directory that holds it. */
const within = (f: string, dir: string) => f === dir || f.startsWith(dir + path.sep);
const inBunCache = (f: string) => BUN_CACHES.some((cache) => within(f, cache) || within(cache, f));
function files(list: string[], tag: (s: string) => string): string {
  return list
    .filter((f) => !inBunCache(f))
    .map(tag)
    .sort()
    .join(",");
}

function firstDifference(a: string, b: string): string {
  const la = a.split("\n");
  const lb = b.split("\n");
  const i = la.findIndex((l, n) => l !== lb[n]);
  const n = i === -1 ? la.length : i;
  return `line ${n + 1}: ${JSON.stringify(la[n] ?? "<end>")} != ${JSON.stringify(lb[n] ?? "<end>")}`;
}

/** Item 5 by itself: the agent's parent is the started process, and no bun is above it. */
export function treeHolds(r: RunResult): boolean {
  return (
    r.probe !== null &&
    r.probe.ppid === r.started &&
    !(r.probe.ancestors as { comm?: string }[]).some((x) => x.comm === "bun")
  );
}

// ---------------------------------------------------------------------------
// The entry check
// ---------------------------------------------------------------------------

interface FixtureLine {
  id: string;
  args: string[];
  probes: Record<string, unknown>;
  outcome: string;
  runnerArgs?: string[];
  stdout?: string;
}

/** Cases of the decisions fixture at even steps through the file. */
export function sample(lines: FixtureLine[], n: number): FixtureLine[] {
  if (lines.length <= n) return lines;
  const step = lines.length / n;
  return Array.from({ length: n }, (_, i) => lines[Math.floor(i * step)]!);
}

async function pool<T, R>(items: T[], width: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = Array.from({ length: items.length });
  let next = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

/**
 * Sampled decisions against the built entry under bun, with a stand-in runner
 * that writes its arguments, each followed by a NUL byte, to $FRONT_DOOR_STUB_OUT.
 */
export async function entryCheck(log: (s: string) => void): Promise<string[]> {
  const T = tempDir("front-door-entry-");
  try {
    const version = JSON.parse(readFileSync(path.join(REPO, "package.json"), "utf8"))
      .version as string;
    const stub = path.join(T, "stub-runner");
    writeFileSync(
      stub,
      '#!/bin/sh\n: > "$FRONT_DOOR_STUB_OUT"\nfor a in "$@"; do printf \'%s\\0\' "$a" >> "$FRONT_DOOR_STUB_OUT"; done\nexit 0\n',
    );
    chmodSync(stub, 0o755);
    const { root } = buildRoot(path.join(T, "pm"), version, stub);
    const binJs = path.join(T, "bin-js");
    mkdirSync(binJs);
    symlinkSync(path.join(root, "dist", "agent-yes.js"), path.join(binJs, "ay"));
    const home = path.join(T, "home");
    prepareHome(home, version);
    const layout: Layout = {
      T,
      version,
      root,
      runner: stub,
      binJs,
      bin: path.join(T, "bin"),
      bun: process.execPath,
    };

    const lines = readFileSync(path.join(REPO, "tests/fixtures/front-door/decisions.jsonl"), "utf8")
      .trimEnd()
      .split("\n")
      .slice(1)
      .map((l) => JSON.parse(l) as FixtureLine)
      .filter((c) => Object.keys(c.probes).length === 0);
    // Exclude native Rust subcommands: the native front door handles them
    // in-process, whereas the JS entry (dist/agent-yes.js) runs subcommands
    // in TypeScript rather than spawning the Rust runner.
    const natives = lines.filter(
      (c) => c.outcome === "native" && !isNativeSubcommand(c.runnerArgs!),
    );
    const chosen = new Map<string, FixtureLine>();
    for (const c of sample(natives, 300)) chosen.set(c.id, c);
    for (const c of natives.filter((c) => c.id.startsWith("E-"))) chosen.set(c.id, c);
    // The fixture describes the PTY transport after module resolution.
    // This stand-in records the very first runner invocation. A first-word
    // module owns the entire tail, including literal version and CLI flags.
    // Exercise every such case, even ones outside the transport sample.
    for (const c of lines) {
      if (c.args[0] === "codex-cloud")
        chosen.set(c.id, {
          ...c,
          outcome: "native",
          runnerArgs: ["--cli=ay-mod-v1", "--", "run", ...c.args],
        });
    }
    const answers = sample(
      lines.filter((c) => c.outcome === "answer" && !chosen.has(c.id)),
      30,
    );
    log(`entry check: ${chosen.size} native cases, ${answers.length} version lines`);

    const failures: string[] = [];
    let n = 0;
    await pool([...chosen.values(), ...answers], 4, async (c) => {
      const i = n++;
      const cwd = path.join(T, "work", String(i));
      const out = path.join(T, "stub-out", String(i));
      mkdirSync(path.dirname(out), { recursive: true });
      const env = { ...baseEnv(layout, binJs, home), FRONT_DOOR_STUB_OUT: out };
      const r = await runOnce({
        argv: [path.join(binJs, "ay"), ...c.args],
        env,
        cwd,
        home,
        tty: false,
        noAgent: true,
        timeoutMs: 30_000,
      });
      const said = `${r.stdout}${r.stderr}`;
      if (c.outcome === "native") {
        const got = existsSync(out) ? readFileSync(out, "utf8").split("\0").slice(0, -1) : null;
        const extra = plain(said)
          .split("\n")
          .filter((l) => l.trim() && !BANNER.test(l));
        if (r.code !== 0 || JSON.stringify(got) !== JSON.stringify(c.runnerArgs) || extra.length)
          failures.push(
            `${c.id} ay ${JSON.stringify(c.args)}: exit ${r.code}, runner got ${JSON.stringify(got)}, expected ${JSON.stringify(c.runnerArgs)}${extra.length ? `, output ${JSON.stringify(extra.slice(0, 3))}` : ""}`,
          );
      } else {
        const want = c.stdout!.replace("9.9.9", version);
        const prefix = want.slice(0, want.indexOf("(bun) ") + "(bun) ".length);
        const outLines = r.stdout.split("\n").filter(Boolean);
        if (r.code !== 0 || outLines.length !== 1 || !outLines[0]!.startsWith(prefix))
          failures.push(
            `${c.id} ay ${JSON.stringify(c.args)}: exit ${r.code}, stdout ${JSON.stringify(r.stdout)}, expected a line starting ${JSON.stringify(prefix)}`,
          );
      }
    });
    return failures;
  } finally {
    rmSync(T, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// The comparison, JavaScript against JavaScript
// ---------------------------------------------------------------------------

/** The values of NODE_ENV that item 9 runs (table T8's exception). */
export const NODE_ENV_VALUES = ["production", "test"] as const;

const LINES: string[][] = [
  ["claude", "--", "probe", "one"],
  ["-y", "--timeout", "30s", "claude", "--model", "x", "--", "probe", "two"],
  ["claude"],
];

export interface Report {
  platform: string;
  bun: string;
  version: string;
  differences: { run: string; differences: Difference[] }[];
  control: { differences: Difference[] };
  dotEnv: { probesHoldIt: boolean[] };
  nodeEnv: Record<string, Difference[]>;
  rawVariable: { exit: (number | null)[]; value: (string | null)[] };
  version_: { lines: string[]; throughLink: string[] };
  direct: { differences: string[] };
  entry: { failures: string[] } | null;
}

export async function compareJsJs(
  runner: string,
  log: (s: string) => void,
  keep: boolean,
): Promise<Report> {
  const version = runnerVersion(runner);
  const layout = buildLayout(runner, version);
  log(`layout in ${layout.T}, version ${version}`);
  const leg = (name: string, n: number): Leg => {
    const home = path.join(layout.T, `home-${name}-${n}`);
    prepareHome(home, version);
    return { name, home, work: path.join(layout.T, `work-${name}-${n}`), bin: layout.binJs };
  };
  let counter = 0;
  const run = async (
    name: string,
    args: string[],
    tty: boolean,
    extra: Record<string, string> = {},
    raw = false,
  ) => {
    const l = leg(name, counter++);
    const env = { ...baseEnv(layout, l.bin, l.home), ...extra };
    const r = await runOnce({
      argv: [path.join(l.bin, "ay"), ...args],
      env,
      cwd: l.work,
      home: l.home,
      tty,
      rawVariable: raw,
    });
    if (r.timedOut)
      throw new Error(`${name} ${args.join(" ")}: timed out\n${r.stdout}\n${r.stderr}`);
    return { leg: l, r };
  };
  try {
    const report: Report = {
      platform: KEY,
      bun: process.versions.bun ?? "none",
      version,
      differences: [],
      control: { differences: [] },
      dotEnv: { probesHoldIt: [] },
      nodeEnv: {},
      rawVariable: { exit: [], value: [] },
      version_: { lines: [], throughLink: [] },
      direct: { differences: [] },
      entry: null,
    };

    for (const args of LINES)
      for (const tty of [true, false]) {
        const a = await run("js", args, tty);
        const b = await run("js2", args, tty);
        for (const x of [a, b]) {
          if (!x.r.probe)
            throw new Error(
              `no probe for ay ${args.join(" ")} (tty ${tty}):\n${x.r.stdout}\n${x.r.stderr}`,
            );
          if (!treeHolds(x.r))
            throw new Error(
              `ay ${args.join(" ")}: bun is still above the agent, or its parent is not the started process`,
            );
        }
        report.differences.push({
          run: `ay ${args.join(" ")} (${tty ? "terminal" : "pipes"})`,
          differences: compareRuns(layout, a, b),
        });
        log(
          `ay ${args.join(" ")} (${tty ? "terminal" : "pipes"}): ${report.differences.at(-1)!.differences.length} differences`,
        );
      }

    // The control: bun stays above the agent; the comparison must see it.
    const plainRun = await run("js", ["claude", "--", "probe"], false);
    const control = await run("js-noexec", ["claude", "--", "probe"], false, {
      AGENT_YES_NO_EXEC: "1",
    });
    report.control.differences = compareRuns(layout, plainRun, control, ["AGENT_YES_NO_EXEC"]);
    log(
      `control (AGENT_YES_NO_EXEC=1): ${report.control.differences.map((d) => d.item).join(", ") || "no difference"}`,
    );

    // A .env in the working directory: bun loads it on both legs.
    for (const name of ["js", "js2"]) {
      const l = leg(`${name}-dotenv`, counter++);
      mkdirSync(l.work, { recursive: true });
      writeFileSync(path.join(l.work, ".env"), "FRONT_DOOR_E2E=1\n");
      const env = baseEnv(layout, l.bin, l.home);
      const r = await runOnce({
        argv: [path.join(l.bin, "ay"), "claude", "--", "probe"],
        env,
        cwd: l.work,
        home: l.home,
        tty: false,
      });
      report.dotEnv.probesHoldIt.push(r.probe?.env?.FRONT_DOOR_E2E === "1");
    }

    // NODE_ENV: items 1 to 5 against the run without it.
    for (const value of NODE_ENV_VALUES) {
      const withIt = await run("js-nodeenv", ["claude", "--", "probe"], false, { NODE_ENV: value });
      report.nodeEnv[value] = compareRuns(layout, plainRun, withIt, ["NODE_ENV"]);
      log(
        `NODE_ENV=${value}: ${report.nodeEnv[value]!.map((d) => `${d.item} (${d.detail})`).join("; ") || "no difference"}`,
      );
    }

    // A variable whose value is not UTF-8.
    for (const name of ["js", "js2"]) {
      const x = await run(`${name}-raw`, ["claude", "--", "probe"], false, {}, true);
      report.rawVariable.exit.push(x.r.code);
      report.rawVariable.value.push(x.r.probe ? (x.r.probe.env.FRONT_DOOR_E2E_RAW ?? null) : null);
    }
    log(
      `FRONT_DOOR_E2E_RAW (bytes ff fe) reaches the agent as: ${JSON.stringify(report.rawVariable.value)}`,
    );

    // The version line, directly and through a link.
    symlinkSync(path.join(layout.T, "pm"), path.join(layout.T, "link"));
    for (const name of ["js", "js2"]) {
      const l = leg(`${name}-version`, counter++);
      const env = baseEnv(layout, l.bin, l.home);
      const direct = await runOnce({
        argv: [path.join(l.bin, "ay"), "--version"],
        env,
        cwd: l.work,
        home: l.home,
        tty: false,
        noAgent: true,
      });
      report.version_.lines.push(direct.stdout.trim());
      const linked = path.join(
        layout.T,
        "link",
        path.relative(path.join(layout.T, "pm"), path.join(layout.root, "dist", "agent-yes.js")),
      );
      const viaLink = await runOnce({
        argv: [linked, "--version"],
        env,
        cwd: l.work,
        home: l.home,
        tty: false,
        noAgent: true,
      });
      report.version_.throughLink.push(viaLink.stdout.trim());
    }
    if (!report.version_.lines[0]!.endsWith("agents run in rust (release)"))
      throw new Error(
        `the JavaScript does not take the layout's runner: ${report.version_.lines[0]}`,
      );

    // What the runner inherits from bun: the JavaScript leg against the runner started directly.
    {
      const l = leg("direct", counter++);
      const env = baseEnv(layout, l.bin, l.home);
      const vector = ["--cli=claude", "--", "probe"];
      const r = await runOnce({
        argv: [layout.runner, ...vector],
        env,
        cwd: l.work,
        home: l.home,
        tty: false,
      });
      const ta = tagger(layout, plainRun.leg, plainRun.r);
      const tb = tagger(layout, l, r);
      const a = (ta.value(plainRun.r.probe) ?? {}) as Record<string, unknown>;
      const b = (tb.value(r.probe) ?? {}) as Record<string, unknown>;
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        if (key === "ancestors") continue;
        if (key === "env") {
          const ea = a.env as Record<string, string>;
          const eb = b.env as Record<string, string>;
          for (const k of new Set([...Object.keys(ea), ...Object.keys(eb)]))
            if (ea[k] !== eb[k])
              report.direct.differences.push(
                `env ${k}: ${JSON.stringify(ea[k] ?? null)} (through bun) != ${JSON.stringify(eb[k] ?? null)} (direct)`,
              );
        } else if (JSON.stringify(a[key]) !== JSON.stringify(b[key]))
          report.direct.differences.push(
            `${key}: ${JSON.stringify(a[key])} (through bun) != ${JSON.stringify(b[key])} (direct)`,
          );
      }
      log(`through bun against direct: ${report.direct.differences.length} differences`);
    }
    return report;
  } finally {
    if (keep) log(`kept ${layout.T}`);
    else rmSync(layout.T, { recursive: true, force: true });
  }
}

/** What must hold for the run to pass. */
export function failuresOf(report: Report): string[] {
  const out: string[] = [];
  for (const { run, differences } of report.differences)
    for (const d of differences) out.push(`${run}: item ${d.item}: ${d.detail}`);
  if (!report.control.differences.some((d) => d.item.startsWith("5")))
    out.push(
      "the control (AGENT_YES_NO_EXEC=1) shows no difference in item 5: the comparison cannot see a parent",
    );
  // Item 9: T8 treats NODE_ENV as harmless only while it changes nothing in items 1 to 5.
  for (const value of NODE_ENV_VALUES) {
    const differences = report.nodeEnv[value];
    if (differences === undefined) out.push(`NODE_ENV=${value} was not compared`);
    else
      for (const d of differences)
        out.push(
          `NODE_ENV=${value}: item ${d.item}: ${d.detail} (T8 must drop its NODE_ENV exception, docs/front-door.md)`,
        );
  }
  if (!report.dotEnv.probesHoldIt.every(Boolean))
    out.push("a probe in the .env directory lacks FRONT_DOOR_E2E=1");
  if (
    report.version_.lines[0] !== report.version_.lines[1] ||
    report.version_.throughLink[0] !== report.version_.throughLink[1]
  )
    out.push(`the version lines differ: ${JSON.stringify(report.version_)}`);
  if (report.entry) out.push(...report.entry.failures.map((f) => `entry check: ${f}`));
  return out;
}

// ---------------------------------------------------------------------------
// The native leg (pull request B)
// ---------------------------------------------------------------------------

/** The trace line of the front door and of the hand-back helper. */
const HAND_BACK = /^agent-yes: hand-back: (\S+)$/m;
const HELPER_LINE = "rustify: handed back to the JavaScript";

/**
 * The reason a native agent start is handed back on this system, with stdout
 * of this kind, although the state is all clear: none where banner.json has a
 * cell for the system and the kind (rule SB1; docs/front-door.md, "What was
 * measured"), `banner-stdout` elsewhere. The runs with a terminal give the
 * command a terminal; the runs with pipes a socket (a spawn with stdio
 * "pipe": bun gives a socketpair, on Linux and macOS alike).
 */
export function expectedStartReason(kind: StdoutKind): string | null {
  const banner = JSON.parse(
    readFileSync(path.join(REPO, "tests/fixtures/front-door/banner.json"), "utf8"),
  ) as { cells: { platform: string; stdout?: string }[] };
  const system = process.platform;
  return banner.cells.some((c) => c.stdout === kind && c.platform.startsWith(`${system}-`))
    ? null
    : "banner-stdout";
}

export interface NativeReport {
  platform: string;
  bun: string;
  version: string;
  /** Items 1 to 5 of each command line, JavaScript leg against native leg. */
  differences: { run: string; differences: Difference[] }[];
  /** Item 6: what is wrong with the native leg's own run. */
  native: { run: string; problems: string[] }[];
  control: { differences: Difference[] };
  /** Item 7. */
  dotEnv: { reason: string | null; probesHoldIt: boolean[] };
  /** Item 9: per value, items 1 to 6. */
  nodeEnv: Record<string, string[]>;
  /** Item 10 (macOS). */
  dyld: { reason: string | null; probesHoldIt: boolean[]; sip: string } | null;
  /** Item 11. */
  rawVariable: { reason: string | null; jsValue: string | null };
  /** Item 8. */
  version_: { js: string[]; native: string[] };
  matrix: { row: string; problem: string | null }[];
  relink: { problems: string[] } | null;
}

/** What is wrong with a native run that was meant to start natively (item 6). */
function nativeProblems(r: RunResult, expected: string | null): string[] {
  const out: string[] = [];
  // With a terminal stderr is the terminal too, and the line is in stdout.
  const said = HAND_BACK.exec(plain(`${r.stderr}\n${r.stdout}`))?.[1] ?? null;
  if (said !== expected)
    out.push(
      expected === null
        ? `handed back (${said}) where it should have started natively`
        : `expected the hand-back ${expected}, got ${said ?? "a native start"}`,
    );
  if (expected === null && `${r.stderr}${r.stdout}`.includes(HELPER_LINE))
    out.push("the helper's hand-back line is on stderr");
  // Item 3: where banner.json measured the line "always", a native start writes it itself.
  if (
    expected === null &&
    !plain(r.stdout)
      .split("\n")
      .some((l) => BANNER.test(l))
  )
    out.push("a native start without the banner line on stdout");
  const env = (r.probe?.env ?? {}) as Record<string, string>;
  for (const name of ["RUSTIFY_HANDBACK_TRACE", "AGENT_YES_PACKAGE_ROOT"])
    if (name in env) out.push(`the agent's environment holds ${name}`);
  if (!r.probe) out.push("no probe: the agent did not start");
  return out;
}

/** The version line up to and including `(<label>)`. */
function versionHead(line: string): string {
  const m = /^agent-yes v\S+ \([^)]*\)/.exec(line.trim());
  return m ? m[0] : `<no version line: ${JSON.stringify(line)}>`;
}

export async function compareNative(
  binary: string,
  launcher: string | undefined,
  only: string | undefined,
  log: (s: string) => void,
  keep: boolean,
): Promise<NativeReport> {
  const version = runnerVersion(binary);
  const layout = buildLayout(binary, version);
  const pmBin = path.join(layout.T, "pm", "bin");
  log(`layout in ${layout.T}, version ${version}`);
  const startReason = (tty: boolean) => expectedStartReason(tty ? "terminal" : "socket");
  let counter = 0;
  const leg = (name: string, bin: string): Leg => {
    const n = counter++;
    const home = path.join(layout.T, `home-${name}-${n}`);
    prepareHome(home, version);
    return { name, home, work: path.join(layout.T, `work-${name}-${n}`), bin };
  };
  const run = async (
    name: string,
    bin: string,
    args: string[],
    tty: boolean,
    extra: Record<string, string> = {},
    o: { raw?: boolean; prepare?: (l: Leg) => void; noAgent?: boolean } = {},
  ) => {
    const l = leg(name, bin);
    o.prepare?.(l);
    const env = { ...baseEnv(layout, l.bin, l.home), ...extra };
    if (bin === pmBin) env.RUSTIFY_HANDBACK_TRACE = "1";
    const r = await runOnce({
      argv: [path.join(l.bin, "ay"), ...args],
      env,
      cwd: l.work,
      home: l.home,
      tty,
      rawVariable: o.raw,
      noAgent: o.noAgent,
    });
    if (r.timedOut)
      throw new Error(`${name} ay ${args.join(" ")}: timed out\n${r.stdout}\n${r.stderr}`);
    return { leg: l, r };
  };
  const both = async (
    args: string[],
    tty: boolean,
    extra: Record<string, string> = {},
    o: { raw?: boolean; prepare?: (l: Leg) => void } = {},
  ) => ({
    js: await run("js", layout.binJs, args, tty, extra, o),
    native: await run("native", pmBin, args, tty, extra, o),
  });
  const report: NativeReport = {
    platform: KEY,
    bun: process.versions.bun ?? "none",
    version,
    differences: [],
    native: [],
    control: { differences: [] },
    dotEnv: { reason: null, probesHoldIt: [] },
    nodeEnv: {},
    dyld: null,
    rawVariable: { reason: null, jsValue: null },
    version_: { js: [], native: [] },
    matrix: [],
    relink: null,
  };
  try {
    if (!only || only === "compare") {
      for (const args of LINES)
        for (const tty of [true, false]) {
          const { js, native } = await both(args, tty);
          const name = `ay ${args.join(" ")} (${tty ? "terminal" : "pipes"})`;
          report.differences.push({ run: name, differences: compareRuns(layout, js, native) });
          report.native.push({ run: name, problems: nativeProblems(native.r, startReason(tty)) });
          const handedBack = HAND_BACK.exec(plain(`${native.r.stderr}\n${native.r.stdout}`))?.[1];
          log(
            `${name}: ${report.differences.at(-1)!.differences.length} differences, ${report.native.at(-1)!.problems.length} problems; native leg on ${KEY}: ${handedBack ? `handed back (${handedBack})` : "started natively"}`,
          );
        }

      // The control: the comparison must see bun above the agent.
      const plainNative = await run("native", pmBin, ["claude", "--", "probe"], false);
      const control = await run("js-noexec", layout.binJs, ["claude", "--", "probe"], false, {
        AGENT_YES_NO_EXEC: "1",
      });
      report.control.differences = compareRuns(layout, plainNative, control, ["AGENT_YES_NO_EXEC"]);

      // Item 7: a .env in the working directory.
      {
        const prepare = (l: Leg) => {
          mkdirSync(l.work, { recursive: true });
          writeFileSync(path.join(l.work, ".env"), "FRONT_DOOR_E2E=1\n");
        };
        const { js, native } = await both(["claude", "--", "probe"], false, {}, { prepare });
        report.dotEnv.reason = HAND_BACK.exec(native.r.stderr)?.[1] ?? null;
        report.dotEnv.probesHoldIt = [js, native].map(
          (x) => x.r.probe?.env?.FRONT_DOOR_E2E === "1",
        );
      }

      // Item 9: NODE_ENV, items 1 to 6 as without it.
      for (const value of NODE_ENV_VALUES) {
        const { js, native } = await both(["claude", "--", "probe"], false, { NODE_ENV: value });
        report.nodeEnv[value] = [
          ...compareRuns(layout, js, native).map((d) => `item ${d.item}: ${d.detail}`),
          ...nativeProblems(native.r, startReason(false)),
        ];
      }

      // Item 10: macOS strips DYLD_* at /usr/bin/env.
      if (process.platform === "darwin") {
        const extra = { DYLD_FALLBACK_LIBRARY_PATH: "/nonexistent" };
        const { js, native } = await both(["claude", "--", "probe"], false, extra);
        report.dyld = {
          reason: HAND_BACK.exec(native.r.stderr)?.[1] ?? null,
          probesHoldIt: [js, native].map(
            (x) => "DYLD_FALLBACK_LIBRARY_PATH" in (x.r.probe?.env ?? {}),
          ),
          sip: spawnSync("csrutil", ["status"], { encoding: "utf8" }).stdout?.trim() ?? "",
        };
        log(`DYLD_FALLBACK_LIBRARY_PATH reaches the agents: ${JSON.stringify(report.dyld)}`);
      }

      // Item 11: a variable whose value is not UTF-8.
      {
        const { js, native } = await both(["claude", "--", "probe"], false, {}, { raw: true });
        report.rawVariable = {
          reason: HAND_BACK.exec(native.r.stderr)?.[1] ?? null,
          jsValue: js.r.probe ? (js.r.probe.env.FRONT_DOOR_E2E_RAW ?? null) : null,
        };
      }

      // Item 8: the version lines, directly and through a link to the layout.
      symlinkSync(path.join(layout.T, "pm"), path.join(layout.T, "link"));
      for (const [name, bin] of [
        ["js", layout.binJs],
        ["native", pmBin],
        ["js-link", path.join(layout.T, "link", "bin")],
        ["native-link", path.join(layout.T, "link", "bin")],
      ] as const) {
        const l = leg(name, bin);
        const program =
          name === "js-link"
            ? path.join(
                layout.T,
                "link",
                path.relative(
                  path.join(layout.T, "pm"),
                  path.join(layout.root, "dist", "agent-yes.js"),
                ),
              )
            : path.join(bin, "ay");
        const r = await runOnce({
          argv: [program, "--version"],
          env: baseEnv(layout, bin, l.home),
          cwd: l.work,
          home: l.home,
          tty: false,
          noAgent: true,
        });
        (name.startsWith("js") ? report.version_.js : report.version_.native).push(r.stdout.trim());
      }
      log(`version lines: ${JSON.stringify(report.version_)}`);
    }

    if (!only || only === "matrix") report.matrix = await handBackMatrix(layout, binary, log);
    if (launcher && (!only || only === "relink"))
      report.relink = { problems: await relinkLeg(layout, binary, launcher, log) };
    return report;
  } finally {
    if (keep) log(`kept ${layout.T}`);
    else rmSync(layout.T, { recursive: true, force: true });
  }
}

/** A row of the hand-back matrix (docs/front-door.md, "The hand-back matrix"). */
interface MatrixRow {
  state: string;
  code: string | null;
  args?: string[];
  env?: Record<string, string>;
  /** Variables taken out of the environment. */
  unset?: string[];
  prepare?: (c: { root: string; home: string; work: string; T: string }) => void;
  /** Undo what `prepare` did outside the row's own home and working directory. */
  undo?: (c: { root: string; home: string; work: string; T: string }) => void;
  /** The start, wrapped: the working directory removed after the shell entered it. */
  removeCwd?: boolean;
  raw?: "args" | "variable";
  /** stdout is not asked. */
  noStdout?: boolean;
  platform?: NodeJS.Platform;
}

const STUB_JS =
  '#!/usr/bin/env bun\nconsole.log("STUB " + JSON.stringify(process.argv.slice(2)));\n';

function matrixRows(): MatrixRow[] {
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const exeDirFiles = (root: string, T: string) => [
    path.join(root, "rustify", ".agent-yes.config.json"),
    path.join(T, "stub", "bin", ".agent-yes.config.json"),
  ];
  return [
    {
      state: "AGENT_YES_NO_NATIVE= (set, empty)",
      code: "kill-switch",
      env: { AGENT_YES_NO_NATIVE: "" },
    },
    {
      state: "an argument that is not UTF-8",
      code: "args-not-utf8",
      args: ["claude", "--", "ÿ"],
      raw: "args",
      noStdout: true,
    },
    { state: "HOME not set", code: "home-unknown", unset: ["HOME"] },
    {
      state: "another version in the root's package.json",
      code: "package-version",
      prepare: ({ root }) => {
        const file = path.join(root, "package.json");
        const pkg = JSON.parse(readFileSync(file, "utf8"));
        writeFileSync(`${file}.orig`, readFileSync(file));
        pkg.version = "0.0.0-front-door";
        writeFileSync(file, JSON.stringify(pkg));
      },
      undo: ({ root }) => {
        const file = path.join(root, "package.json");
        writeFileSync(file, readFileSync(`${file}.orig`));
        rmSync(`${file}.orig`);
      },
    },
    {
      state: "a directory .git in the root",
      code: "package-git",
      prepare: ({ root }) => mkdirSync(path.join(root, ".git")),
      undo: ({ root }) => rmSync(path.join(root, ".git"), { recursive: true }),
    },
    { state: "the working directory removed", code: "cwd-gone", removeCwd: true, noStdout: true },
    {
      state: "an empty bunfig.toml in the working directory",
      code: "bun-bunfig",
      prepare: ({ work }) => write(path.join(work, "bunfig.toml"), ""),
    },
    {
      state: "an empty .bunfig.toml in the home",
      code: "bun-global-bunfig",
      prepare: ({ home }) => write(path.join(home, ".bunfig.toml"), ""),
    },
    { state: "BUN_FRONT_DOOR_E2E=1", code: "bun-env", env: { BUN_FRONT_DOOR_E2E: "1" } },
    {
      state: "a package.json holding { above the working directory",
      code: "bun-config-file",
      prepare: ({ work }) => write(path.join(path.dirname(work), "package.json"), "{"),
      undo: ({ work }) => rmSync(path.join(path.dirname(work), "package.json"), { force: true }),
      noStdout: true,
    },
    { state: "FRONT_DOOR_E2E_RAW = ff fe", code: "env-not-utf8", raw: "variable" },
    {
      state: "ay --version with .env holding PNPM_HOME=x",
      code: "env-file-install-vars",
      args: ["--version"],
      prepare: ({ work }) => write(path.join(work, ".env"), "PNPM_HOME=x\n"),
      noStdout: true,
    },
    // An agent reads about itself first, and only the JavaScript has that.
    { state: "ay in an agent", code: "subcommand", args: [], env: { AGENT_YES_PID: "1" } },
    { state: "ay spawn", code: "subcommand", args: ["spawn"] },
    { state: "ay claude -- --rust", code: "token-anywhere", args: ["claude", "--", "--rust"] },
    { state: "ay --cwd /x claude", code: "cwd-flag", args: ["--cwd", "/x", "claude"] },
    { state: "ay claude help", code: "trailing-help", args: ["claude", "help"] },
    { state: "ay --verbose claude", code: "grammar-no-cli", args: ["--verbose", "claude"] },
    { state: "ay claude --detach", code: "grammar-known-flag", args: ["claude", "--detach"] },
    // The clap check comes after decide: where SB1 hands the start back (the matrix runs
    // with pipes), that code wins.
    {
      state: "ay claude -h",
      code: expectedStartReason("socket") ?? "runner-usage",
      args: ["claude", "-h"],
    },
    { state: "AGENT_YES_NO_EXEC=1", code: "no-exec", env: { AGENT_YES_NO_EXEC: "1" } },
    { state: "VERBOSE=1", code: "verbose-env", env: { VERBOSE: "1" } },
    { state: "DEBUG=1", code: "debug-env", env: { DEBUG: "1" } },
    { state: "DIAGNOSTICS=1", code: "debug-env", env: { DIAGNOSTICS: "1" } },
    {
      state: "AGENT_YES_TRAY=1",
      code: "tray-auto",
      env: { AGENT_YES_TRAY: "1" },
      platform: "darwin",
    },
    {
      state: "DYLD_FALLBACK_LIBRARY_PATH=/nonexistent",
      code: "dyld-env",
      env: { DYLD_FALLBACK_LIBRARY_PATH: "/nonexistent" },
      platform: "darwin",
    },
    {
      state: ".env in the working directory",
      code: "env-files",
      prepare: ({ work }) => write(path.join(work, ".env"), "FRONT_DOOR_E2E=1\n"),
    },
    {
      state: "stdout a pipe",
      code: "nested-background",
      unset: ["AGENT_YES_ATTACH"],
    },
    {
      state: "AGENT_YES_PID=1, stdout a pipe",
      code: "nested-background",
      env: { AGENT_YES_PID: "1" },
      unset: ["AGENT_YES_ATTACH"],
    },
    { state: "AGENT_YES_MAX_AGENTS=1", code: "spawn-gate", env: { AGENT_YES_MAX_AGENTS: "1" } },
    {
      state: '{"maxAgents":1} as .agent-yes/config.json in the home',
      code: "spawn-gate",
      prepare: ({ home }) => write(path.join(home, ".agent-yes", "config.json"), '{"maxAgents":1}'),
    },
    { state: "AGENT_YES_HOME= (set, empty)", code: "ay-home-empty", env: { AGENT_YES_HOME: "" } },
    { state: "AGENT_YES_UPDATED=1", code: "post-update", env: { AGENT_YES_UPDATED: "1" } },
    {
      state: "no update-check.json",
      code: "update-check-due",
      prepare: ({ home }) => rmSync(path.join(home, ".cache", "agent-yes", "update-check.json")),
    },
    {
      state: "update-check.json two hours old",
      code: "update-check-due",
      prepare: ({ home }) =>
        write(
          path.join(home, ".cache", "agent-yes", "update-check.json"),
          JSON.stringify({ checkedAt: Date.now() - 7_200_000, latestVersion: "0.0.1" }),
        ),
    },
    {
      state: "update-check.json fresh, latestVersion 9999.0.0",
      code: "update-install-due",
      prepare: ({ home }) =>
        write(
          path.join(home, ".cache", "agent-yes", "update-check.json"),
          JSON.stringify({ checkedAt: Date.now(), latestVersion: "9999.0.0" }),
        ),
    },
    {
      state: "no .agent-yes in the home",
      code: "home-dir-missing",
      prepare: ({ home }) => rmSync(path.join(home, ".agent-yes"), { recursive: true }),
    },
    {
      state: "no native-migration-1",
      code: "migration-due",
      prepare: ({ home }) => rmSync(path.join(home, ".agent-yes", "native-migration-1")),
    },
    {
      state: ".agent-yes.config.json holding {} in the home",
      code: "config-schema",
      prepare: ({ home }) => write(path.join(home, ".agent-yes.config.json"), "{}"),
    },
    {
      state: "a file .agent-yes/config.ts in the working directory",
      code: "config-legacy-ts",
      prepare: ({ work }) =>
        write(path.join(work, ".agent-yes", "config.ts"), "export default {};\n"),
    },
    {
      state: "a config file beside the executable",
      code: "exe-dir-config",
      prepare: ({ root, T }) => {
        for (const f of exeDirFiles(root, T)) write(f, '{"$schema":"x"}');
      },
      undo: ({ root, T }) => {
        for (const f of exeDirFiles(root, T)) rmSync(f, { force: true });
      },
    },
    {
      state: "a live agent registered in the working directory",
      code: "cwd-occupied",
      prepare: ({ home, work }) =>
        write(
          path.join(home, ".agent-yes", "pids.jsonl"),
          `${JSON.stringify({ pid: process.pid, cwd: work, cli: "claude" })}\n`,
        ),
    },
    { state: "all clear", code: null },
  ];
}

/**
 * Every state rule through the real binary: a root `T/stub`, laid out as
 * `T/pm`, whose `dist/agent-yes.js` prints `STUB` and its arguments, so that
 * nothing real starts when the binary hands back.
 */
export async function handBackMatrix(
  layout: Layout,
  binary: string,
  log: (s: string) => void,
): Promise<{ row: string; problem: string | null }[]> {
  const T = layout.T;
  const { root } = buildRoot(path.join(T, "stub"), layout.version, binary);
  writeFileSync(path.join(root, "dist", "agent-yes.js"), STUB_JS);
  chmodSync(path.join(root, "dist", "agent-yes.js"), 0o755);
  const bin = path.join(T, "stub", "bin");
  // The matrix runs with pipes: stdout is a socket.
  const startReason = expectedStartReason("socket");
  const out: { row: string; problem: string | null }[] = [];
  let n = 0;
  for (const row of matrixRows()) {
    if (row.platform && row.platform !== process.platform) continue;
    const dir = path.join(T, "matrix", String(n++));
    const home = path.join(dir, "home");
    const work = path.join(dir, "parent", "work");
    prepareHome(home, layout.version);
    mkdirSync(work, { recursive: true });
    const c = { root, home, work, T };
    row.prepare?.(c);
    const args = row.args ?? ["claude", "--", "probe"];
    const env: Record<string, string> = {
      ...baseEnv(layout, bin, home),
      RUSTIFY_HANDBACK_TRACE: "1",
      ...row.env,
    };
    for (const name of row.unset ?? []) delete env[name];
    let argv = [path.join(bin, "ay"), ...args];
    if (row.removeCwd)
      argv = ["/bin/sh", "-c", 'cd "$1" && rm -rf "$1" && shift && exec "$@"', "sh", work, ...argv];
    const expected = row.code ?? startReason;
    let r: RunResult;
    try {
      r = await runOnce({
        argv,
        env,
        cwd: work,
        home,
        tty: false,
        rawArgs: row.raw === "args",
        rawVariable: row.raw === "variable",
        noAgent: expected !== null,
        timeoutMs: 60_000,
      });
    } finally {
      row.undo?.(c);
    }
    const lines = r.stderr.split("\n");
    let problem: string | null = null;
    if (expected === null) {
      if (/^(agent-yes: hand-back:|rustify:)/m.test(r.stderr) || r.stdout.includes("STUB"))
        problem = `handed back: ${JSON.stringify(r.stderr.slice(0, 300))}`;
      else if (!r.probe)
        problem = `the agent did not start: ${JSON.stringify(r.stderr.slice(0, 300))}`;
    } else if (lines[0] !== `agent-yes: hand-back: ${expected}`)
      problem = `first stderr line ${JSON.stringify(lines[0])}, expected the code ${expected}`;
    else if (lines[1] !== HELPER_LINE) problem = `second stderr line ${JSON.stringify(lines[1])}`;
    else if (!row.noStdout && r.stdout.trim() !== `STUB ${JSON.stringify(args)}`)
      problem = `stdout ${JSON.stringify(r.stdout.slice(0, 300))}`;
    out.push({ row: row.state, problem });
    log(`matrix: ${row.state}: ${problem ?? "ok"}`);
  }
  return out;
}

/**
 * The relink leg: rustify's launcher at the command's place of a third root,
 * `T/relink`. Its first run makes the command the binary; an update puts the
 * launcher back, and the JavaScript's step after the update (7.9) makes the
 * command the binary again; the binary then answers without bun on PATH.
 */
export async function relinkLeg(
  layout: Layout,
  binary: string,
  launcher: string,
  log: (s: string) => void,
): Promise<string[]> {
  const T = layout.T;
  const { root } = buildRoot(path.join(T, "relink"), layout.version, binary);
  const command = path.join(root, "rustify", "ay");
  const putLauncher = () => {
    rmSync(command, { force: true });
    writeFileSync(command, readFileSync(launcher, "utf8").split("__RUNTIME__").join("bun"));
    chmodSync(command, 0o755);
  };
  const isScript = () => readFileSync(command).subarray(0, 2).toString() === "#!";
  const problems: string[] = [];
  const home = path.join(T, "relink-home");
  prepareHome(home, layout.version);
  const bin = path.join(T, "relink", "bin");
  const cache = path.join(T, "relink-cache");
  const env = { ...baseEnv(layout, bin, home), RUSTIFY_CACHE_DIR: cache };

  // 1. The launcher's first run.
  putLauncher();
  const first = await runOnce({
    argv: [path.join(bin, "ay"), "--version"],
    env,
    cwd: path.join(T, "relink-work-1"),
    home,
    tty: false,
    noAgent: true,
  });
  if (!/agent-yes v\S+ \(/.test(first.stdout))
    problems.push(`1: no version line: ${JSON.stringify(first.stdout + first.stderr)}`);
  if (isScript())
    problems.push("1: after the launcher's first run the command is still the launcher");

  // 2. An update puts the launcher back; the JavaScript's step after it relinks.
  putLauncher();
  const second = await runOnce({
    argv: [path.join(root, "dist", "agent-yes.js"), "claude", "--", "probe"],
    env: { ...env, AGENT_YES_UPDATED: "1" },
    cwd: path.join(T, "relink-work-2"),
    home,
    tty: false,
  });
  if (!second.probe)
    problems.push(`2: the agent did not start: ${JSON.stringify(second.stderr.slice(-400))}`);
  if (isScript())
    problems.push("2: after the start with AGENT_YES_UPDATED the command is still the launcher");

  // 3. Without bun on PATH, the binary answers.
  const third = await runOnce({
    argv: [path.join(bin, "ay"), "--version"],
    env: { ...env, PATH: "/usr/bin:/bin" },
    cwd: path.join(T, "relink-work-3"),
    home,
    tty: false,
    noAgent: true,
  });
  if (!/^agent-yes v\S+ \(\S+\) rust \((release|debug)\)$/.test(third.stdout.trim()))
    problems.push(`3: not the native line: ${JSON.stringify(third.stdout + third.stderr)}`);
  log(`relink: ${problems.length ? problems.join("; ") : "ok"}`);
  return problems;
}

/** What must hold for the native run to pass. */
export function nativeFailuresOf(report: NativeReport): string[] {
  const out: string[] = [];
  for (const { run, differences } of report.differences)
    for (const d of differences) out.push(`${run}: item ${d.item}: ${d.detail}`);
  for (const { run, problems } of report.native)
    for (const p of problems) out.push(`${run}: item 6: ${p}`);
  if (report.differences.length && !report.control.differences.some((d) => d.item.startsWith("5")))
    out.push("the control (AGENT_YES_NO_EXEC=1) shows no difference in item 5");
  if (report.differences.length) {
    if (report.dotEnv.reason !== "env-files")
      out.push(
        `item 7: the native leg in a .env directory said ${report.dotEnv.reason}, not env-files`,
      );
    if (!report.dotEnv.probesHoldIt.every(Boolean))
      out.push("item 7: a probe lacks FRONT_DOOR_E2E=1");
    for (const value of NODE_ENV_VALUES)
      for (const p of report.nodeEnv[value] ?? [`NODE_ENV=${value} was not compared`])
        out.push(`NODE_ENV=${value}: ${p}`);
    if (report.dyld) {
      if (report.dyld.reason !== "dyld-env")
        out.push(`item 10: the native leg said ${report.dyld.reason}, not dyld-env`);
      // macOS strips DYLD_* at a protected program (/usr/bin/env) only while
      // System Integrity Protection is on; GitHub's macOS runners run without
      // it, so there the measurement says nothing about rule S4a.
      if (report.dyld.probesHoldIt[0] && /enabled/.test(report.dyld.sip))
        out.push(
          "item 10: the JavaScript leg's agent holds DYLD_FALLBACK_LIBRARY_PATH with SIP on: rule S4a is to be dropped",
        );
    }
    if (report.rawVariable.reason !== "env-not-utf8")
      out.push(`item 11: the native leg said ${report.rawVariable.reason}, not env-not-utf8`);
    const [jsDirect, jsLink] = report.version_.js;
    const [nativeDirect, nativeLink] = report.version_.native;
    if (versionHead(jsDirect ?? "") !== versionHead(nativeDirect ?? ""))
      out.push(`item 8: ${JSON.stringify(jsDirect)} != ${JSON.stringify(nativeDirect)}`);
    if (versionHead(jsLink ?? "") !== versionHead(nativeLink ?? ""))
      out.push(
        `item 8, through a link: ${JSON.stringify(jsLink)} != ${JSON.stringify(nativeLink)}`,
      );
    if (!/ rust \((release|debug)\)$/.test(nativeDirect ?? ""))
      out.push(`item 8: the native line ends ${JSON.stringify(nativeDirect)}`);
  }
  for (const { row, problem } of report.matrix) if (problem) out.push(`matrix: ${row}: ${problem}`);
  for (const p of report.relink?.problems ?? []) out.push(`relink: ${p}`);
  return out;
}

// ---------------------------------------------------------------------------

function option(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

async function main(): Promise<number> {
  const log = (s: string) => process.stderr.write(`[front-door e2e] ${s}\n`);
  if (process.platform === "win32") {
    log("Linux and macOS only");
    return 2;
  }
  const native = option("--native");
  if (native === undefined) {
    log("--native none (JavaScript against JavaScript) or --native <agent-yes binary>");
    return 2;
  }
  if (native !== "none") {
    const launcher = option("--launcher");
    const report = await compareNative(
      path.resolve(native),
      launcher ? path.resolve(launcher) : undefined,
      option("--only"),
      log,
      process.argv.includes("--keep"),
    );
    const failures = nativeFailuresOf(report);
    const out = option("--report");
    if (out) writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
    for (const f of failures) log(`FAIL ${f}`);
    log(failures.length ? `${failures.length} failures` : "ok");
    return failures.length ? 1 : 0;
  }
  const only = option("--only");
  const runner = option("--runner");
  const keep = process.argv.includes("--keep");
  let report: Report | null = null;
  if (only !== "entry") {
    if (!runner) {
      log("--runner <agent-yes runner> is needed for the comparison (or --only entry)");
      return 2;
    }
    report = await compareJsJs(path.resolve(runner), log, keep);
  }
  // The entry check runs the stand-in runner, which the JavaScript would refuse on macOS (code signature).
  const entry = process.platform === "linux" && only !== "compare" ? await entryCheck(log) : null;
  if (report) report.entry = entry ? { failures: entry } : null;
  const failures = report ? failuresOf(report) : (entry ?? []).map((f) => `entry check: ${f}`);
  const out = option("--report");
  if (out)
    writeFileSync(out, JSON.stringify(report ?? { entry: { failures: entry } }, null, 2) + "\n");
  for (const f of failures) log(`FAIL ${f}`);
  log(failures.length ? `${failures.length} failures` : "ok");
  return failures.length ? 1 : 0;
}

if (import.meta.main) process.exit(await main());
