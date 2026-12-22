import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, chmod, rm } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";

async function runPtyShortcutCheck(opts: {
  cli: string;
  initialFrame: string;
  expectedHex: string;
}) {
  await mkdir("tmp", { recursive: true });
  const dir = await mkdtemp(path.resolve(`tmp/${opts.cli}-queued-pty-`));
  try {
    const bin = path.join(dir, "bin");
    await mkdir(bin);
    const mock = path.join(bin, opts.cli);
    const receipt = path.join(dir, "receipt");
    await writeFile(
      mock,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
process.stdin.setRawMode(true);
let received = Buffer.alloc(0);
let timer;
process.stdin.on("data", (data) => {
  if (!received.length) process.stdout.write("\\x1b[2J\\x1b[HWorking\\r\\n");
  received = Buffer.concat([received, data]);
  clearTimeout(timer);
  timer = setTimeout(() => {
    writeFileSync(process.env.AY_TEST_CAPTURE, received.toString("hex"));
    process.stdout.write("\\r\\nSHORTCUT_RECORDED\\r\\n", () => process.exit(0));
  }, 1500);
});
process.stdout.write(${JSON.stringify(opts.initialFrame)});
setTimeout(() => process.exit(2), 5000);
`,
    );
    await chmod(mock, 0o755);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      AGENT_YES_HOME: path.join(dir, "home"),
      AY_TEST_CAPTURE: receipt,
      PATH: `${bin}:${process.env.PATH}`,
    };
    delete env.AGENT_YES_PID;
    const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const proc = spawn(
        "bun",
        [
          path.resolve("ts/cli.ts"),
          "--no-rust",
          "--cli",
          opts.cli,
          "--no-robust",
          "--no-swarm-hint",
        ],
        { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] },
      );
      let output = "";
      proc.stdout.on("data", (data) => {
        output += data.toString();
      });
      proc.stderr.on("data", (data) => {
        output += data.toString();
      });
      const timeout = setTimeout(() => proc.kill("SIGTERM"), 12000);
      proc.on("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      proc.on("close", (code) => {
        clearTimeout(timeout);
        resolve({ code, output });
      });
    });
    // The mock persists the actual bytes it received before exiting. PTY
    // stdout can be dropped during wrapper shutdown, so it is not a receipt.
    expect(result.code, result.output).toBe(0);
    expect(await readFile(receipt, "utf8")).toBe(opts.expectedHex);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it.skipIf(process.platform === "win32")(
  "the TS wrapper sends only Alt+M to an advertised agy queued row",
  async () => {
    await runPtyShortcutCheck({
      cli: "agy",
      initialFrame:
        "\x1b[2J\x1b[HRunning command...\r\n▸ synthetic message (alt+m to send immediately)\r\n> ",
      expectedHex: "1b6d",
    });
  },
  15000,
);

it.skipIf(process.platform === "win32")(
  "the TS wrapper sends only Ctrl+X Ctrl+S to an advertised claude queued hint",
  async () => {
    await runPtyShortcutCheck({
      cli: "claude",
      initialFrame:
        "\x1b[2J\x1b[H  synthetic queued message\r\n  ctrl+x ctrl+s to send now\r\n✻ Working… (5s)\r\n────────\r\n❯ Press up to edit queued messages\r\n────────\r\n",
      expectedHex: "1813",
    });
  },
  15000,
);
