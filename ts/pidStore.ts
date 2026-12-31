import { mkdir, writeFile } from "fs/promises";
import { randomBytes } from "node:crypto";
import path from "path";
import { logger } from "./logger.ts";
import { JsonlStore } from "./JsonlStore.ts";
import { agentYesHome } from "./agentYesHome.ts";
import { createSessionLogBase, compactWorkspaceLogs } from "./logArchive.ts";
import type { AgentPermissions } from "./agentPermissions.ts";
import {
  appendGlobalPid,
  maybeCompactGlobalPids,
  pruneOldLogs,
  updateGlobalPidStatus,
} from "./globalPidIndex.ts";

export interface PidRecord {
  _id?: string;
  pid: number;
  cli: string;
  args: string;
  prompt?: string;
  cwd: string;
  logFile: string;
  fifoFile: string;
  status: "idle" | "active" | "exited";
  exitReason: string;
  exitCode?: number;
  startedAt: number;
  // Stable id minted at registration; mirrored to the global index as `agent_id`.
  agentId?: string;
  /** Permission posture at spawn time; mirrored to the global index. */
  permissions?: AgentPermissions;
  /** The child CLI's latest terminal title (OSC 0/2); mirrored as `title`. */
  title?: string;
}

export class PidStore {
  private storeDir: string;
  private store: JsonlStore<PidRecord>;
  /**
   * Signature of the last status patch this process wrote, per pid, so
   * `updateStatus` can skip an identical write. The runtime calls
   * `updateStatus(pid, "active")` for every PTY chunk (an idle Claude polls
   * `ESC[?6n` ~5x/s), and each call used to append to the project store AND
   * lock, re-read and append to the global index — for a value no reader could
   * tell apart from the previous one.
   */
  private lastStatusWritten = new Map<number, string>();
  private backgroundTasks = new Set<Promise<unknown>>();
  private logBases = new Map<number, string>();

  constructor(workingDir: string) {
    this.storeDir = path.resolve(workingDir, ".agent-yes");
    this.store = new JsonlStore<PidRecord>(path.join(this.storeDir, "pid-records.jsonl"));
  }

  async init(): Promise<void> {
    try {
      await this.ensureGitignore();
      await this.store.load();
      await this.cleanStaleRecords();
      // Best-effort, fire-and-forget: reclaim raw/rendered logs of long-dead
      // sessions across all projects. Index-driven so scattered pwd logs are
      // still swept. Never block startup on it.
      this.trackBackground(pruneOldLogs());
      this.trackBackground(compactWorkspaceLogs(path.dirname(this.storeDir)));
    } catch (error) {
      logger.warn("[pidStore] Failed to initialize:", error);
    }
  }

