/**
 * The proof of the front door's decision, as far as it runs without the Rust
 * (docs/front-door.md, "The corpus and the decisions fixture"):
 *
 * 1. the committed fixtures are what ts/frontDoor/corpus.ts generates;
 * 2. every decision is sound against the launcher's own code;
 * 3. the tables equal the Rust tables (T3 now; T4, T5, T6 once
 *    rs/src/front_door.rs exists);
 * 4. no file the front door re-implements has changed since it was last
 *    checked against it.
 *
 * And the vectors of probes.json, where the launcher has a function for one,
 * agree with that function.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeAgentYesConfig } from "../configShared.ts";
import { installLabel } from "../globalInstaller.ts";
import { readGlobalPids } from "../globalPidIndex.ts";
import { spawnGateEnabled } from "../spawnGate.ts";
import { compareVersions } from "../versionChecker.ts";
import {
  FIXTURE_DIR,
  LIVE_PID,
  MIRRORED_SOURCES,
  REAL_TREES,
  TREE_SECTIONS,
  type TreeEntry,
  buildTree,
  corpus,
  decisionsText,
  inBase,
  probesVectors,
  sourceHash,
  tempBase,
} from "./corpus.ts";
import {
  ALL_CLEAR,
  REPO_ROOT,
  TABLES,
  type ConfigFile,
  type Decision,
  bunStartState,
  compareVersionsSpec,
  configState,
  cwdOccupiedState,
  decide,
  envFilesState,
  jsoncLiteOk,
  launcherWouldStart,
  resolvePosix,
  spawnGateState,
  unsound,
  updateState,
} from "./reference.ts";

const read = (file: string) => readFileSync(path.join(FIXTURE_DIR, file), "utf8");
const committedProbes = () => JSON.parse(read("probes.json")) as Record<string, any>;

/** String literals inside `pub const <NAME>: &[&str] = &[...]` (as ts/subcommandMirror.spec.ts reads them). */
function rsList(source: string, name: string): string[] | null {
  const m = new RegExp(`pub const ${name}: &\\[&str\\] = &\\[([\\s\\S]*?)\\];`).exec(source);
  return m ? [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!) : null;
}

