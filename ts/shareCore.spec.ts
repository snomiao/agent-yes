import { describe, expect, it, vi } from "vitest";
import { cmdConnect, defaultConnectAlias, parseShareUrl } from "./remotes.ts";
import path from "node:path";
import { hasJoinSecret, parseWebrtcLink } from "./webrtcLink.ts";
import {
  type ShareFacts,
  MEMBERS_VIEWERS_NOTE,
  isNonHumanTerminalEnv,
  keepRoomRuntime,
  otherTailscaleRoutes,
  showFlag,
  uninstallWhy,
  buildShareReport,
  isMemberName,
  looksLikePath,
  outTargetProblem,
  privateFileNote,
  shellQuote,
  valueFlagProblem,
  daemonHttpOn,
  flagValues,
  membersAlias,
  planEdit,
  planRemove,
  stripHttp,
  stripWebrtc,
  maskSecretText,
  defaultInvitePath,
  inviteMessage,
  joinCommands,
  joinLinkProblem,
  joinSecretFile,
  inviteFromText,
  firstMintWhy,
  memberInviteJson,
  linkFromJoinSecretOutput,
  memberLinkSource,
  planJoin,
  viewLinkOf,
  daemonRoomSource,
  displayServeArgs,
  displayShareUrl,
  findTailscaleRoute,
  formatShareNew,
  formatShareReport,
  httpShareUrl,
  parseShareArgs,
  revealSecrets,
  shareNewJson,
  webrtcRole,
  pickLanIp,
  planDaemonArgs,
  portlessInstallArgv,
  tailscaleDnsName,
  tailscaleServeArgv,
  tailscaleServeOffArgv,
  tailscaleUserspace,
  tailscaleUserspaceNote,
} from "./shareCore.ts";

describe("planDaemonArgs", () => {
  it("fresh install per mode", () => {
    expect(planDaemonArgs(null, "local")).toEqual(["--port", "7432"]);
    expect(planDaemonArgs(null, "portless")).toEqual([]);
    expect(planDaemonArgs(null, "tailscale")).toEqual(["--port", "7432"]);
    expect(planDaemonArgs(null, "lan")).toEqual(["--port", "7432", "--host", "0.0.0.0"]);
    expect(planDaemonArgs(null, "webrtc")).toEqual(["--webrtc"]);
  });

  it("keeps an existing fitting config unchanged", () => {
    expect(planDaemonArgs(["--port", "9000"], "tailscale")).toEqual(["--port", "9000"]);
    expect(planDaemonArgs(["--share"], "webrtc")).toEqual(["--share"]);
    expect(planDaemonArgs(["--share", "--port", "9000"], "tailscale")).toEqual([
      "--share",
      "--port",
      "9000",
    ]);
  });

  it("adds a way without dropping the existing one", () => {
    // http daemon → also webrtc: keep HTTP on
    expect(planDaemonArgs(["--port", "9000"], "webrtc")).toEqual([
      "--port",
      "9000",
      "--http",
      "--webrtc",
    ]);
    // webrtc-only daemon → tailscale needs HTTP + a fixed port
    expect(planDaemonArgs(["--webrtc"], "tailscale")).toEqual([
      "--webrtc",
      "--http",
      "--port",
      "7432",
    ]);
  });

  it("lan rebinds a loopback host to 0.0.0.0", () => {
    expect(planDaemonArgs(["--host", "127.0.0.1", "--port", "1"], "lan")).toEqual([
      "--port",
      "1",
      "--host",
      "0.0.0.0",
    ]);
    expect(planDaemonArgs(["--host=0.0.0.0", "--port=1"], "lan")).toEqual([
      "--host=0.0.0.0",
      "--port=1",
    ]);
  });
});

describe("portless vs fixed port", () => {
  it("portless is the mode without --port; local pins one", () => {
    expect(planDaemonArgs(["--port", "9000"], "portless")).toEqual([]);
    expect(planDaemonArgs(["--webrtc"], "portless")).toEqual(["--webrtc", "--http"]);
    expect(planDaemonArgs([], "local")).toEqual(["--port", "7432"]);
    expect(planDaemonArgs([], "portless")).toEqual([]);
  });

  it("installs portless with npm, else bun", () => {
    expect(portlessInstallArgv((b) => b === "npm")).toEqual(["npm", "install", "-g", "portless"]);
    expect(portlessInstallArgv((b) => b === "bun")).toEqual(["bun", "add", "-g", "portless"]);
    expect(portlessInstallArgv(() => false)).toBeNull();
  });
});

describe("pickLanIp", () => {
  const iface = (address: string, internal = false) =>
    ({ address, family: "IPv4", internal, netmask: "", mac: "", cidr: null }) as any;
  it("skips loopback and tailscale CGNAT, returns a private address", () => {
    expect(
      pickLanIp({
        lo: [iface("127.0.0.1", true)],
        ts: [iface("100.64.0.9")],
        eth0: [iface("192.168.1.5")],
      }),
    ).toBe("192.168.1.5");
    expect(pickLanIp({ a: [iface("10.0.0.2")] })).toBe("10.0.0.2");
    expect(pickLanIp({ a: [iface("172.20.1.1")] })).toBe("172.20.1.1");
    expect(pickLanIp({ a: [iface("8.8.8.8")] })).toBeNull();
  });
});

describe("tailscale", () => {
  it("reads the MagicDNS name only when running", () => {
    expect(
      tailscaleDnsName({ BackendState: "Running", Self: { DNSName: "box.tailnet.ts.net." } }),
    ).toBe("box.tailnet.ts.net");
    expect(
      tailscaleDnsName({ BackendState: "Stopped", Self: { DNSName: "box.ts.net." } }),
    ).toBeNull();
    expect(tailscaleDnsName(null)).toBeNull();
  });

  const serve = (handlers: Record<string, string>) => ({
    Web: {
      "box.tailnet.ts.net:443": {
        Handlers: Object.fromEntries(Object.entries(handlers).map(([k, v]) => [k, { Proxy: v }])),
      },
    },
  });
  it("finds the /ay route to our port", () => {
    const dns = "box.tailnet.ts.net";
    expect(findTailscaleRoute(serve({ "/ay": "http://127.0.0.1:7432" }), dns, "/ay", 7432)).toEqual(
      {
        status: "ok",
      },
    );
    expect(
      findTailscaleRoute(serve({ "/ay/": "http://127.0.0.1:7432/" }), dns, "/ay", 7432),
    ).toEqual({
      status: "ok",
    });
    expect(findTailscaleRoute(serve({ "/other": "http://127.0.0.1:1" }), dns, "/ay", 7432)).toEqual(
      {
        status: "missing",
      },
    );
    expect(findTailscaleRoute(null, dns, "/ay", 7432)).toEqual({ status: "missing" });
    // wrong port, or a target path the server wouldn't route
    expect(
      findTailscaleRoute(serve({ "/ay": "http://127.0.0.1:1" }), dns, "/ay", 7432).status,
    ).toBe("conflict");
    expect(
      findTailscaleRoute(serve({ "/ay": "http://127.0.0.1:7432/ay" }), dns, "/ay", 7432).status,
    ).toBe("conflict");
  });
});

describe("tailscale commands", () => {
  it("are exactly what the [y/N] prompt shows", () => {
    expect(tailscaleServeArgv("/ay", 7432)).toEqual([
      "tailscale",
      "serve",
      "--bg",
      "--https=443",
      "--set-path=/ay",
      "http://127.0.0.1:7432",
    ]);
    expect(tailscaleServeOffArgv("/ay")).toEqual([
      "tailscale",
      "serve",
      "--https=443",
      "--set-path=/ay",
      "off",
    ]);
  });
});

describe("share URL round trip", () => {
  it("the console link is what ay connect parses", () => {
    const url = httpShareUrl("https://box.tailnet.ts.net/ay", "tok123");
    expect(url).toBe("https://box.tailnet.ts.net/ay/#k=tok123");
    expect(parseShareUrl(url)).toEqual({ url: "https://box.tailnet.ts.net/ay", token: "tok123" });
    expect(parseShareUrl("http://127.0.0.1:7432/#k=t")).toEqual({
      url: "http://127.0.0.1:7432",
      token: "t",
    });
    expect(parseShareUrl("https://h/ay/index.html#k=t")).toEqual({
      url: "https://h/ay",
      token: "t",
    });
  });

  it("accepts the legacy userinfo form and rejects tokenless URLs", () => {
    expect(parseShareUrl("http://tok@192.168.1.5:7432")).toEqual({
      url: "http://192.168.1.5:7432",
      token: "tok",
    });
    expect(parseShareUrl("https://box.ts.net/ay/")).toBeNull();
    expect(parseShareUrl("alias:kw")).toBeNull();
  });

  it("default alias is the host's short name", () => {
    expect(defaultConnectAlias("https://box.tailnet.ts.net/ay/#k=t")).toBe("box");
    expect(defaultConnectAlias("http://192.168.1.5:7432/#k=t")).toBe("192-168-1-5");
  });

  it("never throws on a malformed URL — resolveRemoteSpec feeds it every spec", () => {
    // A stray percent is not valid percent-encoding: decodeURIComponent threw a
    // URIError here, so `ay ls 'http://100%@host/'` crashed instead of reporting
    // an unusable spec.
    expect(() => parseShareUrl("http://100%@host:7432/")).not.toThrow();
    expect(parseShareUrl("http://100%@host:7432/")).toEqual({
      url: "http://host:7432",
      token: "100%",
    });
    expect(parseShareUrl("http://%@%/")).not.toBeUndefined();
  });
});

