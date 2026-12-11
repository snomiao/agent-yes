import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { storeAccountToken } from "./myAccount.ts";
import {
  cmdMy,
  streamOnce,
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
    expect(socket.closed).toEqual({ code: 1011, reason: "stream callback failed" });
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
    expect(socket.closed).toEqual({ code: 1011, reason: "stream callback failed" });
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
