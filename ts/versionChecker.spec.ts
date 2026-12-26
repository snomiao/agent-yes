import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  _setInstalledPackageForTesting,
  checkAndAutoUpdate,
  compareVersions,
  fetchLatestVersion,
  displayVersion,
  detectInstallMethod,
  getInstalledPackage,
  versionString,
} from "./versionChecker.ts";
import { ownInstall, runClean } from "./ownEnv.ts";

vi.mock("execa", () => ({ execaCommand: vi.fn().mockResolvedValue({}) }));
vi.mock("fs/promises", () => ({
  mkdir: vi.fn().mockResolvedValue(undefined),
  readFile: vi.fn(),
  writeFile: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return {
    ...actual,
    // Return false for .git / package.json lookups so neither the dev-checkout
    // guard nor getInstalledPackage's disk read fires during the auto-update tests.
    existsSync: vi.fn(() => false),
    readFileSync: vi.fn(() => {
      throw new Error("readFileSync not stubbed");
    }),
    lstatSync: actual.lstatSync,
    readlinkSync: actual.readlinkSync,
  };
});
// Where this copy is installed decides the package manager (globalInstaller.ts
// has its own spec on real directory layouts). Here it is a global bun install
// by default; tests below change it.
vi.mock("./globalInstaller.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./globalInstaller.ts")>();
  return {
    ...actual,
    findGlobalInstall: vi.fn(),
    canUpdate: vi.fn(),
    versionOf: vi.fn(),
  };
});
vi.mock("child_process", () => ({
  execFileSync: vi.fn(() => {
    // Simulate successful re-exec by throwing an exit-like error
    const err = new Error("re-exec") as any;
    err.status = 0;
    throw err;
  }),
}));

// What the check and the install are run with has its own specs (ownEnv.spec.ts).
vi.mock("./ownEnv.ts", () => ({
  DOTENV_MARK: "UPDATES_ENV_AGENT_YES",
  ownEnv: () => ({}),
  selfEnv: () => ({ HELD_BACK: "1" }),
  ownInstall: vi.fn(),
  runClean: vi.fn(),
}));
const OWN = {
  cwd: "/home/user/.cache/agent-yes",
  env: { PATH: "/usr/bin" },
  blocked: null,
  failureHint: "",
};

/** The registry answers `version`. */
const registrySays = (version: string) => vi.mocked(runClean).mockResolvedValue(version);

