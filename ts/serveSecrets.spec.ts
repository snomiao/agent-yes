import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ay serve install` / `ay serve status` print the serve token and share links
// like `ay share` does: in full on a terminal, masked when stdout is not one,
// in full anyway with --show (#636). Status runs for real here on a fresh home
// with no process manager: no daemon, network or real home is touched.

const home = vi.hoisted(() => ({ value: "" }));
vi.mock("os", async () => ({
  ...(await vi.importActual("os")),
  homedir: () => home.value,
}));
const fakeAyrs = vi.hoisted(() => ({
  path: undefined as string | undefined,
  // What the fake binary prints for its args. A shell script would not run on Windows,
  // so `execFile` is mocked (below) instead of writing one.
  exec: undefined as undefined | ((args: string[]) => string),
}));
vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    execFile: ((file: string, ...rest: any[]) => {
      if (file === fakeAyrs.path && fakeAyrs.exec) {
        const cb = rest.at(-1) as (e: Error | null, out: string, err: string) => void;
        const args = Array.isArray(rest[0]) ? (rest[0] as string[]) : [];
        const out = fakeAyrs.exec(args);
        queueMicrotask(() => cb(null, out, ""));
        return {} as any;
      }
      return (actual.execFile as any)(file, ...rest);
    }) as typeof actual.execFile,
  };
});
vi.mock("./rustBinary.ts", async () => ({
  ...(await vi.importActual("./rustBinary.ts")),
  findAyrsBinary: () => fakeAyrs.path,
}));
vi.mock("./nodeRuntime.ts", async () => ({
  ...(await vi.importActual("./nodeRuntime.ts")),
  resolveOxmgrBin: () => null,
}));

// Synthetic secrets only.
const TOK = "ef".repeat(20);
const VIEW = "ab".repeat(32);
const ROOM = "r000000000000";
const viewLink = `https://agent-yes.com/w/#${ROOM}:e1.${VIEW}`;
const leaks = (s: string) => [TOK, VIEW].filter((x) => s.includes(x));

describe("install: --show and the receipt's rule", () => {
  it("takes --show out of the args the daemon gets", async () => {
    const { takeShowFlag } = await import("./serve.ts");
    expect(takeShowFlag(["--webrtc", "--show", "--port", "7432"])).toEqual({
      args: ["--webrtc", "--port", "7432"],
      show: true,
    });
    expect(takeShowFlag(["--port", "7432"])).toEqual({ args: ["--port", "7432"], show: false });
    // --show=<anything> too: it would otherwise persist and push the daemon to TS
    expect(takeShowFlag(["--show=1", "--webrtc", "--show="])).toEqual({
      args: ["--webrtc"],
      show: true,
    });
    expect(takeShowFlag(["--shower"]).show).toBe(false);
    // any spelling leaves the args; a "no" value is not --show
    for (const no of ["--show=0", "--show=false", "--show=no", "--show=OFF"])
      expect(takeShowFlag(["--port", "1", no])).toEqual({ args: ["--port", "1"], show: false });
  });

  it("renders the receipt's secrets in full, or masked with where to find them", async () => {
    const { renderReceiptSecrets } = await import("./serve.ts");
    const base = {
      token: TOK,
      tokenFile: "/h/.serve-token",
      httpish: true,
      portless: false,
      localUrl: null,
      port: 7432,
    };
    const full = renderReceiptSecrets({ ...base, mask: false });
    expect(full).toBe(
      `token: ${TOK}\n\n` +
        `  ay ls   ${TOK}@<host>:7432\n` +
        `  ay remote add <alias> http://${TOK}@<host>:7432\n`,
    );
    const masked = renderReceiptSecrets({ ...base, mask: true });
    expect(leaks(masked)).toEqual([]);
    expect(masked).toBe(
      "token: *** (masked; it is in /h/.serve-token, and `ay serve status --show` prints it)\n\n" +
        "  ay ls   <token>@<host>:7432\n" +
        "  ay remote add <alias> http://<token>@<host>:7432\n",
    );
    const portless = {
      ...base,
      portless: true,
      port: null,
      localUrl: `https://agent-yes.localhost/#k=${TOK}`,
    };
    expect(renderReceiptSecrets({ ...portless, mask: true })).toContain(
      "  web console: https://agent-yes.localhost/#k=***\n",
    );
    expect(renderReceiptSecrets({ ...portless, mask: false })).toContain(`#k=${TOK}`);
    // a WebRTC-only daemon: no HTTP lines
    expect(renderReceiptSecrets({ ...base, httpish: false, mask: true })).toBe(
      "token: *** (masked; it is in /h/.serve-token, and `ay serve status --show` prints it)\n\n",
    );
  });

  it("renders the receipt's room link in full, or masked with how to print it", async () => {
    const { renderReceiptShareLink } = await import("./serve.ts");
    const o = { link: viewLink, minted: true, roomFile: ".share-room-ayrs" };
    const masked = renderReceiptShareLink({ ...o, mask: true });
    expect(leaks(masked)).toEqual([]);
    expect(masked).toContain("(secret masked — `ay serve status --show` prints the link)");
    expect(masked).toContain(`  https://agent-yes.com/w/#${ROOM}:***\n`);
    expect(masked).toContain("delete ~/.agent-yes/.share-room-ayrs to rotate");
    const full = renderReceiptShareLink({ ...o, mask: false, minted: false });
    expect(full).toContain(`  ${viewLink}\n`);
    expect(full).not.toContain("rotate");
  });

  it("masks unless on a terminal or --show; `ay share` decides when it asks", async () => {
    const { receiptMasked } = await import("./serve.ts");
    expect(receiptMasked(undefined, false, false)).toBe(true);
    expect(receiptMasked(undefined, false, true)).toBe(false);
    expect(receiptMasked(undefined, true, false)).toBe(false);
    expect(receiptMasked(true, true, true)).toBe(true);
    expect(receiptMasked(false, false, false)).toBe(false);
  });
});

