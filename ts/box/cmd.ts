/**
 * `ay box` management verbs: setup, config, doctor, gc, help. `ay box <cli> …` itself is rewritten in cli.ts
 * into a normal launch (see launch.ts).
 */
import { spawnSync } from "node:child_process";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { stringify as stringifyYaml } from "yaml";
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

export const BOX_HELP = `Usage: ay box <cli> [args…]      run an agent CLI with full permission in an isolated container
       ay box setup [--yes]        one-time setup (engine, image, CLIs, network exceptions, limits)
       ay box config [show|path|edit|set <key> <value>]
       ay box doctor               check engine, image, credentials, and that isolation holds
       ay box gc                   remove leftovers of crashed runs

CLIs: claude (--dangerously-skip-permissions), codex (--dangerously-bypass-approvals-and-sandbox).
The box sees only the current folder (at /work), reaches the internet but not
the host, LAN, tailnet, other containers or link-local, gets its own network per
run, and gets a read-only copy of your host login without the refresh token.
Boxed agents show up in ay ls / tail / status / send like any other.

Examples:
  ay box setup
  ay box claude -- "fix the failing test"
  ay box codex
  ay box config set limits.memory 8g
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
        const { gcBox } = await import("./run.ts");
        const removed = await gcBox(createBackend(loadPrefs().prefs));
        process.stdout.write(
          removed.length ? `removed:\n  ${removed.join("\n  ")}\n` : "nothing to remove\n",
        );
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
    process.stderr.write(`ay box: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

function cmdConfig(args: string[]): number {
  const [sub, key, ...value] = args;
  const file = boxPrefsPath();
  switch (sub ?? "show") {
    case "show": {
      const { prefs, exists } = loadPrefs();
      process.stdout.write(
        `# ${file}${exists ? "" : " (not created yet — defaults shown; run `ay box setup`)"}\n`,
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
      const editor = process.env.VISUAL || process.env.EDITOR || "vi";
      const r = spawnSync(editor, [file], {
        stdio: "inherit",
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

    // 4. Network exceptions, read-only mounts, caches, limits, same-folder guard.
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
    const guard =
      flagValue(args, "--same-folder") ??
      (await ask("when another agent works in the same folder: warn | worktree", p.sameFolder));
    p.sameFolder = guard === "worktree" ? "worktree" : "warn";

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
