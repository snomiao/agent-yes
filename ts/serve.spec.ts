import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "fs";
import { readFile } from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ayrsServeEnv,
  daemonRegistration,
  detectAvailableClis,
  installerArgv,
  LEGACY_AYRS_TASK,
  legacyAyrsTaskArgv,
  serveLauncher,
  probeDaemon,
  isNoNodeExecError,
  oxmgrCmd,
  oxmgrStatePath,
  oxmgrStoredCommands,
  oxmgrVersionHasWindowsFix,
  parseGitUrl,
  portlessConsoleUrl,
  recordWireSendInbox,
  recheckGuardedSendTarget,
  runningDaemonVersion,
  sendTargetMismatch,
  serveBanner,
  serveVersionPayload,
  shareLinkStatus,
  vendorAssetType,
} from "./serve.ts";

describe("portlessConsoleUrl", () => {
  it("uses the stable local HTTPS hostname and keeps auth in the fragment", () => {
    const savedPortlessUrl = process.env.PORTLESS_URL;
    delete process.env.PORTLESS_URL;
    try {
      expect(portlessConsoleUrl()).toBe("https://agent-yes.localhost/");
      expect(portlessConsoleUrl("a b")).toBe("https://agent-yes.localhost/#k=a%20b");
    } finally {
      if (savedPortlessUrl === undefined) delete process.env.PORTLESS_URL;
      else process.env.PORTLESS_URL = savedPortlessUrl;
    }
  });
});

describe("serveBanner", () => {
  const base = {
    scheme: "http",
    host: "0.0.0.0",
    uiHost: "127.0.0.1",
    port: 7432,
    token: "tok-1111",
    tokenFile: "/x/state/.serve-token",
    portless: false,
    https: false,
  };
  it("shows the token to a terminal", () => {
    const b = serveBanner({ ...base, tty: true });
    expect(b).toContain("token:    tok-1111\n");
    expect(b).toContain("  http://127.0.0.1:7432/#k=tok-1111\n");
    expect(b).toContain("  ay remote add <alias> http://tok-1111@<host>:7432\n");
  });
  it("keeps the token out of a log and says where it is", () => {
    for (const portless of [false, true]) {
      const b = serveBanner({ ...base, portless, tty: false });
      expect(b).not.toContain("tok-1111");
      expect(b).not.toContain("#k=");
      expect(b).toContain("token:    not logged; it is in /x/state/.serve-token (mode 0600)\n");
      expect(b).toContain("  ay ls   <token>@<host>:7432\n");
    }
    expect(serveBanner({ ...base, tty: false })).toContain("  http://127.0.0.1:7432/\n");
  });
  it("names --token as the source when the token did not come from the file", () => {
    const b = serveBanner({ ...base, tokenFile: null, tty: false });
    expect(b).not.toContain("tok-1111");
    expect(b).toContain("token:    not logged; it is the --token value\n");
  });
});

// Guards the Windows daemon-manager selection: on Windows we only PREFER oxmgr
// when the installed build carries the daemon-socket-inheritance fix. Stock
// builds <= 0.4.0 still wedge and must fall back to pm2.
describe("oxmgrVersionHasWindowsFix", () => {
  it("accepts the winfix fork build", () => {
    expect(oxmgrVersionHasWindowsFix("oxmgr 0.4.0+winfix")).toBe(true);
    // Case-insensitive, and works as a prerelease tag too.
    expect(oxmgrVersionHasWindowsFix("oxmgr 0.4.0-WinFix.1")).toBe(true);
  });

  it("rejects stock builds at or below the last wedged release", () => {
    expect(oxmgrVersionHasWindowsFix("oxmgr 0.4.0")).toBe(false);
    expect(oxmgrVersionHasWindowsFix("oxmgr 0.3.9")).toBe(false);
    expect(oxmgrVersionHasWindowsFix("oxmgr 0.1.0")).toBe(false);
    // A plain 0.4.0 prerelease is not the fix.
    expect(oxmgrVersionHasWindowsFix("oxmgr 0.4.0-rc1")).toBe(false);
  });

  it("assumes the fix is upstreamed in any release newer than 0.4.0", () => {
    expect(oxmgrVersionHasWindowsFix("oxmgr 0.4.1")).toBe(true);
    expect(oxmgrVersionHasWindowsFix("oxmgr 0.5.0")).toBe(true);
    expect(oxmgrVersionHasWindowsFix("oxmgr 1.0.0")).toBe(true);
    expect(oxmgrVersionHasWindowsFix("oxmgr 0.5.0-rc1")).toBe(true);
  });

  it("returns false on unparseable output", () => {
    expect(oxmgrVersionHasWindowsFix("")).toBe(false);
    expect(oxmgrVersionHasWindowsFix("oxmgr (unknown)")).toBe(false);
  });
});

