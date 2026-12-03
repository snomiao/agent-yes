// `ay share rotate [--token|--room|--join]`: replace one of this host's share
// secrets, restart the serve daemon onto it, and check that the new value is in
// use and the old one is not. Secrets are never printed, only where they live.
//
// Everything that touches the daemon or the network comes in through
// RotateDeps (ts/shareCmd.ts wires the real ones), so the whole flow is tested
// against a stand-in daemon without restarting anything real.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { agentYesHome } from "./agentYesHome.ts";
import { mintShareRoomUrl, readShareRoom, shareRoomFileName, type ShareRuntime } from "./share.ts";
import { daemonRoomSource, joinSecretFile, type RotateTarget, webrtcRole } from "./shareCore.ts";
import { loadOrCreateServeToken, readServeToken } from "./serveToken.ts";
import { parseWebrtcLink } from "./webrtcLink.ts";

/** What rotate needs to know about the installed daemon (see inspectServeDaemon). */
export interface RotateDaemon {
  args: string[] | null; // null: no serve daemon installed
  port: number | null; // its loopback HTTP port; null: it serves no HTTP
  httpUp: boolean; // answers with the token in the token file
}

export interface RotateDeps {
  inspect(): Promise<RotateDaemon>;
  /** Which runtime hosts the room of a daemon running `args` with `env`. */
  runtime(args: string[], env: Record<string, string>): Promise<ShareRuntime>;
  /** The env the process manager hands the daemon; null when it can't be read. */
  daemonEnv(): Promise<Record<string, string> | null>;
  /** Show the plan and ask [y/N]; true when approved (or -y). */
  confirm(why: string, cmds: string[][]): Promise<boolean>;
  /** `ay serve restart`; its exit code. */
  restart(): Promise<number>;
  /** HTTP status of GET /api/version on 127.0.0.1:`port` with `token`; null: no answer. */
  status(port: number, token: string): Promise<number | null>;
  pidAlive(pid: number): boolean;
  sleep(ms: number): Promise<void>;
  out(text: string): void;
  err(text: string): void;
  /** How long to wait for the restarted daemon (default 30 s). */
  verifyMs?: number;
  /** How long a new room's host must keep its lock to count (default 3 s). */
  stableMs?: number;
  /** This machine's name as ayrs writes it into a room lock (default lockHostname). */
  hostname?(): string;
  /** A pid's start as ayrs records it, or null (default: Linux /proc; none elsewhere). */
  processStart?(pid: number): string | null;
  /** A fresh room url (default share.ts mintShareRoomUrl). */
  mintRoom?(sighost: string): string;
}

/** One check after the restart: passed, failed, or could not be made (null). */
export interface RotateCheck {
  ok: boolean | null;
  text: string;
}

interface Plan {
  why: string;
  cmds: string[][];
  /** Write the new secret. Runs only after the user approved. */
  apply(): Promise<void>;
  /** `before`: the daemon as it was before the restart. */
  verify(deps: RotateDeps, before: RotateDaemon): Promise<RotateCheck[]>;
  /** What changed and where the new secrets are, after apply. */
  done(): string[];
  /** What the user still has to do. */
  next: string;
  /** What the user has to do when the restart failed. */
  afterFailedRestart?: string;
}

const POLL_MS = 1_000;
const errnoCode = (e: unknown) => (e as NodeJS.ErrnoException | null)?.code;
const ignoreMissing = (e: unknown) => {
  if (errnoCode(e) !== "ENOENT") throw e;
};

/** Reflow one paragraph to `width` columns. */
export function wrap(text: string, width = 80): string {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines.join("\n");
}

/** A join secret in the format ayrs mints (e2e::mint_join_secret): `j1.` + 64 hex. */
export function mintJoinSecret(): string {
  return `j1.${randomBytes(32).toString("hex")}`;
}

/**
 * A pid's start as ayrs records it in a room lock (share.rs process_start):
 * `<boot id>:<starttime>` on Linux; null for a pid that is not a process
 * (thread group leader) here.
 */