const AGENT_AMBIENT = [
  "AGENT_YES_PID",
  "AGENT_YES_AGENT_ID",
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CODEX_THREAD_ID",
  "CODEX_SANDBOX",
  "CODEX_CI",
  "ANTIGRAVITY_AGENT",
  "CURSOR_AGENT",
  "GEMINI_CLI",
  "OPENCODE",
  "CI",
  "TERM",
];

describe("ay serve status", () => {
  let dir: string;
  let out = "";
  let savedHome: string | undefined;
  let savedAmbient: Record<string, string | undefined> = {};
  let ttyDesc: PropertyDescriptor | undefined;

  const status = async (...args: string[]) => {
    out = "";
    const { cmdServe } = await import("./serve.ts");
    return cmdServe(["status", ...args]);
  };
  const setTTY = (v: boolean) =>
    Object.defineProperty(process.stdout, "isTTY", {
      value: v,
      configurable: true,
      writable: true,
    });

  beforeEach(async () => {
    savedAmbient = Object.fromEntries(AGENT_AMBIENT.map((k) => [k, process.env[k]]));
    for (const k of AGENT_AMBIENT) delete process.env[k];
    dir = await mkdtemp(path.join(tmpdir(), "ay-serve-secrets-"));
    home.value = dir;
    savedHome = process.env.AGENT_YES_HOME;
    process.env.AGENT_YES_HOME = dir;
    delete process.env.PORTLESS_URL;
    await writeFile(path.join(dir, ".serve-token"), TOK);
    await writeFile(path.join(dir, ".share-link"), viewLink);
    if (globalThis.Bun) vi.spyOn(Bun, "which").mockReturnValue(null);
    else vi.stubGlobal("Bun", { which: () => null });
    ttyDesc = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    setTTY(false);
    vi.spyOn(process.stdout, "write").mockImplementation((s: any) => {
      out += String(s);
      return true;
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (ttyDesc) Object.defineProperty(process.stdout, "isTTY", ttyDesc);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
    for (const k of AGENT_AMBIENT)
      if (savedAmbient[k] === undefined) delete process.env[k];
      else process.env[k] = savedAmbient[k];
    if (savedHome === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = savedHome;
    await rm(dir, { recursive: true, force: true });
  });

  it("piped: the token and links are masked, and it says where the token is", async () => {
    expect(await status()).toBe(0);
    expect(leaks(out)).toEqual([]);
    expect(out).toContain(
      `token:        *** (in ${path.join(dir, ".serve-token")}; --show prints it)`,
    );
    expect(out).toContain(`share link:   https://agent-yes.com/w/#${ROOM}:***`);
    expect(out).toContain("secrets are masked — add --show to print them");
  });

  it("agent PTY shell: still masks secrets unless --show is passed", async () => {
    setTTY(true);
    process.env.AGENT_YES_PID = "1111";
    expect(await status()).toBe(0);
    expect(leaks(out)).toEqual([]);
    expect(out).toContain("secrets are masked — add --show to print them");
    expect(await status("--show")).toBe(0);
    expect(out).toContain(`token:        ${TOK}`);
    expect(out).toContain(`share link:   ${viewLink}`);
  });

  it("--show, or a terminal: in full, as before", async () => {
    expect(await status("--show")).toBe(0);
    expect(out).toContain(`token:        ${TOK}`);
    expect(out).toContain(`share link:   ${viewLink}`);
    expect(out).not.toContain("masked");
    setTTY(true);
    expect(await status()).toBe(0);
    expect(out).toContain(`token:        ${TOK}`);
  });

  it("--json: masked fields and `masked: true`, unless --show", async () => {
    expect(await status("--json")).toBe(0);
    const j = JSON.parse(out);
    expect(j).toMatchObject({
      installed: false,
      hasToken: true,
      shareLink: `https://agent-yes.com/w/#${ROOM}:***`,
      masked: true,
    });
    expect(leaks(out)).toEqual([]);
    expect(await status("--json", "--show")).toBe(0);
    const shown = JSON.parse(out);
    expect(shown).toMatchObject({ shareLink: viewLink, masked: false });
    expect(out).toContain(TOK); // the portless console URL carries it
  });

  it("--show=<v> counts as --show; --show=off does not", async () => {
    expect(await status("--show=1")).toBe(0);
    expect(out).toContain(`token:        ${TOK}`);
    expect(await status("--show=off")).toBe(0);
    expect(leaks(out)).toEqual([]);
  });

  it("--json on a terminal: in full, and masked is false", async () => {
    setTTY(true);
    expect(await status("--json")).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ shareLink: viewLink, masked: false });
  });

  it("--json masked tracks the fields it masks, not the token it never prints", async () => {
    await rm(path.join(dir, ".share-link"));
    vi.stubEnv("PORTLESS_URL", "https://agent-yes.localhost");
    vi.stubEnv("AGENT_YES_PORTLESS_CHILD", "1");
    try {
      expect(await status("--json")).toBe(0);
      // the portless console URL carries the token, so it is masked: masked stays true
      expect(JSON.parse(out)).toMatchObject({ shareLink: null, masked: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("ay serve status --json --show with a native service room", () => {
  let dir: string;
  let savedHome: string | undefined;
  let writes: string[];
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ay-serve-native-"));
    home.value = dir;
    savedHome = process.env.AGENT_YES_HOME;
    process.env.AGENT_YES_HOME = dir;
    delete process.env.PORTLESS_URL;
    await writeFile(path.join(dir, ".serve-token"), TOK);
    if (globalThis.Bun) vi.spyOn(Bun, "which").mockReturnValue(null);
    writes = [];
    vi.spyOn(process.stdout, "write").mockImplementation((c: any) => {
      writes.push(String(c));
      return true;
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    fakeAyrs.path = undefined;
    fakeAyrs.exec = undefined;
    if (savedHome === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = savedHome;
    await rm(dir, { recursive: true, force: true });
  });

  it("keeps the full JSON schema and carries the exact link ayrs reveals", async () => {
    fakeAyrs.path = path.join(dir, "fake-ayrs");
    fakeAyrs.exec = (args) =>
      args.join(" ") === "serve status --show --link-only" ? `${viewLink}\n` : "";
    const { cmdServe } = await import("./serve.ts");
    expect(await cmdServe(["status", "--json", "--show"])).toBe(0);
    const j = JSON.parse(writes.join(""));
    for (const k of ["running", "mode", "reachable", "args", "currentVersion", "hasToken"]) {
      expect(j).toHaveProperty(k);
    }
    expect(j.shareLink).toBe(viewLink);
    expect(j.shareLinkStale).toBe(false);
  });

  it("reports a native service as installed webrtc with its running state next to the link", async () => {
    fakeAyrs.path = path.join(dir, "fake-ayrs");
    fakeAyrs.exec = (args) => {
      const a = args.join(" ");
      if (a === "serve status --show --link-only") return `${viewLink}\n`;
      if (a === "serve status") return "state = running\n";
      return "";
    };
    const { cmdServe, parseNativeRunning } = await import("./serve.ts");
    expect(await cmdServe(["status", "--json", "--show"])).toBe(0);
    const j = JSON.parse(writes.join(""));
    expect(j.shareLink).toBe(viewLink);
    expect(j).toMatchObject({ installed: true, running: true, mode: "webrtc", port: null });
    expect(parseNativeRunning("state = not loaded\n")).toBe(false);
    expect(parseNativeRunning("Active: active (running) since x\n")).toBe(true);
    expect(parseNativeRunning("| 2 | ayrs-serve | online |\n")).toBe(true);
    expect(parseNativeRunning("| 2 | ayrs-serve | stopped |\n")).toBe(false);
  });

  it("does not ask ayrs without --show, and ignores output that is not a link", async () => {
    const { parseRevealedLink } = await import("./serve.ts");
    expect(parseRevealedLink("")).toBeNull();
    expect(parseRevealedLink("state = running\n")).toBeNull();
    expect(parseRevealedLink(`${viewLink}\n`)).toBe(viewLink);
    fakeAyrs.path = path.join(dir, "missing-ayrs");
    const { cmdServe } = await import("./serve.ts");
    expect(await cmdServe(["status", "--json"])).toBe(0);
    expect(JSON.parse(writes.join("")).shareLink).toBeNull();
  });

  it("aligns `ay serve status` and `--json` with a running native WebRTC-only unit on disk", async () => {
    if (process.platform === "darwin") {
      const launchAgents = path.join(dir, "Library", "LaunchAgents");
      await mkdir(launchAgents, { recursive: true });
      await writeFile(
        path.join(launchAgents, "com.snomiao.ayrs-serve.plist"),
        `<plist><dict><key>ProgramArguments</key><array>
          <string>/x/ay</string><string>serve</string>
          <string>--webrtc</string><string>--sighost</string><string>s.agent-yes.com</string>
        </array></dict></plist>`,
      );
    } else if (process.platform === "linux") {
      const systemdDir = path.join(dir, ".config", "systemd", "user");
      await mkdir(systemdDir, { recursive: true });
      await writeFile(
        path.join(systemdDir, "com.snomiao.ayrs-serve.service"),
        `[Service]\nExecStart='/x/ay' 'serve' '--webrtc' '--sighost' 's.agent-yes.com'\n`,
      );
    } else {
      await writeFile(
        path.join(dir, "com.snomiao.ayrs-serve.cmd"),
        `@echo off\r\n:run\r\n"C:\\bin\\ay.exe" "serve" "--webrtc" "--sighost" "s.agent-yes.com" >> log\r\n`,
      );
    }
    await writeFile(
      path.join(dir, ".share-room-ayrs"),
      `webrtc://${ROOM}:e1.${VIEW}@s.agent-yes.com`,
    );
    fakeAyrs.path = path.join(dir, "fake-ayrs");
    fakeAyrs.exec = (args) => (args.join(" ") === "serve status" ? "state = running\n" : "");
    const { cmdServe } = await import("./serve.ts");
    expect(await cmdServe(["status", "--json"])).toBe(0);
    const j = JSON.parse(writes.join(""));
    expect(j).toMatchObject({
      manager: "native",
      installed: true,
      running: true,
      mode: "webrtc",
      port: null,
      args: ["--webrtc", "--sighost", "s.agent-yes.com"],
      shareLink: `https://agent-yes.com/w/#${ROOM}:***`,
      shareLinkStale: false,
    });
    expect(leaks(writes.join(""))).toEqual([]);

    writes = [];
    expect(await cmdServe(["status"])).toBe(0);
    const text = writes.join("");
    expect(text).toContain("installed:    yes (via native)");
    expect(text).toContain("running:      yes");
    expect(text).toContain("mode:         webrtc");
    expect(text).toContain("http api:     none (webrtc-only)");
    expect(leaks(text)).toEqual([]);
  });
});