// Guards the serve-install diagnostic: a missing node runtime must be reported
// as such, never as a "glibc mismatch" (glibc doesn't even exist on macOS).
describe("isNoNodeExecError", () => {
  it("matches macOS/BSD env output", () => {
    expect(isNoNodeExecError("env: node: No such file or directory")).toBe(true);
  });

  it("matches GNU coreutils quoted env output", () => {
    expect(isNoNodeExecError("env: 'node': No such file or directory")).toBe(true);
  });

  it("matches Windows cmd output", () => {
    expect(isNoNodeExecError("'node' is not recognized as an internal or external command")).toBe(
      true,
    );
  });

  it("matches localized-then-normalized output (probe pins LC_ALL=C)", () => {
    // managerProbe spawns with LC_ALL=C precisely so this English form is what
    // we always see; this test documents the coupling.
    expect(isNoNodeExecError("env: node: No such file or directory")).toBe(true);
  });

  it("does not match a real native/glibc failure", () => {
    expect(
      isNoNodeExecError("oxmgr: /lib/x86_64-linux-gnu/libc.so.6: version `GLIBC_2.39' not found"),
    ).toBe(false);
    expect(isNoNodeExecError("")).toBe(false);
  });
});

// Bun.spawn without an explicit `env` hands the child the environ captured at
// process startup, NOT the live process.env — so ensureNodeRuntime's shim PATH
// prepend never reached children spawned that way (`pm2 start` died with
// `env: node: No such file or directory` right after the probe passed). Guard
// the fix pattern: every spawn of a daemon-manager binary in serve.ts must pass
// an explicit env.
describe("manager spawns pass a live env snapshot", () => {
  it("every Bun.spawn of mgr.bin/startArgv/installer carries an env option", async () => {
    const src = await readFile(new URL("./serve.ts", import.meta.url), "utf-8");
    // Grab each Bun.spawn(...) call whose argv mentions a manager binary.
    // Capture from the call opening through the options object's closing `})`.
    const calls = src.match(
      /Bun\.spawn\((?:\[[^\]]*\bm(?:gr)?\.bin[^\]]*\]|startArgv|installer|cmd),[\s\S]*?\}\)/g,
    );
    // Most manager commands go through runManagerCmd's single `Bun.spawn(cmd, …)`.
    expect(calls?.length).toBeGreaterThanOrEqual(4);
    for (const call of calls!) {
      // Require a real liveEnv() env option, not just the substring "env:"
      // (which a comment inside the options object could satisfy).
      // runManagerCmd also takes a caller's env (`opts.env ?? liveEnv()`);
      // its one caller, the pm2 start, builds it on liveEnv() (pm2StartEnv).
      expect(call, `missing explicit env in: ${call.slice(0, 80)}`).toMatch(
        /env: (?:opts\.env \?\? )?(?:\{\s*(?:\.\.\.)?)?liveEnv\(\)/,
      );
    }
  });
});

// Guards the oxmgr bootstrap: bun blocks untrusted postinstalls, and oxmgr's
// native binary only arrives via its postinstall — without --trust the install
// "succeeds" but leaves a launcher that dies with "oxmgr binary is missing"
// (the real reason bootstrap used to fall back to pm2 on fresh boxes).
describe("installerArgv", () => {
  it("trusts oxmgr's postinstall under bun", () => {
    expect(installerArgv("oxmgr", "/x/bun", null)).toEqual([
      "/x/bun",
      "add",
      "-g",
      "--trust",
      "oxmgr",
    ]);
  });

  it("keeps pm2 untrusted under bun (pure JS, no required scripts)", () => {
    expect(installerArgv("pm2", "/x/bun", "/x/npm")).toEqual(["/x/bun", "add", "-g", "pm2"]);
  });

  it("falls back to npm without a trust flag (npm runs scripts by default)", () => {
    expect(installerArgv("oxmgr", null, "/x/npm")).toEqual(["/x/npm", "install", "-g", "oxmgr"]);
  });

  it("returns null with neither installer", () => {
    expect(installerArgv("pm2", null, null)).toBeNull();
  });
});

// The raw-clone spawn path only handles NON-github git sources; github (and
// bare owner/repo, which never reaches this parser) goes through the provision
// module. Owner/repo come from the URL's last two path segments so the checkout
// lands in the standard <wsRoot>/<owner>/<repo>/tree/<branch> layout.
describe("parseGitUrl", () => {
  it("parses scp-style, ssh and https non-github URLs", () => {
    expect(parseGitUrl("git@gitlab.com:acme/tools.git")).toEqual({
      url: "git@gitlab.com:acme/tools.git",
      owner: "acme",
      repo: "tools",
    });
    expect(parseGitUrl("ssh://git@git.corp.io/team/app.git")).toEqual({
      url: "ssh://git@git.corp.io/team/app.git",
      owner: "team",
      repo: "app",
    });
    expect(parseGitUrl("https://gitlab.com/acme/tools")).toEqual({
      url: "https://gitlab.com/acme/tools",
      owner: "acme",
      repo: "tools",
    });
    // subgrouped gitlab paths use the LAST two segments
    expect(parseGitUrl("https://gitlab.com/org/group/proj.git")?.owner).toBe("group");
  });

  it("rejects github, bare specs, and traversal-looking segments", () => {
    expect(parseGitUrl("https://github.com/acme/tools")).toBeNull();
    expect(parseGitUrl("git@github.com:acme/tools.git")).toBeNull();
    expect(parseGitUrl("acme/tools")).toBeNull();
    expect(parseGitUrl("https://gitlab.com/tools")).toBeNull();
    expect(parseGitUrl("https://gitlab.com/../evil")).toBeNull();
    expect(parseGitUrl("file:///etc/passwd")).toBeNull();
  });
});