export function linuxProcessStart(pid: number): string | null {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf-8");
    if (Number(/^Tgid:\s*(\d+)/m.exec(status)?.[1]) !== pid) return null;
    const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
    // Field 22; the command name in field 2 may hold spaces, so count from ")".
    const start = stat
      .slice(stat.lastIndexOf(")") + 1)
      .trim()
      .split(/\s+/)[19];
    if (!start) return null;
    let boot = "";
    try {
      boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf-8").trim();
    } catch {
      /* as ayrs: an empty boot id */
    }
    return `${boot}:${start}`;
  } catch {
    return null;
  }
}

/**
 * This machine's name as ayrs writes it into a room lock's host= line
 * (identity.rs raw_hostname): gethostname on Unix, which os.hostname reads
 * too, and COMPUTERNAME on Windows (the NetBIOS name: upper-case, at most 15
 * characters), which os.hostname (the DNS name) does not match.
 */
export function lockHostname(
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): string {
  return platform === "win32" ? (env.COMPUTERNAME ?? "") : hostname();
}

/** Whether a lock's host= names this machine; Windows names ignore case. */
export function sameLockHost(
  recorded: string,
  here: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "win32" ? recorded.toLowerCase() === here.toLowerCase() : recorded === here;
}

/**
 * The pid that holds a room lock (`.share-host-<room>.pid`) on THIS machine,
 * decided as ayrs decides it (share.rs LockHolder::is_running): another
 * machine's host= line, or a Linux pid whose start differs from the recorded
 * one, holds nothing here. null: nobody here holds the room.
 */
export async function roomLockHolder(lock: string, deps: RotateDeps): Promise<number | null> {
  const text = await readFile(lock, "utf-8").catch(() => "");
  const [first = "", ...rest] = text.split("\n");
  const pid = parseInt(first, 10);
  if (!(pid > 0)) return null;
  const field = (key: string) => rest.find((l) => l.startsWith(`${key}=`))?.slice(key.length + 1);
  const host = field("host");
  if (host !== undefined && !sameLockHost(host, (deps.hostname ?? lockHostname)())) return null;
  const start = deps.processStart ?? (process.platform === "linux" ? linuxProcessStart : null);
  if (start) {
    const now = start(pid);
    if (now === null) return null;
    const recorded = field("start");
    if (recorded !== undefined && recorded !== now) return null;
  }
  return deps.pidAlive(pid) ? pid : null;
}

function planToken(home: string): Plan {
  const file = path.join(home, ".serve-token");
  let old: string | null = null;
  return {
    why: wrap(
      `Rotate this host's serve token: ay deletes it, mints a new one (0600, never printed) ` +
        `and restarts the serve daemon. Every share URL, \`ay remote\` alias and terminal ` +
        `token made from the old token stops working. ay will run:`,
    ),
    cmds: [
      ["rm", file],
      ["ay", "serve", "restart"],
    ],
    async apply() {
      old = await readServeToken(file).catch(() => null); // to prove it is refused
      await unlink(file).catch(ignoreMissing);
      await loadOrCreateServeToken(file);
    },
    verify: (deps, before) => verifyToken(old, deps, before),
    done: () => [`rotated the serve token`, `  new token: ${file} (0600)`],
    next:
      wrap(
        `Every share URL, \`ay remote\` alias and terminal token made from the old token ` +
          `stops working: \`ay share ls --show\` prints this machine's new URLs.`,
      ) + "\n",
  };
}

async function verifyToken(
  old: string | null,
  deps: RotateDeps,
  before: RotateDaemon,
): Promise<RotateCheck[]> {
  if (before.port === null)
    return [
      {
        ok: null,
        text: `not checked over HTTP: the daemon serves no HTTP port (it reads the new token as it starts)`,
      },
    ];
  const deadline = Date.now() + (deps.verifyMs ?? 30_000);
  let d = await deps.inspect();
  while (!d.httpUp && Date.now() < deadline) {
    await deps.sleep(POLL_MS);
    d = await deps.inspect();
  }
  const port = d.port ?? before.port; // portless: it may move across the restart
  if (!d.httpUp)
    return [
      {
        ok: false,
        text: `the daemon did not answer with the new token on 127.0.0.1:${port} within ${Math.round((deps.verifyMs ?? 30_000) / 1000)}s: see \`ay share ls\``,
      },
    ];
  const checks: RotateCheck[] = [
    { ok: true, text: `the new token works: 127.0.0.1:${port}/api/version answers` },
  ];
  if (!old) checks.push({ ok: null, text: `there was no old token to test` });
  else {
    const status = await deps.status(port, old);
    checks.push(
      status === 401
        ? { ok: true, text: `the old token is refused (HTTP 401)` }
        : {
            ok: false,
            text: `the old token was not refused: ${status === null ? "no answer" : `HTTP ${status}`}, expected HTTP 401`,
          },
    );
  }
  return checks;
}

