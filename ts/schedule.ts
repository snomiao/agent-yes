import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { parseStore, storeFile } from "./schedules.ts";
import { createHash } from "node:crypto";
import { SUPPORTED_CLIS } from "./SUPPORTED_CLIS.ts";
import { resolveSpawnCwd } from "./workspaceConfig.ts";
import { ensureBootAutostart } from "./oxmgrService.ts";
import { ensureNodeRuntime, liveEnv, resolveOxmgrBin } from "./nodeRuntime.ts";
import { ownCwd, ownWhich } from "./ownEnv.ts";
import { ayScriptOnPath } from "./ayScript.ts";
import { nativeRoot, staleScheduleLines, type StoredSchedule } from "./nativeMigration.ts";

// `ay schedule` — run an agent on a recurring schedule via oxmgr's cron support.
// A scheduled job runs once immediately AND on every cron tick (with
// --restart never so it isn't relaunched merely on exit), and — like the share
// daemon — survives reboot once oxmgr's system service is installed.

const SCHED_PREFIX = "agent-yes-cron-";

/** `HH:MM` → a daily cron; otherwise a raw 5-field cron passes through. null if neither. */
export function toCron(spec: string): string | null {
  const s = spec.trim();
  const hm = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (hm) {
    const h = Number(hm[1]),
      m = Number(hm[2]);
    return h < 24 && m < 60 ? `${m} ${h} * * *` : null;
  }
  return /^\S+(\s+\S+){4}$/.test(s) ? s : null; // exactly 5 whitespace-separated fields
}

/** Single-quote for oxmgr's shell-style command parsing (verified: it respects quotes). */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The `ay` a new schedule stores for bun to run: the JavaScript entry behind
 * the `ay` on PATH, by its real path. Not the link in a bin directory: where
 * `ay` is the native command, that link leads to a file bun cannot run, and
 * the stored command has to outlive the next update either way. When the user
 * has no `ay` on PATH (npx, a package script), the one that runs now.
 * (`lookup` and `realpath` are replaceable in tests.)
 */
export function scheduleEntry(
  lookup: () => string | undefined = () => ayScriptOnPath(process.argv[1]),
  realpath: (file: string) => string = realpathSync,
): string | undefined {
  const found = lookup();
  if (found === undefined) return undefined;
  try {
    return realpath(found);
  } catch {
    return found;
  }
}

/**
 * The schedules `ay schedule` registered, as oxmgr keeps them: each one's
 * name and the words of its command. Read from oxmgr's state file, so that
 * asking starts nothing (see oxmgrStoredCommands in ts/serve.ts).
 */
export async function storedSchedules(statePath?: string): Promise<StoredSchedule[]> {
  const { oxmgrStoredCommands } = await import("./serve.ts");
  return (await oxmgrStoredCommands(statePath)).filter(({ name }) => name.startsWith(SCHED_PREFIX));
}

/**
 * Say, on stderr, which schedules still start `ay` through bun although `ay`
 * is a native file now (ts/nativeMigration.ts): they no longer run. Only in
 * the packed native package (`nativeRoot`), as ts/cli.ts gates `migrateOnce`:
 * in a package without a launcher no schedule can be stale, and the check
 * would load ts/serve.ts and read oxmgr's state file for nothing.
 */
export async function sayStaleSchedules(
  root: () => string | null = nativeRoot,
  read: () => Promise<StoredSchedule[]> = storedSchedules,
  write: (text: string) => void = (text) => process.stderr.write(text),
): Promise<void> {
  try {
    if (root() === null) return;
    const lines = staleScheduleLines(await read());
    if (lines.length > 0) write(lines.join("\n") + "\n");
  } catch {
    // Saying it is extra: the command's own result stands.
  }
}

function schedName(explicit: string | undefined, cli: string, key: string): string {
  if (explicit) return explicit.startsWith(SCHED_PREFIX) ? explicit : SCHED_PREFIX + explicit;
  return SCHED_PREFIX + cli + "-" + createHash("sha1").update(key).digest("hex").slice(0, 6);
}

