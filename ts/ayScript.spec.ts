import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  agentYesCommand,
  ayLauncher,
  ayScript,
  ayScriptOnPath,
  isCommandPlace,
  selfCommand,
} from "./ayScript.ts";

// In the packed native package the command `ay` is the Rust binary, at one of
// two places that rustify's launcher makes. The JavaScript must never hand
// such a file to bun as a script (bun reads it as JavaScript and fails) and
// never start it as the agent runner (it is the command, and would start the
// JavaScript again).
//
// Every layout below is made of directories and regular files only, so that
// every branch runs on Windows too, and every root goes through realpathSync:
// macOS's temp directory is a link into /private, and the expected paths
// would differ from the ones the code arrives at.
const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "ay-script-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));

let count = 0;
/** A new directory under the fixture root. */
function dir(...segments: string[]): string {
  const made = path.join(base, `case-${count++}`, ...segments);
  mkdirSync(made, { recursive: true });
  return made;
}
/** `name` in `where`, with `content`; returns its path. */
function file(where: string, name: string, content: string | Uint8Array = ""): string {
  mkdirSync(where, { recursive: true });
  const made = path.join(where, name);
  writeFileSync(made, content);
  return made;
}
/** An installed package: its package.json and its JavaScript entry. Returns the entry. */
function installed(root: string): string {
  file(root, "package.json", JSON.stringify({ name: "agent-yes", version: "9.9.9" }));
  return file(path.join(root, "dist"), "agent-yes.js", "#!/usr/bin/env bun\n");
}

describe("ayScript", () => {
  it("gives the package's entry for the command file beside the packer's marker", () => {
    const root = dir("node_modules", "agent-yes");
    const entry = installed(root);
    file(path.join(root, "rustify"), "package.json", "{}");
    const command = file(path.join(root, "rustify"), "ay", "\x7fELF");

    expect(ayScript(command)).toBe(entry);
    expect(isCommandPlace(command)).toBe(true);
  });

  it("gives the entry of the package that a commands directory's record names", () => {
    const root = dir("node_modules", "agent-yes");
    const entry = installed(root);
    for (const end of ["", "\n", "\r\n"]) {
      const commands = dir("cache", "agent-yes", "bin", "9.9.9", "commands-0123456789ab");
      file(commands, "package-root", root + end);
      const command = file(commands, "ay", "\x7fELF");

      expect(ayScript(command), JSON.stringify(end)).toBe(entry);
      expect(isCommandPlace(command)).toBe(true);
    }
  });

  it("takes one line end off a record, not two", () => {
    const root = dir("node_modules", "agent-yes");
    installed(root);
    const commands = dir("commands-0123456789ab");
    file(commands, "package-root", root + "\n\n");
    const command = file(commands, "ay");

    expect(ayScript(command)).toBe(command);
  });

  it("keeps the path when the record names a directory that is gone", () => {
    const commands = dir("commands-0123456789ab");
    file(commands, "package-root", path.join(base, "no-such-package"));
    const command = file(commands, "ay");

    expect(ayScript(command)).toBe(command);
    // Its package is gone; it is a command's place all the same.
    expect(isCommandPlace(command)).toBe(true);
  });

  it("keeps the path when a commands directory has no record, or one that is no path", () => {
    const root = dir("node_modules", "agent-yes");
    installed(root);

    const bare = file(dir("commands-0123456789ab"), "ay");
    expect(ayScript(bare)).toBe(bare);

    const relative = dir("commands-0123456789ab");
    file(relative, "package-root", path.relative(relative, root));
    expect(ayScript(file(relative, "ay"))).toBe(path.join(relative, "ay"));

    // Not UTF-8: the launcher's helper reads no record from it either.
    const garbled = dir("commands-0123456789ab");
    file(garbled, "package-root", Buffer.concat([Buffer.from(root), Buffer.from([0xff, 0xfe])]));
    expect(ayScript(file(garbled, "ay"))).toBe(path.join(garbled, "ay"));

    // A byte order mark in front makes it no absolute path.
    const marked = dir("commands-0123456789ab");
    file(marked, "package-root", "﻿" + root);
    expect(ayScript(file(marked, "ay"))).toBe(path.join(marked, "ay"));
  });

  it("keeps the path when the marker is there and the package above it is gone", () => {
    const root = dir("node_modules", "agent-yes");
    file(path.join(root, "rustify"), "package.json", "{}");
    const command = file(path.join(root, "rustify"), "ay");

    expect(ayScript(command)).toBe(command);
    expect(isCommandPlace(command)).toBe(true);
  });

  it("keeps the path when the package is there and its JavaScript entry is not", () => {
    const root = dir("node_modules", "agent-yes");
    file(root, "package.json", "{}");
    file(path.join(root, "rustify"), "package.json", "{}");
    const command = file(path.join(root, "rustify"), "ay");

    expect(ayScript(command)).toBe(command);
  });

  it("uses the record when the directory has a marker and no package above it", () => {
    const root = dir("node_modules", "agent-yes");
    const entry = installed(root);
    const commands = dir("commands-0123456789ab");
    file(commands, "package.json", "{}");
    file(commands, "package-root", root);

    expect(ayScript(file(commands, "ay"))).toBe(entry);
  });

  it("keeps a plain script: today's `ay` is one, in a dist/ without a package.json", () => {
    const root = dir("node_modules", "agent-yes");
    const entry = installed(root);

    expect(ayScript(entry)).toBe(entry);
    expect(isCommandPlace(entry)).toBe(false);
  });

  it("keeps a path that does not exist", () => {
    const missing = path.join(dir("empty"), "ay");

    expect(ayScript(missing)).toBe(missing);
    expect(isCommandPlace(missing)).toBe(false);
  });

  it("goes by the directory's name for a path that does not exist", () => {
    expect(isCommandPlace(path.join(base, "no-such", "commands-0123456789ab", "ay"))).toBe(true);
  });

  it("does not take a directory named package.json for the marker", () => {
    const where = dir("odd");
    mkdirSync(path.join(where, "package.json"));

    expect(isCommandPlace(file(where, "agent-yes-native"))).toBe(false);
  });

  // What is on PATH under bun and npm on Linux and macOS: a link in the package
  // manager's bin directory. (Windows has no such link: bun's shim there is a
  // file of its own, whose real path is itself.)
  it.skipIf(process.platform === "win32")("follows the link in a bin directory", () => {
    const root = dir("node_modules", "agent-yes");
    const entry = installed(root);
    file(path.join(root, "rustify"), "package.json", "{}");
    const command = file(path.join(root, "rustify"), "ay", "\x7fELF");
    const link = path.join(dir("bin"), "ay");
    symlinkSync(command, link);

    expect(ayScript(link)).toBe(entry);
    expect(isCommandPlace(link)).toBe(true);

    // Today's package: the link leads to the script itself.
    const plain = path.join(dir("bin"), "ay");
    symlinkSync(entry, plain);
    expect(ayScript(plain)).toBe(plain);
    expect(isCommandPlace(plain)).toBe(false);
  });
});

