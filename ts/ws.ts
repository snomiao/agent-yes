/**
 * `ay ws` — workspace management over the codehost/provision standard layout
 * (`<wsRoot>/<owner>/<repo>/tree/<branch>`, independent clones except forked
 * linked worktrees).
 *
 * v1 surface (read/list/new/fork only — deletion/gc/doctor are deliberately
 * deferred until workspace lifecycle data exists to design them around):
 *
 *   ay ws ls [--status] [--json]
 *   ay ws status [<spec-or-path>] [--path|--spec] [--json]
 *   ay ws new <source> [--create]
 *   ay ws fork <branch> [--from <path>] [--wip]
 *
 * `--json` schema (stable, versioned via `schema`):
 *   ls:     { schema:"ay-ws/v1", wsRoot, workspaces: WsEntry[] }
 *   status: { schema:"ay-ws/v1", workspace: WsEntry }
 *   WsEntry = { owner, repo, branch, path, agents: { live: number },
 *               git?: GitStatus | null, gitError?: string }
 *
 * codehost/provision is a peer package (bun-linked in dev). Like serve.ts's
 * fork path, it is imported lazily so `ay ls` etc. never pay for it and a
 * missing install produces a clear actionable error instead of a module crash.
 */

import path from "path";
import { opendir, lstat } from "fs/promises";
import { existsSync } from "fs";
import { spawn } from "child_process";
import { inBoxClone, NOT_IN_A_CLONE } from "./gitLook.ts";
import { hasTheirs, ownCwd, ownEnv } from "./ownEnv.ts";
import { getProvisionRoot } from "./workspaceConfig.ts";
import { listRecords } from "./subcommands.ts";
import type { GlobalPidRecord } from "./globalPidIndex.ts";

// Everything we consume from codehost/provision, typed locally so this module
// compiles without the package present (it is resolved at runtime).
interface RepoSpec {
  owner: string;
  repo: string;
  branch: string;
}
interface GitStatus {
  branch: string;
  head: string;
  ahead: number;
  behind: number;
  dirty: boolean;
  hasUpstream: boolean;
}
interface ProvisionResult {
  ok: boolean;
  spec: RepoSpec;
  folder: string;
  existed: boolean;
  action: string;
  git?: GitStatus;
  error?: string;
  reason?: "branch-not-found" | "repo-not-found" | "auth-missing" | "other";
}
interface Provision {
  resolveWsRoot(wsRoot?: string): string;
  parseSource(input: string): RepoSpec | null;
  folderFor(spec: RepoSpec, wsRoot?: string): string;
  readStatus(dir: string): Promise<GitStatus>;
  provision(spec: RepoSpec, opts?: { wsRoot?: string }): Promise<ProvisionResult>;
  createBranch(spec: RepoSpec, opts?: { wsRoot?: string }): Promise<ProvisionResult>;
  forkWorktree(opts: {
    fromCwd: string;
    branch: string;
    wsRoot?: string;
    wip?: boolean;
  }): Promise<ProvisionResult>;
  gitAuthHint(host?: string): string[] | Promise<string[]>;
}

/**
 * Provisioning implementation, resolved at call time. @snomiao/ws-provision is
 * the canonical zero-dependency package (a regular dependency, so npm installs
 * of agent-yes always have it); codehost/provision — which re-exports the same
 * module — stays as a fallback for bun-linked dev setups pinned to a codehost
 * checkout. Shared by `ay ws` and serve's fork/spawn-from provisioning.
 */
export async function importProvisionModule(): Promise<unknown> {
  let name = "@snomiao/ws-provision";
  const module = await import("@snomiao/ws-provision").catch(() => {
    name = "codehost/provision";
    return import("codehost/provision"); // let THIS failure surface to the caller
  });
  return outsideBoxes(hasTheirs() ? apart(module, import.meta.resolve(name)) : module);
}

