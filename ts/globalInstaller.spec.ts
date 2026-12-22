import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  canUpdate,
  findGlobalInstall,
  installCommand,
  installLabel,
  versionOf,
} from "./globalInstaller.ts";

// Real directories shaped like the installs measured with bun 1.4, npm 9 and
// pnpm 10.34 / 11.7 (see the comment at the top of globalInstaller.ts).

let tmp: string;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "ay-global-installer-")));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** A package named `name` at `dir`, with an `agent-yes` command. */
function pkg(dir: string, name = "agent-yes", version = "1.0.0"): string {
  const root = path.join(tmp, dir);
  mkdirSync(path.join(root, "dist"), { recursive: true });
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({
      name,
      version,
      bin: { "agent-yes": "dist/agent-yes.js", ay: "dist/agent-yes.js" },
    }),
  );
  writeFileSync(path.join(root, "dist", "agent-yes.js"), "#!/usr/bin/env bun\n");
  return root;
}

const unix = process.platform === "win32" ? it.skip : it;

/** pnpm 11's global install: the store, the global/v11 link to it, the shim. */
function pnpm11Global(): string {
  const root = pkg("pnpm/store/v11/links/@/agent-yes/1.0.0/0123abcd/node_modules/agent-yes");
  mkdirSync(path.join(tmp, "pnpm/global/v11/12b53d-1a2b/node_modules"), { recursive: true });
  symlinkSync(root, path.join(tmp, "pnpm/global/v11/12b53d-1a2b/node_modules/agent-yes"));
  mkdirSync(path.join(tmp, "pnpm/bin"));
  const target = path.join(
    tmp,
    "pnpm/global/v11/12b53d-1a2b/node_modules/agent-yes/dist/agent-yes.js",
  );
  writeFileSync(
    path.join(tmp, "pnpm/bin/ay"),
    '#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")\n' +
      'exec bun  "$basedir/../global/v11/12b53d-1a2b/node_modules/agent-yes/dist/agent-yes.js" "$@"\n' +
      `# cmd-shim-target=${target}\n`,
  );
  return root;
}

describe("findGlobalInstall", () => {
  it("bun: <BUN_INSTALL>/install/global/node_modules, with or without BUN_INSTALL set", () => {
    const root = pkg(".bun/install/global/node_modules/agent-yes");
    expect(findGlobalInstall(root, {}, "linux")).toEqual({ manager: "bun", root });
    expect(findGlobalInstall(root, { BUN_INSTALL: path.join(tmp, ".bun") }, "linux")?.manager).toBe(
      "bun",
    );
  });

  it("bun: the directory BUN_INSTALL_GLOBAL_DIR names", () => {
    const root = pkg("bun-global/node_modules/agent-yes");
    expect(findGlobalInstall(root, {}, "linux")).toBeNull();
    expect(
      findGlobalInstall(root, { BUN_INSTALL_GLOBAL_DIR: path.join(tmp, "bun-global") }, "linux")
        ?.manager,
    ).toBe("bun");
  });

  unix(
    "npm: <prefix>/lib/node_modules with its command in <prefix>/bin — even when BUN_INSTALL is set",
    () => {
      const root = pkg("prefix/lib/node_modules/agent-yes");
      mkdirSync(path.join(tmp, "prefix/bin"));
      symlinkSync(
        "../lib/node_modules/agent-yes/dist/agent-yes.js",
        path.join(tmp, "prefix/bin/agent-yes"),
      );
      // The bug this fixes: bun runs every command and bun's installer exports
      // BUN_INSTALL, so the old detection sent this install's update to bun.
      expect(findGlobalInstall(root, { BUN_INSTALL: path.join(tmp, ".bun") }, "linux")).toEqual({
        manager: "npm",
        root,
      });
    },
  );

  unix("npm: not when the prefix's command leads elsewhere, or there is none", () => {
    const root = pkg("prefix/lib/node_modules/agent-yes");
    expect(findGlobalInstall(root, {}, "linux")).toBeNull();
    pkg("prefix/lib/node_modules/other");
    mkdirSync(path.join(tmp, "prefix/bin"));
    symlinkSync(
      "../lib/node_modules/other/dist/agent-yes.js",
      path.join(tmp, "prefix/bin/agent-yes"),
    );
    expect(findGlobalInstall(root, {}, "linux")).toBeNull();
  });

  it("npm on Windows: <prefix>\\node_modules with <command>.cmd in <prefix> that starts this package", () => {
    const root = pkg("npm/node_modules/agent-yes");
    expect(findGlobalInstall(root, {}, "win32")).toBeNull();
    writeFileSync(
      path.join(tmp, "npm", "ay.cmd"),
      '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\agent-yes\\dist\\agent-yes.js" %*\r\n',
    );
    expect(findGlobalInstall(root, {}, "win32")).toEqual({ manager: "npm", root });
  });

  it("claude-yes installed with npm is npm's too (its own commands lead into it)", () => {
    const root = pkg("npm/node_modules/claude-yes", "claude-yes");
    writeFileSync(
      path.join(tmp, "npm", "ay.cmd"),
      '"%dp0%\\node_modules\\claude-yes\\dist\\agent-yes.js" %*\r\n',
    );
    expect(findGlobalInstall(root, {}, "win32")?.manager).toBe("npm");
  });

  unix("pnpm 11: the package in PNPM_HOME's store that a shim in PNPM_HOME/bin names", () => {
    const root = pnpm11Global();
    expect(findGlobalInstall(root, { PNPM_HOME: path.join(tmp, "pnpm") }, "linux")).toEqual({
      manager: "pnpm",
      root,
    });
    // Without PNPM_HOME the store cannot be told from a project's: leave it.
    expect(findGlobalInstall(root, {}, "linux")).toBeNull();
  });

  it("pnpm 11: not a package of the same store that no shim names (pnpm dlx)", () => {
    // `pnpm dlx` in pnpm 11 keeps its packages in the global store too.
    const root = pkg("pnpm/store/v11/links/@/agent-yes/1.0.0/0123abcd/node_modules/agent-yes");
    expect(findGlobalInstall(root, { PNPM_HOME: path.join(tmp, "pnpm") }, "linux")).toBeNull();
  });

  it("pnpm 10: global/<n>/.pnpm, recognisable without PNPM_HOME", () => {
    const root = pkg("pnpm/global/5/.pnpm/agent-yes@1.0.0/node_modules/agent-yes");
    expect(findGlobalInstall(root, {}, "linux")?.manager).toBe("pnpm");
  });

  it("not a global install: npx and bunx caches, a project's dependency, a source checkout", () => {
    const env = { BUN_INSTALL: path.join(tmp, ".bun") };
    expect(
      findGlobalInstall(pkg(".npm/_npx/b0f5ac753491b129/node_modules/agent-yes"), env, "linux"),
    ).toBeNull();
    expect(
      findGlobalInstall(pkg("bunx-0-agent-yes@1.0.0/node_modules/agent-yes"), env, "linux"),
    ).toBeNull();
    expect(findGlobalInstall(pkg("project/node_modules/agent-yes"), env, "linux")).toBeNull();
    expect(findGlobalInstall(pkg("agent-yes-checkout"), env, "linux")).toBeNull();
    expect(findGlobalInstall(null, env, "linux")).toBeNull();
  });
});

