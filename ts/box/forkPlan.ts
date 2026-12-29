/**
 * Pure parts of `ay box` fork mode: per-run flags, names, where a private clone
 * goes, the dirty-working-copy summary, and the resume-hint rewrite. No git and
 * no file system here (see fork.ts for the I/O).
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { BOX_MODES, type BoxMode } from "./prefs.ts";

export interface BoxRunFlags {
  /** `--fork` / `--rw` / `--ro`; undefined = prefs `mode`. */
  mode?: BoxMode;
  /** `--include-dirty`: carry staged, unstaged and untracked (not ignored) changes in. */
  includeDirty: boolean;
  /** `--include <path>` (repeatable): copy a specific (usually ignored) file in. */
  include: string[];
  /** `--skip-dirty-warning`. */
  skipDirtyWarning: boolean;
  /** `--prune-on-exit` (true) / `--keep` (false); undefined = prefs `pruneOnExit`. */
  pruneOnExit?: boolean;
  /** `--branch <name>`: work on this branch (created from HEAD when missing). */
  branch?: string;
}

/** Box flags allowed before the CLI name. Value flags take the next word or `=value`. */
const BOOL_FLAGS = [
  "--fork",
  "--rw",
  "--ro",
  "--include-dirty",
  "--skip-dirty-warning",
  "--prune-on-exit",
  "--keep",
];
const VALUE_FLAGS = ["--include", "--branch"];

/** Is `word` a box flag (so the CLI-name scan can skip it and its value)? */
export function boxFlagArity(word: string): 0 | 1 | null {
  if (BOOL_FLAGS.includes(word)) return 0;
  if (VALUE_FLAGS.includes(word)) return 1;
  if (VALUE_FLAGS.some((f) => word.startsWith(`${f}=`))) return 0;
  return null;
}

/**
 * Flags of a CLI that share a name with a box flag. ay takes such a flag
 * (`pullBoxFlags` says so in a note). None today: checked against
 * `claude --help`, `codex --help` and `codex exec --help`.
 */
export const BOX_FLAG_COLLISIONS: Readonly<Record<string, readonly string[]>> = {
  claude: [],
  codex: [],
};

/**
 * Lift box flags (and their values) out of the words after the CLI name, so
 * `ay box claude --branch x -p …` means the same as `ay box --branch x claude -p …`.
 * A literal `--` ends the search: it and everything after it stay with the CLI.
 * Returns the box words (for `takeBoxFlags`), the CLI's words, and a note per
 * flag the CLI has too. Pure.
 */
export function pullBoxFlags(
  cli: string,
  words: string[],
  collisions: readonly string[] = BOX_FLAG_COLLISIONS[cli] ?? [],
): { box: string[]; rest: string[]; notes: string[] } {
  const box: string[] = [];
  const rest: string[] = [];
  const notes: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (w === "--") {
      rest.push(...words.slice(i));
      break;
    }
    const arity = boxFlagArity(w);
    if (arity === null) {
      rest.push(w);
      continue;
    }
    const name = w.includes("=") ? w.slice(0, w.indexOf("=")) : w;
    if (collisions.includes(name))
      notes.push(`ay box: ${name} is taken as ay's box flag, not ${cli}'s\n`);
    box.push(w);
    // The value goes with it; a missing one is reported by takeBoxFlags.
    if (arity === 1 && i + 1 < words.length && words[i + 1] !== "--") box.push(words[++i]!);
  }
  return { box, rest, notes };
}

