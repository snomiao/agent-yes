import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, chmod, rm } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";

it.skipIf(process.platform === "win32").each([true, false])(
  "the TS approval card emits only the expected bytes with auto-yes=%s",
  async (enabled) => {
    await mkdir("tmp", { recursive: true });
    const dir = await mkdtemp(path.resolve("tmp/approval-pty-"));
    try {
      const bin = path.join(dir, "bin");
      await mkdir(bin);
      const mock = path.join(bin, "agy");
      const receipt = path.join(dir, "receipt");
      await writeFile(
        mock,
        `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
process.stdin.setRawMode(true);
let received = Buffer.alloc(0);
process.stdin.on("data", (data) => { received = Buffer.concat([received, data]); });
process.stdout.write("\\x1b[2J\\x1b[HRunning\\r\\n┃ worker needs approval for Bash\\r\\n┃ Bash(echo sample)\\r\\n┃ ctrl+k approve · alt+j manage\\r\\n> ");
setTimeout(() => process.stdout.write("\\x1b[HRunning 2s"), 500);
setTimeout(() => process.stdout.write("\\x1b[HRunning 3s"), 1000);
setTimeout(() => {
  writeFileSync(process.env.AY_TEST_CAPTURE, received.toString("hex"));
  process.exit(0);
}, 2500);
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
      const result = await new Promise<{ code: number | null; output: string }>(
        (resolve, reject) => {
          const proc = spawn(
            "bun",
            [
              path.resolve("ts/cli.ts"),
              "--no-rust",
              "--cli",
              "agy",
              "--no-robust",
              "--no-swarm-hint",
              `--auto=${enabled ? "yes" : "no"}`,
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
        },
      );
      expect(result.code, result.output).toBe(0);
      expect(await readFile(receipt, "utf8")).toBe(enabled ? "0b" : "");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  15000,
);
