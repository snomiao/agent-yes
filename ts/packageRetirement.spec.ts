import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import {
  DEPRECATION,
  retireClaudeYes,
  waitForCanonical,
} from "../.github/scripts/retire-claude-yes.mjs";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
function fixture(overrides = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "ay-retire-"));
  roots.push(root);
  const file = path.join(root, "package.json");
  const original = JSON.stringify({ name: "agent-yes", version: "1.2.3", ...overrides });
  writeFileSync(file, original);
  return { root, file, original };
}
const missing = () => Object.assign(new Error("missing"), { stdout: '{"error":{"code":"E404"}}' });
function registry(f: ReturnType<typeof fixture>) {
  const state = {
    latest: "1.2.2",
    deprecated: false,
    versions: new Set<string>(),
    events: [] as string[],
    calls: [] as string[][],
  };
  const run = (args: string[]) => {
    state.calls.push(args);
    if (args[0] === "view" && args[1] === "claude-yes@latest")
      return JSON.stringify({
        version: state.latest,
        ...(state.deprecated ? { deprecated: DEPRECATION } : {}),
      });
    if (args[0] === "view") {
      const version = args[1]!.slice("claude-yes@".length);
      if (!state.versions.has(version)) throw missing();
      return JSON.stringify(version);
    }
    if (args[0] === "publish") {
      const p = JSON.parse(readFileSync(f.file, "utf8"));
      expect(p.name).toBe("claude-yes");
      state.latest = p.version;
      state.versions.add(p.version);
      state.events.push(`publish ${p.version}`);
    }
    if (args[0] === "deprecate") {
      state.deprecated = true;
      state.events.push("deprecate");
      expect(args).toEqual(["deprecate", "claude-yes@*", DEPRECATION]);
    }
    return "";
  };
  return {
    state,
    run,
    verifyCanonical: async (v: string) => {
      state.events.push(`canonical ${v}`);
    },
    log: () => {},
  };
}

