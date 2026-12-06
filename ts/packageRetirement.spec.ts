import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import {
  COMPAT_SINCE,
  DEPRECATION,
  readLegacy,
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
// A registry with history: versions before the compatibility release, none deprecated.
function registry(f: ReturnType<typeof fixture>, history = ["1.0.0", "1.1.0-beta.1", "1.2.2"]) {
  const state = {
    latest: history.filter((v) => !v.includes("-")).at(-1)!,
    versions: new Map<string, string>(history.map((v) => [v, ""])),
    events: [] as string[],
    calls: [] as string[][],
  };
  const run = (args: string[]) => {
    state.calls.push(args);
    if (args[0] === "publish") {
      const p = JSON.parse(readFileSync(f.file, "utf8"));
      expect(p.name).toBe("claude-yes");
      state.latest = p.version;
      state.versions.set(p.version, "");
      state.events.push(`publish ${p.version}`);
      return "";
    }
    if (args[0] === "deprecate") {
      expect(args[1]).toMatch(/^claude-yes@/);
      expect(args.slice(2)).toEqual([DEPRECATION, "--loglevel=warn"]);
      const chunk = args[1]!.slice("claude-yes@".length).split(" || ");
      for (const v of chunk) {
        expect(state.versions.get(v)).toBe("");
        state.versions.set(v, DEPRECATION);
      }
      state.events.push(`deprecate ${chunk.length}`);
      return "";
    }
    throw new Error(`unexpected npm ${args.join(" ")}`);
  };
  return {
    state,
    run,
    read: async () => ({ latest: state.latest, versions: new Map(state.versions) }),
    verifyCanonical: async (v: string) => {
      state.events.push(`canonical ${v}`);
    },
    log: () => {},
  };
}
const allDeprecated = (r: ReturnType<typeof registry>) =>
  [...r.state.versions.values()].every((d) => d !== "");

describe("converging legacy retirement, every registry call injected", () => {
  it("proves replacement availability before publishing, then deprecates and restores the manifest", async () => {
    const f = fixture({ version: COMPAT_SINCE }),
      r = registry(f);
    await retireClaudeYes({ ...f, ...r });
    expect(r.state.events).toEqual([
      `canonical ${COMPAT_SINCE}`,
      `publish ${COMPAT_SINCE}`,
      "deprecate 4",
    ]);
    expect(allDeprecated(r)).toBe(true);
    expect(readFileSync(f.file, "utf8")).toBe(f.original);
  });
  it("publishes no second compatibility release once one exists (the 1.321.1 regression)", async () => {
    const f = fixture({ version: "1.321.2" }),
      r = registry(f, ["1.2.2", "1.321.0", "1.321.1"]);
    await retireClaudeYes({ ...f, ...r });
    expect(r.state.events).toEqual(["canonical 1.321.2", "deprecate 3"]);
    expect(r.state.versions.has("1.321.2")).toBe(false);
    expect(allDeprecated(r)).toBe(true);
  });
  it("is a no-op, without even a canonical check, once every version is deprecated", async () => {
    const f = fixture({ version: "1.330.0" }),
      r = registry(f, ["1.2.2", "1.321.0"]);
    for (const v of r.state.versions.keys()) r.state.versions.set(v, "something else");
    await retireClaudeYes({ ...f, ...r });
    expect(r.state.events).toEqual([]);
    expect(r.state.calls).toEqual([]);
  });
  it("deprecates in batches and skips versions already deprecated", async () => {
    const history = Array.from({ length: 250 }, (_, i) => `1.${i}.0`).concat("1.321.0");
    const f = fixture({ version: "1.321.1" }),
      r = registry(f, history);
    r.state.versions.set("1.5.0", DEPRECATION);
    await retireClaudeYes({ ...f, ...r, batch: 100 });
    expect(r.state.events).toEqual([
      "canonical 1.321.1",
      "deprecate 100",
      "deprecate 100",
      "deprecate 50",
    ]);
    expect(allDeprecated(r)).toBe(true);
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
    expect(r.state.calls).toEqual([]);
  });
  it("retries a failed batch after rereading, and does not resend what the registry already took", async () => {
    const f = fixture({ version: "1.321.1" }),
      r = registry(f, ["1.0.0", "1.1.0", "1.321.0"]);
    let failed = 0,
      clock = 0;
    await retireClaudeYes({
      ...f,
      ...r,
      batch: 2,
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      run: (args: string[]) => {
        if (args[0] === "deprecate" && failed++ === 0) {
          r.run(args); // the write lands, the response does not
          throw new Error("npm deprecate failed:\nnpm error code ECONNRESET");
        }
        return r.run(args);
      },
    });
    expect(r.state.events).toEqual(["canonical 1.321.1", "deprecate 2", "deprecate 1"]);
    expect(clock).toBe(5_000);
    expect(allDeprecated(r)).toBe(true);
  });
  it("gives up after the attempts, and a later run finishes without publishing again", async () => {
    const f = fixture({ version: COMPAT_SINCE }),
      r = registry(f);
    let clock = 0;
    const timing = {
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
    };
    await expect(
      retireClaudeYes({
        ...f,
        ...r,
        ...timing,
        run: (args: string[]) => {
          if (args[0] === "deprecate")
            throw new Error("npm deprecate failed:\nnpm error code E500");
          return r.run(args);
        },
      }),
    ).rejects.toThrow("E500");
    expect(clock).toBe(5_000 + 15_000 + 45_000);
    expect(readFileSync(f.file, "utf8")).toBe(f.original);
    const next = fixture({ version: "1.321.1" });
    await retireClaudeYes({ ...next, ...r, ...timing });
    expect(r.state.events.filter((x) => x.startsWith("publish"))).toEqual([
      `publish ${COMPAT_SINCE}`,
    ]);
    expect(allDeprecated(r)).toBe(true);
  });
  // E404 on the deprecate PUT: the token cannot write claude-yes, not a lag.
  it.each(["E401", "E403", "E404", "ENEEDAUTH", "EOTP"])(
    "does not retry a %s deprecate failure, and says which token is missing",
    async (code) => {
      const f = fixture({ version: "1.321.1" }),
        r = registry(f, ["1.0.0", "1.321.0"]);
      let deprecations = 0;
      await expect(
        retireClaudeYes({
          ...f,
          ...r,
          run: (args: string[]) => {
            if (args[0] === "deprecate") {
              deprecations++;
              throw new Error(`npm deprecate failed:\nnpm error code ${code}`);
            }
            return r.run(args);
          },
        }),
      ).rejects.toThrow("NPM_TOKEN");
      expect(deprecations).toBe(1);
    },
  );
  it("restores the manifest and never deprecates if publishing fails", async () => {
    const f = fixture({ version: COMPAT_SINCE }),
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
    expect([...r.state.versions.values()].some((d) => d)).toBe(false);
    expect(readFileSync(f.file, "utf8")).toBe(f.original);
  });
  it("waits for delayed legacy metadata after publishing, and deprecates the new version too", async () => {
    const f = fixture({ version: COMPAT_SINCE }),
      r = registry(f);
    let clock = 0,
      delayed = 0;
    await retireClaudeYes({
      ...f,
      ...r,
      read: async () => {
        const s = await r.read();
        if (s.versions.has(COMPAT_SINCE) && delayed++ < 2) s.versions.delete(COMPAT_SINCE);
        return s;
      },
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
    });
    expect(clock).toBe(20_000);
    expect(r.state.events).toEqual([
      `canonical ${COMPAT_SINCE}`,
      `publish ${COMPAT_SINCE}`,
      "deprecate 4",
    ]);
  });
  it("does not deprecate when published metadata never appears within the total budget", async () => {
    const f = fixture({ version: COMPAT_SINCE }),
      r = registry(f);
    let clock = 0;
    await expect(
      retireClaudeYes({
        ...f,
        ...r,
        read: async () => {
          const s = await r.read();
          s.versions.delete(COMPAT_SINCE);
          return s;
        },
        budgetMs: 20,
        now: () => clock,
        sleep: async (ms: number) => {
          clock += ms;
        },
      }),
    ).rejects.toThrow("budget exhausted");
    expect(r.state.events).toEqual([`canonical ${COMPAT_SINCE}`, `publish ${COMPAT_SINCE}`]);
    expect(readFileSync(f.file, "utf8")).toBe(f.original);
  });
  it("fails closed on registry read errors, after three reads", async () => {
    const f = fixture(),
      r = registry(f);
    let reads = 0;
    await expect(
      retireClaudeYes({
        ...f,
        ...r,
        sleep: async () => {},
        read: async () => {
          reads++;
          throw new Error("registry unavailable");
        },
      }),
    ).rejects.toThrow("registry unavailable");
    expect(reads).toBe(3);
    expect(r.state.events).toEqual([]);
  });
  it.each([
    [404, {}],
    [200, {}],
    [200, { "dist-tags": { latest: "invalid" }, versions: {} }],
    [200, { "dist-tags": { latest: "1.2.2" } }],
    [200, { "dist-tags": { latest: "1.2.2" }, versions: { "1.2.2": { deprecated: true } } }],
  ])("readLegacy fails closed on unexpected registry metadata %s %j", async (status, body) => {
    await expect(
      readLegacy({ fetch: async () => Response.json(body, { status }) }),
    ).rejects.toThrow();
  });
  it("readLegacy reads latest and each version's deprecation", async () => {
    const s = await readLegacy({
      fetch: async () =>
        Response.json({
          "dist-tags": { latest: "1.2.2" },
          versions: { "1.2.1": { deprecated: "old" }, "1.2.2": {} },
        }),
    });
    expect(s.latest).toBe("1.2.2");
    expect([...s.versions]).toEqual([
      ["1.2.1", "old"],
      ["1.2.2", ""],
    ]);
  });
  it.each([{ name: "claude-yes" }, { version: "1.2.3-beta.1" }])(
    "rejects an invalid release checkout %j",
    async (overrides) => {
      await expect(
        retireClaudeYes({
          ...fixture(overrides),
          read: async () => {
            throw new Error("must not run");
          },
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
it("serializes the retirement alone, after the Docker dispatch, and lets it fail softly", () => {
  const doc = YAML.parse(readFileSync(".github/workflows/release.yml", "utf8"));
  // The job retire, after the job publish (the stable publisher, after a push
  // and on the dispatch publish_tag); the job release only tags and builds.
  const job = doc.jobs.retire;
  expect(job.needs).toBe("publish");
  expect(job.concurrency).toEqual({
    group: "agent-yes-stable-release",
    "cancel-in-progress": false,
  });
  expect(job.if).toBe(
    "${{ !cancelled() && needs.publish.outputs.published == 'true' && !contains(needs.publish.outputs.tag, '-') }}",
  );
  const step = job.steps.find((s: any) => s.run?.includes("retire-claude-yes.mjs"));
  expect(step.run).toBe("node .github/scripts/retire-claude-yes.mjs");
  expect(step["continue-on-error"]).toBe(true);
  expect(step.env).toEqual({ NODE_AUTH_TOKEN: "${{ secrets.NPM_TOKEN }}" });
  // The Docker image is dispatched by the job publish, which the retirement
  // follows and cannot reach back into.
  const docker = doc.jobs.publish.steps.find((s: any) => s.run?.includes("docker-release.yml"));
  expect(docker.name).toBe("Build the Docker release image");
  expect(JSON.stringify(doc.jobs.publish)).not.toContain("retire-claude-yes");
  expect(job["timeout-minutes"]).toBe(45);
  expect(JSON.stringify(doc.jobs.release)).not.toContain("claude-yes");
  expect(JSON.stringify(doc.jobs["publish-beta"])).not.toContain("claude-yes");
});
