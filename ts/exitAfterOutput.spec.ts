import { spawn, spawnSync, type StdioOptions } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isReaderGone } from "./exitAfterOutput.ts";
import { inboxPath } from "./notifyInbox.ts";
import { hostId } from "./notifyStore.ts";

// What a reader gets depends on how a process ends, so these start real ones.
const posix = process.platform !== "win32";
const has = (runtime: string) => spawnSync(runtime, ["--version"]).status === 0;
const LINES = 12_000; // of 70 characters: more than a pipe or a socket takes

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(tmpdir(), "ay-exit-"));
  const write = (name: string, text: string) => fs.writeFileSync(path.join(dir, name), text);
  const source = fs.readFileSync(path.join(import.meta.dirname, "exitAfterOutput.ts"), "utf8");
  const compilerOptions = { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext };
  write("exitAfterOutput.mjs", ts.transpileModule(source, { compilerOptions }).outputText);
  write(
    "writes.mjs",
    `import { exitAfterOutput, stopOutput } from "./exitAfterOutput.mjs";
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => {});
    if (process.argv[2] === "late") {
      await new Promise((resolve) => setTimeout(resolve, 500));
      process.stderr.write("late\\n");
    }
    process.stdout.write(("-".repeat(69) + "\\n").repeat(${LINES}));
    if (process.argv[2] === "stopped") stopOutput();
    await exitAfterOutput(3);`,
  );

  // Two agents: one with a long log, and one that asks something long.
  const [log, asks] = ["log", "asks"].map((name) => path.join(dir, `${name}.raw.log`));
  write("log.raw.log", ("-".repeat(68) + "\r\n").repeat(LINES));
  write("asks.raw.log", "");
  const input = { command: "x".repeat(200_000) };
  write(
    "asks.events.jsonl",
    JSON.stringify({ type: "needs_permission", reqId: "r", tool: "Bash", input, options: [] }) +
      "\n",
  );
  const agent = {
    cli: "claude",
    cwd: dir,
    status: "active",
    started_at: 1,
    updated_at: Date.now(),
  };
  const event = {
    seq: 1,
    ts: 1,
    host: "box",
    edge: "idle",
    state: "idle",
    question: null,
    parent_pid: process.pid,
    parent_started_at: 1,
    child_pid: 1111,
    cli: "codex",
    cwd: dir,
  };
  vi.stubEnv("AGENT_YES_HOME", dir);
  const inbox = inboxPath(hostId(), process.pid);
  vi.unstubAllEnvs();
  fs.mkdirSync(path.dirname(inbox), { recursive: true });
  fs.writeFileSync(inbox, JSON.stringify(event) + "\n");
  write(
    "pids.jsonl",
    [
      { pid: process.pid, ...agent, log_file: log },
      { pid: process.ppid, ...agent, log_file: asks, mode: "stream" },
    ]
      .map((record) => JSON.stringify(record) + "\n")
      .join(""),
  );
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Starts a command. After 20 s it is killed, with all that it started. */
function start(command: string[], stdio: StdioOptions = ["ignore", "pipe", "pipe"]) {
  const { PATH, SystemRoot } = process.env;
  const env = { PATH, SystemRoot, HOME: dir, USERPROFILE: dir, AGENT_YES_HOME: dir };
  const child = spawn(command[0]!, command.slice(1), { cwd: dir, env, stdio, detached: posix });
  const kill = () => {
    try {
      process.kill(posix ? -child.pid! : child.pid!, "SIGKILL");
    } catch {} // it is gone
  };
  const timer = setTimeout(kill, 20_000);
  const said = { stdout: "", stderr: "" };
  child.stderr!.setEncoding("utf8").on("data", (text) => (said.stderr += text));
  const ended = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      kill();
      resolve({ code, signal });
    }),
  );
  /** Reads what it prints, from now on. */
  const read = async () => {
    child.stdout!.setEncoding("utf8").on("data", (text) => (said.stdout += text));
    return { ...(await ended), ...said };
  };
  return { child, ended, read };
}

/** Starts a command with a pipe that is never read, and sends it the `signal` when that is full. */
async function stalled(command: string[], signal?: NodeJS.Signals) {
  const fifo = path.join(dir, "fifo");
  spawnSync("mkfifo", [fifo]);
  const reader = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  const writer = fs.openSync(fifo, "w");
  try {
    const { child, ended } = start(command, ["ignore", writer, "pipe"]);
    for (let begun = false; !begun && child.exitCode === null; await sleep(500))
      try {
        begun = fs.readSync(reader, Buffer.alloc(1)) > 0;
      } catch {} // nothing there yet
    if (signal) child.kill(signal);
    return await ended;
  } finally {
    fs.closeSync(reader);
    fs.closeSync(writer);
    fs.rmSync(fifo);
  }
}