/** Take box flags out of the words before the CLI name; the rest are ay flags. */
export function takeBoxFlags(words: string[]): { flags: BoxRunFlags; rest: string[] } {
  const flags: BoxRunFlags = { includeDirty: false, include: [], skipDirtyWarning: false };
  const rest: string[] = [];
  const modes: BoxMode[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    switch (w) {
      case "--fork":
      case "--rw":
      case "--ro":
        modes.push(w.slice(2) as BoxMode);
        continue;
      case "--include-dirty":
        flags.includeDirty = true;
        continue;
      case "--skip-dirty-warning":
        flags.skipDirtyWarning = true;
        continue;
      case "--prune-on-exit":
        flags.pruneOnExit = true;
        continue;
      case "--keep":
        flags.pruneOnExit = false;
        continue;
      case "--include":
      case "--branch": {
        const v = words[i + 1];
        if (!v || v.startsWith("-")) throw new Error(`${w} needs a value`);
        if (w === "--include") flags.include.push(v);
        else flags.branch = checkBranchName(v);
        i++;
        continue;
      }
    }
    if (w.startsWith("--include=") || w.startsWith("--branch=")) {
      const v = w.slice(w.indexOf("=") + 1);
      if (!v) throw new Error(`${w.slice(0, w.indexOf("="))} needs a value`);
      if (w.startsWith("--include=")) flags.include.push(v);
      else flags.branch = checkBranchName(v);
      continue;
    }
    rest.push(w);
  }
  if (new Set(modes).size > 1)
    throw new Error(
      `pick one of --fork, --rw, --ro (got ${modes.map((m) => `--${m}`).join(", ")})`,
    );
  if (modes[0]) flags.mode = modes[0];
  if (
    flags.mode &&
    flags.mode !== "fork" &&
    (flags.includeDirty || flags.include.length || flags.branch)
  )
    throw new Error("--include-dirty / --include / --branch only apply to fork mode");
  return { flags, rest };
}

export const isBoxMode = (s: unknown): s is BoxMode => BOX_MODES.includes(s as BoxMode);

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * A branch name git would accept, checked up front for a clear error (git's
 * own `check-ref-format` runs again when the branch is made). Pure.
 */
export function checkBranchName(name: string): string {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/.test(name) ||
    /\.\.|\/\/|\/\.|@\{|\.lock(\/|$)|[./]$/.test(name)
  )
    throw new Error(
      `--branch ${JSON.stringify(name)}: not a usable branch name (letters, digits, '.', '_', '-', '/')`,
    );
  return name;
}

const rand4 = () => Math.random().toString(36).slice(2, 6).padEnd(4, "0");

/** Run id `<yyyymmdd>-<rand4>` (local date), re-rolled while taken. Its branch is `ay/box/<id>`. */
export function boxRunId(now: Date, taken: (id: string) => boolean, rand = rand4): string {
  const day = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  for (let n = 0; ; n++) {
    const id = `${day}-${rand()}${n > 20 ? n : ""}`;
    if (!taken(id)) return id;
  }
}

export const boxBranch = (id: string) => `ay/box/${id}`;
/** A branch name as one directory name: `ay/box/x` → `ay-box-x`. */
export const branchDirName = (branch: string) => branch.replace(/[/\\]+/g, "-");

/**
 * Rule 1: a checkout at `<anywhere>/{ws|gh}/<owner>/<repo>/tree/<name>` (the
 * one-worktree-per-branch layout). Returns the `…/<repo>/tree` dir, else null.
 */
export function treeLayoutDir(checkoutRoot: string): string | null {
  const p = path.posix.normalize(checkoutRoot.replace(/\\/g, "/")).replace(/\/+$/, "");
  const m = /^(.*\/(?:ws|gh)\/[^/]+\/[^/]+\/tree)\/[^/]+$/.exec(p);
  return m ? m[1]! : null;
}

/** `<repo>` for names: the tree-layout repo segment, else the main checkout's folder name. */
export function repoDisplayName(commonDir: string, checkoutRoot: string): string {
  const tree = treeLayoutDir(checkoutRoot);
  if (tree) return path.posix.basename(path.posix.dirname(tree));
  const c = commonDir.replace(/\/+$/, "");
  const base =
    path.basename(c) === ".git"
      ? path.basename(path.dirname(c))
      : path.basename(c).replace(/\.git$/, "");
  return base || "repo";
}

export function shortHash(s: string, n = 12): string {
  return createHash("sha256").update(s).digest("hex").slice(0, n);
}

/** A docker-name-safe slug. */
export function slug(s: string, max = 24): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9_.-]/g, "-")
      .replace(/^[-.]+/, "")
      .slice(0, max) || "root"
  );
}

/**
 * Where the private clone of `branch` goes.
 * 1. tree layout → sibling `<…>/<repo>/tree/<branch, '/' → '-'>`;
 * 2. otherwise `<boxState>/wt/<repo>-<hash>/<branch, '/' → '-'>` — never inside the repo.
 */
