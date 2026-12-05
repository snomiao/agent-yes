import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ayScriptOnPath } from "./ayScript.ts";
import { staleScheduleLines } from "./nativeMigration.ts";
import {
  sayStaleSchedules,
  scheduleEntry,
  shellQuote,
  storedSchedules,
  toCron,
} from "./schedule.ts";

describe("toCron", () => {
  it("expands HH:MM to a daily cron", () => {
    expect(toCron("10:00")).toBe("0 10 * * *");
    expect(toCron("9:05")).toBe("5 9 * * *");
    expect(toCron("23:59")).toBe("59 23 * * *");
  });
  it("passes through a 5-field cron expression", () => {
    expect(toCron("0 10 * * *")).toBe("0 10 * * *");
    expect(toCron("*/15 * * * 1-5")).toBe("*/15 * * * 1-5");
  });
  it("rejects out-of-range times and malformed specs", () => {
    expect(toCron("25:00")).toBeNull();
    expect(toCron("10:75")).toBeNull();
    expect(toCron("daily")).toBeNull();
    expect(toCron("0 10 * *")).toBeNull(); // only 4 fields
    expect(toCron("")).toBeNull();
  });
});

describe("shellQuote", () => {
  it("wraps in single quotes for oxmgr's shell parsing", () => {
    expect(shellQuote("a b c")).toBe("'a b c'");
  });
  it("escapes embedded single quotes", () => {
    expect(shellQuote("it's a test")).toBe(`'it'\\''s a test'`);
  });
});