// `ay serve status` reported a LISTENING, answering daemon as "not running"
// because the probe's 3s budget expired on an overloaded host — a no-op
// /api/version measured 1.1s there. A timeout is not an absence, and the two
// want opposite responses (wait vs reinstall), so they must not collapse.
// node:net / node:http here, not Bun.*: this suite runs under BOTH runtimes.
describe("probeDaemon", () => {
  const listen = async (srv: { listen: (p: number, h: string, cb: () => void) => void }) => {
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    return (srv as unknown as { address(): { port: number } }).address().port;
  };

  it("reports down when nothing is listening on the port", async () => {
    const { createServer } = await import("node:net");
    const srv = createServer();
    const port = await listen(srv);
    await new Promise<void>((r) => srv.close(() => r())); // free it, so the port refuses
    expect((await probeDaemon(port, "tok", 2000)).kind).toBe("down");
  });

  it("reports SLOW, not down, for a port that accepts but never answers", async () => {
    const { createServer } = await import("node:net");
    const srv = createServer(() => {}); // accept, then hold — an overloaded daemon
    const port = await listen(srv);
    try {
      expect((await probeDaemon(port, "tok", 250)).kind).toBe("slow");
    } finally {
      srv.close();
    }
  });

  it("reports the version when the daemon answers", async () => {
    const { createServer } = await import("node:http");
    const srv = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ version: "9.9.9" }));
    });
    const port = await listen(srv);
    try {
      expect(await probeDaemon(port, "tok", 5000)).toEqual({
        kind: "ok",
        version: "9.9.9",
      });
    } finally {
      srv.close();
    }
  });

  it("treats a null port as down without dialling", async () => {
    expect((await probeDaemon(null, "tok", 1)).kind).toBe("down");
  });
});

// What oxmgr keeps for each entry, as its state file holds it (and as
// `oxmgr list --json` prints it from 0.5.0 on): the program in `command`, its
// arguments in `args`, split already, and many fields more. The shape below
// is what oxmgr 0.4.0 and 0.7.0 wrote for an entry made the way `ay schedule`
// makes one. Reading the file starts nothing; an oxmgr command can.
describe("oxmgrStoredCommands", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ay-oxmgr-state-"));
  const state = (name: string, content: string) => {
    const file = path.join(dir, name);
    writeFileSync(file, content);
    return file;
  };

  it("gives each entry's name and the words of its command", async () => {
    const file = state(
      "state.json",
      JSON.stringify({
        next_id: 3,
        processes: [
          {
            id: 1,
            name: "agent-yes",
            command: "/home/alice/.bun/bin/bun",
            args: ["/x/node_modules/agent-yes/dist/agent-yes.js", "serve", "--port", "7432"],
            env: { AY_NAME: "alpha" },
            desired_state: "running",
          },
          {
            id: 2,
            name: "agent-yes-cron-claude-1a2b3c",
            // A path with a blank in it stays one word: oxmgr split the line.
            command: "/home/alice/bin dir/bun",
            args: ["/home/alice/.bun/bin/ay", "claude", "--", "say hello world"],
            cron_restart: "0 3 * * *",
            restart_policy: "never",
            desired_state: "running",
          },
        ],
      }),
    );

    expect(await oxmgrStoredCommands(file)).toEqual([
      {
        name: "agent-yes",
        words: [
          "/home/alice/.bun/bin/bun",
          "/x/node_modules/agent-yes/dist/agent-yes.js",
          "serve",
          "--port",
          "7432",
        ],
      },
      {
        name: "agent-yes-cron-claude-1a2b3c",
        words: [
          "/home/alice/bin dir/bun",
          "/home/alice/.bun/bin/ay",
          "claude",
          "--",
          "say hello world",
        ],
      },
    ]);
  });

  it("is empty when the file is not there, is not JSON, or holds no list of entries", async () => {
    expect(await oxmgrStoredCommands(path.join(dir, "no-such.json"))).toEqual([]);
    expect(await oxmgrStoredCommands(state("torn.json", '{"processes": ['))).toEqual([]);
    expect(await oxmgrStoredCommands(state("null.json", "null"))).toEqual([]);
    expect(await oxmgrStoredCommands(state("other.json", '{"processes": {"a": 1}}'))).toEqual([]);
    expect(await oxmgrStoredCommands(state("none.json", '{"next_id": 1}'))).toEqual([]);
  });

  it("passes over an entry without a name or a command, and words that are no text", async () => {
    const file = state(
      "odd.json",
      JSON.stringify({
        processes: [
          null,
          { name: "no-command" },
          { command: "/bin/true" },
          { name: "no-args", command: "/bin/true" },
          { name: "odd-args", command: "/bin/echo", args: ["a", 1, null, "b"] },
          { name: "args-no-list", command: "/bin/echo", args: "a b" },
        ],
      }),
    );

    expect(await oxmgrStoredCommands(file)).toEqual([
      { name: "no-args", words: ["/bin/true"] },
      { name: "odd-args", words: ["/bin/echo", "a", "b"] },
      { name: "args-no-list", words: ["/bin/echo"] },
    ]);
  });
});