describe("ay connect", () => {
  const stderr = () => {
    let out = "";
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((s: unknown) => {
      out += String(s);
      return true;
    });
    return { read: () => out, restore: () => spy.mockRestore() };
  };

  it("explains a scheme-less paste instead of failing on URL parsing", async () => {
    // The alias used to be derived (via `new URL`) BEFORE the link was checked,
    // so this printed a bare "Invalid URL" and the hint below never ran.
    const err = stderr();
    try {
      expect(await cmdConnect(["box.tailnet.ts.net/ay/#k=tok"])).toBe(1);
    } finally {
      err.restore();
    }
    expect(err.read()).toContain("not a share URL");
    expect(err.read()).toContain("the # starts a comment");
  });

  it("rejects an http URL with no token without touching the remote store", async () => {
    const err = stderr();
    try {
      expect(await cmdConnect(["https://box.ts.net/ay/"])).toBe(1);
    } finally {
      err.restore();
    }
    expect(err.read()).toContain("not a share URL");
  });
});

describe("tailscaleUserspace", () => {
  it("is true only when tailscaled reports no tun device", () => {
    expect(tailscaleUserspace({ TUN: false })).toBe(true);
    expect(tailscaleUserspace({ TUN: true })).toBe(false);
    expect(tailscaleUserspace({})).toBe(false);
    expect(tailscaleUserspace(null)).toBe(false);
  });

  it("the note is a warning that names the unverified leg and the checked backend", () => {
    const t = tailscaleUserspaceNote("https://box.example.ts.net/ay", 7432);
    expect(t).toContain("WARNING");
    expect(t).toContain("127.0.0.1:7432 ok");
    expect(t).toContain("userspace networking");
    expect(t).not.toContain("FAILS");
  });
});

// ---------------------------------------------------------------------------
// `ay share` subcommands — synthetic secrets only.
// ---------------------------------------------------------------------------

const VIEW = "ab".repeat(32); // the e1. room secret
const JOIN = "cd".repeat(32); // the j1. join secret
const TOK = "ef".repeat(20); // the serve token
const ROOM = "r000000000000";
const viewLink = `https://agent-yes.com/w/#${ROOM}:e1.${VIEW}`;
const hostLink = `${viewLink}:j1.${JOIN}`;
const SECRETS = [VIEW, JOIN, TOK];
const leaks = (text: string) => SECRETS.filter((x) => text.includes(x));

describe("parseShareArgs", () => {
  const sub = (...rest: string[]) => parseShareArgs(rest).sub;

  it("bare `ay share` is the read-only overview", () => {
    expect(sub()).toEqual({ kind: "overview" });
    expect(sub("--show")).toEqual({ kind: "overview" });
  });

  it("-h/--help wins over everything; `ay share help` is help too", () => {
    expect(sub("--help")).toEqual({ kind: "help" });
    expect(sub("help")).toEqual({ kind: "help" });
    expect(sub("new", "webrtc", "-h")).toEqual({ kind: "help" });
  });

  it("ls, and status as its alias", () => {
    expect(sub("ls")).toEqual({ kind: "ls" });
    expect(sub("status")).toEqual({ kind: "ls" });
    expect(sub("ls", "--json")).toEqual({ kind: "ls" });
    expect(sub("ls", "extra")).toEqual({
      kind: "error",
      message: "unexpected argument 2 (--show prints it)",
    });
  });

  it("rotate takes one of --token, --room, --join; the token by default", () => {
    expect(sub("rotate")).toEqual({ kind: "rotate", target: "token" });
    expect(sub("rotate", "--token")).toEqual({ kind: "rotate", target: "token" });
    expect(sub("rotate", "--room", "-y")).toEqual({ kind: "rotate", target: "room" });
    expect(sub("rotate", "--join", "--join")).toEqual({ kind: "rotate", target: "join" });
    expect(sub("rotate", "--room", "--join")).toEqual({
      kind: "error",
      message: "rotate takes one of --token, --room, --join",
    });
    expect(sub("rotate", "--json")).toEqual({
      kind: "error",
      message: "rotate has no --json output",
    });
    // A mistyped target must not fall back to the token.
    expect(sub("rotate", "--rooms", "-y")).toEqual({
      kind: "error",
      message: "unexpected argument 2 (--show prints it)",
    });
    expect(parseShareArgs(["rotate", "-y", "--port", "7432", "--show"]).sub).toEqual({
      kind: "error",
      message: "unexpected argument '--port'",
    });
    // A stray argument may be a secret: named by position only.
    expect(sub("rotate", "ab".repeat(20))).toEqual({
      kind: "error",
      message: "unexpected argument 2 (--show prints it)",
    });
  });

  it("new <mode> is canonical; a bare mode is its alias", () => {
    expect(sub("new", "webrtc")).toEqual({ kind: "new", mode: "webrtc" });
    expect(sub("tailscale")).toEqual({ kind: "new", mode: "tailscale" });
    // no mode: the TTY picker decides (or a non-TTY error) — never a bare `ay share`
    expect(sub("new")).toEqual({ kind: "new" });
  });

  it("rejects unknown modes, subcommands and stray words, naming them by position", () => {
    // What was typed can be a secret no pattern recognizes (a bare serve
    // token), so it is echoed only with --show.
    expect(sub("new", "carrier-pigeon")).toEqual({
      kind: "error",
      message:
        "unknown mode in argument 2 (--show prints it) — one of local, portless, lan, tailscale, webrtc",
    });
    expect(sub("new", "lan", "x")).toEqual({
      kind: "error",
      message: "unexpected argument 3 (--show prints it)",
    });
    expect(sub("lan", "x")).toEqual({
      kind: "error",
      message: "unexpected argument 2 (--show prints it)",
    });
    expect(sub("frobnicate")).toEqual({
      kind: "error",
      message:
        "unknown subcommand in argument 1 (--show prints it) — one of ls, new <local|portless|lan|tailscale|webrtc>, invite, join, members, edit, rm, rotate",
    });
  });

  it("--show echoes the rejected argument as typed", () => {
    expect(sub("new", "carrier-pigeon", "--show")).toMatchObject({
      message: expect.stringMatching(/^unknown mode 'carrier-pigeon' — /),
    });
    expect(sub("lan", "x", "--show")).toEqual({
      kind: "error",
      message: "unexpected argument 'x'",
    });
    expect(sub("frobnicate", "--show")).toMatchObject({
      message: expect.stringMatching(/^unknown subcommand 'frobnicate' — /),
    });
  });

  it("a bare serve token never reaches an error message without --show", () => {
    for (const argv of [["new", TOK], ["ls", TOK], [TOK], ["lan", TOK]]) {
      const { sub: s } = parseShareArgs(argv);
      expect(leaks((s as { message: string }).message)).toEqual([]);
    }
    expect((parseShareArgs(["new", TOK, "--show"]).sub as { message: string }).message).toContain(
      TOK,
    );
  });

  it("flag values are not taken for positionals", () => {
    expect(sub("--port", "9000", "new", "local")).toEqual({ kind: "new", mode: "local" });
    expect(sub("--path", "ls")).toEqual({ kind: "overview" }); // `ls` is --path's value
  });

  it("reads the options", () => {
    const { opts } = parseShareArgs([
      "new",
      "tailscale",
      "-y",
      "--json",
      "--port",
      "9000",
      "--path",
      "/x/",
    ]);
    expect(opts).toEqual({
      json: true,
      yes: true,
      show: false,
      reveal: false,
      port: "9000",
      mount: "/x",
    });
    expect(parseShareArgs(["--yes"]).opts.yes).toBe(true);
    expect(parseShareArgs([]).opts).toMatchObject({ json: false, yes: false, mount: "/ay" });
    expect(parseShareArgs(["--port=1"]).opts.port).toBe("1");
  });

  it("reveals secrets on a human terminal or with --show, masks them otherwise", () => {
    expect(parseShareArgs(["ls"]).opts.reveal).toBe(false); // default: not a TTY
    expect(parseShareArgs(["ls"], false).opts.reveal).toBe(false);
    expect(parseShareArgs(["ls"], true).opts.reveal).toBe(true);
    expect(parseShareArgs(["ls", "--show"], false).opts).toMatchObject({
      show: true,
      reveal: true,
    });
    expect(parseShareArgs(["ls", "--show=1"], false).opts).toMatchObject({
      show: true,
      reveal: true,
    });
    expect(revealSecrets(false, false)).toBe(false);
    expect(revealSecrets(true, false)).toBe(true);
    expect(revealSecrets(false, true)).toBe(true);
    // Agent shells, CI runners, and dumb PTYs often report stdout.isTTY === true
    // even though stdout is captured into transcripts/logs: keep masked without --show.
    for (const env of [
      { AGENT_YES_PID: "1111" },
      { AGENT_YES_AGENT_ID: "a1b2c3d4" },
      { CLAUDECODE: "1" },
      { CLAUDE_CODE_ENTRYPOINT: "cli" },
      { CODEX_THREAD_ID: "thread-synthetic" },
      { CODEX_SANDBOX: "seatbelt" },
      { CODEX_CI: "1" },
      { ANTIGRAVITY_AGENT: "1" },
      { CURSOR_AGENT: "1" },
      { GEMINI_CLI: "1" },
      { OPENCODE: "1" },
      { CI: "true" },
      { TERM: "dumb" },
    ]) {
      expect(isNonHumanTerminalEnv(env)).toBe(true);
      expect(revealSecrets(false, true, env)).toBe(false);
      expect(revealSecrets(true, true, env)).toBe(true);
      expect(parseShareArgs(["ls"], true, env).opts.reveal).toBe(false);
      expect(parseShareArgs(["ls", "--show"], true, env).opts.reveal).toBe(true);
    }
    expect(isNonHumanTerminalEnv()).toBe(false);
    expect(isNonHumanTerminalEnv({ CI: "   " })).toBe(false);
    expect(isNonHumanTerminalEnv({ TERM: "xterm-256color", CI: "false" })).toBe(false);
    expect(revealSecrets(false, true, { TERM: "xterm-256color", CI: "false" })).toBe(true);
  });
});

