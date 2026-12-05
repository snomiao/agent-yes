#!/usr/bin/env bun
/**
 * The measurement of the banner line (docs/front-door.md, "The banner line").
 *
 *   bun tests/front-door/measure-banner.ts --runner <agent-yes runner> --machine <name> [--runs 200] [--modes terminal,socket,fifo]
 *
 * The JavaScript queues `logger.info(versionString())` and then becomes the
 * runner by execve, which flushes nothing; whether the line is out by then
 * cannot be read from the code. This runs the JavaScript leg of the
 * end-to-end comparison (tests/front-door/e2e.ts) with `ay claude -- probe`,
 * `--runs` times per kind of stdout, each in a fresh working directory, and
 * counts the runs whose captured stdout holds the banner line before the
 * runner's own line (the one that ends ` rust (release)`). The kinds:
 * `terminal` (a pty), `socket` (a spawn with stdio "pipe": bun gives a
 * socketpair) and `fifo` (the command's stdout piped into `cat`, as in a
 * shell). Each run records the kind its command found on its own stdout; a
 * run whose kind is not the cell's fails the measurement.
 *
 * The result goes into tests/fixtures/front-door/banner.json: per cell
 * (platform, mode, machine) the kind of stdout, the bun version, the runs, the
 * runs with the banner, and the bytes of one such line. A cell of the same
 * platform, mode and machine is replaced; the others stay.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  BANNER,
  REPO,
  baseEnv,
  buildLayout,
  plain,
  prepareHome,
  runOnce,
  runnerVersion,
  type StdoutKind,
} from "./e2e.ts";

export interface Cell {
  platform: string;
  mode: Exclude<StdoutKind, "other">;
  /** The kind of stdout every run of the cell found (STDOUT_KIND in e2e.ts). */
  stdout: StdoutKind;
  machine: string;
  bun: string;
  runs: number;
  /** Runs that never reached the agent and were run again (not counted in `runs`). */
  retried: number;
  withBanner: number;
  /** One banner line as it was written, escape sequences included; null when none was seen. */
  sample: string | null;
}

const OUT = path.join(REPO, "tests", "fixtures", "front-door", "banner.json");
const RUNNER_LINE = / rust \((release|debug)\)\s*$/;

/** The banner line in this output, when it comes before the runner's own line. */
export function bannerOf(stdout: string): string | null {
  const raw = stdout.split("\n");
  const lines = raw.map(plain);
  const banner = lines.findIndex((l) => BANNER.test(l));
  if (banner === -1) return null;
  const runner = lines.findIndex((l) => RUNNER_LINE.test(l) && !BANNER.test(l));
  return runner === -1 || banner < runner ? raw[banner]!.replace(/\r$/, "") : null;
}

function option(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? fallback : process.argv[i + 1];
}

async function main(): Promise<number> {
  const log = (s: string) => process.stderr.write(`[measure-banner] ${s}\n`);
  const runner = option("--runner");
  const machine = option("--machine");
  if (!runner || !machine) {
    log(
      "usage: bun tests/front-door/measure-banner.ts --runner <agent-yes runner> --machine <name> [--runs 200] [--modes terminal,socket,fifo]",
    );
    return 2;
  }
  const runs = Number(option("--runs", "200"));
  const modes = option("--modes", "terminal,socket,fifo")!.split(",") as Cell["mode"][];
  for (const m of modes)
    if (!["terminal", "socket", "fifo"].includes(m)) {
      log(`unknown mode ${m}: terminal, socket or fifo`);
      return 2;
    }
  const version = runnerVersion(path.resolve(runner));
  const layout = buildLayout(path.resolve(runner), version);
  const platform = `${process.platform}-${process.arch}`;
  const cells: Cell[] = [];
  try {
    for (const mode of modes) {
      const cell: Cell = {
        platform,
        mode,
        stdout: mode,
        machine,
        bun: process.versions.bun ?? "none",
        runs: 0,
        retried: 0,
        withBanner: 0,
        sample: null,
      };
      for (let i = 0; i < runs; i++) {
        const home = path.join(layout.T, `home-${mode}-${i}`);
        const work = path.join(layout.T, `work-${mode}-${i}`);
        const kindFile = path.join(layout.T, `kind-${mode}-${i}`);
        prepareHome(home, version);
        mkdirSync(work, { recursive: true });
        // A run that never reached the agent (a starved machine) is run again, not counted.
        let r = await runOnce({
          argv: [path.join(layout.binJs, "ay"), "claude", "--", "probe"],
          env: baseEnv(layout, layout.binJs, home),
          cwd: work,
          home,
          tty: mode === "terminal",
          fifo: mode === "fifo",
          stdoutKindFile: kindFile,
        });
        for (let retry = 0; (r.timedOut || !r.probe) && retry < 3; retry++) {
          log(`run ${i} (${mode}) did not reach the agent; running it again`);
          cell.retried++;
          rmSync(home, { recursive: true, force: true });
          rmSync(work, { recursive: true, force: true });
          prepareHome(home, version);
          mkdirSync(work, { recursive: true });
          r = await runOnce({
            argv: [path.join(layout.binJs, "ay"), "claude", "--", "probe"],
            env: baseEnv(layout, layout.binJs, home),
            cwd: work,
            home,
            tty: mode === "terminal",
            fifo: mode === "fifo",
            stdoutKindFile: kindFile,
          });
        }
        if (r.timedOut || !r.probe)
          throw new Error(`run ${i} (${mode}) did not reach the agent:\n${r.stdout}\n${r.stderr}`);
        const kind = existsSync(kindFile) ? readFileSync(kindFile, "utf8") : "none";
        if (kind !== mode) throw new Error(`run ${i} (${mode}): the command's stdout was ${kind}`);
        rmSync(kindFile, { force: true });
        cell.runs++;
        const line = bannerOf(r.stdout);
        if (line !== null) {
          cell.withBanner++;
          cell.sample ??= line;
        }
        rmSync(home, { recursive: true, force: true });
        rmSync(work, { recursive: true, force: true });
        if ((i + 1) % 50 === 0) log(`${mode}: ${cell.withBanner} of ${cell.runs} with the banner`);
      }
      cells.push(cell);
      log(`${platform} ${mode} on ${machine}: ${cell.withBanner} of ${cell.runs}`);
    }
  } finally {
    rmSync(layout.T, { recursive: true, force: true });
  }
  let file: { pattern: string; cells: Cell[] } = { pattern: BANNER.source, cells: [] };
  try {
    file = JSON.parse(readFileSync(OUT, "utf8"));
  } catch {}
  const key = (c: Cell) => `${c.platform} ${c.mode} ${c.machine}`;
  const mine = new Set(cells.map(key));
  file.pattern = BANNER.source;
  file.cells = [...file.cells.filter((c) => !mine.has(key(c))), ...cells].sort((a, b) =>
    key(a).localeCompare(key(b)),
  );
  writeFileSync(OUT, JSON.stringify(file, null, 2) + "\n");
  log(`wrote ${OUT}`);
  return 0;
}

if (import.meta.main) process.exit(await main());
