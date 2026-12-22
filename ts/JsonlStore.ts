import { appendFile, mkdir, open, rename, truncate, unlink } from "fs/promises";
import { createReadStream, existsSync } from "fs";
import { createInterface } from "readline";
import path from "path";
import { lock } from "proper-lockfile";
import { logger } from "./logger.ts";

export interface JsonlDoc {
  _id: string;
  $$deleted?: true;
  [key: string]: any;
}

/**
 * A lightweight NeDB-style JSONL persistence layer.
 *
 * - Append-only writes (one JSON object per line)
 * - Same `_id` → last line wins (fields merged)
 * - `$$deleted` lines act as tombstones
 * - Crash recovery: skip partial last line, recover from temp file
 * - Multi-process safe via proper-lockfile (reads don't need lock)
 * - Compact on close: deduplicates into clean file via atomic rename
 */
export class JsonlStore<T extends Record<string, any> = Record<string, any>> {
  private filePath: string;
  private tempPath: string;
  private docs = new Map<string, T & JsonlDoc>();

  constructor(filePath: string) {
    this.filePath = filePath;
    this.tempPath = filePath + "~";
  }

  /**
   * Load all records from the JSONL file. No lock needed.
   * Handles crash recovery: partial last line skipped, temp file recovery.
   */
  async load(): Promise<Map<string, T & JsonlDoc>> {
    await mkdir(path.dirname(this.filePath), { recursive: true });

    // Crash recovery: if temp file exists but main doesn't, recover it
    if (!existsSync(this.filePath) && existsSync(this.tempPath)) {
      logger.debug("[JsonlStore] Recovering from temp file");
      await rename(this.tempPath, this.filePath);
    }

    this.docs = new Map();
    if (!existsSync(this.filePath)) return this.docs;

    // Stream line by line: a spool of large records must never be materialised
    // as one string (V8 caps string length well below a busy spool's size).
    let corruptCount = 0;
    const input = createReadStream(this.filePath, { encoding: "utf8" });
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const doc = JSON.parse(trimmed) as T & JsonlDoc;
          if (!doc._id) continue;
          if (doc.$$deleted) {
            this.docs.delete(doc._id);
          } else {
            // Merge: last line per _id wins, fields merged
            const existing = this.docs.get(doc._id);
            if (existing) {
              this.docs.set(doc._id, { ...existing, ...doc });
            } else {
              this.docs.set(doc._id, doc);
            }
          }
        } catch {
          corruptCount++;
          // Skip corrupt/partial lines (crash recovery)
        }
      }
    } catch (err: any) {
      if (err.code === "ENOENT") return this.docs;
      throw err;
    } finally {
      lines.close();
      input.destroy();
    }

    if (corruptCount > 0) {
      logger.debug(`[JsonlStore] Skipped ${corruptCount} corrupt line(s) in ${this.filePath}`);
    }

    return this.docs;
  }

  /** Get all live documents. */
  getAll(): (T & JsonlDoc)[] {
    return Array.from(this.docs.values());
  }

  /** Find a document by _id. */
  getById(id: string): (T & JsonlDoc) | undefined {
    return this.docs.get(id);
  }

  /** Find documents matching a predicate. */
  find(predicate: (doc: T & JsonlDoc) => boolean): (T & JsonlDoc)[] {
    return this.getAll().filter(predicate);
  }

  /** Find first document matching a predicate. */
  findOne(predicate: (doc: T & JsonlDoc) => boolean): (T & JsonlDoc) | undefined {
    for (const doc of this.docs.values()) {
      if (predicate(doc)) return doc;
    }
    return undefined;
  }

  /**
   * Append a new document. Acquires lock.
   * If no _id is provided, one is generated.
   */
  async append(doc: T & Partial<JsonlDoc>): Promise<T & JsonlDoc> {
    const id = doc._id || generateId();
    const { _id: _, ...rest } = doc;
    const fullDoc = { _id: id, ...rest } as T & JsonlDoc;
    return await this.withLock(async () => {
      // Never append onto a partial record: isolate an unterminated tail first,
      // and roll back this write if it fails midway (e.g. disk full).
      const before = await this.endState();
      if (before.size > 0 && !before.terminated) await appendFile(this.filePath, "\n");
      const safeSize = before.size > 0 && !before.terminated ? before.size + 1 : before.size;
      try {
        await appendFile(this.filePath, JSON.stringify(fullDoc) + "\n");
      } catch (error) {
        await truncate(this.filePath, safeSize).catch(() => undefined);
        throw error;
      }
      // Update in-memory
      const existing = this.docs.get(fullDoc._id);
      if (existing) {
        this.docs.set(fullDoc._id, { ...existing, ...fullDoc });
      } else {
        this.docs.set(fullDoc._id, fullDoc);
      }
      return fullDoc;
    });
  }

  /**
   * Update a document by _id. Appends a merge line. Acquires lock.
   */
  async updateById(id: string, patch: Partial<T>): Promise<void> {
    await this.withLock(async () => {
      const line = { _id: id, ...patch } as JsonlDoc;
      await appendFile(this.filePath, JSON.stringify(line) + "\n");
      // Update in-memory
      const existing = this.docs.get(id);
      if (existing) {
        this.docs.set(id, { ...existing, ...patch } as T & JsonlDoc);
      }
    });
  }

  private async endState(): Promise<{ size: number; terminated: boolean }> {
    // Only a missing file is empty; any other failure must propagate before an
    // append can later roll back (truncate) a store we could not even inspect.
    const handle = await open(this.filePath, "r").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!handle) return { size: 0, terminated: true };
    try {
      const { size } = await handle.stat();
      if (size === 0) return { size, terminated: true };
      const last = Buffer.alloc(1);
      await handle.read(last, 0, 1, size - 1);
      return { size, terminated: last[0] === 0x0a };
    } finally {
      await handle.close();
    }
  }

  /**
   * Delete a document by _id. Appends a tombstone. Acquires lock.
   */
  async deleteById(id: string): Promise<void> {
    await this.withLock(async () => {
      const tombstone: JsonlDoc = { _id: id, $$deleted: true };
      await appendFile(this.filePath, JSON.stringify(tombstone) + "\n");
      this.docs.delete(id);
    });
  }

  /**
   * Compact the file: deduplicate entries, remove tombstones.
   * Writes to temp file, fsyncs, then atomic renames.
   * Acquires lock.
   */
  async compact(): Promise<void> {
    // Stream one record per write so a large spool never becomes one giant string.
    const writeTo = async (target: string): Promise<void> => {
      const handle = await open(target, "w");
      try {
        for (const doc of this.docs.values()) {
          const { _id, $$deleted: _$$deleted, ...rest } = doc;
          const buf = Buffer.from(JSON.stringify({ _id, ...rest }) + "\n", "utf8");
          let offset = 0;
          while (offset < buf.length) {
            const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
            if (bytesWritten === 0) throw new Error(`short write compacting ${target}`);
            offset += bytesWritten;
          }
        }
        await handle.sync();
      } finally {
        await handle.close();
      }
    };

    // Never fall back to rewriting the live file in place: a failed write or lock
    // must leave the existing spool intact, so drop the partial temp and propagate.
    // A per-attempt temp path: a lock loser must never touch another writer's file.
    const ownTemp = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      await this.withLock(async () => {
        await writeTo(ownTemp);
        await rename(ownTemp, this.filePath);
      });
    } catch (error) {
      await unlink(ownTemp).catch(() => undefined);
      throw error;
    }
  }

  private async withLock<R>(fn: () => Promise<R>): Promise<R> {
    let release: (() => Promise<void>) | undefined;
    try {
      // proper-lockfile keys its in-process registry by the FIRST argument, so
      // that must be unique to this lock: locking the shared directory made two
      // stores in one directory overwrite each other's entry and crash an
      // orphaned refresh timer (#516), and the bare file path is already taken
      // by todoStore's write lock. Key it by the lockfile's own path.
      // realpath:false because that path never exists up front.
      const lockfilePath = this.filePath + ".lock";
      release = await lock(lockfilePath, {
        realpath: false,
        lockfilePath,
        retries: { retries: 5, minTimeout: 50, maxTimeout: 500 },
      });
      return await fn();
    } finally {
      if (release) await release();
    }
  }
}

let idCounter = 0;
function generateId(): string {
  return (
    Date.now().toString(36) + (idCounter++).toString(36) + Math.random().toString(36).slice(2, 6)
  );
}
