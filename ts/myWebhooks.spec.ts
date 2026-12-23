import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { storeAccountToken } from "./myAccount.ts";
import {
  canonicalRouteTarget,
  cmdMy,
  routeTargetMatches,
  settleSend,
  writeStdout,
  trackDelivery,
  superviseStream,
  streamOnce,
  writeSubscribeRow,
  type Endpoint,
  type MyWebhooksDeps,
  type StreamOptions,
} from "./myWebhooks.ts";

const endpoint: Endpoint = {
  id: "wh_synthetic1234567890",
  kind: "custom",
  name: "Synthetic deploy hook",
  repo: "synthetic/repo",
  filters: {},
  baseUrl: "https://example.test/api/webhook/wh_synthetic1234567890",
  url: "https://example.test/api/webhook/wh_synthetic1234567890/custom",
  streamUrl: "wss://example.test/api/webhook/wh_synthetic1234567890/github/stream",
  eventsToday: 0,
  retentionDays: 7,
  createdAt: 1,
  updatedAt: 1,
};

const envKeys = ["AGENT_YES_HOME", "AGENT_YES_TOKEN", "AGENT_YES_API_URL"] as const;
let savedEnv: Partial<Record<(typeof envKeys)[number], string>>;
let testHome: string;

beforeEach(async () => {
  savedEnv = Object.fromEntries(
    envKeys.flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]!]])),
  );
  testHome = await mkdtemp(path.join(tmpdir(), "ay-my-webhooks-"));
  process.env.AGENT_YES_HOME = testHome;
  process.env.AGENT_YES_TOKEN = "ayt_synthetic_cli_token";
  process.env.AGENT_YES_API_URL = "https://example.test";
});

afterEach(async () => {
  for (const key of envKeys) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.restoreAllMocks();
  await rm(testHome, { recursive: true, force: true });
});

function deps(overrides: Partial<MyWebhooksDeps> = {}): MyWebhooksDeps {
  return {
    send: async () => 0,
    restart: async () => 0,
    listRecords: async () => [],
    ...overrides,
  };
}

function captureStdout(): { text: () => string } {
  let output = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    output += String(chunk);
    return true;
  });
  return { text: () => output };
}

