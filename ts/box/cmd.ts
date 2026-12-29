/**
 * `ay box` management verbs: setup, config, doctor, gc, help. `ay box <cli> …` itself is rewritten in cli.ts
 * into a normal launch (see launch.ts).
 */
import { spawnSync } from "node:child_process";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { stringify as stringifyYaml } from "yaml";
import { ownEnv, ownValue } from "../ownEnv.ts";
import { createBackend } from "./dockerBackend.ts";
import { BOX_CLIS } from "./clis.ts";
import { describeSource, detectCredentialSource } from "./credentials.ts";
import { ensureBoxImage } from "./image.ts";
import {
  boxPrefsPath,
  type BoxPrefs,
  CACHE_VOLUMES,
  DEFAULT_IMAGE,
  loadPrefs,
  normalizePrefs,
  savePrefs,
  setPrefKey,
} from "./prefs.ts";

export const BOX_HELP = `Usage: ay box [box flags] <cli> [args…]   run an agent CLI with full permission in an isolated container
       ay box setup [--yes]        one-time setup (engine, image, CLIs, mode, network exceptions, limits)
       ay box config [show|path|edit|set <key> <value>]
       ay box doctor               check engine, image, credentials, the mode, and that isolation holds
       ay box ls                   list runs and where their work went
       ay box apply <run> [path…]  apply a run's changes onto your working copy (uncommitted)
       ay box drop [--yes] <run>…  discard runs: ay/box branch or patch, clone, record (asks first)
       ay box gc                   finish interrupted hand-backs, remove leftovers and handed-back clones

Modes (default from config \`mode\`, fork unless changed):
  --fork   a private clone of the repo at HEAD (own .git) at /work; your checkout
           is never written. On exit the work is committed in the box and fetched
           into your repo as branch ay/box/<id> (non-repo folder: a patch).
  --rw     the real folder, read-write (edits land in your checkout directly)
  --ro     the real folder, read-only (analysis only)
Fork flags (box flags go before or after <cli>; a literal \`--\` ends them):
  --branch <name>       work on <name> (made from HEAD if new; continued if it exists)
  --include-dirty       carry staged, unstaged and untracked changes in (default: HEAD only)
  --include <path>      also copy this (ignored) file in, e.g. .env.local; repeatable
  --skip-dirty-warning  no warning when uncommitted changes are left out
  --prune-on-exit       delete the clone once its work is fetched (--keep: keep it)

A run with -p (or without a terminal on stdin) ends by itself once the agent is
done, then hands back (--timeout <t> to change the 30s idle, --timeout 0 to keep it).

CLIs: claude (--dangerously-skip-permissions), codex (--dangerously-bypass-approvals-and-sandbox).
The box reaches the internet but not the host, LAN, tailnet, other containers or
link-local, gets its own network per run, and gets a read-only copy of your host
login without the refresh token. Boxed agents show up in ay ls / tail / status /
send like any other. A boxed session resumes with \`ay box claude --resume <id>\`
(\`ay box codex resume <id>\`), in the same clone.

Examples:
  ay box setup
  ay box claude -- "fix the failing test"
  ay box --branch feat/parser codex
  ay box --ro claude -p "explain the build"
  ay box claude --branch feat/parser -p "finish the parser"
  ay box apply 20261218-a1b2
  ay box drop 20261218-a1b2 --yes
See docs/box.md.
`;