/** For sh: `script`, in which "$@" is the command. */
const shell = (script: string, command: string[]) => ["sh", "-c", script, "sh", ...command];

it("knows a reader that is gone from a disk that is full", () => {
  const codes = ["EPIPE", "ECONNRESET", "EOF", "ENOSPC"];
  const errors = codes.map((code) => Object.assign(new Error(code), { code }));
  expect(errors.map(isReaderGone)).toEqual([true, true, true, false]);
});

describe.each(["bun", "node"])("a program that ends with exitAfterOutput, in %s", (runtime) => {
  const program = (...args: string[]) => [runtime, "writes.mjs", ...args];
  const there = it.skipIf(!has(runtime));
  const onPosix = it.skipIf(!has(runtime) || !posix);

  there("gives all of it to a reader that takes its time", async () => {
    const { read } = start(program());
    await sleep(1000);
    const { stdout, ...rest } = await read();
    expect(rest).toEqual({ code: 3, signal: null, stderr: "" });
    expect(stdout.length).toBe(LINES * 70);
  });

  onPosix.each([
    ["a pipe", "| (sleep 1; cat)"],
    ["a socket", ""],
  ])("leaves %s open for the next command of a shell", async (_, to) => {
    const { read } = start(shell(`("$@"; echo "next $?") ${to}`, program()));
    await sleep(1000);
    const { stdout, stderr } = await read();
    expect([stdout.slice(LINES * 70), stderr]).toEqual(["next 3\n", ""]);
  });

  onPosix("leaves stderr as it is for the next command of a shell", async () => {
    const script = `(x=$("$@"); head -c 300000 /dev/zero) 2>&1 | (sleep 1; cat)`;
    const { stdout } = await start(shell(script, program())).read();
    expect(stdout.length).toBe(300_000);
  });

  onPosix("ends when its reader does", async () => {
    const script = `("$@"; echo "code $?" >&2) | head -n 1`;
    const { stdout, stderr } = await start(shell(script, program())).read();
    expect([stdout.length, stderr]).toEqual([70, "code 3\n"]);
  });

  onPosix("ends with its own code when nobody reads its errors either", async () => {
    const script = `("$@" 2>&1; echo "code $?" >&3) 3>&2 | true`;
    const { stderr } = await start(shell(script, program("late"))).read();
    expect(stderr).toBe("code 3\n");
  });

  onPosix("ends at a signal while nobody reads", async () => {
    expect(await stalled(program(), "SIGTERM")).toEqual({ code: null, signal: "SIGTERM" });
    // One that came before has ended the command: nothing is waited for.
    expect(await stalled(program("stopped"))).toEqual({ code: 3, signal: null });
  });
});