/** The module, which does not run git in a clone of `ay box` then, whoever asks for it. */
function outsideBoxes(module: object): object {
  const prov = module as Provision;
  const refusal = async (spec: RepoSpec, folder: string) => {
    if (!(await inBoxClone(folder))) return null;
    const error = `${folder} is ${NOT_IN_A_CLONE}`;
    return { ok: false, spec, folder, existed: true, action: "error", error } as ProvisionResult;
  };
  const guarded: Partial<Provision> = {
    readStatus: async (dir) => {
      if (await inBoxClone(dir)) throw new Error(NOT_IN_A_CLONE);
      return await prov.readStatus(dir);
    },
    provision: async (spec, opts) =>
      (await refusal(spec, prov.folderFor(spec, opts?.wsRoot))) ??
      (await prov.provision(spec, opts)),
    forkWorktree: async (opts) =>
      (await refusal({ owner: "", repo: "", branch: opts.branch }, opts.fromCwd)) ??
      (await prov.forkWorktree(opts)),
  };
  const known = Object.entries(guarded).filter(([name]) => name in module);
  return { ...module, ...Object.fromEntries(known) };
}

/** The functions of that module that start programs. */
const STARTS_PROGRAMS = [
  "readStatus",
  "provision",
  "createBranch",
  "forkWorktree",
  "gitAuthHint",
] as const;

/**
 * The module, with those functions run in a process of their own. They hand
 * process.env to git and to the setup of the repository, whichever one is
 * asked for, and a .env file here must not say where that comes from or what
 * runs in it.
 */
function apart(module: object, url: string): object {
  const calls = STARTS_PROGRAMS.filter((name) => name in module).map((name) => [
    name,
    (...args: unknown[]) => callApart(url, name, args),
  ]);
  return { ...module, ...Object.fromEntries(calls) };
}

/** Prints what a function answers. It may go on after that: `provision` still fetches then. */
const CALL = `const [url, name, args] = process.argv.slice(1);
const say = (answer) => process.stdout.write(JSON.stringify(answer) + "\\n");
import(url).then((module) => module[name](...JSON.parse(args)))
  .then((value) => say({ value }), (error) => say({ error: error.message }));`;

function callApart(url: string, name: string, args: unknown[]): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", CALL, url, name, JSON.stringify(args)], {
      stdio: ["ignore", "pipe", "pipe"],
      env: ownEnv(),
      cwd: ownCwd(),
      windowsHide: true,
    });
    let answer = "";
    let errors = "";
    child.stderr.on("data", (data) => (errors += data));
    child.stdout.setEncoding("utf8").on("data", (data) => {
      answer += data;
      if (!answer.includes("\n")) return;
      child.unref();
      try {
        const { value, error } = JSON.parse(answer) as { value?: unknown; error?: string };
        if (error === undefined) resolve(value);
        else reject(new Error(error));
      } catch (error) {
        reject(error as Error);
      }
    });
    child.on("error", reject);
    child.on("close", () => reject(new Error(errors.trim() || `${name} failed`)));
  });
}

export async function loadProvision(): Promise<Provision> {
  try {
    return (await importProvisionModule()) as Provision;
  } catch (e) {
    throw new Error(
      `'ay ws' needs a provision implementation — '@snomiao/ws-provision' (bundled ` +
        `as a dependency) or 'codehost/provision' (bun-linked dev): ${(e as Error).message}`,
    );
  }
}

export const WS_JSON_SCHEMA = "ay-ws/v1";

// A workspace found under the standard layout.
export interface WsEntry {
  owner: string;
  repo: string;
  branch: string;
  path: string;
  agents: { live: number };
  git?: GitStatus | null;
  gitError?: string;
}

// readStatus can block up to git's 120s timeout per workspace, so status joins
// run through a small worker pool instead of one unbounded Promise.all.
const STATUS_CONCURRENCY = 8;
// Branch names may contain `/`, so the walk below `tree/` is recursive; this
// bounds a pathological/looping layout, not a legitimate branch depth.
const MAX_BRANCH_DEPTH = 8;

/**
 * Path containment that matches how the OS actually compares paths: segment
 * boundaries via path.relative (never a raw startsWith), case-insensitive on
 * Windows (and macOS's default case-insensitive FS is fine with this too —
 * false positives there require two dirs differing only by case).
 */