  async registerProcess({
    pid,
    cli,
    args,
    prompt,
    cwd,
    codexProfile,
    wrapperPid,
    parentPid,
    permissions,
  }: {
    pid: number;
    cli: string;
    args: string[];
    prompt?: string;
    cwd: string;
    codexProfile?: string;
    wrapperPid?: number;
    parentPid?: number;
    permissions?: AgentPermissions;
  }): Promise<PidRecord> {
    const now = Date.now();
    const argsJson = JSON.stringify(args);
    // The index points at the file readers should tail. During the run that is
    // the raw byte log (`ay logs`/`attach` stream it live); on clean exit it is
    // repointed to the rendered log via `markRendered`.
    const logFile = this.getRawLogPath(pid);
    const fifoFile = this.getFifoPath(pid);

    // Upsert by pid. Reuse an existing record's agent id so re-registration
    // (e.g. status churn) keeps the id stable; else adopt a caller-injected
    // AGENT_YES_AGENT_ID (so `ay serve`'s /api/spawn can hand back an id that
    // addresses this exact agent — index.ts strips it from the wrapped CLI's env
    // so subagents don't inherit it); else mint a fresh 12-hex id.
    const injected = process.env.AGENT_YES_AGENT_ID;
    const existing = this.store.findOne((doc) => doc.pid === pid);
    const agentId =
      existing?.agentId ??
      (injected && /^[0-9a-f]{6,32}$/i.test(injected) ? injected : randomBytes(6).toString("hex"));

    const record: Omit<PidRecord, "_id"> = {
      pid,
      cli,
      args: argsJson,
      permissions,
      prompt,
      cwd,
      logFile,
      fifoFile,
      status: "active",
      exitReason: "",
      startedAt: now,
      agentId,
    };

    // Registration rewrites the whole record, so forget any earlier status
    // write: the next updateStatus for this pid goes to disk again.
    this.lastStatusWritten.delete(pid);
    if (existing) {
      await this.store.updateById(existing._id!, record);
    } else {
      await this.store.append(record as PidRecord);
    }

    const result = this.store.findOne((doc) => doc.pid === pid);

    if (!result) {
      const allRecords = this.store.getAll();
      logger.error(`[pidStore] Failed to find record for PID ${pid}. All records:`, allRecords);
      throw new Error(`Failed to register process ${pid}`);
    }

    logger.debug(`[pidStore] Registered process ${pid}`);

    // Mirror to the cross-runtime global index (~/.agent-yes/pids.jsonl).
    // Fire-and-forget — failures must not block agent startup.
    this.trackBackground(
      appendGlobalPid({
        pid,
        cli,
        ...(codexProfile ? { codex_profile: codexProfile } : {}),
        prompt: prompt ?? null,
        cwd,
        log_file: logFile,
        fifo_file: fifoFile,
        status: "active",
        exit_code: null,
        exit_reason: null,
        started_at: now,
        wrapper_pid: wrapperPid ?? null,
        parent_pid: parentPid ?? null,
        agent_id: agentId,
        permissions: permissions ?? null,
      }).then(() => maybeCompactGlobalPids()),
    );

    return result;
  }

  async updateStatus(
    pid: number,
    status: PidRecord["status"],
    extra?: { exitReason?: string; exitCode?: number },
  ): Promise<void> {
    const existing = this.store.findOne((doc) => doc.pid === pid);
    if (!existing) return;

    // Write only on change. Claimed before the first await: the per-chunk
    // caller doesn't await, so a burst of calls overlaps, and each must see
    // the claim of the one before it.
    const sig = JSON.stringify([status, extra?.exitReason, extra?.exitCode]);
    if (this.lastStatusWritten.get(pid) === sig) return;
    this.lastStatusWritten.set(pid, sig);

    const patch: Partial<PidRecord> = { status };
    if (extra?.exitReason !== undefined) patch.exitReason = extra.exitReason;
    if (extra?.exitCode !== undefined) patch.exitCode = extra.exitCode;

    try {
      await this.store.updateById(existing._id!, patch);
    } catch (error) {
      // Not written: let the next identical call try again.
      if (this.lastStatusWritten.get(pid) === sig) this.lastStatusWritten.delete(pid);
      throw error;
    }
    logger.debug(`[pidStore] Updated process ${pid} status=${status}`);

    // Mirror to global index. Same fire-and-forget policy.
    this.trackBackground(
      updateGlobalPidStatus(pid, {
        status,
        exit_code: extra?.exitCode ?? null,
        exit_reason: extra?.exitReason ?? null,
      }),
    );
  }

  /** Record the child CLI's latest terminal title (see ts/titleScanner.ts —
   * callers are change-gated + rate-limited, so each call may write). */
  async updateTitle(pid: number, title: string): Promise<void> {
    const existing = this.store.findOne((doc) => doc.pid === pid);
    if (existing && existing.title !== title) {
      await this.store.updateById(existing._id!, { title });
    }
    // Mirror to global index. Same fire-and-forget policy as updateStatus.
    this.trackBackground(updateGlobalPidStatus(pid, { title }));
  }

  getAllRecords(): PidRecord[] {
    return this.store.getAll();
  }

  /** Project-local store dir: `<cwd>/.agent-yes`. Durable logs live here. */
  getStoreDir() {
    return this.storeDir;
  }

  getLogDir() {
    return path.resolve(this.storeDir, "logs");
  }