describe("secret masking", () => {
  it("masks a share URL unless revealed", () => {
    expect(displayShareUrl(hostLink, true)).toBe(hostLink);
    expect(displayShareUrl(hostLink, false)).toBe(`https://agent-yes.com/w/#${ROOM}:***`);
    expect(displayShareUrl(`http://127.0.0.1:7432/#k=${TOK}`, false)).toBe(
      "http://127.0.0.1:7432/#k=***",
    );
  });

  it("masks every secret a daemon's args can carry, in every spelling", () => {
    const args = [
      "--webrtc",
      hostLink,
      "--join",
      `--share=https://agent-yes.com/room/#room=${ROOM}&s=e1.${VIEW}&j=j1.${JOIN}`,
      `--webrtc=webrtc://${ROOM}:e1.${VIEW}:j1.${JOIN}@s.example.com`,
      "--token",
      TOK,
      `--token=${TOK}`,
      "--port",
      "7432",
    ];
    const shown = displayServeArgs(args, false);
    expect(leaks(shown.join(" "))).toEqual([]);
    expect(shown).toEqual([
      "--webrtc",
      `https://agent-yes.com/w/#${ROOM}:***`,
      "--join",
      `--share=https://agent-yes.com/room/#room=${ROOM}&s=***&j=***`,
      `--webrtc=webrtc://${ROOM}:***@s.example.com`,
      "--token",
      "***",
      "--token=***",
      "--port",
      "7432",
    ]);
    expect(displayServeArgs(args, true)).toBe(args);
    // a trailing --token with no value has nothing to mask
    expect(displayServeArgs(["--token"], false)).toEqual(["--token"]);
  });
});

describe("webrtc role and room source", () => {
  it("member with --join, owner otherwise, null without webrtc", () => {
    expect(webrtcRole(null)).toBeNull();
    expect(webrtcRole(["--port", "7432"])).toBeNull();
    expect(webrtcRole(["--webrtc"])).toBe("owner");
    expect(webrtcRole(["--share"])).toBe("owner");
    expect(webrtcRole(["--webrtc", viewLink])).toBe("owner");
    expect(webrtcRole(["--webrtc", hostLink, "--join"])).toBe("member");
    expect(webrtcRole([`--webrtc=${hostLink}`, "--join"])).toBe("member");
  });

  it("a member without a link reads its room from its own env", () => {
    expect(daemonRoomSource(["--webrtc", hostLink, "--join"])).toBe("args");
    expect(daemonRoomSource(["--webrtc", "--join"])).toBe("env");
    expect(daemonRoomSource(["--webrtc"])).toBe("file");
  });
});

describe("buildShareReport", () => {
  const facts = (over: Partial<ShareFacts> = {}, daemon: Partial<ShareFacts["daemon"]> = {}) =>
    ({
      runtime: "ts",
      lanIp: "192.168.1.5",
      webrtcLink: null,
      foregroundWebrtc: false,
      tailscale: { kind: "not-installed" },
      mount: "/ay",
      ...over,
      daemon: {
        args: ["--port", "7432"],
        port: 7432,
        httpUp: true,
        running: true,
        token: TOK,
        consoleUrl: null,
        ...daemon,
      },
    }) as ShareFacts;
  const row = (r: ReturnType<typeof buildShareReport>, p: string) =>
    r.shares.find((s) => s.protocol === p)!;

  it("no daemon: everything off, not ok", () => {
    const r = buildShareReport(
      facts({}, { args: null, port: null, httpUp: false, running: false }),
      false,
    );
    expect(r.daemon).toEqual({
      installed: false,
      running: false,
      args: null,
      port: null,
      http: "off",
    });
    expect(r.shares.map((s) => s.state)).toEqual(["off", "off", "off", "unavailable", "off"]);
    expect(row(r, "tailscale").note).toBe("not installed");
    expect(r.ok).toBe(false);
    expect(r.masked).toBe(false); // nothing to mask
  });

  it("a fixed-port HTTP daemon is shared locally; the token is masked unless revealed", () => {
    const r = buildShareReport(facts(), false);
    expect(r.daemon.http).toBe("up");
    expect(row(r, "local")).toEqual({
      protocol: "local",
      state: "on",
      url: "http://127.0.0.1:7432/#k=***",
    });
    expect(row(r, "lan").state).toBe("off");
    expect(row(r, "portless").state).toBe("off");
    expect(r.ok).toBe(true);
    const shown = buildShareReport(facts(), true);
    expect(row(shown, "local").url).toBe(`http://127.0.0.1:7432/#k=${TOK}`);
    expect(shown.masked).toBe(false);
    expect(r.masked).toBe(true);
  });

  it("HTTP next to --webrtc: ayrs serves it on --port, TypeScript only with --http", () => {
    const args = ["--webrtc", "--port", "7432"];
    const http = (runtime: "ts" | "rust", httpUp: boolean) =>
      buildShareReport(facts({ runtime }, { args, httpUp }), false).daemon.http;
    expect(http("rust", true)).toBe("up");
    expect(http("rust", false)).toBe("down"); // configured, not answering
    expect(http("ts", false)).toBe("off");
    expect(http("ts", true)).toBe("up"); // whatever answers is on
    const rust = buildShareReport(facts({ runtime: "rust" }, { args }), false);
    expect(row(rust, "local")).toMatchObject({ state: "on", url: "http://127.0.0.1:7432/#k=***" });
  });

  it("a daemon that does not answer is down, and not ok", () => {
    const r = buildShareReport(facts({}, { httpUp: false }), false);
    expect(r.daemon.http).toBe("down");
    expect(row(r, "local").state).toBe("down");
    expect(r.ok).toBe(false);
  });

  it("without a serve token the URL carries none", () => {
    const r = buildShareReport(facts({}, { token: "" }), true);
    expect(row(r, "local").url).toBe("http://127.0.0.1:7432");
  });

  it("lan: on when the daemon binds a non-loopback host", () => {
    const any = facts({}, { args: ["--port", "7432", "--host", "0.0.0.0"] });
    expect(row(buildShareReport(any, true), "lan")).toEqual({
      protocol: "lan",
      state: "on",
      url: `http://192.168.1.5:7432/#k=${TOK}`,
    });
    expect(row(buildShareReport({ ...any, lanIp: null }, true), "lan")).toEqual({
      protocol: "lan",
      state: "on",
      url: null,
      note: "binds 0.0.0.0, but no private LAN address found",
    });
    const pinned = facts({}, { args: ["--port", "7432", "--host", "192.0.2.7"] });
    expect(row(buildShareReport(pinned, true), "lan").url).toBe(`http://192.0.2.7:7432/#k=${TOK}`);
    const loop = facts({}, { args: ["--port", "7432", "--host", "127.0.0.1"] });
    expect(row(buildShareReport(loop, true), "lan").state).toBe("off");
  });

  it("portless: HTTP without --port", () => {
    const url = `https://agent-yes.localhost/#k=${TOK}`;
    const r = buildShareReport(facts({}, { args: [], port: 4100, consoleUrl: url }), false);
    expect(row(r, "portless")).toEqual({
      protocol: "portless",
      state: "on",
      url: "https://agent-yes.localhost/#k=***",
    });
    expect(row(r, "local").state).toBe("off");
    const unknown = buildShareReport(facts({}, { args: [], port: null, consoleUrl: null }), false);
    expect(row(unknown, "portless").url).toBeNull();
  });

  it("tailscale: unavailable, no route, conflicting route, healthy, failing, unchecked", () => {
    const ts = (tailscale: ShareFacts["tailscale"]) =>
      row(buildShareReport(facts({ tailscale }), false), "tailscale");
    expect(ts({ kind: "not-running" })).toMatchObject({
      state: "unavailable",
      note: "not running",
    });
    const up = { kind: "up" as const, dns: "alpha.example.ts.net" };
    expect(ts({ ...up, route: { status: "missing" }, health: null })).toEqual({
      protocol: "tailscale",
      state: "off",
      url: null,
      note: "no /ay route",
    });
    expect(
      ts({ ...up, route: { status: "conflict", proxy: "http://127.0.0.1:1" }, health: null }),
    ).toMatchObject({ state: "off", note: "/ay → http://127.0.0.1:1 (not ay)" });
    expect(ts({ ...up, route: { status: "ok" }, health: { ok: true, text: "fine" } })).toEqual({
      protocol: "tailscale",
      state: "on",
      url: "https://alpha.example.ts.net/ay/#k=***",
      note: "fine",
    });
    const failing = buildShareReport(
      facts({ tailscale: { ...up, route: { status: "ok" }, health: { ok: false, text: "bad" } } }),
      false,
    );
    expect(row(failing, "tailscale")).toMatchObject({ state: "failing", note: "bad" });
    expect(failing.ok).toBe(false); // a checked route that fails fails `status`
    expect(ts({ ...up, route: { status: "ok" }, health: null })).toMatchObject({
      state: "on",
      note: "not checked: this host has no serve token yet",
    });
  });

  it("webrtc owner: room id, role and a masked link", () => {
    const owner = facts(
      { webrtcLink: viewLink },
      { args: ["--webrtc"], port: null, httpUp: false },
    );
    const r = buildShareReport(owner, false);
    expect(r.daemon.http).toBe("off");
    expect(row(r, "webrtc")).toEqual({
      protocol: "webrtc",
      state: "on",
      url: `https://agent-yes.com/w/#${ROOM}:***`,
      role: "owner",
      room: ROOM,
    });
    expect(r.ok).toBe(true);
    const stopped = buildShareReport(
      { ...owner, daemon: { ...owner.daemon, running: false } },
      false,
    );
    expect(row(stopped, "webrtc").state).toBe("down");
    expect(stopped.ok).toBe(false);
    const unminted = buildShareReport({ ...owner, webrtcLink: null }, false);
    expect(row(unminted, "webrtc")).toMatchObject({
      url: null,
      room: null,
      note: "room not minted yet — `ay share new webrtc` mints it",
    });
  });

  it("webrtc member: role member, and the join secret never shows", () => {
    const member = facts(
      { webrtcLink: viewLink },
      { args: ["--http", "--port", "7432", "--webrtc", hostLink, "--join"] },
    );
    const r = buildShareReport(member, false);
    expect(row(r, "webrtc")).toMatchObject({ state: "on", role: "member", room: ROOM });
    expect(leaks(JSON.stringify(r))).toEqual([]);
    expect(leaks(formatShareReport(r))).toEqual([]);
  });

  it("a member whose room is in its own env: no link, and not the room file's", () => {
    const r = buildShareReport(
      facts({ webrtcLink: viewLink }, { args: ["--webrtc", "--join"], httpUp: false }),
      true,
    );
    expect(row(r, "webrtc")).toEqual({
      protocol: "webrtc",
      state: "on",
      url: null,
      role: "member",
      room: null,
      note: "room from the daemon's own AY_ROOM_URL / AY_ROOM env",
    });
    expect(formatShareReport(r)).toContain(
      "webrtc:    on  (member; room from the daemon's own AY_ROOM_URL / AY_ROOM env)\n",
    );
  });

  it("a foreground `ayrs serve --webrtc` counts when no daemon is installed", () => {
    const r = buildShareReport(
      facts(
        { webrtcLink: viewLink, foregroundWebrtc: true },
        { args: null, port: null, httpUp: false, running: false },
      ),
      false,
    );
    expect(row(r, "webrtc")).toMatchObject({
      state: "on",
      role: "owner",
      room: ROOM,
      note: "foreground `ayrs serve`, not the daemon",
    });
    expect(r.ok).toBe(true);
  });

  it("webrtc-only native rust daemon: running with real args, http off, no phantom port", () => {
    const r = buildShareReport(
      facts(
        { runtime: "rust", webrtcLink: viewLink },
        {
          args: ["--webrtc", "--sighost", "s.agent-yes.com"],
          port: null,
          httpUp: false,
          running: true,
        },
      ),
      false,
    );
    expect(r.daemon).toEqual({
      installed: true,
      running: true,
      args: ["--webrtc", "--sighost", "s.agent-yes.com"],
      port: null,
      http: "off",
    });
    expect(row(r, "local")).toEqual({ protocol: "local", state: "off", url: null });
    expect(row(r, "webrtc")).toEqual({
      protocol: "webrtc",
      state: "on",
      url: `https://agent-yes.com/w/#${ROOM}:***`,
      role: "owner",
      room: ROOM,
    });
    expect(r.ok).toBe(true);
    expect(r.masked).toBe(true);
    const text = formatShareReport(r);
    expect(text).toContain("daemon:    ay serve --webrtc --sighost s.agent-yes.com — running\n");
    expect(text).toContain("http:      off\n");
    expect(text).not.toContain("7432");
    expect(leaks(text)).toEqual([]);
  });

  it("an unparseable link still lists, without a room id", () => {
    const r = buildShareReport(
      facts({ webrtcLink: "not-a-link" }, { args: ["--webrtc"], httpUp: false }),
      true,
    );
    expect(row(r, "webrtc")).toMatchObject({ url: "not-a-link", room: null });
  });
});

