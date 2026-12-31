import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { PassThrough } from "stream";

// `ay share` end to end through its CLI shell, with the daemon mocked: no real
// serve daemon, tailscale, portless or network is touched. The room files are
// real, in a throwaway AGENT_YES_HOME, so "never mints" is checked on disk.

const daemon = vi.hoisted(() => ({
  inspectServeDaemon: vi.fn(),
  cmdServe: vi.fn(),
  ayrsServeEnv: () => ({}),
  readDaemonName: vi.fn(),
}));
// `ay share members` probes the room; here it never leaves the process.
const room = vi.hoisted(() => ({ probeWebrtcRoom: vi.fn() }));
vi.mock("./webrtcRemote.ts", () => room);
vi.mock("./serve.ts", () => daemon);
const connect = vi.hoisted(() => ({ cmdConnect: vi.fn() }));
// Pin the invite's temp-file name when a test needs to collide with it.
const fixedTmp = vi.hoisted(() => ({ on: false }));
vi.mock("node:crypto", async (importOriginal) => {
  const orig = await importOriginal<typeof import("node:crypto")>();
  return {
    ...orig,
    randomBytes: ((n: number) =>
      fixedTmp.on ? Buffer.alloc(n, 0xab) : orig.randomBytes(n)) as typeof orig.randomBytes,
  };
});
vi.mock("./remotes.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./remotes.ts")>()),
  cmdConnect: connect.cmdConnect,
}));
// The Rust daemon "exists", so a --webrtc daemon hosts the ayrs room file.
vi.mock("./rustBinary.ts", () => ({
  findAyrsBinary: () => "/x/ayrs",
  ensureAyrsBinary: async () => "/x/ayrs",
}));

// Synthetic secrets only.
const VIEW = "ab".repeat(32);
const JOIN = "cd".repeat(32);
const TOK = "ef".repeat(20);
const ROOM = "r000000000000";
const roomUrl = `webrtc://${ROOM}:e1.${VIEW}@s.agent-yes.com`;
const viewLink = `https://agent-yes.com/w/#${ROOM}:e1.${VIEW}`;
const hostLink = `${viewLink}:j1.${JOIN}`;
const leaks = (text: string) => [VIEW, JOIN, TOK].filter((x) => text.includes(x));

type State = {
  args: string[] | null;
  port: number | null;
  httpUp: boolean;
  running: boolean;
  token: string;
  consoleUrl: string | null;
  manager?: "oxmgr" | "pm2" | "native" | null;
};
const none: State = {
  args: null,
  port: null,
  httpUp: false,
  running: false,
  token: TOK,
  consoleUrl: null,
};
const httpDaemon: State = {
  ...none,
  args: ["--port", "7432"],
  port: 7432,
  httpUp: true,
  running: true,
};
const webrtcDaemon: State = { ...none, args: ["--webrtc"], running: true };
const memberDaemon: State = {
  ...none,
  args: ["--http", "--port", "7432", "--webrtc", hostLink, "--join"],
  port: 7432,
  httpUp: true,
  running: true,
};

let home: string;
let out = "";
let err = "";
let stdoutSpy: ReturnType<typeof vi.spyOn>;
let stderrSpy: ReturnType<typeof vi.spyOn>;
let ttyDesc: PropertyDescriptor | undefined;
let errTtyDesc: PropertyDescriptor | undefined;
let stdinDesc: PropertyDescriptor | undefined;
let savedHome: string | undefined;
let hadBun: boolean;
let savedWhich: unknown;
let savedSpawn: unknown;
let savedName: string | undefined;
const spawn = vi.fn();
// What `ayrs serve join-secret` prints: the host link on stdout, the view link on stderr.
const proc = (stdout: string, stderr = "", code = 0) => ({
  stdout: new Response(stdout).body,
  stderr: new Response(stderr).body,
  exited: Promise.resolve(code),
  kill: vi.fn(),
});

type BunLike = { which?: unknown; spawn?: unknown };
// Under bun, globalThis.Bun is non-configurable but its methods are writable
// (see trayApp.spec.ts); under node there is no Bun at all.
function stubWhich(fn: (bin: string) => string | null) {
  const g = globalThis as { Bun?: BunLike };
  if (!g.Bun)
    Object.defineProperty(globalThis, "Bun", { value: {}, configurable: true, writable: true });
  (globalThis as { Bun: BunLike }).Bun.which = fn;
}

function setTTY(isTTY: boolean) {
  Object.defineProperty(process.stdout, "isTTY", {
    value: isTTY,
    configurable: true,
    writable: true,
  });
}
function setStderrTTY(isTTY: boolean) {
  Object.defineProperty(process.stderr, "isTTY", {
    value: isTTY,
    configurable: true,
    writable: true,
  });
}
// A terminal on stdin that types `text`, read by the real readline.
function typeOnStdin(text: string) {
  const input = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: () => void };
  input.isTTY = true;
  input.setRawMode = () => {};
  Object.defineProperty(process, "stdin", { value: input, configurable: true, writable: true });
  input.write(text);
}

// Both runtimes' room files, so the result does not depend on which runtime
// serveRust.ts picks here (AGENT_YES_NO_RUST, platform).
async function writeRooms() {
  for (const f of [".share-room-ayrs", ".share-room"]) await writeFile(path.join(home, f), roomUrl);
}

async function share(...rest: string[]): Promise<number> {
  const { cmdShare } = await import("./shareCmd.ts");
  return cmdShare(rest);
}

