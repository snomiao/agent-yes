import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it.skipIf(process.platform === "win32")(
  "reports an EXIT webhook rejection before closing terminal output",
  async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-exit-webhook-"));
    const statuses: string[] = [];
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      statuses.push(url.searchParams.get("message")?.split(" ")[0] ?? "");
      response.writeHead(503).end();
    });

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing webhook address");

      await writeFile(path.join(dir, "claude"), "#!/bin/sh\nsleep 1\n", { mode: 0o755 });
      const webhook = `http://127.0.0.1:${address.port}/synthetic?message=%s`;
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        AGENT_YES_HOME: path.join(dir, "state"),
        AGENT_YES_TRUST_CWD: "1",
        AGENT_YES_MESSAGE_WEBHOOK: webhook,
        PATH: `${dir}:${process.env.PATH}`,
      };
      delete env.AGENT_YES_PID;

      const { stdout, stderr } = await promisify(execFile)(
        "bun",
        [path.resolve("ts/cli.ts"), "--no-rust", "--cli", "claude", "--no-swarm-hint"],
        { cwd: dir, env, timeout: 10_000 },
      );
      expect(statuses).toContain("[EXIT]");
      expect(stdout + stderr).toContain("Failed to notify EXIT: HTTP 503");
      expect(stdout + stderr).not.toContain("/synthetic?message=");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
  15_000,
);
