import type { D1Database } from "@better-auth/core";
import { activeEndpoint, dbFirst, dbRows } from "./webhook-db";
import {
  cleanFilter,
  filterListError,
  jsonResponse,
  REVOKED_TOKEN_HEADER,
  sha256,
  streamEventVisible,
  utcDay,
  webhookQuotas,
  type StreamFilter,
  type WebhookConfigEnv,
  type WebhookEvent,
} from "./webhook-shared";

export interface WebhookHubEnv extends WebhookConfigEnv {
  AUTH_DB?: D1Database;
}

type SocketAttachment = {
  endpointId: string;
  authed: boolean;
  at: number;
  /**
   * Hash of the account token this socket proved (or is proving). Set before the
   * D1 lookup yields, so a per-token revocation also catches a handshake in flight.
   */
  tokenHash?: string;
  all?: boolean;
  filter?: StreamFilter;
};

type StoredEvent = { seq: number; delivery: string; at: number; body: string };

type AttachedSocket = {
  deserializeAttachment(): unknown;
};

/** Keep unauthenticated handshakes from consuming the authenticated quota. */
export function webhookSocketAdmission(
  env: WebhookConfigEnv,
  sockets: AttachedSocket[],
): "authenticated" | "pending" | null {
  let authenticated = 0;
  let pending = 0;
  for (const socket of sockets) {
    const attachment = socket.deserializeAttachment() as Partial<SocketAttachment> | null;
    if (attachment?.authed) authenticated++;
    else pending++;
  }
  const quota = webhookQuotas(env);
  if (authenticated >= quota.maxSocketsPerEndpoint) return "authenticated";
  if (pending >= quota.maxPendingSocketsPerEndpoint) return "pending";
  return null;
}

export type ReplayResult = {
  events: Array<{ seq: number; event: WebhookEvent }>;
  /**
   * `next` is present only when `more` is true: the highest seq this page fully
   * scanned (visible or not). Clients resume from it, so a sparse filter that
   * matched nothing still makes forward progress.
   */
  hello: { type: "hello"; last: number; first: number; more: boolean; next?: number };
};

/** Cumulative payload budget for one replay page (isolate memory is 128 MiB). */
const REPLAY_MAX_BYTES = 8 * 1024 * 1024;

/** Bound on rows / bytes examined (not just returned) by one synchronous replay page. */
const REPLAY_SCAN_MAX_ROWS = 5_000;
const REPLAY_SCAN_MAX_BYTES = REPLAY_MAX_BYTES * 2;

const text = (value: unknown, max = 200) => (typeof value === "string" ? value.slice(0, max) : "");

/** Safe budget under the 2 MiB Durable Object SQLite row limit. */
const MAX_EVENT_ROW_BYTES = 1_900_000;