// What a developer's shell may carry, and the commands read: never from here.
const AMBIENT = [
  "AY_JOIN_SECRET",
  "AGENT_YES_NO_RUST",
  "AY_WEBRTC_URL",
  "AGENT_YES_ICE_PUBLIC_IPS",
  "AGENT_YES_ICE_UDP_PORT",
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
let savedAmbient: Record<string, string | undefined> = {};

beforeEach(async () => {
  savedAmbient = Object.fromEntries(AMBIENT.map((k) => [k, process.env[k]]));
  for (const k of AMBIENT) delete process.env[k];
  home = await mkdtemp(path.join(tmpdir(), "ay-share-cmd-"));
  savedHome = process.env.AGENT_YES_HOME;
  process.env.AGENT_YES_HOME = home;
  hadBun = "Bun" in globalThis;
  savedWhich = (globalThis as { Bun?: BunLike }).Bun?.which;
  savedSpawn = (globalThis as { Bun?: BunLike }).Bun?.spawn;
  stubWhich(() => null); // no tailscale, no portless
  spawn.mockReset();
  (globalThis as { Bun: BunLike }).Bun.spawn = spawn;
  savedName = process.env.AY_NAME;
  delete process.env.AY_NAME;
  connect.cmdConnect.mockReset();
  ttyDesc = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  errTtyDesc = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  stdinDesc = Object.getOwnPropertyDescriptor(process, "stdin");
  setTTY(false);
  setStderrTTY(false);
  out = "";
  err = "";
  stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((s: any) => {
    out += String(s);
    return true;
  });
  stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((s: any) => {
    err += String(s);
    return true;
  });
  daemon.inspectServeDaemon.mockReset();
  daemon.cmdServe.mockReset();
  daemon.readDaemonName.mockReset();
  daemon.readDaemonName.mockResolvedValue(null);
  room.probeWebrtcRoom.mockReset();
});

afterEach(async () => {
  stdoutSpy.mockRestore();
  stderrSpy.mockRestore();
  if (ttyDesc) Object.defineProperty(process.stdout, "isTTY", ttyDesc);
  else delete (process.stdout as { isTTY?: boolean }).isTTY;
  if (errTtyDesc) Object.defineProperty(process.stderr, "isTTY", errTtyDesc);
  else delete (process.stderr as { isTTY?: boolean }).isTTY;
  if (stdinDesc) Object.defineProperty(process, "stdin", stdinDesc);
  if (hadBun) {
    (globalThis as { Bun: BunLike }).Bun.which = savedWhich;
    (globalThis as { Bun: BunLike }).Bun.spawn = savedSpawn;
  } else delete (globalThis as { Bun?: BunLike }).Bun;
  if (savedName === undefined) delete process.env.AY_NAME;
  else process.env.AY_NAME = savedName;
  for (const k of AMBIENT)
    if (savedAmbient[k] === undefined) delete process.env[k];
    else process.env[k] = savedAmbient[k];
  if (savedHome === undefined) delete process.env.AGENT_YES_HOME;
  else process.env.AGENT_YES_HOME = savedHome;
  await rm(home, { recursive: true, force: true });
});

describe("bare `ay share`", () => {
  it("prints help and the status, reads only, and exits 0", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(none);
    expect(await share()).toBe(0);
    expect(out).toContain("Usage: ay share");
    expect(out).toContain("This machine:\ndaemon:    not installed\n");
    expect(daemon.inspectServeDaemon).toHaveBeenCalled();
    expect(daemon.cmdServe).not.toHaveBeenCalled();
    expect(await readdir(home)).toEqual([]); // no room, no token minted
  });

  it("never prompts, even on a terminal with nothing shared", async () => {
    setTTY(true);
    daemon.inspectServeDaemon.mockResolvedValue(none);
    expect(await share()).toBe(0);
    expect(out).not.toContain("How should this machine be shared?");
    expect(await readdir(home)).toEqual([]);
  });

  it("shows the room of a --webrtc daemon, masked when piped", async () => {
    await writeRooms();
    daemon.inspectServeDaemon.mockResolvedValue(webrtcDaemon);
    expect(await share()).toBe(0);
    expect(out).toContain(
      `webrtc:    on  https://agent-yes.com/w/#${ROOM}:***  (owner of room ${ROOM})`,
    );
    expect(leaks(out)).toEqual([]);
  });
});

describe("ay share ls / status", () => {
  it("--json when piped: every secret masked, member role and room id", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(memberDaemon);
    expect(await share("ls", "--json")).toBe(0);
    const r = JSON.parse(out);
    expect(r.masked).toBe(true);
    expect(r.shares.find((s: any) => s.protocol === "webrtc")).toMatchObject({
      state: "on",
      role: "member",
      room: ROOM,
      url: `https://agent-yes.com/w/#${ROOM}:***`,
    });
    expect(leaks(out + err)).toEqual([]);
  });

  it("masks every secret in an agent PTY shell even when stdout.isTTY is true", async () => {
    setTTY(true);
    process.env.AGENT_YES_PID = "1111";
    daemon.inspectServeDaemon.mockResolvedValue(memberDaemon);
    expect(await share("ls")).toBe(0);
    expect(out).toContain("local:     on  http://127.0.0.1:7432/#k=***\n");
    expect(out).toContain(`webrtc:    on  https://agent-yes.com/w/#${ROOM}:***`);
    expect(out).toContain("secrets are masked — add --show to print them");
    expect(leaks(out + err)).toEqual([]);

    out = "";
    err = "";
    expect(await share("ls", "--json")).toBe(0);
    expect(JSON.parse(out).masked).toBe(true);
    expect(leaks(out + err)).toEqual([]);

    out = "";
    err = "";
    expect(await share("ls", "--show")).toBe(0);
    expect(out).toContain(`#k=${TOK}`);
    expect(out).toContain(hostLink);
  });

  it("masks every secret when TERM=dumb on a PTY unless --show is passed", async () => {
    setTTY(true);
    process.env.TERM = "dumb";
    daemon.inspectServeDaemon.mockResolvedValue(memberDaemon);
    expect(await share("ls")).toBe(0);
    expect(out).toContain("local:     on  http://127.0.0.1:7432/#k=***\n");
    expect(out).toContain(`webrtc:    on  https://agent-yes.com/w/#${ROOM}:***`);
    expect(leaks(out + err)).toEqual([]);
  });

  it("reports a running WebRTC-only native ayrs-serve service accurately", async () => {
    await writeFile(path.join(home, ".share-room-ayrs"), roomUrl);
    daemon.inspectServeDaemon.mockResolvedValue({
      ...none,
      args: ["--webrtc", "--sighost", "s.agent-yes.com"],
      port: null,
      httpUp: false,
      running: true,
      manager: "native",
    });
    expect(await share("ls")).toBe(0);
    expect(out).toContain("daemon:    ay serve --webrtc --sighost s.agent-yes.com — running\n");
    expect(out).toContain("http:      off\n");
    expect(out).toContain("local:     off\n");
    expect(out).toContain(
      `webrtc:    on  https://agent-yes.com/w/#${ROOM}:***  (owner of room ${ROOM})\n`,
    );
    expect(out).not.toContain("7432");
    expect(leaks(out + err)).toEqual([]);
  });

  it("on a terminal it prints the links in full, like before — not the join secret", async () => {
    setTTY(true);
    daemon.inspectServeDaemon.mockResolvedValue(memberDaemon);
    expect(await share("ls")).toBe(0);
    expect(out).toContain(`local:     on  http://127.0.0.1:7432/#k=${TOK}`);
    expect(out).toContain(viewLink);
    expect(out).not.toContain(JOIN);
  });

  it("--show prints everything in full when piped", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(memberDaemon);
    expect(await share("ls", "--show")).toBe(0);
    expect(out).toContain(`#k=${TOK}`);
    expect(out).toContain(hostLink);
  });

  it("status is ls", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(httpDaemon);
    expect(await share("ls")).toBe(0);
    const ls = out;
    out = "";
    expect(await share("status")).toBe(0);
    expect(out).toBe(ls);
  });

  it("exits 1 when nothing is shared", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(none);
    expect(await share("ls")).toBe(1);
    expect(out).toContain("nothing is shared");
  });

  it("an env-room member gets no link from this machine's room file", async () => {
    await writeRooms();
    daemon.inspectServeDaemon.mockResolvedValue({ ...webrtcDaemon, args: ["--webrtc", "--join"] });
    expect(await share("ls", "--show")).toBe(0);
    expect(out).not.toContain(ROOM);
    expect(out).toContain("AY_ROOM_URL");
  });
});

describe("errors", () => {
  it("an unknown subcommand", async () => {
    expect(await share("frobnicate")).toBe(1);
    expect(err).toContain("ay share: unknown subcommand in argument 1 (--show prints it)");
    expect(daemon.inspectServeDaemon).not.toHaveBeenCalled();
  });

  it("`new` with no mode and no terminal", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(none);
    expect(await share("new")).toBe(1);
    expect(err).toContain("ay share new: pick a mode");
  });

  it("--help", async () => {
    expect(await share("--help")).toBe(0);
    expect(out).toContain("ay share new <mode>");
  });
});