async function run(cmd: string[]): Promise<{ code: number }> {
  // env: liveEnv() — oxmgr's global bin is a `#!/usr/bin/env node` script, and
  // ensureNodeRuntime's shim PATH prepend only reaches children given the LIVE
  // process.env (Bun.spawn's implicit inheritance uses the startup environ).
  const p = Bun.spawn(cmd, {
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    env: liveEnv(),
    cwd: ownCwd(),
  });
  return { code: (await p.exited) ?? 1 };
}

/** The read-only timetable shared by the CLI and device sync. Process manager
 * records also contain command arguments and environment; only project times and names. */
export async function scheduleSummary() {
  const file = await readFile(storeFile(), "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  const reminders = parseStore(file).entries.map(({ name, cron, tz, enabled }) => ({
    name,
    cron,
    tz,
    enabled,
  }));
  const ox = ownWhich("oxmgr");
  if (!ox) return reminders;
  await ensureNodeRuntime();
  // Use runManagerCmd (bounded by child exit + grace, not EOF): when
  // `oxmgr list --json` cold-starts its daemon, the daemon inherits stdout
  // and keeps the pipe open past client exit, which made `execFile` hit its
  // 3 s timeout.
  const { runManagerCmd } = await import("./serve.ts");
  const res = await runManagerCmd([ox, "list", "--json"], {
    capture: true,
    timeoutMs: 3000,
    maxBytes: 8 * 1024 * 1024,
  });
  if (res.timedOut || res.code !== 0) {
    throw new Error(res.timedOut ? "oxmgr list timed out" : `oxmgr list exited ${res.code}`);
  }
  const rows: { name?: string; cron_restart?: string; desired_state?: string }[] = JSON.parse(
    res.stdout,
  );
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return [
    ...rows.flatMap((row) =>
      typeof row?.name === "string" &&
      row.name.startsWith(SCHED_PREFIX) &&
      typeof row.cron_restart === "string"
        ? [{ name: row.name, cron: row.cron_restart, tz, enabled: row.desired_state !== "stopped" }]
        : [],
    ),
    ...reminders,
  ];
}

