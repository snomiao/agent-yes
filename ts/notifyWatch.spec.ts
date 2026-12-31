import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { inboxPath, watchersDir } from "./notifyInbox.ts";
import { hostId } from "./notifyStore.ts";

afterEach(() => vi.unstubAllEnvs());

// It would keep the daemon, which runs as long as somebody watches.
const skip = process.platform === "win32" || spawnSync("bun", ["--version"]).status !== 0;
it.skipIf(skip)("ends a watch whose reader is gone", { timeout: 30_000 }, async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ay-notify-"));
  vi.stubEnv("AGENT_YES_HOME", home);
  const { pid } = process;
  const inbox = inboxPath(hostId(), pid);
  const tell = (seq: number) => {
    const child = { child_pid: 1111, cli: "codex", cwd: "/repo/beta", edge: "idle", state: "idle" };
    const to = { host: "box", parent_pid: pid, parent_started_at: 5 };
    return appendFile(
      inbox,
      JSON.stringify({ seq, ts: 1, ...to, ...child, question: null }) + "\n",
    );
  };
  const agent = { pid, cli: "claude", cwd: home, status: "active", started_at: 5 };
  let watch: ReturnType<typeof spawn> | undefined;
  try {
    await mkdir(path.dirname(inbox), { recursive: true });
    await writeFile(path.join(home, "pids.jsonl"), JSON.stringify(agent) + "\n");
    await tell(1);
    const args = ["--parent", String(pid), "--since", "0", "--interval", "0.5"];
    watch = spawn(
      "bun",
      [path.resolve("ts/cli.ts"), "notify", "watch", ...args, "--no-ensure-daemon"],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const ended = once(watch, "exit");
    const [text] = await once(watch.stdout!, "data");
    expect(String(text)).toBe("[1] [idle] pid 1111 (codex) /repo/beta\n");
    expect(await readdir(watchersDir())).toEqual([`${pid}.json`]);
    watch.stdout!.destroy();
    for (let seq = 2; watch.exitCode === null && seq < 20; seq++) {
      await tell(seq);
      await sleep(300);
    }
    expect(await ended).toEqual([0, null]);
    expect(await readdir(watchersDir())).toEqual([]);
  } finally {
    if (watch?.exitCode === null) watch.kill("SIGKILL");
    await rm(home, { recursive: true, force: true });
  }
});