// For ts/nativeMigration.ts: is a serve daemon still on an older version?
// Everything it reads is a file under a home of this test's own, and the
// "daemon" is a server of this test. No process manager is involved: that is
// the point of it.
describe("runningDaemonVersion", () => {
  // Both are read from the environment at each call. The home directory is
  // not (bun keeps the one it started with), so it is passed in.
  const names = ["AGENT_YES_HOME", "OXMGR_HOME"] as const;
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  let home: string;
  let closers: (() => void)[] = [];

  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), "ay-daemon-version-"));
    mkdirSync(path.join(home, ".agent-yes"));
    mkdirSync(path.join(home, "oxmgr"));
    process.env.AGENT_YES_HOME = path.join(home, ".agent-yes");
    process.env.OXMGR_HOME = path.join(home, "oxmgr");
  });
  afterEach(() => {
    for (const close of closers) close();
    closers = [];
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    rmSync(home, { recursive: true, force: true });
  });

  /** A server that answers /api/version to the bearer of `token`; returns its port. */
  async function daemon(version: string, token: string): Promise<number> {
    const { createServer } = await import("node:http");
    const srv = createServer((req, res) => {
      if (req.url !== "/api/version" || req.headers.authorization !== `Bearer ${token}`) {
        res.statusCode = 401;
        res.end();
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ version }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    closers.push(() => srv.close());
    return (srv.address() as { port: number }).port;
  }
  const token = (value: string) =>
    writeFileSync(path.join(home, ".agent-yes", ".serve-token"), value + "\n");
  const registered = (...serveArgs: string[]) =>
    writeFileSync(
      path.join(home, "oxmgr", "state.json"),
      JSON.stringify({
        processes: [
          {
            name: "agent-yes",
            command: "/home/alice/.bun/bin/bun",
            args: ["/x/node_modules/agent-yes/dist/agent-yes.js", "serve", ...serveArgs],
          },
        ],
      }),
    );
  const portless = (port: number) => {
    mkdirSync(path.join(home, ".portless"));
    writeFileSync(
      path.join(home, ".portless", "routes.json"),
      JSON.stringify([{ hostname: "agent-yes.localhost", port }]),
    );
  };

  it("asks the port in the registered daemon's arguments", async () => {
    token("tok-1111");
    const port = await daemon("1.320.2", "tok-1111");

    registered("--port", String(port));
    expect(await runningDaemonVersion(2000, home)).toBe("1.320.2");
    registered(`--port=${port}`, "--share");
    expect(await runningDaemonVersion(2000, home)).toBe("1.320.2");
  });

  it("asks the port that portless routes to the console when the daemon names none", async () => {
    token("tok-1111");
    portless(await daemon("1.319.0", "tok-1111"));

    // Registered without a port, and not registered with oxmgr at all.
    registered("--share");
    expect(await runningDaemonVersion(2000, home)).toBe("1.319.0");
    rmSync(path.join(home, "oxmgr", "state.json"));
    expect(await runningDaemonVersion(2000, home)).toBe("1.319.0");
  });

  it("is null when no daemon can be asked", async () => {
    const port = await daemon("1.320.2", "tok-1111");

    // No token: nothing to ask with.
    registered("--port", String(port));
    expect(await runningDaemonVersion(2000, home)).toBeNull();
    // A token the daemon does not take.
    token("another");
    expect(await runningDaemonVersion(2000, home)).toBeNull();
    token("tok-1111");
    // A webrtc-only daemon opens no port.
    registered("--webrtc", "--port", String(port));
    expect(await runningDaemonVersion(2000, home)).toBeNull();
    // No port to be found anywhere.
    registered();
    expect(await runningDaemonVersion(2000, home)).toBeNull();
  });
});

// `ay serve status` reads ~/.agent-yes/.share-link, which outlives the daemon
// config that minted it: reinstalling without --share leaves the file behind
// while nothing hosts the room. The link must then be flagged stale, not shown
// as if it were live.
describe("shareLinkStatus", () => {
  const link = "https://agent-yes.com/w/#r111111:e1.aaaa";
  it("reports a link as live when the registered daemon shares", () => {
    expect(shareLinkStatus(link, true, true)).toEqual({ link, stale: false });
  });
  it("flags the link stale when the daemon is installed without --share/--webrtc", () => {
    expect(shareLinkStatus(link, true, false)).toEqual({ link, stale: true });
  });
  it("does not call it stale when no daemon is registered (a foreground serve may host it)", () => {
    expect(shareLinkStatus(link, false, false)).toEqual({ link, stale: false });
  });
  it("returns no link when the file is absent", () => {
    expect(shareLinkStatus(null, true, false)).toEqual({
      link: null,
      stale: false,
    });
  });
});

