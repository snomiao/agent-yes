import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { handleWebhookRoutes, type WebhooksEnv } from "../../lab/ui/cf/webhooks";
import { WebhookHub, webhookSocketAdmission } from "../../lab/ui/cf/webhook-hub";
import {
  isDuplicateActionsCheck,
  sha256,
  streamEventVisible,
  type WebhookEvent,
} from "../../lab/ui/cf/webhook-shared";

type SqlResult<T> = Iterable<T> & { one(): T; toArray(): T[] };

class DoSql {
  constructor(readonly db: Database) {}

  exec<T>(query: string, ...values: unknown[]): SqlResult<T> {
    const statement = this.db.query(query);
    let rows: T[];
    try {
      rows = statement.all(...(values as any[])) as T[];
    } catch {
      statement.run(...(values as any[]));
      rows = [];
    }
    return {
      *[Symbol.iterator]() {
        yield* rows;
      },
      one() {
        if (!rows.length) throw new Error("expected one SQL row");
        return rows[0]!;
      },
      toArray() {
        return rows.slice();
      },
    };
  }
}

class FakeDoState {
  readonly sockets: FakeSocket[] = [];
  readonly alarms: number[] = [];
  readonly storage: { sql: DoSql; setAlarm: (at: number) => Promise<void> };

  constructor(readonly db: Database) {
    this.storage = {
      sql: new DoSql(db),
      setAlarm: async (at) => {
        this.alarms.push(at);
      },
    };
  }

  setWebSocketAutoResponse() {}
  getWebSockets() {
    return this.sockets;
  }
  acceptWebSocket(socket: FakeSocket) {
    this.sockets.push(socket);
  }
}

class FakeSocket {
  attachment: unknown;
  sent: string[] = [];
  closed: { code: number; reason: string } | null = null;

  constructor(attachment: unknown) {
    this.attachment = attachment;
  }
  deserializeAttachment() {
    return this.attachment;
  }
  serializeAttachment(value: unknown) {
    this.attachment = value;
  }
  send(value: string) {
    this.sent.push(value);
  }
  close(code: number, reason: string) {
    this.closed = { code, reason };
  }
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const databases: Database[] = [];

beforeAll(() => {
  // Cloudflare provides this class; the hub constructor only hands it back to
  // setWebSocketAutoResponse, so a shape-only test double is sufficient.
  (globalThis as any).WebSocketRequestResponsePair ??= class {
    constructor(
      readonly request: string,
      readonly response: string,
    ) {}
  };
});

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

async function fixture(overrides: Partial<WebhooksEnv> = {}) {
  const db = new Database(":memory:");
  databases.push(db);
  db.exec(
    await Bun.file(
      new URL("../../lab/ui/cf/migrations/0001_better_auth.sql", import.meta.url),
    ).text(),
  );
  db.exec(
    await Bun.file(new URL("../../lab/ui/cf/migrations/0003_webhooks.sql", import.meta.url)).text(),
  );
  const prepare = (query: string, values: unknown[] = []) => ({
    bind: (...bound: unknown[]) => prepare(query, bound),
    async all() {
      const results = db.prepare(query).all(...(values as any[]));
      const meta = db
        .query("SELECT changes() AS changes, last_insert_rowid() AS last_row_id")
        .get();
      return { results, meta };
    },
  });
  const authDb = {
    prepare: prepare as never,
    batch: (async (statements: ReturnType<typeof prepare>[]) =>
      Promise.all(statements.map((statement) => statement.all()))) as never,
    exec: async (query: string) => db.exec(query),
  };
  const env = {
    AUTH_DB: authDb,
    BETTER_AUTH_SECRET: "synthetic-auth-test-secret-0000000000000000",
    GOOGLE_CLIENT_ID: "synthetic-google-client",
    GOOGLE_CLIENT_SECRET: "synthetic-google-secret",
    WEBHOOK_SECRET_KEY: "synthetic-webhook-master-key-00000000000000000000000000000000",
    WEBHOOK_MAX_ENDPOINTS: "5",
    WEBHOOK_MAX_EVENTS_PER_DAY: "1000",
    WEBHOOK_RETENTION_DAYS: "7",
    WEBHOOK_REPLAY_LIMIT: "500",
    WEBHOOK_MAX_SOCKETS_PER_ENDPOINT: "10",
    WEBHOOK_ROTATION_GRACE_SECONDS: "600",
    ...overrides,
  } as WebhooksEnv;
  const hubs = new Map<string, { hub: WebhookHub; state: FakeDoState; db: Database }>();
  env.WEBHOOK_HUB = {
    idFromName: (id: string) => id,
    get: (id: string) => ({
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        let entry = hubs.get(String(id));
        if (!entry) {
          const hubDb = new Database(":memory:");
          databases.push(hubDb);
          const state = new FakeDoState(hubDb);
          entry = { hub: new WebhookHub(state as never, env), state, db: hubDb };
          hubs.set(String(id), entry);
        }
        return entry.hub.fetch(new Request(input, init));
      },
    }),
  } as never;
  return { db, env, hubs };
}