export class WebhookHub {
  constructor(
    private state: DurableObjectState,
    private env: WebhookHubEnv,
  ) {
    this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.state.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS events (
         seq INTEGER PRIMARY KEY AUTOINCREMENT,
         delivery TEXT NOT NULL UNIQUE,
         at INTEGER NOT NULL,
         body TEXT NOT NULL
       )`,
    );
    // Retention cleanup (DELETE ... WHERE at < ?, MIN(at)) must not scan every row.
    this.state.storage.sql.exec("CREATE INDEX IF NOT EXISTS events_at_idx ON events (at)");
    // Absolute per-endpoint daily event count (`total`) plus how much of it D1 has
    // acknowledged (`synced`). D1 is reconciled with an absolute MAX upsert, so a retried
    // or repeated flush can never double-count (a delta `events + n` would).
    this.state.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS endpoint_usage (
         endpoint_id TEXT NOT NULL,
         day TEXT NOT NULL,
         total INTEGER NOT NULL,
         synced INTEGER NOT NULL DEFAULT 0,
         PRIMARY KEY (endpoint_id, day)
       )`,
    );
    // Older builds kept unflushed deltas in pending_usage; carry them over once.
    const legacy = this.state.storage.sql
      .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pending_usage'")
      .toArray();
    if (legacy.length > 0) {
      this.state.storage.sql.exec(
        `INSERT OR IGNORE INTO endpoint_usage (endpoint_id, day, total, synced)
         SELECT endpoint_id, day, events, 0 FROM pending_usage`,
      );
      this.state.storage.sql.exec("DROP TABLE pending_usage");
    }
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const endpointId = req.headers.get("x-agent-yes-webhook-id") ?? "";
    if (url.pathname === "/_record" && req.method === "POST") {
      return this.recordRequest(endpointId, req);
    }
    if (url.pathname === "/_events" && req.method === "GET") {
      return this.eventsRequest(endpointId, url);
    }
    if (url.pathname === "/_revoke" && req.method === "POST") {
      // One account token revoked: close only the sockets that token authenticated,
      // so the account's other machines stay connected. Without a token (revoke-all)
      // drop every live stream so each client must re-authenticate.
      const revoked = req.headers.get(REVOKED_TOKEN_HEADER);
      for (const socket of this.state.getWebSockets()) {
        const attachment = socket.deserializeAttachment() as Partial<SocketAttachment> | null;
        if (!revoked || attachment?.tokenHash === revoked)
          closeSocket(socket, 4001, "token revoked");
        // Authenticated before tokens were recorded: its token is unknown, so ask it
        // to reconnect (a retryable code) and prove a token that still exists.
        else if (attachment?.authed && !attachment.tokenHash)
          closeSocket(socket, 4012, "reauthenticate");
      }
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/_close" && req.method === "POST") {
      for (const socket of this.state.getWebSockets()) socket.close(4010, "endpoint deleted");
      return new Response(null, { status: 204 });
    }
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    if (!endpointId || !this.env.AUTH_DB || !(await activeEndpoint(this.env.AUTH_DB, endpointId))) {
      return new Response("not found", { status: 404 });
    }
    const admission = webhookSocketAdmission(this.env, this.state.getWebSockets());
    if (admission)
      return new Response(
        admission === "authenticated"
          ? "too many authenticated subscribers"
          : "too many pending handshakes",
        { status: 503 },
      );
    const pair = new WebSocketPair();
    this.state.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({ endpointId, authed: false, at: Date.now() });
    await this.scheduleNextAlarm();
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(socket: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const attachment = socket.deserializeAttachment() as SocketAttachment;
    if (attachment.authed) return;
    let hello: Record<string, unknown> = {};
    try {
      hello = JSON.parse(String(raw)) ?? {};
    } catch {
      socket.close(4001, "unauthorized");
      return;
    }
    const token = text(hello.auth, 500);
    if (!token || !this.env.AUTH_DB) {
      socket.close(4001, "unauthorized");
      return;
    }
    const tokenHash = await sha256(token);
    // Record the token before the lookup yields: a revocation of this token that
    // lands while the lookup is in flight then closes this handshake too.
    socket.serializeAttachment({ ...attachment, tokenHash });
    if (!(await this.tokenOwnsEndpoint(tokenHash, attachment.endpointId))) {
      socket.close(4001, "unauthorized");
      return;
    }
    // Closed while the lookup was in flight (revoked, or the endpoint deleted).
    if (typeof socket.readyState === "number" && socket.readyState >= 2) return;
    // Several handshakes can be admitted while they are still pending. Check
    // the authenticated quota again at the transition so those sockets cannot
    // all authenticate concurrently and oversubscribe the endpoint.
    if (webhookSocketAdmission(this.env, this.state.getWebSockets()) === "authenticated") {
      socket.close(4013, "too many authenticated subscribers");
      return;
    }
    // Reject oversized lists outright: silent truncation would drop subscriptions
    // while hello.last still advances the client's cursor.
    if (filterListError(hello)) {
      socket.close(4003, "subscription filters too large");
      return;
    }
    const all = hello.all === true;
    const filter = cleanFilter(hello);
    const authed: SocketAttachment = { ...attachment, tokenHash, authed: true, all, filter };
    // serializeAttachment() is capped at 2048 bytes; refuse an oversized filter
    // with a clear close reason instead of throwing and being retried forever.
    if (new TextEncoder().encode(JSON.stringify(authed)).length > 2_000) {
      socket.close(4003, "subscription filters too large");
      return;
    }
    socket.serializeAttachment(authed);
    const since =
      typeof hello.since === "number" && Number.isSafeInteger(hello.since) && hello.since >= 0
        ? hello.since
        : 0;
    const replay = this.replay(since, all, filter);
    for (const row of replay.events) socket.send(eventFrame(row.seq, row.event));
    socket.send(JSON.stringify(replay.hello));
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    this.deleteExpired(now);
    for (const socket of this.state.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as SocketAttachment;
      if (!attachment.authed && now - attachment.at >= 5_000) socket.close(4008, "auth timeout");
    }
    await this.flushPendingUsage();
    await this.scheduleNextAlarm(now);
  }

