import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { awaitRelease, boundedRequest, DEFAULTS } from "../.github/scripts/await-npm-release.mjs";

// docker-release.yml builds the release image from the version on npm, so it
// first waits until npm serves that version (.github/scripts/await-npm-release.mjs).
// The wait has a budget. These specs hold it to the budget in the ways the
// review of #654 found the first version did not: a deadline looked at only
// after a failed query, and a single query that nothing cut short.

const script = path.resolve(".github/scripts/await-npm-release.mjs");
const TARBALL = "http://registry.test/toy/-/toy-1.2.3.tgz";

type Reply = { takes?: number; status?: number; body?: unknown; bytes?: number } | "hangs";

// A clock that only moves when the code under test waits, and a registry
// whose every answer takes a stated time. A request that takes longer than
// the limit it was given comes back empty at the limit, as a real one does.
function standIn(answer: (kind: "version" | "index" | "tarball", at: number, n: number) => Reply) {
  let clock = 0;
  const asked: { kind: string; at: number; timeoutMs: number; url: string }[] = [];
  const counts = { version: 0, index: 0, tarball: 0 };
  return {
    asked,
    kinds: () => asked.map((a) => a.kind),
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
    request: async (url: string, { timeoutMs }: { timeoutMs: number }) => {
      const kind = url.includes("/-/")
        ? "tarball"
        : url.includes("release-check=")
          ? "version"
          : "index";
      asked.push({ kind, at: clock, timeoutMs, url });
      if (!(timeoutMs > 0)) return null;
      const reply = answer(kind, clock, ++counts[kind]);
      const takes = reply === "hangs" ? Infinity : (reply.takes ?? 0);
      if (takes > timeoutMs) {
        clock += timeoutMs;
        return null;
      }
      clock += takes;
      return reply === "hangs"
        ? null
        : { status: reply.status ?? 200, body: reply.body, bytes: reply.bytes };
    },
  };
}

const listed = { status: 200, body: { version: "1.2.3", dist: { tarball: TARBALL } } };
const indexed = { status: 200, body: { versions: { "1.2.2": {}, "1.2.3": {} } } };
// One byte asked for, one byte come.
const served = { status: 206, bytes: 1 };
const missing = { status: 404, body: { error: "version not found" } };
// Listed from `listedAt`, in the package index from `indexedAt`, tarball from `servedAt` (ms).
const registry = (listedAt: number, indexedAt = listedAt, servedAt = indexedAt) =>
  standIn((kind, at) =>
    kind === "version"
      ? at >= listedAt
        ? listed
        : missing
      : kind === "index"
        ? at >= indexedAt
          ? indexed
          : { status: 200, body: { versions: { "1.2.2": {} } } }
        : at >= servedAt
          ? served
          : { status: 404 },
  );
const wait = async (stand: ReturnType<typeof standIn>, more: Record<string, unknown> = {}) => {
  const lines: string[] = [];
  const result = await awaitRelease({
    name: "toy",
    version: "1.2.3",
    registry: "http://registry.test",
    log: (line: string) => lines.push(line),
    request: stand.request,
    now: stand.now,
    sleep: stand.sleep,
    ...more,
  });
  return { ...result, lines };
};

