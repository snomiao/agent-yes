#!/usr/bin/env node
// Small file queries of the hand checks (tests/hand-checks/checks.sh), the
// same on every system:
//
//   root <bun|npm|pnpm>   the real path of the installed agent-yes package
//   platdirs <root>       the platform packages installed with it
//                         (agent-yes-<key> beside it or inside it), one a line
//   version <root>        the version in <root>/package.json
//   shebang <file>        "yes" when the file begins with #!, else "no"
//   leftovers <root>      entries beside the package whose name starts with
//                         ".agent-yes-" (npm's and bun's renamed old copies)
//   exes <dir>            files ending in .exe directly in <dir>
//   find-exe <dir> <name> every file named <name> below <dir> (depth 16)
//   wants-plat <root> <key> "yes" when <root>/package.json lists agent-yes-<key>
//                         among its optional dependencies, else "no"
//   vcmp <a> <b>          -1, 0 or 1: semver precedence of version a to b
//   utf16 <file>          the file read as UTF-16LE (bun's .bunx), printable
//                         characters only
//   text <file>           the file as UTF-8 text
//   pe-arch <file>        the machine of a Windows PE file: x64, arm64, x86 or other
//   now                   the time in milliseconds
//   cache <home> <version> write <home>/.cache/agent-yes/update-check.json
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const [cmd, ...a] = process.argv.slice(2);
const real = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
};
const list = (dir) => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

switch (cmd) {
  case "root": {
    const env = process.env;
    let root;
    if (a[0] === "bun") root = path.join(env.BUN_INSTALL, "install", "global", "node_modules", "agent-yes");
    else if (a[0] === "npm")
      root =
        process.platform === "win32"
          ? path.join(env.npm_config_prefix, "node_modules", "agent-yes")
          : path.join(env.npm_config_prefix, "lib", "node_modules", "agent-yes");
    else {
      // pnpm 10: <root -g>/agent-yes; pnpm 11: <root -g>/<id>/node_modules/agent-yes, the newest.
      const g = execFileSync(process.platform === "win32" ? "pnpm.cmd" : "pnpm", ["root", "-g"], {
        encoding: "utf8",
        shell: process.platform === "win32",
      }).trim();
      root = path.join(g, "agent-yes");
      if (!fs.existsSync(path.join(root, "package.json"))) {
        let best = -1;
        for (const id of list(g)) {
          const dir = path.join(g, id, "node_modules", "agent-yes");
          try {
            const t = fs.statSync(path.join(dir, "package.json")).mtimeMs;
            if (t > best) [root, best] = [dir, t];
          } catch {}
        }
      }
    }
    process.stdout.write(real(root) + "\n");
    break;
  }
  case "platdirs": {
    const root = real(a[0]);
    const out = new Set();
    for (const dir of [path.join(root, "node_modules"), path.dirname(root)]) {
      for (const name of list(dir)) {
        if (/^agent-yes-(linux|darwin|win32)-/.test(name)) out.add(path.join(dir, name));
      }
    }
    process.stdout.write([...out].map((p) => p + "\n").join(""));
    break;
  }
  case "version": {
    try {
      process.stdout.write(JSON.parse(fs.readFileSync(path.join(a[0], "package.json"), "utf8")).version + "\n");
    } catch {
      process.stdout.write("none\n");
    }
    break;
  }
  case "shebang": {
    let yes = false;
    try {
      const fd = fs.openSync(a[0], "r");
      const b = Buffer.alloc(2);
      fs.readSync(fd, b, 0, 2, 0);
      fs.closeSync(fd);
      yes = b.toString("latin1") === "#!";
    } catch {}
    process.stdout.write(yes ? "yes\n" : "no\n");
    break;
  }
  case "leftovers": {
    const dir = path.dirname(real(a[0]));
    process.stdout.write(list(dir).filter((n) => n.startsWith(".agent-yes-")).map((n) => path.join(dir, n) + "\n").join(""));
    break;
  }
  case "exes": {
    process.stdout.write(list(a[0]).filter((n) => /\.exe$/i.test(n)).map((n) => path.join(a[0], n) + "\n").join(""));
    break;
  }
  case "find-exe": {
    const found = [];
    const walk = (dir, depth) => {
      if (depth > 16) return;
      for (const ent of (() => {
        try {
          return fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return [];
        }
      })()) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(p, depth + 1);
        else if (ent.name.toLowerCase() === a[1].toLowerCase()) found.push(p);
      }
    };
    walk(a[0], 0);
    process.stdout.write(found.map((p) => p + "\n").join(""));
    break;
  }
  case "pe-arch": {
    let arch = "unreadable";
    try {
      const b = fs.readFileSync(a[0]);
      const pe = b.readUInt32LE(0x3c);
      const m = b.readUInt16LE(pe + 4);
      arch = { 0x8664: "x64", 0xaa64: "arm64", 0x14c: "x86" }[m] ?? `0x${m.toString(16)}`;
    } catch {}
    process.stdout.write(arch + "\n");
    break;
  }
  case "wants-plat": {
    let yes = false;
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(a[0], "package.json"), "utf8"));
      yes = Object.hasOwn(pkg.optionalDependencies ?? {}, `agent-yes-${a[1]}`);
    } catch {}
    process.stdout.write(yes ? "yes\n" : "no\n");
    break;
  }
  case "vcmp": {
    // Semver precedence: the numeric core, then a release above its
    // prereleases, then the prerelease identifiers one by one.
    const parse = (v) => {
      const [core, pre = ""] = v.replace(/^v/, "").split("+")[0].split(/-(.*)/s);
      return { core: core.split(".").map(BigInt), pre: pre ? pre.split(".") : [] };
    };
    const x = parse(a[0]);
    const y = parse(a[1]);
    const sign = (d) => (d < 0 ? -1 : d > 0 ? 1 : 0);
    let r = 0;
    for (let i = 0; i < 3 && !r; i++) r = sign(Number((x.core[i] ?? 0n) - (y.core[i] ?? 0n)));
    if (!r && (x.pre.length === 0) !== (y.pre.length === 0)) r = x.pre.length === 0 ? 1 : -1;
    for (let i = 0; !r && i < Math.max(x.pre.length, y.pre.length); i++) {
      const p = x.pre[i];
      const q = y.pre[i];
      if (p === undefined) r = -1;
      else if (q === undefined) r = 1;
      else if (/^\d+$/.test(p) && /^\d+$/.test(q)) r = sign(Number(BigInt(p) - BigInt(q)));
      else if (/^\d+$/.test(p)) r = -1;
      else if (/^\d+$/.test(q)) r = 1;
      else r = p < q ? -1 : p > q ? 1 : 0;
    }
    process.stdout.write(r + "\n");
    break;
  }
  case "utf16": {
    let t = "";
    try {
      t = fs.readFileSync(a[0]).toString("utf16le").replace(/[^\x20-\x7e]+/g, " ").trim();
    } catch {}
    process.stdout.write(t + "\n");
    break;
  }
  case "text": {
    let t = "";
    try {
      t = fs.readFileSync(a[0], "utf8");
    } catch {}
    process.stdout.write(t.trim() + "\n");
    break;
  }
  case "now":
    process.stdout.write(Date.now() + "\n");
    break;
  case "cache": {
    const dir = path.join(a[0], ".cache", "agent-yes");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "update-check.json"), JSON.stringify({ checkedAt: Date.now(), latestVersion: a[1] }));
    break;
  }
  default:
    throw new Error(`tools.mjs: unknown command ${cmd}`);
}
