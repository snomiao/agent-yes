// `ay share rotate [--token|--room|--join]`: replace one of this host's share
// secrets, restart the serve daemon onto it, and check that the new value is in
// use and the old one is not. Secrets are never printed, only where they live.
//
// Everything that touches the daemon or the network comes in through
// RotateDeps (ts/shareCmd.ts wires the real ones), so the whole flow is tested
// against a stand-in daemon without restarting anything real.
import { randomBytes } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { agentYesHome } from "./agentYesHome.ts";
import {
  loadOrCreateShareRoom,
  readShareRoom,
  shareRoomFileName,
  type ShareRuntime,
} from "./share.ts";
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
  /** Which runtime hosts the room of a daemon running `args`. */
  runtime(args: string[]): Promise<ShareRuntime>;
  /** The env the process manager hands the daemon. */
  daemonEnv(): Promise<Record<string, string>>;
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
}

/** One check after the restart: passed, failed, or could not be made (null). */
export interface RotateCheck {
  ok: boolean | null;
  text: string;
}

interface Plan {
  why: string;
  cmds: string[][];
  /** Delete and mint. Runs only after the user approved. */
  apply(): Promise<void>;
  /** What may go only once the new daemon runs: the old one still reads it. */
  cleanup?(): Promise<void>;
  /** `before`: the daemon as it was before the restart. */
  verify(deps: RotateDeps, before: RotateDaemon): Promise<RotateCheck[]>;
  /** What changed and where the new secrets are, after apply. */
  done(): string[];
  /** What the user still has to do. */
  next: string;
}

const POLL_MS = 1_000;
const ignoreMissing = (e: unknown) => {
  if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
};
const firstLinePid = async (file: string): Promise<number | null> => {
  const pid = parseInt(await readFile(file, "utf-8").catch(() => ""), 10);
  return pid > 0 ? pid : null;
};


/** A join secret in the format ayrs mints (e2e::mint_join_secret): `j1.` + 64 hex. */
export function mintJoinSecret(): string {
  return `j1.${randomBytes(32).toString("hex")}`;
}