describe("await-npm-release: when npm serves the version", () => {
  it("served already: three requests, no waiting", async () => {
    const npm = registry(0);
    expect(await wait(npm)).toEqual({
      ok: true,
      waitedMs: 0,
      stage: "served",
      listedMs: 0,
      servedMs: 0,
      lines: [],
    });
    expect(npm.kinds()).toEqual(["version", "index", "tarball"]);
    // The version is asked for with a query that differs from round to round.
    expect(npm.asked[0]!.url).toMatch(/^http:\/\/registry\.test\/toy\/1\.2\.3\?release-check=/);
    expect(npm.asked[1]!.url).toBe("http://registry.test/toy");
    expect(npm.asked[2]!.url).toBe(TARBALL);
  });

  it("listed after seven minutes, as agent-yes's releases are: waits, then the rest at once", async () => {
    const npm = registry(419_000);
    const result = await wait(npm);
    expect(result).toMatchObject({
      ok: true,
      waitedMs: 420_000,
      listedMs: 420_000,
      stage: "served",
    });
    expect(result.lines).toEqual(["toy@1.2.3: not listed after 0s"]);
    // 43 rounds, 10 s apart; the small document until it is listed, the other two once.
    expect(npm.kinds().filter((k) => k === "version")).toHaveLength(43);
    expect(npm.kinds().slice(-2)).toEqual(["index", "tarball"]);
  });

  it("the slowest listing measured, eleven minutes, is inside the budget", async () => {
    expect(await wait(registry(661_000))).toMatchObject({ ok: true, waitedMs: 670_000 });
  });

  it("listed is not served: waits for the tarball, and says so", async () => {
    // onenote-cli 0.2.1: listed, and its tarball still 404 more than three minutes later.
    const npm = registry(0, 0, 212_000);
    const result = await wait(npm);
    expect(result).toMatchObject({ ok: true, waitedMs: 220_000, listedMs: 0, stage: "served" });
    expect(result.lines).toEqual(["toy@1.2.3: tarball not served after 0s"]);
    // Once listed, the version's document is not asked for again.
    expect(npm.kinds().filter((k) => k === "version")).toHaveLength(1);
    expect(npm.kinds().filter((k) => k === "tarball")).toHaveLength(23);
  });

  it("listed, but not yet in the document installs resolve from: waits for that", async () => {
    const result = await wait(registry(0, 35_000));
    expect(result).toMatchObject({ ok: true, waitedMs: 40_000, listedMs: 0 });
    expect(result.lines).toEqual(["toy@1.2.3: not in the package index after 0s"]);
  });

  it("a tarball answer that brought no byte is not the tarball served", async () => {
    for (const empty of [{ status: 206, bytes: 0 }, { status: 200, bytes: 0 }, { status: 206 }]) {
      const npm = standIn((kind) =>
        kind === "version" ? listed : kind === "index" ? indexed : empty,
      );
      expect(await wait(npm, { budgetMs: 30_000 })).toMatchObject({
        ok: false,
        stage: "tarball not served",
        listedMs: 0,
      });
      // And the tarball was asked for by its first byte, each time.
      expect(npm.kinds().filter((k) => k === "tarball")).toHaveLength(3);
    }
    // A registry that knows no ranges sends the file with 200: served.
    const whole = standIn((kind) =>
      kind === "version" ? listed : kind === "index" ? indexed : { status: 200, bytes: 16_384 },
    );
    expect(await wait(whole)).toMatchObject({ ok: true, stage: "served" });
  });

  it("an answer for another version, or without a tarball, is not this version listed", async () => {
    const other = standIn((kind) =>
      kind === "version"
        ? { status: 200, body: { version: "1.2.2", dist: { tarball: TARBALL } } }
        : served,
    );
    expect(await wait(other, { budgetMs: 30_000 })).toMatchObject({
      ok: false,
      stage: "not listed",
    });
    const bare = standIn((kind) =>
      kind === "version" ? { status: 200, body: { version: "1.2.3" } } : served,
    );
    expect(await wait(bare, { budgetMs: 30_000 })).toMatchObject({
      ok: false,
      stage: "not listed",
    });
  });
});