export async function cmdBox(rest: string[]): Promise<number> {
  const [verb, ...args] = rest;
  try {
    switch (verb) {
      case undefined:
      case "help":
      case "-h":
      case "--help":
        process.stdout.write(BOX_HELP);
        return 0;
      case "doctor": {
        const { runDoctor } = await import("./doctor.ts");
        return await runDoctor();
      }
      case "gc": {
        verbArgs("gc", args, []);
        const { gcBoxFull } = await import("./run.ts");
        const removed = await gcBoxFull(loadPrefs().prefs);
        process.stdout.write(removed.length ? `${removed.join("\n")}\n` : "nothing to remove\n");
        return 0;
      }
      case "ls": {
        verbArgs("ls", args, []);
        const { formatList, listRecords } = await import("./fork.ts");
        process.stdout.write(formatList(listRecords()));
        return 0;
      }
      case "apply": {
        const { pos } = verbArgs("apply", args, []);
        if (!pos[0]) throw new Error(`usage: ${VERB_USAGE.apply}`);
        const { applyRun } = await import("./fork.ts");
        process.stdout.write(await applyRun(pos[0], pos.slice(1)));
        return 0;
      }
      case "drop": {
        const { pos, flags } = verbArgs("drop", args, ["--yes"]);
        if (!pos.length) throw new Error(`usage: ${VERB_USAGE.drop}`);
        const { dropRun, describeDrop, mustRecord } = await import("./fork.ts");
        const runs = pos.map(mustRecord); // every id checked before anything is removed
        if (!flags.has("--yes") && stdin.isTTY && stdout.isTTY) {
          process.stdout.write(runs.map((r) => `${describeDrop(r)}\n`).join(""));
          if (!(await confirm(`drop ${runs.length === 1 ? "it" : `these ${runs.length}`}?`))) {
            process.stdout.write("kept\n");
            return 1;
          }
        }
        for (const r of runs) process.stdout.write(await dropRun(r.id));
        return 0;
      }
      case "config":
        return cmdConfig(args);
      case "setup":
        return await cmdSetupBox(args);
      default:
        process.stderr.write(`ay box: unknown command '${verb}'\n\n${BOX_HELP}`);
        return 1;
    }
  } catch (e) {
    if (e instanceof UsageRequest) {
      process.stdout.write(`usage: ${e.message}\n`);
      return 0;
    }
    process.stderr.write(`ay box: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

/** One line of usage per management verb that takes runs or flags. */
export const VERB_USAGE: Record<string, string> = {
  ls: "ay box ls",
  gc: "ay box gc",
  apply: "ay box apply <run> [path…]",
  drop: "ay box drop [--yes] <run>…   (asks first on a terminal; --yes, -y: don't ask)",
};

const SHORT: Record<string, string> = { "-y": "--yes" };

/**
 * Split a verb's words into its flags (from `known`, any position) and its
 * positionals. `--` ends the flags; an unknown flag is an error that names the
 * verb's usage, so `drop --yes` is never read as a run called `--yes`. Pure.
 */
export function verbArgs(
  verb: string,
  args: string[],
  known: string[],
): { flags: Set<string>; pos: string[] } {
  const flags = new Set<string>();
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      pos.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("-") && a !== "-") {
      const name = SHORT[a] ?? a;
      if (known.includes(name)) {
        flags.add(name);
        continue;
      }
      if (name === "-h" || name === "--help") throw new UsageRequest(VERB_USAGE[verb] ?? verb);
      throw new Error(`unknown flag ${a} for \`ay box ${verb}\` (usage: ${VERB_USAGE[verb]})`);
    }
    pos.push(a);
  }
  return { flags, pos };
}

/** `ay box <verb> --help`: print the usage and exit 0. */
class UsageRequest extends Error {}

async function confirm(q: string): Promise<boolean> {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(`${q} [y/N] `)).trim());
  } catch {
    return false;
  } finally {
    rl.close();
  }
}

function cmdConfig(args: string[]): number {
  const [sub, key, ...value] = args;
  const file = boxPrefsPath();
  switch (sub ?? "show") {
    case "show": {
      const { prefs, exists, legacy } = loadPrefs();
      process.stdout.write(
        `# ${file}${exists ? "" : " (not created yet — defaults shown; run `ay box setup`)"}\n`,
      );
      if (legacy.length)
        process.stdout.write(
          `# no longer used: ${legacy.join(", ")} (replaced by \`mode\`; dropped on the next save)\n`,
        );
      process.stdout.write(stringifyYaml(prefs));
      return 0;
    }
    case "path":
      process.stdout.write(`${file}\n`);
      return 0;
    case "set": {
      if (!key || value.length === 0) throw new Error("usage: ay box config set <key> <value>");
      const next = setPrefKey(loadPrefs().prefs, key, value.join(" "));
      savePrefs(next);
      process.stdout.write(
        `${key} = ${JSON.stringify(key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], next))}\n`,
      );
      return 0;
    }
    case "edit": {
      const { prefs, exists } = loadPrefs();
      if (!exists) savePrefs(prefs);
      const editor = ownValue("VISUAL") || ownValue("EDITOR") || "vi";
      const r = spawnSync(editor, [file], {
        stdio: "inherit",
        env: ownEnv(),
        shell: process.platform === "win32",
      });
      if (r.status !== 0) return r.status ?? 1;
      loadPrefs(); // validate; throws with the file name on a bad edit
      process.stdout.write("ok\n");
      return 0;
    }
    default:
      throw new Error(`unknown config command '${sub}' (show, path, edit, set)`);
  }
}

function flagValue(args: string[], name: string): string | undefined {
  const i = args.findIndex((a) => a === name || a.startsWith(`${name}=`));
  if (i < 0) return undefined;
  const a = args[i]!;
  return a.includes("=") ? a.slice(a.indexOf("=") + 1) : args[i + 1];
}