describe("ay share new <mode>", () => {
  it("webrtc --json when piped: url masked, masked:true, nothing installed", async () => {
    await writeRooms();
    daemon.inspectServeDaemon.mockResolvedValue(webrtcDaemon);
    expect(await share("new", "webrtc", "--json")).toBe(0);
    expect(JSON.parse(out)).toEqual({
      mode: "webrtc",
      url: `https://agent-yes.com/w/#${ROOM}:***`,
      masked: true,
    });
    expect(daemon.cmdServe).not.toHaveBeenCalled();
  });

  it("the legacy `ay share webrtc --show` prints the link in full", async () => {
    await writeRooms();
    daemon.inspectServeDaemon.mockResolvedValue(webrtcDaemon);
    expect(await share("webrtc", "--json", "--show")).toBe(0);
    expect(JSON.parse(out)).toEqual({ mode: "webrtc", url: viewLink, masked: false });
  });

  it("local -y when piped: installs with a masked receipt, prints a masked URL", async () => {
    daemon.inspectServeDaemon.mockResolvedValueOnce(none).mockResolvedValueOnce(httpDaemon);
    daemon.cmdServe.mockResolvedValue(0);
    expect(await share("new", "local", "-y")).toBe(0);
    expect(err).toContain("$ ay serve install --port 7432");
    expect(daemon.cmdServe).toHaveBeenCalledWith(["install", "--port", "7432"], {
      maskSecrets: true,
      stdoutToStderr: false,
    });
    expect(out).toContain("http://127.0.0.1:7432/#k=***");
    expect(out).toContain("ay share new local --show");
    expect(leaks(out + err)).toEqual([]);
  });

  it("local -y on a terminal: the receipt and the URL in full", async () => {
    setTTY(true);
    daemon.inspectServeDaemon.mockResolvedValueOnce(none).mockResolvedValueOnce(httpDaemon);
    daemon.cmdServe.mockResolvedValue(0);
    expect(await share("local", "-y")).toBe(0);
    expect(daemon.cmdServe).toHaveBeenCalledWith(["install", "--port", "7432"], {
      maskSecrets: false,
      stdoutToStderr: false,
    });
    expect(out).toContain(`ay connect 'http://127.0.0.1:7432/#k=${TOK}'`);
  });

  it("the install command it shows masks a member's join secret, but installs the real one", async () => {
    const down = { ...memberDaemon, args: ["--webrtc", hostLink, "--join"], httpUp: false };
    daemon.inspectServeDaemon.mockResolvedValueOnce(down).mockResolvedValueOnce(memberDaemon);
    daemon.cmdServe.mockResolvedValue(0);
    expect(await share("new", "local", "-y")).toBe(0);
    expect(leaks(err)).toEqual([]);
    expect(err).toContain(`--webrtc https://agent-yes.com/w/#${ROOM}:*** --join`);
    expect(daemon.cmdServe.mock.calls[0]![0]).toContain(hostLink);
  });

  it("declined (no terminal, no -y): changes nothing", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(none);
    expect(await share("new", "local")).toBe(1);
    expect(err).toContain("not changed — run the command above, then `ay share new local`\n");
    expect(daemon.cmdServe).not.toHaveBeenCalled();
  });

  it("declined with a masked secret in the command: says how to see it", async () => {
    daemon.inspectServeDaemon.mockResolvedValue({ ...memberDaemon, httpUp: false });
    expect(await share("new", "local")).toBe(1);
    expect(err).toContain("(its secrets are masked here; `--show` prints them)");
    expect(leaks(err)).toEqual([]);
  });
});

describe("nothing secret in what a rejected argument echoes", () => {
  // Every path that turns a stray argument into an error message.
  const paths: string[][] = [
    ["ls", hostLink],
    ["status", hostLink],
    ["new", hostLink],
    ["new", "webrtc", hostLink],
    ["webrtc", hostLink],
    [hostLink],
    // a bare serve token matches no secret pattern; it must not be echoed either
    ["new", TOK],
    ["ls", TOK],
    [TOK],
    ["invite", hostLink],
    ["join", "./inv.txt", hostLink],
  ];
  for (const argv of paths)
    it(`ay share ${argv.join(" ").replace(hostLink, "<link>").replace(TOK, "<token>")}`, async () => {
      expect(await share(...argv)).toBe(1);
      expect(err).toMatch(/^ay share: (unexpected argument|unknown (mode|subcommand))/);
      expect(err).toContain("(--show prints it)");
      expect(leaks(out + err)).toEqual([]);
      expect(daemon.inspectServeDaemon).not.toHaveBeenCalled();
    });

  it("--show echoes it as typed", async () => {
    expect(await share("ls", hostLink, "--show")).toBe(1);
    expect(err).toContain(hostLink);
  });
});

describe("--json keeps stdout one JSON document", () => {
  it("the install receipt goes to stderr", async () => {
    daemon.inspectServeDaemon.mockResolvedValueOnce(none).mockResolvedValueOnce(httpDaemon);
    // Like the real install: the receipt goes to stdout unless told otherwise.
    daemon.cmdServe.mockImplementation(async (_argv: string[], o: { stdoutToStderr?: boolean }) => {
      (o.stdoutToStderr ? process.stderr : process.stdout).write(`token: ***\ninstalled\n`);
      return 0;
    });
    expect(await share("new", "local", "-y", "--json")).toBe(0);
    expect(daemon.cmdServe).toHaveBeenCalledWith(["install", "--port", "7432"], {
      maskSecrets: true,
      stdoutToStderr: true,
    });
    expect(JSON.parse(out)).toEqual({
      mode: "local",
      url: "http://127.0.0.1:7432/#k=***",
      masked: true,
    });
    expect(err).toContain("installed");
  });
});

describe("interactive prompts, through the real readline", () => {
  it("--json on a terminal: the [y/N] goes to stderr, stdout stays one JSON document", async () => {
    setTTY(true);
    setStderrTTY(true);
    typeOnStdin("y\n");
    daemon.inspectServeDaemon.mockResolvedValueOnce(none).mockResolvedValueOnce(httpDaemon);
    daemon.cmdServe.mockResolvedValue(0);
    expect(await share("new", "local", "--json")).toBe(0);
    expect(err).toContain("run this? [y/N]: ");
    expect(JSON.parse(out)).toEqual({
      mode: "local",
      url: `http://127.0.0.1:7432/#k=${TOK}`,
      masked: false,
    });
    expect(daemon.cmdServe).toHaveBeenCalledWith(["install", "--port", "7432"], {
      maskSecrets: false,
      stdoutToStderr: true,
    });
  });

  it("--json piped: still asks on a terminal stderr, and a no changes nothing", async () => {
    setStderrTTY(true); // stdout is a pipe (into jq, say)
    typeOnStdin("n\n");
    daemon.inspectServeDaemon.mockResolvedValue(none);
    expect(await share("new", "local", "--json")).toBe(1);
    expect(err).toContain("run this? [y/N]: ");
    expect(out).toBe("");
    expect(daemon.cmdServe).not.toHaveBeenCalled();
  });

  it("--json: the mode picker asks on stderr", async () => {
    setTTY(true);
    setStderrTTY(true);
    typeOnStdin("1\n"); // local — already served, so no install to confirm
    daemon.inspectServeDaemon.mockResolvedValue(httpDaemon);
    expect(await share("new", "--json")).toBe(0);
    expect(err).toContain("How should this machine be shared?");
    expect(err).toContain("choose [1]: ");
    expect(JSON.parse(out)).toMatchObject({ mode: "local" });
  });

  it("without --json the prompt stays on stdout", async () => {
    setTTY(true);
    typeOnStdin("y\n");
    daemon.inspectServeDaemon.mockResolvedValueOnce(none).mockResolvedValueOnce(httpDaemon);
    daemon.cmdServe.mockResolvedValue(0);
    expect(await share("new", "local")).toBe(0);
    expect(out).toContain("run this? [y/N]: ");
    expect(out).toContain(`ay connect 'http://127.0.0.1:7432/#k=${TOK}'`);
  });
});