describe("await-npm-release: the budget holds", () => {
  it("never served: ends at the budget, to the millisecond, and says how far it got", async () => {
    const npm = registry(Infinity);
    const result = await wait(npm);
    expect(result).toMatchObject({
      ok: false,
      waitedMs: DEFAULTS.budgetMs,
      stage: "not listed",
      servedMs: null,
    });
    expect(DEFAULTS.budgetMs).toBe(30 * 60 * 1000);
    expect(npm.kinds()).toHaveLength(180);
    const stuck = await wait(registry(0, 0, Infinity));
    expect(stuck).toMatchObject({
      ok: false,
      waitedMs: DEFAULTS.budgetMs,
      stage: "tarball not served",
      listedMs: 0,
    });
  });

  // The review's first control: `npm() { SECONDS=1810; return 0; }`. A query
  // that comes back good, but after the deadline.
  it("slow success: a good answer after the deadline does not count", async () => {
    const npm = standIn((kind) => (kind === "version" ? { ...listed, takes: 1_810_000 } : served));
    const result = await wait(npm);
    expect(result).toMatchObject({ ok: false, waitedMs: DEFAULTS.budgetMs, stage: "not listed" });
    // And with one that fits its own limit but lands on the deadline exactly.
    const edge = standIn((kind, _at, n) =>
      kind === "version" ? (n === 1 ? missing : { ...listed, takes: 5_000 }) : served,
    );
    expect(await wait(edge, { budgetMs: 15_000 })).toMatchObject({
      ok: false,
      waitedMs: 15_000,
      stage: "not listed",
    });
    const late = standIn((kind) =>
      kind === "tarball" ? { ...served, takes: 15_000 } : kind === "version" ? listed : indexed,
    );
    expect(await wait(late, { budgetMs: 15_000 })).toMatchObject({
      ok: false,
      waitedMs: 15_000,
      stage: "tarball not served",
    });
  });

  // The review's second control: a query that takes three seconds to fail,
  // with one second to go, used to make the step take three.
  it("slow failure: a query cannot take the step past its budget", async () => {
    const npm = standIn(() => ({ ...missing, takes: 3_000 }));
    const result = await wait(npm, { budgetMs: 1_000 });
    expect(result).toMatchObject({ ok: false, waitedMs: 1_000 });
    expect(npm.asked).toHaveLength(1);
    expect(npm.asked[0]!.timeoutMs).toBe(1_000);
  });

  it("a hanging query ends with its own limit, and the step goes on to ask again", async () => {
    // The first request never answers; the registry is fine afterwards.
    const npm = standIn((kind, _at, n) =>
      kind === "version" ? (n === 1 ? "hangs" : listed) : kind === "index" ? indexed : served,
    );
    const result = await wait(npm);
    expect(result).toMatchObject({ ok: true, waitedMs: 25_000, listedMs: 25_000 });
    expect(npm.asked[0]!.timeoutMs).toBe(DEFAULTS.requestMs);
  });

  it("a registry that never answers anything: the budget, not a second more", async () => {
    const npm = standIn(() => "hangs");
    const result = await wait(npm);
    expect(result).toMatchObject({ ok: false, waitedMs: DEFAULTS.budgetMs, stage: "not listed" });
    // Every request was given a limit, none above 15 s, none above the time left.
    expect(npm.asked.every((a) => a.timeoutMs > 0 && a.timeoutMs <= DEFAULTS.requestMs)).toBe(true);
    expect(npm.asked.every((a) => a.timeoutMs <= DEFAULTS.budgetMs - a.at)).toBe(true);
    // 15 s hanging and 10 s pause per round: 72 rounds in 30 minutes.
    expect(npm.asked).toHaveLength(72);
  });

  it("the last request and the last pause are cut to what is left", async () => {
    const npm = standIn(() => "hangs");
    const sleeps: number[] = [];
    const result = await wait(npm, {
      budgetMs: 42_000,
      sleep: async (ms: number) => (sleeps.push(ms), npm.sleep(ms)),
    });
    expect(result).toMatchObject({ ok: false, waitedMs: 42_000 });
    // 15 s + 10 s, then 15 s and only 2 s of pause left.
    expect(npm.asked.map((a) => a.timeoutMs)).toEqual([15_000, 15_000]);
    expect(sleeps).toEqual([10_000, 2_000]);
    const short = standIn(() => "hangs");
    await wait(short, { budgetMs: 31_000 });
    // 15 s + 10 s, then a request with the 6 s that remain.
    expect(short.asked.map((a) => a.timeoutMs)).toEqual([15_000, 6_000]);
  });

  it("nothing is asked once the time is up", async () => {
    const npm = registry(0);
    expect(await wait(npm, { budgetMs: 0 })).toMatchObject({
      ok: false,
      waitedMs: 0,
      stage: "not listed",
    });
    expect(npm.asked).toHaveLength(0);
  });
});

// The real request and the real script, against a server on this machine.
// Times are real here, so the limits are short and the bounds loose.
async function withServer(handler: http.RequestListener, body: (url: string) => Promise<void>) {
  const sockets = new Set<import("node:net").Socket>();
  const server = http.createServer(handler);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await body(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    // Some of these servers never answer: let go of what is still open.
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

describe("await-npm-release: a real request has a real limit", () => {
  it("a server that never answers costs the limit, not more", async () => {
    await withServer(
      () => {},
      async (url) => {
        const started = Date.now();
        expect(await boundedRequest(`${url}/toy`, { timeoutMs: 300, json: true })).toBeNull();
        const took = Date.now() - started;
        expect(took).toBeGreaterThanOrEqual(250);
        expect(took).toBeLessThan(3_000);
      },
    );
  });

  it("a body that stops half way costs the limit too", async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"version":');
      },
      async (url) => {
        const started = Date.now();
        expect(await boundedRequest(`${url}/toy/1.2.3`, { timeoutMs: 300, json: true })).toBeNull();
        expect(Date.now() - started).toBeLessThan(3_000);
      },
    );
  });

  it("no limit left, no request", async () => {
    let asked = 0;
    await withServer(
      (_req, res) => {
        asked++;
        res.end("{}");
      },
      async (url) => {
        expect(await boundedRequest(`${url}/toy`, { timeoutMs: 0, json: true })).toBeNull();
        expect(await boundedRequest(`${url}/toy`, { timeoutMs: -5, json: true })).toBeNull();
        expect(asked).toBe(0);
      },
    );
  });

  it("an answer in time comes back with its status, and its JSON when asked for", async () => {
    await withServer(
      (req, res) => {
        if (req.url === "/toy/-/toy-1.2.3.tgz") {
          res.writeHead(req.headers.range === "bytes=0-0" ? 206 : 200);
          res.end("x");
        } else if (req.url === "/broken") {
          res.writeHead(200);
          res.end("<html>");
        } else {
          res.writeHead(404, { "content-type": "application/json" });
          res.end('{"error":"not found"}');
        }
      },
      async (url) => {
        expect(
          await boundedRequest(`${url}/toy/-/toy-1.2.3.tgz`, {
            timeoutMs: 5_000,
            headers: { range: "bytes=0-0" },
          }),
        ).toEqual({
          status: 206,
        });
        expect(await boundedRequest(`${url}/toy/9.9.9`, { timeoutMs: 5_000, json: true })).toEqual({
          status: 404,
          body: { error: "not found" },
        });
        expect(await boundedRequest(`${url}/broken`, { timeoutMs: 5_000, json: true })).toEqual({
          status: 200,
          body: undefined,
        });
      },
    );
  });
});

