import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFile, mkdir, open as openFile, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { lock } from "proper-lockfile";
import { agentYesHome } from "./agentYesHome.ts";
import { JsonlStore, type JsonlDoc } from "./JsonlStore.ts";
import {
  readWebhookRouteReceipt,
  removeWebhookRouteReceipt,
  sweepWebhookRouteReceipts,
  type WebhookRouteReceiptRef,
} from "./webhookRouteReceipt.ts";

export interface WebhookEventValue {
  kind: string;
  action: string;
  repo?: string;
  sender?: string;
  number?: number;
  [key: string]: unknown;
}

export interface WebhookSpoolEvent extends JsonlDoc {
  /** Monotonic sequence local to this route, used by inbox/show-event. */
  seq: number;
  endpointId: string;
  serverSeq: number;
  receivedAt: number;
  event: WebhookEventValue;
}

/** The small, identifier-shaped slice of an event kept in memory (the payload stays on disk). */
export interface WebhookEventSummary {
  kind?: unknown;
  action?: unknown;
  repo?: unknown;
  number?: unknown;
}

/** An indexed spool row: metadata only; read the payload with `store.event(seq)`. */
export type WebhookSpoolRow = Omit<WebhookSpoolEvent, "event"> & { summary: WebhookEventSummary };

export interface WebhookRouteFilters {
  repos?: string[];
  kinds?: string[];
  actions?: string[];
  notSenders?: string[];
  skipBots?: boolean;
}

export interface WebhookRouteConfig {
  selector: string;
  target: string;
  wake: boolean;
  apiUrl: string;
  /** Stable authenticated account id; keeps accounts' spools apart across token switches. */
  accountId?: string;
  filters: WebhookRouteFilters;
}

export interface WebhookRouteMeta extends WebhookRouteConfig {
  routeId: string;
  endpointIds: string[];
  createdAt: number;
  updatedAt: number;
}

export interface WebhookRouteBatch {
  batchId: string;
  fromSeq: number;
  toSeq: number;
  count: number;
  target: string;
  attemptedAt: number;
  /** Set right before `ay send` is invoked; absent means the attempt never reached the send queue. */
  dispatchedAt?: number;
}

interface WebhookRouteState {
  version: 1;
  /** Last server sequence durably spooled (or safely skipped by filtering), per endpoint. */
  fetched: Record<string, number>;
  /** Highest local sequence ever assigned; retention must never make it restart. */
  lastSeq: number;
  /** Last contiguous local spool sequence whose pointer reached the target CLI. */
  delivered: number;
  /** When each delivered range was handed to the target; retention starts here. */
  deliveries?: { toSeq: number; at: number }[];
  inFlight?: WebhookRouteBatch;
}

const ROUTE_ID_RE = /^route_[a-f0-9]{16}$/u;

export function assertWebhookRouteId(routeId: string): void {
  if (!ROUTE_ID_RE.test(routeId)) throw new Error(`invalid webhook route id: ${routeId}`);
}

function canonicalConfig(config: WebhookRouteConfig): WebhookRouteConfig {
  const sort = (values: string[] | undefined) =>
    values
      ?.map((value) => value.trim())
      .filter(Boolean)
      .sort() || undefined;
  return {
    selector: config.selector.trim(),
    target: config.target.trim(),
    wake: config.wake,
    apiUrl: config.apiUrl.replace(/\/+$/u, ""),
    accountId: config.accountId?.trim() || undefined,
    filters: {
      repos: sort(config.filters.repos),
      kinds: sort(config.filters.kinds),
      actions: sort(config.filters.actions),
      notSenders: sort(config.filters.notSenders),
      skipBots: config.filters.skipBots || undefined,
    },
  };
}

/** A route definition has one stable identity, so restarts reopen the same spool. */
export function webhookRouteId(config: WebhookRouteConfig): string {
  return `route_${createHash("sha256")
    // `wake` is a mutable delivery policy, not identity: enabling it later must
    // keep reusing the same spool, cursors and pending backlog.
    .update(JSON.stringify({ ...canonicalConfig(config), wake: false }))
    .digest("hex")
    .slice(0, 16)}`;
}

export function webhookRouteDir(routeId: string): string {
  assertWebhookRouteId(routeId);
  return path.join(agentYesHome(), "webhooks", routeId);
}

