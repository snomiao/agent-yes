// `ay share rotate` through its real CLI wiring (ts/shareCmd.ts), with the
// daemon mocked: no real serve daemon or process manager is touched, and the
// token file is real, in a throwaway AGENT_YES_HOME.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const daemon = vi.hoisted(() => ({
  inspectServeDaemon: vi.fn(),
  cmdServe: vi.fn(),
  readServeDaemonEnv: vi.fn(),
}));
vi.mock("./serve.ts", () => daemon);
vi.mock("./rustBinary.ts", () => ({
  findAyrsBinary: () => "/x/ayrs",
  ensureAyrsBinary: async () => "/x/ayrs",
}));

import { cmdShare } from "./shareCmd.ts";
import { shellQuote } from "./shareCore.ts";

const OLD_TOKEN = "ab".repeat(20);
let home: string;
let savedHome: string | undefined;
let out = "";
let err = "";

beforeEach(async () => {
  savedHome = process.env.AGENT_YES_HOME;
  home = await mkdtemp(path.join(tmpdir(), "ay-rotate-cmd-"));
  process.env.AGENT_YES_HOME = home;
  await writeFile(path.join(home, ".serve-token"), OLD_TOKEN, { mode: 0o600 });
  out = err = "";
  vi.spyOn(process.stdout, "write").mockImplementation((s) => ((out += String(s)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((s) => ((err += String(s)), true));
  daemon.cmdServe.mockReset().mockResolvedValue(0);
  daemon.readServeDaemonEnv.mockReset().mockResolvedValue({});
  daemon.inspectServeDaemon.mockReset();
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (savedHome === undefined) delete process.env.AGENT_YES_HOME;
  else process.env.AGENT_YES_HOME = savedHome;
  await rm(home, { recursive: true, force: true });
});

const state = (args: string[] | null) => ({
  args,
  port: null,
  httpUp: false,
  running: true,
  token: OLD_TOKEN,
  consoleUrl: null,
});
const token = () => readFile(path.join(home, ".serve-token"), "utf-8");

it("refuses to rotate the room of a member host", async () => {
  daemon.inspectServeDaemon.mockResolvedValue(state(["--webrtc", "--join"]));
  expect(await cmdShare(["rotate", "--room", "-y"])).toBe(1);
  expect(err).toContain("only the room's owner can rotate it");
  expect(daemon.cmdServe).not.toHaveBeenCalled();
});

it("without a terminal and without -y it shows the plan and changes nothing", async () => {
  daemon.inspectServeDaemon.mockResolvedValue(state(["--webrtc"]));
  expect(await cmdShare(["rotate"])).toBe(1);
  // As the plan renders it: shellQuote quotes a Windows path (\ and ~).
  expect(err).toContain(`$ ${shellQuote(["rm", path.join(home, ".serve-token")])}`);
  expect(err).toContain("$ ay serve restart");
  expect(err).toContain("not changed");
  expect(daemon.cmdServe).not.toHaveBeenCalled();
  expect(await token()).toBe(OLD_TOKEN);
});

it("-y mints a new token, restarts through `ay serve restart`, and never prints it", async () => {
  daemon.inspectServeDaemon.mockResolvedValue(state(["--webrtc"]));
  expect(await cmdShare(["rotate", "-y"])).toBe(0);
  expect(daemon.cmdServe).toHaveBeenCalledWith(["restart"]);
  const fresh = (await token()).trim();
  expect(fresh).not.toBe(OLD_TOKEN);
  expect(out).toContain(`new token: ${path.join(home, ".serve-token")} (0600)`);
  expect(out).toContain("not verified: not checked over HTTP");
  expect(out + err).not.toContain(fresh);
  expect(out + err).not.toContain(OLD_TOKEN);
});
