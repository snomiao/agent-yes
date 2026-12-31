import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enqueuePending, listPending, pendingDir } from "./composerGuard.ts";
import { appendGlobalPid } from "./globalPidIndex.ts";
import { describeQueuedBehind, formatQueuedBehindReason, runSubcommand } from "./subcommands.ts";

describe("ay send queued-behind blocker hints", () => {
  let home: string;
  let workspace: string;
  let prevHome: string | undefined;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "ay-queue-blocker-home-"));
    workspace = await mkdtemp(path.join(tmpdir(), "ay-queue-blocker-ws-"));
    prevHome = process.env.AGENT_YES_HOME;
    process.env.AGENT_YES_HOME = home;
  });

  afterEach(async () => {
    if (prevHome === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  });

  it("formatQueuedBehindReason formats count, age, and blockers cleanly", () => {
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    const sixHoursAgo = now - 6 * 3600 * 1000;
    const until = now + 42_000;

    expect(
      formatQueuedBehindReason(
        {
          count: 1,
          headQueuedAt: sixHoursAgo,
          usagePace: { waitMs: 42_000, notBefore: until },
          parkedAtPrompt: false,
        },
        now,
      ),
    ).toBe(
      `earlier messages to this agent are still queued (1 message queued ahead, oldest 6h ago; usage-paced for 42s (until ${new Date(until).toISOString()}))`,
    );

    expect(
      formatQueuedBehindReason(
        {
          count: 3,
          headQueuedAt: now - 12 * 60 * 1000,
          usagePace: null,
          parkedAtPrompt: true,
        },
        now,
      ),
    ).toBe(
      "earlier messages to this agent are still queued (3 messages queued ahead, oldest 12m ago; waiting on target prompt)",
    );

    expect(
      formatQueuedBehindReason(
        {
          count: 1,
          headQueuedAt: sixHoursAgo,
          usagePace: { waitMs: 42_000, notBefore: until },
          parkedAtPrompt: true,
        },
        now,
      ),
    ).toBe(
      `earlier messages to this agent are still queued (1 message queued ahead, oldest 6h ago; usage-paced for 42s (until ${new Date(until).toISOString()}); waiting on target prompt)`,
    );

    expect(
      formatQueuedBehindReason(
        {
          count: 1,
          headQueuedAt: now - 5_000,
          usagePace: null,
          parkedAtPrompt: false,
        },
        now,
      ),
    ).toBe(
      "earlier messages to this agent are still queued (1 message queued ahead, oldest 5s ago)",
    );

    // Unreadable head timestamp degrades gracefully without failing.
    expect(formatQueuedBehindReason({ count: 2, headQueuedAt: null }, now)).toBe(
      "earlier messages to this agent are still queued (2 messages queued ahead)",
    );
  });

  it("describeQueuedBehind reports active usage pacing from runtime-<cli>.json", async () => {
    const pid = 1111;
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    const notBefore = now + 42_000;
    await enqueuePending({
      queuedAt: now - 6 * 3600 * 1000,
      pid,
      fifoPath: "/repo/alpha/fifo",
      fullBody: "first",
      trailing: "\r",
      identity: "first",
      record: {},
    });
    const usagePath = path.join(workspace, ".agent-yes", "usage");
    await mkdir(usagePath, { recursive: true });
    await writeFile(
      path.join(usagePath, "runtime-codex.json"),
      JSON.stringify({ validUntil: now + 65_000, notBefore, minIntervalMs: 5_000 }),
    );

    const names = await listPending(pid);
    const reason = await describeQueuedBehind(
      { pid, cli: "codex", cwd: workspace },
      names,
      false,
      now,
    );
    expect(reason).toContain("1 message queued ahead, oldest 6h ago");
    expect(reason).toContain(`usage-paced for 42s (until ${new Date(notBefore).toISOString()})`);
    expect(reason).not.toContain("waiting on target prompt");

    // When BOTH usage-paced and prompt-parked are active, surface both blockers.
    const bothReason = await describeQueuedBehind(
      { pid, cli: "codex", cwd: workspace },
      names,
      true,
      now,
    );
    expect(bothReason).toBe(
      `earlier messages to this agent are still queued (1 message queued ahead, oldest 6h ago; usage-paced for 42s (until ${new Date(notBefore).toISOString()}); waiting on target prompt)`,
    );
  });

  it("describeQueuedBehind reports waiting on target prompt when prompt-parked and not usage-paced", async () => {
    const pid = 1112;
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    await enqueuePending({
      queuedAt: now - 15 * 60 * 1000,
      pid,
      fifoPath: "/repo/alpha/fifo",
      fullBody: "first",
      trailing: "\r",
      identity: "first",
      record: {},
      parkedAtPrompt: true,
    });
    await enqueuePending({
      queuedAt: now - 60 * 1000,
      pid,
      fifoPath: "/repo/alpha/fifo",
      fullBody: "second",
      trailing: "\r",
      identity: "second",
      record: {},
    });
    // Expired runtime pace must NOT hide the prompt blocker.
    const usagePath = path.join(workspace, ".agent-yes", "usage");
    await mkdir(usagePath, { recursive: true });
    await writeFile(
      path.join(usagePath, "runtime-claude.json"),
      JSON.stringify({ validUntil: now - 1000, notBefore: now + 30_000, minIntervalMs: 5_000 }),
    );

    const names = await listPending(pid);
    const reason = await describeQueuedBehind(
      { pid, cli: "claude", cwd: workspace },
      names,
      true,
      now,
    );
    expect(reason).toBe(
      "earlier messages to this agent are still queued (2 messages queued ahead, oldest 15m ago; waiting on target prompt)",
    );
  });

  it("describeQueuedBehind reports queue depth and head age with no blocker when neither is active", async () => {
    const pid = 1113;
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    await enqueuePending({
      queuedAt: now - 30_000,
      pid,
      fifoPath: "/repo/alpha/fifo",
      fullBody: "first",
      trailing: "\r",
      identity: "first",
      record: {},
    });

    const names = await listPending(pid);
    const reason = await describeQueuedBehind(
      { pid, cli: "claude", cwd: workspace },
      names,
      false,
      now,
    );
    expect(reason).toBe(
      "earlier messages to this agent are still queued (1 message queued ahead, oldest 30s ago)",
    );
  });

  it("describeQueuedBehind never fails when pending or runtime files are corrupt or missing", async () => {
    const pid = 1114;
    const dir = pendingDir(pid);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "000000000000001-0000-bad.json"), "{corrupt");
    const usagePath = path.join(workspace, ".agent-yes", "usage");
    await mkdir(usagePath, { recursive: true });
    await writeFile(path.join(usagePath, "runtime-codex.json"), "{corrupt");

    const names = await listPending(pid);
    const reason = await describeQueuedBehind({ pid, cli: "codex", cwd: workspace }, names, false);
    expect(reason).toBe("earlier messages to this agent are still queued (1 message queued ahead)");
  });

  const isUnix = process.platform === "linux" || process.platform === "darwin";

  it.skipIf(!isUnix)(
    "ay send exit 4 includes queue depth, oldest age, and usage-paced blocker end to end",
    async () => {
      const fifo = path.join(workspace, "target.fifo");
      if (spawnSync("mkfifo", [fifo]).status !== 0) return;
      const log = path.join(workspace, "target.log");
      await writeFile(log, "› ready\r\n");

      const now = Date.now();
      const notBefore = now + 45_000;
      await enqueuePending({
        queuedAt: now - 6 * 3600 * 1000,
        pid: process.pid,
        fifoPath: fifo,
        fullBody: "first-queued-msg",
        trailing: "\r",
        identity: "first-queued-msg",
        record: {},
      });
      // Prevent ensureSendDrainer from spawning a detached background child during the test.
      await writeFile(path.join(home, "pending", `${process.pid}.drainer`), `${process.pid}\n`);

      const usagePath = path.join(workspace, ".agent-yes", "usage");
      await mkdir(usagePath, { recursive: true });
      await writeFile(
        path.join(usagePath, "runtime-codex.json"),
        JSON.stringify({ validUntil: now + 65_000, notBefore, minIntervalMs: 5_000 }),
      );

      await appendGlobalPid({
        pid: process.pid,
        cli: "codex",
        prompt: null,
        cwd: workspace,
        log_file: log,
        fifo_file: fifo,
        status: "active",
        exit_code: null,
        exit_reason: null,
        started_at: now - 7 * 3600 * 1000,
      });

      const fd = fs.openSync(fifo, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
      let out = "";
      let err = "";
      const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((c: any) => {
        out += String(c);
        return true;
      });
      const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((c: any) => {
        err += String(c);
        return true;
      });
      try {
        const code = await runSubcommand([
          "bun",
          "cli.js",
          "send",
          String(process.pid),
          "second-queued-msg",
          "--no-wait",
        ]);
        expect(code).toBe(4);
        expect(out).toContain(`QUEUED to pid ${process.pid} (codex)`);
        expect(err).toContain("1 message queued ahead, oldest 6h ago");
        expect(err).toContain("usage-paced for ");
        expect(err).toContain(`until ${new Date(notBefore).toISOString()}`);
        expect(err).toContain("Queued, do not resend.");
      } finally {
        outSpy.mockRestore();
        errSpy.mockRestore();
        fs.closeSync(fd);
      }
    },
  );
});