function defaultState(): WebhookRouteState {
  return { version: 1, fetched: {}, lastSeq: 0, delivered: 0 };
}

async function atomicJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(value) + "\n", { mode: 0o600 });
  await rename(tmp, file);
}

export class WebhookRouteStore {
  readonly routeId: string;
  readonly dir: string;
  private readonly jsonl: JsonlStore<Omit<WebhookSpoolEvent, "_id">>;
  /** Compact the spool file only once this much dead weight accumulated. */
  private static readonly COMPACT_DEAD_LINES = 128;
  private static readonly COMPACT_DEAD_BYTES = 1024 * 1024;
  private readonly stateFile: string;
  private readonly metaFile: string;
  private state: WebhookRouteState = defaultState();
  /** seq -> record id, so `event(seq)` never scans or sorts the index. */
  private readonly seqIds = new Map<number, string>();

  private constructor(routeId: string) {
    assertWebhookRouteId(routeId);
    this.routeId = routeId;
    this.dir = webhookRouteDir(routeId);
    this.stateFile = path.join(this.dir, "state.json");
    this.metaFile = path.join(this.dir, "route.json");
    this.jsonl = new JsonlStore<Omit<WebhookSpoolEvent, "_id">>(
      path.join(this.dir, "events.jsonl"),
      {
        // Payloads can be up to 1 MiB each: keep only metadata in memory.
        slim: {
          drop: ["event"],
          derive: (doc) => {
            const ev = (doc.event ?? {}) as WebhookEventValue;
            return {
              summary: { kind: ev.kind, action: ev.action, repo: ev.repo, number: ev.number },
            };
          },
        },
      },
    );
  }

  /**
   * Open a route spool. Read-only by default: `repair: true` may append a newline
   * to an unterminated tail and must only be used while holding the exclusive
   * route lock, since an active writer's multi-write append would otherwise be split.
   */
  static async open(
    routeId: string,
    options: { repair?: boolean } = {},
  ): Promise<WebhookRouteStore> {
    const store = new WebhookRouteStore(routeId);
    await mkdir(store.dir, { recursive: true, mode: 0o700 });
    // A crash mid-append can leave an unterminated final record. Isolate it on its
    // own line so the next append cannot fuse with it and corrupt a good record.
    const spoolFile = path.join(store.dir, "events.jsonl");
    // Inspect only the final byte; the spool can be large.
    const handle = options.repair ? await openFile(spoolFile, "r").catch(() => null) : null;
    if (handle) {
      try {
        const { size } = await handle.stat();
        if (size > 0) {
          const last = Buffer.alloc(1);
          await handle.read(last, 0, 1, size - 1);
          if (last[0] !== 0x0a) await appendFile(spoolFile, "\n");
        }
      } finally {
        await handle.close();
      }
    }
    await store.jsonl.load();
    store.reindexSeqs();
    store.state = await store.readState();
    return store;
  }

  private async readState(): Promise<WebhookRouteState> {
    // Only a missing file means "no state yet". Any other read error (EMFILE, EACCES,
    // EIO, ...) must propagate: falling through to the spool-derived defaults would
    // reset the cursors and resend events that were already delivered.
    const raw = await readFile(this.stateFile, "utf8").catch((err: NodeJS.ErrnoException) => {
      if (err?.code === "ENOENT") return null;
      throw err;
    });
    if (raw) {
      try {
        const state = JSON.parse(raw) as Partial<WebhookRouteState>;
        if (
          state.version === 1 &&
          state.fetched &&
          typeof state.fetched === "object" &&
          Number.isSafeInteger(state.delivered) &&
          state.delivered! >= 0
        ) {
          return {
            version: 1,
            fetched: Object.fromEntries(
              Object.entries(state.fetched).filter(
                ([, value]) => Number.isSafeInteger(value) && value >= 0,
              ),
            ),
            lastSeq: this.events().reduce(
              (max, row) => (row.seq > max ? row.seq : max),
              Math.max(
                Number.isSafeInteger(state.lastSeq) && state.lastSeq! >= 0 ? state.lastSeq! : 0,
                state.delivered!,
              ),
            ),
            delivered: state.delivered!,
            deliveries: Array.isArray(state.deliveries)
              ? state.deliveries.filter(
                  (entry) => Number.isSafeInteger(entry?.toSeq) && Number.isFinite(entry?.at),
                )
              : undefined,
            inFlight: validBatch(state.inFlight) ? state.inFlight : undefined,
          };
        }
      } catch {
        // Recover safe lower bounds from the append-only spool below.
      }
    }
    const recovered = defaultState();
    for (const row of this.events()) {
      recovered.lastSeq = Math.max(recovered.lastSeq, row.seq);
      recovered.fetched[row.endpointId] = Math.max(
        recovered.fetched[row.endpointId] ?? 0,
        row.serverSeq,
      );
    }
    return recovered;
  }