interface RoomRotation {
  runtime: ShareRuntime;
  home: string;
  roomFile: string;
  old: string;
  newRoom: string;
  /** The old room had a join secret, which goes once nobody here hosts the old room. */
  oldJoin: string | null;
}

async function planRoom(
  target: "room" | "join",
  args: string[],
  home: string,
  deps: RotateDeps,
  env: Record<string, string> | null,
): Promise<Plan | { error: string }> {
  const role = webrtcRole(args);
  if (role === null)
    return {
      error: `this daemon doesn't share over webrtc, so it has no room to rotate (\`ay share new webrtc\` sets one up)`,
    };
  if (role === "member")
    return {
      error:
        `this daemon is a member of another host's room: only the room's owner can rotate it.\n` +
        `  \`ay share rotate --token\` rotates this host's own serve token`,
    };
  if (daemonRoomSource(args) === "args")
    return {
      error: `this daemon's room is fixed by its install args (\`--webrtc <link>\`): reinstall it without the link to host a room ay can rotate`,
    };
  const runtime = await deps.runtime(args, env ?? {});
  if (target === "join" && runtime === "ts")
    return {
      error: `only the Rust daemon (ayrs) hosts room members, so this room has no join secret to rotate`,
    };
  const roomFile = path.join(home, shareRoomFileName(runtime));
  const oldUrl = await readShareRoom(runtime);
  const old = oldUrl ? parseWebrtcLink(oldUrl) : null;
  if (!old)
    return {
      error: `no room has been minted yet (${roomFile}): the daemon mints one as it starts`,
    };
  // Only ayrs reads a room's join secret. Anything but "not there" is no
  // answer: a join requirement that can't be read must not be dropped.
  const oldJoinFile = joinSecretFile(home, old.room);
  let hadJoin = false;
  if (runtime === "rust") {
    try {
      hadJoin = !!(await readFile(oldJoinFile, "utf-8")).trim();
    } catch (e) {
      if (errnoCode(e) !== "ENOENT")
        return {
          error: `cannot read ${oldJoinFile} (${errnoCode(e) ?? (e as Error).message}), so ay cannot tell whether the room requires a join secret`,
        };
    }
  }
  // A room that required a join secret must not come back without one: the
  // first host to present any host token would then pin the new room.
  const mintJoin = runtime === "rust" && (target === "join" || hadJoin);
  if (mintJoin && env === null)
    return {
      error: `could not read the daemon's environment to check for AY_JOIN_SECRET, which would override the join secret file`,
    };
  if (mintJoin && env?.AY_JOIN_SECRET)
    return {
      error: `the daemon's environment sets AY_JOIN_SECRET, which overrides the join secret file: change or remove it there, then rotate`,
    };

  // Member hosts exist wherever the room took a join secret: from the file,
  // or from AY_JOIN_SECRET in the daemon's env (or an env we can't read).
  const members = hadJoin || env === null || !!env.AY_JOIN_SECRET;
  const r: RoomRotation = {
    runtime,
    home,
    roomFile,
    old: old.room,
    newRoom: "",
    oldJoin: hadJoin ? oldJoinFile : null,
  };
  // Member hosts keep the old room and its join secret: rotating this host
  // cannot reach them, so do not claim the old link stops working for them.
  const breaks = members
    ? `Every viewer link and member invite of room ${old.room} stops reaching this machine, ` +
      `and every member must re-join with a new invite: member hosts that joined room ` +
      `${old.room} stay in it, and the old view link still reaches their agents, until ` +
      `each re-joins or is stopped.`
    : `Every viewer link of room ${old.room} stops working.`;
  const intro =
    target === "join"
      ? `Re-mint the room's join secret. The signaling server pins a room's host token, ` +
        `so this moves to a new room as well.`
      : `Move this host to a new room.`;
  return {
    why: wrap(
      `${intro} ay replaces ${roomFile} with a new room${mintJoin ? " and join secret" : ""} ` +
        `(0600, never printed) and restarts the serve daemon` +
        (hadJoin ? `; the old join secret goes once no process here hosts the old room` : ``) +
        `. ${breaks} ay will run:`,
    ),
    cmds: [["ay", "serve", "restart"], ...(hadJoin ? [["rm", oldJoinFile]] : [])],
    async apply() {
      const url = (deps.mintRoom ?? mintShareRoomUrl)(old.host);
      const newRoom = parseWebrtcLink(url)!.room;
      const newJoin = joinSecretFile(home, newRoom);
      const tmp = `${roomFile}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      let wroteJoin = false;
      try {
        // The join secret first: the room must never be on disk without it.
        if (mintJoin) {
          await writeFile(newJoin, mintJoinSecret(), { mode: 0o600, flag: "wx" });
          wroteJoin = true;
        }
        await writeFile(tmp, url, { mode: 0o600, flag: "wx" });
        await rename(tmp, roomFile); // all or nothing: the old room until here
      } catch (e) {
        await unlink(tmp).catch(() => {});
        if (wroteJoin) await unlink(newJoin).catch(() => {});
        throw e;
      }
      r.newRoom = newRoom;
    },
    verify: (d) => verifyRoom(r, d),
    done: () => [
      `rotated the room: ${old.room} -> ${r.newRoom}`,
      `  new room: ${roomFile} (0600)`,
      ...(mintJoin ? [`  new join secret: ${joinSecretFile(home, r.newRoom)} (0600)`] : []),
    ],
    next:
      wrap(
        `${breaks} \`ay share ls --show\` prints the new view link` +
          (mintJoin ? `; run \`ay share invite --member\` for each member.` : `.`),
      ) + "\n",
    afterFailedRestart: hadJoin
      ? wrap(
          `The old room's join secret stays in ${oldJoinFile}: delete it once \`ay serve ` +
            `restart\` succeeded and no process here hosts room ${old.room}.`,
        ) + "\n"
      : undefined,
  };
}