// oxmgr takes its command as ONE string and shell-splits it, treating `\` as
// an escape: an unquoted Windows path lost every separator on the way in
// (`C:\Users\…\ay.exe` → `C:Users…ay.exe` → "failed to spawn"). Quoting is what
// suppresses that, so every arg carrying a backslash, whitespace or a quote
// must be double-quoted; plain args stay bare.
describe("oxmgrCmd", () => {
  it("quotes args with backslashes or spaces and leaves plain ones bare", () => {
    expect(oxmgrCmd([String.raw`C:\x\ay.exe`, "serve", "--share"])).toBe(
      String.raw`"C:\x\ay.exe" serve --share`,
    );
    expect(oxmgrCmd(["/usr/bin/bun", "/x/a b/ay", "serve"])).toBe('/usr/bin/bun "/x/a b/ay" serve');
  });
  it("escapes an embedded double quote inside a quoted arg", () => {
    expect(oxmgrCmd(['say "hi"'])).toBe(String.raw`"say \"hi\""`);
  });
});

// The console self-hosts xterm from ./vendor/ (#317), but the TS daemon's
// static allowlist never routed /vendor/*, so those render-blocking scripts
// fell through to the token-gated API and came back 401 — the terminal pane
// sat on "connecting…" with `Terminal is not defined`. Exactly the shipped
// files are served; anything else (a traversal, a stray file) is a 404.
describe("vendorAssetType", () => {
  it("types the pinned xterm builds the page loads", () => {
    expect(vendorAssetType("xterm.min.css")).toBe("text/css; charset=utf-8");
    for (const js of [
      "xterm.min.js",
      "addon-fit.min.js",
      "addon-web-links.min.js",
      "addon-clipboard.min.js",
      "addon-webgl.min.js",
    ]) {
      expect(vendorAssetType(js)).toBe("text/javascript; charset=utf-8");
    }
  });
  it("refuses anything that is not a shipped vendor asset", () => {
    expect(vendorAssetType("../index.html")).toBeNull();
    expect(vendorAssetType("xterm.min.js.map")).toBeNull();
    expect(vendorAssetType("")).toBeNull();
  });
});

