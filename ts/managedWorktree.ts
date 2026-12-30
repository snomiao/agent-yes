import { execFile } from "node:child_process";
import { lstat, mkdir, readFile, realpath, appendFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { lock } from "proper-lockfile";
import { inBoxClone, NOT_IN_A_CLONE } from "./gitLook.ts";
import { getGlobalPidIndexPath } from "./globalPidIndex.ts";
import { resolveWorkDir } from "./workDir.ts";
import { ownEnv } from "./ownEnv.ts";
import { programInPath } from "./windowsPrograms.ts";

const exec = promisify(execFile);

/** Strip the single option already recognized by the shared launch parser. */
export function takeWorktreeOption(args: string[], name: unknown) {
  if (typeof name !== "string" || !name) throw new Error("--worktree requires one name");
  validateName(name);
  const index = args.findIndex((a) => a === "--worktree" || a.startsWith("--worktree="));
  if (index < 0) throw new Error("missing --worktree option");
  const rest = [...args];
  rest.splice(index, args[index] === "--worktree" ? 2 : 1);
  return { name, args: rest };
}

function validateName(name: string) {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(name) ||
    name.includes("..") ||
    name.endsWith(".") ||
    name.endsWith(".lock")
  ) {
    throw new Error(
      "worktree name must be a simple branch name (letters, digits, '.', '_' or '-')",
    );
  }
}

/** Git must resolve the requested cwd, even when called from a Git hook. */
function gitEnv() {
  const env = ownEnv();
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  return env;
}

async function git(cwd: string, args: string[]) {
  const result = await exec(programInPath("git"), ["-C", cwd, ...args], {
    env: gitEnv(),
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return result.stdout.trimEnd();
}

async function directory(dir: string) {
  await mkdir(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "EEXIST") throw e;
  });
  const st = await lstat(dir);
  if (!st.isDirectory() || st.isSymbolicLink())
    throw new Error("managed worktree directories must not be symlinks");
}

/** Admission needs a complete snapshot, unlike the best-effort status reader. */
async function worktreeRegistrySnapshot() {
  const bytes = await readFile(getGlobalPidIndexPath()).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return Buffer.alloc(0);
    throw e;
  });
  const invalid = () => new Error("cannot prove worktree idle: registry is incomplete or invalid");
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw invalid();
  }
  if (raw.trim() && !raw.endsWith("\n")) throw invalid();
  const merged = new Map<number, Record<string, unknown>>();
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let doc: Record<string, unknown>;
    try {
      doc = JSON.parse(line);
    } catch {
      throw invalid();
    }
    if (
      !doc ||
      typeof doc !== "object" ||
      Array.isArray(doc) ||
      !Number.isSafeInteger(doc.pid) ||
      Number(doc.pid) <= 0 ||
      Number(doc.pid) > 0x7fffffff
    )
      throw invalid();
    const pid = Number(doc.pid);
    merged.set(pid, { ...merged.get(pid), ...doc });
  }
  return [...merged.values()].map((doc) => {
    if (
      typeof doc.cwd !== "string" ||
      !path.isAbsolute(doc.cwd) ||
      doc.cwd.includes("\0") ||
      typeof doc.cli !== "string" ||
      !doc.cli ||
      typeof doc.started_at !== "number" ||
      !Number.isFinite(doc.started_at) ||
      doc.started_at < 0 ||
      typeof doc.status !== "string" ||
      !["active", "idle", "exited"].includes(doc.status) ||
      (doc.agent_id != null && typeof doc.agent_id !== "string")
    )
      throw invalid();
    return {
      pid: Number(doc.pid),
      cwd: doc.cwd,
      cli: doc.cli,
      started_at: doc.started_at,
      status: doc.status,
      agent_id: doc.agent_id as string | null | undefined,
    };
  });
}

export async function assertWorktreeIdle(dir: string) {
  const wanted = await realpath(dir);
  const rows = await worktreeRegistrySnapshot();
  for (const r of rows) {
    if (r.status === "exited") continue;
    let alive = true;
    try {
      process.kill(r.pid, 0);
    } catch (e) {
      alive = (e as NodeJS.ErrnoException).code === "EPERM";
    }
    if (!alive) continue;
    const observed = await resolveWorkDir(r);
    for (const cwd of [r.cwd, observed.workdir]) {
      if (!cwd) continue;
      const resolved = await realpath(cwd).catch(() => path.resolve(cwd));
      const rel = path.relative(wanted, resolved);
      if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
        throw new Error(
          "a live agent already occupies this worktree; stop it before reusing or removing it",
        );
      }
    }
  }
}