  /** Replay visible rows after `since`; used by the WebSocket path and protocol tests. */
  replay(
    since: number,
    all: boolean,
    filter: StreamFilter = {},
    limit = webhookQuotas(this.env).replayLimit,
  ): ReplayResult {
    const cutoff = this.deleteExpired();
    const events: ReplayResult["events"] = [];
    let more = false;
    let bytes = 0;
    let scannedRows = 0;
    let scannedBytes = 0;
    let scannedTo = since;
    for (const row of this.state.storage.sql.exec<StoredEvent>(
      "SELECT seq, delivery, at, body FROM events WHERE seq > ? AND at >= ? ORDER BY seq",
      since,
      cutoff,
    )) {
      // Bound the work too: a sparse filter must not scan an unbounded backlog
      // in one synchronous turn. Always examine at least one row so every page
      // advances `next` past `since`.
      if (
        scannedRows > 0 &&
        (scannedRows >= REPLAY_SCAN_MAX_ROWS ||
          scannedBytes + row.body.length > REPLAY_SCAN_MAX_BYTES)
      ) {
        more = true;
        break;
      }
      scannedRows++;
      scannedBytes += row.body.length;
      const event = JSON.parse(row.body) as WebhookEvent;
      if (!streamEventVisible(all, filter, event)) {
        scannedTo = row.seq;
        continue;
      }
      // Bound a page by payload bytes as well as count: custom events may carry
      // 1 MiB each, which would otherwise exhaust isolate memory.
      if (
        events.length === limit ||
        (events.length > 0 && bytes + row.body.length > REPLAY_MAX_BYTES)
      ) {
        more = true;
        break;
      }
      bytes += row.body.length;
      events.push({ seq: row.seq, event });
      scannedTo = row.seq;
    }
    return {
      events,
      hello: {
        type: "hello",
        last: this.last(),
        first: this.first(),
        more,
        ...(more ? { next: scannedTo } : {}),
      },
    };
  }

  last(): number {
    return this.state.storage.sql
      .exec<{ seq: number }>(
        "SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0) AS seq",
      )
      .one().seq;
  }

  first(): number {
    return this.state.storage.sql
      .exec<{ seq: number }>("SELECT COALESCE(MIN(seq), 0) AS seq FROM events")
      .one().seq;
  }

  private async tokenOwnsEndpoint(hash: string, endpointId: string): Promise<boolean> {
    // A revocation tombstone (revoked_at set) never authenticates a stream.
    const row = await dbFirst<{ user_id: string }>(
      this.env.AUTH_DB!,
      `SELECT t.user_id
         FROM webhook_api_token t
         JOIN webhook_endpoint e ON e.user_id = t.user_id
        WHERE t.token_hash = ? AND t.revoked_at IS NULL
          AND e.id = ? AND e.deleted_at IS NULL`,
      hash,
      endpointId,
    );
    if (!row) return false;
    void this.env
      .AUTH_DB!.prepare("UPDATE webhook_api_token SET last_used_at = ? WHERE token_hash = ?")
      .bind(Date.now(), hash)
      .all();
    return true;
  }

