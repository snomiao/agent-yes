import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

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