  private async saveState(): Promise<void> {
    await atomicJson(this.stateFile, this.state);
  }

  async writeMeta(config: WebhookRouteConfig, endpointIds: string[]): Promise<WebhookRouteMeta> {
    const previous = await this.readMeta();
    const now = Date.now();
    const meta: WebhookRouteMeta = {
      ...canonicalConfig(config),
      routeId: this.routeId,
      endpointIds: [...new Set(endpointIds)].sort(),
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    };
    await atomicJson(this.metaFile, meta);
    return meta;
  }

  async readMeta(): Promise<WebhookRouteMeta | null> {
    const raw = await readFile(this.metaFile, "utf8").catch(() => null);
    if (!raw) return null;
    try {
      const meta = JSON.parse(raw) as WebhookRouteMeta;
      return meta.routeId === this.routeId ? meta : null;
    } catch {
      return null;
    }
  }

  /** Indexed rows ordered by seq. Payloads are not held in memory. */
  events(): WebhookSpoolRow[] {
    return (this.jsonl.getAll() as unknown as WebhookSpoolRow[]).sort((a, b) => a.seq - b.seq);
  }

  private reindexSeqs(): void {
    this.seqIds.clear();
    for (const row of this.jsonl.getAll() as unknown as WebhookSpoolRow[])
      this.seqIds.set(row.seq, row._id);
  }

  /** The full stored event for `seq`, read from disk on demand. */
  async event(seq: number): Promise<WebhookSpoolEvent | null> {
    const id = this.seqIds.get(seq);
    if (id === undefined) return null;
    const full = (await this.jsonl.readFull(id)) as WebhookSpoolEvent | null;
    if (!full) return null;
    const { _off: _o, _len: _l, ...clean } = full as WebhookSpoolEvent & Record<string, unknown>;
    return clean as WebhookSpoolEvent;
  }

  /** Full rows (with payloads) for rows already selected from the index, one at a time. */
  async eventFor(row: WebhookSpoolRow): Promise<WebhookSpoolEvent | null> {
    return this.event(row.seq);
  }

  fetched(endpointId: string): number {
    return this.state.fetched[endpointId] ?? 0;
  }

  delivered(): number {
    return this.state.delivered;
  }

  /**
   * Append first, then advance fetched. A crash between those writes replays the
   * server event; `_id` makes that replay idempotent and no event is skipped.
   */
  async spool(
    endpointId: string,
    serverSeq: number,
    event: WebhookEventValue,
    receivedAt = Date.now(),
  ): Promise<{ row: WebhookSpoolRow; added: boolean }> {
    if (!Number.isSafeInteger(serverSeq) || serverSeq <= 0)
      throw new Error(`invalid webhook server sequence: ${serverSeq}`);
    const id = `${endpointId}:${serverSeq}`;
    const existing = this.jsonl.getById(id) as unknown as WebhookSpoolRow | undefined;
    if (existing) {
      await this.advanceFetched(endpointId, serverSeq);
      return { row: existing, added: false };
    }
    const seq = this.state.lastSeq + 1;
    await this.jsonl.append({
      _id: id,
      seq,
      endpointId,
      serverSeq,
      receivedAt,
      event,
    });
    this.seqIds.set(seq, id);
    // Hand back the indexed (payload-free) row, exactly what a reopen would show.
    const row = this.jsonl.getById(id) as unknown as WebhookSpoolRow;
    this.state.lastSeq = seq;
    await this.advanceFetched(endpointId, serverSeq);
    return { row, added: true };
  }