async function context(cwd: string, name: string) {
  validateName(name);
  // Always use the primary checkout, including when invoked from another linked worktree.
  const common = await realpath(
    await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  );
  const listing = await git(cwd, ["worktree", "list", "--porcelain", "-z"]);
  const first = listing
    .split("\0")
    .find((s) => s.startsWith("worktree "))
    ?.slice(9);
  if (!first || listing.split("\0").slice(0, 3).includes("bare"))
    throw new Error("a non-bare git checkout is required");
  const root = await realpath(first);
  const state = path.join(root, ".agent-yes");
  await directory(state);
  const parent = path.join(state, ".worktrees");
  await directory(parent);
  return { root, common, state, parent, target: path.join(parent, name) };
}

async function registered(cwd: string, target: string, name: string) {
  const data = await git(cwd, ["worktree", "list", "--porcelain", "-z"]);
  const blocks = data.split("\0\0");
  for (const b of blocks) {
    const fields = b.split("\0");
    const entry = fields.find((f) => f.startsWith("worktree "))?.slice(9);
    if (!entry || !fields.includes(`branch refs/heads/${name}`)) continue;
    const registeredPath = await realpath(entry).catch(() => path.resolve(entry));
    const equal =
      process.platform === "win32"
        ? registeredPath.toLowerCase() === target.toLowerCase()
        : registeredPath === target;
    if (equal) return true;
  }
  return false;
}

/** Create once from the invoking HEAD; never reset or switch an existing branch. */
export async function prepareManagedWorktree(cwd: string, name: string) {
  if (await inBoxClone(cwd)) throw new Error(`${cwd} is ${NOT_IN_A_CLONE}`);
  const c = await context(cwd, name);
  const release = await lock(c.parent, {
    realpath: true,
    retries: { retries: 4, minTimeout: 50, maxTimeout: 200 },
  });
  try {
    const st = await lstat(c.target).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (st) {
      if (!st.isDirectory() || st.isSymbolicLink() || !(await registered(cwd, c.target, name))) {
        throw new Error(
          "existing path is not the matching registered worktree; refusing to reuse it",
        );
      }
      await assertWorktreeIdle(c.target);
      return c.target;
    }
    if (await registered(cwd, c.target, name))
      throw new Error(
        "worktree registration exists but its directory is missing; repair it with git first",
      );
    const head = await git(cwd, ["rev-parse", "--verify", "HEAD"]);
    await git(cwd, ["check-ref-format", "--branch", name]);
    // A rooted ignore applies only to the primary checkout, not .agent-yes data in siblings.
    const exclude = path.join(c.common, "info", "exclude");
    const old = await readFile(exclude, "utf8").catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return "";
      throw e;
    });
    if (!old.split(/\r?\n/).includes("/.agent-yes/")) {
      await mkdir(path.dirname(exclude), { recursive: true });
      await appendFile(exclude, `${old.endsWith("\n") || old === "" ? "" : "\n"}/.agent-yes/\n`);
    }
    await git(cwd, ["worktree", "add", "-b", name, c.target, head]);
    return c.target;
  } finally {
    await release();
  }
}

/** No --force: Git performs its own final dirty/in-use check as well. Leaves the branch. */
export async function removeManagedWorktree(cwd: string, name: string) {
  const c = await context(cwd, name);
  const release = await lock(c.parent, {
    realpath: true,
    retries: { retries: 4, minTimeout: 50, maxTimeout: 200 },
  });
  try {
    const st = await lstat(c.target);
    if (!st.isDirectory() || st.isSymbolicLink() || !(await registered(cwd, c.target, name)))
      throw new Error("not the matching registered worktree");
    const here = await realpath(cwd);
    if (here === c.target || here.startsWith(c.target + path.sep))
      throw new Error("run removal from outside the target worktree");
    await assertWorktreeIdle(c.target);
    if (await git(c.target, ["status", "--porcelain", "--untracked-files=all"]))
      throw new Error("worktree has uncommitted or untracked changes");
    const head = await git(c.target, ["rev-parse", "HEAD"]);
    await git(cwd, ["merge-base", "--is-ancestor", head, "HEAD"]).catch(() => {
      throw new Error("worktree has commits not merged into the invoking checkout's HEAD");
    });
    await git(cwd, ["worktree", "remove", c.target]);
  } finally {
    await release();
  }
}

export async function cmdWorktree(args: string[]) {
  if (args.length !== 2 || args[0] !== "rm") throw new Error("usage: ay worktree rm <name>");
  await removeManagedWorktree(process.cwd(), args[1]!);
  process.stdout.write("Worktree removed; its branch is preserved.\n");
  return 0;
}
