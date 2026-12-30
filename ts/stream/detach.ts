import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { detachedChildEnv } from "../forkNested.ts";
import { readGlobalPids, type GlobalPidRecord } from "../globalPidIndex.ts";
import { outside } from "../box/outside.ts";
import { selfEnv } from "../ownEnv.ts";

/** Start a wrapper (TS or native Rust binary) and return once its canonical CLI pid is discoverable. */
export async function detachStream(options: {
  entry: string;
  args: string[];
  cwd: string;
  timeoutMs?: number;
  isBinary?: boolean;
}): Promise<GlobalPidRecord> {
  const dir = path.join(options.cwd, ".agent-yes");
  mkdirSync(dir, { recursive: true });
  const errorFile = path.join(dir, `stream-start-${randomUUID()}.log`);
  const errorFd = openSync(errorFile, "wx", 0o600);
  const start = outside(options.cwd);
  const child = options.isBinary
    ? spawn(options.entry, options.args, {
        cwd: options.cwd,
        detached: true,
        stdio: ["ignore", "ignore", errorFd],
        env: {
          ...detachedChildEnv(process.env),
          AGENT_YES_ATTACH: "1",
          AGENT_YES_NO_CWD_WARN: "1",
        },
      })
    : spawn(process.execPath, [options.entry, ...options.args], {
        cwd: start.cwd,
        detached: true,
        stdio: ["ignore", "ignore", errorFd],
        env: {
          ...detachedChildEnv(selfEnv()),
          ...start.env,
          AGENT_YES_ATTACH: "1",
          AGENT_YES_NO_CWD_WARN: "1",
        },
      });
  closeSync(errorFd);
  let failure: string | undefined;
  child.on("error", (error) => {
    failure = error.message;
  });
  child.on("exit", (code, signal) => {
    failure = `wrapper exited (${signal ?? code})`;
  });
  const startedAt = Date.now();
  const deadline = startedAt + (options.timeoutMs ?? 5000);
  try {
    while (Date.now() < deadline) {
      const record = (await readGlobalPids()).find(
        (record) =>
          child.pid !== undefined &&
          record.wrapper_pid === child.pid &&
          record.started_at >= startedAt - 1000,
      );
      if (record && (record.status !== "exited" || record.exit_code === 0)) return record;
      if (record?.status === "exited") failure = `CLI exited (${record.exit_code})`;
      if (failure) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const detail = (await readFile(errorFile, "utf8").catch(() => "")).trim().slice(-1500);
    // This wrapper was started here; a timeout must not leave a hidden startup running.
    child.kill("SIGTERM");
    throw new Error(
      `Stream launch failed: ${failure ?? "no agent registered within the startup timeout"}${detail ? `\n${detail}` : ""}`,
    );
  } finally {
    child.unref();
  }
}