export function isPathInside(parent: string, child: string): boolean {
  let p = path.resolve(parent);
  let c = path.resolve(child);
  if (process.platform === "win32") {
    p = p.toLowerCase();
    c = c.toLowerCase();
  }
  const rel = path.relative(p, c);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** True when `dir` is a git checkout root (`.git` file = linked worktree, dir = clone). */
function isCheckoutRoot(dir: string): boolean {
  return existsSync(path.join(dir, ".git"));
}

// List real subdirectories (no symlinks, no dotdirs), tolerating vanished dirs.
//
// The ITERATION is inside the try, not just the open. `opendir` is lazy on some
// runtimes (notably Bun): the ENOENT for a missing directory surfaces from the
// first `for await` step, not from the `await opendir(...)`, so a try that wraps
// only the open lets it escape — walkWorkspaces would throw on a missing root
// instead of returning [].
async function subdirs(dir: string): Promise<string[]> {
  const out: string[] = [];
  try {
    for await (const ent of await opendir(dir)) {
      if (ent.name.startsWith(".")) continue;
      if (ent.isDirectory()) {
        out.push(ent.name);
      } else if (ent.isSymbolicLink()) {
        // never follow symlinks — a link cycle under tree/ must not loop the walk
        continue;
      }
    }
  } catch {
    // Vanished/unreadable dir — a partial listing is still the right answer.
    return out.sort();
  }
  return out.sort();
}

/**
 * Walk `<wsRoot>/<owner>/<repo>/tree/**` collecting checkout roots. The branch
 * may contain `/`, so below `tree/` we descend until a `.git` marker is found
 * (a checkout root is never nested inside another checkout in this layout),
 * bounded by MAX_BRANCH_DEPTH.
 */
export async function walkWorkspaces(wsRoot: string): Promise<Omit<WsEntry, "agents">[]> {
  const found: Omit<WsEntry, "agents">[] = [];

  async function walkBranches(dir: string, owner: string, repo: string, segs: string[]) {
    if (segs.length > MAX_BRANCH_DEPTH) return;
    for (const name of await subdirs(dir)) {
      const p = path.join(dir, name);
      const branchSegs = [...segs, name];
      if (isCheckoutRoot(p)) {
        found.push({ owner, repo, branch: branchSegs.join("/"), path: p });
      } else {
        await walkBranches(p, owner, repo, branchSegs);
      }
    }
  }

  for (const owner of await subdirs(wsRoot)) {
    for (const repo of await subdirs(path.join(wsRoot, owner))) {
      const tree = path.join(wsRoot, owner, repo, "tree");
      try {
        if (!(await lstat(tree)).isDirectory()) continue;
      } catch {
        continue;
      }
      await walkBranches(tree, owner, repo, []);
    }
  }
  return found;
}

/** Live (non-exited) agents whose cwd sits inside `wsPath`. */
function liveAgentsIn(records: GlobalPidRecord[], wsPath: string): GlobalPidRecord[] {
  return records.filter((r) => r.cwd && isPathInside(wsPath, r.cwd));
}

// Run `fn` over items with at most `limit` in flight (order preserved).
async function mapBounded<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Resolve a status/inspect operand deterministically:
 *   1. `--path` forces path, `--spec` forces source-spec parsing
 *   2. an operand that exists on disk is a path
 *   3. otherwise it must parse as a source (owner/repo[@branch|/tree/branch] or URL)
 * Prints the normalized resolution so the user always sees what was addressed.
 */
export async function resolveOperand(
  prov: Provision,
  operand: string,
  mode: "auto" | "path" | "spec",
  wsRoot: string | undefined,
): Promise<{ dir: string; spec: RepoSpec | null }> {
  const asPath = () => {
    const dir = path.resolve(operand);
    if (!existsSync(dir)) throw new Error(`path does not exist: ${dir}`);
    if (!isCheckoutRoot(dir)) throw new Error(`not a git checkout root (no .git): ${dir}`);
    return { dir, spec: null };
  };
  const asSpec = () => {
    const spec = prov.parseSource(operand);
    if (!spec) {
      throw new Error(
        `cannot parse "${operand}" as a source — expected <owner>/<repo>, ` +
          `<owner>/<repo>@<branch>, <owner>/<repo>/tree/<branch>, or a github URL` +
          (existsSync(operand) ? "" : " (and it is not an existing path)"),
      );
    }
    const dir = prov.folderFor(spec, wsRoot);
    if (!existsSync(dir))
      throw new Error(`workspace not provisioned: ${dir}  (ay ws new ${operand})`);
    return { dir, spec };
  };
  if (mode === "path") return asPath();
  if (mode === "spec") return asSpec();
  // auto: an existing local path wins; only then try the spec grammar.
  if (existsSync(path.resolve(operand))) return asPath();
  return asSpec();
}

/**
 * Default source for `ws fork`: the calling agent's registered cwd when run
 * inside an agent (AGENT_YES_PID is the wrapper pid of the enclosing agent),
 * else the current directory.
 */
async function defaultForkFrom(): Promise<string> {
  const envPid = Number(process.env.AGENT_YES_PID);
  if (envPid > 0) {
    const recs = await listRecords(undefined, {
      all: true,
      active: false,
      json: false,
      latest: false,
      cwdScope: null,
    });
    const self = recs.find((r) => r.wrapper_pid === envPid) ?? recs.find((r) => r.pid === envPid);
    if (self?.cwd) return self.cwd;
  }
  return process.cwd();
}

// ---------------------------------------------------------------------------
// arg parsing (tiny, flag-only — no positional grammar beyond one operand)
// ---------------------------------------------------------------------------

function parseFlags(
  args: string[],
  known: Record<string, "bool" | "value">,
): { flags: Record<string, string | boolean>; positional: string[] } {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq === -1 ? a.slice(2) : a.slice(2, eq);
    const kind = known[name];
    if (!kind) throw new Error(`unknown flag --${name}`);
    if (kind === "bool") {
      if (eq !== -1) throw new Error(`--${name} takes no value`);
      flags[name] = true;
    } else {
      const v = eq !== -1 ? a.slice(eq + 1) : args[++i];
      if (v === undefined) throw new Error(`--${name} requires a value`);
      flags[name] = v;
    }
  }
  return { flags, positional };
}

