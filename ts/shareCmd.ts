import { networkInterfaces } from "node:os";
import { createInterface } from "node:readline/promises";
import { isDaemonEnvName, liveEnv } from "./nodeRuntime.ts";
import { ownInstall, ownWhich } from "./ownEnv.ts";
import {
  DEFAULT_SHARE_PORT,
  DEFAULT_TS_PATH,
  DEFAULT_JOIN_ALIAS,
  SHARE_MODES,
  type RotateTarget,
  type ShareFacts,
  type ShareMode,
  type ShareOptions,
  type TailscaleFacts,
  type InviteRole,
  buildShareReport,
  defaultInvitePath,
  joinCommands,
  joinLinkProblem,
  joinSecretFile,
  looksLikePath,
  outTargetProblem,
  type OutTarget,
  shellQuote,
  MEMBERS_VIEWERS_NOTE,
  NO_WEBRTC_ROOM,
  type ShareEdits,
  keepRoomRuntime,
  otherTailscaleRoutes,
  uninstallWhy,
  membersAlias,
  planEdit,
  planRemove,
  webrtcRole,
  inviteFromText,
  firstMintWhy,
  memberInviteJson,
  linkFromJoinSecretOutput,
  inviteMessage,
  memberLinkSource,
  planJoin,
  daemonRoomSource,
  displayServeArgs,
  dropFlagWithValue,
  findTailscaleRoute,
  flagValue,
  formatShareNew,
  formatShareReport,
  maskSecretText,
  httpShareUrl,
  parseShareArgs,
  pickLanIp,
  planDaemonArgs,
  portlessInstallArgv,
  shareNewJson,
  tailscaleDnsName,
  tailscaleServeArgv,
  tailscaleServeOffArgv,
  tailscaleUserspace,
  tailscaleUserspaceNote,
} from "./shareCore.ts";
import { ownFetch } from "./ownFetch.ts";

// `ay share` — manage every way this machine is shared.
//   ay share                 help + a one-screen status (read-only: no prompts, no minting)
//   ay share ls [--json]     every share: daemon, HTTP, local/lan/portless/tailscale/webrtc
//   ay share new <mode>      guided "make this machine reachable" (alias: `ay share <mode>`)
//   ay share rotate          replace the serve token, room or join secret; restart; verify
// `new` makes sure the serve daemon runs with the args that mode needs
// (delegating to `ay serve install`), and prints ONE URL that both opens the web
// console in a browser and is what another machine passes to `ay connect`. The
// HTTP modes carry the host's serve token in the fragment (#k=), the webrtc mode
// the room link — same secret for UI and CLI. Every secret is masked in what we
// print (links, daemon args, --json) unless the user passes --show.
//
// Every command we'd run on the user's behalf — our own daemon install and,
// above all, third-party tools (tailscale, portless) — is printed verbatim and
// gated on a [y/N] prompt (default no), so what happens is exactly what they
// read. `--yes` is the scripted form of that consent; the commands still print.

// Spawn a CLI that prints JSON, with a deadline. On timeout the reader is
// abandoned, not awaited (see CLAUDE.md: a grandchild may hold the pipe open).
async function runJson(cmd: string[], timeoutMs = 4000): Promise<any | null> {
  try {
    const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", env: liveEnv() });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const text = await Promise.race([
      new Response(p.stdout).text(),
      new Promise<null>((r) => (timer = setTimeout(() => r(null), timeoutMs))),
    ]);
    clearTimeout(timer);
    if (text === null) {
      p.kill();
      return null;
    }
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function detectTailscale(): Promise<{
  dns: string;
  serveStatus: any;
  userspace: boolean;
} | null> {
  if (!ownWhich("tailscale")) return null;
  const status = await runJson(["tailscale", "status", "--json"]);
  const dns = tailscaleDnsName(status);
  if (!dns) return null;
  return {
    dns,
    serveStatus: await runJson(["tailscale", "serve", "status", "--json"]),
    userspace: tailscaleUserspace(status),
  };
}

// Prompts go where the human reads: stdout, or stderr when stdout is one JSON
// document (--json). The process streams are read at call time, not imported,
// so a test can drive the real readline with its own input.
const promptOut = (json: boolean) => (json ? process.stderr : process.stdout);
const interactive = (out: NodeJS.WriteStream) => !!(process.stdin.isTTY && out.isTTY);

async function ask(q: string, output: NodeJS.WriteStream = process.stdout): Promise<string> {
  const rl = createInterface({ input: process.stdin, output });
  try {
    return (await rl.question(q)).trim();
  } finally {
    rl.close();
  }
}

/**
 * Print the exact commands, then ask [y/N] (default NO). `--yes` answers yes;
 * without a TTY and without --yes it's a no, and the caller prints the manual
 * steps. Returns whether the user approved. `json`: the prompt goes to stderr.
 */
async function confirmRun(
  why: string,
  cmds: string[][],
  yes: boolean,
  show = false,
  json = false,
): Promise<boolean> {
  // The daemon's args can carry its room link (a member's holds the join
  // secret): show the command with its secrets masked unless --show, on a
  // terminal too — this goes to stderr, and a join secret outranks a view link.
  process.stderr.write(
    `\n${why}\n${cmds.map((c) => `  $ ${shellQuote(displayServeArgs(c, show))}\n`).join("")}`,
  );
  if (yes) {
    process.stderr.write(`(--yes: running it)\n`);
    return true;
  }
  const out = promptOut(json);
  if (!interactive(out)) return false;
  return /^y(es)?$/i.test(await ask(`run ${cmds.length > 1 ? "these" : "this"}? [y/N]: `, out));
}

// `toStderr`: our stdout is JSON (`--json`), so the child's goes to stderr.
async function runInherit(
  argv: string[],
  toStderr = false,
  { env, cwd }: { env?: Record<string, string | undefined>; cwd?: string } = {},
): Promise<number> {
  try {
    const p = Bun.spawn(argv, {
      stdio: ["inherit", toStderr ? 2 : "inherit", "inherit"],
      env: env ?? liveEnv(),
      cwd,
    });
    return (await p.exited) ?? 1;
  } catch (e) {
    process.stderr.write(`failed to run ${argv[0]}: ${(e as Error).message}\n`);
    return 1;
  }
}