async function addAccount(f: Fixture, id: string) {
  f.db
    .query(
      `INSERT INTO auth_user
       (id, name, email, emailVerified, createdAt, updatedAt)
       VALUES (?, ?, ?, 1, ?, ?)`,
    )
    .run(id, `Synthetic ${id}`, `${id}@example.test`, Date.now(), Date.now());
  const token = `ayt_synthetic_${id}`;
  f.db
    .query(
      `INSERT INTO webhook_api_token (id, user_id, token_hash, created_at)
       VALUES (?, ?, ?, ?)`,
    )
    .run(`tok_${id}`, id, await sha256(token), Date.now());
  return token;
}

async function apiRequest(f: Fixture, token: string, path = "", method = "GET", body?: unknown) {
  const init: RequestInit = {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  return handleWebhookRoutes(
    new Request(`https://agent-yes.com/api/webhooks${path}`, init),
    f.env,
  ) as Promise<Response>;
}

async function createEndpoint(
  f: Fixture,
  token: string,
  kind: "github" | "custom" = "github",
  extra: Record<string, unknown> = {},
) {
  const response = await apiRequest(f, token, "", "POST", {
    kind,
    name: `${kind} synthetic endpoint`,
    ...extra,
  });
  expect(response.status).toBe(201);
  return (await response.json()) as {
    id: string;
    kind: "github" | "custom";
    url: string;
    baseUrl: string;
    secret: string;
  };
}

async function signature(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
  );
  return `sha256=${[...bytes].map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}

async function deliver(
  f: Fixture,
  endpoint: Awaited<ReturnType<typeof createEndpoint>>,
  payload: unknown,
  options: { event?: string; delivery?: string; secret?: string; signed?: boolean } = {},
) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(endpoint.kind === "github"
      ? {
          "X-GitHub-Event": options.event ?? "ping",
          "X-GitHub-Delivery": options.delivery ?? crypto.randomUUID(),
        }
      : { "X-Agent-Yes-Delivery": options.delivery ?? crypto.randomUUID() }),
  };
  if (options.signed !== false) {
    const value = await signature(options.secret ?? endpoint.secret, body);
    headers[endpoint.kind === "github" ? "X-Hub-Signature-256" : "X-Signature-256"] = value;
  }
  return handleWebhookRoutes(
    new Request(endpoint.url, { method: "POST", headers, body }),
    f.env,
  ) as Promise<Response>;
}

const pingPayload = (repo = "synthetic/repo", sender = "octo-synthetic") => ({
  hook_id: 7,
  repository: { full_name: repo, private: true },
  sender: { login: sender },
});

describe("account webhook backend", () => {
  it("degrades to a clear 503 when its secret or schema is missing", async () => {
    const f = await fixture();
    const token = await addAccount(f, "not-configured");
    const key = f.env.WEBHOOK_SECRET_KEY;
    delete f.env.WEBHOOK_SECRET_KEY;
    const missingSecret = await apiRequest(f, token);
    expect(missingSecret.status).toBe(503);
    expect(await missingSecret.json()).toEqual({ error: "webhooks not configured" });

    f.env.WEBHOOK_SECRET_KEY = key;
    f.db.run("DROP TABLE webhook_endpoint");
    const missingSchema = await apiRequest(f, token);
    expect(missingSchema.status).toBe(503);
    expect(await missingSchema.json()).toEqual({ error: "webhooks not configured" });
    expect(
      await handleWebhookRoutes(new Request("https://agent-yes.com/health"), f.env),
    ).toBeNull();
  });

  it("keeps pending handshakes out of the authenticated subscriber quota", () => {
    const env = {
      WEBHOOK_MAX_SOCKETS_PER_ENDPOINT: "1",
      WEBHOOK_MAX_PENDING_SOCKETS_PER_ENDPOINT: "2",
    };
    const pending = () => new FakeSocket({ endpointId: "wh_test", authed: false, at: Date.now() });
    const authed = () => new FakeSocket({ endpointId: "wh_test", authed: true, at: Date.now() });
    expect(webhookSocketAdmission(env, [pending()])).toBeNull();
    expect(webhookSocketAdmission(env, [pending(), pending()])).toBe("pending");
    expect(webhookSocketAdmission(env, [authed()])).toBe("authenticated");
  });

  it("rejects unsigned/bad signatures and stores a valid delivery before returning 2xx", async () => {
    const f = await fixture();
    const token = await addAccount(f, "owner");
    const endpoint = await createEndpoint(f, token, "github");
    expect((await deliver(f, endpoint, pingPayload(), { signed: false })).status).toBe(401);
    expect(
      (await deliver(f, endpoint, pingPayload(), { secret: "wrong synthetic secret" })).status,
    ).toBe(401);

    const accepted = await deliver(f, endpoint, pingPayload(), { delivery: "delivery-one" });
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toMatchObject({ stored: true, seq: 1 });
    const log = await apiRequest(f, token, `/${endpoint.id}/log`);
    expect(log.status).toBe(200);
    expect(await log.json()).toMatchObject({
      first: 1,
      last: 1,
      events: [{ seq: 1, delivery: "delivery-one", event: { kind: "ping" } }],
    });
  });

  it("never exposes an endpoint or its log across accounts", async () => {
    const f = await fixture();
    const first = await addAccount(f, "first");
    const second = await addAccount(f, "second");
    const endpoint = await createEndpoint(f, first);
    await deliver(f, endpoint, pingPayload());
    expect((await apiRequest(f, second, `/${endpoint.id}`)).status).toBe(404);
    expect((await apiRequest(f, second, `/${endpoint.id}/log`)).status).toBe(404);
    const list = await (await apiRequest(f, second)).json();
    expect(list.endpoints).toEqual([]);
  });

  it("enforces configurable endpoint and per-account daily event quotas", async () => {
    const f = await fixture({ WEBHOOK_MAX_ENDPOINTS: "1", WEBHOOK_MAX_EVENTS_PER_DAY: "1" });
    const token = await addAccount(f, "quota");
    const endpoint = await createEndpoint(f, token);
    const second = await apiRequest(f, token, "", "POST", { kind: "custom", name: "too many" });
    expect(second.status).toBe(429);
    expect(await second.json()).toMatchObject({ error: "endpoint quota exceeded", limit: 1 });
    expect((await deliver(f, endpoint, pingPayload(), { delivery: "quota-1" })).status).toBe(202);
    const over = await deliver(f, endpoint, pingPayload(), { delivery: "quota-2" });
    expect(over.status).toBe(429);
    expect(over.headers.get("Retry-After")).toBeTruthy();
  });

  it("enforces the endpoint quota atomically across concurrent creates", async () => {
    const f = await fixture({ WEBHOOK_MAX_ENDPOINTS: "1" });
    const token = await addAccount(f, "concurrent-quota");
    const responses = await Promise.all([
      apiRequest(f, token, "", "POST", { kind: "custom", name: "first" }),
      apiRequest(f, token, "", "POST", { kind: "custom", name: "second" }),
    ]);

    expect(responses.map((response) => response.status).sort()).toEqual([201, 429]);
    expect(
      f.db
        .query(
          "SELECT COUNT(*) AS count FROM webhook_endpoint WHERE user_id = ? AND deleted_at IS NULL",
        )
        .get("concurrent-quota"),
    ).toEqual({ count: 1 });
  });

  it("deduplicates delivery GUIDs without charging quota twice", async () => {
    const f = await fixture({ WEBHOOK_MAX_EVENTS_PER_DAY: "1" });
    const token = await addAccount(f, "dedupe");
    const endpoint = await createEndpoint(f, token);
    expect((await deliver(f, endpoint, pingPayload(), { delivery: "same-guid" })).status).toBe(202);
    const duplicate = await deliver(f, endpoint, pingPayload(), { delivery: "same-guid" });
    expect(duplicate.status).toBe(202);
    expect(await duplicate.json()).toEqual({ duplicate: true, seq: 1 });
    expect(
      f.db.query("SELECT events FROM webhook_daily_usage WHERE user_id = 'dedupe'").get(),
    ).toEqual({ events: 1 });
  });

  it("deduplicates concurrent delivery GUIDs after D1 accounting yields", async () => {
    const f = await fixture();
    const token = await addAccount(f, "concurrent-dedupe");
    const endpoint = await createEndpoint(f, token);

    const authDb = f.env.AUTH_DB as any;
    const originalPrepare = authDb.prepare.bind(authDb);
    let releaseFirst!: () => void;
    let markFirstBlocked!: () => void;
    const firstBlocked = new Promise<void>((resolve) => (markFirstBlocked = resolve));
    const firstRelease = new Promise<void>((resolve) => (releaseFirst = resolve));
    let dailyUsageCalls = 0;
    authDb.prepare = (query: string) => {
      const statement = originalPrepare(query);
      if (!query.includes("INSERT INTO webhook_daily_usage")) return statement;
      return {
        bind: (...values: unknown[]) => {
          const bound = statement.bind(...values);
          return {
            all: async () => {
              dailyUsageCalls++;
              if (dailyUsageCalls === 1) {
                markFirstBlocked();
                await firstRelease;
              }
              return bound.all();
            },
          };
        },
      };
    };

    const first = deliver(f, endpoint, pingPayload(), { delivery: "concurrent-same-guid" });
    await firstBlocked;
    const stored = await deliver(f, endpoint, pingPayload(), {
      delivery: "concurrent-same-guid",
    });
    expect(stored.status).toBe(202);
    expect(await stored.json()).toEqual({ stored: true, seq: 1 });
    releaseFirst();

    const duplicate = await first;
    expect(duplicate.status).toBe(202);
    expect(await duplicate.json()).toEqual({ duplicate: true, seq: 1 });
    expect(
      f.db
        .query("SELECT events FROM webhook_daily_usage WHERE user_id = 'concurrent-dedupe'")
        .get(),
    ).toEqual({ events: 1 });
    expect(f.hubs.get(endpoint.id)!.db.query("SELECT COUNT(*) AS count FROM events").get()).toEqual(
      { count: 1 },
    );
  });

  it("bounds replay scan work and reports hello.next for sparse filters", async () => {
    const f = await fixture();
    const token = await addAccount(f, "sparse");
    const endpoint = await createEndpoint(f, token);
    await deliver(f, endpoint, pingPayload("synthetic/a", "skip-me"), { delivery: "s1" });
    await deliver(f, endpoint, pingPayload("synthetic/b", "skip-me"), { delivery: "s2" });
    await deliver(f, endpoint, pingPayload("synthetic/c", "keep"), { delivery: "s3" });
    const hub = f.hubs.get(endpoint.id)!.hub;
    // Shrink the scan budget through a hub whose SQL view is tiny: scan limit is 5000 rows,
    // so insert enough non-matching rows to cross it directly in the DO table.
    const hubDb = f.hubs.get(endpoint.id)!.db;
    const body = JSON.stringify({
      kind: "ping",
      action: "ping",
      repo: "synthetic/x",
      private: true,
      sender: "skip-me",
    });
    hubDb.exec("BEGIN");
    const insert = hubDb.prepare("INSERT INTO events (delivery, at, body) VALUES (?, ?, ?)");
    for (let i = 0; i < 5_100; i++) insert.run(`bulk-${i}`, Date.now(), body);
    hubDb.exec("COMMIT");
    const filter = { repos: ["does/not-match"] };
    const page = hub.replay(0, true, filter);
    expect(page.events).toEqual([]);
    expect(page.hello.more).toBe(true);
    expect(page.hello.next).toBe(5_000);
    const rest = hub.replay(page.hello.next!, true, filter);
    expect(rest.events).toEqual([]);
    expect(rest.hello.more).toBe(false);
    expect(rest.hello.next).toBeUndefined();
  });

  it("returns 202 and keeps the stored event when post-insert endpoint usage fails", async () => {
    const f = await fixture();
    const token = await addAccount(f, "usage-fail");
    const endpoint = await createEndpoint(f, token);
    const authDb = f.env.AUTH_DB as any;
    const originalPrepare = authDb.prepare.bind(authDb);
    let failing = true;
    authDb.prepare = (query: string) => {
      if (failing && query.includes("webhook_endpoint_daily_usage"))
        return {
          bind: () => ({ all: async () => Promise.reject(new Error("synthetic D1 outage")) }),
        };
      return originalPrepare(query);
    };
    const first = await deliver(f, endpoint, pingPayload(), { delivery: "usage-fail-1" });
    expect(first.status).toBe(202);
    expect(await first.json()).toEqual({ stored: true, seq: 1 });
    // A sender retry is a duplicate, never a second stored event.
    const retry = await deliver(f, endpoint, pingPayload(), { delivery: "usage-fail-1" });
    expect(retry.status).toBe(202);
    expect(await retry.json()).toEqual({ duplicate: true, seq: 1 });
    expect(f.hubs.get(endpoint.id)!.db.query("SELECT COUNT(*) AS count FROM events").get()).toEqual(
      { count: 1 },
    );
    // The next write reconciles the pending delta.
    failing = false;
    await deliver(f, endpoint, pingPayload(), { delivery: "usage-fail-2" });
    expect(
      f.db
        .query(
          "SELECT SUM(events) AS events FROM webhook_endpoint_daily_usage WHERE endpoint_id = ?",
        )
        .get(endpoint.id),
    ).toEqual({ events: 2 });
  });

  it("reconciles endpoint usage with absolute counts so repeated flushes never double-count", async () => {
    const f = await fixture();
    const token = await addAccount(f, "usage-idem");
    const endpoint = await createEndpoint(f, token);
    const authDb = f.env.AUTH_DB as any;
    const originalPrepare = authDb.prepare.bind(authDb);
    // D1 applies the write but the acknowledgement is lost, so the hub keeps it unsynced.
    let loseAck = true;
    authDb.prepare = (query: string) => {
      const statement = originalPrepare(query);
      if (!query.includes("webhook_endpoint_daily_usage")) return statement;
      return {
        bind: (...values: unknown[]) => {
          const bound = statement.bind(...values);
          return {
            all: async () => {
              await bound.all();
              if (loseAck) throw new Error("synthetic lost acknowledgement");
              return undefined;
            },
          };
        },
      };
    };
    const total = () =>
      f.db
        .query(
          "SELECT SUM(events) AS events FROM webhook_endpoint_daily_usage WHERE endpoint_id = ?",
        )
        .get(endpoint.id);
    expect((await deliver(f, endpoint, pingPayload(), { delivery: "idem-1" })).status).toBe(202);
    expect((await deliver(f, endpoint, pingPayload(), { delivery: "idem-2" })).status).toBe(202);
    // Every retry re-sent the whole day and D1 still holds the true total.
    expect(total()).toEqual({ events: 2 });
    loseAck = false;
    const hub = f.hubs.get(endpoint.id)!.hub as any;
    await hub.flushPendingUsage();
    await hub.flushPendingUsage();
    expect(total()).toEqual({ events: 2 });
    await deliver(f, endpoint, pingPayload(), { delivery: "idem-3" });
    await hub.flushPendingUsage();
    expect(total()).toEqual({ events: 3 });
  });

  it("replays from since with first/more, filters senders, and gates custom on all:true", async () => {
    const f = await fixture({ WEBHOOK_REPLAY_LIMIT: "1" });
    const token = await addAccount(f, "replay");
    const endpoint = await createEndpoint(f, token);
    await deliver(f, endpoint, pingPayload("synthetic/one", "keep"), { delivery: "r1" });
    await deliver(f, endpoint, pingPayload("synthetic/two", "skip-me"), { delivery: "r2" });
    await deliver(f, endpoint, pingPayload("synthetic/three", "keep"), { delivery: "r3" });
    const hub = f.hubs.get(endpoint.id)!.hub;
    const page = hub.replay(0, true, { notSenders: ["skip-me"] });
    expect(page.events.map((row) => row.seq)).toEqual([1]);
    expect(page.hello).toEqual({ type: "hello", last: 3, first: 1, more: true, next: 2 });
    const rest = hub.replay(1, true, { notSenders: ["skip-me"] });
    expect(rest.events.map((row) => row.seq)).toEqual([3]);
    expect(rest.hello.more).toBe(false);
    const filteredEmpty = hub.replay(0, true, { repos: ["does/not-match"] });
    expect(filteredEmpty.events).toEqual([]);
    expect(filteredEmpty.hello).toMatchObject({ last: 3, more: false });

    const custom: WebhookEvent = {
      kind: "custom",
      action: "received",
      repo: "",
      private: true,
      sender: "",
      name: "synthetic",
      body: "{}",
    };
    expect(streamEventVisible(false, {}, custom)).toBe(false);
    expect(streamEventVisible(true, {}, custom)).toBe(true);
    expect(streamEventVisible(true, { skipBots: true }, { ...custom, sender: "ci[bot]" })).toBe(
      false,
    );
  });

  it("fans out concurrent deliveries in sequence order before external accounting finishes", async () => {
    const f = await fixture();
    const token = await addAccount(f, "ordered");
    const endpoint = await createEndpoint(f, token);
    await deliver(f, endpoint, pingPayload(), { delivery: "ordered-warmup" });
    const entry = f.hubs.get(endpoint.id)!;
    const socket = new FakeSocket({
      endpointId: endpoint.id,
      authed: true,
      at: Date.now(),
      all: true,
      filter: {},
    });
    entry.state.sockets.push(socket);

    const authDb = f.env.AUTH_DB as any;
    const originalPrepare = authDb.prepare.bind(authDb);
    let releaseFirst!: () => void;
    let markFirstBlocked!: () => void;
    const firstBlocked = new Promise<void>((resolve) => (markFirstBlocked = resolve));
    const firstRelease = new Promise<void>((resolve) => (releaseFirst = resolve));
    let endpointUsageCalls = 0;
    authDb.prepare = (query: string) => {
      const statement = originalPrepare(query);
      if (!query.includes("INSERT INTO webhook_endpoint_daily_usage")) return statement;
      return {
        bind: (...values: unknown[]) => {
          const bound = statement.bind(...values);
          return {
            all: async () => {
              endpointUsageCalls++;
              if (endpointUsageCalls === 1) {
                markFirstBlocked();
                await firstRelease;
              }
              return bound.all();
            },
          };
        },
      };
    };

    const first = deliver(f, endpoint, pingPayload(), { delivery: "ordered-two" });
    await firstBlocked;
    const second = deliver(f, endpoint, pingPayload(), { delivery: "ordered-three" });
    expect((await second).status).toBe(202);
    releaseFirst();
    expect((await first).status).toBe(202);

    expect(socket.sent.map((frame) => JSON.parse(frame).seq)).toEqual([2, 3]);
  });

  it("hides and cleans expired events while preserving the sequence high-water mark", async () => {
    const f = await fixture({ WEBHOOK_RETENTION_DAYS: "7" });
    const token = await addAccount(f, "retention");
    const endpoint = await createEndpoint(f, token);
    const old = Date.now() - 8 * 86_400_000;

    await deliver(f, endpoint, pingPayload(), { delivery: "expired-replay" });
    const entry = f.hubs.get(endpoint.id)!;
    expect(entry.state.alarms.length).toBeGreaterThan(0);
    entry.db.run("UPDATE events SET at = ?", [old]);
    expect(entry.hub.replay(0, true)).toEqual({
      events: [],
      hello: { type: "hello", last: 1, first: 0, more: false },
    });

    await deliver(f, endpoint, pingPayload(), { delivery: "expired-log" });
    entry.db.run("UPDATE events SET at = ?", [old]);
    const log = await (await apiRequest(f, token, `/${endpoint.id}/log`)).json();
    expect(log).toMatchObject({ events: [], last: 2, first: 0 });

    await deliver(f, endpoint, pingPayload(), { delivery: "expired-alarm" });
    entry.db.run("UPDATE events SET at = ?", [old]);
    await entry.hub.alarm();
    expect(entry.db.query("SELECT COUNT(*) AS count FROM events").get()).toEqual({ count: 0 });
    expect(entry.hub.replay(0, true).hello).toMatchObject({ last: 3, first: 0 });
  });

  it("authenticates the first stream frame and rejects another account's token", async () => {
    const f = await fixture();
    const owner = await addAccount(f, "stream-owner");
    const other = await addAccount(f, "stream-other");
    const endpoint = await createEndpoint(f, owner);
    await deliver(f, endpoint, pingPayload());
    const hub = f.hubs.get(endpoint.id)!.hub;
    const denied = new FakeSocket({ endpointId: endpoint.id, authed: false, at: Date.now() });
    await hub.webSocketMessage(
      denied as never,
      JSON.stringify({ auth: other, since: 0, all: true }),
    );
    expect(denied.closed).toEqual({ code: 4001, reason: "unauthorized" });
    const allowed = new FakeSocket({ endpointId: endpoint.id, authed: false, at: Date.now() });
    await hub.webSocketMessage(
      allowed as never,
      JSON.stringify({ auth: owner, since: 0, all: true, notSenders: ["nobody"] }),
    );
    expect(allowed.closed).toBeNull();
    expect(allowed.sent.map((frame) => JSON.parse(frame).type)).toEqual(["event", "hello"]);

    f.env.WEBHOOK_MAX_SOCKETS_PER_ENDPOINT = "1";
    const state = f.hubs.get(endpoint.id)!.state;
    state.sockets.push(allowed);
    const overQuota = new FakeSocket({
      endpointId: endpoint.id,
      authed: false,
      at: Date.now(),
    });
    state.sockets.push(overQuota);
    await hub.webSocketMessage(
      overQuota as never,
      JSON.stringify({ auth: owner, since: 0, all: true }),
    );
    expect(overQuota.closed).toEqual({
      code: 4013,
      reason: "too many authenticated subscribers",
    });
  });

  it("closes a stale unauthenticated socket with a retryable code, not the token-rejected one", async () => {
    const f = await fixture();
    const owner = await addAccount(f, "timeout-owner");
    const endpoint = await createEndpoint(f, owner);
    await deliver(f, endpoint, pingPayload(), { delivery: "timeout-1" });
    const { hub, state } = f.hubs.get(endpoint.id)!;
    const stale = new FakeSocket({
      endpointId: endpoint.id,
      authed: false,
      at: Date.now() - 60_000,
    });
    state.sockets.push(stale);
    await hub.alarm();
    expect(stale.closed).toEqual({ code: 4008, reason: "auth timeout" });
  });

  it("keeps an alarm armed for an overdue unauthenticated socket", async () => {
    const f = await fixture();
    const owner = await addAccount(f, "overdue-owner");
    const endpoint = await createEndpoint(f, owner);
    await deliver(f, endpoint, pingPayload(), { delivery: "overdue-1" });
    const { hub, state } = f.hubs.get(endpoint.id)!;
    state.sockets.push(
      new FakeSocket({ endpointId: endpoint.id, authed: false, at: Date.now() - 60_000 }),
    );
    state.alarms.length = 0;
    await (hub as any).scheduleNextAlarm();
    expect(state.alarms.length).toBe(1);
    expect(state.alarms[0]!).toBeLessThanOrEqual(Date.now() + 5);
  });

  it("merges partial filter edits and rejects oversized filter lists", async () => {
    const f = await fixture();
    const token = await addAccount(f, "filters");
    const endpoint = await createEndpoint(f, token, "github", {
      filters: { kinds: ["pr"], actions: ["opened"] },
    });
    const edit = async (filters: unknown) =>
      apiRequest(f, token, `/${endpoint.id}`, "PATCH", { filters });

    let res = await edit({ actions: ["closed"] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).filters).toMatchObject({
      kinds: ["pr"],
      actions: ["closed"],
    });
    res = await edit({ kinds: ["review"] });
    expect(((await res.json()) as any).filters).toMatchObject({
      kinds: ["review"],
      actions: ["closed"],
    });
    res = await edit({ actions: [] });
    const cleared = ((await res.json()) as any).filters;
    expect(cleared.kinds).toEqual(["review"]);
    expect(cleared.actions).toBeUndefined();

    const tooMany = Array.from({ length: 51 }, (_, i) => `k${i}`);
    expect((await edit({ kinds: tooMany })).status).toBe(400);
    expect((await edit({ kinds: ["x".repeat(201)] })).status).toBe(400);
    const create = await apiRequest(f, token, "", "POST", {
      kind: "custom",
      filters: { kinds: tooMany },
    });
    expect(create.status).toBe(400);
  });

  it("rejects an event whose escaped size exceeds the row budget before reserving quota", async () => {
    const f = await fixture();
    const token = await addAccount(f, "oversize");
    const endpoint = await createEndpoint(f, token, "custom");
    // ~1 MiB of backslashes doubles when embedded as a JSON string.
    const response = await deliver(f, endpoint, JSON.stringify("\\".repeat(500_000)), {
      delivery: "oversize-1",
    });
    expect(response.status).toBe(413);
    const usage = f.db.query("SELECT COUNT(*) AS count FROM webhook_daily_usage").get() as {
      count: number;
    };
    expect(usage.count).toBe(0);
    expect(f.hubs.get(endpoint.id)!.db.query("SELECT COUNT(*) AS count FROM events").get()).toEqual(
      { count: 0 },
    );
  });

  it("closes with 4003 instead of truncating an oversized subscription filter", async () => {
    const f = await fixture();
    const owner = await addAccount(f, "filter-owner");
    const endpoint = await createEndpoint(f, owner);
    await deliver(f, endpoint, pingPayload(), { delivery: "filter-1" });
    const { hub, state } = f.hubs.get(endpoint.id)!;
    const socket = new FakeSocket({ endpointId: endpoint.id, authed: false, at: Date.now() });
    state.sockets.push(socket);
    const repos = Array.from({ length: 51 }, (_, i) => `o/r${i}`);
    await hub.webSocketMessage(socket as never, JSON.stringify({ auth: owner, repos }));
    expect(socket.closed?.code).toBe(4003);
  });

  it("indexes event timestamps for retention cleanup", async () => {
    const f = await fixture();
    const token = await addAccount(f, "indexed");
    const endpoint = await createEndpoint(f, token);
    await deliver(f, endpoint, pingPayload(), { delivery: "index-1" });
    const row = f.hubs
      .get(endpoint.id)!
      .db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'events_at_idx'")
      .get();
    expect(row).toEqual({ name: "events_at_idx" });
  });

  it("rejects fractional log limits and malformed custom JSON without consuming quota", async () => {
    const f = await fixture();
    const token = await addAccount(f, "strict-input");
    const endpoint = await createEndpoint(f, token, "custom");
    for (const query of ["limit=1.5", "since=0.5", "before=2.5", "limit=0", "limit=abc"])
      expect((await apiRequest(f, token, `/${endpoint.id}/log?${query}`)).status).toBe(400);
    expect((await apiRequest(f, token, `/${endpoint.id}/log?limit=2`)).status).toBe(200);

    const usage = () =>
      f.db.query("SELECT COUNT(*) AS count FROM webhook_daily_usage").get() as { count: number };
    const bad = await deliver(f, endpoint, "{not json", { delivery: "bad-json" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "invalid JSON body" });
    expect(usage().count).toBe(0);

    for (const [i, body] of ["null", "true", "123", '"hi"', "[]", "{}"].entries())
      expect((await deliver(f, endpoint, body, { delivery: `valid-${i}` })).status).toBe(202);
  });

  it("keeps DELETE retryable when closing the hub failed, and reports the failure", async () => {
    const f = await fixture();
    const token = await addAccount(f, "delete-retry");
    const endpoint = await createEndpoint(f, token);
    await deliver(f, endpoint, pingPayload(), { delivery: "del-1" });
    const realGet = f.env.WEBHOOK_HUB.get.bind(f.env.WEBHOOK_HUB);
    let failClose = true;
    (f.env as any).WEBHOOK_HUB = {
      idFromName: (id: string) => id,
      get: (id: string) => ({
        fetch: (input: RequestInfo | URL, init?: RequestInit) =>
          failClose && String(input).endsWith("/_close")
            ? Promise.reject(new Error("hub unavailable"))
            : (realGet(id as never) as any).fetch(input, init),
      }),
    };
    expect((await apiRequest(f, token, `/${endpoint.id}`, "DELETE")).status).toBe(502);
    const stamp = f.db
      .query("SELECT deleted_at FROM webhook_endpoint WHERE id = ?")
      .get(endpoint.id);
    expect(stamp).toMatchObject({ deleted_at: expect.any(Number) });
    // The tombstone is still owned, so the retry reaches the hub and succeeds.
    failClose = false;
    expect((await apiRequest(f, token, `/${endpoint.id}`, "DELETE")).status).toBe(204);
    expect(
      f.db.query("SELECT deleted_at FROM webhook_endpoint WHERE id = ?").get(endpoint.id),
    ).toEqual(stamp);
    // Another account still sees nothing.
    const other = await addAccount(f, "delete-other");
    expect((await apiRequest(f, other, `/${endpoint.id}`, "DELETE")).status).toBe(404);
  });

  it("tolerates a custom body whose action has no usable toString", async () => {
    const f = await fixture();
    const token = await addAccount(f, "action-shape");
    const endpoint = await createEndpoint(f, token, "custom");
    const res = await deliver(f, endpoint, '{"action":{"toString":null}}', { delivery: "act-1" });
    expect(res.status).toBe(202);
    const row = f.hubs
      .get(endpoint.id)!
      .db.query("SELECT body FROM events WHERE delivery = 'act-1'")
      .get() as { body: string };
    expect(JSON.parse(row.body).action).toBe("received");
  });

  it("never restarts a hub sequence and never reuses a deleted endpoint id", async () => {
    const f = await fixture();
    const token = await addAccount(f, "sequence");
    const endpoint = await createEndpoint(f, token);
    await deliver(f, endpoint, pingPayload(), { delivery: "seq-1" });
    const entry = f.hubs.get(endpoint.id)!;
    entry.db.run("DELETE FROM events");
    await deliver(f, endpoint, pingPayload(), { delivery: "seq-2" });
    expect(entry.hub.replay(0, true).events.map((row) => row.seq)).toEqual([2]);
    expect(entry.hub.replay(0, true).hello.first).toBe(2);
    expect((await apiRequest(f, token, `/${endpoint.id}`, "DELETE")).status).toBe(204);
    const replacement = await createEndpoint(f, token);
    expect(replacement.id).not.toBe(endpoint.id);
    expect(
      f.db.query("SELECT deleted_at FROM webhook_endpoint WHERE id = ?").get(endpoint.id),
    ).toMatchObject({ deleted_at: expect.any(Number) });
  });

  it("suppresses duplicate GitHub Actions check_suite and keeps workflow_run", async () => {
    const f = await fixture();
    const token = await addAccount(f, "actions");
    const endpoint = await createEndpoint(f, token, "github", { repo: "synthetic/repo" });
    const common = {
      action: "completed",
      repository: { full_name: "synthetic/repo", private: true },
      sender: { login: "github-actions[bot]" },
    };
    const suite = {
      ...common,
      check_suite: {
        app: { slug: "github-actions", name: "GitHub Actions" },
        conclusion: "success",
        head_branch: "main",
        head_sha: "abc",
        pull_requests: [],
      },
    };
    expect(isDuplicateActionsCheck("check_suite", suite)).toBe(true);
    const ignored = await deliver(f, endpoint, suite, {
      event: "check_suite",
      delivery: "actions-suite",
    });
    expect(ignored.status).toBe(202);
    expect(await ignored.json()).toEqual({ ignored: "duplicate GitHub Actions check_suite" });
    const run = await deliver(
      f,
      endpoint,
      {
        ...common,
        workflow_run: {
          name: "CI",
          conclusion: "success",
          head_branch: "main",
          head_sha: "abc",
          pull_requests: [],
          html_url: "https://example.test/run/1",
          actor: { login: "synthetic" },
          event: "push",
        },
      },
      { event: "workflow_run", delivery: "actions-run" },
    );
    expect(run.status).toBe(202);
    const log = await (await apiRequest(f, token, `/${endpoint.id}/log`)).json();
    expect(log.events).toHaveLength(1);
    expect(log.events[0].event).toMatchObject({
      kind: "check",
      source: "workflow_run",
      name: "CI",
    });
  });

  it("keeps a 50 KB custom body intact and accepts the previous secret during rotation grace", async () => {
    const f = await fixture();
    const token = await addAccount(f, "custom");
    const endpoint = await createEndpoint(f, token, "custom");
    const rotated = await apiRequest(f, token, `/${endpoint.id}/rotate`, "POST", {});
    const rotatedBody = (await rotated.json()) as { secret: string };
    const body = JSON.stringify({ action: "deploy", payload: "x".repeat(50 * 1024) });
    expect(
      (
        await deliver(f, endpoint, body, {
          secret: endpoint.secret,
          delivery: "old-secret",
        })
      ).status,
    ).toBe(202);
    expect(
      (
        await deliver(f, { ...endpoint, secret: rotatedBody.secret }, body, {
          delivery: "new-secret",
        })
      ).status,
    ).toBe(202);
    const log = await (await apiRequest(f, token, `/${endpoint.id}/log`)).json();
    expect(log.events).toHaveLength(2);
    expect(log.events[0].event.body).toBe(body);
  });
});