describe("agentYesCommand", () => {
  it("is the agent-yes on PATH, or the one that runs now", () => {
    const entry = installed(dir("agent-yes"));
    const cy = file(path.dirname(entry), "cy.js");
    const which = (name: string) => (name === "agent-yes" ? "/x/bin/agent-yes" : null);
    expect(agentYesCommand(which, cy, "/x/bun")).toEqual(["/x/bin/agent-yes"]);
    // `cy` starts claude alone, so it is not what starts any agent again.
    expect(agentYesCommand(() => null, cy, "/x/bun")).toEqual(["/x/bun", entry]);
    const cli = file(dir("ts"), "cli.ts");
    expect(agentYesCommand(() => null, cli, "/x/bun")).toEqual(["/x/bun", cli]);
  });
});

describe("ayScriptOnPath", () => {
  const root = dir("node_modules", "agent-yes");
  const entry = installed(root);
  file(path.join(root, "rustify"), "package.json", "{}");
  const command = file(path.join(root, "rustify"), "ay", "\x7fELF");

  it("gives the entry behind the `ay` on PATH", () => {
    const asked: string[] = [];
    const which = (name: string) => {
      asked.push(name);
      return command;
    };

    expect(ayScriptOnPath(undefined, which)).toBe(entry);
    expect(ayScriptOnPath("/x/dist/cli.js", which)).toBe(entry);
    expect(asked).toEqual(["ay", "ay"]);
  });

  it("falls back to the path it is given when no `ay` is on PATH", () => {
    expect(ayScriptOnPath("/x/dist/cli.js", () => null)).toBe("/x/dist/cli.js");
    // The fallback goes through ayScript too.
    expect(ayScriptOnPath(command, () => null)).toBe(entry);
  });

  it("is undefined when there is neither", () => {
    expect(ayScriptOnPath(undefined, () => null)).toBeUndefined();
  });

  it("asks this runtime without a lookup of its own: a string or nothing", () => {
    const found = ayScriptOnPath();
    expect(found === undefined || typeof found === "string").toBe(true);
  });
});