describe("serialized legacy retirement, every registry call injected", () => {
  it("proves replacement availability before publishing, then deprecates and restores the manifest", async () => {
    const f = fixture(),
      r = registry(f);
    await retireClaudeYes({ ...f, ...r });
    expect(r.state.events).toEqual(["canonical 1.2.3", "publish 1.2.3", "deprecate"]);
    expect(readFileSync(f.file, "utf8")).toBe(f.original);
  });
  it("never writes if the exact canonical replacement is missing", async () => {
    const f = fixture(),
      r = registry(f);
    await expect(
      retireClaudeYes({
        ...f,
        ...r,
        verifyCanonical: async () => {
          throw new Error("replacement unavailable");
        },
      }),
    ).rejects.toThrow("replacement unavailable");
    expect(r.state.events).toEqual([]);
    expect(r.state.calls).toHaveLength(1);
  });
  it("skips an already deprecated package or a newer legacy latest without touching tags", async () => {
    for (const deprecated of [true, false]) {
      const f = fixture(),
        r = registry(f);
      r.state.deprecated = deprecated;
      r.state.latest = "1.2.4";
      await retireClaudeYes({ ...f, ...r });
      expect(r.state.events).toEqual([]);
    }
  });
  it("a stale run rechecks after canonical readiness and does not overwrite a newer retirement", async () => {
    const f = fixture(),
      r = registry(f);
    await retireClaudeYes({
      ...f,
      ...r,
      verifyCanonical: async () => {
        r.state.latest = "1.2.4";
        r.state.deprecated = true;
        r.state.events.push("newer retirement");
      },
    });
    expect(r.state.events).toEqual(["newer retirement"]);
    expect(r.state.latest).toBe("1.2.4");
  });
  it("reproduces the old version-query interleaving without a downgrade or second publication", async () => {
    const f = fixture(),
      r = registry(f);
    let interleaved = false;
    const run = (args: string[]) => {
      if (args[0] === "view" && args[2] === "version" && !interleaved) {
        interleaved = true;
        r.state.latest = "1.2.4";
        r.state.deprecated = true;
        r.state.events.push("publish 1.2.4", "deprecate");
        throw missing();
      }
      return r.run(args);
    };
    await retireClaudeYes({ ...f, ...r, run });
    expect(r.state.events).toEqual(["canonical 1.2.3", "publish 1.2.4", "deprecate"]);
    expect(r.state.latest).toBe("1.2.4");
  });
  it("retries a published final version without publishing twice", async () => {
    const f = fixture(),
      r = registry(f);
    r.state.latest = "1.2.3";
    r.state.versions.add("1.2.3");
    await retireClaudeYes({ ...f, ...r });
    expect(r.state.events).toEqual(["canonical 1.2.3", "deprecate"]);
  });
  it("restores the manifest and never deprecates if publishing fails", async () => {
    const f = fixture(),
      r = registry(f);
    await expect(
      retireClaudeYes({
        ...f,
        ...r,
        run: (args: string[]) => {
          if (args[0] === "publish") throw new Error("publish failed");
          return r.run(args);
        },
      }),
    ).rejects.toThrow("publish failed");
    expect(r.state.deprecated).toBe(false);
    expect(readFileSync(f.file, "utf8")).toBe(f.original);
  });
  it("can finish after deprecation fails without a duplicate publication", async () => {
    const f = fixture(),
      r = registry(f);
    await expect(
      retireClaudeYes({
        ...f,
        ...r,
        run: (args: string[]) => {
          if (args[0] === "deprecate") throw new Error("deprecation failed");
          return r.run(args);
        },
      }),
    ).rejects.toThrow("deprecation failed");
    expect(readFileSync(f.file, "utf8")).toBe(f.original);
    await retireClaudeYes({ ...f, ...r });
    expect(r.state.events.filter((x) => x.startsWith("publish"))).toHaveLength(1);
    expect(r.state.deprecated).toBe(true);
  });
  it("waits for delayed legacy latest metadata without publishing twice", async () => {
    const f = fixture(),
      r = registry(f);
    let clock = 0,
      delayed = 0;
    const run = (args: string[]) => {
      if (args[1] === "claude-yes@latest" && r.state.versions.has("1.2.3") && delayed++ < 2)
        return JSON.stringify({ version: "1.2.2" });
      return r.run(args);
    };
    await retireClaudeYes({
      ...f,
      ...r,
      run,
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
    });
    expect(clock).toBe(20_000);
    expect(r.state.events).toEqual(["canonical 1.2.3", "publish 1.2.3", "deprecate"]);
  });
  it("does not deprecate when legacy latest never catches up within the total budget", async () => {
    const f = fixture(),
      r = registry(f);
    let clock = 0;
    const run = (args: string[]) =>
      args[1] === "claude-yes@latest" ? JSON.stringify({ version: "1.2.2" }) : r.run(args);
    await expect(
      retireClaudeYes({
        ...f,
        ...r,
        run,
        budgetMs: 20,
        now: () => clock,
        sleep: async (ms: number) => {
          clock += ms;
        },
      }),
    ).rejects.toThrow("budget exhausted");
    expect(r.state.events).toEqual(["canonical 1.2.3", "publish 1.2.3"]);
    expect(readFileSync(f.file, "utf8")).toBe(f.original);
  });
  it.each([
    "{}",
    "true",
    '{"version":"invalid"}',
    '{"version":"1.2.2","deprecated":true}',
    "broken JSON",
  ])("fails closed on unexpected registry metadata %s", async (value) => {
    const f = fixture();
    let calls = 0;
    await expect(
      retireClaudeYes({
        ...f,
        run: () => {
          calls++;
          return value;
        },
      }),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });
  it("fails closed on registry auth errors", async () => {
    const f = fixture(),
      r = registry(f);
    await expect(
      retireClaudeYes({
        ...f,
        ...r,
        run: () => {
          throw new Error("registry unavailable");
        },
      }),
    ).rejects.toThrow("registry unavailable");
    expect(r.state.events).toEqual([]);
  });
  it.each([{ name: "claude-yes" }, { version: "1.2.3-beta.1" }])(
    "rejects an invalid release checkout %j",
    async (overrides) => {
      await expect(
        retireClaudeYes({
          ...fixture(overrides),
          run: () => {
            throw new Error("must not run");
          },
        }),
      ).rejects.toThrow("stable agent-yes");
    },
  );
});

function canonical({
  missing = false,
  empty = false,
  wrong = false,
  late = false,
  indexMissing = false,
} = {}) {
  let clock = 0;
  const calls: string[] = [];
  return {
    calls,
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
    budgetMs: 30,
    requestMs: 10,
    pollMs: 10,
    fetch: async (url: string) => {
      calls.push(url);
      if (url.includes("retirement-check"))
        return Response.json(
          missing
            ? {}
            : {
                version: wrong ? "1.2.2" : "1.2.3",
                dist: { tarball: "https://registry.npmjs.org/toy.tgz" },
              },
          { status: missing ? 404 : 200 },
        );
      if (url.endsWith("/agent-yes"))
        return Response.json({ versions: indexMissing ? {} : { "1.2.3": {} } });
      if (late) clock = 30;
      return new Response(empty ? null : "x", { status: 200 });
    },
  };
}
describe("exact canonical registry readiness", () => {
  it("a failed canonical publish with no available replacement cannot retire the legacy package", async () => {
    const f = fixture(),
      r = registry(f);
    await expect(
      retireClaudeYes({
        ...f,
        ...r,
        verifyCanonical: (v: string) => waitForCanonical(v, canonical({ missing: true })),
      }),
    ).rejects.toThrow("refusing legacy retirement");
    expect(r.state.events).toEqual([]);
    expect(readFileSync(f.file, "utf8")).toBe(f.original);
  });
  it("requires exact metadata, install index, and an actual tarball byte", async () => {
    const f = canonical();
    await waitForCanonical("1.2.3", f);
    expect(f.calls).toHaveLength(3);
  });
  it.each([
    { missing: true },
    { wrong: true },
    { empty: true },
    { late: true },
    { indexMissing: true },
  ])("does not accept unavailable/late replacement %j", async (options) => {
    await expect(waitForCanonical("1.2.3", canonical(options))).rejects.toThrow(
      "refusing legacy retirement",
    );
  });
  it("a real headers-only stalled tarball is bounded and never permits retirement", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/tarball") {
        res.writeHead(206, { "content-length": "1" });
        res.flushHeaders();
      } else
        res.end(
          JSON.stringify(
            req.url?.includes("retirement-check")
              ? { version: "1.2.3", dist: { tarball: "https://registry.npmjs.org/tarball" } }
              : { versions: { "1.2.3": {} } },
          ),
        );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const f = fixture(),
        r = registry(f);
      const started = performance.now();
      await expect(
        retireClaudeYes({
          ...f,
          ...r,
          verifyCanonical: (v: string) =>
            waitForCanonical(v, {
              budgetMs: 300,
              requestMs: 80,
              pollMs: 10,
              fetch: (url: string, options: RequestInit) =>
                fetch(
                  `http://127.0.0.1:${port}${new URL(url).pathname}${new URL(url).search}`,
                  options,
                ),
            }),
        }),
      ).rejects.toThrow("refusing legacy retirement");
      expect(performance.now() - started).toBeLessThan(3000);
      expect(r.state.events).toEqual([]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
it("serializes the entire stable publication/retirement job without cancelling releases", () => {
  const doc = YAML.parse(readFileSync(".github/workflows/release.yml", "utf8"));
  // The job publish is the stable publisher, after a push and on the
  // dispatch publish_tag; the job release only tags and builds.
  expect(doc.jobs.publish.concurrency).toEqual({
    group: "agent-yes-stable-release",
    "cancel-in-progress": false,
  });
  const step = doc.jobs.publish.steps.find((s: any) => s.run?.includes("retire-claude-yes.mjs"));
  expect(step.if).toBe(
    "steps.publish.outputs.published == 'true' && !contains(steps.tag.outputs.tag, '-')",
  );
  expect(doc.jobs.publish["timeout-minutes"]).toBe(120);
  expect(JSON.stringify(doc.jobs.release)).not.toContain("claude-yes");
  expect(JSON.stringify(doc.jobs["publish-beta"])).not.toContain("claude-yes");
});
