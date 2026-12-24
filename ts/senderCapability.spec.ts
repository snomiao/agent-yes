import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { capabilitySender, spawnWithSender } from "./senderCapability.ts";
import type { GlobalPidRecord } from "./globalPidIndex.ts";

describe.skipIf(process.platform === "win32")("sender capability", () => {
  let root: string;
  const exits: (() => void)[] = [];
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "sender-"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const exit of exits.splice(0)) exit();
    rmSync(root, { recursive: true, force: true });
  });

  function launch(pid = process.pid, base = root) {
    const { child, senderTokenHash } = spawnWithSender(
      {},
      (env) => ({
        pid,
        dir: env.TMPDIR!,
        onExit(cb: () => void) {
          exits.push(cb);
        },
      }),
      base,
    );
    const record: GlobalPidRecord = {
      pid,
      wrapper_pid: process.pid,
      cli: "demo",
      cwd: root,
      prompt: null,
      status: "active",
      started_at: Date.now(),
      exit_code: null,
      exit_reason: null,
      log_file: null,
      sender_token_hash: senderTokenHash,
    };
    return { dir: child.dir, record, file: path.join(child.dir, ".ay-sender") };
  }

  it("uses private modes, short sibling paths, and cleans up independently", () => {
    const a = launch();
    const b = launch(process.ppid, a.dir);
    expect(path.dirname(b.dir)).toBe(root);
    expect(path.basename(a.dir).length).toBeLessThanOrEqual(10);
    expect(statSync(a.dir).mode & 0o777).toBe(0o700);
    expect(statSync(a.file).mode & 0o777).toBe(0o600);
    expect(capabilitySender([a.record], a.dir)).toBe(a.record);
    exits.shift()!();
    expect(existsSync(a.dir)).toBe(false);
    expect(capabilitySender([b.record], b.dir)).toBe(b.record);
  });

  it("rejects wrong tokens, stale or mismatched registrations, insecure files and links", () => {
    const a = launch();
    const b = launch();
    expect(capabilitySender([b.record], a.dir)).toBeNull();
    expect(capabilitySender([{ ...a.record, status: "exited" }], a.dir)).toBeNull();
    expect(capabilitySender([{ ...a.record, wrapper_pid: process.ppid }], a.dir)).toBeNull();
    expect(capabilitySender([{ ...a.record, pid: process.ppid }], a.dir)).toBeNull();
    chmodSync(a.dir, 0o755);
    expect(capabilitySender([a.record], a.dir)).toBeNull();
    chmodSync(a.dir, 0o700);
    chmodSync(a.file, 0o644);
    expect(capabilitySender([a.record], a.dir)).toBeNull();
    unlinkSync(a.file);
    symlinkSync(b.file, a.file);
    expect(capabilitySender([b.record], a.dir)).toBeNull();
    unlinkSync(a.file);
    writeFileSync(a.file, "{", { mode: 0o600 });
    expect(capabilitySender([a.record], a.dir)).toBeNull();
  });

  it("preserves the verifier on status writes and drops it on PID reuse", async () => {
    vi.stubEnv("AGENT_YES_HOME", root);
    const { appendGlobalPid, updateGlobalPidStatus, readGlobalPids } =
      await import("./globalPidIndex.ts");
    const { record, dir } = launch();
    await appendGlobalPid(record);
    await updateGlobalPidStatus(record.pid, { status: "idle" });
    expect(capabilitySender(await readGlobalPids(), dir)?.status).toBe("idle");
    await appendGlobalPid({
      ...record,
      started_at: record.started_at + 1,
      sender_token_hash: undefined,
    });
    expect(capabilitySender(await readGlobalPids(), dir)).toBeNull();
  });

  it("cleans an unsuccessful PTY spawn", () => {
    let dir = "";
    expect(() =>
      spawnWithSender(
        {},
        (env) => {
          dir = env.TMPDIR!;
          throw Error("spawn failed");
        },
        root,
      ),
    ).toThrow("spawn failed");
    expect(existsSync(dir)).toBe(false);
  });

  it("resolves both agents in one cwd with no PID environment or usable ps", () => {
    const a = launch();
    const b = launch(process.ppid);
    writeFileSync(
      path.join(root, "pids.jsonl"),
      [a, b].map((x) => JSON.stringify(x.record)).join("\n") + "\n",
    );
    writeFileSync(path.join(root, "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    for (const { dir, record } of [a, b]) {
      const run = spawnSync("bun", [path.resolve("ts/cli.ts"), "whoami", "--json"], {
        cwd: root,
        encoding: "utf8",
        env: { HOME: root, AGENT_YES_HOME: root, PATH: root + ":" + process.env.PATH, TMPDIR: dir },
      });
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(run.stdout).pid).toBe(record.pid);
      expect(run.stdout).not.toContain('"token"');
      expect(run.stdout).not.toContain("sender_token_hash");
    }
  });
});