const list = (s: string | undefined) =>
  (s ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

async function cmdSetupBox(args: string[]): Promise<number> {
  const interactive =
    stdin.isTTY && stdout.isTTY && !args.includes("--yes") && !args.includes("-y");
  const rl = interactive ? createInterface({ input: stdin, output: stdout }) : null;
  // EOF (Ctrl-D, or input ran out) accepts the defaults for every remaining question.
  let closed = false;
  rl?.on("close", () => (closed = true));
  const ask = async (q: string, def: string): Promise<string> => {
    if (!rl || closed) return def;
    try {
      const a = (await rl.question(`${q} [${def}]: `)).trim();
      return a || def;
    } catch {
      closed = true;
      return def;
    }
  };
  const yes = async (q: string, def: boolean) =>
    /^y/i.test(await ask(`${q} (y/n)`, def ? "y" : "n"));
  try {
    const { prefs: current, exists } = loadPrefs();
    const p: BoxPrefs = JSON.parse(JSON.stringify(current)) as BoxPrefs;
    process.stdout.write(
      `ay box setup — preferences go to ${boxPrefsPath()}${exists ? " (updating)" : ""}\n\n`,
    );

    // 1. Engine: the user's own docker CLI, current context. Never install or switch.
    const backend = createBackend(p);
    const h = await backend.health();
    if (!h.ok) {
      process.stdout.write(
        `No working container engine (${h.error}).\n` +
          "Install one and run `ay box setup` again:\n" +
          "  - OrbStack (macOS): https://orbstack.dev\n" +
          "  - Docker Desktop: https://docs.docker.com/desktop/\n" +
          "  - colima (macOS/Linux): brew install colima docker && colima start\n",
      );
      return 1;
    }
    process.stdout.write(`engine: ${h.engine} via docker context "${h.context ?? "default"}"\n`);
    for (const n of h.notes) process.stdout.write(`  note: ${n}\n`);

    // 2. Image.
    p.image =
      flagValue(args, "--image") ??
      (await ask(
        `base image (full: ${DEFAULT_IMAGE}; any image with apt-get or apk works)`,
        p.image,
      ));

    // 3. CLIs + where their host logins live (locations only).
    const enable = new Set(list(flagValue(args, "--enable")));
    const disable = new Set(list(flagValue(args, "--disable")));
    for (const spec of Object.values(BOX_CLIS)) {
      const src = await detectCredentialSource(spec);
      const prev = p.clis[spec.name];
      const def = disable.has(spec.name)
        ? false
        : enable.has(spec.name)
          ? true
          : (prev?.enabled ?? true) && !!src;
      const on = await yes(
        `enable ${spec.name}? (host login: ${src ? describeSource(src) : "not found — log in on the host first"})`,
        def,
      );
      p.clis[spec.name] = {
        ...prev,
        enabled: on,
        ...(src ? { credential: src } : {}),
      };
    }

    // 4. Network exceptions, read-only mounts, caches, limits, mode.
    p.allowHosts = list(
      flagValue(args, "--allow") ??
        (await ask(
          "extra allowed hosts on private ranges (host[:port] or cidr[:port], comma-separated)",
          p.allowHosts.join(",") || "none",
        ).then((v) => (v === "none" ? "" : v))),
    );
    p.mounts = list(
      flagValue(args, "--mount") ??
        (await ask(
          "extra READ-ONLY mounts (/host/path[:/box/path], comma-separated)",
          p.mounts.join(",") || "none",
        ).then((v) => (v === "none" ? "" : v))),
    );
    p.cacheVolumes = list(
      flagValue(args, "--cache") ??
        (await ask(
          `package-cache volumes shared across runs (${Object.keys(CACHE_VOLUMES).join(",")})`,
          p.cacheVolumes.join(",") || "none",
        ).then((v) => (v === "none" ? "" : v))),
    );
    const cpus =
      flagValue(args, "--cpus") ?? (await ask("CPU limit (blank = none)", p.limits.cpus ?? ""));
    const memory =
      flagValue(args, "--memory") ??
      (await ask("memory limit, e.g. 8g (blank = none)", p.limits.memory ?? ""));
    p.limits = { ...p.limits, cpus: cpus || undefined, memory: memory || undefined };
    const mode =
      flagValue(args, "--mode") ??
      (await ask(
        "default mode: fork (private clone, results as a branch) | rw (edit the folder) | ro (read-only)",
        p.mode,
      ));
    if (mode !== "fork" && mode !== "rw" && mode !== "ro")
      throw new Error(`mode must be fork, rw or ro (got ${JSON.stringify(mode)})`);
    p.mode = mode;
    if (p.mode === "fork")
      p.pruneOnExit = await yes(
        "delete a run's clone once its work is fetched (prune on exit)?",
        p.pruneOnExit,
      );

    const normalized = normalizePrefs(p);
    savePrefs(normalized);
    process.stdout.write(`\nsaved ${boxPrefsPath()}\n`);

    // 5. Build the box image now so the first run starts fast.
    if (await yes("build the box image now?", true)) {
      const enabled = Object.entries(normalized.clis)
        .filter(([, v]) => v.enabled)
        .map(([k]) => BOX_CLIS[k]!)
        .filter(Boolean);
      const r = await ensureBoxImage(backend, normalized.image, enabled, (m) =>
        process.stdout.write(`${m}\n`),
      );
      process.stdout.write(`image ready: ${r.tag}\n`);
    }
    process.stdout.write("\nnext: `ay box doctor` to verify isolation, then `ay box claude`.\n");
    return 0;
  } finally {
    rl?.close();
  }
}