export function cloneLocation(o: {
  checkoutRoot: string;
  commonDir: string;
  branch: string;
  boxStateDir: string;
}): { dir: string; rule: 1 | 2 } {
  const tree = treeLayoutDir(o.checkoutRoot);
  if (tree) return { dir: path.join(tree, branchDirName(o.branch)), rule: 1 };
  const name = `${slug(repoDisplayName(o.commonDir, o.checkoutRoot), 40)}-${shortHash(o.commonDir, 8)}`;
  return { dir: path.join(o.boxStateDir, "wt", name, branchDirName(o.branch)), rule: 2 };
}

/** Where a non-repo folder's copy goes. */
export function folderCopyLocation(folder: string, dirName: string, boxStateDir: string): string {
  return path.join(
    boxStateDir,
    "wt",
    `${slug(path.basename(folder), 40)}-${shortHash(folder, 8)}`,
    dirName,
  );
}

/** Folders fork mode refuses to copy: `/`, the home dir, and anything above it. */
export function refuseCopyReason(folder: string, home: string): string | null {
  const f = path.resolve(folder);
  const h = path.resolve(home);
  if (f === path.parse(f).root) return "the filesystem root";
  if (f === h) return "your home directory";
  const rel = path.relative(f, h);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel))
    return "a folder that contains your home directory";
  return null;
}

export interface DirtySummary {
  staged: string[];
  unstaged: string[];
  untracked: string[];
}

export const isDirty = (d: DirtySummary) =>
  d.staged.length + d.unstaged.length + d.untracked.length > 0;

/** Parse `git status --porcelain=v1 -z --untracked-files=all`. */
export function parsePorcelainZ(out: string): DirtySummary {
  const d: DirtySummary = { staged: [], unstaged: [], untracked: [] };
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]!;
    if (e.length < 4) continue;
    const x = e[0]!;
    const y = e[1]!;
    const file = e.slice(3);
    if (x === "?" && y === "?") {
      d.untracked.push(file);
      continue;
    }
    if (x === "!") continue;
    if (x !== " ") d.staged.push(file);
    if (y !== " ") d.unstaged.push(file);
    // Renames/copies carry the original path as the next NUL field.
    if (x === "R" || x === "C" || y === "R" || y === "C") i++;
  }
  return d;
}

function listSome(files: string[], max = 8): string {
  const shown = files.slice(0, max).join(", ");
  return files.length > max ? `${shown}, … and ${files.length - max} more` : shown;
}