  private async recordRequest(endpointId: string, req: Request): Promise<Response> {
    if (!this.env.AUTH_DB || !endpointId) return jsonResponse({ error: "not found" }, 404);
    const endpoint = await activeEndpoint(this.env.AUTH_DB, endpointId);
    if (!endpoint) return jsonResponse({ error: "not found" }, 404);
    let input: { delivery?: unknown; event?: unknown };
    try {
      input = await req.json();
    } catch {
      return jsonResponse({ error: "invalid record" }, 400);
    }
    const delivery = text(input.delivery, 300);
    const event = input.event as WebhookEvent | undefined;
    if (!delivery || !event || typeof event !== "object")
      return jsonResponse({ error: "invalid record" }, 400);

    // Serialize once, up front: escaping can expand a body past the DO SQLite row
    // limit, and that must be rejected before any daily quota is reserved.
    const serialized = JSON.stringify(event);
    if (new TextEncoder().encode(serialized).length > MAX_EVENT_ROW_BYTES)
      return jsonResponse({ error: "event too large" }, 413);

    const now = Date.now();
    this.deleteExpired(now);
    const duplicate = this.state.storage.sql
      .exec<{ seq: number }>("SELECT seq FROM events WHERE delivery = ?", delivery)
      .toArray()[0];
    if (duplicate) return jsonResponse({ duplicate: true, seq: duplicate.seq }, 202);

    const quota = webhookQuotas(this.env);
    const day = utcDay(now);
    const usage = await dbRows<{ events: number }>(
      this.env.AUTH_DB,
      `INSERT INTO webhook_daily_usage (user_id, day, events)
       VALUES (?, ?, 1)
       ON CONFLICT(user_id, day) DO UPDATE SET events = events + 1
       WHERE events < ?
       RETURNING events`,
      endpoint.user_id,
      day,
      quota.maxEventsPerDay,
    );

    // D1 accounting yields control, so another request for the same delivery
    // can insert while this request is waiting. Re-check and insert in one
    // synchronous DO turn so the UNIQUE constraint is never the deduper.
    const racedDuplicate = this.state.storage.sql
      .exec<{ seq: number }>("SELECT seq FROM events WHERE delivery = ?", delivery)
      .toArray()[0];
    if (racedDuplicate) {
      if (usage.length) {
        // This request reserved one account quota unit before discovering the
        // concurrent insert. A refund failure must not turn a duplicate into a
        // 500; the delivery is already durably represented by racedDuplicate.
        await this.env.AUTH_DB.prepare(
          `UPDATE webhook_daily_usage
              SET events = events - 1
            WHERE user_id = ? AND day = ? AND events > 0`,
        )
          .bind(endpoint.user_id, day)
          .all()
          .catch(() => undefined);
      }
      return jsonResponse({ duplicate: true, seq: racedDuplicate.seq }, 202);
    }
    if (!usage.length)
      return jsonResponse(
        { error: "daily event quota exceeded", limit: quota.maxEventsPerDay },
        429,
        { "Retry-After": secondsUntilTomorrow() },
      );

    const inserted = this.state.storage.sql
      .exec<{ seq: number }>(
        "INSERT INTO events (delivery, at, body) VALUES (?, ?, ?) RETURNING seq",
        delivery,
        now,
        serialized,
      )
      .one();

    // Keep insertion and live fan-out in the same synchronous turn. Awaiting
    // D1 accounting here lets a later delivery broadcast its higher seq first.
    for (const socket of this.state.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as SocketAttachment;
      if (
        attachment.authed &&
        streamEventVisible(attachment.all === true, attachment.filter ?? {}, event)
      ) {
        try {
          socket.send(eventFrame(inserted.seq, event));
        } catch {
          // A closing socket is removed by the runtime.
        }
      }
    }
    // The event is stored and broadcast; per-endpoint accounting is best effort.
    // Bump the absolute daily counter durably first, then flush: a D1 failure leaves
    // the day unsynced for the next write or alarm instead of failing (and
    // duplicating) the delivery.
    this.state.storage.sql.exec(
      `INSERT INTO endpoint_usage (endpoint_id, day, total) VALUES (?, ?, 1)
       ON CONFLICT(endpoint_id, day) DO UPDATE SET total = total + 1`,
      endpointId,
      day,
    );
    await Promise.all([this.flushPendingUsage(), this.scheduleNextAlarm().catch(() => undefined)]);
    return jsonResponse({ stored: true, seq: inserted.seq }, 202);
  }

  /**
   * Reconcile endpoint daily usage into D1 with absolute counts. Idempotent: repeating
   * or retrying a flush writes the same total, so nothing is ever counted twice.
   */
  private async flushPendingUsage(): Promise<void> {
    if (!this.env.AUTH_DB || this.flushing) return;
    this.flushing = true;
    try {
      const rows = this.state.storage.sql
        .exec<{ endpoint_id: string; day: string; total: number }>(
          "SELECT endpoint_id, day, total FROM endpoint_usage WHERE total > synced",
        )
        .toArray();
      for (const row of rows) {
        try {
          await this.env.AUTH_DB.prepare(
            `INSERT INTO webhook_endpoint_daily_usage (endpoint_id, day, events)
             VALUES (?, ?, ?)
             ON CONFLICT(endpoint_id, day) DO UPDATE SET events = MAX(events, excluded.events)`,
          )
            .bind(row.endpoint_id, row.day, row.total)
            .all();
        } catch (error) {
          console.error("webhook endpoint usage write failed; will retry", error);
          return;
        }
        // Record what D1 now holds; deliveries that landed meanwhile stay unsynced.
        this.state.storage.sql.exec(
          "UPDATE endpoint_usage SET synced = MAX(synced, ?) WHERE endpoint_id = ? AND day = ?",
          row.total,
          row.endpoint_id,
          row.day,
        );
      }
      // Fully synced days are only needed while "today" can still grow.
      this.state.storage.sql.exec(
        "DELETE FROM endpoint_usage WHERE total <= synced AND day < ?",
        utcDay(Date.now() - 2 * 86_400_000),
      );
    } finally {
      this.flushing = false;
    }
  }

