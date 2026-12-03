import { describe, expect, it } from "vitest";
import {
  cleanupPm2Migration,
  finishPm2Migration,
  stopPm2ForMigration,
  type Pm2Migration,
} from "./pm2Migration.ts";

function fixture(
  options: {
    online?: boolean;
    healthy?: boolean;
    replacementExists?: boolean;
    failures?: Record<string, number>;
  } = {},
) {
  const calls: string[] = [];
  const messages: string[] = [];
  let pending = false;
  const migration: Pm2Migration = {
    pm2: "pm2",
    replacement: "oxmgr",
    online: options.online ?? true,
    run: async (args) => {
      const command = args.join(" ");
      calls.push(command);
      return options.failures?.[command] ?? 0;
    },
    verify: async () => options.healthy ?? true,
    replacementExists: async () => options.replacementExists ?? false,
    verifyOriginal: async () => true,
    pending: async (value) => {
      pending = value;
    },
    report: (message) => messages.push(message),
  };
  return { migration, calls, messages, pending: () => pending };
}

describe("PM2 migration transaction", () => {
  it("checks stop before permitting replacement start", async () => {
    const f = fixture({ failures: { "pm2 stop agent-yes": 3 } });
    const code = await stopPm2ForMigration(f.migration);
    if (code === 0) await f.migration.run(["oxmgr", "start", "synthetic-command"]);
    expect(code).toBe(3);
    expect(f.calls).toEqual(["pm2 stop agent-yes"]);
    expect(f.messages.join(" ")).toContain("not started");
  });

  it("leaves an already stopped original untouched", async () => {
    const f = fixture({ online: false });
    expect(await stopPm2ForMigration(f.migration)).toBe(0);
    expect(await finishPm2Migration(f.migration, 3)).toBe(3);
    expect(f.calls).toEqual(["pm2 stop agent-yes"]);
  });

  it("deletes PM2 only after the replacement is verified", async () => {
    const f = fixture();
    expect(await stopPm2ForMigration(f.migration)).toBe(0);
    expect(await finishPm2Migration(f.migration, 0)).toBe(0);
    expect(f.calls).toEqual(["pm2 stop agent-yes", "pm2 delete agent-yes", "pm2 save --force"]);
    expect(f.pending()).toBe(false);
  });

  it("restores an online original when start fails before registration", async () => {
    const f = fixture();
    expect(await finishPm2Migration(f.migration, 3)).toBe(3);
    expect(f.calls).toEqual(["pm2 restart agent-yes"]);
  });

  it("removes an unhealthy replacement before restoring PM2", async () => {
    const f = fixture({ healthy: false, replacementExists: true });
    expect(await finishPm2Migration(f.migration, 0)).toBe(1);
    expect(f.calls).toEqual([
      "oxmgr stop agent-yes",
      "oxmgr delete agent-yes",
      "pm2 restart agent-yes",
    ]);
    expect(f.pending()).toBe(false);
  });

  it.each(["stop", "delete"])(
    "reports failed replacement %s and avoids starting two daemons",
    async (operation) => {
      const f = fixture({
        healthy: false,
        replacementExists: true,
        failures: { [`oxmgr ${operation} agent-yes`]: 4 },
      });
      expect(await finishPm2Migration(f.migration, 0)).toBe(4);
      expect(f.calls).not.toContain("pm2 restart agent-yes");
      expect(f.messages.join(" ")).toContain("not restarted");
    },
  );

  it("surfaces rollback failure", async () => {
    const f = fixture({ failures: { "pm2 restart agent-yes": 5 } });
    expect(await finishPm2Migration(f.migration, 3)).toBe(5);
    expect(f.messages.join(" ")).toContain("service was not restored");
  });

  it("does not treat an unavailable replacement inventory as absence", async () => {
    const f = fixture();
    f.migration.replacementExists = async () => null;
    expect(await finishPm2Migration(f.migration, 3)).toBe(3);
    expect(f.calls).toEqual([]);
    expect(f.messages.join(" ")).toContain("could not determine replacement state");
  });

  it("reports a rollback command that succeeds but leaves PM2 offline", async () => {
    const f = fixture();
    f.migration.verifyOriginal = async () => false;
    expect(await finishPm2Migration(f.migration, 3)).toBe(1);
    expect(f.messages.join(" ")).toContain("service was not restored");
  });

  it("retains cleanup state if PM2 delete fails", async () => {
    const f = fixture({ failures: { "pm2 delete agent-yes": 6 } });
    expect(await finishPm2Migration(f.migration, 0)).toBe(6);
    expect(f.pending()).toBe(true);
    expect(f.calls).toEqual(["pm2 delete agent-yes"]);
  });

  it("retries a failed save even after the original registration is gone", async () => {
    const f = fixture({ failures: { "pm2 save --force": 7 } });
    expect(await finishPm2Migration(f.migration, 0)).toBe(7);
    expect(f.pending()).toBe(true);
    f.migration.run = async (args) => {
      f.calls.push(args.join(" "));
      return 0;
    };
    expect(await cleanupPm2Migration(f.migration, false)).toBe(0);
    expect(f.calls).toEqual(["pm2 delete agent-yes", "pm2 save --force", "pm2 save --force"]);
    expect(f.pending()).toBe(false);
  });
});