describe("formatShareReport", () => {
  const base: ShareFacts = {
    daemon: {
      args: ["--http", "--port", "7432", "--webrtc", hostLink, "--join"],
      port: 7432,
      httpUp: true,
      running: true,
      token: TOK,
      consoleUrl: null,
    },
    runtime: "ts",
    lanIp: null,
    webrtcLink: viewLink,
    foregroundWebrtc: false,
    tailscale: { kind: "not-installed" },
    mount: "/ay",
  };

  it("masked: one line per item, a hint, and no secret anywhere", () => {
    const text = formatShareReport(buildShareReport(base, false));
    expect(text).toBe(
      `daemon:    ay serve --http --port 7432 --webrtc https://agent-yes.com/w/#${ROOM}:*** --join — running\n` +
        `http:      up on 127.0.0.1:7432\n` +
        `local:     on  http://127.0.0.1:7432/#k=***\n` +
        `lan:       off\n` +
        `portless:  off\n` +
        `tailscale: unavailable  (not installed)\n` +
        `webrtc:    on  https://agent-yes.com/w/#${ROOM}:***  (member of room ${ROOM})\n` +
        `\nsecrets are masked — add --show to print them\n`,
    );
    expect(leaks(text)).toEqual([]);
  });

  it("--show: full links, full args, no hint", () => {
    const text = formatShareReport(buildShareReport(base, true, true));
    expect(text).toContain(`local:     on  http://127.0.0.1:7432/#k=${TOK}\n`);
    expect(text).toContain(hostLink);
    expect(text).not.toContain("masked");
  });

  it("on a terminal: full share links, but a member's join secret stays masked", () => {
    const r = buildShareReport(base, true, false);
    const text = formatShareReport(r);
    expect(text).toContain(`webrtc:    on  ${viewLink}  (member of room ${ROOM})\n`);
    expect(text).not.toContain(JOIN);
    expect(text).toContain(`--webrtc https://agent-yes.com/w/#${ROOM}:*** --join`);
    expect(r.masked).toBe(true);
    expect(text).toContain("add --show");
  });

  it("a masked --token in the args alone still gets the hint", () => {
    const r = buildShareReport(
      {
        ...base,
        webrtcLink: null,
        daemon: { ...base.daemon, args: ["--token", TOK], httpUp: false, port: null },
      },
      false,
    );
    const text = formatShareReport(r);
    expect(text).toContain("daemon:    ay serve --token *** — running\n");
    expect(text).toContain("http:      DOWN (port unknown)\n");
    expect(text).toContain("add --show");
  });

  it("nothing shared: says how to start", () => {
    const text = formatShareReport(
      buildShareReport(
        {
          ...base,
          webrtcLink: null,
          daemon: { ...base.daemon, args: null, port: null, httpUp: false, running: false },
        },
        false,
      ),
    );
    expect(text).toContain("daemon:    not installed\n");
    expect(text).toContain("http:      off\n");
    expect(text).toContain(
      "nothing is shared — start with: ay share new <local|portless|lan|tailscale|webrtc>",
    );
    expect(text).not.toContain("--show");
  });

  it("a stopped daemon on portless defaults", () => {
    const text = formatShareReport(
      buildShareReport(
        {
          ...base,
          webrtcLink: null,
          daemon: { ...base.daemon, args: [], running: false, httpUp: false, port: 4100 },
        },
        false,
      ),
    );
    expect(text).toContain("daemon:    ay serve (defaults: portless) — stopped\n");
    expect(text).toContain("http:      DOWN (127.0.0.1:4100)\n");
    expect(text).toContain("portless:  down\n");
  });
});