async function verifyRoom(r: RoomRotation, deps: RotateDeps): Promise<RotateCheck[]> {
  const checks: RotateCheck[] = [];
  const onDisk = await readShareRoom(r.runtime);
  checks.push(
    onDisk && parseWebrtcLink(onDisk)?.room === r.newRoom
      ? { ok: true, text: `${r.roomFile} holds the new room` }
      : { ok: false, text: `${r.roomFile} does not hold the new room ${r.newRoom}` },
  );
  // Who hosts the new room: ayrs records its pid in .share-host-<room>.pid as
  // it claims the room; the TypeScript host writes the link it serves to
  // .share-link. A claim alone is not hosting: the same holder must still be
  // there a few seconds later.
  const hostLock = (room: string) => path.join(r.home, `.share-host-${room}.pid`);
  const shareLink = path.join(r.home, ".share-link");
  const holder = async (): Promise<number | null> => {
    if (r.runtime === "rust") return roomLockHolder(hostLock(r.newRoom), deps);
    return (await readFile(shareLink, "utf-8").catch(() => "")).includes(r.newRoom) ? 0 : null;
  };
  const deadline = Date.now() + (deps.verifyMs ?? 30_000);
  let hosted: number | null = null;
  for (;;) {
    const first = await holder();
    if (first !== null) {
      await deps.sleep(deps.stableMs ?? 3_000);
      if ((await holder()) === first) {
        hosted = first;
        break;
      }
    }
    if (Date.now() >= deadline) break;
    await deps.sleep(POLL_MS);
  }
  checks.push(
    hosted === null
      ? {
          ok: false,
          text: `the daemon did not take the new room within ${Math.round((deps.verifyMs ?? 30_000) / 1000)}s: see \`ay share ls\``,
        }
      : r.runtime === "rust"
        ? { ok: true, text: `pid ${hosted} hosts the new room (${hostLock(r.newRoom)})` }
        : { ok: true, text: `the daemon serves the new room (${shareLink})` },
  );
  if (r.runtime === "ts") {
    checks.push({
      ok: null,
      text: `not checked whether the old room is still hosted: the TypeScript host keeps no per-room lock`,
    });
    return checks;
  }
  // The old join secret may go only once nothing here hosts the old room: a
  // surviving old ayrs re-reads it at every re-hello, and without it would be
  // refused, then mint a room of its own (without a join secret) over the
  // room file.
  const oldHolder = await roomLockHolder(hostLock(r.old), deps);
  if (oldHolder !== null) {
    checks.push({
      ok: false,
      text: `pid ${oldHolder} on this machine still hosts the old room ${r.old}`,
    });
    if (r.oldJoin)
      checks.push({
        ok: null,
        text: `kept the old room's join secret: kill ${oldHolder}, then rm ${r.oldJoin}`,
      });
    return checks;
  }
  checks.push({ ok: true, text: `no process on this machine hosts the old room ${r.old}` });
  if (r.oldJoin) {
    try {
      await unlink(r.oldJoin).catch(ignoreMissing);
      checks.push({ ok: true, text: `the old room's join secret is deleted` });
    } catch (e) {
      checks.push({ ok: false, text: `could not delete ${r.oldJoin}: ${(e as Error).message}` });
    }
  }
  return checks;
}