describe("ay my webhooks", () => {
  it("requires an account token and never attempts anonymous access", async () => {
    delete process.env.AGENT_YES_TOKEN;
    let fetched = false;
    await expect(
      cmdMy(
        ["webhooks"],
        deps({
          fetch: (async () => {
            fetched = true;
            return Response.json({});
          }) as unknown as typeof fetch,
        }),
      ),
    ).rejects.toThrow(/sign in required.*ay my login/i);
    expect(fetched).toBe(false);
  });

  it("uses the securely stored account token when the environment override is absent", async () => {
    delete process.env.AGENT_YES_TOKEN;
    await storeAccountToken("ayt_synthetic_stored_webhook_token");
    captureStdout();
    let request: Request | undefined;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      request = new Request(input, init);
      return Response.json({
        endpoints: [],
        usage: {
          endpoints: 0,
          eventsToday: 0,
          limits: { maxEndpoints: 5, maxEventsPerDay: 1_000, retentionDays: 7 },
        },
        experimental: true,
        billing: false,
      });
    }) as typeof fetch;

    expect(await cmdMy(["webhooks"], deps({ fetch: fetchImpl }))).toBe(0);
    expect(request?.headers.get("authorization")).toBe("Bearer ayt_synthetic_stored_webhook_token");
  });

  it("does not send a stored token after the API origin changes", async () => {
    delete process.env.AGENT_YES_TOKEN;
    process.env.AGENT_YES_API_URL = "https://first.example.test";
    await storeAccountToken("ayt_synthetic_origin_bound_token");
    process.env.AGENT_YES_API_URL = "https://second.example.test";
    let fetched = false;

    await expect(
      cmdMy(
        ["webhooks"],
        deps({
          fetch: (async () => {
            fetched = true;
            return Response.json({});
          }) as unknown as typeof fetch,
        }),
      ),
    ).rejects.toThrow(/stored account token belongs to .*refusing to send it/i);
    expect(fetched).toBe(false);
  });

  it("supports the singular alias and prints the exact custom HMAC format", async () => {
    const stdout = captureStdout();
    let request: Request | undefined;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      request = new Request(input, init);
      return Response.json(
        {
          ...endpoint,
          filters: { actions: ["deploy"] },
          secret: "whsec_synthetic-once-only",
          secretShownOnce: true,
        },
        { status: 201 },
      );
    }) as typeof fetch;

    expect(
      await cmdMy(
        [
          "webhook",
          "new",
          "custom",
          "--name",
          "Synthetic deploy hook",
          "--repo",
          "synthetic/repo",
          "--action",
          "deploy",
        ],
        deps({ fetch: fetchImpl }),
      ),
    ).toBe(0);

    expect(request?.url).toBe("https://example.test/api/webhooks");
    expect(request?.headers.get("authorization")).toBe("Bearer ayt_synthetic_cli_token");
    expect(await request?.json()).toMatchObject({
      kind: "custom",
      name: "Synthetic deploy hook",
      repo: "synthetic/repo",
      filters: { actions: ["deploy"] },
    });
    expect(stdout.text()).toContain("X-Signature-256: sha256=<64 lowercase hex>");
    expect(stdout.text()).toContain("Filters apply before storage");
  });

  it("documents every account webhook operation without requiring a token for help", async () => {
    const stdout = captureStdout();
    delete process.env.AGENT_YES_TOKEN;
    expect(await cmdMy(["webhook", "--help"], deps())).toBe(0);
    expect(stdout.text()).toContain("webhooks [ls]");
    for (const command of [
      "new",
      "show",
      "edit",
      "rotate",
      "rm",
      "subscribe",
      "route",
      "inbox",
      "show-event",
      "test",
      "log",
    ])
      expect(stdout.text()).toContain(`webhooks ${command}`);
  });

  it("dispatches CRUD, test, and log requests with bearer auth outside the URL", async () => {
    captureStdout();
    const calls: Request[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      calls.push(request);
      const url = new URL(request.url);
      if (request.method === "DELETE") return new Response(null, { status: 204 });
      if (url.pathname.endsWith("/rotate"))
        return Response.json({
          id: endpoint.id,
          secret: "whsec_synthetic-rotated",
          previousSecretValidUntil: 2_000,
        });
      if (url.pathname.endsWith("/test")) return Response.json({ stored: true, seq: 1 });
      if (url.pathname.endsWith("/log")) return Response.json({ events: [], first: 0, last: 0 });
      if (request.method === "PATCH") return Response.json({ updated: true, id: endpoint.id });
      if (url.pathname.endsWith(`/${endpoint.id}`)) return Response.json(endpoint);
      return Response.json({
        endpoints: [endpoint],
        usage: {
          endpoints: 1,
          eventsToday: 0,
          limits: { maxEndpoints: 5, maxEventsPerDay: 1_000, retentionDays: 7 },
        },
        experimental: true,
        billing: false,
      });
    }) as unknown as typeof fetch;
    const d = deps({ fetch: fetchImpl });

    expect(await cmdMy(["webhooks"], d)).toBe(0);
    expect(await cmdMy(["webhooks", "show", endpoint.id], d)).toBe(0);
    expect(await cmdMy(["webhooks", "edit", endpoint.id, "--name", "Updated"], d)).toBe(0);
    expect(await cmdMy(["webhooks", "rotate", endpoint.id], d)).toBe(0);
    expect(await cmdMy(["webhooks", "test", endpoint.id], d)).toBe(0);
    expect(await cmdMy(["webhooks", "log", endpoint.id], d)).toBe(0);
    expect(await cmdMy(["webhooks", "rm", endpoint.id], d)).toBe(0);

    expect(calls.map((request) => request.method)).toEqual([
      "GET",
      "GET",
      "PATCH",
      "POST",
      "POST",
      "GET",
      "DELETE",
    ]);
    for (const request of calls) {
      expect(request.headers.get("authorization")).toBe("Bearer ayt_synthetic_cli_token");
      expect(request.url).not.toContain("ayt_synthetic_cli_token");
    }
  });

  it("surfaces both structured and non-JSON account API failures", async () => {
    const structured = deps({
      fetch: (async () =>
        Response.json(
          { error: "synthetic account is forbidden" },
          { status: 403 },
        )) as typeof fetch,
    });
    await expect(cmdMy(["webhooks"], structured)).rejects.toThrow("synthetic account is forbidden");

    const nonJson = deps({
      fetch: (async () => new Response("synthetic outage", { status: 503 })) as typeof fetch,
    });
    await expect(cmdMy(["webhooks"], nonJson)).rejects.toThrow("request failed (503)");
  });

  it("rejects unknown commands and incomplete mutations before making a request", async () => {
    let fetched = false;
    const d = deps({
      fetch: (async () => {
        fetched = true;
        return Response.json({});
      }) as unknown as typeof fetch,
    });

    await expect(cmdMy(["devices"], d)).rejects.toThrow(/unknown account command/i);
    await expect(cmdMy(["webhooks", "frobnicate"], d)).rejects.toThrow(/unknown command/i);
    await expect(cmdMy(["webhooks", "new", "invalid"], d)).rejects.toThrow(/new <github\|custom>/i);
    await expect(cmdMy(["webhooks", "edit", endpoint.id], d)).rejects.toThrow(
      /no changes specified/i,
    );
    await expect(cmdMy(["webhooks", "show"], d)).rejects.toThrow(/webhook id is required/i);
    expect(fetched).toBe(false);
  });

  it("prints an empty endpoint list in both human and JSON modes", async () => {
    const output = {
      endpoints: [],
      usage: {
        endpoints: 0,
        eventsToday: 0,
        limits: { maxEndpoints: 5, maxEventsPerDay: 1_000, retentionDays: 7 },
      },
      experimental: true,
      billing: false,
    };
    const fetchImpl = (async () => Response.json(output)) as unknown as typeof fetch;

    const human = captureStdout();
    expect(await cmdMy(["webhooks"], deps({ fetch: fetchImpl }))).toBe(0);
    expect(human.text()).toContain("No webhook endpoints.");
    vi.restoreAllMocks();

    const json = captureStdout();
    expect(await cmdMy(["webhooks", "ls", "--json"], deps({ fetch: fetchImpl }))).toBe(0);
    expect(JSON.parse(json.text())).toEqual(output);
  });
});