describe.skipIf(!has("bun"))("ay", () => {
  const ay = (...args: string[]) => ["bun", path.join(import.meta.dirname, "cli.ts"), ...args];
  const [LOG, ASKS] = [process.pid, process.ppid].map(String) as [string, string];

  it("gives all of a long session to a reader that takes its time", async () => {
    const { read } = start(ay("cat", LOG));
    await sleep(2000);
    const { stdout, code } = await read();
    expect([code, stdout.split("\n").length]).toEqual([0, LINES + 1]);
  }, 30_000);

  it.skipIf(!posix)(
    "does so with its help, when others have filled the pipe",
    async () => {
      const script = `(head -c 65536 /dev/zero | tr "\\0" "\\n"; "$@") | (sleep 2; cat)`;
      const { stdout } = await start(shell(script, ay("-h"))).read();
      expect(stdout.trimStart()).toBe((await start(ay("-h")).read()).stdout.trimStart());
    },
    30_000,
  );

  it.skipIf(!posix).each([["remote ls"], ["ls --json"]])(
    "%s gives no error when its reader is gone",
    async (words) => {
      const script = `("$@"; echo "code $?" >&2) | true`;
      const { stderr } = await start(shell(script, ay(...words.split(" ")))).read();
      expect(stderr).toContain("code 0\n");
      expect(stderr).not.toContain("EPIPE");
    },
    30_000,
  );

  it
    .skipIf(!fs.existsSync("/dev/full"))
    .each([
      ["ls --json"],
      ["ls --watch"],
      [`status ${ASKS} --watch`],
      [`tail -f ${LOG}`],
      [`notify watch --parent ${LOG} --since 0 --no-ensure-daemon`],
    ])(
    "%s says that the disk is full",
    async (words) => {
      const command = shell(`"$@" > /dev/full`, ay(...words.split(" ")));
      const { code, stderr } = await start(command).read();
      expect([code, stderr]).toEqual([1, expect.stringMatching(/ENOSPC|No space left/i)]);
    },
    30_000,
  );

  it.skipIf(!posix)("goes on with a watch that the binary began, and does not say so", async () => {
    const script = `AGENT_YES_WAITED='{"agents":[]}' exec "$@"`;
    const { child, read } = start(shell(script, ay("ls", "--watch")));
    child.stdout!.once("data", () => child.kill("SIGINT"));
    const { code, stderr } = await read();
    expect([code, stderr]).toEqual([0, ""]);
  });

  it.skipIf(!posix)("does not say that it found what it did not, when nobody reads", async () => {
    const waits = `until grep -qs "timed out" said; do sleep 0.2; done`;
    const script = `("$@" 2> said; echo "code $?" >&2) | ${waits}`;
    const until = ay("tail", LOG, "-n", `${LINES}`, "--until", "NEVER", "--timeout", "1s");
    expect((await start(shell(script, until)).read()).stderr).toContain("code 2\n");
  });

  // Now it works, and now it asks.
  const SCREENS = ["(esc to interrupt)", "Do you want to proceed?\r\n❯ 1. Yes\r\n  2. No"].map(
    (screen) => `\x1b[2J\x1b[H${screen}`,
  );
  const channel = `"$@" ch mk alpha; "$@" ch send alpha "$(head -c 99999 /dev/zero | tr '\\0' x)"`;
  it.skipIf(!posix).each([
    [`tail -f ${LOG} -n 2`, 0, ["more"]],
    [`tail --until never ${LOG} -n 2`, 2, ["more"]],
    [`tail --until more ${LOG} -n 2`, 0, ["more"]],
    [`tail --until more ${ASKS} -n 2`, 0, ["more"]],
    ["tail --until more REMOTE -n 2", 0, ["more"]],
    [`status ${LOG} --watch --interval 0.5`, 0, SCREENS],
    [`ls ${LOG} --watch`, 0, SCREENS],
  ])(
    "%s ends with its reader, and only a wait that found nothing says so",
    async (words, code, texts) => {
      let i = 0;
      const next = () => `${texts[i++ % texts.length]}\r\n`;
      const writes = setInterval(() => {
        const text = next();
        for (const log of ["log", "asks"])
          fs.appendFileSync(path.join(dir, `${log}.raw.log`), text);
      }, 700);
      const machine = http.createServer((_, response) => {
        const more = setInterval(() => response.write(`data: ${JSON.stringify(next())}\n\n`), 300);
        response.on("close", () => clearInterval(more));
      });
      await once(machine.listen(0, "127.0.0.1"), "listening");
      const { port } = machine.address() as AddressInfo;
      const args = words.replace("REMOTE", `token@127.0.0.1:${port}:beta`).split(" ");
      const script = `("$@"; echo "code $?" >&2) | head -n 1`;
      const { stderr } = await start(shell(script, ay(...args)))
        .read()
        .finally(() => {
          clearInterval(writes);
          machine.closeAllConnections();
          machine.close();
        });
      expect(stderr).toContain(`code ${code}\n`);
    },
    30_000,
  );

  it.skipIf(!posix)(
    "ch tail -f ends with its reader",
    async () => {
      const sends = `for i in 1 2 3 4 5 6; do sleep 1; "$@" ch send alpha "$i"; done`;
      const reads = `("$@" ch tail alpha -f; echo "code $?" >&2) | head -n 1`;
      const script = `"$@" ch mk alpha >&2; (${sends}) > /dev/null 2>&1 & ${reads}`;
      expect((await start(shell(script, ay())).read()).stderr).toContain("code 0\n");
    },
    30_000,
  );

  it("waits longer than a timer can", async () => {
    const { read } = start(ay("tail", "--until", "never", "--timeout", "30d", LOG, "-n", "1"));
    await sleep(1500);
    const late = path.join(dir, "log.raw.log");
    fs.appendFileSync(late, "never\r\nsay never\r\n");
    expect((await read()).stderr).toContain("[until] matched: never");
  }, 30_000);

  it.skipIf(!posix).each([
    ["tail -f", ay("tail", "-f", LOG, "-n", `${LINES}`)],
    ["ch tail -f", shell(`(${channel}) > /dev/null 2>&1; exec "$@" ch tail alpha -f`, ay())],
    ["ls --watch", ay("ls", "--watch")],
    ["status --watch", ay("status", ASKS, "--watch")],
  ])(
    "%s ends at the first Ctrl-C while nobody reads",
    async (_, command) => {
      expect((await stalled(command, "SIGINT")).signal).not.toBe("SIGKILL");
    },
    30_000,
  );
});
