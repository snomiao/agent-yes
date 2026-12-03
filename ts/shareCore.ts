import type { networkInterfaces } from "node:os";
import { MASK, maskRemoteUrl } from "./remotes.ts";
import { explicitWebrtcUrl, parseWebrtcLink } from "./webrtcLink.ts";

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
  | { kind: "error"; message: string };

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

const SHARE_VALUE_FLAGS = ["--port", "--path"];

/**
 * Whether `ay share` prints links and tokens in full. A terminal is a person
 * looking: show them, as `ay share` always has. Anything else (a pipe, an
 * agent's shell, a CI log) keeps them masked unless --show asks — `--json`
 * included, since that is what scripts and logs capture.
 */
export function revealSecrets(show: boolean, stdoutIsTTY: boolean): boolean {
  return show || stdoutIsTTY;
}

export function parseShareArgs(
  rest: string[],
  stdoutIsTTY = false,
): { sub: ShareSub; opts: ShareOptions } {
  const show = rest.includes("--show");
  const opts: ShareOptions = {
    json: rest.includes("--json"),
    yes: rest.includes("-y") || rest.includes("--yes"),
    show,
    reveal: revealSecrets(show, stdoutIsTTY),
    port: flagValue(rest, "--port"),
    mount: "/" + (flagValue(rest, "--path") ?? DEFAULT_TS_PATH).replace(/^\/+|\/+$/g, ""),
  };
  if (rest.includes("-h") || rest.includes("--help")) return { sub: { kind: "help" }, opts };
  const valueIdx = new Set(
    SHARE_VALUE_FLAGS.map((f) => rest.indexOf(f))
      .filter((i) => i >= 0)
      .map((i) => i + 1),
  );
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
  if (first === "new") {
    if (second === undefined) return { sub: { kind: "new" }, opts };
    if (!isMode(second))
      return {
        sub: { kind: "error", message: `unknown mode ${which(second, 2)} — one of ${modes}` },
        opts,
      };
    return { sub: extra.length ? unexpected(extra[0]!, 3) : { kind: "new", mode: second }, opts };
  }
  if (isMode(first))
    return {
      sub: second === undefined ? { kind: "new", mode: first } : unexpected(second, 2),
      opts,
    };
  return {
    sub: {
      kind: "error",
      message: `unknown subcommand ${which(first, 1)} — one of ls, new <${SHARE_MODES.join("|")}>`,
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
 * `reveal` decides the share URLs (on a terminal, or --show). The daemon's own
 * args follow `showArgs` (--show only): a member's args carry the room's join
 * secret, which lets a machine host in the room — more than a view link gives.
 */
export function buildShareReport(f: ShareFacts, reveal: boolean, showArgs = reveal): ShareReport {
  const args = f.daemon.args ?? [];
  const installed = f.daemon.args !== null;
  const role = webrtcRole(f.daemon.args);
  const fixedPortFlag = flagValue(args, "--port") !== undefined;
  // HTTP is on when the flags ask for it (TS: --http/--share, or no --webrtc),
  // when ayrs has a --port (its listener is the console), or when it answers.
  const httpOn =
    installed &&
    (hasFlag(args, "--http") ||
      hasFlag(args, "--share") ||
      role === null ||
      (f.runtime === "rust" && fixedPortFlag) ||
      f.daemon.httpUp);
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