/** GET <base>/api/version with the token — the end-to-end health check. */
// Health of the tailscale route. The end-to-end probe goes through the host's
// own ts.net name, which a tailscaled in userspace-networking mode (a container
// without /dev/net/tun) cannot reach: there is no tun device routing 100.x back
// into tailscaled, so it times out even though every OTHER tailnet device gets
// through fine. In that mode a failed self-probe is not evidence of a broken
// route, so check the local backend tailscale proxies to instead and report the
// ts.net leg as unverified (a warning) rather than failed.
async function tailscaleHealth(
  base: string,
  token: string,
  ts: { userspace: boolean },
  port: number,
): Promise<{ ok: boolean; text: string }> {
  const err = await probe(base, token);
  if (!err) return { ok: true, text: `${base}/ ok` };
  if (!ts.userspace)
    return {
      ok: false,
      text:
        `route ok, but ${base}/ FAILS: ${err}` +
        // The first HTTPS request to a ts.net name makes tailscale fetch its TLS
        // certificate, which can outlast the probe's deadline.
        (/timed? ?out/i.test(err)
          ? ` (a first request can time out while tailscale issues the HTTPS certificate — retry in a minute)`
          : ``),
    };
  const localErr = await probe(`http://127.0.0.1:${port}`, token);
  return localErr
    ? { ok: false, text: `route ok, but the local backend 127.0.0.1:${port} FAILS: ${localErr}` }
    : { ok: true, text: tailscaleUserspaceNote(base, port) };
}

async function probe(base: string, token: string): Promise<string | null> {
  try {
    const r = await ownFetch(`${base}/api/version`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    });
    return r.ok ? null : `HTTP ${r.status}`;
  } catch (e) {
    return (e as Error).message;
  }
}

const HELP =
  `Usage: ay share                       this help + how this machine is shared\n` +
  `       ay share ls [--json] [--show]  every way this machine is shared\n` +
  `       ay share new <mode> [options]  share this machine over <mode>\n` +
  `       ay share invite [--member [--name N]|--viewer] [--out FILE] [--show]\n` +
  `                                      write this machine's room link to a 0600 file\n` +
  `       ay share join <link|FILE> [--name NAME] [--port N] [--alias A]\n` +
  `                                      host in another machine's room as a member\n` +
  `       ay share rotate [--token|--room|--join] [-y]\n` +
  `                                      replace a share secret, restart, verify\n` +
  `       ay share members [--json]      the member hosts of this machine's room, live\n` +
  `       ay share edit [--port N] [--ice-public-ip IP,…|auto] [--ice-udp-port N] [--name N]\n` +
  `                                      change the daemon's share options and restart it\n` +
  `       ay share rm <mode>             stop sharing that way\n` +
  `       ay share mcp <login|status|logout>\n` +
  `                                      remote MCP for cloud agents (agent-yes.com/mcp);\n` +
  `                                      then run \`ay serve --mcp\` (see ay share mcp --help)\n\n` +
  `Make this machine's agents reachable with ONE share URL: open it in a browser\n` +
  `for the web console, or pass it to \`ay connect\` on another machine.\n` +
  `\`ay share <mode>\` and \`ay share status\` still work (= new <mode>, = ls).\n\n` +
  `Modes (ay share new <mode>; with no mode in a terminal it asks):\n` +
  `  local       http://127.0.0.1:<port> — this machine only\n` +
  `  portless    https://agent-yes.localhost — this machine, via portless (3rd-party)\n` +
  `  lan         http://<lan-ip>:<port> — anyone on your network (plain HTTP)\n` +
  `  tailscale   https://<machine>.<tailnet>.ts.net/ay/ — your tailnet devices,\n` +
  `              via \`tailscale serve\` (3rd-party)\n` +
  `  webrtc      https://agent-yes.com/w/#… — anywhere, end-to-end encrypted\n` +
  `              through the agent-yes.com signaling server\n\n` +
  `ls shows the daemon, its HTTP port, and each mode's state and URL; for webrtc\n` +
  `also the room id and whether this machine owns the room or is a member.\n` +
  `Bare \`ay share\` and \`ls\` only read: they never prompt, install or mint.\n\n` +
  `Every command \`new\`, \`invite\`, \`join\`, \`edit\` or \`rm\` would run for you\n` +
  `(daemon install or uninstall, tailscale, portless, minting a join secret, ay\n` +
  `connect) is shown first and needs a y at a [y/N] prompt; with no terminal,\n` +
  `only -y runs it.\n\n` +
  `members probes this machine's room like \`ay ls --hosts\` (--timeout/--grace in\n` +
  `seconds) and lists its member hosts only: the room never tells a viewer about\n` +
  `other viewers. edit keeps what it isn't given; "" clears --ice-public-ip,\n` +
  `--ice-udp-port or --name. rm on the last way this machine is shared offers to\n` +
  `uninstall the daemon; agents it started keep running, and rm never deletes the\n` +
  `room, join secret or token.\n\n` +
  `Inviting another machine into this machine's WebRTC room:\n` +
  `  ay share invite            the VIEW link (default): watch and steer the agents;\n` +
  `                             ~/.agent-yes/share-invite-viewer.txt\n` +
  `  ay share invite --member   the MEMBER invite: host in the room too, as JSON\n` +
  `                             {"version":1,"roomUrl":…,"memberName":…} (--name sets\n` +
  `                             it) in ~/.agent-yes/share-invite-member.json. The\n` +
  `                             first one mints the room's join secret, which changes\n` +
  `                             the room for every member host, so it asks first.\n` +
  `  Files are private (mode 0600 on POSIX); --out FILE picks another, and an\n` +
  `  existing file there is replaced only if it is an earlier invite, or with -y.\n` +
  `  Stdout prints the path; --show prints the link instead.\n` +
  `  On the other machine:  ay share join <that file or link> [--name <name>]\n` +
  `  = AY_NAME=<name> ay serve install --webrtc <link> --join --port <the daemon's,\n` +
  `    else ${DEFAULT_SHARE_PORT}>, then ay connect <view link> ${DEFAULT_JOIN_ALIAS} (--alias renames it)\n\n` +
  `Options:\n` +
  `  --port N      HTTP port (default: ${DEFAULT_SHARE_PORT}, or the daemon's)\n` +
  `  --path /ay    tailscale mount path (default: ${DEFAULT_TS_PATH})\n` +
  `  -y, --yes     approve the shown commands without prompting\n` +
  `  --json        ls: the report as JSON; new: {mode, url, masked};\n` +
  `                members: {room, alias, note, hosts}\n` +
  `  --show        print links and tokens in full even when stdout is not a\n` +
  `                terminal (pipes, logs, an agent's shell mask them as ***),\n` +
  `                and the daemon args / commands shown, which carry a member's\n` +
  `                join secret and are masked even on a terminal\n\n` +
  `A full URL carries this host's serve token or room secret: whoever holds it\n` +
  `can read and steer every agent here. \`ay share rotate\` replaces one, restarts\n` +
  `the daemon and checks that the old value no longer works:\n` +
  `  --token  the serve token (the default): breaks every URL and \`ay remote\` alias\n` +
  `           made from the old token\n` +
  `  --room   a new room: breaks every viewer link (and member invite, when the\n` +
  `           room had a join secret; ay then mints one for the new room too)\n` +
  `  --join   a new join secret, which also means a new room: breaks every viewer\n` +
  `           link and member invite; every member must re-join\n` +
  `It shows the plan and asks [y/N] first, and never prints the new secret,\n` +
  `only the file it is in. Only a room's owner can rotate its room.\n`;