describe("ayLauncher", () => {
  const bun = "/opt/bun/bin/bun";

  it("starts the JavaScript entry behind a native command through the runtime, on Windows too", () => {
    // What ensureDaemon in ts/notifyDaemon.ts gets for a native `ay`: the entry, not a program.
    const root = dir("node_modules", "agent-yes");
    const entry = installed(root);
    const commands = dir("cache", "commands-0123456789ab");
    file(commands, "package-root", root);
    const command = file(commands, "ay.exe", "MZ");
    expect(ayScriptOnPath(undefined, () => command)).toBe(entry);
    expect(
      ayLauncher(
        ayScriptOnPath(undefined, () => command),
        "win32",
        bun,
      ),
    ).toEqual([bun, entry]);
    expect(ayLauncher(entry, "linux", bun)).toEqual([bun, entry]);
  });

  it("starts a Windows program by itself", () => {
    expect(ayLauncher("C:\\Users\\u\\.bun\\bin\\ay.exe", "win32", bun)).toEqual([
      "C:\\Users\\u\\.bun\\bin\\ay.exe",
    ]);
    expect(ayLauncher("C:\\npm\\ay.CMD", "win32", bun)).toEqual(["C:\\npm\\ay.CMD"]);
    expect(ayLauncher("C:\\npm\\ay.bat", "win32", bun)).toEqual(["C:\\npm\\ay.bat"]);
  });

  it("starts anything else through the runtime, and defaults to this process", () => {
    expect(ayLauncher("/usr/local/bin/ay", "darwin", bun)).toEqual([bun, "/usr/local/bin/ay"]);
    expect(ayLauncher("/x/ay.exe", "linux", bun)).toEqual([bun, "/x/ay.exe"]);
    expect(ayLauncher("/x/dist/agent-yes.js")).toEqual([process.execPath, "/x/dist/agent-yes.js"]);
  });

  it("runs this one once more as it runs now, installed, in a checkout or by a link", () => {
    expect(selfCommand("/x/dist/agent-yes.js", bun)).toEqual([bun, "/x/dist/agent-yes.js"]);
    expect(selfCommand("/x/ts/cli.ts", bun)).toEqual([bun, "/x/ts/cli.ts"]);
    expect(selfCommand("/x/bin/ay", bun)).toEqual(["/x/bin/ay"]);
    expect(selfCommand("", bun)).toEqual(["ay"]);
  });
});

// The call sites that ran `bun <path of ay>` now ask ayScript first. A new one
// that takes the `ay` on PATH by itself would hand bun a native file again.
describe("no code looks `ay` up on PATH except through ts/ayScript.ts", () => {
  const tsDir = import.meta.dirname;
  function sources(from: string): string[] {
    return readdirSync(from, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(from, entry.name);
      if (entry.isDirectory()) return sources(full);
      return entry.name.endsWith(".ts") && !entry.name.endsWith(".spec.ts") ? [full] : [];
    });
  }
  // `which("ay")`, with any quote, under any name that ends in "which…(":
  // Bun.which, a `which` passed in, whichOnPath.
  const lookup = /which\w*\s*\(\s*["'`]ay["'`]/i;

  it("reads a source tree, and knows the lookup when it sees one", () => {
    expect(sources(tsDir).length).toBeGreaterThan(100);
    expect(lookup.test('const bin = Bun.which("ay") ?? process.argv[1];')).toBe(true);
    expect(lookup.test("whichOnPath('ay')")).toBe(true);
    expect(lookup.test('Bun.which("ayrs")')).toBe(false);
    expect(lookup.test('Bun.which("ay-spawn-hidden")')).toBe(false);
    expect(lookup.test(readFileSync(path.join(tsDir, "ayScript.ts"), "utf8"))).toBe(true);
  });

  it("finds the lookup in ts/ayScript.ts only", () => {
    const found = sources(tsDir)
      .filter((source) => lookup.test(readFileSync(source, "utf8")))
      .map((source) => path.relative(tsDir, source));

    expect(found).toEqual(["ayScript.ts"]);
  });
});
