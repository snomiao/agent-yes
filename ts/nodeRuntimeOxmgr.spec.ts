import { readFileSync } from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { carriedSettings, daemonEnv, isDaemonEnvName, resolveOxmgrBin } from "./nodeRuntime.ts";

describe("resolveOxmgrBin", () => {
  const launcher = "/g/node_modules/oxmgr/bin/oxmgr.js";
  const vendored = path.normalize("/g/node_modules/oxmgr/vendor/oxmgr");
  const fs = (files: string[]) => ({
    realpath: (p: string) => (p === "/g/bin/oxmgr" ? launcher : p),
    isFile: (p: string) => files.includes(path.normalize(p)),
  });

  it("execs the vendored native binary behind the node launcher", () => {
    expect(resolveOxmgrBin(() => "/g/bin/oxmgr", fs([vendored]), "linux")).toBe(vendored);
  });

  it("keeps the PATH entry when the vendored binary is missing", () => {
    expect(resolveOxmgrBin(() => "/g/bin/oxmgr", fs([]), "linux")).toBe("/g/bin/oxmgr");
  });

  it("keeps a native oxmgr (not a JS launcher) as is", () => {
    const native = "/home/alice/.cargo/bin/oxmgr";
    expect(resolveOxmgrBin(() => native, fs([vendored]), "linux")).toBe(native);
  });

  it("returns null when oxmgr is not on PATH", () => {
    expect(resolveOxmgrBin(() => null, fs([vendored]), "linux")).toBeNull();
  });

  it("falls back to the PATH entry when realpath throws", () => {
    const broken = {
      realpath: () => {
        throw new Error("ENOENT");
      },
      isFile: () => true,
    };
    expect(resolveOxmgrBin(() => "/g/bin/oxmgr", broken, "linux")).toBe("/g/bin/oxmgr");
  });
});

describe("daemonEnv", () => {
  it("forwards host settings and drops unrelated and per-session names", () => {
    expect(
      daemonEnv({
        AGENT_YES_ICE_PUBLIC_IPS: "203.0.113.7",
        AY_NAME: "alpha",
        AGENT_YES_PID: "1111",
        AY_TERM_TOKEN: "t",
        AY_JOIN_SECRET: "s",
        AY_ROOM_URL: "webrtc://room:e1.synthetic@s.example",
        HOME: "/home/alice",
        AGENT_YES_UNSET: undefined,
      }),
    ).toEqual({ AGENT_YES_ICE_PUBLIC_IPS: "203.0.113.7", AY_NAME: "alpha" });
  });

  it("keeps the prior registration's settings, overridden by the current env", () => {
    expect(
      daemonEnv(
        { AGENT_YES_ICE_UDP_PORT: "40000" },
        { AGENT_YES_ICE_UDP_PORT: "1", AGENT_YES_ICE_PUBLIC_IPS: "203.0.113.7", PATH: "/x" },
      ),
    ).toEqual({ AGENT_YES_ICE_PUBLIC_IPS: "203.0.113.7", AGENT_YES_ICE_UDP_PORT: "40000" });
  });

  it("an empty value removes a prior setting", () => {
    expect(daemonEnv({ AGENT_YES_ICE_PUBLIC_IPS: "" }, { AGENT_YES_ICE_PUBLIC_IPS: "x" })).toEqual(
      {},
    );
  });

  it("is sorted, so equal configs stringify equally", () => {
    expect(Object.keys(daemonEnv({ AY_B: "1", AY_A: "2" }))).toEqual(["AY_A", "AY_B"]);
  });

  it("name filter", () => {
    expect(isDaemonEnvName("AGENT_YES_HOME")).toBe(true);
    expect(isDaemonEnvName("AGENT_YES_AGENT_ID")).toBe(false);
    expect(isDaemonEnvName("AYX")).toBe(false);
    expect(isDaemonEnvName("CF_TURN_API_TOKEN")).toBe(true);
    expect(isDaemonEnvName("CF_OTHER")).toBe(false);
    expect(isDaemonEnvName("AY_ROOM_URL")).toBe(false);
  });

  it("drops all room credentials from both current and prior registrations", () => {
    const credentials = {
      AY_ROOM: "webrtc://room:e1.synthetic@s.example",
      AY_ROOM_URL: "webrtc://room:e1.synthetic:j1.synthetic@s.example",
      AY_JOIN_SECRET: "j1.synthetic",
    };
    expect(daemonEnv(credentials)).toEqual({});
    expect(daemonEnv({}, credentials)).toEqual({});
    expect(daemonEnv({ AY_NAME: "worker" }, credentials)).toEqual({ AY_NAME: "worker" });
  });

  it("takes what says which program runs from this shell only, not from an old registration", () => {
    const old = { AY_NAME: "alpha", AGENT_YES_CACHE_DIR: "/x/old", AY_HOT_UPGRADE_BIN: "/x/ay" };
    expect(carriedSettings(old)).toEqual({ AY_NAME: "alpha" });
    expect(daemonEnv({ AGENT_YES_CACHE_DIR: "/x/new" }, carriedSettings(old))).toEqual({
      AGENT_YES_CACHE_DIR: "/x/new",
      AY_NAME: "alpha",
    });
  });

  // rustify's launcher names the package directory to the native `ay` it
  // starts, in AGENT_YES_PACKAGE_ROOT. That is about one start of one command:
  // a daemon registered from such a start must not keep it. The switch that
  // turns the native `ay` off is a setting of the host and is forwarded.
  it("leaves out the package root of one start, and forwards the native switch", () => {
    expect(isDaemonEnvName("AGENT_YES_PACKAGE_ROOT")).toBe(false);
    expect(isDaemonEnvName("AGENT_YES_NO_NATIVE")).toBe(true);
    expect(isDaemonEnvName("AGENT_YES_NO_UPDATE")).toBe(true);
    expect(
      daemonEnv(
        { AGENT_YES_PACKAGE_ROOT: "/x/node_modules/agent-yes", AGENT_YES_NO_NATIVE: "1" },
        { AGENT_YES_PACKAGE_ROOT: "/x/an-older-registration" },
      ),
    ).toEqual({ AGENT_YES_NO_NATIVE: "1" });
  });
});

