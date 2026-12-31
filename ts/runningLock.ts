import { execFileSync } from "child_process";
import { lock } from "proper-lockfile";
import { agentYesHome } from "./agentYesHome.ts";
import { mkdir, readFile, rename, writeFile } from "fs/promises";
import { homedir } from "os";
import path from "path";
import { ownEnv } from "./ownEnv.ts";
import { programInPath } from "./windowsPrograms.ts";

export interface Task {
  cwd: string;
  gitRoot?: string;
  task: string;
  pid: number;
  status: "running" | "queued" | "completed" | "failed";
  startedAt: number;
  lockedAt: number;
}

interface LockFile {
  tasks: Task[];
}

const getLockDir = agentYesHome;
const getLockFile = () => path.join(getLockDir(), "running.lock.json");

async function withQueueLock<T>(fn: () => Promise<T>) {
  await mkdir(getLockDir(), { recursive: true });
  const release = await lock(getLockFile(), {
    realpath: false,
    retries: { retries: 10, minTimeout: 30, maxTimeout: 500 },
  });
  try {
    return await fn();
  } finally {
    await release();
  }
}

const MAX_RETRIES = 5;
const RETRY_DELAYS = [50, 100, 200, 400, 800]; // exponential backoff in ms
const POLL_INTERVAL = 2000; // 2 seconds

/**
 * Check if a process is running
 */