// Which runtime hosts the room for a daemon registered with `args` — the Rust
// daemon (ayrs) whenever the args delegate and the binary exists, else TS.
async function shareRuntimeOf(args: string[] | null): Promise<"ts" | "rust"> {
  const { daemonShareRuntime } = await import("./serveRust.ts");
  const { findAyrsBinary } = await import("./rustBinary.ts");
  return daemonShareRuntime(args ?? [], () => !!findAyrsBinary());
}

// shareRuntimeOf for a caller about to mint the room: fetches ayrs first, as
// the daemon itself will, so a fresh box does not mint the TS room and print
// its link while the daemon hosts the Rust one.
async function mintingShareRuntimeOf(args: string[] | null): Promise<"ts" | "rust"> {
  const { ensureDaemonShareRuntime } = await import("./serveRust.ts");
  const { ensureAyrsBinary } = await import("./rustBinary.ts");
  return ensureDaemonShareRuntime(args ?? [], () => ensureAyrsBinary());
}

// The console link for the room a `--webrtc` daemon hosts, derived read-only:
// the room its args name (`--webrtc <link>`, as a room member does), else the
// persisted room file of its runtime; null when nothing is minted yet. The
// room file alone is wrong for a member: it still holds whatever room this
// runtime minted earlier, which the daemon is not in.
//
// A member installed with `--webrtc --join` and no link reads its room from its
// own AY_ROOM_URL / AY_ROOM env, which ay never sees: there is no link to
// derive, and the room file (this machine's own minted room) would be wrong.
export async function daemonShareLink(
  args: string[] | null,
  runtimeOverride?: "ts" | "rust",
): Promise<string | null> {
  const { readShareRoom, shareLinkFromRoomUrl } = await import("./share.ts");
  const { explicitWebrtcUrl } = await import("./webrtcLink.ts");
  if (daemonRoomSource(args ?? []) === "env") return null;
  const room =
    explicitWebrtcUrl(args ?? []) ??
    (await readShareRoom(runtimeOverride ?? (await shareRuntimeOf(args))));
  if (!room) return null;
  try {
    return shareLinkFromRoomUrl(room);
  } catch {
    return null; // legacy unencrypted room — the host itself rotates it on start
  }
}

// The console link of the room a FOREGROUND `ayrs serve --webrtc` is hosting
// right now (no daemon manager: a container's CMD, a terminal), or null. ayrs
// records its pid in ~/.agent-yes/.share-host-<room>.pid while it holds the
// room (rs/src/serve/share.rs room_lock_path); a dead pid means nobody does.
// Without this, status fell back to .share-link, which only the TypeScript
// host writes, and printed an old room the running host had never served.
export async function foregroundAyrsShareLink(): Promise<string | null> {
  const { readShareRoom, shareLinkFromRoomUrl } = await import("./share.ts");
  const { parseWebrtcLink } = await import("./webrtcLink.ts");
  const { isPidAlive } = await import("./subcommands.ts");
  const { agentYesHome } = await import("./agentYesHome.ts");
  const { readFile } = await import("fs/promises");
  const path = await import("path");
  const url = await readShareRoom("rust");
  const room = url && parseWebrtcLink(url)?.room;
  if (!room) return null;
  try {
    const lock = path.join(agentYesHome(), `.share-host-${room}.pid`);
    const pid = parseInt(await readFile(lock, "utf-8"), 10);
    return pid > 0 && isPidAlive(pid) ? shareLinkFromRoomUrl(url) : null;
  } catch {
    return null; // no lock file, or a legacy unencrypted room
  }
}

// Everything `ay share ls` reports, read-only: never creates the serve token
// or a room (inspectServeDaemon, daemonShareLink), never installs.
async function gatherShareFacts(mount: string): Promise<ShareFacts> {
  const { inspectServeDaemon } = await import("./serve.ts");
  const [d, ts] = await Promise.all([inspectServeDaemon(), detectTailscale()]);
  const runtime =
    d.args === null ? "ts" : d.manager === "native" ? "rust" : await shareRuntimeOf(d.args);
  const webrtcLink =
    d.args !== null
      ? await daemonShareLink(d.args, d.manager === "native" ? "rust" : undefined)
      : await foregroundAyrsShareLink();
  let tailscale: TailscaleFacts;
  if (!ts) tailscale = { kind: ownWhich("tailscale") ? "not-running" : "not-installed" };
  else {
    const route = d.port
      ? findTailscaleRoute(ts.serveStatus, ts.dns, mount, d.port)
      : { status: "missing" as const };
    // The end-to-end probe needs the token; without one there's nothing to check.
    const health =
      route.status === "ok" && d.token
        ? await tailscaleHealth(`https://${ts.dns}${mount}`, d.token, ts, d.port!)
        : null;
    tailscale = { kind: "up", dns: ts.dns, route, health };
  }
  return {
    daemon: d,
    runtime,
    lanIp: pickLanIp(networkInterfaces()),
    webrtcLink,
    foregroundWebrtc: d.args === null && webrtcLink !== null,
    tailscale,
    mount,
  };
}

// ay share ls (alias: status) — every way this machine is shared. Secrets are
// printed on a terminal and masked when stdout is not one (pipes, agents'
// shells, CI logs) unless --show. Exit 1 when nothing answers or a checked
// route fails.
async function cmdShareLs({ mount, json, reveal, show }: ShareOptions): Promise<number> {
  const report = buildShareReport(await gatherShareFacts(mount), reveal, show);
  process.stdout.write(json ? JSON.stringify(report, null, 2) + "\n" : formatShareReport(report));
  return report.ok ? 0 : 1;
}

// Bare `ay share`: the help, then the status. Informational, so it exits 0.
async function cmdShareOverview({ mount, reveal, show }: ShareOptions): Promise<number> {
  const report = buildShareReport(await gatherShareFacts(mount), reveal, show);
  process.stdout.write(HELP + `\nThis machine:\n` + formatShareReport(report));
  return 0;
}