// ---------------------------------------------------------------------------
// subcommands
// ---------------------------------------------------------------------------

/**
 * Data API shared by `ay ws ls` and serve's `GET /api/ws`: every workspace
 * under the standard layout with its live-agent count, optionally joined with
 * git status (bounded concurrency — readStatus can block on git's timeout).
 */
export async function collectWorkspaces(opts?: {
  status?: boolean;
}): Promise<{ wsRoot: string; workspaces: WsEntry[] }> {
  const prov = await loadProvision();
  const wsRoot = prov.resolveWsRoot(getProvisionRoot());

  const [bare, records] = await Promise.all([
    walkWorkspaces(wsRoot),
    listRecords(undefined, {
      all: false,
      active: false,
      json: false,
      latest: false,
      cwdScope: null,
    }),
  ]);

  let entries: WsEntry[] = bare.map((w) => ({
    ...w,
    agents: { live: liveAgentsIn(records, w.path).length },
  }));

  if (opts?.status) {
    entries = await mapBounded(entries, STATUS_CONCURRENCY, async (e) => ({
      ...e,
      ...(await gitStatus(prov, e.path)),
    }));
  }
  return { wsRoot, workspaces: entries };
}

async function cmdWsLs(args: string[]): Promise<number> {
  const { flags, positional } = parseFlags(args, { status: "bool", json: "bool" });
  if (positional.length > 0) throw new Error(`ws ls takes no positional args`);
  const { wsRoot, workspaces: entries } = await collectWorkspaces({ status: !!flags.status });

  if (flags.json) {
    process.stdout.write(
      JSON.stringify({ schema: WS_JSON_SCHEMA, wsRoot, workspaces: entries }, null, 2) + "\n",
    );
    return 0;
  }

  if (entries.length === 0) {
    process.stderr.write(`no workspaces under ${wsRoot} (layout <owner>/<repo>/tree/<branch>)\n`);
    return 0;
  }

  const specOf = (e: WsEntry) => `${e.owner}/${e.repo}@${e.branch}`;
  const specW = Math.max(9, ...entries.map((e) => specOf(e).length));
  const agentsW = 6;
  const header = flags.status
    ? `${"WORKSPACE".padEnd(specW)}  ${"AGENTS".padEnd(agentsW)}  GIT\n`
    : `${"WORKSPACE".padEnd(specW)}  ${"AGENTS".padEnd(agentsW)}  PATH\n`;
  process.stdout.write(header);
  for (const e of entries) {
    const agents = e.agents.live > 0 ? String(e.agents.live) : "-";
    const tail = flags.status ? gitSummary(e) : e.path;
    process.stdout.write(`${specOf(e).padEnd(specW)}  ${agents.padEnd(agentsW)}  ${tail}\n`);
  }
  if (entries.some((e) => e.agents.live > 0)) {
    process.stderr.write(`\n  ay ls --cwd <path>    # the agents inside a workspace\n`);
  }
  return 0;
}

