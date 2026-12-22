import { appendFile, mkdir, open, rename, stat, truncate, unlink } from "fs/promises";
import { createReadStream, existsSync } from "fs";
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
/**
 * Optional slim mode: the listed keys never stay in memory. Each live record
 * keeps only its other fields plus the byte range of its line (`_off`/`_len`),
 * and the full record is read back on demand with `readFull()`. `derive` adds
 * small in-memory-only fields computed from the full record while it is parsed.
 */
export interface JsonlSlimOptions {
  drop: string[];
  derive?: (doc: any) => Record<string, unknown>;
}

export class JsonlStore<T extends Record<string, any> = Record<string, any>> {
  private filePath: string;
  private tempPath: string;
  private docs = new Map<string, T & JsonlDoc>();
  private slim?: JsonlSlimOptions;
  /** Non-blank lines currently in the file (live records, superseded ones and tombstones). */
  private lineCount = 0;
  /** Bytes of every line in the file (slim stores only). */
  private fileBytes = 0;
  /** dev:ino of the file the in-memory offsets were built from (slim stores only). */
  private fileId: string | null = null;

  constructor(filePath: string, options: { slim?: JsonlSlimOptions } = {}) {
    this.filePath = filePath;
    this.tempPath = filePath + "~";
    this.slim = options.slim;
  }

  private slimmed(doc: Record<string, any>, off: number, len: number): T & JsonlDoc {
    const out: Record<string, any> = { ...doc, ...this.slim!.derive?.(doc) };
    for (const key of this.slim!.drop) delete out[key];
    out._off = off;
    out._len = len;
    return out as T & JsonlDoc;
  }

  /** Dead weight in the file: lines (and bytes, slim stores) no live record needs. */
  deadStats(): { lines: number; bytes: number; live: number } {
    let liveBytes = 0;
    if (this.slim) for (const doc of this.docs.values()) liveBytes += (doc as any)._len ?? 0;
    return {
      lines: Math.max(0, this.lineCount - this.docs.size),
      bytes: this.slim ? Math.max(0, this.fileBytes - liveBytes) : 0,
      live: this.docs.size,
    };
  }

  private async identityOf(): Promise<string | null> {
    const st = await stat(this.filePath).catch(() => null);
    return st ? `${st.dev}:${st.ino}` : null;
  }