describe("ay share new output", () => {
  const url = `http://127.0.0.1:7432/#k=${TOK}`;

  it("revealed: the URL and how to use it", () => {
    const text = formatShareNew("local", url, true);
    expect(text).toContain(`  ${url}\n`);
    expect(text).toContain(`ay connect '${url}'`);
    expect(text).not.toContain("plain HTTP");
  });

  it("masked: no secret, and how to print it", () => {
    const text = formatShareNew("local", url, false);
    expect(leaks(text)).toEqual([]);
    expect(text).toContain("http://127.0.0.1:7432/#k=***");
    expect(text).toContain("ay share new local --show");
  });

  it("lan warns about plain HTTP either way", () => {
    expect(formatShareNew("lan", url, true)).toContain("plain HTTP");
    expect(formatShareNew("lan", url, false)).toContain("plain HTTP");
  });

  it("--json: url masked with masked:true, or in full", () => {
    expect(JSON.parse(shareNewJson("webrtc", viewLink, false))).toEqual({
      mode: "webrtc",
      url: `https://agent-yes.com/w/#${ROOM}:***`,
      masked: true,
    });
    expect(JSON.parse(shareNewJson("webrtc", viewLink, true))).toEqual({
      mode: "webrtc",
      url: viewLink,
      masked: false,
    });
  });
});

describe("maskSecretText", () => {
  it("masks links, bare room secrets and k= tokens; leaves the rest", () => {
    expect(maskSecretText(`see ${hostLink} now`)).toBe(
      `see https://agent-yes.com/w/#${ROOM}:*** now`,
    );
    expect(maskSecretText(`${ROOM}:e1.${VIEW}:j1.${JOIN}`)).toBe(`${ROOM}:e1.***:j1.***`);
    expect(maskSecretText(`box/ay/#k=${TOK}&x=1`)).toBe("box/ay/#k=***&x=1");
    expect(maskSecretText(`http://${TOK}@127.0.0.1:8000`)).toBe("http://***@127.0.0.1:8000");
    expect(maskSecretText("frobnicate")).toBe("frobnicate");
  });

  it("parse errors echo arguments masked, unless --show", () => {
    for (const argv of [
      ["ls", hostLink],
      ["new", hostLink],
      ["new", "lan", hostLink],
      ["lan", hostLink],
      [hostLink],
    ]) {
      const { sub } = parseShareArgs(argv);
      expect(sub.kind).toBe("error");
      expect(leaks((sub as { message: string }).message)).toEqual([]);
    }
    const shown = parseShareArgs(["ls", hostLink, "--show"]).sub as { message: string };
    expect(shown.message).toContain(hostLink);
  });

  it("a conflicting tailscale route's credential is masked in notes, and counts as masked", () => {
    const facts: ShareFacts = {
      daemon: {
        args: ["--port", "7432"],
        port: 7432,
        httpUp: true,
        running: true,
        token: "",
        consoleUrl: null,
      },
      runtime: "ts",
      lanIp: null,
      webrtcLink: null,
      foregroundWebrtc: false,
      tailscale: {
        kind: "up",
        dns: "alpha.example.ts.net",
        route: { status: "conflict", proxy: `http://${TOK}@127.0.0.1:8000` },
        health: null,
      },
      mount: "/ay",
    };
    const r = buildShareReport(facts, true, false);
    const ts = r.shares.find((s) => s.protocol === "tailscale")!;
    expect(ts.note).toBe("/ay → http://***@127.0.0.1:8000 (not ay)");
    expect(r.masked).toBe(true);
    expect(leaks(JSON.stringify(r) + formatShareReport(r))).toEqual([]);
    expect(formatShareReport(r)).toContain("add --show");
    const shown = buildShareReport(facts, true, true);
    expect(shown.shares.find((s) => s.protocol === "tailscale")!.note).toContain(TOK);
    // a health text is masked the same way, and shown with --show
    const failing: ShareFacts = {
      ...facts,
      tailscale: {
        kind: "up",
        dns: "alpha.example.ts.net",
        route: { status: "ok" },
        health: { ok: false, text: `fetch http://${TOK}@x failed` },
      },
    };
    expect(leaks(JSON.stringify(buildShareReport(failing, true, false)))).toEqual([]);
    const note = buildShareReport(failing, true, true).shares.find(
      (s) => s.protocol === "tailscale",
    )!.note;
    expect(note).toBe(`fetch http://${TOK}@x failed`);
  });
});

describe("parseShareArgs: invite and join", () => {
  const sub = (...rest: string[]) => parseShareArgs(rest).sub;

  it("invite writes the view link unless --member", () => {
    expect(sub("invite")).toEqual({ kind: "invite", role: "viewer" });
    expect(sub("invite", "--viewer")).toEqual({ kind: "invite", role: "viewer" });
    expect(sub("invite", "--member", "--out", "/tmp/x.txt")).toEqual({
      kind: "invite",
      role: "member",
      out: "/tmp/x.txt",
    });
    expect(sub("invite", "--member", "--viewer")).toEqual({
      kind: "error",
      message: "pick one of --member, --viewer",
    });
    expect(sub("invite", "bob")).toEqual({
      kind: "error",
      message: "unexpected argument 2 (--show prints it)",
    });
    expect(sub("invite", "--member", "--name", "beta")).toEqual({
      kind: "invite",
      role: "member",
      name: "beta",
    });
    expect(sub("invite", "--name", "beta")).toEqual({
      kind: "error",
      message: "--name names a member: use it with --member",
    });
  });

  it("join takes a link or file, a name, a port and an alias (default fleet)", () => {
    expect(sub("join", hostLink)).toEqual({ kind: "join", link: hostLink, alias: "fleet" });
    expect(sub("join", "./inv.txt", "--name", "beta", "--alias", "lab", "--port", "9000")).toEqual({
      kind: "join",
      link: "./inv.txt",
      name: "beta",
      alias: "lab",
    });
    expect(sub("join")).toMatchObject({
      kind: "error",
      message: expect.stringContaining("member link"),
    });
    expect(sub("join", "a", "b")).toEqual({
      kind: "error",
      message: "unexpected argument 3 (--show prints it)",
    });
    expect(sub("join", "a", "--port", "x")).toEqual({
      kind: "error",
      message: "--port needs a port number (1-65535)",
    });
    expect(sub("join", "a", "--port", "x", "--show")).toEqual({
      kind: "error",
      message: "--port needs a port number (1-65535), not 'x'",
    });
    expect((sub("join", "a", "--port", "70000") as { message: string }).message).toMatch(
      /^--port needs a port number/,
    );
  });
});

