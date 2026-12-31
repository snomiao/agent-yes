import type { networkInterfaces } from "node:os";
import path from "node:path";
import { MASK, maskRemoteUrl } from "./remotes.ts";
import { isIp } from "./serveRust.ts";
import {
  explicitWebrtcUrl,
  hasJoinSecret,
  isWebrtcSpec,
  parseWebrtcLink,
  splitRoomLink,
  toWebrtcUrl,
  withRoomLink,
} from "./webrtcLink.ts";

// Pure helpers behind `ay share` (ts/shareCmd.ts, the interactive shell): which
// daemon args a mode needs, LAN/tailscale detection parsing, the exact
// third-party commands the [y/N] prompts show, and the share URL format.

export type ShareMode = "local" | "portless" | "lan" | "tailscale" | "webrtc";
export const SHARE_MODES: ShareMode[] = ["local", "portless", "lan", "tailscale", "webrtc"];
export const DEFAULT_SHARE_PORT = 7432;
export const DEFAULT_TS_PATH = "/ay";

export function flagValue(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === flag) return args[i + 1];
    if (a.startsWith(`${flag}=`)) return a.slice(flag.length + 1);
  }
  return undefined;
}

export function hasFlag(args: string[], flag: string): boolean {
  return args.some((a) => a === flag || a.startsWith(`${flag}=`));
}

export function dropFlagWithValue(args: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === flag) {
      i++;
      continue;
    }
    if (a.startsWith(`${flag}=`)) continue;
    out.push(a);
  }
  return out;
}

/**
 * The daemon args a mode needs, built on top of whatever the daemon already runs
 * with (so sharing over one more way never drops an existing one). `prior` null =
 * no daemon installed. Returns `prior` unchanged when it already fits.
 */
export function planDaemonArgs(
  prior: string[] | null,
  mode: ShareMode,
  defaultPort = DEFAULT_SHARE_PORT,
): string[] {
  let args = [...(prior ?? [])];
  const hasWebrtc = hasFlag(args, "--webrtc") || hasFlag(args, "--share");
  // HTTP is the default mode — on unless the daemon is webrtc-only.
  const hasHttp = hasFlag(args, "--http") || hasFlag(args, "--share") || !hasWebrtc;

  if (mode === "webrtc") {
    if (!hasWebrtc) {
      if (prior !== null && hasHttp && !hasFlag(args, "--http")) args.push("--http");
      args.push("--webrtc");
    }
    return args;
  }
  if (!hasHttp) args.push("--http");
  // Portless owns the port (it assigns the backend and fronts it at
  // https://agent-yes.localhost), so it's exactly the mode WITHOUT --port; every
  // other HTTP mode needs a stable port to point a browser / LAN / tailscale at.
  if (mode === "portless") return dropFlagWithValue(args, "--port");
  if (flagValue(args, "--port") === undefined) args.push("--port", String(defaultPort));
  if (mode === "lan" && flagValue(args, "--host") !== "0.0.0.0") {
    args = dropFlagWithValue(args, "--host");
    args.push("--host", "0.0.0.0");
  }
  return args;
}

type Ifaces = ReturnType<typeof networkInterfaces>;

/** First private-range IPv4 (not loopback, not Tailscale's 100.64/10 CGNAT). */
export function pickLanIp(ifaces: Ifaces): string | null {
  for (const list of Object.values(ifaces)) {
    for (const a of list ?? []) {
      if (a.family !== "IPv4" || a.internal) continue;
      const [x, y] = a.address.split(".").map(Number) as [number, number];
      const priv = x === 10 || (x === 192 && y === 168) || (x === 172 && y >= 16 && y <= 31);
      if (priv) return a.address;
    }
  }
  return null;
}

/** MagicDNS name of this node from `tailscale status --json`, or null when not up. */
export function tailscaleDnsName(status: any): string | null {
  if (!status || status.BackendState !== "Running") return null;
  const dns = String(status.Self?.DNSName ?? "").replace(/\.$/, "");
  return dns || null;
}

/**
 * Is tailscaled running in userspace-networking mode (no tun device)? Its
 * `status --json` reports `TUN: false` then. A missing field (older tailscale)
 * reads as kernel mode, so the strict end-to-end check stays the default.
 */
export function tailscaleUserspace(status: any): boolean {
  return status?.TUN === false;
}

/** `ay share` health line when the ts.net self-probe can't work (userspace mode). */
export function tailscaleUserspaceNote(base: string, port: number): string {
  return (
    `route ok, backend 127.0.0.1:${port} ok — WARNING: ${base}/ not self-checked: ` +
    `tailscaled runs with userspace networking, so this host can't reach its own ` +
    `ts.net name; open it from another tailnet device to confirm`
  );
}

export type TsRoute =
  | { status: "ok" }
  | { status: "missing" }
  | { status: "conflict"; proxy: string };

/**
 * Is `https://<dns>/<mount>` already proxied to our loopback port? Tailscale
 * strips the mount before forwarding, so the target must be the port's root.
 */
export function findTailscaleRoute(
  serveStatus: any,
  dns: string,
  mount: string,
  port: number,
): TsRoute {
  const handlers = serveStatus?.Web?.[`${dns}:443`]?.Handlers ?? {};
  const want = mount.replace(/\/+$/, "");
  for (const [p, h] of Object.entries<any>(handlers)) {
    if (p.replace(/\/+$/, "") !== want) continue;
    const proxy = String(h?.Proxy ?? "");
    const m = /^(?:https?:\/\/)?(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)(\/.*)?$/.exec(proxy);
    if (m && Number(m[1]) === port && (!m[2] || m[2] === "/")) return { status: "ok" };
    return { status: "conflict", proxy };
  }
  return { status: "missing" };
}

export function tailscaleServeArgv(mount: string, port: number): string[] {
  return [
    "tailscale",
    "serve",
    "--bg",
    "--https=443",
    `--set-path=${mount}`,
    `http://127.0.0.1:${port}`,
  ];
}

export function tailscaleServeOffArgv(mount: string): string[] {
  return ["tailscale", "serve", "--https=443", `--set-path=${mount}`, "off"];
}

/** How to install portless with what's on PATH (npm first, as its docs say). */
export function portlessInstallArgv(has: (bin: string) => boolean): string[] | null {
  if (has("npm")) return ["npm", "install", "-g", "portless"];
  if (has("bun")) return ["bun", "add", "-g", "portless"];
  return null;
}

/** The one URL for the web console AND `ay connect` (HTTP modes). */
export function httpShareUrl(base: string, token: string): string {
  return `${base.replace(/\/+$/, "")}/#k=${encodeURIComponent(token)}`;
}

// ---------------------------------------------------------------------------
// `ay share` subcommands: parsing, secret masking, and the `ls` report
// ---------------------------------------------------------------------------

