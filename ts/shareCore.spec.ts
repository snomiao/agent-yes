import { describe, expect, it, vi } from "vitest";
import { cmdConnect, defaultConnectAlias, parseShareUrl } from "./remotes.ts";
import {
  type ShareFacts,
  buildShareReport,
  maskSecretText,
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
        "unknown subcommand in argument 1 (--show prints it) — one of ls, new <local|portless|lan|tailscale|webrtc>",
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

  it("reveals secrets on a terminal or with --show, masks them otherwise", () => {
    expect(parseShareArgs(["ls"]).opts.reveal).toBe(false); // default: not a TTY
    expect(parseShareArgs(["ls"], false).opts.reveal).toBe(false);
    expect(parseShareArgs(["ls"], true).opts.reveal).toBe(true);
    expect(parseShareArgs(["ls", "--show"], false).opts).toMatchObject({
      show: true,
      reveal: true,
    });
    expect(revealSecrets(false, false)).toBe(false);
    expect(revealSecrets(true, false)).toBe(true);
    expect(revealSecrets(false, true)).toBe(true);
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
