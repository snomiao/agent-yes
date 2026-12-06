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
//   http <GET|POST> <url> <token file> [<spawn cwd>]
//                         one request to `ay serve` with the token of the
//                         file (never printed); POST sends the console's
//                         spawn of `claude` in <spawn cwd>. Prints the status
//                         and the body's first 300 characters
//   oxstate               the path of oxmgr's state file, as ts/serve.ts
//                         (oxmgrStatePath) finds it
//   oxentry <state> <name> the entry <name> of oxmgr's state file: its
//                         program's and first argument's base names, and the
//                         first argument (a path) in full: JSON
//   pm2entry <jlist file> <name> the pm2 entry <name>: its program's base
//                         name and the positions of the PATH entries that
//                         hold a bun (never the PATH itself): JSON
//   standin <dir>         the last start of the stand-in in <dir>: the
//                         positions of the PATH entries that hold a bun, what
//                         kind of place each is, whether BUN_INSTALL was set,
//                         and the number of entries: JSON
//   pm2strip <dump> <NAME> take NAME out of the environments in pm2's dump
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
  case "http": {
    const [method, url, tokenFile, cwd] = a;
    let token = "";
    try {
      token = fs.readFileSync(tokenFile, "utf8").trim();
    } catch {}
    const init = { method, headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) };
    if (method === "POST") {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify({ cli: "claude", cwd });
    }
    try {
      const r = await fetch(url, init);
      const body = (await r.text()).replace(/\s+/g, " ");
      process.stdout.write(`${r.status} ${(token ? body.split(token).join("<token>") : body).slice(0, 300)}\n`);
    } catch (e) {
      process.stdout.write(`000 ${String(e?.cause?.code ?? e?.name ?? e).slice(0, 100)}\n`);
    }
    break;
  }
  case "oxstate": {
    const env = process.env;
    const home = (await import("node:os")).homedir();
    const data =
      process.platform === "darwin"
        ? path.join(home, "Library", "Application Support")
        : process.platform === "win32"
          ? (env.LOCALAPPDATA || path.join(home, "AppData", "Local"))
          : (env.XDG_DATA_HOME ?? path.join(home, ".local", "share"));
    // As ts/serve.ts oxmgrStatePath (since #674): on Windows oxmgr keeps its
    // state under LOCALAPPDATA, and an older one under APPDATA.
    let st = path.join(data, "oxmgr", "state.json");
    if (process.platform === "win32" && !fs.existsSync(st)) {
      const roaming = path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "oxmgr", "state.json");
      if (fs.existsSync(roaming)) st = roaming;
    }
    process.stdout.write((env.OXMGR_HOME ? path.join(env.OXMGR_HOME, "state.json") : st) + "\n");
    break;
  }
  case "oxentry": {
    let out = { found: false };
    try {
      const st = JSON.parse(fs.readFileSync(a[0], "utf8"));
      const e = (st.processes ?? []).find((p) => p?.name === a[1]);
      if (e) {
        const args = Array.isArray(e.args) ? e.args : [];
        const base = (f) => (typeof f === "string" ? f.split(/[\\/]/).pop() : null);
        out = { found: true, program: base(e.command), first: base(args[0]), firstPath: args[0] ?? null, firstExists: typeof args[0] === "string" && fs.existsSync(args[0]) };
      }
    } catch (e) {
      out = { found: false, error: String(e).slice(0, 100) };
    }
    process.stdout.write(JSON.stringify(out) + "\n");
    break;
  }
  case "pm2entry": {
    let out = { found: false };
    try {
      const raw = fs.readFileSync(a[0], "utf8");
      const list = JSON.parse(raw.slice(raw.indexOf("[")));
      const e = list.find((p) => p?.name === a[1]);
      if (e) {
        const pe = e.pm2_env ?? {};
        const pick = (o) => (o ? Object.entries(o).find(([k]) => k.toUpperCase() === "PATH")?.[1] : undefined);
        const p = pick(pe.env) ?? pick(pe) ?? "";
        const entries = String(p).split(path.delimiter);
        const names = ["bun.exe", "bun.cmd", "bun"];
        const bunAt = entries.flatMap((d, i) => (d && names.some((n) => fs.existsSync(path.join(d, n))) ? [i] : []));
        out = { found: true, status: pe.status ?? null, program: String(pe.pm_exec_path ?? "").split(/[\\/]/).pop(), pathEntries: entries.length, bunAt, bunInstall: Object.keys(pe.env ?? {}).some((k) => k.toUpperCase() === "BUN_INSTALL") };
      }
    } catch (e) {
      out = { found: false, error: String(e).slice(0, 100) };
    }
    process.stdout.write(JSON.stringify(out) + "\n");
    break;
  }
  case "pm2strip": {
    // pm2strip <dump.pm2> <NAME>: take the variable NAME out of every app
    // that pm2's dump holds (its env and pm2's flattened copy of it), so that
    // a resurrect starts them without it. Prints how many were taken out.
    const raw = fs.readFileSync(a[0], "utf8");
    const apps = JSON.parse(raw);
    let n = 0;
    const drop = (o) => {
      if (!o || typeof o !== "object") return;
      for (const k of Object.keys(o)) if (k.toUpperCase() === a[1].toUpperCase()) { delete o[k]; n++; }
    };
    for (const app of Array.isArray(apps) ? apps : []) {
      drop(app);
      drop(app.env);
      drop(app.pm2_env);
      drop(app.pm2_env?.env);
    }
    fs.writeFileSync(a[0], JSON.stringify(apps));
    process.stdout.write(`${n}\n`);
    break;
  }
  case "standin": {
    let out = { starts: 0 };
    try {
      const lines = fs.readFileSync(path.join(a[0], "standin.log"), "utf8").trim().split("\n");
      const last = JSON.parse(lines[lines.length - 1]);
      out = { starts: lines.length, bunAt: last.bunAt ?? null, bunKinds: last.bunKinds ?? null, bunInstall: last.bunInstall ?? null, chain: last.chain ?? null, pathEntries: last.pathEntries ?? null };
    } catch {}
    process.stdout.write(JSON.stringify(out) + "\n");
    break;
  }
  case "field": {
    // field <json> <key>: one string field of a JSON object, else nothing.
    let v = "";
    try {
      const o = JSON.parse(a[0]);
      if (typeof o[a[1]] === "string") v = o[a[1]];
    } catch {}
    process.stdout.write(v + "\n");
    break;
  }
  case "kind": {
    // kind <file>: what the file is, in a few words; for a script its first
    // line and its exec line.
    let t = "missing";
    try {
      const st = fs.lstatSync(a[0]);
      if (st.isSymbolicLink()) t = `a link to ${fs.readlinkSync(a[0])}`;
      else {
        const b = fs.readFileSync(a[0]).subarray(0, 4096);
        const m = b.length >= 4 ? b.readUInt32BE(0) : 0;
        if (b[0] === 0x7f && b.toString("latin1", 1, 4) === "ELF") t = "an ELF binary";
        else if (m === 0xcffaedfe || m === 0xcafebabe) t = "a Mach-O binary";
        else if (b.toString("latin1", 0, 2) === "MZ") t = "a Windows program";
        else {
          const lines = b.toString("utf8").replace(/\r/g, "").split("\n").filter((l) => l.trim());
          const ex = lines.find((l) => /^\s*exec /.test(l));
          t = `a text file of ${st.size} bytes beginning \`${(lines[0] ?? "").slice(0, 60)}\`${ex ? ` with \`${ex.trim().replace(/\s+/g, " ").slice(0, 120)}\`` : ""}`;
        }
      }
    } catch {}
    process.stdout.write(t + "\n");
    break;
  }
  default:
    throw new Error(`tools.mjs: unknown command ${cmd}`);
}