function gitSummary(e: WsEntry): string {
  if (e.gitError) return `error: ${e.gitError}`;
  const g = e.git;
  if (!g) return "?";
  const parts: string[] = [];
  if (g.dirty) parts.push("dirty");
  if (g.ahead > 0) parts.push(`ahead ${g.ahead}`);
  if (g.behind > 0) parts.push(`behind ${g.behind}`);
  if (!g.hasUpstream) parts.push("no-upstream");
  return parts.length ? parts.join(", ") : "clean";
}

/** The state of a checkout, or why there is none. */
async function gitStatus(prov: Provision, dir: string): Promise<Pick<WsEntry, "git" | "gitError">> {
  try {
    return { git: await prov.readStatus(dir) };
  } catch (err) {
    return { git: null, gitError: (err as Error).message.slice(0, 200) };
  }
}

/**
 * One workspace's WsEntry by checkout dir — git status + live-agent count, the
 * owner/repo/branch back-derived from the layout when `spec` isn't provided.
 * Shared by `ay ws status` and serve's `GET /api/ws/status`.
 */
export async function workspaceStatus(dir: string, spec?: RepoSpec | null): Promise<WsEntry> {
  const prov = await loadProvision();
  const state = await gitStatus(prov, dir);

  // Fill owner/repo/branch from the layout when addressed by path, best-effort.
  const layoutSpec =
    spec ??
    (() => {
      const root = prov.resolveWsRoot(getProvisionRoot());
      if (!isPathInside(root, dir)) return null;
      const segs = path.relative(root, dir).split(path.sep);
      return segs.length >= 4 && segs[2] === "tree"
        ? { owner: segs[0]!, repo: segs[1]!, branch: segs.slice(3).join("/") }
        : null;
    })();

  return {
    owner: layoutSpec?.owner ?? "",
    repo: layoutSpec?.repo ?? "",
    branch: layoutSpec?.branch ?? state.git?.branch ?? "",
    path: dir,
    agents: {
      live: liveAgentsIn(
        await listRecords(undefined, {
          all: false,
          active: false,
          json: false,
          latest: false,
          cwdScope: null,
        }),
        dir,
      ).length,
    },
    ...state,
  };
}

async function cmdWsStatus(args: string[]): Promise<number> {
  const { flags, positional } = parseFlags(args, { json: "bool", path: "bool", spec: "bool" });
  if (flags.path && flags.spec) throw new Error("--path and --spec are mutually exclusive");
  if (positional.length > 1) throw new Error("ws status takes at most one target");
  const prov = await loadProvision();
  const wsRoot = getProvisionRoot();
  const operand = positional[0] ?? ".";
  const mode = flags.path ? "path" : flags.spec ? "spec" : "auto";
  const { dir, spec } = await resolveOperand(prov, operand, mode, wsRoot);
  const entry = await workspaceStatus(dir, spec);

  if (flags.json) {
    process.stdout.write(
      JSON.stringify({ schema: WS_JSON_SCHEMA, workspace: entry }, null, 2) + "\n",
    );
    return entry.git ? 0 : 1;
  }
  const { git } = entry;
  process.stdout.write(
    `${dir}\n` +
      (entry.owner ? `  spec:     ${entry.owner}/${entry.repo}@${entry.branch}\n` : "") +
      (git ? `  branch:   ${git.branch} @ ${git.head}\n` : "") +
      `  state:    ${gitSummary(entry)}\n` +
      `  agents:   ${entry.agents.live} live\n`,
  );
  if (entry.agents.live > 0) process.stderr.write(`\n  ay ls --cwd ${dir}\n`);
  return git ? 0 : 1;
}