describe("versionChecker", () => {
  beforeEach(() => {
    vi.mocked(ownInstall).mockReturnValue(OWN);
    vi.mocked(runClean).mockReset();
  });

  describe("compareVersions", () => {
    it("should return 0 for equal versions", () => {
      expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
      expect(compareVersions("2.3.4", "2.3.4")).toBe(0);
    });

    it("should return 1 when v1 > v2", () => {
      expect(compareVersions("2.0.0", "1.0.0")).toBe(1);
      expect(compareVersions("1.1.0", "1.0.0")).toBe(1);
      expect(compareVersions("1.0.1", "1.0.0")).toBe(1);
    });

    it("should return -1 when v1 < v2", () => {
      expect(compareVersions("1.0.0", "2.0.0")).toBe(-1);
      expect(compareVersions("1.0.0", "1.1.0")).toBe(-1);
      expect(compareVersions("1.0.0", "1.0.1")).toBe(-1);
    });

    it("should handle versions with different segment counts", () => {
      expect(compareVersions("1.0", "1.0.0")).toBe(0);
      expect(compareVersions("1.0.0", "1.0")).toBe(0);
      expect(compareVersions("1.0.1", "1.0")).toBe(1);
      expect(compareVersions("1.0", "1.0.1")).toBe(-1);
    });

    it("does not read a PRERELEASE as older than the release it is ahead of", () => {
      // The downgrade. `checkAndAutoUpdate` installs `latest` whenever this
      // returns < 0, so answering -1 here means installing 1.290.5 OVER
      // 1.290.6-beta and re-execing. Measured on a live fleet: every machine on
      // a prerelease reverted itself on its next invocation.
      expect(compareVersions("1.290.6-beta.719.1", "1.290.5")).toBe(1);
      expect(compareVersions("1.290.5", "1.290.6-beta.719.1")).toBe(-1);
    });

    it("ranks a prerelease below its own release, and prereleases among themselves", () => {
      expect(compareVersions("1.2.3-beta.1", "1.2.3")).toBe(-1);
      expect(compareVersions("1.2.3", "1.2.3-beta.1")).toBe(1);
      // Numeric identifiers compare as numbers, not as text: 2 < 10.
      expect(compareVersions("1.2.3-beta.2", "1.2.3-beta.10")).toBe(-1);
      expect(compareVersions("1.0.0-alpha", "1.0.0-beta")).toBe(-1);
      // A numeric identifier ranks below an alphanumeric one, and a shorter run
      // of identifiers below a longer one sharing its prefix.
      expect(compareVersions("1.0.0-1", "1.0.0-alpha")).toBe(-1);
      expect(compareVersions("1.0.0-alpha", "1.0.0-alpha.1")).toBe(-1);
      expect(compareVersions("1.0.0-beta.1", "1.0.0-beta.1")).toBe(0);
    });

    it("answers 0 — never -1 — for a version it cannot read", () => {
      // "I cannot tell" must not arrive at the caller as "older": the caller's
      // action on -1 is a global install, and its action on 0 is nothing.
      for (const junk of ["latest", "", "next", "^1.2.3", "1.x", "not-a-version"]) {
        expect(compareVersions(junk, "1.0.0")).toBe(0);
        expect(compareVersions("1.0.0", junk)).toBe(0);
      }
    });

    it("orders numbers past 2^53, where Number() would call them equal", () => {
      // The same failure as the NaN this fixes, one order of magnitude out:
      // Number() is exact only below 2^53, so a build counter past it would
      // compare EQUAL to its neighbour and the ordering would silently collapse.
      expect(compareVersions("1.2.3-9007199254740992", "1.2.3-9007199254740993")).toBe(-1);
      expect(compareVersions("1.2.9007199254740993", "1.2.9007199254740992")).toBe(1);
    });

    it("treats leading zeros as the same number, not as text", () => {
      expect(compareVersions("1.02.3", "1.2.3")).toBe(0);
      expect(compareVersions("1.0.0-01", "1.0.0-1")).toBe(0);
      expect(compareVersions("1.0.0-002", "1.0.0-10")).toBe(-1);
    });

    it("ignores build metadata, which takes no part in precedence", () => {
      expect(compareVersions("1.2.3+build.5", "1.2.3")).toBe(0);
      expect(compareVersions("1.2.3+a", "1.2.3+b")).toBe(0);
      expect(compareVersions("v1.2.4", "1.2.3")).toBe(1);
    });
  });

  describe("fetchLatestVersion", () => {
    // The request itself, with real answers: ownEnv.spec.ts.
    it("should return version from npm registry", async () => {
      registrySays("1.2.3");
      expect(await fetchLatestVersion()).toBe("1.2.3");
      expect(vi.mocked(runClean).mock.calls[0]?.[1]).toEqual([
        "https://registry.npmjs.org/agent-yes/latest",
      ]);
      expect(vi.mocked(runClean).mock.calls[0]?.[3]).toEqual({ requestOnly: true });
    });

    it("should return null when the registry gives none", async () => {
      registrySays("");
      expect(await fetchLatestVersion()).toBeNull();
    });

    it("should return null when it cannot be asked", async () => {
      vi.mocked(runClean).mockRejectedValue(new Error("timed out"));
      expect(await fetchLatestVersion()).toBeNull();
    });
  });

  describe("checkAndAutoUpdate", () => {
    beforeEach(async () => {
      vi.clearAllMocks();
      const gi = await import("./globalInstaller.ts");
      vi.mocked(gi.findGlobalInstall).mockReturnValue({
        manager: "bun",
        root: "/home/user/.bun/install/global/node_modules/agent-yes",
      });
      vi.mocked(gi.canUpdate).mockReturnValue(true);
      vi.mocked(gi.versionOf).mockReturnValue(null);
      _setInstalledPackageForTesting(null);
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      // Use a mock for process.exit to prevent actual exit in tests
      vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
      delete process.env.AGENT_YES_NO_UPDATE;
      delete process.env.AGENT_YES_UPDATED;
      delete process.env.BUN_INSTALL;
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("should skip when AGENT_YES_NO_UPDATE is set", async () => {
      process.env.AGENT_YES_NO_UPDATE = "1";
      await checkAndAutoUpdate();
      expect(runClean).not.toHaveBeenCalled();
    });

    it("should skip when running from a git dev checkout", async () => {
      const fs = await import("fs");
      // Make the .git check return true so the dev-checkout guard triggers
      vi.mocked(fs.existsSync).mockReturnValueOnce(true);
      await checkAndAutoUpdate();
      expect(runClean).not.toHaveBeenCalled();
    });

    it("should skip when AGENT_YES_UPDATED matches current version", async () => {
      const pkg = await import("../package.json");
      process.env.AGENT_YES_UPDATED = pkg.default.version;
      await checkAndAutoUpdate();
      expect(runClean).not.toHaveBeenCalled();
    });

    it("does NOT install `latest` over a newer prerelease — the downgrade, end to end", async () => {
      // The comparator tests pin the answer; this pins the ACTION taken on it.
      // With the previous comparator this call ran
      // `bun add -g agent-yes@1.290.5` over 1.290.6-beta and re-execed.
      const { readFile } = await import("fs/promises");
      const { execaCommand } = await import("execa");
      _setInstalledPackageForTesting({ name: "agent-yes", version: "1.290.6-beta.719.1" });
      vi.mocked(readFile).mockResolvedValueOnce(
        JSON.stringify({ checkedAt: Date.now(), latestVersion: "1.290.5" }) as any,
      );
      await checkAndAutoUpdate();
      expect(execaCommand).not.toHaveBeenCalled();
      expect(process.stderr.write).not.toHaveBeenCalled();
    });

    it("still installs a real newer release over a prerelease", async () => {
      // The other direction, so the fix cannot be "never update" in disguise.
      const { readFile } = await import("fs/promises");
      const { execaCommand } = await import("execa");
      _setInstalledPackageForTesting({ name: "agent-yes", version: "1.290.6-beta.719.1" });
      vi.mocked(readFile).mockResolvedValueOnce(
        JSON.stringify({ checkedAt: Date.now(), latestVersion: "1.290.6" }) as any,
      );
      await checkAndAutoUpdate();
      expect(execaCommand).toHaveBeenCalledWith(
        expect.stringContaining("agent-yes@1.290.6"),
        expect.anything(),
      );
    });

    it("takes the right action on versions past 2^53, end to end", async () => {
      // The comparator test pins the ordering; this pins the DECISION made on it.
      // Through `Number` these two are the same float, the comparison answers
      // "equal", and a real available upgrade is silently never installed.
      const { readFile } = await import("fs/promises");
      const { execaCommand } = await import("execa");
      _setInstalledPackageForTesting({ name: "agent-yes", version: "1.2.9007199254740992" });
      vi.mocked(readFile).mockResolvedValueOnce(
        JSON.stringify({
          checkedAt: Date.now(),
          latestVersion: "1.2.9007199254740993",
        }) as any,
      );
      await checkAndAutoUpdate();
      expect(execaCommand).toHaveBeenCalledWith(
        expect.stringContaining("agent-yes@1.2.9007199254740993"),
        expect.anything(),
      );
    });

    it("should use cached result within TTL and not install when up-to-date", async () => {
      const { readFile } = await import("fs/promises");
      vi.mocked(readFile).mockResolvedValueOnce(
        JSON.stringify({ checkedAt: Date.now(), latestVersion: "0.0.1" }) as any,
      );
      await checkAndAutoUpdate();
      expect(runClean).not.toHaveBeenCalled();
      expect(process.stderr.write).not.toHaveBeenCalled();
    });

    it("should install and re-exec from cache when cached version is newer and within TTL", async () => {
      const { readFile } = await import("fs/promises");
      const { execaCommand } = await import("execa");
      const { execFileSync } = await import("child_process");
      vi.mocked(readFile).mockResolvedValueOnce(
        JSON.stringify({ checkedAt: Date.now(), latestVersion: "999.0.0" }) as any,
      );
      await checkAndAutoUpdate();
      expect(execaCommand).toHaveBeenCalled();
      expect(execFileSync).toHaveBeenCalled();
      expect(process.exit).toHaveBeenCalled();
    });

    it("should fetch and write cache when stale, install and re-exec if behind", async () => {
      const { readFile, writeFile } = await import("fs/promises");
      const { execaCommand } = await import("execa");
      const { execFileSync } = await import("child_process");
      vi.mocked(readFile).mockRejectedValueOnce(new Error("no cache"));
      registrySays("999.0.0");
      await checkAndAutoUpdate();
      expect(writeFile).toHaveBeenCalled();
      expect(execaCommand).toHaveBeenCalled();
      expect(execFileSync).toHaveBeenCalled();
    });

    it("should fetch and write cache but not install if up-to-date", async () => {
      const { readFile, writeFile } = await import("fs/promises");
      const { execaCommand } = await import("execa");
      vi.mocked(readFile).mockRejectedValueOnce(new Error("no cache"));
      registrySays("0.0.1");
      await checkAndAutoUpdate();
      expect(writeFile).toHaveBeenCalled();
      expect(execaCommand).not.toHaveBeenCalled();
    });

    it("should silently handle fetch failure", async () => {
      const { readFile } = await import("fs/promises");
      vi.mocked(readFile).mockRejectedValueOnce(new Error("no cache"));
      vi.mocked(runClean).mockRejectedValue(new Error("network error"));
      await expect(checkAndAutoUpdate()).resolves.toBeUndefined();
    });

    /** The registry says 999.0.0, freshly fetched (the cache is empty). */
    async function behindFresh() {
      const { readFile } = await import("fs/promises");
      vi.mocked(readFile).mockRejectedValueOnce(new Error("no cache"));
      registrySays("999.0.0");
    }

    it("installs with npm what npm installed, though bun runs it and BUN_INSTALL is set", async () => {
      // The bug: every command is `#!/usr/bin/env bun` and bun's installer
      // exports BUN_INSTALL, so an npm install's update went to `bun add -g`
      // (a second copy under ~/.bun; the npm copy stayed old).
      process.env.BUN_INSTALL = "/home/user/.bun";
      const gi = await import("./globalInstaller.ts");
      vi.mocked(gi.findGlobalInstall).mockReturnValue({
        manager: "npm",
        root: "/usr/local/lib/node_modules/agent-yes",
      });
      const { execaCommand } = await import("execa");
      await behindFresh();
      await checkAndAutoUpdate();
      expect(vi.mocked(execaCommand).mock.calls[0]?.[0]).toBe("npm install -g agent-yes@999.0.0");
    });

    it("installs with bun what bun installed, and with pnpm what pnpm installed", async () => {
      const gi = await import("./globalInstaller.ts");
      const { execaCommand } = await import("execa");
      await behindFresh();
      await checkAndAutoUpdate();
      expect(vi.mocked(execaCommand).mock.calls[0]?.[0]).toBe("bun add -g agent-yes@999.0.0");

      vi.mocked(execaCommand).mockClear();
      vi.mocked(gi.findGlobalInstall).mockReturnValue({
        manager: "pnpm",
        root: "/home/user/.local/share/pnpm/store/v11/links/@/agent-yes/1.0.0/x/node_modules/agent-yes",
      });
      await behindFresh();
      await checkAndAutoUpdate();
      expect(vi.mocked(execaCommand).mock.calls[0]?.[0]).toBe("pnpm add -g agent-yes@999.0.0");
    });

    it("explains the retired package migration without fetching or replacing commands", async () => {
      _setInstalledPackageForTesting({ name: "claude-yes", version: "1.0.0" });
      const gi = await import("./globalInstaller.ts");
      vi.mocked(gi.findGlobalInstall).mockReturnValue({
        manager: "npm",
        root: "/usr/local/lib/node_modules/claude-yes",
      });
      const { execaCommand } = await import("execa");
      const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      await checkAndAutoUpdate();
      expect(execaCommand).not.toHaveBeenCalled();
      expect(runClean).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("Automatic updates of claude-yes have stopped"),
      );
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("same package manager"));
      warn.mockRestore();
    });

    it("leaves alone a copy that is not a global install (npx/bunx cache, a project's dependency)", async () => {
      const gi = await import("./globalInstaller.ts");
      vi.mocked(gi.findGlobalInstall).mockReturnValue(null);
      const { execaCommand } = await import("execa");
      await behindFresh();
      await checkAndAutoUpdate();
      expect(execaCommand).not.toHaveBeenCalled();
      expect(process.stderr.write).not.toHaveBeenCalled();
    });

    it("does not try an install the user cannot write to; says so once per registry check", async () => {
      const gi = await import("./globalInstaller.ts");
      vi.mocked(gi.findGlobalInstall).mockReturnValue({
        manager: "npm",
        root: "/usr/lib/node_modules/agent-yes",
      });
      vi.mocked(gi.canUpdate).mockReturnValue(false);
      const { execaCommand } = await import("execa");
      await behindFresh();
      await checkAndAutoUpdate();
      expect(execaCommand).not.toHaveBeenCalled();
      expect(process.stderr.write).toHaveBeenCalledWith(
        expect.stringContaining("npm install -g agent-yes@999.0.0"),
      );

      // From the cache, within the hour: nothing is said.
      vi.mocked(process.stderr.write).mockClear();
      const { readFile } = await import("fs/promises");
      vi.mocked(readFile).mockResolvedValueOnce(
        JSON.stringify({ checkedAt: Date.now(), latestVersion: "999.0.0" }) as any,
      );
      await checkAndAutoUpdate();
      expect(execaCommand).not.toHaveBeenCalled();
      expect(process.stderr.write).not.toHaveBeenCalled();
    });

    it("installs outside the directory it was started in, with the user's own settings only", async () => {
      const { execaCommand } = await import("execa");
      await behindFresh();
      await checkAndAutoUpdate();
      expect(vi.mocked(execaCommand).mock.calls[0]?.[1]).toEqual({
        stdio: "inherit",
        cwd: OWN.cwd,
        env: OWN.env,
        extendEnv: false,
      });
    });

    it("installs nothing where those cannot be told from a project's; says so once per registry check", async () => {
      vi.mocked(ownInstall).mockReturnValue({ blocked: "npm started this" });
      const { execaCommand } = await import("execa");
      const { execFileSync } = await import("child_process");
      await behindFresh();
      await checkAndAutoUpdate();
      expect(process.stderr.write).toHaveBeenCalledWith(
        expect.stringMatching(/npm started this.*bun add -g agent-yes@999\.0\.0/),
      );

      // From the cache, within the hour: nothing is said.
      vi.mocked(process.stderr.write).mockClear();
      const { readFile } = await import("fs/promises");
      vi.mocked(readFile).mockResolvedValueOnce(
        JSON.stringify({ checkedAt: Date.now(), latestVersion: "999.0.0" }) as any,
      );
      await checkAndAutoUpdate();
      expect(process.stderr.write).not.toHaveBeenCalled();
      expect(execaCommand).not.toHaveBeenCalled();
      expect(execFileSync).not.toHaveBeenCalled();
    });

    it("does not restart onto the old version when the install put the new one elsewhere (pnpm)", async () => {
      const gi = await import("./globalInstaller.ts");
      _setInstalledPackageForTesting({ name: "agent-yes", version: "1.0.0" });
      vi.mocked(gi.versionOf).mockReturnValue("1.0.0");
      const { execaCommand } = await import("execa");
      const { execFileSync } = await import("child_process");
      await behindFresh();
      await checkAndAutoUpdate();
      expect(execaCommand).toHaveBeenCalled();
      expect(execFileSync).not.toHaveBeenCalled();
      expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining("next start"));
    });

    it("restarts when the script it runs is the new version now (npm, bun)", async () => {
      const gi = await import("./globalInstaller.ts");
      vi.mocked(gi.versionOf).mockReturnValue("999.0.0");
      const { execFileSync } = await import("child_process");
      await behindFresh();
      await checkAndAutoUpdate();
      // It says that nothing is marked: see startEnv in ownEnv.ts.
      const env = {
        HELD_BACK: "1",
        AGENT_YES_UPDATED: "999.0.0",
        UPDATES_ENV_AGENT_YES: "",
      };
      expect(vi.mocked(execFileSync).mock.calls[0]?.[2]).toMatchObject({ env });
    });

    it.each([true, false])(
      "only explains an omitted sign-in variable when the install fails (failed: %s)",
      async (failed) => {
        const { execaCommand } = await import("execa");
        const failureHint = " The install ran without ACME_TOKEN.";
        vi.mocked(ownInstall).mockReturnValue({ ...OWN, failureHint });
        if (failed) vi.mocked(execaCommand).mockRejectedValueOnce(new Error("install failed"));
        await behindFresh();
        await checkAndAutoUpdate();
        expect(execaCommand).toHaveBeenCalledOnce();
        const diagnostic = expect.stringContaining(failureHint);
        if (failed) expect(process.stderr.write).toHaveBeenCalledWith(diagnostic);
        else expect(process.stderr.write).not.toHaveBeenCalledWith(diagnostic);
      },
    );

    it("should print error and not throw when install fails", async () => {
      const { readFile } = await import("fs/promises");
      const { execaCommand } = await import("execa");
      vi.mocked(readFile).mockRejectedValueOnce(new Error("no cache"));
      registrySays("999.0.0");
      vi.mocked(execaCommand).mockRejectedValueOnce(new Error("install failed"));
      await expect(checkAndAutoUpdate()).resolves.toBeUndefined();
      expect(process.stderr.write).toHaveBeenCalledWith(
        expect.stringContaining("Auto-update failed"),
      );
    });
  });

  describe("displayVersion", () => {
    beforeEach(() => {
      vi.spyOn(console, "log").mockImplementation(() => {});
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("should log update available when behind", async () => {
      registrySays("999.0.0");

      await displayVersion();

      expect(console.log).toHaveBeenCalledWith(expect.stringContaining("update available"));
    });

    it("should log latest when versions match", async () => {
      const pkg = await import("../package.json");
      registrySays(pkg.default.version);

      await displayVersion();

      expect(console.log).toHaveBeenCalledWith(expect.stringContaining("latest"));
    });

    it("should log latest published when ahead", async () => {
      registrySays("0.0.1");

      await displayVersion();

      expect(console.log).toHaveBeenCalledWith(expect.stringContaining("latest published"));
    });

    it("should handle fetch failure gracefully", async () => {
      vi.mocked(runClean).mockRejectedValue(new Error("fail"));

      await displayVersion();

      expect(console.log).toHaveBeenCalledWith(expect.stringContaining("unable to check"));
    });
  });

  describe("detectInstallMethod", () => {
    it("should return a string", () => {
      const method = detectInstallMethod();
      expect(typeof method).toBe("string");
      expect(method.length).toBeGreaterThan(0);
    });

    it("should return 'git' when .git exists in parent of script dir", async () => {
      const fs = await import("fs");
      vi.mocked(fs.existsSync).mockReturnValueOnce(true);
      expect(detectInstallMethod()).toBe("git");
    });

    it("should return 'source' when not in node_modules and no .git", async () => {
      const fs = await import("fs");
      vi.mocked(fs.existsSync).mockReturnValueOnce(false);
      expect(detectInstallMethod()).toBe("source");
    });
  });

  describe("versionString", () => {
    it("should include version and install method", () => {
      const str = versionString();
      expect(str).toContain("agent-yes v");
      expect(str).toMatch(/agent-yes v\d+\.\d+\.\d+ \(.+\)/);
    });

    it("ends with what runs, when given", () => {
      expect(versionString("ts; agents run in rust (release)")).toMatch(
        /^agent-yes v\d+\.\d+\.\d+ \(.+\) ts; agents run in rust \(release\)$/,
      );
    });
  });

  // Regression test for https://github.com/snomiao/agent-yes/issues/39:
  // a stale bundled version string must not pin the auto-update comparison
  // when a fresh package.json is on disk next to the running module.
  describe("getInstalledPackage (issue #39)", () => {
    beforeEach(() => {
      vi.clearAllMocks();
      _setInstalledPackageForTesting(null);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      _setInstalledPackageForTesting(null);
    });

    it("prefers the on-disk package.json over the bundled (potentially stale) import", async () => {
      const fs = await import("fs");
      vi.mocked(fs.existsSync).mockReturnValueOnce(true);
      vi.mocked(fs.readFileSync).mockReturnValueOnce(
        JSON.stringify({ name: "agent-yes", version: "999.0.0" }) as any,
      );

      const resolved = getInstalledPackage();
      expect(resolved.version).toBe("999.0.0");
      expect(resolved.name).toBe("agent-yes");
    });

    it("continues walking parents when a candidate package.json is unreadable", async () => {
      // Per-candidate try/catch: an unreadable/unparsable manifest at one
      // level must not abort the upward walk and silently fall back to the
      // bundled (stale) manifest. The walk must keep going until it finds
      // a matching package.json or exhausts parents.
      const fs = await import("fs");
      let call = 0;
      vi.mocked(fs.existsSync).mockImplementation(() => true);
      vi.mocked(fs.readFileSync).mockImplementation(() => {
        call += 1;
        if (call === 1) throw new Error("EACCES");
        if (call === 2) return "{not json" as any;
        return JSON.stringify({ name: "agent-yes", version: "999.0.0" }) as any;
      });

      const resolved = getInstalledPackage();
      expect(resolved.version).toBe("999.0.0");
      expect(call).toBeGreaterThanOrEqual(3);
    });

    it("does not trigger an auto-update when on-disk version already matches the registry", async () => {
      // Simulate the post-fix scenario: the bundled `pkg.version` (frozen at
      // build time) is older than the registry, but the runtime resolver
      // surfaces the correct on-disk version and the comparison short-circuits.
      // Pre-fix behavior was install + reExec on every invocation → infinite loop.
      _setInstalledPackageForTesting({ name: "agent-yes", version: "999.0.0" });

      const { readFile } = await import("fs/promises");
      const { execaCommand } = await import("execa");
      vi.mocked(readFile).mockRejectedValueOnce(new Error("no cache"));
      registrySays("999.0.0");
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
      delete process.env.AGENT_YES_NO_UPDATE;
      delete process.env.AGENT_YES_UPDATED;

      await checkAndAutoUpdate();
      expect(execaCommand).not.toHaveBeenCalled();
    });
  });
});
