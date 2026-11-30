import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, chmod, rm } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";

it.skipIf(process.platform === "win32")(
  "the TS wrapper sends only Alt+M to an advertised queued row",
  async () => {
    await mkdir("tmp", { recursive: true });
    const dir = await mkdtemp(path.resolve("tmp/altm-pty-"));
    try {
      const bin = path.join(dir, "bin");
      await mkdir(bin);
      const mock = path.join(bin, "agy");
      await writeFile(
        mock,
        `#!/usr/bin/env node
process.stdin.setRawMode(true);
let received = Buffer.alloc(0);
let timer;
process.stdin.on("data", (data) => {
  if (!received.length) process.stdout.write("\\x1b[2J\\x1b[HWorking\\r\\n");
  received = Buffer.concat([received, data]);
  clearTimeout(timer);
  timer = setTimeout(() => {
    process.stdout.write("\\r\\nSHORTCUT_HEX:" + received.toString("hex") + "\\r\\n");
    process.exit(0);
  }, 1500);
});
process.stdout.write("\\x1b[2J\\x1b[HRunning command...\\r\\n▸ synthetic message (alt+m to send immediately)\\r\\n> ");
setTimeout(() => process.exit(2), 5000);
`,
      );
      await chmod(mock, 0o755);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        AGENT_YES_HOME: path.join(dir, "home"),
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
      expect(result.output).toContain("SHORTCUT_HEX:1b6d");
      expect(result.output).not.toMatch(/SHORTCUT_HEX:1b6d[0-9a-f]/);
      expect(result.code).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  15000,
);