/** What `ay share …` was asked to do. A bare mode is the legacy spelling of `new <mode>`. */
export type ShareSub =
  | { kind: "help" }
  | { kind: "overview" } // bare `ay share`: help + status, never prompts or mints
  | { kind: "ls" } // `ay share ls`, and its alias `ay share status`
  | { kind: "new"; mode?: ShareMode }
  // `ay share invite [--member|--viewer] [--out FILE]`: write a room link to a 0600 file
  | { kind: "invite"; role: InviteRole; out?: string; name?: string }
  // `ay share join <link|FILE> [--name N] [--alias A]`: become a member of that room
  | { kind: "join"; link: string; name?: string; alias: string }
  | { kind: "rotate"; target: RotateTarget }
  // `ay share edit …`: change the daemon's share options and restart it
  | { kind: "edit"; edits: ShareEdits }
  // `ay share rm <mode>`: stop sharing that way
  | { kind: "rm"; mode: ShareMode }
  // `ay share members`: the member hosts of this machine's room, probed live
  | { kind: "members"; timeoutMs: number; graceMs: number }
  | { kind: "error"; message: string };

/**
 * What `ay share edit` changes. A field left undefined stays as it is; an
 * empty value clears it (`--ice-public-ip ""`, `--name ""`).
 */
export interface ShareEdits {
  port?: string;
  icePublicIps?: string[];
  iceUdpPort?: string;
  name?: string;
}

/** member = the HOST link (hosts in the room); viewer = the view link (watches it). */
export type InviteRole = "member" | "viewer";

/** The remote alias `ay share join` saves the room under, as in `ay ls --hosts`. */
export const DEFAULT_JOIN_ALIAS = "fleet";

/** What `ay share rotate` replaces: the serve token, the room, or the room's join secret. */
export type RotateTarget = "token" | "room" | "join";
const ROTATE_FLAGS: Record<string, RotateTarget> = {
  "--token": "token",
  "--room": "room",
  "--join": "join",
};
const ROTATE_ALLOWED = new Set([...Object.keys(ROTATE_FLAGS), "-y", "--yes", "--show", "--json"]);

export interface ShareOptions {
  json: boolean;
  yes: boolean;
  /** `--show`: print secrets in full even when stdout is not a terminal. */
  show: boolean;
  /** Print secrets in full: on a terminal, or with --show. See revealSecrets. */
  reveal: boolean;
  port?: string;
  mount: string;
}

const SHARE_VALUE_FLAGS = [
  "--port",
  "--path",
  "--out",
  "--name",
  "--alias",
  "--ice-public-ip",
  "--ice-udp-port",
  "--timeout",
  "--grace",
];

/** Every value of a flag that may repeat, in either spelling (`--f v`, `--f=v`). */
export function flagValues(args: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === flag && i + 1 < args.length) out.push(args[++i]!);
    else if (a.startsWith(`${flag}=`)) out.push(a.slice(flag.length + 1));
  }
  return out;
}

const isPort = (v: string) => /^\d{1,5}$/.test(v) && Number(v) >= 1 && Number(v) <= 65535;

/** Value flags that may be given more than once (their values add up). */
const SHARE_MULTI_FLAGS: string[] = ["--ice-public-ip"];

/**
 * A value flag given without its value (`--port` at the end, `--out --member`,
 * `--alias -x`) or given twice: an error, so nothing guesses which one counts.
 * An empty value (`--name ""`, `--name=`) is a value.
 */
export function valueFlagProblem(rest: string[]): string | null {
  for (const flag of SHARE_VALUE_FLAGS) {
    let seen = 0;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === flag) {
        const v = rest[i + 1];
        if (v === undefined || (v.startsWith("-") && v !== "-")) return `${flag} needs a value`;
        seen++;
        i++;
      } else if (a.startsWith(`${flag}=`)) seen++;
    }
    if (seen > 1 && !SHARE_MULTI_FLAGS.includes(flag)) return `${flag} given more than once`;
  }
  return null;
}

/** A member name: what AY_NAME carries into a room's roster and the shown commands. */
export function isMemberName(name: string): boolean {
  return /^[A-Za-z0-9_.@ -]{1,64}$/.test(name);
}

const MEMBER_NAME_RULE = "letters, digits, space and _.@- (at most 64)";

/**
 * argv for a human to read or paste into a POSIX shell: anything not plainly
 * safe is single-quoted, and a leading NAME=value keeps its name bare
 * (`AY_NAME='a b' ay …`) so it is still an assignment.
 */
export function shellQuote(argv: string[]): string {
  const q = (a: string) =>
    /^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`;
  return argv
    .map((a) => {
      const env = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(a);
      return env ? `${env[1]}=${env[2] === "" ? "" : q(env[2]!)}` : q(a);
    })
    .join(" ");
}

/**
 * Whether a `join` argument that is neither a file nor a link reads as a path
 * (a separator or a file extension): it then gets "no such file" rather than
 * "not a room link". Neither message echoes it without --show.
 */
export function looksLikePath(arg: string): boolean {
  return /[/\\]/.test(arg) || /\.[A-Za-z]{2,5}$/.test(arg);
}

/** "(mode 0600)" where that is what the file has; Windows has no such mode bits. */
export function privateFileNote(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "(a private file)" : "(mode 0600)";
}

/** What is at the --out path, as `ay share invite` sees it before writing. */
export type OutTarget =
  | { kind: "missing" }
  | { kind: "file"; content: string }
  | { kind: "symlink" }
  | { kind: "dir" }
  | { kind: "other" };

/**
 * Why `ay share invite` must not write to `file`, or null. A directory or a
 * special file is refused; an existing file is replaced only when it is an
 * earlier invite, or with -y. Checked before anything is minted.
 */
export function outTargetProblem(file: string, t: OutTarget, yes: boolean): string | null {
  if (t.kind === "dir") return `${file} is a directory`;
  if (t.kind === "other") return `${file} is not a regular file`;
  if (t.kind !== "file" || yes) return null;
  const earlier = inviteFromText(t.content);
  return earlier && isWebrtcSpec(earlier.link)
    ? null
    : `${file} exists and is not an \`ay share invite\` file — -y replaces it`;
}

/**
 * Whether `env` belongs to an agent shell, CI runner, or dumb PTY: these often
 * allocate a PTY (`stdout.isTTY === true`) even though stdout is captured into
 * a transcript or log rather than shown only on a human's terminal.
 */
export function isNonHumanTerminalEnv(env: Record<string, string | undefined> = {}): boolean {
  if (
    env.AGENT_YES_PID ||
    env.AGENT_YES_AGENT_ID ||
    env.CLAUDECODE ||
    env.CLAUDE_CODE_ENTRYPOINT ||
    env.CODEX_THREAD_ID ||
    env.CODEX_SANDBOX ||
    env.CODEX_CI ||
    env.ANTIGRAVITY_AGENT ||
    env.CURSOR_AGENT ||
    env.GEMINI_CLI ||
    env.OPENCODE
  ) {
    return true;
  }
  const ci = env.CI?.trim();
  if (ci && !/^(0|false|no|off)$/i.test(ci)) return true;
  if (env.TERM?.trim().toLowerCase() === "dumb") return true;
  return false;
}