describe("front door: the decisions fixture", () => {
  // Generated once: every check below reads it.
  const cases = corpus();

  it("is what ts/frontDoor/corpus.ts generates, byte for byte", () => {
    // The runtime the suite runs on (docs/front-door.md: which runtime `bunx vitest run` uses).
    console.log(
      `[front-door] runtime: node ${process.versions.node}${process.versions.bun ? `, bun ${process.versions.bun}` : ""}`,
    );
    const committed = read("decisions.jsonl");
    const generated = decisionsText(cases);
    if (committed !== generated) {
      const a = committed.split("\n");
      const b = generated.split("\n");
      const i = a.findIndex((line, n) => line !== b[n]);
      expect.fail(
        `tests/fixtures/front-door/decisions.jsonl is out of date (first difference at line ${i + 1}).\n` +
          `committed: ${a[i]}\ngenerated: ${b[i]}\nRun: bun ts/frontDoor/corpus.ts --write`,
      );
    }
  }, 120_000);

  it("holds at least 6,000 cases, each id once, and its header counts them", () => {
    const [header, ...lines] = read("decisions.jsonl").trimEnd().split("\n");
    const h = JSON.parse(header!);
    expect(h.format).toBe(2);
    expect(h.cases).toBe(lines.length);
    expect(lines.length).toBeGreaterThanOrEqual(6000);
    const ids = lines.map((l) => JSON.parse(l).id as string);
    expect(new Set(ids).size).toBe(ids.length);
    expect(h.allClear).toEqual(ALL_CLEAR);
  });

  it("has every decision sound against the launcher's own code", () => {
    const wrong: string[] = [];
    for (const c of cases) {
      const why = unsound("ay", c.args, { ...ALL_CLEAR, ...c.probes }, c.decision);
      if (why) wrong.push(`${c.id} ${JSON.stringify(c.args)} ${JSON.stringify(c.probes)}: ${why}`);
    }
    expect(wrong.slice(0, 20)).toEqual([]);
    // The room left for widening: hand-backs by shape where the launcher would simply start.
    const room: Record<string, number> = {};
    for (const c of cases) {
      if (c.decision.outcome !== "handback" || Object.keys(c.probes).length) continue;
      if (launcherWouldStart(c.args)) room[c.decision.reason] = (room[c.decision.reason] ?? 0) + 1;
    }
    console.log(`[front-door] hand-backs where the launcher would start: ${JSON.stringify(room)}`);
  }, 120_000);

  // A check that cannot fail proves nothing: each of these is a wrong decision
  // the oracle must catch.
  it.each([
    [["claude", "--verbose"], "a misplaced-flag warning"],
    [["--detach", "claude"], "--detach"],
    [["--auto", "maybe", "claude"], "a rejected --auto"],
    [["--timeout", "\n5s", "claude"], "an exception from ms"],
    [["--exit-on-idle", "5s", "claude"], "a deprecation warning"],
    [["--no-rust", "claude"], "useRust false"],
    [["claude", "--output-format", "stream-json"], "a stream launch"],
    [["ls"], "a subcommand"],
    [["nosuchcli"], "an unknown word"],
    [["claude", "--cwd", "/x"], "the --cwd hint"],
  ])("the oracle refuses a native start of %j (%s)", (args) => {
    const wrong: Decision = { outcome: "native", runnerArgs: ["--cli=claude"] };
    expect(unsound("ay", args, ALL_CLEAR, wrong)).not.toBeNull();
  });

  it("the oracle refuses a native start whose vector differs, or that 7.9 or 7.10 must see", () => {
    const args = ["-y", "claude", "--", "fix it"];
    const right = decide("ay", args, ALL_CLEAR);
    expect(right).toEqual({
      outcome: "native",
      runnerArgs: ["--cli=claude", "-y", "--", "fix it"],
    });
    expect(unsound("ay", args, ALL_CLEAR, right)).toBeNull();
    expect(
      unsound("ay", args, ALL_CLEAR, { outcome: "native", runnerArgs: ["--cli=claude"] }),
    ).not.toBeNull();
    expect(unsound("ay", args, { ...ALL_CLEAR, migrated: false }, right)).not.toBeNull();
    expect(unsound("ay", args, { ...ALL_CLEAR, updatedEnv: true }, right)).not.toBeNull();
    expect(
      unsound("ay", ["claude"], { ...ALL_CLEAR, nested: true, stdoutTty: false }, right),
    ).not.toBeNull();
    expect(unsound("ay", ["claude"], ALL_CLEAR, { outcome: "answer", stdout: "x" })).not.toBeNull();
  });
});

describe("front door: the tables", () => {
  it("T3 equals SUPPORTED_CLIS of rs/src/supported_clis.rs", () => {
    const rs = rsList(
      readFileSync(path.join(REPO_ROOT, "rs/src/supported_clis.rs"), "utf8"),
      "SUPPORTED_CLIS",
    );
    expect(rs).not.toBeNull();
    // Compared as sets: the two files list them in different orders.
    expect([...rs!].sort()).toEqual([...TABLES.clis].sort());
    expect(TABLES.clis).toHaveLength(20);
  });

  it("T6 has the 43 names of docs/front-door.md", () => {
    expect(TABLES.knownFlagNames).toHaveLength(43);
  });

  const frontDoorRs = path.join(REPO_ROOT, "rs/src/front_door.rs");
  it.skipIf(!existsSync(frontDoorRs))(
    "T3, T4, T5 and T6 equal the tables of rs/src/front_door.rs",
    () => {
      const rs = readFileSync(frontDoorRs, "utf8");
      expect(rsList(rs, "KNOWN_FLAG_NAMES")?.sort()).toEqual([...TABLES.knownFlagNames].sort());
      expect(rsList(rs, "PRE_TOKENS")).toEqual(TABLES.pre.map((f) => f.token));
      expect(rsList(rs, "ANYWHERE_TOKENS")).toEqual(TABLES.anywhere);
      expect(rsList(rs, "ENV_FILE_MODES")).toEqual(TABLES.envFileModes);
      expect(rsList(rs, "BUN_ENV_PREFIXES")).toEqual(TABLES.bunEnvPrefixes);
      expect(rsList(rs, "PATTERN_KEYS")).toEqual(TABLES.patternKeys);
    },
  );
});