  /**
   * Read one record's full content (slim stores read its line from disk). Offsets are
   * only valid for the file they were indexed from: if another process compacted
   * (replaced) the file since, the index is rebuilt from the new file first, so a
   * stale offset can never return another record's bytes. A record pruned
   * meanwhile reads as null.
   */
  async readFull(id: string): Promise<(T & JsonlDoc) | null> {
    if (!this.slim) return this.docs.get(id) ?? null;
    for (let attempt = 0; ; attempt++) {
      const doc = this.docs.get(id);
      if (!doc) return null;
      const { _off: off, _len: len } = doc as any;
      const handle = await open(this.filePath, "r");
      try {
        const st = await handle.stat();
        // Why the indexed offset cannot be trusted, if it cannot. A same-inode rewrite
        // (compaction that reuses the inode, as on Linux ext4) leaves `dev:ino` equal
        // while the file shrank or shifted, so size, unparseable (or short-read) bytes
        // and another record's id all count as stale too.
        let stale: "replaced" | "offset" | null = null;
        let parsed: (T & JsonlDoc) | undefined;
        if (this.fileId !== null && `${st.dev}:${st.ino}` !== this.fileId) stale = "replaced";
        else if (st.size < off + len) stale = "offset";
        else {
          const buf = Buffer.alloc(len);
          const { bytesRead } = await handle.read(buf, 0, len, off);
          try {
            // A short read leaves a truncated line, which fails to parse: stale too.
            parsed = JSON.parse(buf.subarray(0, bytesRead).toString("utf8").trim()) as T & JsonlDoc;
          } catch {
            stale = "offset";
          }
          // Never hand back another record's bytes: confirm what the offset pointed at.
          if (!stale && parsed!._id !== id) stale = "offset";
        }
        if (!stale) return parsed!;
        if (attempt >= 2)
          throw new Error(
            stale === "replaced"
              ? `JsonlStore: ${this.filePath} kept being replaced; refusing a stale read`
              : `JsonlStore: record ${id} not at its indexed offset`,
          );
        await handle.close().catch(() => undefined);
        await this.load();
      } finally {
        await handle.close().catch(() => undefined);
      }
    }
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
    this.lineCount = 0;
    this.fileBytes = 0;
    if (!existsSync(this.filePath)) return this.docs;
    // Identity first: a replacement during the scan is then caught by readFull.
    this.fileId = this.slim ? await this.identityOf() : null;

    // Stream the raw bytes and split on 0x0a ourselves: decoding first (readline over a
    // utf8 stream) turns a truncated multibyte character, left by an interrupted append,
    // into U+FFFD, and `byteLength(line)` then drifts from the file's real byte offsets,
    // which would break readFull() and compaction for every later line. A spool of large
    // records is never materialised as one string either.
    let corruptCount = 0;
    const input = createReadStream(this.filePath);
    try {
      let offset = 0;
      let pending: Buffer[] = [];
      let pendingLen = 0;
      const takeLine = (line: Buffer, hasNewline: boolean) => {
        const lineStart = offset;
        // An unterminated final record has no newline byte: counting one would point
        // `_off + _len` past EOF and make readFull() / compact() read short.
        const lineLen = line.length + (hasNewline ? 1 : 0);
        offset += lineLen;
        const trimmed = line.toString("utf8").trim();
        if (!trimmed) return;
        this.lineCount++;
        this.fileBytes += lineLen;
        try {
          const parsed = JSON.parse(trimmed) as T & JsonlDoc;
          if (!parsed._id) return;
          if (parsed.$$deleted) {
            this.docs.delete(parsed._id);
          } else {
            const doc = this.slim ? this.slimmed(parsed, lineStart, lineLen) : parsed;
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
      };
      for await (const chunk of input as AsyncIterable<Buffer>) {
        let start = 0;
        for (let nl = chunk.indexOf(0x0a, start); nl !== -1; nl = chunk.indexOf(0x0a, start)) {
          pending.push(chunk.subarray(start, nl));
          takeLine(Buffer.concat(pending, pendingLen + (nl - start)), true);
          pending = [];
          pendingLen = 0;
          start = nl + 1;
        }
        if (start < chunk.length) {
          pending.push(chunk.subarray(start));
          pendingLen += chunk.length - start;
        }
      }
      if (pendingLen > 0) takeLine(Buffer.concat(pending, pendingLen), false);
    } catch (err: any) {
      if (err.code === "ENOENT") return this.docs;
      throw err;
    } finally {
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
      const line = JSON.stringify(fullDoc) + "\n";
      try {
        await appendFile(this.filePath, line);
      } catch (error) {
        await truncate(this.filePath, safeSize).catch(() => undefined);
        throw error;
      }
      this.lineCount++;
      const lineLen = Buffer.byteLength(line, "utf8");
      this.fileBytes += lineLen;
      // Update in-memory (slim stores keep only the byte range, never the payload)
      const memDoc = this.slim ? this.slimmed(fullDoc, safeSize, lineLen) : fullDoc;
      const existing = this.docs.get(fullDoc._id);
      if (existing) {
        this.docs.set(fullDoc._id, { ...existing, ...memDoc });
      } else {
        this.docs.set(fullDoc._id, memDoc);
      }
      return fullDoc;
    });
  }

  /**
   * Update a document by _id. Appends a merge line. Acquires lock.
   */
  async updateById(id: string, patch: Partial<T>): Promise<void> {
    if (this.slim) throw new Error("updateById is not supported on a slim JsonlStore");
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
      const line = JSON.stringify(tombstone) + "\n";
      await appendFile(this.filePath, line);
      this.lineCount++;
      this.fileBytes += Buffer.byteLength(line, "utf8");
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
    // Slim stores copy each live record's raw line from the current file.
    const newOffsets = new Map<string, number>();
    const writeTo = async (target: string): Promise<number> => {
      const handle = await open(target, "w");
      const source = this.slim ? await open(this.filePath, "r").catch(() => null) : null;
      let written = 0;
      try {
        for (const doc of this.docs.values()) {
          let buf: Buffer;
          if (this.slim) {
            const { _off: off, _len: len } = doc as any;
            if (!source) throw new Error(`cannot compact ${this.filePath}: source file missing`);
            buf = Buffer.alloc(len);
            const { bytesRead } = await source.read(buf, 0, len, off);
            if (bytesRead !== len) throw new Error(`short read compacting ${this.filePath}`);
            newOffsets.set(doc._id, written);
          } else {
            const { _id, $$deleted: _$$deleted, ...rest } = doc;
            buf = Buffer.from(JSON.stringify({ _id, ...rest }) + "\n", "utf8");
          }
          let offset = 0;
          while (offset < buf.length) {
            const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
            if (bytesWritten === 0) throw new Error(`short write compacting ${target}`);
            offset += bytesWritten;
          }
          written += buf.length;
        }
        await handle.sync();
      } finally {
        await handle.close();
        await source?.close();
      }
      return written;
    };

    // A per-attempt temp path: a lock loser must never touch another writer's file.
    const ownTemp = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      await this.withLock(async () => {
        const written = await writeTo(ownTemp);
        await rename(ownTemp, this.filePath);
        // The file now holds exactly the live records: refresh offsets and counters.
        if (this.slim) {
          for (const [id, off] of newOffsets) {
            const doc = this.docs.get(id) as any;
            if (doc) doc._off = off;
          }
        }
        this.lineCount = this.docs.size;
        this.fileBytes = written;
        if (this.slim) this.fileId = await this.identityOf();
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