/**
 * Whether `ay share` prints links and tokens in full. A terminal is a person
 * looking: show them, as `ay share` always has. Anything else (a pipe, an
 * agent's shell — even with a PTY — a CI log, or TERM=dumb) keeps them masked
 * unless --show asks — `--json` included, since that is what scripts and logs
 * capture.
 */
export function revealSecrets(
  show: boolean,
  stdoutIsTTY: boolean,
  env: Record<string, string | undefined> = {},
): boolean {
  return show || (stdoutIsTTY && !isNonHumanTerminalEnv(env));
}

/**
 * `--show`, or `--show=<v>` unless v says no (false/0/no/off): print secrets
 * in full. Any spelling is a display flag, never a daemon arg.
 */
export function showFlag(args: string[]): boolean {
  return args.some((a) => {
    const m = /^--show(?:=(.*))?$/.exec(a);
    return !!m && !/^(false|0|no|off)$/i.test(m[1] ?? "");
  });
}

/** Which subcommands take each value flag; given elsewhere it would be silently ignored. */
const FLAG_SCOPES: Record<string, ShareSub["kind"][]> = {
  "--port": ["new", "join", "edit"],
  "--path": ["overview", "ls", "new", "edit", "rm"],
  "--out": ["invite"],
  "--name": ["invite", "join", "edit"],
  "--alias": ["join"],
  "--ice-public-ip": ["edit"],
  "--ice-udp-port": ["edit"],
  "--timeout": ["members"],
  "--grace": ["members"],
  "--json": ["ls", "new", "members"],
};

/** A flag the subcommand doesn't take, or null. */
function flagScopeProblem(rest: string[], sub: ShareSub): string | null {
  if (sub.kind === "help" || sub.kind === "error") return null;
  const name = sub.kind === "overview" ? "ay share" : `ay share ${sub.kind}`;
  for (const [flag, kinds] of Object.entries(FLAG_SCOPES))
    if (!kinds.includes(sub.kind) && rest.some((a) => a === flag || a.startsWith(`${flag}=`)))
      return flag === "--json" && sub.kind === "overview"
        ? "--json goes with `ay share ls --json`"
        : `${flag} does not apply to \`${name}\``;
  return null;
}

export function parseShareArgs(
  rest: string[],
  stdoutIsTTY = false,
  env: Record<string, string | undefined> = {},
): { sub: ShareSub; opts: ShareOptions } {
  const parsed = parseShareArgsOnce(rest, stdoutIsTTY, env);
  const problem = flagScopeProblem(rest, parsed.sub);
  return problem ? { sub: { kind: "error", message: problem }, opts: parsed.opts } : parsed;
}