export async function cmdShare(rest: string[]): Promise<number> {
  // Remote MCP (issue #728) is its own small CLI: it signs this machine in to
  // agent-yes.com rather than changing the serve daemon's share args.
  if (rest[0] === "mcp") {
    const { cmdMcp } = await import("./mcpCli.ts");
    return cmdMcp(rest.slice(1));
  }
  const { sub, opts } = parseShareArgs(rest, !!process.stdout.isTTY, process.env);
  switch (sub.kind) {
    case "help":
      process.stdout.write(HELP);
      return 0;
    case "error":
      process.stderr.write(`ay share: ${sub.message}\n  run 'ay share --help' for usage\n`);
      return 1;
    case "overview":
      return cmdShareOverview(opts);
    case "ls":
      return cmdShareLs(opts);
    case "new":
      return cmdShareNew(sub.mode, opts);
    case "invite":
      return cmdShareInvite(sub, opts);
    case "join":
      return cmdShareJoin(sub, opts);
    case "rotate":
      return cmdShareRotate(sub.target, opts);
    case "members":
      return cmdShareMembers(sub, opts);
    case "edit":
      return cmdShareEdit(sub.edits, opts);
    case "rm":
      return cmdShareRm(sub.mode, opts);
  }
}

// This machine's room: its view link, or why there is none to read.
async function ownRoomLink(): Promise<{ link: string } | { error: string }> {
  const { inspectServeDaemon } = await import("./serve.ts");
  const d = await inspectServeDaemon();
  const link =
    d.args !== null
      ? await daemonShareLink(d.args, d.manager === "native" ? "rust" : undefined)
      : await foregroundAyrsShareLink();
  if (link) return { link };
  if (d.args === null || webrtcRole(d.args) === null) return { error: NO_WEBRTC_ROOM };
  return {
    error:
      daemonRoomSource(d.args) === "env"
        ? "this member's room is in its own env (AY_ROOM_URL), which ay cannot read"
        : "the room is not minted yet — `ay share new webrtc` mints it",
  };
}

// ay share members [--json] [--timeout S] [--grace S] — the member hosts of
// this machine's room, probed live: `ay ls --hosts` for this one room. Viewers
// are not listed; the room never tells a viewer about other viewers.
async function cmdShareMembers(
  sub: { timeoutMs: number; graceMs: number },
  { json }: ShareOptions,
): Promise<number> {
  const own = await ownRoomLink();
  if ("error" in own) {
    process.stderr.write(`ay share members: ${own.error}\n`);
    return 1;
  }
  const { parseWebrtcLink, toWebrtcUrl } = await import("./webrtcLink.ts");
  const { readRemotes } = await import("./remotes.ts");
  const { collectHostRows, formatHostsJson, formatHostsTable } = await import("./lsHosts.ts");
  const { readDaemonName } = await import("./serve.ts");
  const room = parseWebrtcLink(own.link)!.room;
  const saved = await readRemotes().catch(() => new Map());
  const alias = membersAlias(
    [...saved].map(([a, cfg]) => [a, cfg.url] as [string, string]),
    room,
  );
  // This machine's member goes by the daemon's AY_NAME, not this shell's: the
  // probe must recognize it as itself instead of dialing its own daemon.
  // A daemon with no AY_NAME goes by its hostname, whatever this shell sets;
  // a name that can't be read (null) leaves this shell's guess.
  const name = await readDaemonName().catch(() => null);
  if (name) process.env.AY_NAME = name;
  else if (name === "") delete process.env.AY_NAME;
  const rows = await collectHostRows(
    { only: alias, timeoutMs: sub.timeoutMs, graceMs: sub.graceMs },
    {
      readRemotes: async () =>
        new Map([[alias, { url: toWebrtcUrl(own.link) ?? own.link, token: "" }]]),
      localAgents: async () => {
        const { listRecords } = await import("./subcommands.ts");
        return (
          await listRecords(undefined, {
            all: false,
            active: false,
            json: false,
            latest: false,
            cwdScope: null,
          })
        ).length;
      },
      localVersion: (await import("./versionChecker.ts")).getInstalledPackage().version,
      probeRoom: async (link, o) => (await import("./webrtcRemote.ts")).probeWebrtcRoom(link, o),
    },
  );
  if (json) {
    const hosts = JSON.parse(formatHostsJson(rows));
    process.stdout.write(
      JSON.stringify({ room, alias, note: MEMBERS_VIEWERS_NOTE, hosts }, null, 2) + "\n",
    );
  } else {
    const width = process.stdout.isTTY ? ((process.stdout as any).columns ?? 120) : null;
    process.stdout.write(formatHostsTable(rows, width) + `\n(${MEMBERS_VIEWERS_NOTE})\n`);
  }
  return 0;
}

// ay share edit [--port N] [--ice-public-ip IP,…|auto] [--ice-udp-port N] [--name N]
// — change the daemon's share options and restart it, after the usual [y/N].
async function cmdShareEdit(edits: ShareEdits, opts: ShareOptions): Promise<number> {
  const { yes, show, reveal, mount } = opts;
  const { inspectServeDaemon, cmdServe } = await import("./serve.ts");
  const d = await inspectServeDaemon();
  const runtime = await shareRuntimeOf(d.args);
  const plan = planEdit(d.args, runtime, edits);
  if (plan.kind === "error") {
    process.stderr.write(`ay share edit: ${plan.message}\n`);
    return 1;
  }
  const kept = keepRoomRuntime(plan.args, runtime, await shareRuntimeOf(plan.args));
  if ("error" in kept) {
    process.stderr.write(`ay share edit: ${kept.error}\n`);
    return 1;
  }
  // The tailscale route to the old port follows the port, in the same prompt.
  // `tailscale serve --set-path` replaces the route in place: no `off` first,
  // so a failure never leaves the mount without a route.
  const ts = plan.portMoved ? await detectTailscale() : null;
  const moved = plan.portMoved;
  const reroute =
    !!ts &&
    !!moved &&
    findTailscaleRoute(ts.serveStatus, ts.dns, mount, moved.from).status === "ok";
  const others = ts && moved ? otherTailscaleRoutes(ts.serveStatus, ts.dns, mount, moved.from) : [];
  const routeTo = moved ? tailscaleServeArgv(mount, moved.to) : [];
  const envPrefix = Object.entries(plan.env).map(([k, v]) => `${k}=${v}`);
  const cmds = [
    [...envPrefix, "ay", "serve", "install", ...kept.args],
    ...(reroute ? [routeTo] : []),
  ];
  const why =
    `the serve daemon runs \`ay serve ${displayServeArgs(d.args!, show).join(" ") || "(defaults)"}\`;\n` +
    `to change it and restart it` +
    (reroute ? `, and point the tailscale ${mount} route at the new port` : ``) +
    `:` +
    (kept.args !== plan.args
      ? `\n(--no-rust keeps the TypeScript server, and with it the room)`
      : ``) +
    (others.length
      ? `\n(also proxying to port ${moved!.from}, left as they are: ${others.join(", ")})`
      : ``) +
    shellEnvNote(plan.env);
  if (!(await confirmRun(why, cmds, yes, show))) {
    process.stderr.write(`not changed\n`);
    return 1;
  }
  for (const [k, v] of Object.entries(plan.env)) process.env[k] = v;
  const code = await cmdServe(["install", ...kept.args], { maskSecrets: !reveal, reinstall: true });
  if (code !== 0) return code;
  if (reroute && (await runInherit(routeTo)) !== 0) {
    process.stderr.write(
      `ay share edit: the daemon now serves port ${moved!.to}, but the tailscale ${mount} route ` +
        `still points at ${moved!.from}. Point it at the new port with:\n  ${shellQuote(routeTo)}\n`,
    );
    return 1;
  }
  return 0;
}