describe("invite / join helpers", () => {
  it("the view link is the member link without its join part, in every spelling", () => {
    const cases: [string, string][] = [
      [hostLink, viewLink],
      [`${hostLink}@s.example.com`, `${viewLink}@s.example.com`],
      [
        `https://agent-yes.com/room/#room=${ROOM}&s=e1.${VIEW}&j=j1.${JOIN}&sig=s.example.com`,
        `https://agent-yes.com/room/#room=${ROOM}&s=e1.${VIEW}&sig=s.example.com`,
      ],
      [
        `https://agent-yes.com/room/#?j=j1.${JOIN}&room=${ROOM}&s=e1.${VIEW}`,
        `https://agent-yes.com/room/#?room=${ROOM}&s=e1.${VIEW}`,
      ],
      [
        `webrtc://${ROOM}:e1.${VIEW}:j1.${JOIN}@s.example.com`,
        `webrtc://${ROOM}:e1.${VIEW}@s.example.com`,
      ],
      [viewLink, viewLink],
    ];
    for (const [member, view] of cases) {
      expect(viewLinkOf(member)).toBe(view);
      expect(hasJoinSecret(viewLinkOf(member))).toBe(false);
      expect(parseWebrtcLink(viewLinkOf(member))).toEqual(parseWebrtcLink(member));
    }
  });

  it("reads an invite file: the member JSON, or a plain link", () => {
    expect(inviteFromText(memberInviteJson(hostLink, "beta"))).toEqual({
      link: hostLink,
      name: "beta",
    });
    expect(inviteFromText(memberInviteJson(hostLink))).toEqual({ link: hostLink });
    expect(inviteFromText(`{"version":1,"roomUrl":"${hostLink}","memberName":""}`)).toEqual({
      link: hostLink,
    });
    expect(inviteFromText(`{"version":2,"roomUrl":"${hostLink}"}`)).toBeNull();
    // the name goes into a shown command and AY_NAME: no control characters
    expect(inviteFromText(memberInviteJson(hostLink, "be\nta"))).toBeNull();
    expect(inviteFromText(memberInviteJson(hostLink, "be\u001b[2Jta"))).toBeNull();
    expect(inviteFromText(`{"version":1,"roomUrl":"${hostLink}","memberName":7}`)).toBeNull();
    expect(inviteFromText(`{"version":1}`)).toBeNull();
    expect(inviteFromText(`{not json`)).toBeNull();
    expect(inviteFromText(`${hostLink}\n`)).toEqual({ link: hostLink });
    expect(inviteFromText(`\n  AY_ROOM=${hostLink}\n`)).toEqual({ link: hostLink });
    expect(inviteFromText(`export AY_ROOM="${hostLink}"`)).toEqual({ link: hostLink });
    expect(inviteFromText(`AY_ROOM='${hostLink}'\r\nAY_JOIN_SECRET=x`)).toEqual({ link: hostLink });
    // `join-secret --new`'s AY_ROOM_URL carries no join secret: not a member link
    expect(inviteFromText(`AY_ROOM_URL=${hostLink}`)?.link).not.toBe(hostLink);
    expect(inviteFromText("\n \n")).toBeNull();
  });

  it("writes the member invite as the room-file JSON", () => {
    expect(JSON.parse(memberInviteJson(hostLink, "beta"))).toEqual({
      version: 1,
      roomUrl: hostLink,
      memberName: "beta",
    });
    expect(JSON.parse(memberInviteJson(hostLink))).toEqual({ version: 1, roomUrl: hostLink });
  });

  it("finds the host link in `ayrs serve join-secret` output", () => {
    expect(linkFromJoinSecretOutput(`AY_ROOM=${hostLink}\n`)).toBe(hostLink);
    expect(linkFromJoinSecretOutput("nothing here\n")).toBeNull();
  });

  it("masks every link inside free text (an error from ayrs)", () => {
    const text = maskSecretText(`bad room ${hostLink} and webrtc://${ROOM}:e1.${VIEW}@h end`);
    expect(leaks(text)).toEqual([]);
    expect(text).toBe(
      `bad room https://agent-yes.com/w/#${ROOM}:*** and webrtc://${ROOM}:***@h end`,
    );
  });

  it("where a member link comes from, by role", () => {
    expect(memberLinkSource(null)).toMatchObject({ kind: "error" });
    expect(memberLinkSource(["--port", "7432"])).toMatchObject({
      kind: "error",
      message: expect.stringContaining("ay share new webrtc"),
    });
    // a member reuses the host link it joined with — never mints for a room it doesn't own
    expect(memberLinkSource(["--webrtc", hostLink, "--join"])).toEqual({
      kind: "args",
      link: hostLink,
    });
    expect(memberLinkSource([`--webrtc=${hostLink}`, "--join"])).toEqual({
      kind: "args",
      link: hostLink,
    });
    expect(memberLinkSource(["--webrtc", viewLink, "--join"])).toMatchObject({
      kind: "error",
      message: expect.stringContaining("AY_JOIN_SECRET"),
    });
    expect(memberLinkSource(["--webrtc", "--join"])).toMatchObject({ kind: "error" });
    expect(memberLinkSource(["--webrtc"])).toEqual({ kind: "mint" });
    // an owner given a host link presents that secret: reuse it, never mint another
    expect(memberLinkSource(["--webrtc", hostLink])).toEqual({ kind: "args", link: hostLink });
    expect(memberLinkSource(["--share", viewLink])).toEqual({ kind: "mint", roomLink: viewLink });
  });

  it("refuses to join with anything but a member link, never echoing the input", () => {
    expect(joinLinkProblem(hostLink)).toBeNull();
    expect(joinLinkProblem(viewLink)).toContain("that is a view link");
    expect(joinLinkProblem(viewLink, "/h/inv.txt")).toContain("/h/inv.txt holds a view link");
    // a file holding a bare token: name the file, not its content
    const fromFile = joinLinkProblem(TOK, "/h/token.txt")!;
    expect(fromFile).toMatch(/^\/h\/token\.txt holds no room link — /);
    expect(leaks(fromFile)).toEqual([]);
    const arg = joinLinkProblem(`http://127.0.0.1:7432/#k=${TOK}`)!;
    expect(arg).toMatch(/^not a room link \(--show prints what was given\)/);
    expect(leaks(arg)).toEqual([]);
    expect(joinLinkProblem(TOK, undefined, true)).toContain(`'${TOK}'`);
  });

  it("plans the install and the connect, and shows them masked unless --show", () => {
    const plan = planJoin(hostLink, 7432, "fleet", "beta");
    expect(plan).toEqual({
      name: "beta",
      install: ["--webrtc", hostLink, "--join", "--port", "7432"],
      viewLink,
      alias: "fleet",
    });
    const masked = joinCommands(plan, false);
    expect(masked).toEqual([
      [
        "AY_NAME=beta",
        "ay",
        "serve",
        "install",
        "--webrtc",
        `https://agent-yes.com/w/#${ROOM}:***`,
        "--join",
        "--port",
        "7432",
      ],
      ["ay", "connect", `https://agent-yes.com/w/#${ROOM}:***`, "fleet"],
    ]);
    expect(leaks(JSON.stringify(masked))).toEqual([]);
    const shown = joinCommands(planJoin(hostLink, 9000, "lab"), true);
    expect(shown[0]).toEqual([
      "ay",
      "serve",
      "install",
      "--webrtc",
      hostLink,
      "--join",
      "--port",
      "9000",
    ]);
    expect(shown[1]).toEqual(["ay", "connect", viewLink, "lab"]);
  });

  it("invite paths and messages", () => {
    expect(defaultInvitePath("/h", "member")).toBe(path.join("/h", "share-invite-member.json"));
    expect(defaultInvitePath("/h", "viewer")).toBe(path.join("/h", "share-invite-viewer.txt"));
    expect(firstMintWhy(ROOM)).toContain(`room ${ROOM} has no join secret yet`);
    expect(firstMintWhy(ROOM)).toContain("rejected until they re-join with the new invite");
    expect(firstMintWhy(null)).toMatch(/^room has no join secret yet/);
    expect(joinSecretFile("/h", ROOM)).toBe(path.join("/h", `.share-join-${ROOM}`));
    // POSIX wording ("mode 0600"); Windows says "a private file", tested below.
    const v = inviteMessage("viewer", ROOM, "/h/v.txt", false, "linux");
    expect(v).toContain(`wrote the view link for room ${ROOM} to /h/v.txt (mode 0600)`);
    expect(v).toContain(`ay connect "$(cat /h/v.txt)" <alias>`);
    const m = inviteMessage("member", ROOM, "/h/m.txt", true, "linux");
    expect(m).toContain("minted the room's join secret");
    expect(m).toContain("ay share join /h/m.txt --name <name>");
    expect(inviteMessage("member", null, "/h/m.txt", false, "linux")).toBe(
      `wrote the member invite to /h/m.txt (mode 0600).\n` +
        `It lets a machine HOST in this room, so hand it over privately. On that machine:\n` +
        `  ay share join /h/m.txt --name <name>\n`,
    );
  });
});

describe("review hardening (#632)", () => {
  it("a value flag needs its value, once", () => {
    expect(valueFlagProblem(["join", "x", "--port"])).toBe("--port needs a value");
    expect(valueFlagProblem(["invite", "--out", "--member"])).toBe("--out needs a value");
    expect(valueFlagProblem(["join", "x", "--alias", "-x"])).toBe("--alias needs a value");
    expect(valueFlagProblem(["join", "x", "--port", "1", "--port=2"])).toBe(
      "--port given more than once",
    );
    expect(valueFlagProblem(["join", "x", "--name", "", "--port", "1"])).toBeNull();
    expect(valueFlagProblem(["invite", "--out", "-"])).toBeNull(); // "-" is a value...
    expect(parseShareArgs(["invite", "--out", "-"]).sub).toEqual({
      kind: "error",
      message: "--out needs a file; --show prints the link to stdout instead",
    }); // ...but not a file to write
    for (const link of [
      hostLink,
      `webrtc://${ROOM}:e1.${VIEW}@s.example.com`,
      `http://127.0.0.1:7432/#k=${TOK}`,
    ])
      expect(parseShareArgs(["invite", "--out", link]).sub).toEqual({
        kind: "error",
        message: "--out takes a file path, not a link",
      });
    expect(parseShareArgs(["join", "x", "--port"]).sub).toEqual({
      kind: "error",
      message: "--port needs a value",
    });
  });

  it("member names: plain characters only", () => {
    for (const ok of ["beta", "build-01", "a.b@c_d", "two words"])
      expect(isMemberName(ok)).toBe(true);
    for (const bad of ["", "a;id|sh", "x".repeat(65), "tab\there", "$(id)", "é"])
      expect(isMemberName(bad)).toBe(false);
    expect(
      (parseShareArgs(["invite", "--member", "--name", "a;id|sh"]).sub as any).message,
    ).toMatch(/^--name takes letters/);
    expect((parseShareArgs(["join", "x", "--name", "$(id)"]).sub as any).message).toMatch(
      /^--name takes letters/,
    );
    expect(inviteFromText(memberInviteJson(hostLink, "a;id|sh"))).toBeNull();
  });

  it("shellQuote: anything not plainly safe is single-quoted; NAME= stays an assignment", () => {
    expect(shellQuote(["ay", "serve", "install", "--port", "7432"])).toBe(
      "ay serve install --port 7432",
    );
    expect(shellQuote(["AY_NAME=two words", "ay", `--webrtc`, `https://h/w/#${ROOM}:***`])).toBe(
      `AY_NAME='two words' ay --webrtc 'https://h/w/#${ROOM}:***'`,
    );
    expect(shellQuote(["a;id|sh", "it's", "AY_X="])).toBe(`'a;id|sh' 'it'\\''s' AY_X=`);
  });

  it("a private file is described for the platform", () => {
    expect(privateFileNote("linux")).toBe("(mode 0600)");
    expect(privateFileNote("win32")).toBe("(a private file)");
    expect(privateFileNote()).toBe(privateFileNote(process.platform));
    expect(inviteMessage("viewer", ROOM, "C:\\x\\v.txt", false, "win32")).toContain(
      "(a private file)",
    );
  });

  it("--out: refuse a directory, a special file, or someone else's file (unless -y)", () => {
    expect(outTargetProblem("/h/x", { kind: "missing" }, false)).toBeNull();
    expect(outTargetProblem("/h/x", { kind: "symlink" }, false)).toBeNull();
    expect(outTargetProblem("/h/x", { kind: "dir" }, true)).toBe("/h/x is a directory");
    expect(outTargetProblem("/h/x", { kind: "other" }, true)).toBe("/h/x is not a regular file");
    expect(outTargetProblem("/h/x", { kind: "file", content: "notes\n" }, false)).toMatch(
      /exists and is not an `ay share invite` file — -y replaces it/,
    );
    expect(outTargetProblem("/h/x", { kind: "file", content: "notes\n" }, true)).toBeNull();
    expect(outTargetProblem("/h/x", { kind: "file", content: viewLink }, false)).toBeNull();
    expect(
      outTargetProblem("/h/x", { kind: "file", content: memberInviteJson(hostLink) }, false),
    ).toBeNull();
  });

  it("a join argument that reads as a path may be named; a token may not", () => {
    expect(looksLikePath("./inv.json")).toBe(true);
    expect(looksLikePath("inv.json")).toBe(true);
    expect(looksLikePath("C:\\x\\inv")).toBe(true);
    expect(looksLikePath(TOK)).toBe(false);
  });

  it("a member link must be encrypted, with a well-formed join secret", () => {
    expect(joinLinkProblem(hostLink)).toBeNull();
    const short = `https://agent-yes.com/w/#${ROOM}:e1.${VIEW}:j1.abc`;
    expect(joinLinkProblem(short)).toMatch(/malformed member link/);
    expect(joinLinkProblem(`https://agent-yes.com/w/#${ROOM}:${VIEW}:j1.${JOIN}`)).toMatch(
      /malformed member link/,
    );
    expect(joinLinkProblem(short, "/h/inv.json")).toMatch(/^\/h\/inv\.json holds a malformed/);
    expect(leaks(joinLinkProblem(short)!)).toEqual([]);
  });
});