/** The report after a rotation: what changed, each check, and what is left to do. */
export function formatRotation(done: string[], checks: RotateCheck[], next: string): string {
  const mark = (c: RotateCheck) =>
    c.ok === true ? "verified:" : c.ok === false ? "FAILED:" : "not verified:";
  return (
    done.join("\n") + "\n" + checks.map((c) => `  ${mark(c)} ${c.text}\n`).join("") + "\n" + next
  );
}

function refuse(deps: RotateDeps, why: string): number {
  deps.err(`ay share rotate: ${why}\n`);
  return 1;
}

/**
 * Rotate `target`, restart the daemon and verify. Every refusal is decided
 * before anything is written, and nothing is written without the user's yes.
 * 0: rotated and nothing failed (some checks may not have been possible, and
 * say so); 1: refused, declined, or a check failed.
 */
export async function rotateShare(target: RotateTarget, deps: RotateDeps): Promise<number> {
  const home = agentYesHome();
  const daemon = await deps.inspect();
  if (daemon.args === null)
    return refuse(
      deps,
      `no serve daemon is installed, so nothing would pick up a new secret.\n` +
        `  \`ay share new <mode>\` installs one.`,
    );
  if (target === "token" && daemon.args.some((a) => a === "--token" || a.startsWith("--token=")))
    return refuse(
      deps,
      `this daemon was installed with --token, so it never reads the token file: reinstall it without --token to use a token ay can rotate`,
    );
  const plan =
    target === "token"
      ? planToken(home)
      : await planRoom(target, daemon.args, home, deps, await deps.daemonEnv());
  if ("error" in plan) return refuse(deps, plan.error);
  if (!(await deps.confirm(plan.why, plan.cmds))) {
    deps.err(`not changed: nothing was deleted or minted (-y approves without a prompt)\n`);
    return 1;
  }
  try {
    await plan.apply();
  } catch (e) {
    return refuse(
      deps,
      `could not write the new secret (${(e as Error).message}); the daemon was not restarted`,
    );
  }
  const code = await deps.restart();
  if (code !== 0) {
    deps.err(
      `${plan.done().join("\n")}\n` +
        wrap(
          `ay share rotate: \`ay serve restart\` failed (exit ${code}), so the daemon may still ` +
            `run with the old secret. The new one is on disk: run \`ay serve restart\`, then ` +
            `\`ay share ls\`.`,
        ) +
        "\n" +
        (plan.afterFailedRestart ?? ""),
    );
    return code || 1;
  }
  const checks = await plan.verify(deps, daemon);
  deps.out(formatRotation(plan.done(), checks, plan.next));
  return checks.some((c) => c.ok === false) ? 1 : 0;
}
