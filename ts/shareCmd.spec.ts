import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { PassThrough } from "stream";

// `ay share` end to end through its CLI shell, with the daemon mocked: no real
// serve daemon, tailscale, portless or network is touched. The room files are
// real, in a throwaway AGENT_YES_HOME, so "never mints" is checked on disk.

const daemon = vi.hoisted(() => ({
  inspectServeDaemon: vi.fn(),
  cmdServe: vi.fn(),
}));
vi.mock("./serve.ts", () => daemon);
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

type BunLike = { which?: unknown };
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

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "ay-share-cmd-"));
  savedHome = process.env.AGENT_YES_HOME;
  process.env.AGENT_YES_HOME = home;
  hadBun = "Bun" in globalThis;
  savedWhich = (globalThis as { Bun?: BunLike }).Bun?.which;
  stubWhich(() => null); // no tailscale, no portless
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
});

afterEach(async () => {
  stdoutSpy.mockRestore();
  stderrSpy.mockRestore();
  if (ttyDesc) Object.defineProperty(process.stdout, "isTTY", ttyDesc);
  else delete (process.stdout as { isTTY?: boolean }).isTTY;
  if (errTtyDesc) Object.defineProperty(process.stderr, "isTTY", errTtyDesc);
  else delete (process.stderr as { isTTY?: boolean }).isTTY;
  if (stdinDesc) Object.defineProperty(process, "stdin", stdinDesc);
  if (hadBun) (globalThis as { Bun: BunLike }).Bun.which = savedWhich;
  else delete (globalThis as { Bun?: BunLike }).Bun;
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