  /** Advance over filtered rows only after hello says replay is complete. */
  async advanceFetched(endpointId: string, serverSeq: number): Promise<void> {
    const next = Math.max(this.fetched(endpointId), Math.max(0, Math.floor(serverSeq)));
    if (next === this.fetched(endpointId)) return;
    this.state.fetched[endpointId] = next;
    await this.saveState();
  }

  async resetFetched(endpointId: string): Promise<void> {
    this.state.fetched[endpointId] = 0;
    await this.saveState();
  }

  pending(): WebhookSpoolRow[] {
    return this.events().filter((row) => row.seq > this.state.delivered);
  }

  inFlight(): WebhookRouteBatch | undefined {
    return this.state.inFlight;
  }

  /**
   * Reconcile a prior attempt with its send receipt, or form one new contiguous
   * backlog batch. An unreceipted parked attempt is left alone until it expires.
   */
  async prepareDelivery(
    target: string,
    now = Date.now(),
    parkExpiryMs = 24 * 60 * 60 * 1_000,
  ): Promise<{ batch?: WebhookRouteBatch; send: boolean }> {
    const existing = this.state.inFlight;
    if (existing) {
      if (await this.commitReceipt(existing)) return { send: false };
      // Only an attempt that reached `ay send` can be parked; one that crashed before
      // dispatch never left this process, so it is retried immediately.
      if (existing.dispatchedAt !== undefined && now - existing.attemptedAt < parkExpiryMs)
        return { batch: existing, send: false };
      delete this.state.inFlight;
      await this.saveState();
    }
    const pending = this.pending();
    if (!pending.length) return { send: false };
    const batch: WebhookRouteBatch = {
      batchId: randomBytes(12).toString("hex"),
      fromSeq: pending[0]!.seq,
      toSeq: pending[pending.length - 1]!.seq,
      count: pending.length,
      target,
      attemptedAt: now,
    };
    this.state.inFlight = batch;
    await this.saveState();
    return { batch, send: true };
  }

  /** Persist that the batch is about to be handed to `ay send` (so a crash now counts as parked). */
  async markDispatched(batch: WebhookRouteBatch, now = Date.now()): Promise<void> {
    if (this.state.inFlight?.batchId !== batch.batchId) return;
    this.state.inFlight = { ...this.state.inFlight, dispatchedAt: now };
    await this.saveState();
  }

  receiptRef(batch: WebhookRouteBatch): WebhookRouteReceiptRef {
    return { routeId: this.routeId, batchId: batch.batchId };
  }

  async commitReceipt(batch = this.state.inFlight, now = Date.now()): Promise<boolean> {
    if (!batch || this.state.inFlight?.batchId !== batch.batchId) return false;
    if (!(await readWebhookRouteReceipt(this.receiptRef(batch)))) return false;
    this.state.delivered = Math.max(this.state.delivered, batch.toSeq);
    this.state.deliveries = [...(this.state.deliveries ?? []), { toSeq: batch.toSeq, at: now }];
    delete this.state.inFlight;
    await this.saveState();
    // State is durable; the receipt has done its job.
    await removeWebhookRouteReceipt(this.receiptRef(batch)).catch(() => undefined);
    return true;
  }

  /** Cancel an attempt that provably never reached `ay send` or was unreachable. */
  async abandonDelivery(batch: WebhookRouteBatch): Promise<void> {
    if (this.state.inFlight?.batchId !== batch.batchId) return;
    delete this.state.inFlight;
    await this.saveState();
  }