describe("ay share invite", () => {
  const mode = async (f: string) => (await stat(f)).mode & 0o777;

  it("writes the view link to a 0600 file and prints only its path", async () => {
    await writeRooms();
    daemon.inspectServeDaemon.mockResolvedValue(webrtcDaemon);
    expect(await share("invite")).toBe(0);
    const file = path.join(home, "share-invite-viewer.txt");
    expect(out).toBe(file + "\n");
    expect(await readFile(file, "utf-8")).toBe(viewLink + "\n");
    if (process.platform !== "win32") expect(await mode(file)).toBe(0o600);
    expect(err).toContain(`wrote the view link for room ${ROOM}`);
    expect(leaks(out + err)).toEqual([]);
    expect(daemon.inspectServeDaemon).toHaveBeenCalled();
  });

  it("--show prints the link; an earlier invite at --out is replaced at 0600", async () => {
    await writeRooms();
    daemon.inspectServeDaemon.mockResolvedValue(webrtcDaemon);
    const file = path.join(home, "v.txt");
    await writeFile(file, `${viewLink}\n`, { mode: 0o644 });
    await chmod(file, 0o644);
    expect(await share("invite", "--out", file, "--show")).toBe(0);
    expect(out).toBe(viewLink + "\n");
    expect(await readFile(file, "utf-8")).toBe(viewLink + "\n");
    if (process.platform !== "win32") expect(await mode(file)).toBe(0o600);
  });

  it("--member on a member reuses its host link and runs nothing", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(memberDaemon);
    expect(await share("invite", "--member", "--name", "beta")).toBe(0);
    const file = path.join(home, "share-invite-member.json");
    expect(out).toBe(file + "\n");
    expect(JSON.parse(await readFile(file, "utf-8"))).toEqual({
      version: 1,
      roomUrl: hostLink,
      memberName: "beta",
    });
    expect(spawn).not.toHaveBeenCalled();
    expect(err).not.toContain("minted");
    expect(leaks(out + err)).toEqual([]);
  });

  it("the first --member mint changes the room, so it says how and asks; -y mints", async () => {
    await writeRooms();
    daemon.inspectServeDaemon.mockResolvedValue(webrtcDaemon);
    spawn.mockReturnValue(
      proc(`AY_ROOM=${hostLink}\n`, `Viewers use the view link: ${viewLink}\n`),
    );
    // no terminal, no -y: refuse, with the effect spelled out
    expect(await share("invite", "--member")).toBe(1);
    expect(err).toContain(`room ${ROOM} has no join secret yet`);
    expect(err).toContain("rejected until they re-join with the new invite");
    expect(err).toContain("$ ayrs serve join-secret");
    expect(err).toContain("not minted — the room is unchanged; -y mints it");
    expect(spawn).not.toHaveBeenCalled();
    err = "";
    expect(await share("invite", "--member", "-y")).toBe(0);
    expect(spawn.mock.calls[0]![0]).toEqual(["/x/ayrs", "serve", "join-secret"]);
    expect(
      JSON.parse(await readFile(path.join(home, "share-invite-member.json"), "utf-8")),
    ).toEqual({ version: 1, roomUrl: hostLink });
    expect(err).toContain("minted the room's join secret");
    expect(leaks(out + err)).toEqual([]);
  });

  it("asks on a terminal; a stray AY_JOIN_SECRET neither skips the gate nor reaches ayrs", async () => {
    await writeRooms();
    daemon.inspectServeDaemon.mockResolvedValue(webrtcDaemon);
    spawn.mockImplementation(() => proc(`AY_ROOM=${hostLink}\n`)); // fresh streams per run
    setTTY(true);
    typeOnStdin("y\n");
    expect(await share("invite", "--member")).toBe(0);
    expect(out).toContain("run this? [y/N]: ");
    out = "";
    err = "";
    expect(spawn.mock.calls[0]![1].env.AY_JOIN_SECRET).toBeUndefined();
    process.env.AY_JOIN_SECRET = "j1." + "ee".repeat(32); // another room's, say
    setTTY(false);
    expect(await share("invite", "--member")).toBe(1); // still the room's first mint
    expect(err).toContain("has no join secret yet");
    spawn.mockClear();
    expect(await share("invite", "--member", "-y")).toBe(0);
    expect(spawn.mock.calls[0]![1].env.AY_JOIN_SECRET).toBeUndefined();
  });

  it("--member for a room named on the args passes it in ayrs's env, not its argv", async () => {
    await writeFile(path.join(home, `.share-join-${ROOM}`), "j1.x"); // already minted
    daemon.inspectServeDaemon.mockResolvedValue({ ...webrtcDaemon, args: ["--webrtc", viewLink] });
    spawn.mockReturnValue(proc(`AY_ROOM=${hostLink}\n`));
    expect(await share("invite", "--member")).toBe(0);
    const [argv, opts] = spawn.mock.calls[0]!;
    expect(argv).toEqual(["/x/ayrs", "serve", "--webrtc=", "join-secret"]);
    expect(opts.env.AY_WEBRTC_URL).toContain(ROOM);
    expect(err).not.toContain("minted");
  });

  it("a bad --out fails before anything is minted", async () => {
    await writeRooms();
    daemon.inspectServeDaemon.mockResolvedValue(webrtcDaemon);
    const notADir = path.join(home, "plain.txt");
    await writeFile(notADir, "x");
    expect(await share("invite", "--member", "-y", "--out", path.join(notADir, "m.json"))).toBe(1);
    expect(err).toContain("ay share invite: cannot write");
    expect(spawn).not.toHaveBeenCalled();
    expect(daemon.inspectServeDaemon).not.toHaveBeenCalled();
  });

  it("a failing `ayrs serve join-secret` is reported with its links masked", async () => {
    await writeRooms();
    daemon.inspectServeDaemon.mockResolvedValue(webrtcDaemon);
    spawn.mockReturnValue(proc("", `refusing room ${hostLink}\n`, 1));
    expect(await share("invite", "--member", "-y")).toBe(1);
    expect(err).toContain(`ay share invite: \`ayrs serve join-secret\` failed: refusing room`);
    expect(leaks(err)).toEqual([]);
    expect(await readdir(home)).not.toContain("share-invite-member.json");
  });

  it("refuses without a room, an unminted room, or a TypeScript-only daemon", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(none);
    expect(await share("invite")).toBe(1);
    expect(err).toContain("shares no WebRTC room");
    err = "";
    daemon.inspectServeDaemon.mockResolvedValue(webrtcDaemon); // no room file
    expect(await share("invite", "--member")).toBe(1);
    expect(err).toContain("not minted yet");
    err = "";
    expect(await share("invite")).toBe(1);
    expect(err).toContain("not minted yet");
    err = "";
    daemon.inspectServeDaemon.mockResolvedValue({
      ...webrtcDaemon,
      args: ["--webrtc", "--no-rust"],
    });
    expect(await share("invite", "--member")).toBe(1);
    expect(err).toContain("need the Rust daemon");
    err = "";
    daemon.inspectServeDaemon.mockResolvedValue({
      ...webrtcDaemon,
      args: ["--webrtc", viewLink, "--no-rust"],
    });
    expect(await share("invite", "--member", "-y")).toBe(1); // a room on the args too
    expect(err).toContain("need the Rust daemon");
    err = "";
    daemon.inspectServeDaemon.mockResolvedValue({ ...webrtcDaemon, args: ["--webrtc", "--join"] });
    expect(await share("invite")).toBe(1);
    expect(err).toContain("AY_ROOM_URL");
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("ay share join", () => {
  it("from an invite file: installs as a member, then saves the view link as `fleet`", async () => {
    const file = path.join(home, "inv.txt");
    await writeFile(file, `AY_ROOM=${hostLink}\n`);
    daemon.inspectServeDaemon.mockResolvedValue(none);
    daemon.cmdServe.mockResolvedValue(0);
    connect.cmdConnect.mockResolvedValue(0);
    expect(await share("join", file, "--name", "beta", "-y")).toBe(0);
    expect(daemon.cmdServe).toHaveBeenCalledWith(
      ["install", "--webrtc", hostLink, "--join", "--port", "7432"],
      { maskSecrets: true },
    );
    expect(process.env.AY_NAME).toBe("beta");
    expect(connect.cmdConnect).toHaveBeenCalledWith([viewLink, "fleet"]);
    expect(err).toContain(
      `$ AY_NAME=beta ay serve install --webrtc 'https://agent-yes.com/w/#${ROOM}:***' --join --port 7432`,
    );
    expect(leaks(out + err)).toEqual([]);
  });

  it("a link argument, another port and alias, over an existing daemon", async () => {
    setTTY(true);
    daemon.inspectServeDaemon.mockResolvedValue(httpDaemon);
    daemon.cmdServe.mockResolvedValue(0);
    connect.cmdConnect.mockResolvedValue(0);
    expect(await share("join", hostLink, "--port", "9000", "--alias", "lab", "-y")).toBe(0);
    expect(err).toContain("the serve daemon runs `ay serve --port 7432`;\njoining replaces it");
    expect(daemon.cmdServe).toHaveBeenCalledWith(
      ["install", "--webrtc", hostLink, "--join", "--port", "9000"],
      { maskSecrets: false },
    );
    expect(connect.cmdConnect).toHaveBeenCalledWith([viewLink, "lab"]);
    expect(process.env.AY_NAME).toBeUndefined();
  });

  it("stops when the install fails", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(none);
    daemon.cmdServe.mockResolvedValue(3);
    expect(await share("join", hostLink, "-y")).toBe(3);
    expect(connect.cmdConnect).not.toHaveBeenCalled();
  });

  it("declined: nothing runs, and it says the commands were masked", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(none);
    expect(await share("join", hostLink)).toBe(1);
    expect(err).toContain(
      "not changed — run the commands above yourself (their secrets are masked",
    );
    expect(daemon.cmdServe).not.toHaveBeenCalled();
    err = "";
    expect(await share("join", hostLink, "--show")).toBe(1);
    expect(err).toContain(hostLink);
    expect(err).toContain("not changed — run the commands above yourself\n");
  });

  it("refuses a view link, a non-link and an empty file", async () => {
    expect(await share("join", viewLink, "-y")).toBe(1);
    expect(err).toContain("that is a view link");
    err = "";
    expect(await share("join", "not-a-link", "-y")).toBe(1);
    expect(err).toContain("not a room link");
    err = "";
    const empty = path.join(home, "empty.txt");
    await writeFile(empty, "\n");
    expect(await share("join", empty, "-y")).toBe(1);
    expect(err).toContain(`${empty} holds no room link or member invite`);
    err = "";
    // a file holding some other secret: name the file, never echo what it holds
    const token = path.join(home, "token.txt");
    await writeFile(token, TOK + "\n");
    expect(await share("join", token, "-y")).toBe(1);
    expect(err).toContain(`${token} holds no room link`);
    err = "";
    const view = path.join(home, "view.txt");
    await writeFile(view, viewLink + "\n");
    expect(await share("join", view, "-y")).toBe(1);
    expect(err).toContain(`${view} holds a view link`);
    expect(daemon.inspectServeDaemon).not.toHaveBeenCalled();
    expect(leaks(err)).toEqual([]);
  });

  it("from the JSON invite: its memberName names the host, --name overrides", async () => {
    const file = path.join(home, "inv.json");
    await writeFile(file, JSON.stringify({ version: 1, roomUrl: hostLink, memberName: "gamma" }));
    daemon.inspectServeDaemon.mockResolvedValue(none);
    daemon.cmdServe.mockResolvedValue(0);
    connect.cmdConnect.mockResolvedValue(0);
    expect(await share("join", file, "-y")).toBe(0);
    expect(process.env.AY_NAME).toBe("gamma");
    expect(daemon.cmdServe.mock.calls[0]![0]).toContain(hostLink);
    expect(await share("join", file, "--name", "delta", "-y")).toBe(0);
    expect(process.env.AY_NAME).toBe("delta");
    expect(leaks(out + err)).toEqual([]);
  });

  it("keeps the daemon's port, and says when it replaces a saved remote", async () => {
    await writeFile(
      path.join(home, "remotes.yaml"),
      `remotes:\n  fleet:\n    url: webrtc://r111111111111:e1.x@s.example.com\n    token: ""\n`,
    );
    daemon.inspectServeDaemon.mockResolvedValue({ ...httpDaemon, args: ["--port", "9000"] });
    daemon.cmdServe.mockResolvedValue(0);
    connect.cmdConnect.mockResolvedValue(0);
    expect(await share("join", hostLink, "-y")).toBe(0);
    expect(daemon.cmdServe.mock.calls[0]![0]).toEqual([
      "install",
      "--webrtc",
      hostLink,
      "--join",
      "--port",
      "9000",
    ]);
    expect(err).toContain("save the room as remote 'fleet' (replacing the remote of that name)");
  });
});