// The ay settings this shell has: they go to the daemon too, over its own.
function shellEnvNote(setByCommand: Record<string, string>): string {
  const names = Object.keys(process.env)
    .filter((k) => isDaemonEnvName(k) && !(k in setByCommand))
    .sort();
  return names.length
    ? `\n(this shell's ${names.join(", ")} also go${names.length === 1 ? "es" : ""} to the daemon, over its own)`
    : ``;
}

// ay share rm <mode> — stop sharing that way: new daemon args, the daemon's
// uninstall when nothing would be left, and the tailscale route when it points
// at the HTTP being removed. Never deletes the room, join-secret or token files.
async function cmdShareRm(mode: ShareMode, opts: ShareOptions): Promise<number> {
  const { yes, show, reveal, mount } = opts;
  const { inspectServeDaemon, cmdServe } = await import("./serve.ts");
  const d = await inspectServeDaemon();
  const runtime = await shareRuntimeOf(d.args);
  const plan = planRemove(d.args, runtime, mode);
  if (plan.kind === "noop") {
    process.stderr.write(`ay share rm: ${plan.message}\n`);
    return 0;
  }
  // The tailscale route: removed on its own, or with the HTTP it points at.
  const ts = await detectTailscale();
  const route = ts && d.port ? findTailscaleRoute(ts.serveStatus, ts.dns, mount, d.port) : null;
  const routeOk = route?.status === "ok";
  const routeOff = tailscaleServeOffArgv(mount);
  if (plan.kind === "tailscale") {
    if (!routeOk) {
      process.stderr.write(
        route?.status === "conflict"
          ? `ay share rm: ${mount} on your tailnet is not ay's — left as it is\n`
          : `ay share rm: this machine is not shared over tailscale\n`,
      );
      return 0;
    }
    if (
      !(await confirmRun(
        `to remove the tailscale route to ay, ay will run:`,
        [routeOff],
        yes,
        show,
      ))
    ) {
      process.stderr.write(`not changed\n`);
      return 1;
    }
    return (await runInherit(routeOff)) === 0 ? 0 : 1;
  }
  let args: string[] = [];
  if (plan.kind === "args") {
    const kept = keepRoomRuntime(plan.args, runtime, await shareRuntimeOf(plan.args));
    if ("error" in kept) {
      process.stderr.write(`ay share rm: ${kept.error}\n`);
      return 1;
    }
    args = kept.args;
  }
  const alsoRoute = routeOk && (plan.kind === "uninstall" || plan.endsHttp);
  const daemonCmd =
    plan.kind === "uninstall" ? ["ay", "serve", "uninstall"] : ["ay", "serve", "install", ...args];
  const why =
    plan.kind === "uninstall"
      ? uninstallWhy({ runtime, member: webrtcRole(d.args) === "member" })
      : `the serve daemon runs \`ay serve ${displayServeArgs(d.args!, show).join(" ") || "(defaults)"}\`;\n` +
        `to stop sharing over ${mode}` +
        (alsoRoute ? ` (and drop the tailscale ${mount} route that points at it)` : ``) +
        `:` +
        (plan.kind === "args" && args !== plan.args
          ? `\n(--no-rust keeps the TypeScript server, and with it the room)`
          : ``) +
        shellEnvNote({});
  if (!(await confirmRun(why, [daemonCmd, ...(alsoRoute ? [routeOff] : [])], yes, show))) {
    process.stderr.write(`not changed\n`);
    return 1;
  }
  const code =
    plan.kind === "uninstall"
      ? await cmdServe(["uninstall"])
      : await cmdServe(["install", ...args], { maskSecrets: !reveal });
  if (code !== 0) return code;
  if (alsoRoute && (await runInherit(routeOff)) !== 0) {
    process.stderr.write(
      `ay share rm: stopped sharing over ${mode}, but the tailscale ${mount} route is still ` +
        `there. Remove it with:\n  ${shellQuote(routeOff)}\n`,
    );
    return 1;
  }
  return 0;
}