async function cmdWsNew(args: string[]): Promise<number> {
  const { flags, positional } = parseFlags(args, { create: "bool" });
  const source = positional[0];
  if (!source || positional.length > 1)
    throw new Error("usage: ay ws new <owner>/<repo>[@branch] [--create]");
  const prov = await loadProvision();
  const wsRoot = getProvisionRoot();
  const spec = prov.parseSource(source);
  if (!spec) throw new Error(`cannot parse "${source}" as a source (owner/repo[@branch] or URL)`);

  // Echo the normalized target before mutating anything.
  process.stderr.write(`provisioning ${spec.owner}/${spec.repo}@${spec.branch} …\n`);
  let res = await prov.provision(spec, { wsRoot });
  if (!res.ok && res.reason === "branch-not-found" && flags.create) {
    process.stderr.write(`branch not found on remote — creating it locally (--create)\n`);
    res = await prov.createBranch(spec, { wsRoot });
  }
  if (!res.ok) {
    process.stderr.write(
      `provision failed (${res.reason ?? "error"}): ${res.error ?? "unknown"}\n` +
        (res.reason === "branch-not-found" && !flags.create
          ? `  (branch missing on the remote — re-run with --create to branch off the default)\n`
          : ""),
    );
    if (res.reason === "auth-missing") {
      for (const line of await prov.gitAuthHint()) process.stderr.write(`  ${line}\n`);
    }
    return 1;
  }
  process.stdout.write(`${res.action}  ${res.folder}\n`);
  return 0;
}

async function cmdWsFork(args: string[]): Promise<number> {
  const { flags, positional } = parseFlags(args, { from: "value", wip: "bool" });
  const branch = positional[0];
  if (!branch || positional.length > 1)
    throw new Error("usage: ay ws fork <new-branch> [--from <path>] [--wip]");
  const prov = await loadProvision();
  const fromCwd = path.resolve(
    typeof flags.from === "string" ? flags.from : await defaultForkFrom(),
  );

  process.stderr.write(
    `forking ${fromCwd} → branch ${branch}${flags.wip ? " (with WIP)" : ""} …\n`,
  );
  const res = await prov.forkWorktree({
    fromCwd,
    branch,
    wsRoot: getProvisionRoot(),
    wip: !!flags.wip,
  });
  if (!res.ok) {
    process.stderr.write(`fork failed: ${res.error ?? "unknown"}\n`);
    return 1;
  }
  process.stdout.write(`${res.action}  ${res.folder}\n`);
  // `cd <dir> && ay …`, never `ay … --cwd <dir>`: on an agent run `--cwd` is not
  // an agent-yes flag at all — it is forwarded to the target CLI, which dies on
  // the unknown option. cd has no such problem and puts every relative path in
  // the command in the same place as the agent.
  process.stderr.write(`\n  cd ${res.folder} && ay claude -- "<prompt>"   # work there\n`);
  return 0;
}

function wsHelp(): number {
  process.stdout.write(
    `ay ws - workspaces under <wsRoot>/<owner>/<repo>/tree/<branch>\n` +
      `\n` +
      `  ay ws ls [--status] [--json]           list workspaces (+git state, +live agent count)\n` +
      `  ay ws status [<spec|path>] [--json]    one workspace's git state (default: cwd)\n` +
      `  ay ws new <owner>/<repo>[@branch]      clone/refresh a workspace  (--create: new branch)\n` +
      `  ay ws fork <branch> [--from <path>]    sibling worktree off HEAD  (--wip: carry changes)\n` +
      `\n` +
      `  targets: owner/repo, owner/repo@branch, owner/repo/tree/branch, github URL, or a path\n` +
      `  wsRoot:  CODEHOST_WS_ROOT > config provisionRoot > ~/ws\n`,
  );
  return 0;
}

/** `ay ws <sub> …` dispatcher (called from runSubcommand). */
export async function cmdWs(args: string[]): Promise<number> {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "ls":
    case "list":
      return cmdWsLs(rest);
    case "status":
      return cmdWsStatus(rest);
    case "new":
      return cmdWsNew(rest);
    case "fork":
      return cmdWsFork(rest);
    case undefined:
    case "help":
    case "--help":
    case "-h":
      return wsHelp();
    default:
      process.stderr.write(`ay ws: unknown subcommand "${sub}"\n\n`);
      wsHelp();
      return 1;
  }
}
