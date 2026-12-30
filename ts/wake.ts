// `ay wake <dir> <cli> [cli args…] [--] <prompt>`: get a prompt to the agent in a
// directory whether or not one is running (#731). Awake: send it, like `ay send`, to
// every live <cli> agent started in exactly that directory. Not awake: start one in the
// background there, like `ay <cli> "prompt"`.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { lock } from "proper-lockfile";
import { agentYesHome } from "./agentYesHome.ts";
import type { GlobalPidRecord } from "./globalPidIndex.ts";
import { selfEnv } from "./ownEnv.ts";

export const WAKE_USAGE = `Usage: ay wake <dir> <cli> [cli args…] [--] <prompt|->

Send <prompt> to the <cli> agents running in <dir>, or start one there if none is.
'.' is the current directory. Only agents started in exactly that directory match.

  ay wake . claude "run the tests"
  ay wake ../api codex --model gpt-5 -- "fix the build"    # args for a new agent
  git diff | ay wake . claude -                             # prompt from stdin

Several matching agents all get the message; the agent that runs this command is
skipped. <cli args> only apply when an agent is started. A started agent runs in the
background: follow it with ay tail.

Exit: 0 delivered or started; otherwise as ay send (3 unreachable, 4 or 6 queued).
`;

export type WakeArgs = { dir: string; cli: string; args: string[]; prompt: string };

/** Everything between the cli and `--` is for the cli; without `--`, all of it is the prompt. */
export function parseWakeArgs(rest: string[]): WakeArgs {
  const at = rest.indexOf("--");
  const head = at === -1 ? rest : rest.slice(0, at);
  const [dir, cli, ...more] = head;
  if (!dir || !cli) throw new Error(`needs a directory and a cli\n\n${WAKE_USAGE}`);
  if (dir.startsWith("-") || cli.startsWith("-"))
    throw new Error(`the directory and the cli come first (got '${dir} ${cli}')\n\n${WAKE_USAGE}`);
  // `--model x fix it`: no telling where the flag's value ends and the prompt begins.
  if (at === -1 && more[0] !== "-" && more[0]?.startsWith("-"))
    throw new Error(`with arguments for ${cli}, put the prompt after --`);
  const words = at === -1 ? more : rest.slice(at + 1);
  const prompt = words.join(" ");
  if (!prompt.trim()) throw new Error(`needs a prompt\n\n${WAKE_USAGE}`);
  return { dir, cli, args: at === -1 ? [] : more, prompt };
}

const real = (dir: string) => realpath(dir).catch(() => path.resolve(dir));

/** Live agents of `cli` started in exactly `dir` (a real path). */
export async function wakeTargets<T extends Pick<GlobalPidRecord, "cli" | "cwd">>(
  live: T[],
  dir: string,
  cli: string,
): Promise<T[]> {
  const out: T[] = [];
  for (const r of live) if (r.cli === cli && (await real(r.cwd)) === dir) out.push(r);
  return out;
}

/** One exit code for several sends: a failure first, then queued, then delivered. */
export function wakeExit(codes: number[]): number {
  const queued = (c: number) => c === 4 || c === 6;
  return codes.find((c) => c !== 0 && !queued(c)) ?? codes.find(queued) ?? 0;
}

/**
 * One wake per directory and cli decides at a time: a second one waits until the agent
 * the first started is registered, and then sends to it instead of starting another.
 */
async function withWakeLock<T>(dir: string, cli: string, run: () => Promise<T>): Promise<T> {
  const key = createHash("sha256").update(`${dir}\0${cli}`).digest("hex").slice(0, 16);
  const folder = path.join(agentYesHome(), "wake");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const release = await lock(path.join(folder, key), {
    realpath: false,
    stale: 60_000,
    retries: { retries: 120, factor: 1, minTimeout: 1000, maxTimeout: 1000 },
    // A busy computer can delay the refresh; the default throws outside any caller.
    onCompromised: () => {},
  });
  try {
    return await run();
  } finally {
    await release().catch(() => {});
  }
}

export type WakeDeps = {
  known: Record<string, unknown>;
  isAgent: (cli: string) => boolean;
  live: () => Promise<GlobalPidRecord[]>;
  /** The agent this command runs inside, if any. */
  self: () => Promise<{ pid: number } | null>;
  send: (record: GlobalPidRecord, prompt: string) => Promise<number>;
  /** Start a detached agent in `dir`; resolves once it is registered. */
  start: (dir: string, args: string[]) => Promise<number>;
  readStdin: () => Promise<string>;
};

export async function cmdWake(rest: string[], deps: WakeDeps): Promise<number> {
  if (rest[0] === "-h" || rest[0] === "--help" || rest[0] === "help") {
    process.stdout.write(WAKE_USAGE);
    return 0;
  }
  const { dir: given, cli, args, prompt: text } = parseWakeArgs(rest);
  if (!(await stat(given).catch(() => null))?.isDirectory())
    throw new Error(`'${given}' is not a directory on this machine`);
  const dir = await realpath(given);
  if (!Object.hasOwn(deps.known, cli) || !deps.isAgent(cli))
    throw new Error(
      `'${cli}' is not an agent cli (one of ${Object.keys(deps.known).filter(deps.isAgent).join(", ")})`,
    );
  const prompt = text === "-" ? await deps.readStdin() : text;
  if (!prompt.trim()) throw new Error("refusing an empty prompt (stdin was empty)");

  const awake = async () => wakeTargets(await deps.live(), dir, cli);
  let targets = await awake();
  if (!targets.length) {
    const started = await withWakeLock(dir, cli, async () => {
      targets = await awake();
      return targets.length ? null : deps.start(dir, ["--detach", cli, ...args, "--", prompt]);
    });
    if (started !== null) return started;
  }

  const self = await deps.self();
  const others = targets.filter((r) => r.pid !== self?.pid);
  if (!others.length)
    throw new Error(
      `the only ${cli} agent in ${dir} is the one running this command; nothing to wake`,
    );
  if (args.length)
    process.stderr.write(`ay wake: ${cli} is already running; not using: ${args.join(" ")}\n`);
  const codes: number[] = [];
  for (const r of others)
    codes.push(
      await deps.send(r, prompt).catch((e) => {
        process.stderr.write(`ay wake: pid ${r.pid}: ${(e as Error).message}\n`);
        return 1;
      }),
    );
  return wakeExit(codes);
}

/** What `ay --detach` says when the agent runs but is slow to register (ts/cli.ts). */
export const SLOW_START = /Agent pid (\d+) spawned but never became addressable/;

/** Run `ay --detach …` in `dir`, and outwait an agent that a busy computer registers late. */
export async function startDetached(
  command: string[],
  dir: string,
  registered: (pid: number) => Promise<boolean>,
): Promise<number> {
  const child = spawn(command[0]!, command.slice(1), {
    cwd: dir,
    env: selfEnv(),
    stdio: ["ignore", "inherit", "pipe"],
  });
  let err = "";
  child.stderr.on("data", (chunk: Buffer) => {
    err += chunk;
    process.stderr.write(chunk);
  });
  // `exit`, not `close`: the agent may hold the pipe open for as long as it runs.
  const code = await new Promise<number>((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (c) => setTimeout(() => resolve(c ?? 1), 50));
  });
  child.stderr.destroy();
  const slow = code !== 0 && SLOW_START.exec(err)?.[1];
  if (!slow || !(await registered(Number(slow)))) return code;
  process.stderr.write(`ay wake: pid ${slow} is up now\n`);
  return 0;
}