  private flushing = false;

  private eventsRequest(endpointId: string, url: URL): Response {
    if (!endpointId) return jsonResponse({ error: "not found" }, 404);
    const cutoff = this.deleteExpired();
    // Strict non-negative integers: a fractional value must never reach SQLite's
    // LIMIT/comparison bindings (limit=1.5 would bind 2.5).
    const intParam = (name: string): number | null | undefined => {
      const raw = url.searchParams.get(name);
      if (raw === null || raw === "") return undefined;
      return /^\d{1,15}$/u.test(raw) ? Number(raw) : null;
    };
    const rawLimit = intParam("limit");
    const rawSince = intParam("since");
    const rawBefore = intParam("before");
    if (rawLimit === null || rawSince === null || rawBefore === null || rawLimit === 0)
      return jsonResponse({ error: "limit, since and before must be positive integers" }, 400);
    const limit = Math.min(200, rawLimit ?? 50);
    const since = rawSince ?? 0;
    const before = rawBefore || Number.MAX_SAFE_INTEGER;
    const picked: StoredEvent[] = [];
    let bytes = 0;
    let truncated = false;
    for (const row of this.state.storage.sql.exec<StoredEvent>(
      `SELECT seq, delivery, at, body FROM events
        WHERE seq > ? AND seq < ? AND at >= ? ORDER BY seq DESC LIMIT ?`,
      since,
      before,
      cutoff,
      limit + 1,
    )) {
      if (picked.length === limit) {
        truncated = true;
        break;
      }
      // Stop at a cumulative payload budget (newest rows win); callers page
      // older rows with `before` = `pageFirst`.
      if (picked.length > 0 && bytes + row.body.length > REPLAY_MAX_BYTES) {
        truncated = true;
        break;
      }
      bytes += row.body.length;
      picked.push(row);
    }
    const rows = picked.reverse().map((row) => ({
      seq: row.seq,
      delivery: row.delivery,
      receivedAt: row.at,
      event: JSON.parse(row.body),
    }));
    return jsonResponse({
      events: rows,
      last: this.last(),
      first: this.first(),
      pageFirst: rows[0]?.seq ?? 0,
      truncated,
    });
  }

  /** Delete expired rows and return the cutoff used by the caller's read. */
  private deleteExpired(now = Date.now()): number {
    const cutoff = now - webhookQuotas(this.env).retentionDays * 86_400_000;
    this.state.storage.sql.exec("DELETE FROM events WHERE at < ?", cutoff);
    return cutoff;
  }

  /** Schedule the next handshake timeout or retention cleanup, whichever is first. */
  private async scheduleNextAlarm(now = Date.now()): Promise<void> {
    let next: number | undefined;
    for (const socket of this.state.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as SocketAttachment;
      if (attachment.authed) continue;
      // Sockets already closing need no further alarm; overdue open ones do (cleaned up at now + 1).
      if (typeof socket.readyState === "number" && socket.readyState >= 2) continue;
      const timeout = attachment.at + 5_000;
      next = next === undefined ? timeout : Math.min(next, timeout);
    }
    const oldest = this.state.storage.sql
      .exec<{ at: number | null }>("SELECT MIN(at) AS at FROM events")
      .one().at;
    if (oldest !== null) {
      const expiry = oldest + webhookQuotas(this.env).retentionDays * 86_400_000;
      next = next === undefined ? expiry : Math.min(next, expiry);
    }
    const pendingUsage = this.state.storage.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM endpoint_usage WHERE total > synced")
      .one().n;
    if (pendingUsage > 0) next = next === undefined ? now + 60_000 : Math.min(next, now + 60_000);
    if (next !== undefined) await this.state.storage.setAlarm(Math.max(now + 1, next));
  }
}

/** Close a socket that may already be closing (a retried revocation reaches it twice). */
function closeSocket(socket: WebSocket, code: number, reason: string): void {
  try {
    socket.close(code, reason);
  } catch {
    // Already closed.
  }
}

function eventFrame(seq: number, event: WebhookEvent): string {
  return `{"type":"event","seq":${seq},"event":${JSON.stringify(event)}}`;
}

function secondsUntilTomorrow(): string {
  const now = new Date();
  const tomorrow = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return String(Math.max(1, Math.ceil((tomorrow - now.getTime()) / 1_000)));
}