describe("review hardening (#632)", () => {
  it("a temp-name collision leaves the other file alone", async () => {
    await writeRooms();
    daemon.inspectServeDaemon.mockResolvedValue(webrtcDaemon);
    const file = path.join(home, "v.txt");
    const theirs = `${file}.${"ab".repeat(8)}.tmp`;
    await writeFile(theirs, "someone else's\n");
    fixedTmp.on = true;
    try {
      expect(await share("invite", "--out", file)).toBe(1);
    } finally {
      fixedTmp.on = false;
    }
    expect(err).toContain("ay share invite: cannot write");
    expect(await readFile(theirs, "utf-8")).toBe("someone else's\n");
  });

  it("--out: a directory, or someone else's file without -y, is refused before any mint", async () => {
    await writeRooms();
    daemon.inspectServeDaemon.mockResolvedValue(webrtcDaemon);
    spawn.mockImplementation(() => proc(`AY_ROOM=${hostLink}\n`));
    expect(await share("invite", "--member", "-y", "--out", home)).toBe(1);
    expect(err).toContain(`${home} is a directory`);
    const notes = path.join(home, "notes.txt");
    await writeFile(notes, "my notes\n");
    err = "";
    expect(await share("invite", "--member", "-y", "--out", notes)).toBe(0); // -y replaces it
    err = "";
    await writeFile(notes, "my notes\n");
    expect(await share("invite", "--out", notes)).toBe(1);
    expect(err).toContain("exists and is not an `ay share invite` file — -y replaces it");
    expect(await readFile(notes, "utf-8")).toBe("my notes\n");
    expect(spawn).toHaveBeenCalledTimes(1); // only the -y run minted
  });

  it("no WebRTC on the daemon: no invite, even with an old room file on disk", async () => {
    await writeRooms();
    daemon.inspectServeDaemon.mockResolvedValue(httpDaemon);
    expect(await share("invite")).toBe(1);
    expect(err).toContain("this machine shares no WebRTC room");
    expect(out).toBe("");
  });

  it("an empty .share-join file is no secret: the first-mint gate still asks", async () => {
    await writeRooms();
    await writeFile(path.join(home, `.share-join-${ROOM}`), "  \n");
    daemon.inspectServeDaemon.mockResolvedValue(webrtcDaemon);
    expect(await share("invite", "--member")).toBe(1);
    expect(err).toContain("has no join secret yet");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("join checks its input before installing anything", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(none);
    const bad = path.join(home, "bad.json");
    await writeFile(
      bad,
      JSON.stringify({ version: 1, roomUrl: `https://agent-yes.com/w/#${ROOM}:e1.${VIEW}:j1.abc` }),
    );
    expect(await share("join", bad, "-y")).toBe(1);
    expect(err).toContain(`${bad} holds a malformed member link`);
    err = "";
    expect(await share("join", "./missing.json", "-y")).toBe(1);
    expect(err).toContain("no such file (--show prints the argument)");
    err = "";
    expect(await share("join", "./missing.json", "--show", "-y")).toBe(1);
    expect(err).toContain("no such file: ./missing.json");
    err = "";
    expect(await share("join", TOK, "-y")).toBe(1); // a token is not named
    expect(err).toContain("not a room link (--show prints what was given)");
    err = "";
    expect(await share("join", hostLink, "--port")).toBe(1);
    expect(err).toContain("--port needs a value");
    err = "";
    expect(await share("join", hostLink, "--port", "1", "--port", "2")).toBe(1);
    expect(err).toContain("--port given more than once");
    err = "";
    expect(await share("join", hostLink, "--port", "0", "-y")).toBe(1);
    expect(err).toContain("--port needs a port number (1-65535)");
    expect(daemon.cmdServe).not.toHaveBeenCalled();
    expect(leaks(out + err)).toEqual([]);
  });

  it("a member name with a space reaches AY_NAME, and the shown command quotes it", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(memberDaemon);
    expect(await share("invite", "--member", "--name", "two words")).toBe(0);
    const file = path.join(home, "share-invite-member.json");
    daemon.inspectServeDaemon.mockResolvedValue(none);
    daemon.cmdServe.mockResolvedValue(0);
    connect.cmdConnect.mockResolvedValue(0);
    err = "";
    expect(await share("join", file, "-y")).toBe(0);
    expect(err).toContain(`$ AY_NAME='two words' ay serve install`);
    expect(process.env.AY_NAME).toBe("two words");
  });

  it("ay connect failing after the install is reported as a failure", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(none);
    daemon.cmdServe.mockResolvedValue(0);
    connect.cmdConnect.mockResolvedValue(1);
    expect(await share("join", hostLink, "-y")).toBe(1);
    expect(daemon.cmdServe).toHaveBeenCalled();
  });

  it("under pm2, says that pm2 keeps the member link", async () => {
    daemon.inspectServeDaemon
      .mockResolvedValueOnce(none)
      .mockResolvedValueOnce({ ...memberDaemon, manager: "pm2" });
    daemon.cmdServe.mockResolvedValue(0);
    connect.cmdConnect.mockResolvedValue(0);
    expect(await share("join", hostLink, "-y")).toBe(0);
    expect(err).toContain(
      "note: under pm2 the daemon runs as `ay serve --webrtc <member link> --join`",
    );
    expect(err).toContain("any\nlocal user can see the member link with ps");
  });
});