// The list exists twice: ts/nodeRuntime.ts for the TypeScript daemon install
// and rs/src/serve/service.rs for `ayrs serve install`. Both are read as text,
// the way ts/subcommandMirror.spec.ts reads the subcommand lists: the Rust one
// cannot be imported here, and other changes rewrite the code around both.
// A merge that drops the name from either list fails here.
describe("AGENT_YES_PACKAGE_ROOT is kept from a registered daemon by both runtimes", () => {
  const read = (rel: string) =>
    readFileSync(path.join(import.meta.dirname, "..", rel), "utf8").replace(/\r\n/g, "\n");
  /** The string literals of the list that `declaration` opens, up to `close`. */
  function names(rel: string, declaration: RegExp, close: string): string[] {
    const source = read(rel);
    const start = declaration.exec(source);
    if (!start) throw new Error(`${rel}: the list of env names kept from the daemon was not found`);
    const from = start.index + start[0].length;
    const to = source.indexOf(close, from);
    if (to < 0) throw new Error(`${rel}: the list of env names kept from the daemon does not end`);
    return [...source.slice(from, to).matchAll(/"([A-Z0-9_]+)"/g)].map((m) => m[1]!);
  }
  const lists = {
    "ts/nodeRuntime.ts": () =>
      names("ts/nodeRuntime.ts", /const DAEMON_ENV_EXCLUDE = new Set\(\[/, "]);"),
    "rs/src/serve/service.rs": () =>
      names("rs/src/serve/service.rs", /const EXCLUDE: &\[&str\] = &\[/, "];"),
  };

  for (const [file, list] of Object.entries(lists)) {
    it(`${file} lists it`, () => {
      // A parser that found nothing would pass any "does not contain" check,
      // so the list must first be the one meant: it holds the session's pid.
      expect(list()).toContain("AGENT_YES_PID");
      expect(list()).toContain("AGENT_YES_PACKAGE_ROOT");
      expect(list()).not.toContain("AGENT_YES_NO_NATIVE");
    });
  }
});