type FakeListener = (event: Record<string, unknown>) => void;

class FakeWebSocket {
  readyState = 0;
  sent: string[] = [];
  closed: { code: number; reason: string } | null = null;
  private listeners = new Map<string, FakeListener[]>();

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const callback: FakeListener =
      typeof listener === "function"
        ? (listener as unknown as FakeListener)
        : (event) => listener.handleEvent(event as unknown as Event);
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), callback]);
  }

  send(value: string): void {
    this.sent.push(value);
  }

  open(): void {
    this.readyState = 1;
    this.emit("open", {});
  }

  message(data: unknown): void {
    this.emit("message", { data });
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closed = { code, reason };
    this.emit("close", { code, reason });
  }

  private emit(type: string, event: Record<string, unknown>): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function streamOptions(
  socket: FakeWebSocket,
  overrides: Partial<StreamOptions> = {},
): StreamOptions {
  return {
    endpoint,
    token: "ayt_synthetic_stream_token",
    since: 0,
    filters: { all: true },
    deps: deps({ webSocket: () => socket as unknown as WebSocket }),
    signal: new AbortController().signal,
    onEvent: async () => {},
    onCursor: async () => {},
    onGap: () => {},
    ...overrides,
  };
}

describe("gh-live-compatible stream client", () => {
  it("sends auth in the first frame, opts into all kinds, and follows hello.more", async () => {
    const socket = new FakeWebSocket();
    const seen: number[] = [];
    const resultPromise = streamOnce(
      streamOptions(socket, {
        filters: { all: true, notSenders: ["synthetic-bot"] },
        onEvent: async (seq) => {
          seen.push(seq);
        },
      }),
    );
    socket.open();
    socket.message(
      JSON.stringify({
        type: "event",
        seq: 2,
        event: { kind: "custom", action: "deploy", repo: "synthetic/repo" },
      }),
    );
    socket.message(JSON.stringify({ type: "hello", last: 7, first: 1, more: true }));

    await expect(resultPromise).resolves.toEqual({ since: 2, reconnect: true });
    expect(JSON.parse(socket.sent[0]!)).toEqual({
      auth: "ayt_synthetic_stream_token",
      since: 0,
      all: true,
      notSenders: ["synthetic-bot"],
    });
    expect(endpoint.streamUrl).not.toContain("ayt_synthetic_stream_token");
    expect(seen).toEqual([2]);
    expect(socket.closed).toEqual({ code: 1000, reason: "continue replay" });
  });

  it("advances the cursor to hello.next when a sparse page matched nothing (finding 3)", async () => {
    const socket = new FakeWebSocket();
    const cursors: number[] = [];
    const resultPromise = streamOnce(
      streamOptions(socket, {
        since: 0,
        onCursor: async (seq) => {
          cursors.push(seq);
        },
      }),
    );
    socket.open();
    socket.message(
      JSON.stringify({ type: "hello", last: 90_000, first: 1, more: true, next: 5_000 }),
    );
    await expect(resultPromise).resolves.toEqual({ since: 5_000, reconnect: true });
    expect(cursors).toEqual([5_000]);
    expect(socket.closed).toEqual({ code: 1000, reason: "continue replay" });
  });

  it("ignores a hello.next that is behind the cursor or beyond hello.last", async () => {
    const socket = new FakeWebSocket();
    const cursors: number[] = [];
    const resultPromise = streamOnce(
      streamOptions(socket, {
        since: 10,
        onCursor: async (seq) => {
          cursors.push(seq);
        },
      }),
    );
    socket.open();
    socket.message(JSON.stringify({ type: "hello", last: 20, first: 1, more: true, next: 99 }));
    await expect(resultPromise).resolves.toEqual({ since: 10, reconnect: true });
    expect(cursors).toEqual([]);
  });

  it("uses hello.first for gap detection and advances across filtered replay", async () => {
    const socket = new FakeWebSocket();
    const gaps: Array<[number, number]> = [];
    const cursors: number[] = [];
    const resultPromise = streamOnce(
      streamOptions(socket, {
        since: 1,
        onGap: (from, to) => gaps.push([from, to]),
        onCursor: async (seq) => {
          cursors.push(seq);
        },
      }),
    );
    socket.open();
    socket.message(JSON.stringify({ type: "hello", last: 9, first: 5, more: false }));
    socket.close(1000, "test complete");

    await expect(resultPromise).resolves.toEqual({ since: 9, reconnect: true });
    expect(gaps).toEqual([[2, 4]]);
    expect(cursors).toEqual([9]);
  });

  it("rejects and closes when an event callback fails", async () => {
    const socket = new FakeWebSocket();
    const failure = new Error("synthetic spool failure");
    const resultPromise = streamOnce(
      streamOptions(socket, {
        onEvent: async () => {
          throw failure;
        },
      }),
    );
    socket.open();
    socket.message(
      JSON.stringify({
        type: "event",
        seq: 2,
        event: { kind: "custom", action: "deploy", repo: "synthetic/repo" },
      }),
    );

    await expect(resultPromise).rejects.toBe(failure);
    expect(socket.closed).toEqual({ code: 4011, reason: "stream callback failed" });
  });

  it("rejects and closes without committing a cursor when its callback fails", async () => {
    const socket = new FakeWebSocket();
    const failure = new Error("synthetic cursor failure");
    const attempted: number[] = [];
    const resultPromise = streamOnce(
      streamOptions(socket, {
        onCursor: async (seq) => {
          attempted.push(seq);
          throw failure;
        },
      }),
    );
    socket.open();
    socket.message(JSON.stringify({ type: "hello", last: 9, first: 1, more: false }));

    await expect(resultPromise).rejects.toBe(failure);
    expect(attempted).toEqual([9]);
    expect(socket.closed).toEqual({ code: 4011, reason: "stream callback failed" });
  });

  it("resets a stale cursor and reports an account-token rejection", async () => {
    const resetSocket = new FakeWebSocket();
    let resets = 0;
    const resetPromise = streamOnce(
      streamOptions(resetSocket, {
        since: 9,
        onReset: async () => {
          resets += 1;
        },
      }),
    );
    resetSocket.open();
    resetSocket.message(JSON.stringify({ type: "hello", last: 2, first: 1, more: false }));

    await expect(resetPromise).resolves.toEqual({ since: 0, reconnect: true });
    expect(resets).toBe(1);
    expect(resetSocket.closed).toEqual({ code: 1000, reason: "sequence reset" });

    const rejectedSocket = new FakeWebSocket();
    const rejectedPromise = streamOnce(streamOptions(rejectedSocket));
    rejectedSocket.close(4001, "synthetic rejection");
    await expect(rejectedPromise).rejects.toThrow(/account token was rejected/i);
  });

  it("ignores non-event frames and stops an already-aborted stream", async () => {
    const socket = new FakeWebSocket();
    const resultPromise = streamOnce(streamOptions(socket));
    socket.open();
    socket.message(new Uint8Array([1, 2, 3]));
    socket.message("pong");
    socket.message("not JSON");
    socket.message(JSON.stringify({ type: "synthetic-unknown-frame" }));
    socket.close(1000, "test complete");
    await expect(resultPromise).resolves.toEqual({ since: 0, reconnect: true });

    const stoppedSocket = new FakeWebSocket();
    const controller = new AbortController();
    controller.abort();
    await expect(
      streamOnce(streamOptions(stoppedSocket, { signal: controller.signal })),
    ).resolves.toEqual({ since: 0, reconnect: false });
    expect(stoppedSocket.closed).toEqual({ code: 1000, reason: "stopped" });
  });
});

