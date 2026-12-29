import { expect, test } from "bun:test";
import { spawn } from "bun-pty";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

// The terminal's size belongs to whoever is looking at it. What the agent's own
// ConPTY announces about ITSELF (`CSI 8 ; rows ; cols t`) must not resize the
// Windows console we print to. See docs/windows-terminal-input.md.
const binary = process.env.AGENT_YES_TEST_BINARY ?? join(homedir(), ".cargo/bin/agent-yes.exe");
const cli = resolve(import.meta.dir, "../dist/cli.js");
const host = resolve(import.meta.dir, "fixtures/windows-wrapper-host.ts");
const probe = resolve(import.meta.dir, "fixtures/windows-size-probe.ts");
const windows = process.platform === "win32";

/** Run `command` in a console of its own; report that console's size around it. */
async function inConsole(
  dir: string,
  command: string[],
  env: Record<string, string> = {},
  onOutput: (output: string, write: (data: string) => void) => void = () => {},
) {
  const sizes = join(dir, "sizes.json");
  const p = spawn(process.execPath, [host, ...command], {
    cwd: dir,
    cols: 100,
    rows: 24,
    env: {
      ...process.env,
      MODE_LOG: sizes,
      PROBE_LOG: join(dir, "probe.json"),
      AGENT_YES_HOME: join(dir, "home"),
      AGENT_YES_NO_UPDATE: "1",
      AGENT_YES_SERVE_PORT: "",
      AGENT_YES_TRAY: "0",
      CY_FORCE_TTY: "1",
      PORT: "",
      ...env,
    },
  });
  let output = "";
  let exited = false;
  p.onData((s) => {
    output += s;
    if (s.includes("\x1b[6n")) p.write("\x1b[1;1R");
    onOutput(output, (data) => p.write(data));
  });
  p.onExit(() => {
    exited = true;
  });
  try {
    const deadline = Date.now() + 25000;
    while (!exited) {
      if (Date.now() > deadline) throw new Error(`PTY timed out: ${JSON.stringify(output)}`);
      await Bun.sleep(20);
    }
    return JSON.parse(readFileSync(sizes, "utf8")) as { sizeBefore: number[]; sizeAfter: number[] };
  } finally {
    if (!exited) {
      await Bun.spawn(["taskkill.exe", "/PID", String(p.pid), "/T", "/F"], {
        stdout: "ignore",
        stderr: "ignore",
      }).exited;
      p.kill();
    }
  }
}

async function inTempDir(body: (dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "ay-conpty-size-"));
  mkdirSync(join(dir, "home"));
  try {
    await body(dir);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows may retain the PTY cwd briefly. */
    }
  }
}

for (const runtime of ["Rust", "TypeScript"])
  test.skipIf(!windows || (runtime === "Rust" && !existsSync(binary)))(
    `${runtime} wrapper: the agent's ConPTY does not resize the console we run in`,
    () =>
      inTempDir(async (dir) => {
        writeFileSync(
          join(dir, ".agent-yes.config.json"),
          JSON.stringify({
            clis: {
              bash: {
                binary: process.execPath,
                defaultArgs: [probe],
                ready: ["PROBE_READY"],
                enter: [],
                noEOL: true,
                promptArg: "last-arg",
              },
            },
          }),
        );
        const { sizeBefore, sizeAfter } = await inConsole(
          dir,
          runtime === "Rust"
            ? [binary, "--cli=bash", "--auto=no", "--robust=false", "--force-tty"]
            : [process.execPath, cli, "--cli=bash", "--no-rust", "--auto=no", "--no-robust"],
        );
        // The agent's own console did change, so there was something to announce.
        expect(JSON.parse(readFileSync(join(dir, "probe.json"), "utf8"))).toEqual([61, 21]);
        expect(sizeBefore).toEqual([100, 24]);
        expect(sizeAfter).toEqual(sizeBefore);
      }),
    40000,
  );

test.skipIf(!windows)(
  "ay attach: a log with the agent's window size does not resize the console we print to",
  () =>
    inTempDir(async (dir) => {
      // An agent whose wrapper predates the filter: its log has the announcements.
      const log = join(dir, "agent.raw.log");
      const fifo = join(dir, "agent.fifo");
      writeFileSync(log, "PROBE_READY\r\n");
      writeFileSync(fifo, "");
      writeFileSync(
        join(dir, "home", "pids.jsonl"),
        JSON.stringify({
          pid: process.pid,
          cli: "bash",
          prompt: null,
          cwd: dir,
          log_file: log,
          fifo_file: fifo,
          status: "active",
          exit_code: null,
          exit_reason: null,
          started_at: Date.now(),
        }) + "\n",
      );
      let sent = false;
      let detached = false;
      const { sizeBefore, sizeAfter } = await inConsole(
        dir,
        [process.execPath, cli, "attach", String(process.pid)],
        // attach looks for a running daemon through the process manager on PATH
        // and in the home directory: keep it away from the developer's own.
        { PATH: join(process.env.SystemRoot!, "System32"), USERPROFILE: dir },
        (output, write) => {
          if (!sent && output.includes("PROBE_READY")) {
            sent = true;
            appendFileSync(log, "\x1b[8;20;60t\x1b[8;21;61tRELAYED\r\n");
          }
          if (!detached && output.includes("RELAYED")) {
            detached = true;
            write("\x1c"); // ctrl-\, attach's detach key
          }
        },
      );
      expect(detached).toBe(true);
      expect(sizeBefore).toEqual([100, 24]);
      expect(sizeAfter).toEqual(sizeBefore);
    }),
  40000,
);
