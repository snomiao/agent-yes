import { mkdtemp, rm, writeFile } from "node:fs/promises";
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

describe("ay serve status", () => {
  let dir: string;
  let out = "";
  let savedHome: string | undefined;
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
});