describe("settleSend", () => {
  let root: string;
  let saved: string | undefined;
  beforeEach(async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    root = await mkdtemp(path.join(tmpdir(), "ay-settle-"));
    saved = process.env.AGENT_YES_HOME;
    process.env.AGENT_YES_HOME = root;
  });
  afterEach(async () => {
    const { rm } = await import("node:fs/promises");
    if (saved === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = saved;
    await rm(root, { recursive: true, force: true });
  });

  async function prepared() {
    const { WebhookRouteStore } = await import("./webhookRouteStore.ts");
    const store = await WebhookRouteStore.open("route_0123456789abcdef");
    await store.spool("wh_e", 1, { kind: "custom", action: "received", body: "x" }, 1);
    const { batch } = await store.prepareDelivery("lane");
    await store.markDispatched(batch!);
    return { store, batch: batch! };
  }

  it("abandons an unreceipted batch after a failed send so it retries promptly", async () => {
    const { store, batch } = await prepared();
    await settleSend(store, batch, 1, 7);
    const retry = await store.prepareDelivery("lane");
    expect(retry.send).toBe(true);
  });

  it("keeps a queued (parked) batch in flight", async () => {
    const { store, batch } = await prepared();
    await settleSend(store, batch, 4, 7);
    const retry = await store.prepareDelivery("lane");
    expect(retry.send).toBe(false);
    expect(retry.batch?.batchId).toBe(batch.batchId);
  });
});