  /** Delivered rows age out; undelivered rows are never removed. */
  async pruneDelivered(retentionDays: number, now = Date.now()): Promise<number> {
    const cutoff = now - Math.max(1, retentionDays) * 86_400_000;
    // Retention of a delivered row starts when its pointer was delivered (never
    // earlier than it was received), so a backlog that sat while the agent was
    // offline stays usable after the pointer arrives.
    // Rows and boundaries are both ordered by seq: one linear two-pointer walk.
    const boundaries = [...(this.state.deliveries ?? [])].sort((a, b) => a.toSeq - b.toSeq);
    let at = 0;
    const removable = this.events()
      .slice()
      .sort((a, b) => a.seq - b.seq)
      .filter((row) => {
        while (at < boundaries.length && boundaries[at]!.toSeq < row.seq) at++;
        const deliveredAt = boundaries[at]?.at ?? 0;
        return row.seq <= this.state.delivered && Math.max(row.receivedAt, deliveredAt) < cutoff;
      });
    for (const row of removable) {
      await this.jsonl.deleteById(row._id);
      this.seqIds.delete(row.seq);
    }
    // Expired rows leave every query at once, but the file is only rewritten once
    // enough dead weight built up (never per expiring row).
    if (removable.length) {
      const dead = this.jsonl.deadStats();
      if (
        dead.lines >= WebhookRouteStore.COMPACT_DEAD_LINES ||
        dead.bytes >= WebhookRouteStore.COMPACT_DEAD_BYTES ||
        dead.lines >= dead.live * 2
      )
        await this.jsonl.compact();
    }
    // Delivery boundaries live until their rows are pruned; drop those entirely
    // below the oldest remaining row, then sweep receipts of finished batches.
    let oldest = Infinity;
    for (const row of this.events()) if (row.seq < oldest) oldest = row.seq;
    const kept = (this.state.deliveries ?? []).filter((entry) => entry.toSeq >= oldest);
    if (kept.length !== (this.state.deliveries ?? []).length) {
      this.state.deliveries = kept;
      await this.saveState();
    }
    await sweepWebhookRouteReceipts(this.routeId, this.state.inFlight?.batchId).catch(
      () => undefined,
    );
    return removable.length;
  }
}

function validBatch(value: unknown): value is WebhookRouteBatch {
  if (!value || typeof value !== "object") return false;
  const batch = value as Partial<WebhookRouteBatch>;
  return (
    typeof batch.batchId === "string" &&
    /^[a-f0-9]{24}$/u.test(batch.batchId) &&
    Number.isSafeInteger(batch.fromSeq) &&
    Number.isSafeInteger(batch.toSeq) &&
    Number.isSafeInteger(batch.count) &&
    typeof batch.target === "string" &&
    typeof batch.attemptedAt === "number"
  );
}

/** One live actor per route; independent read-only inbox commands do not take it. */
export async function acquireWebhookRouteLock(routeId: string): Promise<() => Promise<void>> {
  const dir = webhookRouteDir(routeId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lockTarget = path.join(dir, "consumer");
  try {
    return await lock(lockTarget, {
      realpath: false,
      lockfilePath: `${lockTarget}.lock`,
      stale: 30_000,
      update: 10_000,
      retries: 0,
    });
  } catch {
    throw new Error(
      `webhook route ${routeId} already has a consumer; one route may deliver each event only once`,
    );
  }
}

export function webhookPointer(
  routeId: string,
  batch: WebhookRouteBatch,
  events: WebhookSpoolRow[],
): string {
  const rows = events.filter((row) => row.seq >= batch.fromSeq && row.seq <= batch.toSeq);
  let pointer: string;
  if (rows.length === 1) {
    const row = rows[0]!;
    const ev = row.summary;
    // Payload-controlled strings are never interpolated unless they match a
    // strict identifier shape; everything else lives in the spool, not the composer.
    const safe = (value: unknown, re: RegExp): string =>
      typeof value === "string" && re.test(value) ? value : "";
    const kind = safe(ev.kind, /^[a-z0-9_-]{1,32}$/u) || "event";
    const action = safe(ev.action, /^[A-Za-z0-9_.-]{1,40}$/u);
    const where = [
      safe(ev.repo, /^[\w.-]{1,100}\/[\w.-]{1,100}$/u),
      typeof ev.number === "number" && Number.isSafeInteger(ev.number) ? `#${ev.number}` : "",
    ]
      .filter(Boolean)
      .join("");
    pointer =
      `webhook ${kind}${where ? ` ${where}` : ""}${action ? ` (${action})` : ""} seq ${row.seq}: ` +
      `details: ay my webhooks show-event ${routeId} ${row.seq}`;
  } else {
    pointer =
      `${rows.length} new webhook events seq ${batch.fromSeq}–${batch.toSeq}: ` +
      `ay my webhooks inbox ${routeId} --since ${batch.fromSeq - 1}`;
  }
  // Leave room below ay send's hard cap even if future envelope behavior changes.
  return pointer.length <= 900 ? pointer : pointer.slice(0, 897) + "…";
}
