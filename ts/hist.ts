/**
 * `ay hist` — CLI surface over {@link ./histStore.ts}.
 *
 * Reads past coding-agent conversations (Claude Code, Codex) that already exist
 * on disk. Distinct from `ay tail`, which follows the live PTY log of a process
 * agent-yes spawned; `ay hist` reads the CLI's own durable transcript, so it
 * still works for sessions that already exited.
 */

import { once } from "node:events";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import yargs from "yargs";
import { installStreamSignals } from "./exitAfterOutput.ts";
import { createHistFollower, histPage, type HistQuery, type HistRecord } from "./histStore.ts";

const DEFAULT_LIMIT = 6;
const DEFAULT_SNIPPET = 600;

const DIM = "\x1b[2m";
const CYAN = "\x1b[36m";
const GREEN = "\x1b[32m";
const RESET = "\x1b[0m";

function shortTime(ts: string | null): string {
  if (!ts) return "??:??";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "??:??";
  const now = Date.now();
  const sameDay = new Date(now).toDateString() === d.toDateString();
  const hhmm = d.toTimeString().slice(0, 5);
  return sameDay ? hhmm : `${d.toISOString().slice(5, 10)} ${hhmm}`;
}

/**
 * Collapse a turn to `max` chars, noting how much was withheld.
 *
 * `color` gates the dim tint on that note. Everything else in the renderer
 * already honours it, but this note hardcoded the escapes — so `ay hist | cat`
 * stayed clean only until a turn was long enough to truncate, i.e. the common
 * case. Defaults true so a direct `snippet()` call keeps its old look.
 */
export function snippet(text: string, max: number, color = true): string {
  const trimmed = text.trim();
  if (max <= 0 || trimmed.length <= max) return trimmed;
  const head = trimmed.slice(0, max);
  const hiddenLines = trimmed.slice(max).split("\n").length;
  const dim = color ? DIM : "";
  const off = color ? RESET : "";
  return `${head}… ${dim}(+${trimmed.length - max} chars, ${hiddenLines} more lines)${off}`;
}

export function renderRecord(r: HistRecord, opts: { color: boolean; max: number }): string {
  const who = r.role === "user" ? "user" : r.source;
  const tint = opts.color ? (r.role === "user" ? CYAN : GREEN) : "";
  const dim = opts.color ? DIM : "";
  const off = opts.color ? RESET : "";
  const body = snippet(r.text, opts.max, opts.color)
    .split("\n")
    .map((l) => `  ${l}`)
    .join("\n");
  // Every Codex filename starts with "rollout-". Show the ID after its
  // timestamp so simultaneous sessions can be distinguished in a terminal.
  const id =
    r.source === "codex"
      ? r.sessionId.replace(/^rollout-(?:\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-)?/, "")
      : r.sessionId;
  const head = `${tint}${who}${off} ${dim}${shortTime(r.ts)} ${id.slice(0, 8)}${off}`;
  return `${head}\n${body}\n`;
}

async function follow(query: HistQuery, format: (r: HistRecord) => string): Promise<number> {
  const poll = createHistFollower(query);
  const controller = new AbortController();
  const { signal } = controller;
  const dispose = installStreamSignals(() => controller.abort());
  try {
    while (!signal.aborted) {
      for (const record of await poll()) {
        if (signal.aborted) break;
        if (process.stdout.write(format(record)) === false) {
          await once(process.stdout, "drain", { signal });
        }
      }
      await sleep(1000, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted || (error as Error).name !== "AbortError") throw error;
  } finally {
    dispose();
  }
  return 0;
}

export async function cmdHist(rest: string[]): Promise<number> {
  const y = yargs(rest)
    .usage(
      "Usage: ay hist [options]\n\n" +
        "Read Claude Code and Codex transcripts, including sessions started outside ay.\n" +
        "Defaults to sessions for the current directory, newest last.\n\n" +
        "Pagination: rerun with --before <cursor> using the cursor printed at the end.",
    )
    .option("n", {
      type: "number",
      default: DEFAULT_LIMIT,
      description: "Initial turns (0 shows all on the page, or only new turns with -f)",
    })
    .option("follow", {
      alias: "f",
      type: "boolean",
      description: "Keep reading new turns from existing and new sessions",
    })
    .option("all", {
      type: "boolean",
      default: false,
      description: "All projects, not just the current directory",
    })
    .option("cwd", { type: "string", description: "Scope to this directory instead of $PWD" })
    .option("source", {
      choices: ["claude", "codex"] as const,
      description: "Only one agent's transcripts",
    })
    .option("role", {
      choices: ["user", "assistant"] as const,
      description: "Only my prompts, or only the agent's replies",
    })
    .option("before", {
      type: "string",
      description: "Cursor: only turns older than this ISO timestamp",
    })
    .option("tools", {
      type: "boolean",
      default: false,
      description: "Include tool calls/results and thinking as markers",
    })
    .option("sidechains", {
      type: "boolean",
      default: false,
      description: "Include Claude sub-agent turns",
    })
    .option("full", { type: "boolean", default: false, description: "Do not truncate turns" })
    .option("json", { type: "boolean", default: false, description: "JSONL for scripts/agents" })
    .help();

  const argv = await y.parse();

  if (argv.follow && argv.before !== undefined) {
    process.stderr.write("ay hist: --before is for paging and cannot be used with --follow\n");
    return 2;
  }
  const dir = argv.cwd || process.cwd();
  const cwd = argv.all ? undefined : path.isAbsolute(dir) ? dir : path.resolve(dir);
  const query: HistQuery = {
    cwd,
    limit: argv.n,
    before: argv.before,
    role: argv.role,
    sources: argv.source ? [argv.source] : undefined,
    includeTools: argv.tools,
    includeSidechains: argv.sidechains,
  };

  const color = process.stdout.isTTY === true;
  const max = argv.full ? 0 : DEFAULT_SNIPPET;
  const format = (r: HistRecord) =>
    argv.json ? JSON.stringify(r) + "\n" : renderRecord(r, { color, max }) + "\n";
  if (argv.follow) return follow(query, format);

  const page = await histPage(query);
  if (!page.records.length) {
    if (argv.json) return 1;
    const where = cwd ? `for ${cwd}` : "on this machine";
    process.stderr.write(
      `no agent conversation history ${where} (scanned ${page.scanned} transcript${
        page.scanned === 1 ? "" : "s"
      }).\n` + (cwd ? `try: ay hist --all\n` : ""),
    );
    return 1;
  }

  for (const r of page.records) process.stdout.write(format(r));

  if (!argv.json && page.cursor) {
    const dim = color ? DIM : "";
    const off = color ? RESET : "";
    process.stderr.write(`${dim}older: ay hist --before ${page.cursor}${off}\n`);
  }
  return 0;
}