describe("trackDelivery", () => {
  it("logs a failing delivery instead of rejecting, and untracks it", async () => {
    const active = new Set<Promise<void>>();
    const logs: string[] = [];
    const run = trackDelivery(
      active,
      async () => {
        throw new Error("disk full");
      },
      (message) => logs.push(message),
    );
    expect(active.size).toBe(1);
    await expect(run).resolves.toBeUndefined();
    expect(logs).toEqual(["disk full"]);
    expect(active.size).toBe(0);
  });
});

describe("edit filters", () => {
  it("sends only the filter keys the user gave", async () => {
    const bodies: string[] = [];
    const fetchMock = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return new Response(JSON.stringify({ updated: true }), {
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    captureStdout();
    await cmdMy(["webhooks", "edit", "wh_synthetic1234567890", "--action", "opened"], {
      ...deps(),
      fetch: fetchMock,
    });
    await cmdMy(["webhooks", "edit", "wh_synthetic1234567890", "--kind", "pr"], {
      ...deps(),
      fetch: fetchMock,
    });
    expect(JSON.parse(bodies[0]!).filters).toEqual({ actions: ["opened"] });
    expect(JSON.parse(bodies[1]!).filters).toEqual({ kinds: ["pr"] });
  });
});

describe("superviseStream endpoint deletion", () => {
  it("stops only the deleted endpoint (close 4010) and leaves sibling streams running", async () => {
    const sockets: FakeWebSocket[] = [];
    const abort = new AbortController();
    const sleep = async () => {};
    const make = (id: string) => {
      const socket = new FakeWebSocket();
      sockets.push(socket);
      return superviseStream({
        ...streamOptions(socket, { endpoint: { ...endpoint, id } }),
        deps: deps({ webSocket: () => socket as unknown as WebSocket, sleep }),
        signal: abort.signal,
      });
    };
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let siblingDone = false;
    const deleted = make("wh_deleted00000000000");
    const sibling = make("wh_sibling00000000000").then(() => {
      siblingDone = true;
    });
    sockets[0]!.open();
    sockets[1]!.open();
    sockets[0]!.close(4010, "endpoint deleted");
    await expect(deleted).resolves.toBeUndefined();
    // The deleted endpoint never reconnects: still exactly one socket for it.
    expect(sockets.length).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(siblingDone).toBe(false);
    abort.abort();
    sockets[1]!.close(1000, "done");
    await sibling;
    expect(siblingDone).toBe(true);
  });
});

describe("superviseStream cursor after a callback failure", () => {
  it("reconnects from the last processed event, not from where the connection began", async () => {
    const sockets = [new FakeWebSocket(), new FakeWebSocket()];
    const abort = new AbortController();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const queue = [...sockets];
    const run = superviseStream({
      ...streamOptions(sockets[0]!, {
        onEvent: async (seq) => {
          if (seq === 3) throw new Error("synthetic callback failure");
        },
      }),
      deps: deps({
        webSocket: () => queue.shift() as unknown as WebSocket,
        sleep: async () => {},
      }),
      signal: abort.signal,
    });
    const ev = (seq: number) =>
      JSON.stringify({
        type: "event",
        seq,
        event: { kind: "custom", action: "deploy", repo: "synthetic/repo" },
      });
    sockets[0]!.open();
    sockets[0]!.message(ev(2));
    sockets[0]!.message(ev(3)); // the callback throws here, after seq 2 succeeded
    await new Promise((resolve) => setTimeout(resolve, 30));
    sockets[1]!.open();
    // The second connection resumes after seq 2 instead of replaying from 0.
    expect(JSON.parse(sockets[1]!.sent[0]!).since).toBe(2);
    abort.abort();
    sockets[1]!.close(1000, "done");
    await run;
  });
});

describe("subscribe stdout backpressure", () => {
  it("waits for drain when stdout is full", async () => {
    const { EventEmitter } = await import("node:events");
    const out = Object.assign(new EventEmitter(), { write: vi.fn(() => false) });
    let done = false;
    const pending = writeSubscribeRow(
      "wh_a",
      4,
      { kind: "custom", action: "deploy" },
      false,
      out as never,
    ).then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).toBe(false); // still waiting for drain
    out.emit("drain");
    await pending;
    expect(done).toBe(true);
    expect(out.write).toHaveBeenCalledWith("wh_a 4 custom.deploy \n");
  });
});

describe("stream liveness and deletion while offline", () => {
  it("reconnects when no hello arrives before the handshake deadline", async () => {
    const socket = new FakeWebSocket();
    const options = streamOptions(socket, {
      deps: deps({ webSocket: () => socket as unknown as WebSocket, handshakeMs: 20 }),
    });
    const pending = streamOnce(options);
    socket.open(); // opened, but the server never says hello
    await expect(pending).rejects.toThrow(/handshake timed out/);
    expect(socket.closed?.code).toBe(4013);
  });

  it("does not trip the handshake timeout while a slow event callback runs after hello", async () => {
    const socket = new FakeWebSocket();
    let finishSlow = () => {};
    const options = streamOptions(socket, {
      deps: deps({
        webSocket: () => socket as unknown as WebSocket,
        handshakeMs: 30,
        heartbeatMs: 5_000,
      }),
      onEvent: () => new Promise<void>((resolve) => (finishSlow = resolve)),
    });
    const pending = streamOnce(options);
    socket.open();
    // The server replays events first and says hello last: hello queues behind the slow callback.
    socket.message(
      JSON.stringify({ type: "event", seq: 1, event: { kind: "custom", action: "x" } }),
    );
    socket.message(JSON.stringify({ type: "hello", last: 1, first: 1, more: false }));
    // Well past the handshake deadline, the slow consumer is still working.
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(socket.closed).toBeNull();
    finishSlow();
    socket.close(1000, "done");
    await expect(pending).resolves.toMatchObject({ reconnect: true });
  });

  it("closes and reconnects when a ping gets no pong", async () => {
    const socket = new FakeWebSocket();
    const options = streamOptions(socket, {
      deps: deps({
        webSocket: () => socket as unknown as WebSocket,
        heartbeatMs: 15,
        handshakeMs: 5_000,
      }),
    });
    const pending = streamOnce(options);
    socket.open();
    socket.message(JSON.stringify({ type: "hello", last: 0, first: 0, more: false }));
    const outcome = await pending;
    expect(outcome.reconnect).toBe(true);
    expect(socket.sent).toContain("ping");
    expect(socket.closed?.code).toBe(4014);
  });

  it("stops reconnecting once the API reports the endpoint gone (404), siblings unaffected", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let sockets = 0;
    const gone = new Response(JSON.stringify({ error: "not found" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
    const run = superviseStream({
      ...streamOptions(new FakeWebSocket()),
      deps: deps({
        webSocket: () => {
          sockets++;
          const socket = new FakeWebSocket();
          queueMicrotask(() => socket.close(1006, "")); // handshake failed (HTTP 404)
          return socket as unknown as WebSocket;
        },
        fetch: (async () => gone.clone()) as unknown as typeof fetch,
        sleep: async () => {},
      }),
    });
    await expect(run).resolves.toBeUndefined();
    expect(sockets).toBe(1);
  });

  it("keeps retrying on transient API failures", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const abort = new AbortController();
    let sockets = 0;
    const run = superviseStream({
      ...streamOptions(new FakeWebSocket()),
      signal: abort.signal,
      deps: deps({
        webSocket: () => {
          sockets++;
          const socket = new FakeWebSocket();
          queueMicrotask(() => socket.close(1006, ""));
          if (sockets >= 3) abort.abort();
          return socket as unknown as WebSocket;
        },
        fetch: (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch,
        sleep: async () => {},
      }),
    });
    await run;
    expect(sockets).toBeGreaterThanOrEqual(3);
  });
});

describe("route targets, identity and drain", () => {
  let root: string;
  let saved: string | undefined;
  beforeEach(async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    root = await mkdtemp(path.join(tmpdir(), "ay-route-"));
    saved = process.env.AGENT_YES_HOME;
    process.env.AGENT_YES_HOME = root;
  });
  afterEach(async () => {
    const { rm } = await import("node:fs/promises");
    if (saved === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = saved;
    await rm(root, { recursive: true, force: true });
  });

  const sleepShort = () => new Promise((resolve) => setTimeout(resolve, 5));
  const record = (over: Record<string, unknown>) => ({
    pid: 1111,
    agent_id: "aaaaaaaaaaaa",
    cwd: "/repo/target",
    status: "running",
    started_at: 1,
    prompt: null,
    ...over,
  });

  /** Run `route` against one endpoint whose stream replays `frames` and then reports it deleted. */
  function runRoute(args: string[], d: Partial<MyWebhooksDeps>, frames: unknown[] = []) {
    const fetchImpl = (async () =>
      Response.json({ endpoints: [endpoint], usage: {} })) as unknown as typeof fetch;
    return cmdMy(
      ["webhooks", "route", "custom", ...args],
      deps({
        fetch: fetchImpl,
        sleep: sleepShort,
        webSocket: () => {
          const socket = new FakeWebSocket();
          setTimeout(() => {
            socket.open();
            for (const frame of frames) socket.message(JSON.stringify(frame));
            socket.close(4010, "endpoint deleted");
          }, 0);
          return socket as unknown as WebSocket;
        },
        ...d,
      }),
    );
  }
  const eventFrame = { type: "event", seq: 1, event: { kind: "custom", action: "deploy" } };

  it("drains an existing backlog after every matching endpoint was deleted, but fails with no backlog", async () => {
    captureStdout();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { webhookRouteId, WebhookRouteStore } = await import("./webhookRouteStore.ts");
    const { writeWebhookRouteReceipt, parseWebhookRouteReceipt } =
      await import("./webhookRouteReceipt.ts");
    const config = {
      selector: "custom",
      // The command canonicalizes `--to`, so the pre-computed route id must use the same form.
      target: path.resolve("/repo/target"),
      wake: false,
      apiUrl: "https://example.test",
      accountId: "acct_synthetic",
      filters: {},
    };
    const routeId = webhookRouteId(config);
    const noEndpoints = (async () =>
      Response.json({
        accountId: "acct_synthetic",
        endpoints: [],
        usage: {},
      })) as unknown as typeof fetch;
    const sent: string[][] = [];
    const run = () =>
      cmdMy(
        ["webhooks", "route", "custom", "--to", "/repo/target"],
        deps({
          fetch: noEndpoints,
          sleep: sleepShort,
          listRecords: async () => [record({})] as never,
          send: async (args) => {
            sent.push(args);
            await writeWebhookRouteReceipt(
              parseWebhookRouteReceipt(args[args.indexOf("--route-receipt") + 1]!),
            );
            return 0;
          },
        }),
      );

    // No spool at all: still the usual user error.
    await expect(run()).rejects.toThrow(/no owned webhook endpoint matched/);

    // A backlog spooled before the endpoint was deleted is drained on restart.
    const seeded = await WebhookRouteStore.open(routeId, { repair: true });
    await seeded.spool("wh_gone", 1, { kind: "custom", action: "deploy" });
    expect(await run()).toBe(0);
    expect(sent).toHaveLength(1);
    expect((await WebhookRouteStore.open(routeId)).pending()).toEqual([]);
  });

  it("routeTargetMatches uses exact cwd for paths and identity for lanes (finding 1)", () => {
    const target = record({});
    const mention = record({
      agent_id: "bbbbbbbbbbbb",
      cwd: "/repo/other",
      prompt: "see /repo/target",
    });
    expect(routeTargetMatches(target, "/repo/target")).toBe(true);
    expect(routeTargetMatches(mention, "/repo/target")).toBe(false);
    expect(routeTargetMatches(record({ cwd: "/repo/target-2" }), "/repo/target")).toBe(false);
    expect(routeTargetMatches(record({ cwd: "/x/lane-a" }), "lane-a")).toBe(true);
    expect(routeTargetMatches(record({ cwd: "/x/other", prompt: "lane-a" }), "lane-a")).toBe(false);
    expect(routeTargetMatches(record({ agent_id: "abc123def456" }), "abc123")).toBe(true);
    expect(routeTargetMatches(record({ pid: 4242 }), "4242")).toBe(true);
  });

  it("delivers to the agent whose cwd equals the target, not one whose prompt mentions it (finding 1)", async () => {
    captureStdout();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const sent: string[][] = [];
    const { writeWebhookRouteReceipt, parseWebhookRouteReceipt } =
      await import("./webhookRouteReceipt.ts");
    // A loose matcher: it returns the newer prompt-mention agent first, like the generic keyword search.
    const records = [
      record({
        pid: 2222,
        agent_id: "bbbbbbbbbbbb",
        cwd: "/repo/other",
        prompt: "see /repo/target",
        started_at: 2,
      }),
      record({}),
    ];
    await runRoute(
      ["--to", "/repo/target"],
      {
        listRecords: async () => records,
        send: async (args) => {
          sent.push(args);
          await writeWebhookRouteReceipt(
            parseWebhookRouteReceipt(args[args.indexOf("--route-receipt") + 1]!),
          );
          return 0;
        },
      },
      [eventFrame],
    );
    expect(sent.map((args) => args[0])).toEqual(["aaaaaaaaaaaa"]);
  });

  it("does not wake an unrelated exited agent that only mentions the target (finding 1)", async () => {
    captureStdout();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const restarts: string[][] = [];
    const exited = record({
      pid: 3333,
      agent_id: "cccccccccccc",
      cwd: "/repo/other",
      prompt: "/repo/target",
      status: "exited",
    });
    const done = runRoute(
      ["--to", "/repo/target", "--wake"],
      {
        listRecords: async () => [exited],
        restart: async (args) => {
          restarts.push(args);
          return 0;
        },
      },
      [eventFrame],
    );
    // The route keeps retrying the offline target; stop it after a short while.
    setTimeout(() => process.emit("SIGINT"), 150);
    await done;
    expect(restarts).toEqual([]);
  });

  it("canonicalizes path targets so --to . differs per directory (finding 2)", async () => {
    const alpha = path.resolve("/repo/alpha");
    expect(canonicalRouteTarget(".", alpha)).toBe(alpha);
    expect(canonicalRouteTarget("./sub", alpha)).toBe(path.join(alpha, "sub"));
    expect(canonicalRouteTarget("..", alpha)).toBe(path.resolve("/repo"));
    expect(canonicalRouteTarget("lane-a", alpha)).toBe("lane-a");
    const { homedir } = await import("node:os");
    expect(canonicalRouteTarget("~/x", alpha)).toBe(path.join(homedir(), "x"));

    const ids: string[] = [];
    for (const cwd of [alpha, path.resolve("/repo/beta")]) {
      vi.spyOn(process, "cwd").mockReturnValue(cwd);
      const stdout = captureStdout();
      await runRoute(["--to", "."], {});
      ids.push(/route (route_[0-9a-f]+):/u.exec(stdout.text())![1]!);
      vi.restoreAllMocks();
    }
    expect(new Set(ids).size).toBe(2);
    const { readFile } = await import("node:fs/promises");
    const meta = JSON.parse(
      await readFile(path.join(root, "webhooks", ids[0]!, "route.json"), "utf8"),
    );
    expect(meta.target).toBe(alpha);
  });

  it("keeps delivering spooled events after the last endpoint is deleted (finding 4)", async () => {
    captureStdout();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { writeWebhookRouteReceipt, parseWebhookRouteReceipt } =
      await import("./webhookRouteReceipt.ts");
    let lookups = 0;
    const sent: string[][] = [];
    await runRoute(
      ["--to", "/repo/target"],
      {
        // Offline for the first lookups: the single delivery attempt right after
        // spooling fails, and only the post-stream drain loop can finish the job.
        listRecords: async () => (++lookups < 3 ? [] : [record({})]),
        send: async (args) => {
          sent.push(args);
          await writeWebhookRouteReceipt(
            parseWebhookRouteReceipt(args[args.indexOf("--route-receipt") + 1]!),
          );
          return 0;
        },
      },
      [eventFrame],
    );
    expect(sent.length).toBe(1);
    expect(lookups).toBeGreaterThanOrEqual(3);
  });
});

describe("subscribe sibling failure", () => {
  it("aborts the other streams when one fails permanently with 401", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    captureStdout();
    const second = { ...endpoint, id: "wh_second1234567890", streamUrl: "wss://example.test/b" };
    const fetchImpl = (async () =>
      Response.json({ endpoints: [endpoint, second], usage: {} })) as unknown as typeof fetch;
    const sockets = new Map<string, FakeWebSocket>();
    const result = cmdMy(
      ["webhooks", "subscribe", "custom"],
      deps({
        fetch: fetchImpl,
        sleep: async () => {},
        webSocket: (url) => {
          const socket = new FakeWebSocket();
          sockets.set(url, socket);
          if (url === endpoint.streamUrl)
            setTimeout(() => {
              socket.open();
              socket.close(4001, "unauthorized");
            }, 0);
          else setTimeout(() => socket.open(), 0);
          return socket as unknown as WebSocket;
        },
      }),
    );
    await expect(result).rejects.toThrow(/rejected/);
    // The healthy sibling was closed by the abort, not left connected.
    expect(sockets.get(second.streamUrl)?.closed?.code).toBe(1000);
  });
});

describe("log argument validation", () => {
  it("rejects fractional --limit before any request", async () => {
    let calls = 0;
    const fetchMock = (async () => {
      calls++;
      return Response.json({ events: [] });
    }) as unknown as typeof fetch;
    await expect(
      cmdMy(["webhooks", "log", "wh_synthetic1234567890", "--limit", "1.5"], {
        ...deps(),
        fetch: fetchMock,
      }),
    ).rejects.toThrow(/--limit must be an integer/);
    expect(calls).toBe(0);
  });
});

describe("writeStdout backpressure", () => {
  it("waits for drain when write() reports a full buffer, and not otherwise", async () => {
    const { EventEmitter } = await import("node:events");
    const full = Object.assign(new EventEmitter(), { write: () => false });
    let done = false;
    const pending = writeStdout("x", full as never).then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(done).toBe(false);
    full.emit("drain");
    await pending;
    expect(done).toBe(true);

    const open = Object.assign(new EventEmitter(), { write: () => true });
    await expect(writeStdout("y", open as never)).resolves.toBeUndefined();
  });
});