describe("join never echoes an argument it can't use (#632 re-review)", () => {
  // Each looks like a path (a separator) yet carries a secret.
  const inputs: [string, string][] = [
    ["a link pasted without its scheme", `agent-yes.com/w/#${ROOM}:e1.${VIEW}:j1.${JOIN}`],
    ["a scheme typo", `htps://agent-yes.com/w/#${ROOM}:e1.${VIEW}:j1.${JOIN}`],
    ["a key=value link without room=", `https://agent-yes.com/room/#s=e1.${VIEW}&j=j1.${JOIN}`],
    ["an http console link", `http://127.0.0.1:7432/#k=${TOK}`],
    ["a token holding a slash", `${TOK}/${JOIN}`],
  ];
  for (const [what, arg] of inputs)
    it(what, async () => {
      expect(await share("join", arg, "-y")).toBe(1);
      expect(err).toMatch(
        /no such file \(--show prints the argument\)|--show prints what was given/,
      );
      expect(leaks(out + err)).toEqual([]);
      expect(daemon.cmdServe).not.toHaveBeenCalled();
    });
});

describe("invite --out never takes a link (#632 final review)", () => {
  it("refuses a room link as --out: no directory named after it, nothing printed", async () => {
    await writeRooms();
    daemon.inspectServeDaemon.mockResolvedValue(webrtcDaemon);
    const before = await readdir(home);
    expect(await share("invite", "--out", hostLink)).toBe(1);
    expect(err).toBe(
      "ay share: --out takes a file path, not a link\n  run 'ay share --help' for usage\n",
    );
    expect(out).toBe("");
    expect(await readdir(home)).toEqual(before);
    expect(daemon.inspectServeDaemon).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// ay share members / edit / rm
// ---------------------------------------------------------------------------

const memberProbe = (name: string, peer: string, o: Record<string, unknown> = {}) => ({
  member: { peer, name },
  self: false,
  dialed: true,
  connected: true,
  error: null,
  ls: [{ pid: 1111 }],
  version: { version: "1.2.3" },
  host: { hostname: name, platform: "linux", arch: "x64" },
  ...o,
});

describe("ay share members", () => {
  it("needs a room this machine hosts and can read", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(httpDaemon);
    expect(await share("members")).toBe(1);
    expect(err).toContain("this machine shares no WebRTC room");
    err = "";
    daemon.inspectServeDaemon.mockResolvedValue({ ...webrtcDaemon, args: ["--webrtc", "--join"] });
    expect(await share("members")).toBe(1);
    expect(err).toContain("AY_ROOM_URL");
    expect(room.probeWebrtcRoom).not.toHaveBeenCalled();
  });

  it("lists the member hosts, recognizing this machine by the daemon's name", async () => {
    await writeRooms();
    daemon.inspectServeDaemon.mockResolvedValue(webrtcDaemon);
    daemon.readDaemonName.mockResolvedValue("alpha");
    let nameAtProbe: string | undefined;
    room.probeWebrtcRoom.mockImplementation(async () => {
      nameAtProbe = process.env.AY_NAME;
      return {
        members: [
          memberProbe("alpha", "h-1111", { self: true, dialed: false, connected: false, ls: null }),
          memberProbe("beta", "h-2222"),
        ],
        error: null,
        phase: null,
        roster: true,
      };
    });
    expect(await share("members")).toBe(0);
    expect(nameAtProbe).toBe("alpha");
    expect(room.probeWebrtcRoom.mock.calls[0]![0]).toBe(roomUrl);
    expect(out).toContain(`${ROOM}:alpha`);
    expect(out).toContain(`${ROOM}:beta`);
    expect(out).toContain("(member hosts only: the room tells a viewer its hosts");
    expect(leaks(out + err)).toEqual([]);
  });

  it("uses the saved remote's alias for the same room, and --json says what it omits", async () => {
    await writeRooms();
    await writeFile(
      path.join(home, "remotes.yaml"),
      `remotes:\n  fleet:\n    url: "${roomUrl}"\n    token: ""\n`,
    );
    daemon.inspectServeDaemon.mockResolvedValue(webrtcDaemon);
    room.probeWebrtcRoom.mockResolvedValue({
      members: [memberProbe("beta", "h-2222"), memberProbe("gamma", "h-3333")],
      error: null,
      phase: null,
      roster: true,
    });
    expect(await share("members", "--json", "--timeout", "5")).toBe(0);
    const j = JSON.parse(out);
    expect(j).toMatchObject({
      room: ROOM,
      alias: "fleet",
      note: expect.stringMatching(/^member hosts only/),
    });
    expect(j.hosts.map((h: { host: string }) => h.host)).toEqual([
      "fleet",
      "fleet:beta",
      "fleet:gamma",
    ]);
    expect(room.probeWebrtcRoom.mock.calls[0]![1]).toEqual({ timeoutMs: 5000, graceMs: 3000 });
    expect(leaks(out)).toEqual([]);
  });
});

// tailscale, simulated: `status --json`, `serve status --json`, and the serve commands.
function fakeTailscale(
  proxyPort: number,
  o: { fail?: string; extra?: Record<string, string> } = {},
) {
  stubWhich((bin) => (bin === "tailscale" ? "/x/tailscale" : null));
  spawn.mockImplementation((argv: string[]) => {
    if (o.fail && argv.join(" ").includes(o.fail)) return proc("", "", 1);
    if (argv[1] === "status")
      return proc(
        JSON.stringify({ BackendState: "Running", Self: { DNSName: "alpha.example.ts.net." } }),
      );
    if (argv[1] === "serve" && argv[2] === "status")
      return proc(
        JSON.stringify({
          Web: {
            "alpha.example.ts.net:443": {
              Handlers: {
                "/ay": { Proxy: `http://127.0.0.1:${proxyPort}` },
                ...Object.fromEntries(
                  Object.entries(o.extra ?? {}).map(([k, v]) => [k, { Proxy: v }]),
                ),
              },
            },
          },
        }),
      );
    return proc(""); // tailscale serve … (runInherit): exit 0
  });
}
const ran = () => spawn.mock.calls.map((c) => (c[0] as string[]).join(" "));

describe("ay share edit", () => {
  it("needs a daemon, and says why an option does not apply", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(none);
    expect(await share("edit", "--port", "9000")).toBe(1);
    expect(err).toContain("no serve daemon is installed");
    err = "";
    daemon.inspectServeDaemon.mockResolvedValue(httpDaemon);
    expect(await share("edit", "--ice-udp-port", "47000", "-y")).toBe(1);
    expect(err).toContain("ICE options apply to a WebRTC host");
    expect(daemon.cmdServe).not.toHaveBeenCalled();
  });

  it("moves the port and restarts, re-registering even when pm2 can't tell", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(httpDaemon);
    daemon.cmdServe.mockResolvedValue(0);
    expect(await share("edit", "--port", "9000", "-y")).toBe(0);
    expect(err).toContain("$ ay serve install --port 9000");
    expect(daemon.cmdServe).toHaveBeenCalledWith(["install", "--port", "9000"], {
      maskSecrets: true,
      reinstall: true,
    });
  });

  it("a name or a cleared ICE option goes through the forwarded env", async () => {
    daemon.inspectServeDaemon.mockResolvedValue({
      ...memberDaemon,
      args: [...memberDaemon.args!, "--ice-public-ip", "192.0.2.10"],
    });
    daemon.cmdServe.mockResolvedValue(0);
    expect(await share("edit", "--name", "two words", "--ice-public-ip=", "-y")).toBe(0);
    expect(err).toContain("$ AGENT_YES_ICE_PUBLIC_IPS= AY_NAME='two words' ay serve install");
    expect(process.env.AY_NAME).toBe("two words");
    expect(process.env.AGENT_YES_ICE_PUBLIC_IPS).toBe("");
    expect(daemon.cmdServe.mock.calls[0]![0]).toEqual(["install", ...memberDaemon.args!]);
    expect(leaks(err)).toEqual([]); // the member's join secret stays masked
  });

  it("declined: nothing changes", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(httpDaemon);
    expect(await share("edit", "--port", "9000")).toBe(1);
    expect(err).toContain("not changed");
    expect(daemon.cmdServe).not.toHaveBeenCalled();
  });

  it("a tailscale route to the old port follows it, in the same prompt", async () => {
    fakeTailscale(7432);
    daemon.inspectServeDaemon.mockResolvedValue(httpDaemon);
    daemon.cmdServe.mockResolvedValue(0);
    expect(await share("edit", "--port", "9000", "-y")).toBe(0);
    expect(err).toContain("and point the tailscale /ay route at the new port");
    expect(err).toContain(
      "$ tailscale serve --bg --https=443 --set-path=/ay http://127.0.0.1:9000",
    );
    // --set-path replaces the route in place: never `off` first
    expect(ran()).not.toContain("tailscale serve --https=443 --set-path=/ay off");
    expect(ran()).toContain(
      "tailscale serve --bg --https=443 --set-path=/ay http://127.0.0.1:9000",
    );
  });
});