describe("parseShareArgs: edit, rm, members", () => {
  const sub = (...rest: string[]) => parseShareArgs(rest).sub;

  it("edit takes each option; empty clears; repeated --ice-public-ip adds up", () => {
    expect(sub("edit", "--port", "9000")).toEqual({ kind: "edit", edits: { port: "9000" } });
    expect(
      sub("edit", "--ice-public-ip", "192.0.2.10", "--ice-public-ip", "auto,2001:db8::1"),
    ).toEqual({ kind: "edit", edits: { icePublicIps: ["192.0.2.10", "auto", "2001:db8::1"] } });
    expect(sub("edit", "--ice-public-ip=")).toEqual({ kind: "edit", edits: { icePublicIps: [] } });
    expect(sub("edit", "--ice-udp-port", "47000", "--name", "beta")).toEqual({
      kind: "edit",
      edits: { iceUdpPort: "47000", name: "beta" },
    });
    expect(sub("edit", "--ice-udp-port=", "--name=")).toEqual({
      kind: "edit",
      edits: { iceUdpPort: "", name: "" },
    });
  });

  it("edit refuses bad values, nothing to do, and stray words", () => {
    const msg = (...rest: string[]) => (sub(...rest) as { message: string }).message;
    expect(msg("edit")).toMatch(/^nothing to edit/);
    expect(msg("edit", "--port", "0")).toMatch(/^--port needs a port number/);
    expect(msg("edit", "--port", "x")).toMatch(/^--port needs a port number/);
    expect(msg("edit", "--ice-public-ip", "not-an-ip")).toMatch(/^--ice-public-ip takes/);
    expect(msg("edit", "--ice-public-ip", "999.1.1.1")).toMatch(/^--ice-public-ip takes/);
    expect(msg("edit", "--ice-udp-port", "70000")).toMatch(/^--ice-udp-port needs/);
    expect(msg("edit", "--name", "be\nta")).toMatch(/^--name takes letters/);
    expect(msg("edit", "--name", "a;id|sh")).toMatch(/^--name takes letters/);
    expect(msg("edit", "now")).toBe("unexpected argument 2 (--show prints it)");
  });

  it("rm takes one mode", () => {
    expect(sub("rm", "lan")).toEqual({ kind: "rm", mode: "lan" });
    expect(sub("rm")).toMatchObject({ kind: "error", message: expect.stringMatching(/^rm needs/) });
    expect(sub("rm", TOK)).toEqual({
      kind: "error",
      message:
        "unknown mode in argument 2 (--show prints it) — one of local, portless, lan, tailscale, webrtc",
    });
    expect(sub("rm", "lan", "x")).toEqual({
      kind: "error",
      message: "unexpected argument 3 (--show prints it)",
    });
  });

  it("members: seconds for --timeout and --grace", () => {
    expect(sub("members")).toEqual({ kind: "members", timeoutMs: 30000, graceMs: 3000 });
    expect(sub("members", "--timeout", "5", "--grace", "0.5")).toEqual({
      kind: "members",
      timeoutMs: 5000,
      graceMs: 500,
    });
    expect(sub("members", "--timeout", "soon")).toEqual({
      kind: "error",
      message: "--timeout and --grace take seconds",
    });
    expect(sub("members", "x")).toMatchObject({ kind: "error" });
  });

  it("flagValues collects every value in both spellings", () => {
    expect(flagValues(["--a", "1", "--a=2", "--b", "3", "--a"], "--a")).toEqual(["1", "2"]);
  });
});

describe("daemon args: HTTP and WebRTC", () => {
  it("daemonHttpOn", () => {
    expect(daemonHttpOn([], "ts")).toBe(true); // bare `ay serve`: portless HTTP
    expect(daemonHttpOn(["--webrtc"], "ts")).toBe(false);
    expect(daemonHttpOn(["--webrtc", "--port", "7432"], "ts")).toBe(false);
    expect(daemonHttpOn(["--webrtc", "--port", "7432"], "rust")).toBe(true);
    expect(daemonHttpOn(["--webrtc", "--http"], "ts")).toBe(true);
    expect(daemonHttpOn(["--share"], "ts")).toBe(true);
  });

  it("stripHttp keeps WebRTC (and its link) and drops every HTTP flag", () => {
    expect(
      stripHttp(["--http", "--port", "7432", "--host", "0.0.0.0", "--webrtc", hostLink, "--join"]),
    ).toEqual(["--webrtc", hostLink, "--join"]);
    expect(stripHttp(["--share", viewLink, "--port=7432"])).toEqual(["--webrtc", viewLink]);
    expect(
      stripHttp([`--share=${viewLink}`, "--local", "--tls-cert", "c", "--tls-key", "k"]),
    ).toEqual(["--webrtc", viewLink]);
  });

  it("stripWebrtc keeps HTTP and drops the room, --join, ICE and sighost", () => {
    expect(
      stripWebrtc([
        "--http",
        "--port",
        "7432",
        "--webrtc",
        hostLink,
        "--join",
        "--ice-public-ip",
        "auto",
        "--ice-udp-port",
        "47000",
        "--sighost",
        "s.example.com",
      ]),
    ).toEqual(["--http", "--port", "7432"]);
    expect(stripWebrtc([`--webrtc=${hostLink}`, "--port", "7432"])).toEqual(["--port", "7432"]);
    expect(stripWebrtc(["--share", viewLink, "--http"])).toEqual(["--http"]);
    expect(stripWebrtc(["--webrtc=", "--join=x", "--port", "1"])).toEqual(["--port", "1"]);
  });
});

describe("planEdit", () => {
  const owner = ["--webrtc", "--http", "--port", "7432"];

  it("needs a daemon", () => {
    expect(planEdit(null, "ts", { port: "9000" })).toMatchObject({
      kind: "error",
      message: expect.stringMatching(/^no serve daemon/),
    });
  });

  it("moves a fixed port, and says so", () => {
    expect(planEdit(owner, "rust", { port: "9000" })).toEqual({
      kind: "ok",
      args: ["--webrtc", "--http", "--port", "9000"],
      env: {},
      portMoved: { from: 7432, to: 9000 },
    });
    expect(planEdit(owner, "rust", { port: "7432" })).toMatchObject({ portMoved: null });
  });

  it("refuses a port without HTTP, or behind portless", () => {
    expect(planEdit(["--webrtc"], "ts", { port: "9000" })).toMatchObject({
      kind: "error",
      message: expect.stringMatching(/serves no HTTP/),
    });
    expect(planEdit([], "ts", { port: "9000" })).toMatchObject({
      kind: "error",
      message: expect.stringMatching(/portless, which picks the port/),
    });
  });

  it("sets or clears ICE options, the forwarded env included", () => {
    expect(
      planEdit([...owner, "--ice-public-ip", "192.0.2.1"], "rust", {
        icePublicIps: ["auto", "192.0.2.10"],
        iceUdpPort: "47000",
      }),
    ).toEqual({
      kind: "ok",
      args: [...owner, "--ice-public-ip", "auto,192.0.2.10", "--ice-udp-port", "47000"],
      env: {},
      portMoved: null,
    });
    expect(
      planEdit([...owner, "--ice-public-ip=auto", "--ice-udp-port", "1"], "rust", {
        icePublicIps: [],
        iceUdpPort: "",
      }),
    ).toEqual({
      kind: "ok",
      args: owner,
      env: { AGENT_YES_ICE_PUBLIC_IPS: "", AGENT_YES_ICE_UDP_PORT: "" },
      portMoved: null,
    });
  });

  it("ICE options need a Rust WebRTC host", () => {
    expect(planEdit(["--port", "7432"], "rust", { iceUdpPort: "1" })).toMatchObject({
      kind: "error",
      message: expect.stringMatching(/apply to a WebRTC host/),
    });
    expect(planEdit(owner, "ts", { icePublicIps: ["auto"] })).toMatchObject({
      kind: "error",
      message: expect.stringMatching(/need the Rust daemon/),
    });
  });

  it("names (or unnames) the member through AY_NAME", () => {
    expect(planEdit(owner, "rust", { name: "beta" })).toEqual({
      kind: "ok",
      args: owner,
      env: { AY_NAME: "beta" },
      portMoved: null,
    });
    expect(planEdit(owner, "rust", { name: "" })).toMatchObject({ env: { AY_NAME: "" } });
  });
});