function isProcessRunning(pid: number): boolean {
  try {
    // Sending signal 0 checks if process exists without killing it;
    // EPERM means the process exists but we lack permission to signal it.
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * Build an env that scrubs inherited GIT_* repo-locating vars so the spawned
 * `git` resolves the repo from `cwd` only. Without this, running inside a git
 * hook (where GIT_DIR / GIT_INDEX_FILE / GIT_WORK_TREE / GIT_COMMON_DIR are
 * exported) makes `git rev-parse --show-toplevel` use the hook's repo context
 * instead of the requested directory.
 */
function gitCleanEnv() {
  const env = ownEnv();
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  return env;
}

/**
 * Get git repository root for a directory
 */
function getGitRoot(cwd: string): string | null {
  try {
    const result = execFileSync(programInPath("git"), ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
      env: gitCleanEnv(),
    });
    return result.trim();
  } catch {
    return null;
  }
}

/**
 * Check if directory is in a git repository
 */
function isGitRepo(cwd: string): boolean {
  try {
    const gitRoot = getGitRoot(cwd);
    return gitRoot !== null;
  } catch {
    return false;
  }
}

/**
 * Resolve path to real path (handling symlinks)
 */
function resolveRealPath(p: string): string {
  try {
    return path.resolve(p);
  } catch {
    return p;
  }
}

/**
 * Sleep for a given number of milliseconds
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Read lock file with retry logic and stale lock cleanup
 */
async function readLockFile(file = getLockFile()): Promise<LockFile> {
  try {
    const data = JSON.parse(await readFile(file, "utf8")) as {
      tasks: Array<
        Task & {
          git_root?: string;
          prompt?: string;
          started_at?: number;
        }
      >;
    };
    return {
      tasks: data.tasks
        .filter((t) => isProcessRunning(t.pid))
        .map((t) => ({
          cwd: t.cwd,
          pid: t.pid,
          gitRoot: t.gitRoot ?? t.git_root,
          task: t.task ?? t.prompt ?? "",
          status: t.status,
          startedAt: t.startedAt ?? t.started_at!,
          lockedAt: t.lockedAt ?? t.startedAt ?? t.started_at!,
        })),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { tasks: [] };
    // A corrupt or malformed queue must not block every future launch: treat
    // it as empty (the next write replaces it), matching the Rust runtime.
    if (error instanceof SyntaxError || error instanceof TypeError) return { tasks: [] };
    throw error;
  }
}

/**
 * Write lock file atomically with retry logic
 */
async function writeLockFile(lockFile: LockFile, retryCount = 0): Promise<void> {
  try {
    const lockDir = getLockDir();
    const lockFilePath = getLockFile();
    await mkdir(lockDir, { recursive: true });

    const tempFile = `${lockFilePath}.tmp.${process.pid}`;
    await writeFile(tempFile, JSON.stringify(lockFile, null, 2), "utf8");

    // Atomic rename
    await rename(tempFile, lockFilePath);
  } catch (error) {
    if (retryCount < MAX_RETRIES) {
      // Exponential backoff retry
      await sleep(RETRY_DELAYS[retryCount] || 800);
      return writeLockFile(lockFile, retryCount + 1);
    }
    throw error;
  }
}

// Check and claim under one metadata lock in both runtimes. Never hold the
// lock while waiting for a running task to finish.
async function claimTask(task: Task): Promise<Task[]> {
  return withQueueLock(async () => {
    const queue = await readLockFile();
    const legacyHome = process.env.CLAUDE_YES_HOME || (!process.env.AGENT_YES_HOME && homedir());
    const legacy = legacyHome && path.join(legacyHome, ".claude-yes", "running.lock.json");
    const oldTasks = legacy && legacy !== getLockFile() ? (await readLockFile(legacy)).tasks : [];
    const blockers = [...queue.tasks, ...oldTasks].filter(
      (t) =>
        t.pid !== task.pid &&
        t.status === "running" &&
        (t.gitRoot || t.cwd) === (task.gitRoot || task.cwd),
    );
    const status = blockers.length ? "queued" : "running";
    const previous = queue.tasks.find((t) => t.pid === task.pid);
    if (status === "running" || previous?.status !== "queued") {
      queue.tasks = queue.tasks.filter((t) => t.pid !== task.pid);
      queue.tasks.push({ ...task, status });
      await writeLockFile(queue);
    }
    return blockers;
  });
}

/**
 * Update task status
 */
async function updateTaskStatus(pid: number, status: Task["status"]): Promise<void> {
  await withQueueLock(async () => {
    const queue = await readLockFile();
    const task = queue.tasks.find((t) => t.pid === pid);
    if (task) {
      task.status = status;
      await writeLockFile(queue);
    }
  });
}

async function removeTask(pid: number): Promise<void> {
  await withQueueLock(async () => {
    const queue = await readLockFile();
    queue.tasks = queue.tasks.filter((t) => t.pid !== pid);
    await writeLockFile(queue);
  });
}

/**
 * Wait for lock to be released
 */
async function waitForUnlock(blockingTasks: Task[], currentTask: Task): Promise<void> {
  let blockingTask = blockingTasks[0];
  if (!blockingTask) return;
  console.log(`⏳ Queueing for unlock of: ${blockingTask.task}`);
  console.log(`   Press 'b' to bypass queue, 'k' to kill previous instance`);

  // Set up keyboard input handling
  const stdin = process.stdin;
  const wasRaw = stdin.isRaw;
  stdin.setRawMode?.(true);
  stdin.resume();

  let bypassed = false;
  let killed = false;

  const keyHandler = (key: Buffer) => {
    const char = key.toString();
    if (char === "b" || char === "B") {
      console.log("\n⚡ Bypassing queue...");
      bypassed = true;
    } else if (char === "k" || char === "K") {
      console.log("\n🔪 Killing previous instance...");
      killed = true;
    }
  };

  stdin.on("data", keyHandler);

  let dots = 0;
  while (true) {
    if (bypassed) {
      // Force bypass - update status to running immediately
      await updateTaskStatus(currentTask.pid, "running");
      console.log("✓ Queue bypassed, starting task...");
      break;
    }

    if (killed && blockingTask) {
      // Kill the blocking task's process
      try {
        process.kill(blockingTask.pid, "SIGTERM");
        console.log(`✓ Killed process ${blockingTask.pid}`);
        // Wait a bit for the process to be killed
        await sleep(1000);
      } catch (err) {
        console.log(`⚠️  Could not kill process ${blockingTask.pid}: ${err}`);
      }
      killed = false; // Reset flag after attempting kill
    }

    await sleep(POLL_INTERVAL);

    [blockingTask] = await claimTask(currentTask);

    if (!blockingTask) {
      console.log(`\n✓ Lock released, starting task...`);
      break;
    }

    // Show progress indicator
    dots = (dots + 1) % 4;
    process.stdout.write(`\r⏳ Queueing${".".repeat(dots)}${" ".repeat(3 - dots)}`);
  }

  // Clean up keyboard handler
  stdin.off("data", keyHandler);
  stdin.setRawMode?.(wasRaw);
  if (!wasRaw) stdin.pause();
}

/**
 * Read the current lock file (exported for tray and other consumers)
 */
export { readLockFile };

/**
 * Get the count of currently running agents
 */
export async function getRunningAgentCount(): Promise<{ count: number; tasks: Task[] }> {
  const lockFile = await readLockFile();
  const running = lockFile.tasks.filter((t) => t.status === "running");
  return { count: running.length, tasks: running };
}

/**
 * Clean stale locks from the lock file
 */
export async function cleanStaleLocks(): Promise<void> {
  await withQueueLock(async () => writeLockFile(await readLockFile()));
}

/**
 * Acquire lock or wait if locked
 */
export async function acquireLock(
  cwd: string,
  prompt: string = "no prompt provided",
): Promise<void> {
  const resolvedCwd = resolveRealPath(cwd);
  const gitRoot = isGitRepo(resolvedCwd) ? getGitRoot(resolvedCwd) : null;

  const task: Task = {
    cwd: resolvedCwd,
    gitRoot: gitRoot || undefined,
    task: prompt.substring(0, 100), // Limit task description length
    pid: process.pid,
    status: "running",
    startedAt: Date.now(),
    lockedAt: Date.now(),
  };

  const blockers = await claimTask(task);
  if (blockers.length) await waitForUnlock(blockers, task);
}

/**
 * Release lock for current process
 */
export async function releaseLock(pid: number = process.pid): Promise<void> {
  await removeTask(pid);
}

/**
 * Update status of current task
 */
export async function updateCurrentTaskStatus(
  status: Task["status"],
  pid: number = process.pid,
): Promise<void> {
  await updateTaskStatus(pid, status);
}

/**
 * Check if we should use locking for this directory
 * Only use locking if we're in a git repository
 */
export function shouldUseLock(_cwd: string): boolean {
  // Only use lock if in git repo OR if explicitly requested
  // For now, use lock for all cases to handle same-dir conflicts
  return true;
}