describe("ay share rm", () => {
  it("not shared that way: says so, changes nothing", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(httpDaemon);
    expect(await share("rm", "lan")).toBe(0);
    expect(err).toContain("ay share rm: this machine is not shared over lan");
    expect(daemon.cmdServe).not.toHaveBeenCalled();
  });

  it("lan: back to loopback only", async () => {
    daemon.inspectServeDaemon.mockResolvedValue({
      ...httpDaemon,
      args: ["--port", "7432", "--host", "0.0.0.0"],
    });
    daemon.cmdServe.mockResolvedValue(0);
    expect(await share("rm", "lan", "-y")).toBe(0);
    expect(daemon.cmdServe).toHaveBeenCalledWith(["install", "--port", "7432"], {
      maskSecrets: true,
    });
  });

  it("the last share: offers the uninstall, says what it does, refuses without -y", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(webrtcDaemon);
    daemon.cmdServe.mockResolvedValue(0);
    expect(await share("rm", "webrtc")).toBe(1);
    expect(err).toContain("that leaves nothing shared");
    expect(err).toContain("Agents it started keep running (they run detached from it)");
    expect(err).toContain("$ ay serve uninstall");
    expect(err).toContain("not changed");
    expect(daemon.cmdServe).not.toHaveBeenCalled();
    expect(await share("rm", "webrtc", "-y")).toBe(0);
    expect(daemon.cmdServe).toHaveBeenCalledWith(["uninstall"]);
  });

  it("local under a live tailscale route: the route goes in the same prompt", async () => {
    fakeTailscale(7432);
    daemon.inspectServeDaemon.mockResolvedValue(memberDaemon);
    daemon.cmdServe.mockResolvedValue(0);
    expect(await share("rm", "local", "-y")).toBe(0);
    expect(err).toContain("and drop the tailscale /ay route that points at it");
    expect(daemon.cmdServe.mock.calls[0]![0]).toEqual(["install", "--webrtc", hostLink, "--join"]);
    expect(ran()).toContain("tailscale serve --https=443 --set-path=/ay off");
    expect(leaks(err)).toEqual([]);
  });

  it("tailscale: removes ay's route, leaves another app's alone", async () => {
    fakeTailscale(7432);
    daemon.inspectServeDaemon.mockResolvedValue(httpDaemon);
    expect(await share("rm", "tailscale", "-y")).toBe(0);
    expect(ran()).toContain("tailscale serve --https=443 --set-path=/ay off");
    expect(daemon.cmdServe).not.toHaveBeenCalled();
    spawn.mockClear();
    fakeTailscale(8000); // /ay proxies elsewhere
    err = "";
    expect(await share("rm", "tailscale", "-y")).toBe(0);
    expect(err).toContain("/ay on your tailnet is not ay's — left as it is");
    expect(ran()).not.toContain("tailscale serve --https=443 --set-path=/ay off");
    stubWhich(() => null);
    err = "";
    expect(await share("rm", "tailscale")).toBe(0);
    expect(err).toContain("not shared over tailscale");
  });
});