describe("planRemove", () => {
  const both = ["--http", "--port", "7432", "--host", "0.0.0.0", "--webrtc", hostLink, "--join"];

  it("lan drops the host binding only", () => {
    expect(planRemove(both, "ts", "lan")).toEqual({
      kind: "args",
      args: ["--http", "--port", "7432", "--webrtc", hostLink, "--join"],
      endsHttp: false,
    });
    expect(planRemove(["--port", "7432"], "ts", "lan")).toMatchObject({ kind: "noop" });
  });

  it("local / portless drop HTTP, or uninstall when nothing else is shared", () => {
    expect(planRemove(both, "ts", "local")).toEqual({
      kind: "args",
      args: ["--webrtc", hostLink, "--join"],
      endsHttp: true,
    });
    expect(planRemove(["--port", "7432"], "ts", "local")).toEqual({ kind: "uninstall" });
    expect(planRemove(["--port", "7432"], "ts", "portless")).toMatchObject({ kind: "noop" });
    expect(planRemove(["--webrtc", "--http"], "ts", "portless")).toEqual({
      kind: "args",
      args: ["--webrtc"],
      endsHttp: true,
    });
    expect(planRemove([], "ts", "portless")).toEqual({ kind: "uninstall" });
    expect(planRemove([], "ts", "local")).toMatchObject({ kind: "noop" });
  });

  it("webrtc drops the room, or uninstalls a WebRTC-only daemon", () => {
    expect(planRemove(both, "ts", "webrtc")).toEqual({
      kind: "args",
      args: ["--http", "--port", "7432", "--host", "0.0.0.0"],
      endsHttp: false,
    });
    expect(planRemove(["--webrtc"], "ts", "webrtc")).toEqual({ kind: "uninstall" });
    // ayrs serves HTTP on --port next to --webrtc: that HTTP stays
    expect(planRemove(["--webrtc", "--port", "7432"], "rust", "webrtc")).toMatchObject({
      kind: "args",
      args: ["--port", "7432"],
    });
    expect(planRemove(["--port", "7432"], "ts", "webrtc")).toMatchObject({ kind: "noop" });
  });

  it("tailscale is the route only; no daemon is a no-op", () => {
    expect(planRemove(both, "ts", "tailscale")).toEqual({ kind: "tailscale" });
    expect(planRemove(null, "ts", "webrtc")).toEqual({
      kind: "noop",
      message: "this machine is not shared over webrtc",
    });
  });

  it("the uninstall prompt says what happens to agents and secrets, by runtime and role", () => {
    const rust = uninstallWhy({ runtime: "rust", member: false });
    expect(rust).toContain("that leaves nothing shared");
    expect(rust).toContain("Agents it started keep running (they run detached from it)");
    expect(rust).toContain("`ay share new <mode>` brings the\nsame links back");
    const ts = uninstallWhy({ runtime: "ts", member: false });
    expect(ts).toContain("Agents the TypeScript server started may stop with it");
    const member = uninstallWhy({ runtime: "rust", member: true });
    expect(member).toContain("to host in the room again, run `ay share join <invite>`");
    expect(member).not.toContain("ay share new");
  });
});

describe("membersAlias", () => {
  it("prefers a saved remote for the same room, else the room id", () => {
    const saved: [string, string][] = [
      ["build", "http://127.0.0.1:7432"],
      ["fleet", `webrtc://${ROOM}:e1.${VIEW}@s.agent-yes.com`],
    ];
    expect(membersAlias(saved, ROOM)).toBe("fleet");
    expect(membersAlias(saved, "r111111111111")).toBe("r111111111111");
    expect(MEMBERS_VIEWERS_NOTE).toMatch(/^member hosts only/);
  });
});

describe("#637 review", () => {
  const msg = (...rest: string[]) => (parseShareArgs(rest).sub as { message?: string }).message;

  it("an IP must parse: `:::` and `1:2` are refused", () => {
    expect(msg("edit", "--ice-public-ip", ":::")).toMatch(/^--ice-public-ip takes/);
    expect(msg("edit", "--ice-public-ip", "1:2")).toMatch(/^--ice-public-ip takes/);
    // node accepts a zone id; ayrs's IpAddr does not
    expect(msg("edit", "--ice-public-ip", "fe80::1%en0")).toMatch(/^--ice-public-ip takes/);
    expect(parseShareArgs(["edit", "--ice-public-ip", "2001:db8::1,::1,auto"]).sub).toEqual({
      kind: "edit",
      edits: { icePublicIps: ["2001:db8::1", "::1", "auto"] },
    });
  });

  it("--show, --show=<yes>; --show=false/0/no/off is not --show", () => {
    expect(showFlag(["--show"])).toBe(true);
    expect(showFlag(["--show=1"])).toBe(true);
    expect(showFlag(["--show=true"])).toBe(true);
    for (const no of ["false", "0", "no", "OFF"]) expect(showFlag([`--show=${no}`])).toBe(false);
    expect(showFlag(["--shower"])).toBe(false);
    expect(parseShareArgs(["ls", "--show=0"]).opts.show).toBe(false);
  });

  it("a flag outside the subcommand that takes it is refused, not ignored", () => {
    expect(msg("ls", "--ice-udp-port", "1")).toBe("--ice-udp-port does not apply to `ay share ls`");
    expect(msg("new", "local", "--timeout", "5")).toBe(
      "--timeout does not apply to `ay share new`",
    );
    expect(msg("members", "--port", "1")).toBe("--port does not apply to `ay share members`");
    expect(msg("rm", "lan", "--out", "x")).toBe("--out does not apply to `ay share rm`");
    expect(msg("join", hostLink, "--grace=1")).toBe("--grace does not apply to `ay share join`");
    expect(parseShareArgs(["new", "local", "--port", "9000"]).sub).toEqual({
      kind: "new",
      mode: "local",
    });
    expect(parseShareArgs(["lan", "--path", "/x"]).sub).toEqual({ kind: "new", mode: "lan" });
  });

  it("--json only where there is a JSON document", () => {
    for (const sub of [["edit", "--port", "9000"], ["rm", "lan"], ["invite"], ["join", hostLink]])
      expect(msg(...sub, "--json")).toBe(`--json does not apply to \`ay share ${sub[0]}\``);
    expect(msg("--json")).toBe("--json goes with `ay share ls --json`");
    expect(parseShareArgs(["members", "--json"]).sub.kind).toBe("members");
  });

  it("--out refuses a secret-shaped path too", () => {
    for (const out of [`e1.${VIEW}`, `inv#k=${TOK}`, `./j1.${JOIN}.json`])
      expect(msg("invite", "--out", out)).toBe("--out takes a file path, not a link");
  });

  it("keepRoomRuntime: a file room keeps its runtime", () => {
    expect(keepRoomRuntime(["--http", "--webrtc", "--port", "1"], "ts", "rust")).toEqual({
      args: ["--http", "--webrtc", "--port", "1", "--no-rust"],
    });
    expect(keepRoomRuntime(["--webrtc"], "rust", "ts")).toMatchObject({
      error: expect.stringMatching(/different room file/),
    });
    const same = ["--webrtc", "--port", "1"];
    expect(keepRoomRuntime(same, "rust", "rust")).toEqual({ args: same });
    // a room named on the args, or no room at all: nothing to keep
    expect(keepRoomRuntime(["--webrtc", viewLink], "ts", "rust")).toEqual({
      args: ["--webrtc", viewLink],
    });
    expect(keepRoomRuntime(["--port", "1"], "ts", "rust")).toEqual({ args: ["--port", "1"] });
  });

  it("otherTailscaleRoutes: other paths proxying to the same port", () => {
    const status = {
      Web: {
        "alpha.example.ts.net:443": {
          Handlers: {
            "/ay": { Proxy: "http://127.0.0.1:7432" },
            "/console/": { Proxy: "http://localhost:7432/" },
            "/other": { Proxy: "http://127.0.0.1:8000" },
            "/static": { Path: "/srv" }, // a file handler: no proxy
          },
        },
      },
    };
    expect(otherTailscaleRoutes(status, "alpha.example.ts.net", "/ay", 7432)).toEqual([
      "/console/",
    ]);
    expect(otherTailscaleRoutes(null, "x", "/ay", 7432)).toEqual([]);
    // inviteMessage's platform defaults to the running one
    expect(inviteMessage("viewer", ROOM, "/h/v.txt", false)).toBe(
      inviteMessage("viewer", ROOM, "/h/v.txt", false, process.platform),
    );
  });
});