  /** Raw PTY byte log (runtime), `<cwd>/.agent-yes/<timestamp>.raw.log`. */
  getRawLogPath(pid: number) {
    return `${this.getLogBase(pid)}.raw.log`;
  }

  /** Rendered plain-text log (final), `<cwd>/.agent-yes/<timestamp>.log`. */
  getRenderedLogPath(pid: number) {
    return `${this.getLogBase(pid)}.log`;
  }

  private getLogBase(pid: number): string {
    let base = this.logBases.get(pid);
    if (!base) {
      base = createSessionLogBase(this.storeDir, pid);
      this.logBases.set(pid, base);
    }
    return base;
  }

  getFifoPath(pid: number) {
    if (process.platform === "win32") {
      return `\\\\.\\pipe\\agent-yes-${pid}`;
    } else {
      // Ephemeral IPC lives under the global home root, not the project dir:
      // keeps the FIFO on a local filesystem (reliable mkfifo) and stable even
      // if the project dir is moved/removed while the agent runs.
      return path.resolve(agentYesHome(), "fifo", `${pid}.stdin`);
    }
  }

  /**
   * Repoint a session's log from the raw byte stream to its rendered text log
   * (called on clean exit once the rendered log is durably written and the raw
   * log has been reclaimed). Updates both the local record and global index.
   */
  async markRendered(pid: number, renderedPath: string): Promise<void> {
    const existing = this.store.findOne((doc) => doc.pid === pid);
    if (existing) {
      await this.store.updateById(existing._id!, { logFile: renderedPath });
    }
    this.trackBackground(updateGlobalPidStatus(pid, { log_file: renderedPath }));
  }

  async cleanStaleRecords(): Promise<void> {
    const activeRecords = this.store.find((r) => r.status !== "exited");

    for (const record of activeRecords) {
      if (!this.isProcessAlive(record.pid)) {
        await this.store.updateById(record._id!, {
          status: "exited",
          exitReason: "stale-cleanup",
        });
        logger.debug(`[pidStore] Cleaned stale record for PID ${record.pid}`);
      }
    }
  }

  private trackBackground(task: Promise<unknown>): void {
    const pending = task.catch(() => null);
    this.backgroundTasks.add(pending);
    void pending.then(() => this.backgroundTasks.delete(pending));
  }

  async close(): Promise<void> {
    // Finish mirror writes and release their locks before callers remove the
    // store directory or restore the global index home.
    await Promise.all(this.backgroundTasks);
    try {
      await this.store.compact();
    } catch (error) {
      logger.debug("[pidStore] Compact on close failed:", error);
    }
    logger.debug("[pidStore] Database compacted and closed");
  }

  private isProcessAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException)?.code === "EPERM";
    }
  }

  private async ensureGitignore(): Promise<void> {
    const gitignorePath = path.join(this.storeDir, ".gitignore");
    const gitignoreContent = `# Auto-generated .gitignore for agent-yes
# Ignore all log files and runtime data
logs/
fifo/
pid-db/
*.jsonl
*.jsonl~
*.jsonl.lock
*.sqlite
*.sqlite-*
*.log
*.raw.log
*.lines.log
*.debug.log

# Ignore .gitignore itself
.gitignore

`;

    try {
      await mkdir(this.storeDir, { recursive: true });
      await writeFile(gitignorePath, gitignoreContent, { flag: "wx" });
      logger.debug(`[pidStore] Created .gitignore in ${this.storeDir}`);
    } catch (error: any) {
      if (error.code !== "EEXIST") {
        logger.warn(`[pidStore] Failed to create .gitignore:`, error);
      }
    }
  }

  static async findActiveFifo(workingDir: string): Promise<string | null> {
    try {
      const store = new PidStore(workingDir);
      await store.init();

      const records = store.store
        .find((r) => r.status !== "exited")
        .sort((a, b) => b.startedAt - a.startedAt);

      await store.close();
      return records[0]?.fifoFile ?? null;
    } catch (error) {
      logger.warn("[pidStore] findActiveFifo failed:", error);
      return null;
    }
  }
}