function parseShareArgsOnce(
  rest: string[],
  stdoutIsTTY: boolean,
  env: Record<string, string | undefined>,
): { sub: ShareSub; opts: ShareOptions } {
  const show = showFlag(rest);
  const opts: ShareOptions = {
    json: rest.includes("--json"),
    yes: rest.includes("-y") || rest.includes("--yes"),
    show,
    reveal: revealSecrets(show, stdoutIsTTY, env),
    port: flagValue(rest, "--port"),
    mount: "/" + (flagValue(rest, "--path") ?? DEFAULT_TS_PATH).replace(/^\/+|\/+$/g, ""),
  };
  if (rest.includes("-h") || rest.includes("--help")) return { sub: { kind: "help" }, opts };
  const flagProblem = valueFlagProblem(rest);
  if (flagProblem) return { sub: { kind: "error", message: flagProblem }, opts };
  // Every occurrence: a value flag may repeat (`--ice-public-ip A --ice-public-ip B`).
  const valueIdx = new Set<number>();
  rest.forEach((a, i) => SHARE_VALUE_FLAGS.includes(a) && valueIdx.add(i + 1));
  const [first, second, ...extra] = rest.filter((a, i) => !a.startsWith("-") && !valueIdx.has(i));
  const isMode = (m: string | undefined): m is ShareMode => SHARE_MODES.includes(m as ShareMode);
  // A rejected argument can be a secret no pattern recognizes (a bare 40-hex
  // serve token), so errors name it by position and echo it only with --show.
  const which = (a: string, pos: number) =>
    show ? `'${a}'` : `in argument ${pos} (--show prints it)`;
  const unexpected = (a: string, pos: number): ShareSub => ({
    kind: "error",
    message: show ? `unexpected argument '${a}'` : `unexpected argument ${pos} (--show prints it)`,
  });
  const modes = SHARE_MODES.join(", ");
  if (first === undefined) return { sub: { kind: "overview" }, opts };
  if (first === "help") return { sub: { kind: "help" }, opts };
  if (first === "ls" || first === "status")
    return { sub: second === undefined ? { kind: "ls" } : unexpected(second, 2), opts };
  if (first === "invite") {
    if (second !== undefined) return { sub: unexpected(second, 2), opts };
    if (rest.includes("--member") && rest.includes("--viewer"))
      return { sub: { kind: "error", message: "pick one of --member, --viewer" }, opts };
    const out = flagValue(rest, "--out");
    // A link pasted where the path goes: never a directory named after it,
    // and never echoed.
    if (
      out !== undefined &&
      (isWebrtcSpec(out) || /^[a-z][a-z0-9+.-]*:\/\//i.test(out) || maskSecretText(out) !== out) // an e1./j1. secret or a k= token
    )
      return {
        sub: { kind: "error", message: "--out takes a file path, not a link" },
        opts,
      };
    if (out === "-")
      return {
        sub: {
          kind: "error",
          message: "--out needs a file; --show prints the link to stdout instead",
        },
        opts,
      };
    const name = flagValue(rest, "--name");
    const role: InviteRole = rest.includes("--member") ? "member" : "viewer";
    if (name !== undefined && role === "viewer")
      return {
        sub: { kind: "error", message: "--name names a member: use it with --member" },
        opts,
      };
    if (name !== undefined && !isMemberName(name))
      return { sub: { kind: "error", message: `--name takes ${MEMBER_NAME_RULE}` }, opts };
    return {
      sub: { kind: "invite", role, ...(out ? { out } : {}), ...(name ? { name } : {}) },
      opts,
    };
  }
  if (first === "edit") {
    if (second !== undefined) return { sub: unexpected(second, 2), opts };
    const err = (message: string) => ({ sub: { kind: "error" as const, message }, opts });
    const edits: ShareEdits = {};
    if (opts.port !== undefined) {
      if (!isPort(opts.port)) return err("--port needs a port number (1-65535)");
      edits.port = opts.port;
    }
    const ips = flagValues(rest, "--ice-public-ip");
    if (ips.length) {
      const parts = ips
        .flatMap((v) => v.split(","))
        .map((v) => v.trim())
        .filter(Boolean);
      if (parts.some((v) => v.toLowerCase() !== "auto" && !isIp(v)))
        return err('--ice-public-ip takes IP addresses or auto, comma-separated ("" clears it)');
      edits.icePublicIps = parts;
    }
    const udp = flagValue(rest, "--ice-udp-port");
    if (udp !== undefined) {
      if (udp !== "" && !isPort(udp))
        return err('--ice-udp-port needs a port number (1-65535), or "" to clear it');
      edits.iceUdpPort = udp;
    }
    const name = flagValue(rest, "--name");
    if (name !== undefined) {
      if (name !== "" && !isMemberName(name))
        return err(`--name takes ${MEMBER_NAME_RULE}, or "" to clear it`);
      edits.name = name;
    }
    if (!Object.keys(edits).length)
      return err("nothing to edit — pass --port, --ice-public-ip, --ice-udp-port or --name");
    return { sub: { kind: "edit", edits }, opts };
  }
  if (first === "rm") {
    if (second === undefined)
      return {
        sub: { kind: "error", message: `rm needs the way to stop sharing: one of ${modes}` },
        opts,
      };
    if (!isMode(second))
      return {
        sub: { kind: "error", message: `unknown mode ${which(second, 2)} — one of ${modes}` },
        opts,
      };
    return { sub: extra.length ? unexpected(extra[0]!, 3) : { kind: "rm", mode: second }, opts };
  }
  if (first === "members") {
    if (second !== undefined) return { sub: unexpected(second, 2), opts };
    const secs = (flag: string, dflt: number) => {
      const v = flagValue(rest, flag);
      return v === undefined ? dflt : /^\d+(\.\d+)?$/.test(v) ? Number(v) : NaN;
    };
    const timeout = secs("--timeout", 30);
    const grace = secs("--grace", 3);
    if (Number.isNaN(timeout) || Number.isNaN(grace))
      return {
        sub: { kind: "error", message: "--timeout and --grace take seconds" },
        opts,
      };
    return {
      sub: { kind: "members", timeoutMs: timeout * 1000, graceMs: grace * 1000 },
      opts,
    };
  }
  if (first === "join") {
    if (second === undefined)
      return {
        sub: {
          kind: "error",
          message:
            "join needs the room's member link, or the file `ay share invite --member` wrote",
        },
        opts,
      };
    if (extra.length) return { sub: unexpected(extra[0]!, 3), opts };
    if (opts.port !== undefined && !isPort(opts.port))
      return {
        sub: {
          kind: "error",
          message: show
            ? `--port needs a port number (1-65535), not '${opts.port}'`
            : `--port needs a port number (1-65535)`,
        },
        opts,
      };
    const name = flagValue(rest, "--name");
    if (name !== undefined && !isMemberName(name))
      return { sub: { kind: "error", message: `--name takes ${MEMBER_NAME_RULE}` }, opts };
    return {
      sub: {
        kind: "join",
        link: second,
        ...(name ? { name } : {}),
        alias: flagValue(rest, "--alias") || DEFAULT_JOIN_ALIAS,
      },
      opts,
    };
  }
  if (first === "new") {
    if (second === undefined) return { sub: { kind: "new" }, opts };
    if (!isMode(second))
      return {
        sub: { kind: "error", message: `unknown mode ${which(second, 2)} — one of ${modes}` },
        opts,
      };
    return { sub: extra.length ? unexpected(extra[0]!, 3) : { kind: "new", mode: second }, opts };
  }
  if (first === "rotate") {
    if (second !== undefined) return { sub: unexpected(second, 2), opts };
    // A mistyped target must not fall back to rotating the token.
    const stray = rest.findIndex((a) => a.startsWith("-") && !ROTATE_ALLOWED.has(a));
    if (stray >= 0) return { sub: unexpected(rest[stray]!, stray + 1), opts };
    if (opts.json) return { sub: { kind: "error", message: `rotate has no --json output` }, opts };
    const targets = [...new Set(rest.filter((a) => a in ROTATE_FLAGS))];
    if (targets.length > 1)
      return {
        sub: { kind: "error", message: `rotate takes one of --token, --room, --join` },
        opts,
      };
    // No flag: the serve token, the secret every share of this machine uses.
    return { sub: { kind: "rotate", target: ROTATE_FLAGS[targets[0] ?? "--token"]! }, opts };
  }
  if (isMode(first))
    return {
      sub: second === undefined ? { kind: "new", mode: first } : unexpected(second, 2),
      opts,
    };
  return {
    sub: {
      kind: "error",
      message: `unknown subcommand ${which(first, 1)} — one of ls, new <${SHARE_MODES.join("|")}>, invite, join, members, edit, rm, rotate`,
    },
    opts,
  };
}

/**
 * Every secret in free text masked: links in any spelling (maskRemoteUrl), and
 * bare `e1.`/`j1.` room secrets or `k=` tokens outside a link.
 */
export function maskSecretText(text: string): string {
  return text
    .replace(/\b(?:https?|webrtc):\/\/\S+/gi, (u) => maskRemoteUrl(u))
    .replace(/\b([ej]1\.)[0-9A-Za-z_-]+/g, `$1${MASK}`)
    .replace(/([#&?]k=)[^&\s]+/g, `$1${MASK}`);
}

/** A share link or console URL for display: secrets masked unless `reveal`. */
export function displayShareUrl(url: string, reveal: boolean): string {
  return reveal ? url : maskRemoteUrl(url);
}

/**
 * Serve-daemon args for display. A daemon's logical args can carry its room
 * link — with the join secret, for a member — and a `--token`; both are masked
 * unless `reveal`, in either the `--flag value` or the `--flag=value` spelling.
 */
export function displayServeArgs(args: string[], reveal: boolean): string[] {
  if (reveal) return args;
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--token" && i + 1 < args.length) {
      out.push(a, MASK);
      i++;
      continue;
    }
    if (a.startsWith("--token=")) {
      out.push(`--token=${MASK}`);
      continue;
    }
    const eq = /^(--[\w-]+=)(.*)$/.exec(a);
    out.push(eq ? eq[1]! + maskRemoteUrl(eq[2]!) : maskRemoteUrl(a));
  }
  return out;
}

/** How a daemon running `args` takes part in a WebRTC room, or null when it doesn't. */
export function webrtcRole(args: string[] | null): "owner" | "member" | null {
  if (!args || !(hasFlag(args, "--webrtc") || hasFlag(args, "--share"))) return null;
  return args.includes("--join") ? "member" : "owner";
}

/**
 * Where a `--webrtc` daemon gets its room: the link on its args, its own
 * environment (`--webrtc --join` with no link reads AY_ROOM_URL / AY_ROOM,
 * which ay never forwards), or the persisted room file of its runtime.
 */
export function daemonRoomSource(args: string[]): "args" | "env" | "file" {
  if (explicitWebrtcUrl(args) !== undefined) return "args";
  return webrtcRole(args) === "member" ? "env" : "file";
}

export type TailscaleFacts =
  | { kind: "not-installed" }
  | { kind: "not-running" }
  | {
      kind: "up";
      dns: string;
      route: TsRoute;
      /** End-to-end check of an `ok` route; null when it could not run (no token yet). */
      health: { ok: boolean; text: string } | null;
    };

/** Everything `ay share ls` reads about this machine, gathered by ts/shareCmd.ts. */
export interface ShareFacts {
  daemon: {
    args: string[] | null; // null = no serve daemon installed
    port: number | null;
    httpUp: boolean;
    running: boolean;
    token: string; // "" when this host has no serve token yet
    consoleUrl: string | null;
  };
  /**
   * The server the daemon runs (serveRust.ts daemonShareRuntime). ayrs serves
   * the HTTP console on --port even next to --webrtc; TypeScript needs --http.
   */
  runtime: "ts" | "rust";
  lanIp: string | null;
  /** Console link of the room this machine hosts, or null (none, or not readable). */
  webrtcLink: string | null;
  /** The link comes from a foreground `ayrs serve --webrtc`, not the daemon. */
  foregroundWebrtc: boolean;
  tailscale: TailscaleFacts;
  mount: string;
}

/** on = shared and answering; down = configured but not answering; failing = reachable path broken. */
export type ShareState = "on" | "off" | "down" | "failing" | "unavailable";

export interface ShareRow {
  protocol: ShareMode;
  state: ShareState;
  url: string | null;
  note?: string;
  role?: "owner" | "member";
  room?: string | null;
}

export interface ShareReport {
  daemon: {
    installed: boolean;
    running: boolean;
    args: string[] | null;
    port: number | null;
    http: "up" | "down" | "off";
  };
  shares: ShareRow[];
  /** Some secret in this report is shown as MASK. */
  masked: boolean;
  /** Something answers and nothing checked is failing — `ay share status`'s exit code. */
  ok: boolean;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Whether a daemon run with `args` serves HTTP: when its flags ask for it (TS:
 * --http/--share, or no --webrtc at all), or when ayrs has a --port (its
 * listener is the console, even next to --webrtc).
 */
export function daemonHttpOn(args: string[], runtime: "ts" | "rust"): boolean {
  return (
    hasFlag(args, "--http") ||
    hasFlag(args, "--share") ||
    webrtcRole(args) === null ||
    (runtime === "rust" && flagValue(args, "--port") !== undefined)
  );
}

/**
 * `reveal` decides the share URLs (on a terminal, or --show). The daemon's own
 * args follow `showArgs` (--show only): a member's args carry the room's join
 * secret, which lets a machine host in the room — more than a view link gives.
 */
export function buildShareReport(f: ShareFacts, reveal: boolean, showArgs = reveal): ShareReport {
  const args = f.daemon.args ?? [];
  const installed = f.daemon.args !== null;
  const role = webrtcRole(f.daemon.args);
  const fixedPortFlag = flagValue(args, "--port") !== undefined;
  // ...or answers, whatever its flags say.
  const httpOn = installed && (daemonHttpOn(args, f.runtime) || f.daemon.httpUp);
  const portless = httpOn && !fixedPortFlag;
  const http = !httpOn ? "off" : f.daemon.httpUp ? "up" : "down";
  const httpState: ShareState = http === "up" ? "on" : "down";
  const url = (u: string) => displayShareUrl(u, reveal);
  const consoleAt = (base: string) =>
    url(f.daemon.token ? httpShareUrl(base, f.daemon.token) : base);
  const off = (protocol: ShareMode, note?: string): ShareRow => ({
    protocol,
    state: "off",
    url: null,
    ...(note ? { note } : {}),
  });
  const fixedPort = httpOn && !portless ? f.daemon.port : null;

  const local: ShareRow =
    fixedPort !== null
      ? { protocol: "local", state: httpState, url: consoleAt(`http://127.0.0.1:${fixedPort}`) }
      : off("local");

  const host = flagValue(args, "--host");
  let lan: ShareRow = off("lan");
  if (fixedPort !== null && host !== undefined && !LOOPBACK_HOSTS.has(host)) {
    const lanHost = host === "0.0.0.0" || host === "::" ? f.lanIp : host;
    lan = lanHost
      ? { protocol: "lan", state: httpState, url: consoleAt(`http://${lanHost}:${fixedPort}`) }
      : {
          protocol: "lan",
          state: httpState,
          url: null,
          note: `binds ${host}, but no private LAN address found`,
        };
  }

  const portlessRow: ShareRow = portless
    ? {
        protocol: "portless",
        state: httpState,
        url: f.daemon.consoleUrl ? url(f.daemon.consoleUrl) : null,
      }
    : off("portless");

  const ts = f.tailscale;
  let tailscale: ShareRow;
  if (ts.kind === "not-installed")
    tailscale = { protocol: "tailscale", state: "unavailable", url: null, note: "not installed" };
  else if (ts.kind === "not-running")
    tailscale = { protocol: "tailscale", state: "unavailable", url: null, note: "not running" };
  else if (ts.route.status === "missing") tailscale = off("tailscale", `no ${f.mount} route`);
  else if (ts.route.status === "conflict")
    // Another proxy's target is no link of ours, and can carry a credential:
    // masked unless --show, like the daemon args.
    tailscale = off(
      "tailscale",
      `${f.mount} → ${showArgs ? ts.route.proxy : maskSecretText(ts.route.proxy)} (not ay)`,
    );
  else
    tailscale = {
      protocol: "tailscale",
      state: ts.health === null ? httpState : ts.health.ok ? "on" : "failing",
      url: consoleAt(`https://${ts.dns}${f.mount}`),
      note: ts.health
        ? showArgs
          ? ts.health.text
          : maskSecretText(ts.health.text)
        : "not checked: this host has no serve token yet",
    };

  let webrtc: ShareRow = off("webrtc");
  const roomOf = (link: string | null) => (link ? (parseWebrtcLink(link)?.room ?? null) : null);
  if (role !== null) {
    const source = daemonRoomSource(args);
    const link = source === "env" ? null : f.webrtcLink;
    webrtc = {
      protocol: "webrtc",
      state: f.daemon.running ? "on" : "down",
      url: link ? url(link) : null,
      role,
      room: roomOf(link),
      ...(source === "env"
        ? { note: "room from the daemon's own AY_ROOM_URL / AY_ROOM env" }
        : link
          ? {}
          : { note: "room not minted yet — `ay share new webrtc` mints it" }),
    };
  } else if (f.foregroundWebrtc && f.webrtcLink) {
    webrtc = {
      protocol: "webrtc",
      state: "on",
      url: url(f.webrtcLink),
      role: "owner",
      room: roomOf(f.webrtcLink),
      note: "foreground `ayrs serve`, not the daemon",
    };
  }

  const shares = [local, lan, portlessRow, tailscale, webrtc];
  const shownArgs = f.daemon.args === null ? null : displayServeArgs(f.daemon.args, showArgs);
  return {
    daemon: {
      installed,
      running: installed && f.daemon.running,
      args: shownArgs,
      port: f.daemon.port,
      http,
    },
    shares,
    masked: [...shares.flatMap((s) => [s.url ?? "", s.note ?? ""]), ...(shownArgs ?? [])].some(
      (x) => x.includes(MASK),
    ),
    ok: (http === "up" || webrtc.state === "on") && tailscale.state !== "failing",
  };
}

/** The `ay share ls` text: one line for the daemon, one for HTTP, one per protocol. */
export function formatShareReport(r: ShareReport): string {
  const line = (k: string, v: string) => `${`${k}:`.padEnd(11)}${v}\n`;
  const d = r.daemon;
  let out = line(
    "daemon",
    d.args === null
      ? "not installed"
      : `ay serve ${d.args.join(" ") || "(defaults: portless)"} — ${d.running ? "running" : "stopped"}`,
  );
  const where = d.port ? `127.0.0.1:${d.port}` : "port unknown";
  out += line(
    "http",
    d.http === "off" ? "off" : d.http === "up" ? `up on ${where}` : `DOWN (${where})`,
  );
  for (const s of r.shares) {
    const detail = [
      s.role ? `${s.role}${s.room ? ` of room ${s.room}` : ""}` : "",
      s.note ?? "",
    ].filter(Boolean);
    out += line(
      s.protocol,
      s.state + (s.url ? `  ${s.url}` : "") + (detail.length ? `  (${detail.join("; ")})` : ""),
    );
  }
  if (r.masked) out += `\nsecrets are masked — add --show to print them\n`;
  if (!r.shares.some((s) => s.state === "on" || s.state === "down"))
    out += `\nnothing is shared — start with: ay share new <${SHARE_MODES.join("|")}>\n`;
  return out;
}

/** What `ay share new <mode>` prints once the share is up. */
export function formatShareNew(mode: ShareMode, url: string, reveal: boolean): string {
  const lanNote =
    mode === "lan"
      ? `\nnote: plain HTTP — the token is visible to anyone sniffing this network.\n`
      : ``;
  if (!reveal)
    return (
      `\nshare URL (web console + CLI, same token):\n  ${maskRemoteUrl(url)}\n\n` +
      `the secret is masked (stdout is not a terminal) — print the full URL with:\n` +
      `  ay share new ${mode} --show\n` +
      `then open it in a browser, or pass it to \`ay connect\` on another machine.\n` +
      lanNote +
      `anyone with the full URL can read and steer every agent here.\n`
    );
  return (
    `\nshare URL (web console + CLI, same token):\n  ${url}\n\n` +
    `open it in a browser, or from another machine:\n  ay connect '${url}'\n` +
    lanNote +
    `anyone with this URL can read and steer every agent here.\n`
  );
}

/** `ay share new <mode> --json`: the URL, masked (`masked: true`) unless `reveal`. */
export function shareNewJson(mode: ShareMode, url: string, reveal: boolean): string {
  return JSON.stringify({ mode, url: displayShareUrl(url, reveal), masked: !reveal }) + "\n";
}

// ---------------------------------------------------------------------------
// `ay share invite` / `ay share join`
// ---------------------------------------------------------------------------

/**
 * Where `ay share invite` writes when no --out is given: the member invite is
 * the JSON MemberInvite, the viewer invite a plain view link.
 */
export function defaultInvitePath(home: string, role: InviteRole): string {
  return path.join(
    home,
    role === "member" ? "share-invite-member.json" : "share-invite-viewer.txt",
  );
}

/**
 * The member invite file (`ay share invite --member`). The same schema is what
 * the native `--room-file` loads, so one file works for both.
 */
export interface MemberInvite {
  version: 1;
  roomUrl: string; // the member (host) link
  memberName?: string;
}

export function memberInviteJson(roomUrl: string, memberName?: string): string {
  const invite: MemberInvite = { version: 1, roomUrl, ...(memberName ? { memberName } : {}) };
  return JSON.stringify(invite, null, 2) + "\n";
}

/** The file ayrs keeps a room's join secret in (rs/src/serve/room_member.rs). */
export function joinSecretFile(home: string, room: string): string {
  return path.join(home, `.share-join-${room}`);
}

/**
 * The view link of a member (host) link: the same link without its
 * `:j1.<join>` part (`&j=` in the key=value spelling). A viewer never needs
 * the join secret, and it is what lets a machine host in the room.
 */
export function viewLinkOf(link: string): string {
  const hash = link.indexOf("#");
  if (hash < 0) return link.replace(/:j1\.[^@]*/, ""); // webrtc://room:e1.…:j1.…@host
  const base = link.slice(0, hash + 1);
  const frag = link.slice(hash + 1);
  if (/^\??[A-Za-z_]+=/.test(frag)) {
    const lead = frag.startsWith("?") ? "?" : "";
    const kept = frag
      .slice(lead.length)
      .split("&")
      .filter((kv) => kv.split("=")[0] !== "j");
    return base + lead + kept.join("&");
  }
  return base + frag.replace(/:j1\.[^@]*/, "");
}

/**
 * What an invite file holds: a MemberInvite JSON document, or a plain link on
 * its first non-empty line — also in the `AY_ROOM=<link>` form `ay serve
 * join-secret` prints, quoted or not. null when it holds neither.
 */
export function inviteFromText(text: string): { link: string; name?: string } | null {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      const j = JSON.parse(trimmed) as Partial<MemberInvite>;
      if (j.version !== 1 || typeof j.roomUrl !== "string" || !j.roomUrl) return null;
      // The name comes from a file: it goes into a shown command and AY_NAME,
      // so control characters make the whole invite invalid.
      if (j.memberName !== undefined && typeof j.memberName !== "string") return null;
      if (j.memberName && !isMemberName(j.memberName)) return null;
      const name = j.memberName || undefined;
      return { link: j.roomUrl, ...(name ? { name } : {}) };
    } catch {
      return null;
    }
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw
      .trim()
      .replace(/^export\s+/, "")
      .replace(/^AY_ROOM=/, "")
      .replace(/^(["'])(.*)\1$/, "$2");
    if (line) return { link: line };
  }
  return null;
}

/** The host link `ayrs serve join-secret` prints on stdout (`AY_ROOM=<link>`). */
export function linkFromJoinSecretOutput(stdout: string): string | null {
  const m = /^AY_ROOM=(\S+)\s*$/m.exec(stdout);
  return m ? m[1]! : null;
}

/**
 * How `ay share invite --member` gets the host link for this machine's room:
 *  - a daemon whose args already hold a host link (a member's `--webrtc <host
 *    link> --join`, or an owner given one) reuses it: the host presents that
 *    secret, and `ayrs serve join-secret` reads only AY_JOIN_SECRET and its
 *    file, so it would mint a different one;
 *  - otherwise an owner mints (or reuses) the room's join secret with `ayrs
 *    serve join-secret`, for the room its args name, else its persisted room.
 */
export type MemberLinkSource =
  | { kind: "args"; link: string }
  | { kind: "mint"; roomLink?: string }
  | { kind: "error"; message: string };

export const NO_WEBRTC_ROOM =
  "this machine shares no WebRTC room — start one with `ay share new webrtc`";

export function memberLinkSource(args: string[] | null): MemberLinkSource {
  const role = webrtcRole(args);
  if (role === null) return { kind: "error", message: NO_WEBRTC_ROOM };
  const given = splitRoomLink(args!).link;
  if (given && hasJoinSecret(given)) return { kind: "args", link: given };
  if (role === "member") {
    return {
      kind: "error",
      message:
        "this machine is a member whose join secret is in its own env (AY_JOIN_SECRET / " +
        "AY_ROOM_URL), which ay cannot read — ask the room's owner for `ay share invite --member`",
    };
  }
  return given ? { kind: "mint", roomLink: given } : { kind: "mint" };
}

/** What `ay share join` runs: the daemon install, then `ay connect` for the view link. */
export interface JoinPlan {
  name?: string;
  install: string[]; // args after `ay serve install`
  viewLink: string;
  alias: string;
}

export function planJoin(link: string, port: number, alias: string, name?: string): JoinPlan {
  return {
    ...(name ? { name } : {}),
    install: ["--webrtc", link, "--join", "--port", String(port)],
    viewLink: viewLinkOf(link),
    alias,
  };
}

/**
 * Why a link can't be joined as a member, or null when it can. Never echoes
 * the input unless `show`: it came from a file or an argument and may be any
 * secret. `from` names the file it was read from.
 */
export function joinLinkProblem(link: string, from?: string, show = false): string | null {
  if (!isWebrtcSpec(link))
    return (
      (from
        ? `${from} holds no room link`
        : show
          ? `not a room link: '${link}'`
          : `not a room link (--show prints what was given)`) +
      ` — want https://agent-yes.com/w/#<room>:e1.<…>:j1.<…>`
    );
  if (!hasJoinSecret(link))
    return (
      `${from ? `${from} holds` : "that is"} a view link: it can watch the room but not host\n` +
      `  in it. Ask the room's owner for \`ay share invite --member\`, or just watch it:\n` +
      `  ay connect '<link>' <alias>`
    );
  // An encrypted room (e1.) and a well-formed join secret, or the daemon would
  // be installed only to fail at its first hello.
  const raw = toWebrtcUrl(link, { join: true })!; // isWebrtcSpec held: it parses
  if (!/^webrtc:\/\/[^:@/]+:e1\.[0-9a-f]{64}:j1\.[0-9a-f]{64}@./i.test(raw))
    return `${from ? `${from} holds` : "that is"} a malformed member link (want e1.<64 hex> and j1.<64 hex>)`;
  return null;
}

/** The commands `ay share join` shows at its [y/N] prompt; secrets masked unless `show`. */
export function joinCommands(plan: JoinPlan, show: boolean): string[][] {
  return [
    [
      ...(plan.name ? [`AY_NAME=${plan.name}`] : []),
      "ay",
      "serve",
      "install",
      ...displayServeArgs(plan.install, show),
    ],
    ["ay", "connect", displayShareUrl(plan.viewLink, show), plan.alias],
  ];
}

/**
 * Why the first `ay share invite --member` asks before it mints: the room
 * changes for everyone, not only for the machine being invited.
 */
export function firstMintWhy(room: string | null): string {
  return (
    `room${room ? ` ${room}` : ""} has no join secret yet, and minting one changes the room:\n` +
    `from now on it requires the join secret, and member hosts already hosting without\n` +
    `it are rejected until they re-join with the new invite. To mint it, ay will run:`
  );
}

/** What `ay share invite` tells the user (stderr) after writing the file. */
export function inviteMessage(
  role: InviteRole,
  room: string | null,
  file: string,
  minted: boolean,
  platform: NodeJS.Platform = process.platform,
): string {
  const of = room ? ` for room ${room}` : "";
  const priv = privateFileNote(platform);
  if (role === "viewer")
    return (
      `wrote the view link${of} to ${file} ${priv}.\n` +
      `Whoever holds it can watch and steer every agent in the room. Open it in a\n` +
      `browser, or on another machine:  ay connect "$(cat ${file})" <alias>\n`
    );
  return (
    (minted ? `minted the room's join secret: from now on every member host needs it.\n` : ``) +
    `wrote the member invite${of} to ${file} ${priv}.\n` +
    `It lets a machine HOST in this room, so hand it over privately. On that machine:\n` +
    `  ay share join ${file} --name <name>\n`
  );
}

// ---------------------------------------------------------------------------
// `ay share edit` / `ay share rm` / `ay share members`
// ---------------------------------------------------------------------------

const NO_DAEMON = "no serve daemon is installed — `ay share new <mode>` sets one up";

/** The daemon args without HTTP; `--share` (HTTP + WebRTC) becomes `--webrtc`. */
export function stripHttp(args: string[]): string[] {
  const { args: bare, link } = splitRoomLink(args);
  const kept = ["--port", "--host", "--tls-cert", "--tls-key"]
    .reduce(dropFlagWithValue, bare)
    .filter((a) => a !== "--http" && a !== "--local")
    .map((a) => (a === "--share" ? "--webrtc" : a));
  return withRoomLink(kept, link);
}

/** The daemon args without WebRTC (room link, --join, ICE, sighost); `--share` becomes `--http`. */
export function stripWebrtc(args: string[]): string[] {
  const { args: bare } = splitRoomLink(args);
  const kept = ["--ice-public-ip", "--ice-udp-port", "--sighost"]
    .reduce(dropFlagWithValue, bare)
    .filter((a) => !/^--(webrtc|join)(=|$)/.test(a))
    .map((a) => (a === "--share" ? "--http" : a));
  return kept.filter((a, i) => a !== "--http" || kept.indexOf("--http") === i);
}

export type EditPlan =
  | {
      kind: "ok";
      args: string[];
      /** Forwarded env to set for the daemon ("" removes a name; see daemonEnv). */
      env: Record<string, string>;
      /** The HTTP port moved: a tailscale route to the old one must follow. */
      portMoved: { from: number; to: number } | null;
    }
  | { kind: "error"; message: string };

/**
 * The daemon args (and forwarded env) `ay share edit` installs. Refuses what
 * the daemon can't take: a port for a daemon without HTTP or behind portless
 * (portless picks it; `ay share new local` switches), ICE options without a
 * Rust WebRTC host (a value ayrs can't take would silently fall back to TS).
 */
export function planEdit(
  args: string[] | null,
  runtime: "ts" | "rust",
  edits: ShareEdits,
): EditPlan {
  if (args === null) return { kind: "error", message: NO_DAEMON };
  let next = [...args];
  const env: Record<string, string> = {};
  let portMoved: { from: number; to: number } | null = null;
  if (edits.port !== undefined) {
    const current = flagValue(args, "--port");
    if (!daemonHttpOn(args, runtime))
      return {
        kind: "error",
        message: "this daemon serves no HTTP — `ay share new local` turns it on",
      };
    if (current === undefined)
      return {
        kind: "error",
        message:
          "this daemon serves HTTP through portless, which picks the port — " +
          "`ay share new local` switches it to a fixed one",
      };
    next = [...dropFlagWithValue(next, "--port"), "--port", edits.port];
    if (Number(current) !== Number(edits.port))
      portMoved = { from: Number(current), to: Number(edits.port) };
  }
  if (edits.icePublicIps !== undefined || edits.iceUdpPort !== undefined) {
    if (webrtcRole(args) === null)
      return {
        kind: "error",
        message: "ICE options apply to a WebRTC host — `ay share new webrtc` first",
      };
    if (runtime !== "rust")
      return {
        kind: "error",
        message: "ICE options need the Rust daemon (ayrs); this daemon runs --no-rust",
      };
  }
  // A cleared ICE option is cleared in the forwarded env too, which ayrs also reads.
  if (edits.icePublicIps !== undefined) {
    next = dropFlagWithValue(next, "--ice-public-ip");
    if (edits.icePublicIps.length) next.push("--ice-public-ip", edits.icePublicIps.join(","));
    else env.AGENT_YES_ICE_PUBLIC_IPS = "";
  }
  if (edits.iceUdpPort !== undefined) {
    next = dropFlagWithValue(next, "--ice-udp-port");
    if (edits.iceUdpPort) next.push("--ice-udp-port", edits.iceUdpPort);
    else env.AGENT_YES_ICE_UDP_PORT = "";
  }
  if (edits.name !== undefined) env.AY_NAME = edits.name;
  return { kind: "ok", args: next, env, portMoved };
}

export type RemovePlan =
  | { kind: "args"; args: string[]; endsHttp: boolean }
  | { kind: "uninstall" }
  | { kind: "tailscale" }
  | { kind: "noop"; message: string };

/**
 * What `ay share rm <mode>` does to the daemon: new args, the uninstall when
 * nothing would be left, or (tailscale) only the route. Never touches the
 * room, join-secret or token files.
 */
export function planRemove(
  args: string[] | null,
  runtime: "ts" | "rust",
  mode: ShareMode,
): RemovePlan {
  if (mode === "tailscale") return { kind: "tailscale" };
  const not = { kind: "noop" as const, message: `this machine is not shared over ${mode}` };
  if (args === null) return not;
  const http = daemonHttpOn(args, runtime);
  const fixed = flagValue(args, "--port") !== undefined;
  const host = flagValue(args, "--host");
  const webrtc = webrtcRole(args) !== null;
  const dropHttp = (): RemovePlan =>
    webrtc ? { kind: "args", args: stripHttp(args), endsHttp: true } : { kind: "uninstall" };
  if (mode === "lan")
    return http && fixed && host !== undefined && !LOOPBACK_HOSTS.has(host)
      ? { kind: "args", args: dropFlagWithValue(args, "--host"), endsHttp: false }
      : not;
  if (mode === "local") return http && fixed ? dropHttp() : not;
  if (mode === "portless") return http && !fixed ? dropHttp() : not;
  if (!webrtc) return not;
  return http ? { kind: "args", args: stripWebrtc(args), endsHttp: false } : { kind: "uninstall" };
}

/**
 * The [y/N] text before `ay share rm` uninstalls the daemon. Agents it started
 * run detached from it (their own session; out of its process tree on
 * Windows), so they keep running; they just stop being reachable from here.
 */
export function uninstallWhy(o: { runtime: "ts" | "rust"; member: boolean }): string {
  return (
    `that leaves nothing shared, so ay will remove the serve daemon.\n` +
    (o.runtime === "rust"
      ? `Agents it started keep running (they run detached from it); they are just\n` +
        `no longer reachable from other machines or the web console.\n`
      : `Agents the TypeScript server started may stop with it; any that keep running\n` +
        `are no longer reachable from other machines or the web console.\n`) +
    (o.member
      ? `The token stays; to host in the room again, run \`ay share join <invite>\`:`
      : `The room, join secret and token stay, so \`ay share new <mode>\` brings the\n` +
        `same links back:`)
  );
}

/**
 * A daemon whose room comes from its runtime's room file (TS and Rust keep
 * different ones) must not change runtime when its args change, or it hosts
 * another room and every link to the old one stops working. TS stays TS with
 * --no-rust; Rust can't be kept by a flag, so that change is refused.
 */
export function keepRoomRuntime(
  newArgs: string[],
  from: "ts" | "rust",
  to: "ts" | "rust",
): { args: string[] } | { error: string } {
  if (from === to || webrtcRole(newArgs) === null || daemonRoomSource(newArgs) !== "file")
    return { args: newArgs };
  if (from === "ts") return { args: [...newArgs, "--no-rust"] };
  return {
    error:
      "that would move the room from the Rust daemon to the TypeScript server, which keeps a " +
      "different room file, so every link to it would stop working — nothing changed",
  };
}

/** Other tailscale routes proxying to the same loopback port (`edit --port` leaves them stale). */
export function otherTailscaleRoutes(
  serveStatus: any,
  dns: string,
  mount: string,
  port: number,
): string[] {
  const handlers = serveStatus?.Web?.[`${dns}:443`]?.Handlers ?? {};
  const want = mount.replace(/\/+$/, "");
  return Object.entries<any>(handlers)
    .filter(([p, h]) => {
      if (p.replace(/\/+$/, "") === want) return false;
      const m = /^(?:https?:\/\/)?(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)(\/.*)?$/.exec(
        String(h?.Proxy ?? ""),
      );
      return !!m && Number(m[1]) === port;
    })
    .map(([p]) => p);
}

/** What `ay share members` says it cannot show. */
export const MEMBERS_VIEWERS_NOTE =
  "member hosts only: the room tells a viewer its hosts, never its other viewers";

/**
 * The name `ay share members` lists this machine's room under: a saved remote
 * for the same room (so `ay send <alias>:<member>` works from the listing),
 * else the room id.
 */
export function membersAlias(remoteUrls: [alias: string, url: string][], room: string): string {
  for (const [alias, url] of remoteUrls) if (parseWebrtcLink(url)?.room === room) return alias;
  return room;
}