// The daemon manager stores this argv verbatim and re-runs it on every
// restart: a baked-in `~/.bun/bin/ay` symlink (recreated on each global
// upgrade, absent on some images until the first one) or a bare `ay` that a
// manager's minimal PATH cannot resolve both turn into an ENOENT restart loop.
describe("serveLauncher", () => {
  const realpath = (p: string) =>
    p.replace(
      "/home/alice/.bun/bin/ay",
      "/home/alice/.bun/install/global/node_modules/agent-yes/dist/cli.js",
    );

  it("resolves the PATH symlink to the real script and runs it under bun", () => {
    expect(
      serveLauncher({
        which: "/home/alice/.bun/bin/ay",
        script: "/x/cli.js",
        execPath: "/usr/bin/bun",
        platform: "linux",
        realpath,
      }),
    ).toEqual([
      "/usr/bin/bun",
      "/home/alice/.bun/install/global/node_modules/agent-yes/dist/cli.js",
    ]);
  });

  it("falls back to the running script, never to a bare `ay`, when nothing is on PATH", () => {
    expect(
      serveLauncher({
        which: null,
        script: "/repo/alpha/dist/cli.js",
        execPath: "/usr/bin/bun",
        platform: "linux",
        realpath,
      }),
    ).toEqual(["/usr/bin/bun", "/repo/alpha/dist/cli.js"]);
  });

  it("survives a realpath failure by keeping the path it was given", () => {
    const boom = () => {
      throw new Error("ENOENT");
    };
    expect(
      serveLauncher({
        which: "/opt/ay",
        script: undefined,
        execPath: "/usr/bin/bun",
        platform: "linux",
        realpath: boom,
      }),
    ).toEqual(["/usr/bin/bun", "/opt/ay"]);
  });

  it("runs a Windows exe shim directly and a script under bun", () => {
    const id = (p: string) => p;
    expect(
      serveLauncher({
        which: "C:/Users/alice/.bun/bin/ay.exe",
        script: undefined,
        execPath: "C:/bun.exe",
        platform: "win32",
        realpath: id,
      }),
    ).toEqual(["C:/Users/alice/.bun/bin/ay.exe"]);
    expect(
      serveLauncher({
        which: null,
        script: "C:/repo/alpha/dist/cli.js",
        execPath: "C:/bun.exe",
        platform: "win32",
        realpath: id,
      }),
    ).toEqual(["C:/bun.exe", "C:/repo/alpha/dist/cli.js"]);
  });

  // In the packed native package the `ay` on PATH resolves to the Rust binary
  // (rustify's launcher links it at <package>/rustify/ay). bun cannot run that
  // file, so the daemon is registered with the package's JavaScript entry.
  // Regular files only, so it runs on Windows too.
  it("registers the package's JavaScript entry when `ay` resolves to the native command", () => {
    const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "ay-serve-launcher-")));
    try {
      const root = path.join(base, "node_modules", "agent-yes");
      mkdirSync(path.join(root, "dist"), { recursive: true });
      mkdirSync(path.join(root, "rustify"));
      writeFileSync(path.join(root, "package.json"), "{}");
      writeFileSync(path.join(root, "rustify", "package.json"), "{}");
      const entry = path.join(root, "dist", "agent-yes.js");
      writeFileSync(entry, "#!/usr/bin/env bun\n");
      const command = path.join(root, "rustify", "ay");
      writeFileSync(command, "\x7fELF");
      // The bin directory's link, as realpath resolves it.
      const link = path.join(base, "bin", "ay");
      const resolved = (p: string) => (p === link ? command : p);

      for (const platform of ["linux", "darwin"] as const) {
        expect(
          serveLauncher({
            which: link,
            script: "/x/cli.js",
            execPath: "/usr/bin/bun",
            platform,
            realpath: resolved,
          }),
        ).toEqual(["/usr/bin/bun", entry]);
      }
      // The same for this process's own entry, when nothing is on PATH.
      expect(
        serveLauncher({
          which: null,
          script: command,
          execPath: "/usr/bin/bun",
          platform: "linux",
          realpath: resolved,
        }),
      ).toEqual(["/usr/bin/bun", entry]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

// A scheduled-task host from before the oxmgr move keeps the WebRTC room; the
// new daemon then waits on it forever. Install and uninstall both clear it.
describe("legacyAyrsTaskArgv", () => {
  it("names the task ayrs serve install registered, with the right schtasks verbs", () => {
    expect(LEGACY_AYRS_TASK).toBe("com.snomiao.ayrs-serve");
    expect(legacyAyrsTaskArgv("query")).toEqual([
      "schtasks",
      "/query",
      "/tn",
      LEGACY_AYRS_TASK,
      "/fo",
      "LIST",
    ]);
    expect(legacyAyrsTaskArgv("end")).toEqual(["schtasks", "/end", "/tn", LEGACY_AYRS_TASK]);
    expect(legacyAyrsTaskArgv("delete")).toEqual([
      "schtasks",
      "/delete",
      "/tn",
      LEGACY_AYRS_TASK,
      "/f",
    ]);
  });
});

// ayrs runs from a version cache with no lab/ui beside it, so the launcher must
// hand it the package's console assets or the HTTP console 404s.
describe("ayrsServeEnv", () => {
  it("points ayrs at the package's lab/ui by default", () => {
    const env = ayrsServeEnv({ PATH: "/usr/bin" });
    expect(env.PATH).toBe("/usr/bin");
    expect(path.basename(env.AGENT_YES_UI_DIR!)).toBe("ui");
    expect(existsSync(path.join(env.AGENT_YES_UI_DIR!, "index.html"))).toBe(true);
  });

  it("keeps a caller-supplied AGENT_YES_UI_DIR", () => {
    expect(ayrsServeEnv({ AGENT_YES_UI_DIR: "/custom/ui" }, "/pkg/lab/ui").AGENT_YES_UI_DIR).toBe(
      "/custom/ui",
    );
    expect(ayrsServeEnv({}, "/pkg/lab/ui").AGENT_YES_UI_DIR).toBe("/pkg/lab/ui");
  });
});

describe("oxmgrStatePath", () => {
  it("honors OXMGR_HOME", () => {
    expect(oxmgrStatePath({ OXMGR_HOME: "/x/ox" }, "linux", "/home/alice")).toBe(
      path.join("/x/ox", "state.json"),
    );
  });
  it("uses the platform data dir otherwise", () => {
    expect(oxmgrStatePath({}, "linux", "/home/alice")).toBe(
      path.join("/home/alice", ".local", "share", "oxmgr", "state.json"),
    );
    expect(oxmgrStatePath({ XDG_DATA_HOME: "/d" }, "linux", "/home/alice")).toBe(
      path.join("/d", "oxmgr", "state.json"),
    );
    expect(oxmgrStatePath({}, "darwin", "/Users/alice")).toBe(
      path.join("/Users/alice", "Library", "Application Support", "oxmgr", "state.json"),
    );
  });
  it("reads %LOCALAPPDATA%\\oxmgr on Windows, where oxmgr keeps its state", () => {
    const env = { LOCALAPPDATA: "/u/Local", APPDATA: "/u/Roaming" };
    const local = path.join("/u/Local", "oxmgr", "state.json");
    const roaming = path.join("/u/Roaming", "oxmgr", "state.json");
    const none = () => false;
    expect(oxmgrStatePath(env, "win32", "/u", none)).toBe(local);
    expect(oxmgrStatePath(env, "win32", "/u", (p) => p === local || p === roaming)).toBe(local);
    expect(oxmgrStatePath({}, "win32", "/u", none)).toBe(
      path.join("/u", "AppData", "Local", "oxmgr", "state.json"),
    );
  });
  it("falls back to %APPDATA%\\oxmgr when only that file exists", () => {
    const env = { LOCALAPPDATA: "/u/Local", APPDATA: "/u/Roaming" };
    const roaming = path.join("/u/Roaming", "oxmgr", "state.json");
    expect(oxmgrStatePath(env, "win32", "/u", (p) => p === roaming)).toBe(roaming);
    expect(oxmgrStatePath({ OXMGR_HOME: "/x/ox", ...env }, "win32", "/u", () => true)).toBe(
      path.join("/x/ox", "state.json"),
    );
  });
});

describe("daemonRegistration", () => {
  const link = `https://agent-yes.com/w/#r1:e1.${"ab".repeat(32)}:j1.${"cd".repeat(32)}`;
  const base = { priorArgs: null, priorEnv: {}, env: {} };

  it("registers a bare --webrtc and moves the link into the oxmgr env", () => {
    const r = daemonRegistration({
      ...base,
      manager: "oxmgr",
      args: ["--webrtc", link, "--join", "--port", "7432"],
    });
    expect(r.args).toEqual(["--webrtc", "--join", "--port", "7432"]);
    expect(r.args.join(" ")).not.toContain("e1.");
    expect(r.env.AY_WEBRTC_URL).toBe(link);
    expect(r.logical).toEqual(["--webrtc", link, "--join", "--port", "7432"]);
  });

  it("keeps a re-install of the same registration unchanged", () => {
    const prior = { priorArgs: ["--webrtc", "--port", "7432"], priorEnv: { AY_WEBRTC_URL: link } };
    const r = daemonRegistration({ ...base, ...prior, manager: "oxmgr", args: [] });
    expect(r.args).toEqual(prior.priorArgs);
    expect(r.env).toEqual(prior.priorEnv);
    expect(r.logical).toEqual(["--webrtc", link, "--port", "7432"]);
  });

  it("moves the link out of an older registration's args", () => {
    const r = daemonRegistration({
      ...base,
      manager: "oxmgr",
      args: [],
      priorArgs: ["--webrtc", link, "--port", "7432"],
    });
    expect(r.args).toEqual(["--webrtc", "--port", "7432"]);
    expect(r.env.AY_WEBRTC_URL).toBe(link);
  });

  it("drops the registered link when new args name none", () => {
    const r = daemonRegistration({
      ...base,
      manager: "oxmgr",
      args: ["--webrtc"],
      priorArgs: ["--webrtc"],
      priorEnv: { AY_WEBRTC_URL: link, AY_NAME: "alpha" },
    });
    expect(r.args).toEqual(["--webrtc"]);
    expect(r.env).toEqual({ AY_NAME: "alpha" });
  });

  it("leaves pm2 registrations as they were", () => {
    const args = ["--webrtc", link];
    expect(daemonRegistration({ ...base, manager: "pm2", args })).toEqual({
      logical: args,
      args,
      env: {},
    });
  });
});

describe("recordWireSendInbox for remote stream deliveries", () => {
  it("records wire messages in the recipient inbox so ay reply sees them and reports the provenance refusal", async () => {
    const { readMailbox } = await import("./messageLog.ts");
    const { resolveReplyRoute } = await import("./replyRoute.ts");
    const cwd = mkdtempSync(path.join(os.tmpdir(), "ay-stream-wire-inbox-"));
    try {
      const envelope =
        `<ay-remote-msg-3f9a1c2e from="claude alice@box:/repo/alpha:main#1111" ` +
        `reply='ay send fleet:pe000000bbbb "..."'>\nhi from remote\n</ay-remote-msg-3f9a1c2e>`;
      await recordWireSendInbox({
        record: { pid: 2222, cli: "claude", cwd, agent_id: "me000000aaaa" },
        from: { pid: 1111, cli: "claude", cwd: "/repo/alpha", agent_id: "pe000000bbbb" },
        msg: envelope,
        stream: true,
      });
      const inbox = await readMailbox(cwd, "inbox");
      expect(inbox).toHaveLength(1);
      expect(inbox[0]).toMatchObject({
        remote: "wire",
        body: envelope,
        confirmed: false,
        submission: "unchecked",
      });
      const route = resolveReplyRoute(inbox, { agent_id: "me000000aaaa", pid: 2222 }, "3f9a1c2e");
      expect(route.ok).toBe(false);
      if (!route.ok) {
        expect(route.error).toMatch(/remote delivery without verified transport provenance/);
        expect(route.error).not.toMatch(/no message 3f9a1c2e/);
      }

      // Guard against regressing the stream /api/send early return before inbox recording.
      const serveSrc = await readFile(path.join(__dirname, "serve.ts"), "utf-8");
      const streamBranch = serveSrc.slice(
        serveSrc.indexOf('if (record.mode === "stream") {'),
        serveSrc.indexOf("if (isRedundantViewerReply(raw, msg))"),
      );
      expect(streamBranch).toContain("await recordWireInbox()");
      expect(streamBranch.indexOf("await recordWireInbox()")).toBeLessThan(
        streamBranch.indexOf('mode: "stream"'),
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("sendTargetMismatch", () => {
  const rec = { pid: 2222, cli: "bash", agent_id: "a1b2c3d4e5f6", started_at: 1_700_000_000_000 };

  it("allows sends with no expectations or matching pid, cli, agent_id and started_at", () => {
    expect(sendTargetMismatch(rec, {})).toBeNull();
    expect(
      sendTargetMismatch(rec, {
        expectedPid: 2222,
        expectedCli: "BASH",
        expectedAgentId: "A1B2C3D4E5F6",
        expectedStartedAt: 1_700_000_000_000,
      }),
    ).toBeNull();
  });

  it("rejects pid, cli, agent_id, or started_at drift between inspection and delivery", () => {
    expect(sendTargetMismatch(rec, { expectedPid: 1111 })).toContain("expected pid 1111");
    expect(sendTargetMismatch(rec, { expectedPid: 2222, expectedCli: "codex" })).toContain(
      "expected cli codex",
    );
    expect(
      sendTargetMismatch(rec, { expectedPid: 2222, expectedAgentId: "deadbeef1234" }),
    ).toContain("expected agent_id deadbeef1234");
    expect(
      sendTargetMismatch(rec, { expectedPid: 2222, expectedStartedAt: 1_700_000_000_999 }),
    ).toContain("expected started_at 1700000000999");
    expect(
      sendTargetMismatch({ pid: 2222, cli: "bash" }, { expectedAgentId: "a1b2c3d4e5f6" }),
    ).toContain("resolved agent_id none");
    expect(
      sendTargetMismatch({ pid: 2222, cli: "bash" }, { expectedStartedAt: 1_700_000_000_000 }),
    ).toContain("resolved started_at none");
  });
});

describe("serveVersionPayload", () => {
  it("advertises sendTargetGuard: true alongside the package version", () => {
    const payload = serveVersionPayload();
    expect(typeof payload.version).toBe("string");
    expect(payload.version.length).toBeGreaterThan(0);
    expect(payload.sendTargetGuard).toBe(true);
  });
});

describe("recheckGuardedSendTarget", () => {
  const rec = { pid: 2222, cli: "codex", agent_id: "a1b2c3d4e5f6", started_at: 1_700_000_000_000 };
  const body = { keyword: "2222", expectedPid: 2222, expectedCli: "codex" };
  const alive = () => true;

  it("skips unguarded sends entirely", async () => {
    const resolve = vi.fn(async () => {
      throw new Error("should not resolve");
    });
    expect(await recheckGuardedSendTarget(rec, { keyword: "x" }, { resolve, alive })).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("passes when the target is still the same live record", async () => {
    expect(
      await recheckGuardedSendTarget(rec, body, { resolve: async () => rec, alive }),
    ).toBeNull();
  });

  it("rejects a target that exited while waiting on the lock", async () => {
    const r = await recheckGuardedSendTarget(rec, body, {
      resolve: async () => rec,
      alive: () => false,
    });
    expect(r).toContain("exited");
    const gone = await recheckGuardedSendTarget(rec, body, {
      resolve: async () => {
        throw new Error("no agent matches");
      },
      alive,
    });
    expect(gone).toContain("no longer live");
  });

  it("catches a target that exits during the paste-settle gap (second recheck)", async () => {
    let calls = 0;
    const deps = { resolve: async () => rec, alive: () => ++calls < 2 };
    expect(await recheckGuardedSendTarget(rec, body, deps)).toBeNull(); // before the paste
    expect(await recheckGuardedSendTarget(rec, body, deps)).toContain("exited"); // before Enter
  });

  it("rejects a target that changed while waiting on the lock", async () => {
    expect(
      await recheckGuardedSendTarget(rec, body, {
        resolve: async () => ({ ...rec, pid: 3333 }),
        alive,
      }),
    ).toContain("now resolves to pid 3333");
    expect(
      await recheckGuardedSendTarget(rec, body, {
        resolve: async () => ({ ...rec, cli: "bash" }),
        alive,
      }),
    ).toContain("expected cli codex");
  });
});

describe("detectAvailableClis", () => {
  it("filters supported CLIs to binaries installed on the provided PATH", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ay-clis-"));
    try {
      const ext = process.platform === "win32" ? ".cmd" : "";
      for (const bin of ["claude", "cursor-agent", "agy"]) {
        const p = path.join(dir, `${bin}${ext}`);
        writeFileSync(p, "#!/bin/sh\n");
        if (process.platform !== "win32") chmodSync(p, 0o755);
      }
      // Non-executable file on Unix should be ignored.
      if (process.platform !== "win32") {
        writeFileSync(path.join(dir, "codex"), "not executable\n");
      }
      const found = await detectAvailableClis(dir);
      expect(found).toContain("claude");
      expect(found).toContain("glm");
      expect(found).toContain("cursor");
      expect(found).toContain("agy");
      expect(found).not.toContain("codex");
      expect(found).not.toContain("qwen");
      expect(found).not.toContain("opencode");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