// Run `ayrs serve join-secret` for this machine's room and return the member
// (host) link it prints, without letting it reach the terminal: its stdout is
// that link, its stderr the view link. A deadline guards a wedged child; on
// timeout the readers are abandoned, never awaited (see CLAUDE.md).
async function mintMemberLink(
  roomLink: string | undefined,
): Promise<{ link: string } | { error: string }> {
  const { planRustServe, ayrsLaunch } = await import("./serveRust.ts");
  const { ensureAyrsBinary } = await import("./rustBinary.ts");
  const { ayrsServeEnv } = await import("./serve.ts");
  const { ROOM_LINK_ENV } = await import("./webrtcLink.ts");
  const ayrs = await ensureAyrsBinary();
  if (!ayrs) return { error: "member links need the Rust daemon (ayrs), which was not found" };
  const plan = planRustServe(["join-secret", ...(roomLink ? ["--webrtc", roomLink] : [])]);
  if (plan.kind !== "rust-only")
    return {
      error: `cannot mint a join secret (${"reason" in plan ? plan.reason : "unexpected plan"})`,
    };
  const { args, link } = ayrsLaunch(plan.argv);
  try {
    // Not this shell's AY_JOIN_SECRET: ayrs would hand out that one (maybe
    // another room's) instead of the room's own, and skip the first-mint gate.
    const env: Record<string, string | undefined> = {
      ...ayrsServeEnv(),
      ...(link ? { [ROOM_LINK_ENV]: link } : {}),
    };
    delete env.AY_JOIN_SECRET;
    const p = Bun.spawn([ayrs, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    const r = await Promise.race([
      done,
      new Promise<null>((res) => (timer = setTimeout(() => res(null), 15_000))),
    ]);
    clearTimeout(timer);
    if (r === null) {
      p.kill();
      return { error: "`ayrs serve join-secret` did not finish within 15s" };
    }
    const [out, err, code] = r;
    const member = code === 0 ? linkFromJoinSecretOutput(out) : null;
    return member
      ? { link: member }
      : {
          error: `\`ayrs serve join-secret\` failed: ${maskSecretText(err.trim()) || `exit ${code}`}`,
        };
  } catch (e) {
    return { error: `failed to run ayrs: ${(e as Error).message}` };
  }
}

// ay share invite [--member [--name N]|--viewer] [--out FILE] [--show] — write
// this machine's room link to a 0600 file (a member gets the JSON invite the
// native --room-file also loads); print the link only with --show.
async function cmdShareInvite(
  sub: { role: InviteRole; out?: string; name?: string },
  { show, yes }: ShareOptions,
): Promise<number> {
  const { inspectServeDaemon } = await import("./serve.ts");
  const { agentYesHome } = await import("./agentYesHome.ts");
  const { parseWebrtcLink } = await import("./webrtcLink.ts");
  const { randomBytes } = await import("node:crypto");
  const { chmod, lstat, mkdir, readFile, rename, rm, writeFile } = await import("node:fs/promises");
  const path = await import("node:path");
  const fail = (msg: string) => (process.stderr.write(`ay share invite: ${msg}\n`), 1);

  // The output first: a bad --out must fail before a mint changes the room.
  const file = path.resolve(sub.out ?? defaultInvitePath(agentYesHome(), sub.role));
  let target: OutTarget = { kind: "missing" };
  try {
    const st = await lstat(file);
    target = st.isSymbolicLink()
      ? { kind: "symlink" }
      : st.isDirectory()
        ? { kind: "dir" }
        : st.isFile()
          ? { kind: "file", content: await readFile(file, "utf-8").catch(() => "") }
          : { kind: "other" };
  } catch {
    /* nothing there yet */
  }
  const outProblem = outTargetProblem(file, target, yes);
  if (outProblem) return fail(outProblem);
  try {
    await mkdir(path.dirname(file), { recursive: true });
  } catch (e) {
    return fail(`cannot write ${file}: ${(e as Error).message}`);
  }

  const d = await inspectServeDaemon();
  // A foreground `ayrs serve --webrtc` (no daemon) hosts the persisted room.
  const foreground = d.args === null ? await foregroundAyrsShareLink() : null;
  const args = d.args ?? (foreground ? ["--webrtc"] : null);
  let link: string | null;
  let minted = false;
  if (sub.role === "viewer") {
    // Before the room file: a daemon without WebRTC hosts no room, whatever
    // an earlier one left on disk.
    if (webrtcRole(args) === null) return fail(NO_WEBRTC_ROOM);
    link =
      d.args !== null
        ? await daemonShareLink(d.args, d.manager === "native" ? "rust" : undefined)
        : foreground;
    if (!link) {
      return fail(
        daemonRoomSource(args!) === "env"
          ? "this member's room is in its own env (AY_ROOM_URL), which ay cannot read — ask the room's owner for an invite"
          : "the room is not minted yet — `ay share new webrtc` mints it",
      );
    }
  } else {
    const src = memberLinkSource(args);
    if (src.kind === "error") return fail(src.message);
    if (src.kind === "args") link = src.link;
    else {
      // Only ayrs hosts with a join secret: one minted for a --no-rust daemon
      // would never be presented.
      if (d.manager !== "native" && (await shareRuntimeOf(args)) !== "rust")
        return fail("member invites need the Rust daemon (ayrs); this daemon runs --no-rust");
      if (!src.roomLink) {
        const { readShareRoom } = await import("./share.ts");
        if (!(await readShareRoom("rust")))
          return fail("the room is not minted yet — `ay share new webrtc` mints it");
      }
      const room = parseWebrtcLink(
        src.roomLink ??
          (await daemonShareLink(args, d.manager === "native" ? "rust" : undefined)) ??
          "",
      )?.room;
      // ayrs reuses the room's .share-join-<room> file (AY_JOIN_SECRET is
      // kept from it, see mintMemberLink); without one, it mints, which changes
      // what the room accepts. An empty file is no secret (ayrs reads it so),
      // and a room that can't be read counts as not minted, so the gate asks.
      const had =
        !!room &&
        !!(await readFile(joinSecretFile(agentYesHome(), room), "utf-8").catch(() => "")).trim();
      if (!had) {
        const cmd = [
          "ayrs",
          "serve",
          ...(src.roomLink ? ["--webrtc", src.roomLink] : []),
          "join-secret",
        ];
        if (!(await confirmRun(firstMintWhy(room ?? null), [cmd], yes, show))) {
          process.stderr.write(`not minted — the room is unchanged; -y mints it\n`);
          return 1;
        }
      }
      const r = await mintMemberLink(src.roomLink);
      if ("error" in r) return fail(r.error);
      link = r.link;
      minted = !had;
    }
  }

  const body = sub.role === "member" ? memberInviteJson(link, sub.name) : link + "\n";
  // A NEW 0600 file renamed over the target, as remotes.ts does: the secret
  // never sits in an existing, wider file, and a crash leaves no half invite.
  // The temp name is unguessable, and only a temp THIS run created is removed.
  const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  let created = false;
  try {
    await writeFile(tmp, body, { mode: 0o600, flag: "wx" });
    created = true;
    await chmod(tmp, 0o600); // in case the umask narrowed the mode further
    await rename(tmp, file);
  } catch (e) {
    if (created) await rm(tmp, { force: true }).catch(() => {});
    return fail(`cannot write ${file}: ${(e as Error).message}`);
  }
  process.stderr.write(inviteMessage(sub.role, parseWebrtcLink(link)?.room ?? null, file, minted));
  process.stdout.write((show ? link : file) + "\n");
  return 0;
}

// ay share join <link|FILE> [--name N] [--port N] [--alias A] — become a
// member of that room: install the daemon as one of its hosts, then save the
// view link as a remote. The two commands are shown first (secrets masked
// unless --show) and run on a y.
async function cmdShareJoin(
  sub: { link: string; name?: string; alias: string },
  { yes, show, reveal, port }: ShareOptions,
): Promise<number> {
  const { existsSync } = await import("node:fs");
  const { readFile } = await import("node:fs/promises");
  const { isWebrtcSpec } = await import("./webrtcLink.ts");
  const fail = (msg: string) => (process.stderr.write(`ay share join: ${msg}\n`), 1);

  // A file (the invite `ay share invite --member` wrote: its JSON, or a plain
  // link) keeps the secret out of the shell history and this command's argv;
  // a link argument works too. Errors name an existing file, never what it
  // holds, and echo a typed argument only with --show: a mistyped link or a
  // token can look like a path. The daemon is another matter: under pm2 its
  // command line holds the link (any local user sees it with ps); under oxmgr
  // it is on the `oxmgr start … --env AY_WEBRTC_URL=…` command line while the
  // daemon is registered, then in oxmgr's private state file.
  let link = sub.link;
  let from: string | undefined;
  let fileName: string | undefined;
  // Neither a file nor a link: a path that is not there, when it looks like
  // one (it is safe to name); anything else gets the not-a-link message.
  if (!existsSync(sub.link) && !isWebrtcSpec(sub.link) && looksLikePath(sub.link))
    return fail(show ? `no such file: ${sub.link}` : `no such file (--show prints the argument)`);
  if (existsSync(sub.link)) {
    from = sub.link;
    let text: string;
    try {
      text = await readFile(sub.link, "utf-8");
    } catch (e) {
      return fail(`cannot read ${sub.link}: ${(e as Error).message}`);
    }
    const invite = inviteFromText(text);
    if (!invite) return fail(`${sub.link} holds no room link or member invite`);
    link = invite.link;
    fileName = invite.name;
  }
  const problem = joinLinkProblem(link, from, show);
  if (problem) return fail(problem);

  const { inspectServeDaemon, cmdServe } = await import("./serve.ts");
  const d = await inspectServeDaemon();
  // Keep the daemon's port unless --port says otherwise.
  const daemonPort = d.args ? flagValue(d.args, "--port") : undefined;
  const plan = planJoin(
    link,
    Number(port ?? daemonPort ?? DEFAULT_SHARE_PORT),
    sub.alias,
    sub.name ?? fileName,
  );
  const { readRemotes } = await import("./remotes.ts");
  const replacesRemote = (await readRemotes().catch(() => new Map())).has(plan.alias);
  const why =
    (d.args === null
      ? `to host in this room as a member, ay will install the serve daemon`
      : `the serve daemon runs \`ay serve ${displayServeArgs(d.args, show).join(" ") || "(defaults)"}\`;\n` +
        `joining replaces it`) +
    `, then save the room as remote '${plan.alias}'` +
    (replacesRemote ? ` (replacing the remote of that name)` : ``) +
    `:`;
  if (!(await confirmRun(why, joinCommands(plan, show), yes, show))) {
    process.stderr.write(
      `not changed — run the commands above yourself` +
        (show ? `` : ` (their secrets are masked here; \`--show\` prints them)`) +
        `\n`,
    );
    return 1;
  }
  // The daemon gets AY_NAME through daemonEnv, which forwards ay's own settings.
  if (plan.name) process.env.AY_NAME = plan.name;
  const code = await cmdServe(["install", ...plan.install], { maskSecrets: !reveal });
  if (code !== 0) return code;
  if ((await inspectServeDaemon()).manager === "pm2")
    process.stderr.write(
      `note: under pm2 the daemon runs as \`ay serve --webrtc <member link> --join\`, so any\n` +
        `local user can see the member link with ps.\n`,
    );
  const { cmdConnect } = await import("./remotes.ts");
  return cmdConnect([plan.viewLink, plan.alias]);
}

// ay share rotate — the flow lives in shareRotate.ts; this wires in the real
// daemon, process manager and network.
async function cmdShareRotate(target: RotateTarget, { yes, show }: ShareOptions): Promise<number> {
  const { rotateShare } = await import("./shareRotate.ts");
  const { inspectServeDaemon, cmdServe, readServeDaemonEnv } = await import("./serve.ts");
  const { isPidAlive } = await import("./subcommands.ts");
  return rotateShare(target, {
    inspect: inspectServeDaemon,
    // From the daemon's env, not this shell's: AGENT_YES_NO_RUST there decides.
    async runtime(args, env) {
      const { daemonShareRuntime } = await import("./serveRust.ts");
      const { findAyrsBinary } = await import("./rustBinary.ts");
      return daemonShareRuntime(args, () => !!findAyrsBinary(), env);
    },
    daemonEnv: readServeDaemonEnv,
    confirm: (why, cmds) => confirmRun(why, cmds, yes, show),
    restart: () => cmdServe(["restart"]),
    async status(port, token) {
      try {
        const r = await ownFetch(`http://127.0.0.1:${port}/api/version`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(8000),
        });
        return r.status;
      } catch {
        return null; // no answer is not a refusal
      }
    },
    pidAlive: isPidAlive,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
}

// ay share new <mode> (alias: ay share <mode>) — set up one way to share and
// print its URL (masked when stdout is not a terminal, unless --show). With no
// mode, a TTY picker asks.
async function cmdShareNew(
  modeArg: ShareMode | undefined,
  { json, yes, reveal, show, port: portArg, mount }: ShareOptions,
): Promise<number> {
  let mode = modeArg;
  const say = (s: string) => (json ? process.stderr : process.stdout).write(s);
  const { inspectServeDaemon, cmdServe } = await import("./serve.ts");
  const [daemon, ts] = await Promise.all([inspectServeDaemon(), detectTailscale()]);
  const lanIp = pickLanIp(networkInterfaces());

  if (!mode) {
    const choices: { mode: ShareMode; desc: string; ok: boolean }[] = [
      { mode: "local", desc: "http://127.0.0.1 — this machine only", ok: true },
      {
        mode: "portless",
        desc: "https://agent-yes.localhost — this machine (3rd-party portless)",
        ok: true,
      },
      {
        mode: "lan",
        desc: lanIp ? `http://${lanIp}:<port> — your network, plain HTTP` : "no LAN address found",
        ok: !!lanIp,
      },
      {
        mode: "tailscale",
        desc: ts ? `https://${ts.dns}${mount}/ — your tailnet` : "tailscale not installed/running",
        ok: !!ts,
      },
      { mode: "webrtc", desc: "agent-yes.com link — anywhere, e2e encrypted", ok: true },
    ];
    const def = ts ? 4 : 1;
    if (!interactive(promptOut(json))) {
      process.stderr.write(`ay share new: pick a mode — ${SHARE_MODES.join(" | ")}\n\n` + HELP);
      return 1;
    }
    say(`How should this machine be shared?\n`);
    choices.forEach((o, i) =>
      say(`  ${i + 1}) ${o.mode.padEnd(10)} ${o.desc}${o.ok ? "" : "  (unavailable)"}\n`),
    );
    const ans = await ask(`choose [${def}]: `, promptOut(json));
    const n = ans ? Number(ans) : def;
    const picked = choices[n - 1] ?? choices.find((o) => o.mode === ans);
    if (!picked || !picked.ok) {
      process.stderr.write(`ay share: '${ans}' is not an available choice\n`);
      return 1;
    }
    mode = picked.mode;
  }
  if (mode === "lan" && !lanIp) {
    process.stderr.write(`ay share: no private LAN IPv4 address found on this machine\n`);
    return 1;
  }
  if (mode === "tailscale" && !ts) {
    process.stderr.write(
      `ay share: tailscale isn't running here — install it and \`tailscale up\` first\n` +
        `  https://tailscale.com/download\n`,
    );
    return 1;
  }

  // 0. portless is a third-party dependency: offer to install it, never silently.
  if (mode === "portless" && !ownWhich("portless")) {
    const argv = portlessInstallArgv((b) => !!ownWhich(b));
    if (!argv) {
      process.stderr.write(
        `ay share: portless isn't installed and neither npm nor bun is on PATH\n`,
      );
      return 1;
    }
    if (
      !(await confirmRun(
        "portless (third-party) isn't installed. To install it:",
        [argv],
        yes,
        show,
        json,
      ))
    ) {
      process.stderr.write(`not installed — run it yourself, then \`ay share new portless\`\n`);
      return 1;
    }
    const own = ownInstall();
    if (own.blocked !== null) {
      process.stderr.write(
        `ay share: not installing portless from this directory: ${own.blocked}\n` +
          `  run it yourself in another one, then \`ay share new portless\`\n`,
      );
      return 1;
    }
    if ((await runInherit(argv, json, own)) !== 0 || !ownWhich("portless")) {
      process.stderr.write(`ay share: installing portless failed\n`);
      return 1;
    }
  }

  // 1. The daemon: install / reconfigure it when the mode needs different args.
  const want = planDaemonArgs(daemon.args, mode, portArg ? Number(portArg) : undefined);
  if (
    portArg &&
    mode !== "webrtc" &&
    mode !== "portless" &&
    flagValue(want, "--port") !== portArg
  ) {
    want.splice(0, want.length, ...dropFlagWithValue(want, "--port"), "--port", portArg);
  }
  const changed = JSON.stringify(want) !== JSON.stringify(daemon.args);
  const down = mode !== "webrtc" && !daemon.httpUp;
  let state = daemon;
  if (changed || down) {
    const why =
      daemon.args === null
        ? `no serve daemon yet — sharing needs one:`
        : changed
          ? `the serve daemon runs \`ay serve ${displayServeArgs(daemon.args, show).join(" ") || "(defaults)"}\`; ${mode} needs:`
          : `the serve daemon isn't answering — restart it:`;
    const note =
      mode === "portless"
        ? `\n(the daemon then runs under third-party portless: \`portless agent-yes ay serve …\`)`
        : "";
    if (!(await confirmRun(why + note, [["ay", "serve", "install", ...want]], yes, show, json))) {
      const masked = displayServeArgs(want, show).some((a, i) => a !== want[i]);
      process.stderr.write(
        `not changed — run the command above, then \`ay share new ${mode}\`` +
          (masked ? ` (its secrets are masked here; \`--show\` prints them)` : ``) +
          `\n`,
      );
      return 1;
    }
    const code = await cmdServe(["install", ...want], {
      maskSecrets: !reveal,
      stdoutToStderr: json,
    });
    if (code !== 0) return code;
    state = await inspectServeDaemon();
  }

  // 2. The URL (+ for tailscale, the route and an end-to-end check).
  let url: string;
  const port = state.port ?? (portArg ? Number(portArg) : DEFAULT_SHARE_PORT);
  if (mode === "webrtc") {
    // The daemon just (re)installed runs `ay serve --webrtc`, which is the Rust
    // host whenever ayrs exists — read ITS room file, not the TS one, or the
    // link points at a room nobody hosts.
    const { loadOrCreateShareRoom, shareLinkFromRoomUrl } = await import("./share.ts");
    url = shareLinkFromRoomUrl(
      await loadOrCreateShareRoom(undefined, await mintingShareRuntimeOf(state.args)),
    );
  } else if (mode === "portless") {
    url = state.consoleUrl ?? httpShareUrl("https://agent-yes.localhost", state.token);
  } else if (mode === "local") {
    url = httpShareUrl(`http://127.0.0.1:${port}`, state.token);
  } else if (mode === "lan") {
    url = httpShareUrl(`http://${lanIp}:${port}`, state.token);
  } else {
    const base = `https://${ts!.dns}${mount}`;
    url = httpShareUrl(base, state.token);
    const route = findTailscaleRoute(ts!.serveStatus, ts!.dns, mount, port);
    if (route.status !== "ok") {
      const cmds = [
        ...(route.status === "conflict" ? [tailscaleServeOffArgv(mount)] : []),
        tailscaleServeArgv(mount, port),
      ];
      const why =
        (route.status === "conflict"
          ? `${mount} on your tailnet already proxies to ${show ? route.proxy : maskSecretText(route.proxy)}; to point it at ay instead`
          : `to route https://${ts!.dns}${mount}/ to ay (tailnet-only, TLS by tailscale)`) +
        `, ay will run third-party tailscale:`;
      if (await confirmRun(why, cmds, yes, show, json)) {
        for (const c of cmds) {
          if ((await runInherit(c, json)) !== 0) {
            process.stderr.write(
              `ay share: \`${shellQuote(c)}\` failed. "Access denied"? allow your user once:\n` +
                `  sudo tailscale set --operator=$USER\n`,
            );
            return 1;
          }
        }
      } else {
        process.stderr.write(
          `not changed — run the command(s) above yourself, then \`ay share ls\`\n`,
        );
      }
    }
    // Health: the route actually reaches THIS daemon with THIS token, end to end.
    const health = await tailscaleHealth(base, state.token, ts!, port);
    say(
      health.ok
        ? `\nhealth: ${health.text}\n`
        : `\nhealth: not reachable yet (${health.text}) — check \`ay share ls\`\n`,
    );
  }

  if (json) {
    process.stdout.write(shareNewJson(mode, url, reveal));
    return 0;
  }
  say(formatShareNew(mode, url, reveal));
  return 0;
}