// What a schedule stores is run by oxmgr long after `ay schedule` returned:
// `<bun> <entry> <cli> …`. The entry must be a file bun can run, and one that
// the next update does not take away.
describe("scheduleEntry", () => {
  const entry = "/home/alice/.bun/install/global/node_modules/agent-yes/dist/agent-yes.js";
  const realpath = (file: string) => (file === "/home/alice/.bun/bin/ay" ? entry : file);

  it("is the real path of the entry, not the link in a bin directory", () => {
    expect(scheduleEntry(() => "/home/alice/.bun/bin/ay", realpath)).toBe(entry);
    expect(scheduleEntry(() => entry, realpath)).toBe(entry);
  });

  it("keeps the path it was given when that does not resolve", () => {
    const gone = () => {
      throw new Error("ENOENT");
    };
    expect(scheduleEntry(() => "/opt/ay", gone)).toBe("/opt/ay");
  });

  it("is undefined when no `ay` is on PATH, and the schedule then stores a bare `ay`", () => {
    expect(scheduleEntry(() => undefined, realpath)).toBeUndefined();
  });

  // The whole lookup on real files, as cmdSchedule runs it. (No such link on
  // Windows: bun's shim there is a file of its own.)
  it.skipIf(process.platform === "win32")("finds the entry behind the `ay` on PATH", () => {
    const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "ay-schedule-")));
    try {
      const install = (name: string) => {
        const root = path.join(base, name, "node_modules", "agent-yes");
        mkdirSync(path.join(root, "dist"), { recursive: true });
        writeFileSync(path.join(root, "package.json"), "{}");
        writeFileSync(path.join(root, "dist", "agent-yes.js"), "#!/usr/bin/env bun\n");
        mkdirSync(path.join(base, name, "bin"));
        return { root, script: path.join(root, "dist", "agent-yes.js") };
      };

      // Today's package: the command is a link to the script.
      const plain = install("plain");
      const plainLink = path.join(base, "plain", "bin", "ay");
      symlinkSync(plain.script, plainLink);
      expect(scheduleEntry(() => ayScriptOnPath(undefined, () => plainLink))).toBe(plain.script);

      // The packed native package: the command is a link to the native file.
      const native = install("native");
      mkdirSync(path.join(native.root, "rustify"));
      writeFileSync(path.join(native.root, "rustify", "package.json"), "{}");
      writeFileSync(path.join(native.root, "rustify", "ay"), "\x7fELF");
      const nativeLink = path.join(base, "native", "bin", "ay");
      symlinkSync(path.join(native.root, "rustify", "ay"), nativeLink);
      expect(scheduleEntry(() => ayScriptOnPath(undefined, () => nativeLink))).toBe(native.script);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

// `ay schedule list` and `ay schedule <when> <cli>` say which schedules still
// start `ay` through bun although it is a native file now. They read what
// oxmgr keeps from its state file: asking oxmgr itself can start its daemon,
// and with it every schedule.
describe("storedSchedules", () => {
  it("gives the entries `ay schedule` made, and the notice names the stale one by its short name", async () => {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "ay-stored-schedules-")));
    try {
      // The `ay` an old schedule stored: a command's place now.
      mkdirSync(path.join(dir, "node_modules", "agent-yes", "rustify"), { recursive: true });
      writeFileSync(path.join(dir, "node_modules", "agent-yes", "rustify", "package.json"), "{}");
      const command = path.join(dir, "node_modules", "agent-yes", "rustify", "ay");
      writeFileSync(command, "\x7fELF");
      const script = path.join(dir, "node_modules", "agent-yes", "dist", "agent-yes.js");
      const state = path.join(dir, "state.json");
      writeFileSync(
        state,
        JSON.stringify({
          processes: [
            { name: "agent-yes", command: "/x/bun", args: [command, "serve"] },
            { name: "agent-yes-cron-claude-1a2b3c", command: "/x/bun", args: [command, "claude"] },
            { name: "agent-yes-cron-codex-4d5e6f", command: "/x/bun", args: [script, "codex"] },
            { name: "other-job", command: "/x/backup.sh", args: [] },
          ],
        }),
      );

      const schedules = await storedSchedules(state);

      expect(schedules).toEqual([
        { name: "agent-yes-cron-claude-1a2b3c", words: ["/x/bun", command, "claude"] },
        { name: "agent-yes-cron-codex-4d5e6f", words: ["/x/bun", script, "codex"] },
      ]);
      expect(staleScheduleLines(schedules)).toEqual([
        '[agent-yes]   schedule agent-yes-cron-claude-1a2b3c still starts ay through bun and no longer runs: remove it with "ay schedule remove claude-1a2b3c" and make it again with "ay schedule" (that runs it once at once)',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is empty when oxmgr keeps nothing", async () => {
    expect(await storedSchedules(path.join(os.tmpdir(), "ay-no-such-state.json"))).toEqual([]);
  });
});

// `ay schedule list` and `ay schedule <when> <cli>` end with this check. In a
// package without a launcher (every release so far) it must cost nothing: no
// import of ts/serve.ts, no read of oxmgr's state file.
describe("sayStaleSchedules", () => {
  const stale = [{ name: "agent-yes-cron-claude-1a2b3c", words: ["/x/bun", "/x/ay", "claude"] }];

  it("reads nothing and says nothing outside the packed native package", async () => {
    let read = 0;
    const said: string[] = [];
    await sayStaleSchedules(
      () => null,
      async () => {
        read++;
        return stale;
      },
      (t) => said.push(t),
    );
    expect(read).toBe(0);
    expect(said).toEqual([]);
  });

  it("in the native package, names a stale schedule; a failing read says nothing", async () => {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "ay-say-stale-")));
    try {
      mkdirSync(path.join(dir, "node_modules", "agent-yes", "rustify"), { recursive: true });
      writeFileSync(path.join(dir, "node_modules", "agent-yes", "rustify", "package.json"), "{}");
      const command = path.join(dir, "node_modules", "agent-yes", "rustify", "ay");
      writeFileSync(command, "\x7fELF");
      const said: string[] = [];
      const root = () => path.join(dir, "node_modules", "agent-yes");
      await sayStaleSchedules(
        root,
        async () => [{ ...stale[0]!, words: ["/x/bun", command, "claude"] }],
        (t) => said.push(t),
      );
      expect(said).toHaveLength(1);
      expect(said[0]).toContain(
        "schedule agent-yes-cron-claude-1a2b3c still starts ay through bun",
      );
      await sayStaleSchedules(
        root,
        async () => [],
        (t) => said.push(t),
      );
      await sayStaleSchedules(
        root,
        async () => {
          throw new Error("broken state file");
        },
        (t) => said.push(t),
      );
      expect(said).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