/** The loud warning shown when the working copy is dirty and the box starts from HEAD. */
export function dirtyWarning(d: DirtySummary, color: boolean): string {
  const bar = "!".repeat(72);
  const lines = [
    bar,
    "  ay box: your working copy has UNCOMMITTED changes.",
    "  The box starts from the last commit (HEAD). These are NOT in the box:",
    ...(d.staged.length ? [`    staged    (${d.staged.length}): ${listSome(d.staged)}`] : []),
    ...(d.unstaged.length ? [`    unstaged  (${d.unstaged.length}): ${listSome(d.unstaged)}`] : []),
    ...(d.untracked.length
      ? [`    untracked (${d.untracked.length}): ${listSome(d.untracked)}`]
      : []),
    "  Commit first, or carry them in with --include-dirty.",
    "  (hide this warning with --skip-dirty-warning)",
    bar,
  ];
  const text = lines.join("\n");
  return `${color ? `\x1b[1;31m${text}\x1b[0m` : text}\n`;
}

/** The session id a resume launch asks for: claude `--resume <id>` / `-r <id>`, codex `resume <id>`. */
export function resumeSessionId(cli: string, args: string[]): string | null {
  const dd = args.indexOf("--");
  const head = dd < 0 ? args : args.slice(0, dd);
  if (cli === "codex") {
    const i = head.indexOf("resume");
    const v = i >= 0 ? head[i + 1] : undefined;
    return v && !v.startsWith("-") ? v : null;
  }
  for (let i = 0; i < head.length; i++) {
    const a = head[i]!;
    if (a.startsWith("--resume=")) return a.slice(9) || null;
    if (a === "--resume" || a === "-r") {
      const v = head[i + 1];
      return v && !v.startsWith("-") ? v : null;
    }
  }
  return null;
}

// --- resume hint rewrite ---------------------------------------------------

// A CLI prints how to resume its session when it exits, e.g. claude's
// "Resume this session with: claude --dangerously-skip-permissions --resume <id>"
// or codex's "To continue this session, run codex resume <id>". Inside a box
// that command is wrong (the session lives in the box's state volume) and
// dangerous (it would run the full-permission flag on the host), so box runs
// rewrite it to the `ay box …` command that really resumes it.

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const SESSION = "([0-9A-Za-z][0-9A-Za-z_-]{7,})";
const HINTS: { cli: string; re: RegExp }[] = [
  {
    cli: "claude",
    re: new RegExp(`\\bclaude((?: --?[A-Za-z][\\w-]*(?:=\\S+)?)*) (?:--resume|-r)[ =]${SESSION}`),
  },
  {
    cli: "codex",
    re: new RegExp(`\\bcodex((?: --?[A-Za-z][\\w-]*(?:=\\S+)?)*) resume ${SESSION}`),
  },
];
const PHRASES: [RegExp, string][] = [[/Resume this session with:?/, "Resume in the box:"]];
const TRIGGERS = ["claude", "codex", "Resume this session"];

export interface ResumeRewrite {
  /** Command prefix that resumes in the box, e.g. `ay box claude` or `ay box --ro claude`. */
  command: (cli: string) => string;
  onSession?: (cli: string, id: string) => void;
}

/** Rewrite one complete chunk of text (ANSI is dropped only where a hint matched). */
export function rewriteResumeHints(text: string, r: ResumeRewrite): string {
  const plain = text.replace(ANSI, "");
  let out = plain;
  let hit = false;
  for (const h of HINTS) {
    const m = h.re.exec(out);
    if (!m) continue;
    hit = true;
    r.onSession?.(h.cli, m[2]!);
    const cmd =
      h.cli === "codex"
        ? `${r.command("codex")} resume ${m[2]}`
        : `${r.command("claude")} --resume ${m[2]}`;
    out = out.slice(0, m.index) + cmd + out.slice(m.index + m[0].length);
  }
  for (const [re, to] of PHRASES)
    if (re.test(out)) {
      hit = true;
      out = out.replace(re, to);
    }
  if (!hit) return text;
  // The rewritten line lost its escapes; reset so no style leaks from before it.
  return plain === text ? out : `\x1b[0m${out}`;
}

/**
 * Streaming form: passes output straight through, except that text from a
 * trigger word on is held until the end of its line (or `flush()`, which the
 * caller runs on a short timer and at exit) and then rewritten.
 */
export class ResumeHintRewriter {
  private held = "";
  constructor(
    private readonly r: ResumeRewrite,
    private readonly maxHold = 600,
  ) {}

  get holding(): boolean {
    return this.held.length > 0;
  }

  push(chunk: string): string {
    let buf = this.held + chunk;
    this.held = "";
    let out = "";
    for (;;) {
      const start = triggerStart(buf);
      if (start < 0) return out + buf;
      out += buf.slice(0, start);
      buf = buf.slice(start);
      const nl = buf.indexOf("\n");
      if (nl < 0) {
        if (buf.length > this.maxHold) {
          out += rewriteResumeHints(buf, this.r);
          return out;
        }
        this.held = buf;
        return out;
      }
      // Whole lines from the trigger on; skip past the trigger's own first char so
      // a non-hint line is released and scanning continues after it.
      const line = buf.slice(0, nl + 1);
      const rewritten = rewriteResumeHints(line, this.r);
      out += rewritten;
      buf = buf.slice(nl + 1);
    }
  }

  flush(): string {
    const b = this.held;
    this.held = "";
    return b ? rewriteResumeHints(b, this.r) : "";
  }
}

/** Index of the first trigger word, or of a trailing partial one; -1 if none. */
function triggerStart(buf: string): number {
  let best = -1;
  for (const t of TRIGGERS) {
    const i = buf.indexOf(t);
    if (i >= 0 && (best < 0 || i < best)) best = i;
  }
  if (best >= 0) return best;
  // A trigger split across chunks: hold the tail if it is a prefix of one.
  for (let k = Math.min(buf.length, 24); k > 0; k--) {
    const tail = buf.slice(buf.length - k);
    if (TRIGGERS.some((t) => t.startsWith(tail))) return buf.length - k;
  }
  return -1;
}