function planToken(home: string): Plan {
  const file = path.join(home, ".serve-token");
  let old: string | null = null;
  return {
    why:
      `Rotate this host's serve token: ay deletes it, mints a new one (0600, never\n` +
      `printed) and restarts the serve daemon. Every share URL, \`ay remote\` alias and\n` +
      `terminal token made from the old token stops working. ay will run:`,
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
      `Every share URL, \`ay remote\` alias and terminal token made from the old token\n` +
      `stops working: \`ay share ls --show\` prints this machine's new URLs.\n`,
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

async function planRoom(
  target: "room" | "join",
  args: string[],
  home: string,
  deps: RotateDeps,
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
  const runtime = await deps.runtime(args);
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
  const oldJoin = joinSecretFile(home, old.room);
  const hadJoin = !!(await readFile(oldJoin, "utf-8").catch(() => "")).trim();
  // A room that required a join secret must not come back without one: the
  // first host to present any host token would then pin the new room.
  const mintJoin = runtime === "rust" && (target === "join" || hadJoin);
  if (mintJoin && (await deps.daemonEnv()).AY_JOIN_SECRET)
    return {
      error: `the daemon's environment sets AY_JOIN_SECRET, which overrides the join secret file: change or remove it there, then rotate`,
    };

  let newRoom = "";
  const breaks = mintJoin
    ? `Every viewer link and every member invite of room ${old.room} stops working;\nevery member must re-join.`
    : `Every viewer link of room ${old.room} stops working.`;
  const why =
    (target === "join"
      ? `Re-mint the room's join secret. The signaling server pins a room's host token,\n` +
        `so this moves to a new room as well. `
      : `Move this host to a new room. `) +
    `ay deletes the room${hadJoin ? " and its join secret" : ""}, mints a new room${mintJoin ? " and join secret" : ""}\n` +
    `(0600, never printed) and restarts the serve daemon. ${breaks} ay will run:`;
  return {
    why,
    cmds: [
      ["rm", roomFile, ...(hadJoin ? [oldJoin] : [])],
      ["ay", "serve", "restart"],
    ],
    async apply() {
      await unlink(roomFile).catch(ignoreMissing);
      newRoom = parseWebrtcLink(await loadOrCreateShareRoom(old.host, runtime))!.room;
      if (mintJoin)
        await writeFile(joinSecretFile(home, newRoom), mintJoinSecret(), { mode: 0o600, flag: "wx" });
    },
    // The running ayrs re-reads its room's join secret at every re-hello:
    // without it the signaling server refuses the host, and ayrs mints a room
    // of its own over the new room file. So it goes only after the restart.
    async cleanup() {
      if (hadJoin) await unlink(oldJoin).catch(ignoreMissing);
    },
    verify: (d) => verifyRoom({ runtime, home, roomFile, old: old.room, newRoom, hadJoin }, d),
    done: () => [
      `rotated the room: ${old.room} -> ${newRoom}`,
      `  new room: ${roomFile} (0600)`,
      ...(mintJoin ? [`  new join secret: ${joinSecretFile(home, newRoom)} (0600)`] : []),
    ],
    next:
      `${breaks}\n\`ay share ls --show\` prints the new view link` +
      (mintJoin ? `; run \`ay share invite --member\` for each member.\n` : `.\n`),
  };
}

async function verifyRoom(
  r: {
    runtime: ShareRuntime;
    home: string;
    roomFile: string;
    old: string;
    newRoom: string;
    hadJoin: boolean;
  },
  deps: RotateDeps,
): Promise<RotateCheck[]> {
  const checks: RotateCheck[] = [];
  const onDisk = await readShareRoom(r.runtime);
  checks.push(
    onDisk && parseWebrtcLink(onDisk)?.room === r.newRoom
      ? { ok: true, text: `${r.roomFile} holds the new room` }
      : { ok: false, text: `${r.roomFile} does not hold the new room ${r.newRoom}` },
  );
  // Who hosts the new room: ayrs records its pid in .share-host-<room>.pid as
  // it claims the room; the TypeScript host writes the link it serves to
  // .share-link.
  const hostLock = (room: string) => path.join(r.home, `.share-host-${room}.pid`);
  const hostsNew = async (): Promise<string | null> => {
    if (r.runtime === "ts") {
      const link = await readFile(path.join(r.home, ".share-link"), "utf-8").catch(() => "");
      return link.includes(r.newRoom)
        ? `the daemon serves the new room (${path.join(r.home, ".share-link")})`
        : null;
    }
    const pid = await firstLinePid(hostLock(r.newRoom));
    return pid && deps.pidAlive(pid)
      ? `pid ${pid} hosts the new room (${hostLock(r.newRoom)})`
      : null;
  };
  const deadline = Date.now() + (deps.verifyMs ?? 30_000);
  let hosted = await hostsNew();
  while (!hosted && Date.now() < deadline) {
    await deps.sleep(POLL_MS);
    hosted = await hostsNew();
  }
  checks.push(
    hosted
      ? { ok: true, text: hosted }
      : {
          ok: false,
          text: `the daemon did not take the new room within ${Math.round((deps.verifyMs ?? 30_000) / 1000)}s: see \`ay share ls\``,
        },
  );
  if (r.runtime === "rust") {
    const pid = await firstLinePid(hostLock(r.old));
    checks.push(
      pid && deps.pidAlive(pid)
        ? { ok: false, text: `pid ${pid} still hosts the old room ${r.old}` }
        : { ok: true, text: `no live process hosts the old room ${r.old}` },
    );
  }
  if (r.hadJoin) {
    const left = await readFile(joinSecretFile(r.home, r.old), "utf-8").catch(() => null);
    checks.push(
      left === null
        ? { ok: true, text: `the old room's join secret is deleted` }
        : { ok: false, text: `${joinSecretFile(r.home, r.old)} is still there` },
    );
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
 * before anything is deleted, and nothing is deleted or minted without the
 * user's yes. 0: rotated and nothing failed (some checks may not have been
 * possible, and say so); 1: refused, declined, or a check failed.
 */
export async function rotateShare(target: RotateTarget, deps: RotateDeps): Promise<number> {
  const home = agentYesHome();
  const daemon = await deps.inspect();
  if (daemon.args === null) {
    deps.err(
      `ay share rotate: no serve daemon is installed, so nothing would pick up a new secret.\n` +
        `  \`ay share new <mode>\` installs one.\n`,
    );
    return 1;
  }
  if (target === "token" && daemon.args.some((a) => a === "--token" || a.startsWith("--token=")))
    return refuse(
      deps,
      `this daemon was installed with --token, so it never reads the token file: reinstall it without --token to use a token ay can rotate`,
    );
  const plan =
    target === "token" ? planToken(home) : await planRoom(target, daemon.args, home, deps);
  if ("error" in plan) return refuse(deps, plan.error);
  if (!(await deps.confirm(plan.why, plan.cmds))) {
    deps.err(`not changed: nothing was deleted or minted (-y approves without a prompt)\n`);
    return 1;
  }
  await plan.apply();
  const code = await deps.restart();
  if (code !== 0) {
    deps.err(
      `${plan.done().join("\n")}\n` +
        `ay share rotate: the daemon did not restart (exit ${code}), so it still uses the old\n` +
        `secret. The new one is on disk: run \`ay serve restart\`, then \`ay share ls\`.\n`,
    );
    return code || 1;
  }
  await plan.cleanup?.();
  const checks = await plan.verify(deps, daemon);
  deps.out(formatRotation(plan.done(), checks, plan.next));
  return checks.some((c) => c.ok === false) ? 1 : 0;
}
