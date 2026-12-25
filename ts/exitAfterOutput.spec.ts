import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The real CLI: how its process ends decides what a reader gets.
const skip = process.platform === "win32" || spawnSync("bun", ["--version"]).status !== 0;

describe.skipIf(skip)("ay cat of a long session", () => {
  let home: string;
  beforeAll(() => {
    home = mkdtempSync(path.join(tmpdir(), "ay-exit-"));
    const log_file = path.join(home, "a.raw.log");
    const text = Array.from({ length: 12_000 }, (_, i) => `step ${i + 1} ${"-".repeat(60)}`);
    writeFileSync(log_file, text.join("\r\n") + "\r\n");
    const now = Date.now();
    const agent = { pid: process.pid, cli: "claude", cwd: home, status: "active", log_file };
    writeFileSync(
      path.join(home, "pids.jsonl"),
      JSON.stringify({ ...agent, started_at: now, updated_at: now }) + "\n",
    );
  });
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  it.each([
    ["gives all of it to a reader that takes its time", "| (sleep 1; wc -l)", 12_000],
    ["ends when its reader does", "| head -n 1 | wc -l", 1],
    ["ends on a full disk", "> /dev/full; echo 0", 0],
  ])(
    "%s",
    (_, to, lines) => {
      if (to.includes("/dev/full") && !existsSync("/dev/full")) return;
      const cli = path.join(import.meta.dirname, "cli.ts");
      const { status, stdout } = spawnSync("sh", ["-c", `bun "${cli}" cat ${process.pid} ${to}`], {
        cwd: home,
        env: { PATH: process.env.PATH, HOME: home, AGENT_YES_HOME: home },
        encoding: "utf8",
        timeout: 25_000,
      });
      expect({ status, lines: Number(stdout) }).toEqual({ status: 0, lines });
    },
    30_000,
  );
});