describe("#637 review: failures, rooms and environments", () => {
  it("edit: a failed install touches no route; a failed route says how to fix it", async () => {
    fakeTailscale(7432, { extra: { "/console": "http://127.0.0.1:7432" } });
    daemon.inspectServeDaemon.mockResolvedValue(httpDaemon);
    daemon.cmdServe.mockResolvedValue(1);
    expect(await share("edit", "--port", "9000", "-y")).toBe(1);
    expect(err).toContain("(also proxying to port 7432, left as they are: /console)");
    expect(ran().filter((r) => r.includes("--set-path"))).toEqual([]);
    fakeTailscale(7432, { fail: "http://127.0.0.1:9000" });
    daemon.cmdServe.mockResolvedValue(0);
    err = "";
    expect(await share("edit", "--port", "9000", "-y")).toBe(1);
    expect(err).toContain(
      "ay share edit: the daemon now serves port 9000, but the tailscale /ay route still points at 7432. Point it at the new port with:\n" +
        "  tailscale serve --bg --https=443 --set-path=/ay http://127.0.0.1:9000\n",
    );
  });

  it("rm: a failed uninstall leaves the route; a failed `off` says how to finish", async () => {
    fakeTailscale(7432);
    daemon.inspectServeDaemon.mockResolvedValue(httpDaemon);
    daemon.cmdServe.mockResolvedValue(1);
    expect(await share("rm", "local", "-y")).toBe(1);
    expect(daemon.cmdServe).toHaveBeenCalledWith(["uninstall"]);
    expect(ran()).not.toContain("tailscale serve --https=443 --set-path=/ay off");
    fakeTailscale(7432, { fail: "off" });
    daemon.cmdServe.mockResolvedValue(0);
    err = "";
    expect(await share("rm", "local", "-y")).toBe(1);
    expect(err).toContain(
      "the tailscale /ay route is still there. Remove it with:\n  tailscale serve --https=443 --set-path=/ay off\n",
    );
  });

  it("rm lan on a TypeScript daemon keeps it TypeScript, and the room with it", async () => {
    // Distinct rooms: the TS host's file and the Rust host's file.
    const tsRoom = `webrtc://r111111111111:e1.${VIEW}@s.agent-yes.com`;
    await writeFile(path.join(home, ".share-room"), tsRoom);
    await writeFile(path.join(home, ".share-room-ayrs"), roomUrl);
    const args = ["--http", "--webrtc", "--port", "7432", "--host", "0.0.0.0"]; // --host: TS only
    daemon.inspectServeDaemon.mockResolvedValue({ ...httpDaemon, args });
    daemon.cmdServe.mockResolvedValue(0);
    expect(await share("rm", "lan", "-y")).toBe(0);
    const installed = daemon.cmdServe.mock.calls[0]![0] as string[];
    expect(installed).toEqual(["install", "--http", "--webrtc", "--port", "7432", "--no-rust"]);
    expect(err).toContain("(--no-rust keeps the TypeScript server, and with it the room)");
    // the daemon those args describe still hosts the TS room
    daemon.inspectServeDaemon.mockResolvedValue({ ...httpDaemon, args: installed.slice(1) });
    out = "";
    expect(await share("ls", "--show")).toBe(0);
    expect(out).toContain("room r111111111111");
  });

  it("the uninstall prompt fits a TypeScript daemon, and a member", async () => {
    daemon.inspectServeDaemon.mockResolvedValue({
      ...webrtcDaemon,
      args: ["--webrtc", "--no-rust"],
    });
    expect(await share("rm", "webrtc")).toBe(1);
    expect(err).toContain("Agents the TypeScript server started may stop with it");
    err = "";
    daemon.inspectServeDaemon.mockResolvedValue({
      ...webrtcDaemon,
      args: ["--webrtc", hostLink, "--join"],
    });
    expect(await share("rm", "webrtc")).toBe(1);
    expect(err).toContain("run `ay share join <invite>`");
    expect(leaks(err)).toEqual([]);
  });

  it("an invalid IP changes nothing", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(memberDaemon);
    expect(await share("edit", "--ice-public-ip", ":::", "-y")).toBe(1);
    expect(daemon.cmdServe).not.toHaveBeenCalled();
    expect(daemon.inspectServeDaemon).not.toHaveBeenCalled();
  });

  it("the prompt names this shell's settings that reach the daemon", async () => {
    daemon.inspectServeDaemon.mockResolvedValue(httpDaemon);
    process.env.AY_SAMPLE_SETTING = "1";
    try {
      expect(await share("edit", "--port", "9000")).toBe(1);
      expect(err).toContain("AY_SAMPLE_SETTING");
      expect(err).toMatch(/also go(es)? to the daemon, over its own/);
    } finally {
      delete process.env.AY_SAMPLE_SETTING;
    }
  });

  it("members: a daemon with no AY_NAME goes by its hostname, whatever this shell says", async () => {
    await writeRooms();
    daemon.inspectServeDaemon.mockResolvedValue(webrtcDaemon);
    daemon.readDaemonName.mockResolvedValue("");
    process.env.AY_NAME = "shell-name";
    let nameAtProbe: string | undefined = "unset";
    room.probeWebrtcRoom.mockImplementation(async () => {
      nameAtProbe = process.env.AY_NAME;
      return { members: [], error: "no host", phase: "no-host", roster: true };
    });
    expect(await share("members")).toBe(0);
    expect(nameAtProbe).toBeUndefined();
  });
});

describe("ay share mcp", () => {
  it("hands off to the remote MCP CLI without touching the daemon", async () => {
    expect(await share("mcp", "--help")).toBe(0);
    expect(out).toContain("ay share mcp login");
    expect(await share("mcp", "status")).toBe(1); // nothing signed in under this home
    expect(out).toContain("not signed in");
    expect(daemon.inspectServeDaemon).not.toHaveBeenCalled();
    expect(await share("--help")).toBe(0);
    expect(out).toContain("ay share mcp <login|status|logout>");
  });
});