export async function cmdSchedule(rest: string[]): Promise<number> {
  if ((rest[0] === "list" || rest[0] === "ls") && rest[1] === "--json") {
    try {
      console.log(JSON.stringify(await scheduleSummary()));
      return 0;
    } catch {
      console.error("ay schedule: timetable unavailable");
      return 1;
    }
  }
  // On a bun-only box oxmgr's `#!/usr/bin/env node` launcher needs the node→bun
  // shim before ANY oxmgr call below can exec (same fix as serve-install).
  await ensureNodeRuntime();
  const oxmgrBin = resolveOxmgrBin();
  if (!oxmgrBin) {
    process.stderr.write(
      "ay schedule: oxmgr not found\n" +
        "  install with:  cargo install oxmgr\n" +
        "             or: bun add -g oxmgr\n",
    );
    return 1;
  }

  const sub = rest[0];

  if (!sub || sub === "-h" || sub === "--help") {
    process.stdout.write(
      `Usage:\n` +
        `  ay schedule <when> <cli> [--cwd DIR] [--name N] [-- <prompt>]\n` +
        `                                    schedule a recurring agent\n` +
        `  ay schedule list                  list scheduled agents (--json for timetable metadata)\n` +
        `  ay schedule remove <name>         remove one\n\n` +
        `<when> is a daily HH:MM (e.g. 10:00) or a 5-field cron ("0 10 * * *").\n` +
        `The agent runs once now and then on every tick, and survives reboot.\n\n` +
        `Example — a 10am daily QA pass:\n` +
        `  ay schedule 10:00 claude --cwd ~/ws/product -- "run a full QA pass and write a report"\n`,
    );
    return 0;
  }

  if (sub === "list" || sub === "ls") {
    // oxmgr lists everything; scheduled agents are the agent-yes-cron-* rows.
    process.stdout.write(`scheduled agents are named '${SCHED_PREFIX}*':\n`);
    const code = (await run([oxmgrBin, "list"])).code;
    // the shared store's `ay cron` reminders (one listing for both: ay schedules ls)
    process.stdout.write(`\nay cron reminders (fired by the scheduler daemon):\n`);
    await (await import("./schedulesCli.ts")).cmdCron(["ls"]);
    await sayStaleSchedules();
    return code;
  }

  if (sub === "remove" || sub === "rm" || sub === "delete") {
    const name = rest[1];
    if (!name) {
      process.stderr.write("usage: ay schedule remove <name>\n");
      return 1;
    }
    const full = name.startsWith(SCHED_PREFIX) ? name : SCHED_PREFIX + name;
    return (await run([oxmgrBin, "delete", full])).code;
  }

  // ay schedule <when> <cli> [--cwd DIR] [--name N] [-- <prompt>]
  const dashIdx = rest.indexOf("--");
  const head = dashIdx >= 0 ? rest.slice(0, dashIdx) : rest;
  const prompt = dashIdx >= 0 ? rest.slice(dashIdx + 1).join(" ") : "";

  let nameFlag: string | undefined;
  let cwdFlag: string | undefined;
  const pos: string[] = [];
  for (let i = 0; i < head.length; i++) {
    if (head[i] === "--name") nameFlag = head[++i];
    else if (head[i] === "--cwd") cwdFlag = head[++i];
    else pos.push(head[i]!);
  }

  const [when, cli] = pos;
  if (!when || !cli) {
    process.stderr.write("usage: ay schedule <when> <cli> [-- <prompt>]\n");
    return 1;
  }
  const cron = toCron(when);
  if (!cron) {
    process.stderr.write(`ay schedule: bad <when> "${when}" — use HH:MM or a 5-field cron\n`);
    return 1;
  }
  if (!SUPPORTED_CLIS.includes(cli as never)) {
    process.stderr.write(`ay schedule: unsupported cli "${cli}"\n`);
    return 1;
  }

  const cwd = resolveSpawnCwd(cwdFlag);
  // Absolute interpreter + bin: oxmgr's daemon PATH may lack ~/.bun/bin. Quote
  // every piece — oxmgr shell-parses the command, so a space in the interpreter
  // path, the ay path, or the prompt would otherwise split into bogus args.
  const ayBin = scheduleEntry();
  const ayInvoke = ayBin ? `${shellQuote(process.execPath)} ${shellQuote(ayBin)}` : "ay";
  const agentCmd = `${ayInvoke} ${cli}${prompt ? ` -- ${shellQuote(prompt)}` : ""}`;
  const name = schedName(nameFlag, cli, cron + "\0" + prompt + "\0" + cwd);

  const { code } = await run([
    oxmgrBin,
    "start",
    agentCmd,
    "--name",
    name,
    "--cwd",
    cwd,
    "--restart",
    "never", // only (re)launched by the cron tick, not on plain exit
    "--cron-restart",
    cron,
  ]);
  if (code !== 0) return code;

  // Persist across reboots (idempotent; same wrapper the daemon install uses).
  // Best-effort: the schedule is already registered, so don't fail the command if
  // boot registration can't be done here — just report it honestly. This SKIPS
  // the install when the service is already registered, so it won't bounce the
  // oxmgr daemon (and every process it manages) on a routine `ay schedule`.
  const onBoot = await ensureBootAutostart(oxmgrBin);

  process.stdout.write(
    `\nscheduled '${name}'\n` +
      `  ${cli}${prompt ? ` -- "${prompt.slice(0, 60)}${prompt.length > 60 ? "…" : ""}"` : ""}\n` +
      `  when: ${cron}   cwd: ${cwd}\n` +
      (onBoot
        ? `  runs now and on every tick; survives reboot.\n`
        : `  runs now and on every tick.\n` +
          `  start-on-boot: not registered — run \`oxmgr service install\` to enable\n`) +
      `\n  ay schedule list                     # all scheduled agents\n` +
      `  ay schedule remove ${name.slice(SCHED_PREFIX.length)}\n`,
  );
  await sayStaleSchedules();
  return 0;
}
