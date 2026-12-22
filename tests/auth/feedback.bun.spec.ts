import { afterEach, beforeEach, expect, it } from "bun:test";
import worker, { type Env } from "../../lab/ui/cf/worker";
import { closeDatabases, fixture, ORIGIN } from "./mcpFixture";

const env = {
  SLACK_FEEDBACK_BOT_TOKEN: "test-secret",
  SLACK_FEEDBACK_CHANNEL: "test-target",
} as Env;
const original = globalThis.fetch;
const calls: Request[] = [];
let ip = 0;
beforeEach(() => {
  globalThis.fetch = (async (url, init) => {
    calls.push(new Request(url, init));
    return Response.json({ ok: true });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = original;
  calls.length = 0;
  closeDatabases();
});

function post(
  body = "hello",
  type = "text/plain",
  bindings = env,
  address = "192.0.2." + ++ip,
  origin = ORIGIN,
) {
  return worker.fetch(
    new Request(origin + "/api/feedback", {
      method: "POST",
      body,
      headers: {
        "Content-Type": type,
        "CF-Connecting-IP": address,
        "User-Agent": "private-agent",
        Cookie: "private-cookie",
        "X-Test": "private-header",
      },
    }),
    bindings,
  );
}

it("limits hosts and methods", async () => {
  expect((await post("hi", "text/plain", env, undefined, "https://s.agent-yes.com")).status).toBe(
    404,
  );
  let exposedPath = "";
  const exposedEnv = {
    ...env,
    EXPOSURES: {
      idFromName: () => "exp",
      get: () => ({
        fetch: async (req: Request) => {
          exposedPath = new URL(req.url).pathname;
          return new Response("exposed-app", { status: 201 });
        },
      }),
    },
  } as unknown as Env;
  const exposedRes = await post(
    "hi",
    "text/plain",
    exposedEnv,
    undefined,
    "https://x1234567.agent-yes.com",
  );
  expect(exposedRes.status).toBe(201);
  expect(exposedPath).toBe("/_visit/api/feedback");
  expect((await post("hi", "text/plain", env, undefined, "https://www.agent-yes.com")).status).toBe(
    308,
  );
  for (const origin of [ORIGIN, "http://localhost:8787", "http://127.0.0.1:8787"]) {
    const r = await worker.fetch(new Request(origin + "/api/feedback"), env);
    expect(r.status).toBe(405);
    expect(r.headers.get("Allow")).toBe("POST");
  }
  expect(calls).toHaveLength(0);
});

it("sends only escaped feedback and explicitly selected fields", async () => {
  const r = await post(
    JSON.stringify({
      message: "  <!here> & <!channel> <!everyone> <https://example.org|fake>  ",
      category: "bug",
      version: "1\n.0",
      os: "<os>\0",
      unknown: "private",
    }),
    "application/json; charset=utf-8",
  );
  expect(r.status).toBe(200);
  expect(r.headers.get("Cache-Control")).toBe("no-store");
  expect(await r.json()).toEqual({ ok: true });
  const request = calls[0]!;
  expect(request.url).toBe("https://slack.com/api/chat.postMessage");
  expect(request.method).toBe("POST");
  expect(Object.fromEntries(request.headers)).toEqual({
    authorization: "Bearer test-secret",
    "content-type": "application/json; charset=utf-8",
  });
  expect(await request.json()).toEqual({
    channel: "test-target",
    mrkdwn: false,
    parse: "none",
    unfurl_links: false,
    unfurl_media: false,
    text: "Anonymous feedback · bug · 1.0 · &lt;os&gt;\n&lt;!here&gt; &amp; &lt;!channel&gt; &lt;!everyone&gt; &lt;https://example.org|fake&gt;",
  });
});

it("checks byte and Unicode character boundaries", async () => {
  const body = " ".repeat(384) + "😀".repeat(4000);
  expect((await post(body)).status).toBe(200);
  expect((await post(body + " ")).status).toBe(413);
  expect((await post("x".repeat(4001))).status).toBe(413);
  expect((await post("  ")).status).toBe(400);
  expect((await post("hello", "text/html")).status).toBe(415);
  expect(calls).toHaveLength(1);
});

it("rejects malformed input and invalid fields", async () => {
  for (const body of [
    "{",
    "null",
    "{}",
    ...[
      { message: 1 },
      { category: "bad" },
      { os: [] },
      { version: null },
      { version: "a".repeat(65) },
      { os: "b".repeat(33) },
    ].map((fields) => JSON.stringify({ message: "hi", ...fields })),
  ]) {
    expect((await post(body, "application/json")).status).toBe(400);
  }
  expect(calls).toHaveLength(0);
});

it("requires both secrets", async () => {
  for (const key of Object.keys(env)) {
    const r = await post("hi", "text/plain", { ...env, [key]: undefined });
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ ok: false, error: "Feedback endpoint is not configured" });
  }
  expect(calls).toHaveLength(0);
});

it("hides upstream errors", async () => {
  for (const response of [
    new Response("test-secret"),
    Response.json({ ok: true }, { status: 500 }),
    Response.json({ ok: false, error: "test-target" }),
    Response.json({ ok: 1 }),
    null,
  ]) {
    globalThis.fetch = (async () => {
      if (!response) throw Error("test-secret");
      return response;
    }) as typeof fetch;
    const r = await post();
    expect(r.status).toBe(502);
    expect(await r.json()).toEqual({ ok: false, error: "Feedback delivery failed" });
  }
});

for (const mode of ["database", "absent", "missing table"]) {
  it("limits ten requests per IPv6 prefix with " + mode, async () => {
    const f = await fixture();
    if (mode === "missing table") f.db.exec("DROP TABLE mcp_rate_limit");
    const bindings = { ...env, AUTH_DB: mode === "absent" ? undefined : f.env.AUTH_DB };
    const prefix = ++ip;
    const send = (address: string) => post("hi", "text/plain", bindings, address);
    for (let i = 0; i < 10; i++) expect((await send(`2001:db8:${prefix}::${i}`)).status).toBe(200);
    const r = await send(`2001:0db8:${prefix}:0:0:0:0:ffff`);
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(calls).toHaveLength(10);
    if (mode === "database") {
      expect(f.db.query("SELECT key FROM mcp_rate_limit").get()).toEqual({
        key: expect.stringMatching(/^feedback:[\w-]{43}$/),
      });
      f.db.exec("UPDATE mcp_rate_limit SET windowStart=0");
      expect((await send(`2001:db8:${prefix}::1`)).status).toBe(200);
    }
    expect((await send("198.51.100.1")).status).toBe(200);
  });
}