describe("front door: the sources it mirrors", () => {
  const lines = read("sources.txt").trimEnd().split("\n");

  it("lists exactly the mirrored files, sorted by path", () => {
    const paths = lines.map((l) => l.slice(66));
    expect(paths).toEqual([...MIRRORED_SOURCES].sort());
  });

  it.each(lines.map((l) => [l.slice(66), l.slice(0, 64)]))("%s is unchanged", (file, hash) => {
    if (sourceHash(file!) !== hash)
      expect.fail(
        `${file} changed since the front door was last checked against it. Read its diff beside docs/front-door.md (the last column of each rule names the lines it mirrors). If a rule is affected, change docs/front-door.md, ts/frontDoor/reference.ts and rs/src/front_door.rs together. Then run: bun ts/frontDoor/corpus.ts --write`,
      );
  });
});

describe("front door: the probes fixture", () => {
  const committed = committedProbes();

  it("is what ts/frontDoor/corpus.ts generates", () => {
    const generated = probesVectors();
    if (REAL_TREES) {
      expect(committed).toEqual(generated);
    } else {
      // Windows: the sections built from real trees cannot be generated here.
      const pure = { ...committed };
      for (const s of TREE_SECTIONS) delete pure[s];
      expect(pure).toEqual(generated);
    }
  }, 60_000);

  it("the pure sections hold under the reference's predicates", () => {
    for (const [a, b, r] of committed.compareVersions) expect(compareVersionsSpec(a, b)).toBe(r);
    for (const u of committed.update) expect(updateState(u)).toBe(u.expected);
    for (const [t, ok] of committed.jsoncLite) expect(jsoncLiteOk(t)).toBe(ok);
    for (const v of committed.envFiles) expect(envFilesState(v.files, v.nodeEnv)).toBe(v.expected);
    for (const v of committed.bunStart) expect(bunStartState(v.input, v.platform)).toBe(v.expected);
    for (const [cwd, p, r] of committed.resolve) expect(resolvePosix(cwd, p)).toBe(r);
    for (const v of committed.config)
      expect(configState({ legacyTs: v.legacyTs, files: v.files })).toEqual(v.expected);
    for (const v of committed.cwdOccupied)
      expect(
        cwdOccupiedState({
          noCwdWarn: v.noCwdWarn,
          pids: v.pids === "absent" ? undefined : v.pids,
          alive: (pid) => v.live.includes(pid),
          cwd: v.cwd,
        }),
      ).toBe(v.expected);
    for (const v of committed.spawnGate)
      expect(
        spawnGateState({
          maxAgents: v.maxAgents ?? undefined,
          minFreeMb: v.minFreeMb ?? undefined,
          ayHome: v.ayHome ?? undefined,
          config: v.config === "absent" ? undefined : v.config,
        }),
      ).toBe(v.expected);
  });

  it("compareVersions: the port agrees with the launcher's function", () => {
    for (const [a, b, r] of committed.compareVersions) {
      expect(compareVersions(a, b)).toBe(r);
      expect(compareVersionsSpec(a, b)).toBe(r);
    }
  });

  it.skipIf(!REAL_TREES)("installLabel: the label agrees with the launcher's installLabel", () => {
    for (const v of committed.installLabel as {
      name: string;
      tree: TreeEntry[];
      root: string;
      env: Record<string, string>;
      expected: string;
      windows?: boolean;
    }[]) {
      const base = tempBase("fd-label-check-");
      try {
        buildTree(
          base,
          v.tree.map((e) => ("text" in e ? { ...e, text: inBase(base, e.text) } : e)),
        );
        const env = Object.fromEntries(Object.entries(v.env).map(([k, x]) => [k, inBase(base, x)]));
        // "source" is the label of a root outside node_modules, which installLabel never sees.
        if (v.expected === "source") continue;
        const got = installLabel(path.join(base, v.root), env, v.windows ? "win32" : "linux");
        expect(`${v.name}: ${got}`).toBe(`${v.name}: ${v.expected}`);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    }
  });

  describe("with the launcher's state in a home of its own", () => {
    const saved = { ...process.env };
    afterEach(() => {
      for (const k of ["AGENT_YES_HOME", "AGENT_YES_MAX_AGENTS", "AGENT_YES_MIN_FREE_MB"]) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });

    it("spawnGate: configured wherever spawnGateEnabled() is true", () => {
      for (const v of committed.spawnGate) {
        if (v.ayHome === "") continue; // the launcher would use paths relative to the cwd
        const home = tempBase("fd-gate-");
        try {
          process.env.AGENT_YES_HOME = home;
          if (v.maxAgents === null) delete process.env.AGENT_YES_MAX_AGENTS;
          else process.env.AGENT_YES_MAX_AGENTS = v.maxAgents;
          if (v.minFreeMb === null) delete process.env.AGENT_YES_MIN_FREE_MB;
          else process.env.AGENT_YES_MIN_FREE_MB = v.minFreeMb;
          if (v.config === null) mkdirSync(path.join(home, "config.json"));
          else if (v.config !== "absent") writeFileSync(path.join(home, "config.json"), v.config);
          if (spawnGateEnabled())
            expect(`${JSON.stringify(v)}: ${v.expected}`).toMatch(/: configured$/);
        } finally {
          rmSync(home, { recursive: true, force: true });
        }
      }
    });

    it.skipIf(!REAL_TREES)("cwdOccupied: yes wherever the launcher would warn", async () => {
      // A pid that has just ended stands for every pid that is not alive.
      const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
      for (const v of committed.cwdOccupied) {
        const home = tempBase("fd-pids-");
        try {
          process.env.AGENT_YES_HOME = home;
          if (v.pids === null) mkdirSync(path.join(home, "pids.jsonl"));
          else if (v.pids !== "absent")
            writeFileSync(
              path.join(home, "pids.jsonl"),
              v.pids.replace(
                /"pid":(-?\d+)/g,
                (_: string, p: string) =>
                  `"pid":${Number(p) === LIVE_PID ? process.pid : Number(p) > 0 ? dead : p}`,
              ),
            );
          // ts/cwdConflictWarn.ts: live records whose cwd resolves to this one; any error, no warning.
          let warns = false;
          if (v.noCwdWarn !== "1") {
            try {
              warns = (await readGlobalPids({ liveOnly: true })).some(
                (r) => path.posix.resolve(v.cwd, r.cwd) === path.posix.resolve(v.cwd),
              );
            } catch {
              warns = false;
            }
          }
          if (warns) expect(`${JSON.stringify(v)}: ${v.expected}`).toMatch(/: true$/);
        } finally {
          rmSync(home, { recursive: true, force: true });
        }
      }
    });
  });

  it("config: a file that passes is one the JavaScript loads, with CLI names of T3 only", () => {
    for (const v of committed.config as {
      name: string;
      files: ConfigFile[];
      expected: { verdict: string | null };
    }[]) {
      if (v.expected.verdict !== null) continue;
      for (const place of ["dist", "home", "cwd"]) {
        const file = [".agent-yes.config.json", ".agent-yes.config.yml", ".agent-yes.config.yaml"]
          .map((n) => v.files.find((f) => f.place === place && f.name === n))
          .find(Boolean);
        if (!file) continue;
        // ts/configLoader.ts parseConfigFile.
        const parsed = file.name.endsWith(".json")
          ? JSON.parse(file.text!)
          : (parseYaml(file.text!) ?? {});
        const config = normalizeAgentYesConfig(parsed);
        for (const name of Object.keys(config.clis ?? {})) expect(TABLES.clis).toContain(name);
      }
    }
  });
});