describe("installLabel", () => {
  it("names a global install by its package manager", () => {
    expect(installLabel(pkg(".bun/install/global/node_modules/agent-yes"), {}, "linux")).toBe(
      "bun",
    );
  });

  unix("npm and pnpm global installs, whatever runs them", () => {
    const npm = pkg("prefix/lib/node_modules/agent-yes");
    mkdirSync(path.join(tmp, "prefix/bin"));
    symlinkSync("../lib/node_modules/agent-yes/dist/agent-yes.js", path.join(tmp, "prefix/bin/ay"));
    const env = { BUN_INSTALL: path.join(tmp, ".bun"), npm_config_user_agent: "bun/1.4.0" };
    expect(installLabel(npm, env, "linux")).toBe("npm");
    expect(
      installLabel(pnpm11Global(), { ...env, PNPM_HOME: path.join(tmp, "pnpm") }, "linux"),
    ).toBe("pnpm");
  });

  it("names the caches and the other layouts", () => {
    const env = { BUN_INSTALL: path.join(tmp, ".bun") };
    const label = (dir: string) => installLabel(pkg(dir), env, "linux");
    expect(label("cache/_npx/b0f5ac753491b129/node_modules/agent-yes")).toBe("npx");
    expect(label("tmp/bunx-0-agent-yes@1.0.0/node_modules/agent-yes")).toBe("bunx");
    expect(
      label(".cache/pnpm/dlx/abc/123/node_modules/.pnpm/agent-yes@1.0.0/node_modules/agent-yes"),
    ).toBe("pnpm dlx");
    expect(label("other/store/v11/links/@/agent-yes/1.0.0/0123/node_modules/agent-yes")).toBe(
      "pnpm",
    );
    expect(label(".config/yarn/global/node_modules/agent-yes")).toBe("yarn");
    expect(label("project/node_modules/agent-yes")).toBe("project");
    expect(installLabel(null, env, "linux")).toBe("unknown");
  });
});

describe("installCommand", () => {
  it("names the manager's global install", () => {
    expect(installCommand("npm", "agent-yes@1.2.3")).toBe("npm install -g agent-yes@1.2.3");
    expect(installCommand("bun", "claude-yes@1.2.3")).toBe("bun add -g claude-yes@1.2.3");
    expect(installCommand("pnpm", "agent-yes@1.2.3")).toBe("pnpm add -g agent-yes@1.2.3");
  });
});

describe("canUpdate", () => {
  it("is true where the package's directory can be written", () => {
    const root = pkg(".bun/install/global/node_modules/agent-yes");
    expect(canUpdate({ manager: "bun", root })).toBe(true);
  });

  const asUser = process.platform === "win32" || process.getuid?.() === 0 ? it.skip : it;
  asUser("is false where it cannot (a root-owned prefix run by someone else)", () => {
    const root = pkg("prefix/lib/node_modules/agent-yes");
    mkdirSync(path.join(tmp, "prefix/bin"));
    chmodSync(path.join(tmp, "prefix/lib/node_modules"), 0o555);
    try {
      expect(canUpdate({ manager: "npm", root }, "linux")).toBe(false);
    } finally {
      chmodSync(path.join(tmp, "prefix/lib/node_modules"), 0o755);
    }
  });
});

describe("versionOf", () => {
  it("is the version of the package the file belongs to", () => {
    const root = pkg("x/node_modules/agent-yes", "agent-yes", "1.319.0");
    expect(versionOf(path.join(root, "dist", "agent-yes.js"), "agent-yes")).toBe("1.319.0");
  });

  it("is null for a file of no such package, or none", () => {
    const root = pkg("x/node_modules/claude-yes", "claude-yes", "1.319.0");
    expect(versionOf(path.join(root, "dist", "agent-yes.js"), "agent-yes")).toBeNull();
    expect(versionOf(undefined, "agent-yes")).toBeNull();
  });
});