function run(args: string[], env: Record<string, string>) {
  return new Promise<{ code: number | null; out: string; err: string; took: number }>((resolve) => {
    const started = Date.now();
    const child = spawn("node", [script, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("exit", (code) => resolve({ code, out, err, took: Date.now() - started }));
  });
}

// The review of the first version of this script: headers of 206 with
// `Content-Length: 1` and no byte behind them were taken for the tarball. A
// download would have stalled the same way.
describe("await-npm-release: the tarball's first byte, from a real server", () => {
  const tarball: http.RequestListener = (req, res) => {
    switch (req.url) {
      case "/stall": // the byte is promised and never sent
        res.writeHead(206, { "content-range": "bytes 0-0/100", "content-length": "1" });
        res.flushHeaders();
        return;
      case "/cut": // the connection goes before the byte does
        res.writeHead(206, { "content-range": "bytes 0-0/100", "content-length": "1" });
        res.flushHeaders();
        setTimeout(() => res.socket?.destroy(), 50);
        return;
      case "/empty200":
        res.writeHead(200, { "content-length": "0" });
        res.end();
        return;
      case "/empty206":
        res.writeHead(206, { "content-range": "bytes 0-0/100" });
        res.end();
        return;
      case "/byte":
        res.writeHead(206, { "content-range": "bytes 0-0/100", "content-length": "1" });
        res.end("x");
        return;
      case "/whole": // no ranges here: the file starts to come, and goes on
        res.writeHead(200);
        res.write("x".repeat(70_000));
        return;
      default:
        res.writeHead(404);
        res.end();
    }
  };
  const first = (url: string, timeoutMs = 400) =>
    boundedRequest(url, { timeoutMs, headers: { range: "bytes=0-0" }, firstByte: true });

  it("headers without the byte are no answer, and cost the limit", async () => {
    await withServer(tarball, async (url) => {
      const started = Date.now();
      expect(await first(`${url}/stall`)).toBeNull();
      const took = Date.now() - started;
      expect(took).toBeGreaterThanOrEqual(350);
      expect(took).toBeLessThan(3_000);
      expect(await first(`${url}/cut`)).toBeNull();
    });
  });

  it("an answer that ends without a byte says so", async () => {
    await withServer(tarball, async (url) => {
      expect(await first(`${url}/empty200`)).toEqual({ status: 200, bytes: 0 });
      expect(await first(`${url}/empty206`)).toEqual({ status: 206, bytes: 0 });
    });
  });

  it("a byte that came is counted, and what follows is not waited for", async () => {
    await withServer(tarball, async (url) => {
      expect(await first(`${url}/byte`)).toEqual({ status: 206, bytes: 1 });
      const started = Date.now();
      const whole = await first(`${url}/whole`, 5_000);
      expect(whole?.status).toBe(200);
      expect(whole?.bytes).toBeGreaterThan(0);
      // The file never ends; the answer does not wait for that.
      expect(Date.now() - started).toBeLessThan(3_000);
    });
  });

  it("the whole wait, with real requests: only the byte makes it served", async () => {
    await withServer(tarball, async (url) => {
      // Listed and in the index; the tarball is whatever the server does at `path`.
      const against = (path: string) =>
        awaitRelease({
          name: "toy",
          version: "1.2.3",
          registry: "http://registry.test",
          budgetMs: 1_200,
          pollMs: 100,
          requestMs: 300,
          request: async (asked: string, options: Parameters<typeof boundedRequest>[1]) =>
            asked.includes("/-/")
              ? boundedRequest(`${url}${path}`, options)
              : asked.includes("release-check=")
                ? listed
                : indexed,
        });
      for (const path of ["/stall", "/cut", "/empty200", "/empty206"]) {
        const started = Date.now();
        expect([path, await against(path)]).toMatchObject([
          path,
          { ok: false, stage: "tarball not served", listedMs: expect.any(Number) },
        ]);
        expect(Date.now() - started).toBeLessThan(5_000);
      }
      expect(await against("/byte")).toMatchObject({ ok: true, stage: "served" });
      expect(await against("/whole")).toMatchObject({ ok: true, stage: "served" });
    });
  });
});

describe("await-npm-release: the script", () => {
  const toy =
    (base: string, served: () => boolean): http.RequestListener =>
    (req, res) => {
      const url = req.url ?? "";
      if (url.startsWith("/toy/1.2.3?release-check=")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ version: "1.2.3", dist: { tarball: `${base}/toy/-/toy-1.2.3.tgz` } }),
        );
      } else if (url === "/toy") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ versions: { "1.2.3": {} } }));
      } else if (url === "/toy/-/toy-1.2.3.tgz") {
        const ok = served();
        res.writeHead(ok ? 206 : 404);
        res.end(ok ? "x" : "");
      } else {
        res.writeHead(404);
        res.end("{}");
      }
    };

  it("exits 0 once the tarball answers, and says how long it took", async () => {
    let base = "";
    let asked = 0;
    await withServer(
      (req, res) => toy(base, () => ++asked > 2)(req, res),
      async (url) => {
        base = url;
        const { code, out, err } = await run(["toy", "1.2.3"], {
          AWAIT_NPM_REGISTRY: url,
          AWAIT_NPM_POLL_SECONDS: "0.05",
          AWAIT_NPM_SECONDS: "20",
        });
        expect([code, err]).toEqual([0, ""]);
        expect(out).toMatch(
          /^toy@1\.2\.3: tarball not served after 0s\ntoy@1\.2\.3 is on npm after \d+s \(listed after 0s\)\n$/,
        );
      },
    );
  });

  it("exits 1 at the budget when the registry hangs, having said what was missing", async () => {
    await withServer(
      () => {},
      async (url) => {
        const { code, out, err, took } = await run(["toy", "1.2.3"], {
          AWAIT_NPM_REGISTRY: url,
          AWAIT_NPM_SECONDS: "1.5",
          AWAIT_NPM_POLL_SECONDS: "0.2",
          AWAIT_NPM_REQUEST_SECONDS: "0.4",
        });
        expect(code).toBe(1);
        expect(err).toBe("toy@1.2.3 is not on npm after 2s: not listed\n");
        expect(out).toMatch(/^toy@1\.2\.3: not listed after \d+s\n$/);
        // The budget and the start of node, not the 15 s a request may take by default.
        expect(took).toBeGreaterThanOrEqual(1_400);
        expect(took).toBeLessThan(8_000);
      },
    );
  });

  it("exits 2 for arguments or settings it cannot read", async () => {
    expect((await run([], {})).code).toBe(2);
    expect((await run(["toy"], {})).code).toBe(2);
    expect((await run(["toy", "1.2.3", "extra"], {})).code).toBe(2);
    const bad = await run(["toy", "1.2.3"], { AWAIT_NPM_SECONDS: "soon" });
    expect([bad.code, bad.err]).toEqual([
      2,
      'await-npm-release: AWAIT_NPM_SECONDS takes a number of seconds, not "soon"\n',
    ]);
  });
});

it("docker-release.yml checks out first and then waits with the script, before anything is built", async () => {
  const document = YAML.parse(await readFile(".github/workflows/docker-release.yml", "utf8"));
  const steps: { name?: string; uses?: string; run?: string }[] =
    document.jobs["build-and-push"].steps;
  const checkout = steps.findIndex((step) => String(step.uses).startsWith("actions/checkout@"));
  const wait = steps.findIndex((step) =>
    String(step.run).includes(".github/scripts/await-npm-release.mjs"),
  );
  const build = steps.findIndex((step) =>
    String(step.uses).startsWith("docker/build-push-action@"),
  );
  expect(checkout).toBe(0);
  expect(wait).toBe(1);
  expect(build).toBeGreaterThan(wait);
  expect(steps.filter((step) => String(step.uses).startsWith("actions/checkout@"))).toHaveLength(1);
  expect(steps[wait]!.run).toContain(
    'node .github/scripts/await-npm-release.mjs agent-yes "$VERSION"',
  );
  // The job leaves room for the wait and the build after it.
  expect(document.jobs["build-and-push"]["timeout-minutes"]).toBeGreaterThanOrEqual(45);
});
