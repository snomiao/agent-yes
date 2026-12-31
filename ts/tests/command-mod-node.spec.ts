import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

// The Node matrix builds both entries before running Vitest. Exercise the
// actual JS -> native worker -> current_exe() -> JS round trip without Bun.
const entry = resolve("dist/agent-yes.js");
const built = ["release", "debug"].some((p) => existsSync(resolve("rs/target", p, "agent-yes")));
const supported = process.platform === "darwin" || process.platform === "linux";

it.skipIf(!supported || process.versions.bun || !built || !existsSync(entry))(
  "requires an explicit WebLM install and reads no profile from the project",
  () => {
    const home = mkdtempSync(join(tmpdir(), "ay weblm "));
    try {
      const work = join(home, "project");
      mkdirSync(work);
      writeFileSync(join(work, ".env"), "RECHROME_PROFILE=project\n");
      const run = (args: string[], code = 0, extra: NodeJS.ProcessEnv = {}) => {
        const result = spawnSync(process.execPath, [entry, ...args], {
          cwd: work,
          env: { HOME: home, PATH: ".", AGENT_YES_NO_UPDATE: "1", ...extra },
          encoding: "utf8",
          timeout: 10_000,
        });
        expect(result.status, result.error?.message ?? result.stderr).toBe(code);
        return result.stdout;
      };
      expect(run(["mod", "ls"]).trim()).toBe(
        "profile  bundled\nprofile-codex  bundled\nprofile-claude  bundled\nprofile-agy  bundled\ncodex-cloud  bundled",
      );
      run(["mod", "run", "weblm", "--help"], 1);
      expect(run(["mod", "add", "weblm"]).trim()).toBe("add weblm");
      expect(run(["weblm", "--help"])).toContain("claude tail SESSION_ID");
      const ls = ["weblm", "claude", "ls", "--json"];
      expect(JSON.parse(run(ls, 2))).toEqual({ ok: false, error: "profile_required" });
      const fromProject = {
        RECHROME_PROFILE: "project",
        UPDATES_ENV_AGENT_YES: "RECHROME_PROFILE",
      };
      expect(JSON.parse(run(ls, 2, fromProject))).toEqual({ ok: false, error: "profile_required" });
      // On platforms without the initial environment, the launcher excludes
      // every name in .env. Test PATH separately with a user-owned profile.
      rmSync(join(work, ".env"));
      writeFileSync(join(work, "rech"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
      expect(JSON.parse(run(ls, 2, { RECHROME_PROFILE: "Test" }))).toEqual({
        ok: false,
        error: "rech_unavailable",
      });
      run(["mod", "rm", "weblm"]);
      expect(run(["mod", "ls"]).trim()).toBe(
        "profile  bundled\nprofile-codex  bundled\nprofile-claude  bundled\nprofile-agy  bundled\ncodex-cloud  bundled",
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

it.skipIf(!supported || process.versions.bun || !built || !existsSync(entry))(
  "runs a registered module's manager callback with the calling Node runtime",
  () => {
    const home = mkdtempSync(join(tmpdir(), "ay node callback "));
    try {
      const bin = join(home, "bin");
      mkdirSync(bin);
      symlinkSync(process.execPath, join(bin, "node"));
      const library = join(home, process.platform === "darwin" ? "test.dylib" : "test.so");
      const build = spawnSync(
        "rustc",
        [
          "--edition=2021",
          "--crate-type=cdylib",
          "rs/tests/fixtures/command_mod.rs",
          "-o",
          library,
        ],
        { env: { ...process.env, REVISION: "node" }, encoding: "utf8", timeout: 20_000 },
      );
      expect(build.status, build.error?.message ?? build.stderr).toBe(0);
      const run = (args: string[], extra: NodeJS.ProcessEnv = {}) => {
        const result = spawnSync(process.execPath, [entry, ...args], {
          cwd: home,
          env: { HOME: home, PATH: bin, AGENT_YES_NO_UPDATE: "1", ...extra },
          encoding: "utf8",
          timeout: 10_000,
        });
        expect(result.status, result.error?.message ?? result.stderr).toBe(0);
        return result.stdout;
      };
      expect(run(["fleet", "--help"])).toContain("ay fleet");
      run(["mod", "add", "sample", library]);
      expect(run(["sample", "callback"])).toContain("node|6:sample|8:callback");
      // No runtime lookup is required, even if the parent used an absolute path.
      const empty = join(home, "empty");
      mkdirSync(empty);
      expect(run(["mod", "run", "sample", "callback"], { PATH: empty })).toContain("8:callback");

      const custom = join(home, "explicit launcher");
      writeFileSync(custom, '#!/bin/sh\necho "$@" > invoked\necho "ay fleet"\n', { mode: 0o700 });
      run(["sample", "callback"], { AGENT_YES_JS_CLI: custom });
      expect(readFileSync(join(home, "invoked"), "utf8")).toBe("fleet --help\n");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);
