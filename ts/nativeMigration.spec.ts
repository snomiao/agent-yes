import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  MIGRATION_MARKER,
  migrateOnce,
  type MigrationDeps,
  nativeRoot,
  relinkAfterUpdate,
  type RelinkHost,
  staleScheduleLines,
  type StoredSchedule,
} from "./nativeMigration.ts";
import { _setInstalledPackageForTesting } from "./versionChecker.ts";

// The two modules that migrateOnce reads through when nothing is injected.
// Their real functions read oxmgr's state file and ask a daemon's port: here
// they answer what a test puts into `stored` and `daemon`.
const stored: { schedules: StoredSchedule[] } = { schedules: [] };
const daemon: { version: string | null; asked: number[] } = { version: null, asked: [] };
vi.mock("./schedule.ts", () => ({
  storedSchedules: async () => stored.schedules,
}));
vi.mock("./serve.ts", () => ({
  runningDaemonVersion: async (timeoutMs: number) => {
    daemon.asked.push(timeoutMs);
    return daemon.version;
  },
}));

const base = mkdtempSync(path.join(os.tmpdir(), "ay-native-migration-"));
afterAll(() => {
  _setInstalledPackageForTesting(null);
  rmSync(base, { recursive: true, force: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

let count = 0;
/** A package directory; with `launcher`, that text as its rustify/ay. */
function packageDir(launcher?: string | Uint8Array): string {
  const root = path.join(base, `package-${count++}`);
  mkdirSync(path.join(root, "rustify"), { recursive: true });
  if (launcher !== undefined) writeFileSync(path.join(root, "rustify", "ay"), launcher);
  return root;
}

describe("nativeRoot", () => {
  it("is the installed package's directory when the packer's marker is in it", () => {
    const root = packageDir();
    writeFileSync(path.join(root, "rustify", "package.json"), "{}");
    _setInstalledPackageForTesting({ name: "agent-yes", version: "9.9.9" }, root);

    expect(nativeRoot()).toBe(root);
  });

  it("is null for a package without a launcher: every release so far", () => {
    _setInstalledPackageForTesting({ name: "agent-yes", version: "9.9.9" }, packageDir());

    expect(nativeRoot()).toBeNull();
  });

  it("is null when the installed package was not found on disk", () => {
    _setInstalledPackageForTesting({ name: "agent-yes", version: "9.9.9" }, null);

    expect(nativeRoot()).toBeNull();
  });
});

// Every install and every update puts rustify's launcher, a script, back at
// the command's place. The restart after a self-update runs it once.
describe("relinkAfterUpdate", () => {
  const bun = (platform: NodeJS.Platform): RelinkHost => ({
    platform,
    bun: "1.4.0",
    execPath: "/home/alice/.bun/bin/bun",
  });
  const launcherText = "#!/usr/bin/env bun\n// rustify launcher v5\n";

  it("runs the launcher once with bun, from the package's directory, when it is a script", () => {
    vi.stubEnv("USER_KEY", "from-user");
    vi.stubEnv("UPDATES_ENV", "-XDG_CACHE_HOME");
    for (const platform of ["linux", "darwin"] as const) {
      const root = packageDir(launcherText);
      const run = vi.fn();

      relinkAfterUpdate(root, run as never, bun(platform));

      expect(run, platform).toHaveBeenCalledTimes(1);
      const [file, args, { env, ...options }] = run.mock.calls[0]!;
      expect(file).toBe("/home/alice/.bun/bin/bun");
      expect(args).toEqual([path.join(root, "rustify", "ay"), "--version"]);
      expect(options).toEqual({ cwd: root, stdio: "ignore", timeout: 15_000 });
      // The user's own (ownEnv): where the launcher keeps the command is theirs to say.
      expect(env.USER_KEY).toBe("from-user");
      expect("UPDATES_ENV" in env).toBe(false);
    }
  });

  it("runs nothing when the file is the binary already", () => {
    const run = vi.fn();

    relinkAfterUpdate(
      packageDir(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1])),
      run as never,
      bun("linux"),
    );
    relinkAfterUpdate(packageDir("#"), run as never, bun("linux"));
    relinkAfterUpdate(packageDir(""), run as never, bun("linux"));

    expect(run).not.toHaveBeenCalled();
  });

  it("runs nothing when the file is not there", () => {
    const run = vi.fn();

    relinkAfterUpdate(packageDir(), run as never, bun("linux"));
    relinkAfterUpdate(path.join(base, "no-such-package"), run as never, bun("darwin"));

    expect(run).not.toHaveBeenCalled();
  });

  it("runs nothing on Windows: the package manager's shim starts the launcher there", () => {
    const run = vi.fn();

    relinkAfterUpdate(packageDir(launcherText), run as never, bun("win32"));

    expect(run).not.toHaveBeenCalled();
  });

  it("runs nothing where no bun runs this", () => {
    const run = vi.fn();

    relinkAfterUpdate(packageDir(launcherText), run as never, { ...bun("linux"), bun: undefined });

    expect(run).not.toHaveBeenCalled();
  });

  it("lets the start go on when the run fails", () => {
    const run = vi.fn(() => {
      throw new Error("spawnSync bun ENOENT");
    });

    expect(() =>
      relinkAfterUpdate(packageDir(launcherText), run as never, bun("linux")),
    ).not.toThrow();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("asks this process for its platform, its bun and its path when it is given none", () => {
    const run = vi.fn();
    const root = packageDir(launcherText);

    relinkAfterUpdate(root, run as never);

    // Once where bun runs the suite on Linux or macOS, else not at all.
    expect(run.mock.calls.length).toBeLessThanOrEqual(1);
    for (const call of run.mock.calls) {
      expect(call).toEqual([
        process.execPath,
        [path.join(root, "rustify", "ay"), "--version"],
        { cwd: root, env: expect.any(Object), stdio: "ignore", timeout: 15_000 },
      ]);
    }
    // Without a `run` of its own it would start a process: here there is nothing to start.
    expect(() => relinkAfterUpdate(packageDir())).not.toThrow();
  });
});

const bunPath = "/home/alice/.bun/bin/bun";
const linkPath = "/home/alice/.bun/bin/ay";
const entryPath = "/home/alice/.bun/install/global/node_modules/agent-yes/dist/agent-yes.js";
const staleLine = (name: string, short: string) =>
  `[agent-yes]   schedule ${name} still starts ay through bun and no longer runs: remove it with "ay schedule remove ${short}" and make it again with "ay schedule" (that runs it once at once)`;

describe("staleScheduleLines", () => {
  const native = (file: string) => file === linkPath;

  it("names a schedule whose stored `ay` is a native command now", () => {
    expect(
      staleScheduleLines(
        [
          {
            name: "agent-yes-cron-claude-1a2b3c",
            words: [bunPath, linkPath, "claude", "--", "run the checks"],
          },
        ],
        native,
      ),
    ).toEqual([staleLine("agent-yes-cron-claude-1a2b3c", "claude-1a2b3c")]);
  });

  it("leaves a schedule that stores the JavaScript entry, as every one made since does", () => {
    expect(
      staleScheduleLines(
        [{ name: "agent-yes-cron-codex-4d5e6f", words: [bunPath, entryPath, "codex"] }],
        native,
      ),
    ).toEqual([]);
  });

  it("looks at entries of `ay schedule` only", () => {
    expect(
      staleScheduleLines(
        [
          { name: "agent-yes", words: [bunPath, linkPath, "serve"] },
          { name: "other-job", words: [bunPath, linkPath] },
        ],
        native,
      ),
    ).toEqual([]);
  });

  // `ay claude …` is what a schedule stores when no `ay` was on PATH. Its
  // second word is the CLI's name. Taken for a path it would be looked up in
  // the working directory, where a package.json makes any name a "command".
  it("does not take a word that is no path for the stored `ay`", () => {
    const asked: string[] = [];
    const everything = (file: string) => {
      asked.push(file);
      return true;
    };

    expect(
      staleScheduleLines(
        [
          { name: "agent-yes-cron-claude-aaaaaa", words: ["ay", "claude", "--", "hello"] },
          { name: "agent-yes-cron-claude-bbbbbb", words: ["ay"] },
          { name: "agent-yes-cron-claude-cccccc", words: [] },
        ],
        everything,
      ),
    ).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("asks ts/ayScript.ts when it is given no test of its own", () => {
    // Regular files only, so that it runs on Windows too.
    const root = packageDir("\x7fELF");
    writeFileSync(path.join(root, "rustify", "package.json"), "{}");
    const command = path.join(root, "rustify", "ay");
    const script = path.join(root, "agent-yes.js");
    writeFileSync(script, "");

    expect(
      staleScheduleLines([
        { name: "agent-yes-cron-claude-111111", words: [bunPath, command, "claude"] },
        { name: "agent-yes-cron-claude-222222", words: [bunPath, script, "claude"] },
      ]),
    ).toEqual([staleLine("agent-yes-cron-claude-111111", "claude-111111")]);
  });
});

describe("migrateOnce", () => {
  const stale: StoredSchedule = {
    name: "agent-yes-cron-claude-1a2b3c",
    words: [bunPath, linkPath, "claude", "--", "run the checks"],
  };
  const header = "[agent-yes] ay is a native program now. Check what was set up before that:";
  const daemonLine =
    '[agent-yes]   serve daemon v1.320.2 is older than this install (v9.9.9): restart it with "ay serve restart"';

  /** Everything migrateOnce touches, in memory, with a record of what it did. */
  function world(over: Partial<MigrationDeps> = {}) {
    const files = new Map<string, string>();
    const said: string[] = [];
    const slept: number[] = [];
    const calls = { listSchedules: 0, daemonVersion: 0 };
    const marker = path.join("/home/alice", ".agent-yes", MIGRATION_MARKER);
    const deps: MigrationDeps = {
      homedir: () => "/home/alice",
      exists: (file) => files.has(file),
      writeFile: (file, text) => {
        files.set(file, text);
      },
      listSchedules: async () => {
        calls.listSchedules++;
        return [];
      },
      atCommandPlace: (file) => file === linkPath,
      daemonVersion: async () => {
        calls.daemonVersion++;
        return null;
      },
      installedVersion: () => "9.9.9",
      say: (text) => {
        said.push(text);
      },
      isTTY: () => false,
      sleep: async (ms) => {
        slept.push(ms);
      },
      ...over,
    };
    return { deps, files, said, slept, calls, marker };
  }

  it("writes the marker and says nothing when nothing is stale", async () => {
    const w = world();

    await migrateOnce("/x/node_modules/agent-yes", w.deps);

    expect(w.said).toEqual([]);
    expect(w.slept).toEqual([]);
    expect([...w.files]).toEqual([[w.marker, "9.9.9\n"]]);
    expect(w.calls).toEqual({ listSchedules: 1, daemonVersion: 1 });
  });

  it("names a stale schedule, then does nothing on the second call", async () => {
    const w = world({ listSchedules: async () => [stale] });

    await migrateOnce("/x/node_modules/agent-yes", w.deps);

    expect(w.said).toEqual([
      `${header}\n${staleLine("agent-yes-cron-claude-1a2b3c", "claude-1a2b3c")}\n`,
    ]);
    expect(w.files.get(w.marker)).toBe("9.9.9\n");

    const again = world({
      exists: w.deps.exists,
      listSchedules: async () => {
        throw new Error("the second call must not look");
      },
    });
    await migrateOnce("/x/node_modules/agent-yes", again.deps);

    expect(again.said).toEqual([]);
    expect(again.calls.daemonVersion).toBe(0);
    expect([...again.files]).toEqual([]);
  });

  it("names a serve daemon that still runs an older version", async () => {
    const w = world({ daemonVersion: async () => "1.320.2" });

    await migrateOnce("/x/node_modules/agent-yes", w.deps);

    expect(w.said).toEqual([`${header}\n${daemonLine}\n`]);
    expect(w.files.get(w.marker)).toBe("9.9.9\n");
  });

  it("says the schedules first, then the daemon, in one notice", async () => {
    const w = world({ listSchedules: async () => [stale], daemonVersion: async () => "1.320.2" });

    await migrateOnce("/x/node_modules/agent-yes", w.deps);

    expect(w.said).toEqual([
      `${header}\n${staleLine("agent-yes-cron-claude-1a2b3c", "claude-1a2b3c")}\n${daemonLine}\n`,
    ]);
  });

  it("says nothing of a daemon that runs this version, or a newer one", async () => {
    for (const running of ["9.9.9", "9.10.0", "not a version"]) {
      const w = world({ daemonVersion: async () => running });

      await migrateOnce("/x/node_modules/agent-yes", w.deps);

      expect(w.said, running).toEqual([]);
      expect(w.files.get(w.marker), running).toBe("9.9.9\n");
    }
  });

  it("holds the notice for a moment on a terminal, and only a notice", async () => {
    const order: string[] = [];
    const shown = world({
      listSchedules: async () => [stale],
      isTTY: () => true,
      say: () => {
        order.push("say");
      },
      sleep: async (ms) => {
        order.push(`sleep ${ms}`);
      },
      writeFile: () => {
        order.push("marker");
      },
    });
    await migrateOnce("/x/node_modules/agent-yes", shown.deps);
    expect(order).toEqual(["say", "sleep 2500", "marker"]);

    const quiet = world({ isTTY: () => true });
    await migrateOnce("/x/node_modules/agent-yes", quiet.deps);
    expect(quiet.slept).toEqual([]);

    const piped = world({ listSchedules: async () => [stale] });
    await migrateOnce("/x/node_modules/agent-yes", piped.deps);
    expect(piped.said.length).toBe(1);
    expect(piped.slept).toEqual([]);
  });

  it("still writes the marker when the schedules cannot be listed", async () => {
    const w = world({
      listSchedules: async () => {
        throw new Error("state.json: EACCES");
      },
      daemonVersion: async () => "1.320.2",
    });

    await migrateOnce("/x/node_modules/agent-yes", w.deps);

    expect(w.said).toEqual([`${header}\n${daemonLine}\n`]);
    expect(w.files.get(w.marker)).toBe("9.9.9\n");
  });

  it("still names the schedules and writes the marker when the daemon cannot be asked", async () => {
    const w = world({
      listSchedules: async () => [stale],
      daemonVersion: async () => {
        throw new Error("ECONNRESET");
      },
    });

    await migrateOnce("/x/node_modules/agent-yes", w.deps);

    expect(w.said.length).toBe(1);
    expect(w.said[0]).toContain("agent-yes-cron-claude-1a2b3c");
    expect(w.files.get(w.marker)).toBe("9.9.9\n");
  });

  it("still writes the marker when the notice cannot be written", async () => {
    const w = world({
      listSchedules: async () => [stale],
      say: () => {
        throw new Error("EPIPE");
      },
    });

    await migrateOnce("/x/node_modules/agent-yes", w.deps);

    expect(w.files.get(w.marker)).toBe("9.9.9\n");
  });

  it("never stops the start: not when the marker cannot be written, nor when there is no home", async () => {
    const readOnly = world({
      writeFile: () => {
        throw new Error("EROFS");
      },
    });
    await expect(migrateOnce("/x/node_modules/agent-yes", readOnly.deps)).resolves.toBeUndefined();
    // Nothing was written, so the next start tries again.
    expect(readOnly.calls).toEqual({ listSchedules: 1, daemonVersion: 1 });

    const homeless = world({
      homedir: () => {
        throw new Error("no home directory");
      },
    });
    await expect(migrateOnce("/x/node_modules/agent-yes", homeless.deps)).resolves.toBeUndefined();
    expect(homeless.calls).toEqual({ listSchedules: 0, daemonVersion: 0 });
  });

  // Only the home directory is given: the file system, stderr and the clock
  // are this process's, and the two readers are the mocked modules. (The home
  // directory is never taken from this process: a test must not write into
  // the real one, and bun does not follow a HOME that changed after its start.)
  describe("with what the process gives it", () => {
    const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    /** A home directory of its own; with `agentYes`, the directory the marker goes into. */
    function home(agentYes = true): { dir: string; deps: Partial<MigrationDeps> } {
      const dir = path.join(base, `home-${count++}`);
      mkdirSync(agentYes ? path.join(dir, ".agent-yes") : dir, { recursive: true });
      return { dir, deps: { homedir: () => dir } };
    }
    const setTTY = (on: boolean) =>
      Object.defineProperty(process.stdout, "isTTY", { value: on, configurable: true });
    afterEach(() => {
      if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
      stored.schedules = [];
      daemon.version = null;
      daemon.asked = [];
    });

    it("writes the marker into ~/.agent-yes and asks the daemon for two seconds at most", async () => {
      const { dir, deps } = home();
      _setInstalledPackageForTesting({ name: "agent-yes", version: "9.9.9" });
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      setTTY(false);

      await migrateOnce("/x/node_modules/agent-yes", deps);

      const marker = path.join(dir, ".agent-yes", "native-migration-1");
      expect(readFileSync(marker, "utf8")).toBe("9.9.9\n");
      expect(daemon.asked).toEqual([2000]);
      expect(stderr).not.toHaveBeenCalled();

      // The marker is there: the next start reads nothing.
      daemon.version = "1.320.2";
      await migrateOnce("/x/node_modules/agent-yes", deps);
      expect(daemon.asked).toEqual([2000]);
      expect(stderr).not.toHaveBeenCalled();
    });

    it("says the notice on stderr and keeps it up on a terminal", async () => {
      const { dir, deps } = home();
      _setInstalledPackageForTesting({ name: "agent-yes", version: "9.9.9" });
      // The stored `ay` is a file of this test at a command's place.
      const root = packageDir("\x7fELF");
      writeFileSync(path.join(root, "rustify", "package.json"), "{}");
      const command = path.join(root, "rustify", "ay");
      stored.schedules = [
        { name: "agent-yes-cron-claude-1a2b3c", words: [bunPath, command, "claude"] },
      ];
      daemon.version = "1.320.2";
      const written: string[] = [];
      vi.spyOn(process.stderr, "write").mockImplementation((text) => {
        written.push(String(text));
        return true;
      });
      setTTY(true);
      // Loaded before the clock is replaced: only the wait itself runs on it.
      await import("./schedule.ts");
      await import("./serve.ts");
      vi.useFakeTimers({ toFake: ["setTimeout"] });

      let done = false;
      const running = migrateOnce("/x/node_modules/agent-yes", deps).then(() => {
        done = true;
      });
      for (let turn = 0; turn < 500 && written.length === 0; turn++)
        await new Promise((resolve) => setImmediate(resolve));
      // The notice is out and the marker is not: the two and a half seconds run.
      expect(written.length).toBe(1);
      await vi.advanceTimersByTimeAsync(2499);
      expect(done).toBe(false);
      expect(existsSync(path.join(dir, ".agent-yes", "native-migration-1"))).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await running;

      expect(written).toEqual([
        `${header}\n${staleLine("agent-yes-cron-claude-1a2b3c", "claude-1a2b3c")}\n${daemonLine}\n`,
      ]);
      expect(readFileSync(path.join(dir, ".agent-yes", "native-migration-1"), "utf8")).toBe(
        "9.9.9\n",
      );
    });

    it("tries again at the next start when ~/.agent-yes is not there to write into", async () => {
      const { dir, deps } = home(false);
      _setInstalledPackageForTesting({ name: "agent-yes", version: "9.9.9" });
      setTTY(false);

      await migrateOnce("/x/node_modules/agent-yes", deps);
      await migrateOnce("/x/node_modules/agent-yes", deps);

      expect(existsSync(path.join(dir, ".agent-yes"))).toBe(false);
      expect(daemon.asked).toEqual([2000, 2000]);
    });
  });
});
