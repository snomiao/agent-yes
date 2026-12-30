import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sha256 } from "./nativeHashes.ts";

// Every npm command of the package but liagent is a small wrapper,
// dist/<command>.js, that ts/postbuild.ts writes after a build. Each must stay
// a working entry by itself, and begin with exactly `#!/usr/bin/env bun`:
//
// - an install that updates itself starts `bun <its own dist/<command>.js>`
//   again, of the new version (ts/versionChecker.ts);
// - a registered serve daemon and a schedule store the path of
//   dist/agent-yes.js (ts/serve.ts, ts/schedule.ts);
// - a native `ay` that hands a command back to the JavaScript starts
//   dist/agent-yes.js with the program its first line names. Anything else
//   there, a shell line that looks for bun, say, is searched for as /bin/sh
//   on Windows and fails.
const root = path.join(import.meta.dirname, "..");
const FIRST_LINE = "#!/usr/bin/env bun";

const bin = (
  JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
    bin: Record<string, string>;
  }
).bin;
// liagent is another project's command, copied in by the build.
const commands = Object.entries(bin).filter(([name]) => name !== "liagent");
const wrappers = [...new Set(commands.map(([, file]) => file))];
const built = existsSync(path.join(root, "dist", "cli.js"));

describe("the wrappers behind the npm commands", () => {
  it("package.json names ./dist/<command>.js for each command, and dist/agent-yes.js for ay", () => {
    expect(commands.length).toBeGreaterThanOrEqual(20);
    for (const [name, file] of commands) {
      expect(file, name).toBe(name === "ay" ? "./dist/agent-yes.js" : `./dist/${name}.js`);
    }
    // The packer of the native package replaces this entry in the packed copy
    // only: in the repository `ay` stays the JavaScript.
    expect(bin.ay).toBe("./dist/agent-yes.js");
    expect(bin["agent-yes"]).toBe("./dist/agent-yes.js");
  });

  // Read from the source, so that it also holds where the tests run before
  // the build (the beta job of release.yml).
  it("ts/postbuild.ts writes a wrapper that begins with #!/usr/bin/env bun", () => {
    const source = readFileSync(path.join(root, "ts", "postbuild.ts"), "utf8").replace(
      /\r\n/g,
      "\n",
    );
    const wrapper = /const wrapperContent = `\\\n([^\n]*)\n/.exec(source);
    expect(wrapper, "the wrapper's text was not found in ts/postbuild.ts").not.toBeNull();
    expect(wrapper![1]).toBe(FIRST_LINE);
  });

  it.skipIf(!built)("after a build, each wrapper file begins with that line", () => {
    for (const file of wrappers) {
      const text = readFileSync(path.join(root, file), "utf8");
      expect(text.slice(0, text.indexOf("\n")), file).toBe(FIRST_LINE);
    }
  });
});

// `ay` installs no binary from a release's archive that is not in the list of
// its package (ts/rustBinary.ts), so one that is missing there would be refused
// on every machine without a platform package.
describe.skipIf(spawnSync("bun", ["--version"]).status !== 0)("the list of native binaries", () => {
  const postbuild = (dir: string) => {
    mkdirSync(path.join(dir, "dist"), { recursive: true });
    const script = path.join(root, "ts", "postbuild.ts");
    const run = spawnSync("bun", [script], { cwd: dir, encoding: "utf8", timeout: 60_000 });
    expect(run.status, run.stderr).toBe(0);
    const list = path.join(dir, "dist", "native-sha256.json");
    return existsSync(list) ? JSON.parse(readFileSync(list, "utf8")) : null;
  };

  it("names every binary that rustify packs, and is written only where they are", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ay-postbuild-"));
    const { rustify } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
      rustify: {
        platforms: string[];
        bins: Record<string, string>;
        extra: string[];
        extraPlatforms: Record<string, string[]>;
      };
    };
    try {
      expect(postbuild(dir)).toBeNull();
      const expected: Record<string, Record<string, string>> = {};
      for (const platform of rustify.platforms) {
        const at = path.join(dir, ".rustify-native", platform);
        mkdirSync(at, { recursive: true });
        writeFileSync(path.join(at, "THIRD-PARTY-NOTICES"), "");
        const names = [...Object.values(rustify.bins), ...rustify.extra]
          .filter((name) => rustify.extraPlatforms[name]?.includes(platform) ?? true)
          .map((name) => name + (platform.startsWith("win32") ? ".exe" : ""));
        for (const name of names) writeFileSync(path.join(at, name), `${platform} ${name}`);
        expected[platform] = Object.fromEntries(
          names.map((name) => [name, sha256(path.join(at, name))]),
        );
      }
      expect(postbuild(dir)).toEqual(expected);
      expect(Object.keys(expected["win32-x64"]!)).toHaveLength(3);
      expect(Object.keys(expected["linux-x64"]!)).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
