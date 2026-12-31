import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { PASTE_END, PASTE_START } from "./bracketedPaste.ts";
import {
  appendFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "fs/promises";
import { appendFileSync, renameSync, writeFileSync } from "fs";
import { PassThrough } from "node:stream";
import { tmpdir } from "os";
import path from "path";

// Reroute homedir() so global index writes/reads land in a temp dir.
let testHome: string;

vi.mock("os", async () => {
  const actual = await vi.importActual<typeof import("os")>("os");
  return {
    ...actual,
    homedir: () => testHome,
  };
});

// Whether a person's terminal is behind this process depends on where the suite
// runs (CI has none). Here there is one, unless a test takes it away.
const terminal = vi.hoisted(() => ({ present: true }));
vi.mock("./senderTerminal.ts", () => ({ hasTerminal: () => terminal.present }));

// The homedir mock covers the DEFAULT case completely: agentYesHome() falls back
// to homedir() when $AGENT_YES_HOME is unset, so the fallback resolves into the
// mock. It does NOT cover the case where the variable is set, because
// agentYesHome() reads it first — and then the tests below write pids.jsonl rows
// and IPC locks to whatever path it names, the operator's live store included.
// Pin it at the same temp dir so both paths land there.
let savedAyHome: string | undefined;

beforeEach(async () => {
  testHome = await mkdtemp(path.join(tmpdir(), "ay-sub-test-"));
  savedAyHome = process.env.AGENT_YES_HOME;
  process.env.AGENT_YES_HOME = path.join(testHome, ".agent-yes");
  vi.resetModules();
});

afterEach(async () => {
  // Restore the operator's own value rather than deleting it (from #456): a
  // bare delete would leave a machine that HAD it set running the rest of the
  // suite against the default path.
  if (savedAyHome === undefined) delete process.env.AGENT_YES_HOME;
  else process.env.AGENT_YES_HOME = savedAyHome;
  for (const fd of heldFifoFds.splice(0)) {
    try {
      (await import("fs")).closeSync(fd);
    } catch {
      /* already closed */
    }
  }
  await rm(testHome, { recursive: true, force: true }).catch(() => null);
});

async function loadModule() {
  return await import("./subcommands.ts");
}

// agy runs a slash command in place. While `/model …` is typed it opens a
// completion picker under the composer box whose highlighted item starts with
// `>` like the input row (AGY_SLASH_TYPED); after Enter no turn starts, it
// echoes the command NAME alone with a `⎿` result row and clears its input
// (AGY_SLASH_RAN). Synthetic model names.
const AGY_SLASH_BODY = "/model model-x-medium";
const AGY_RULE = "─".repeat(40);
const AGY_SLASH_TYPED = [
  "  Model X (Low)",
  "",
  AGY_RULE,
  `> ${AGY_SLASH_BODY}`,
  AGY_RULE,
  "> Model X (Medium)      model-x-medium",
  "",
  "  ↑/↓ Navigate · enter Select · tab Complete",
  "                          auto · Model X · low",
];
const AGY_SLASH_RAN = [
  "  Model X (Low)",
  "",
  "> /model",
  "  ⎿  Model set to Model X (Medium)",
  "",
  AGY_RULE,
  ">",
  AGY_RULE,
  "? for shortcuts           auto · Model X · medium",
];

/** Reader fds held open by `liveFifo`, closed after every test. */
const heldFifoFds: number[] = [];

/**
 * Give a record a stdin FIFO with a reader held open — what a healthy lane
 * looks like to `probeStdinReachable` (both runtimes hold theirs open for the
 * agent's whole lifetime). Fixtures whose subject is some OTHER state (stuck,
 * needs_input, a send guard) need this: without a readable FIFO the row is
 * genuinely undeliverable and now reports `unreachable`, which is correct but
 * is not what those tests measure.
 *
 * With no argument it creates the CONVENTIONAL path for `pid` — the same one
 * `probeStdinReachable` falls back to when `fifo_file` is absent — so a fixture
 * carrying `fifo_file: null` becomes reachable without editing it.
 *
 * Returns the path, or null when `mkfifo` is unavailable (caller should skip).
 */
async function liveFifo(pid: number, at?: string): Promise<string | null> {
  // FIFOs are a unix construct. On Windows production uses a named pipe
  // (`\\.\pipe\agent-yes-<pid>`, see pidStore.getFifoPath), so there is no
  // path this helper could create — and handing production a unix-shaped path
  // there makes it ENOENT on a file that can never exist. Return null, which
  // every caller already treats as "skip".
  if (process.platform === "win32") return null;
  const { spawnSync } = await import("child_process");
  const fs = await import("fs");
  const { PidStore } = await import("./pidStore.ts");
  // Ask the OWNER for the path instead of rebuilding it: pidStore.getFifoPath
  // is the single place that knows the shape, and a second copy here is exactly
  // what drifted from it. `getFifoPath` reads no instance state, so the
  // constructor's working dir is irrelevant to the answer.
  const fifo = at ?? new PidStore(testHome).getFifoPath(pid);
  await mkdir(path.dirname(fifo), { recursive: true });
  await rm(fifo, { force: true }).catch(() => null);
  if (spawnSync("mkfifo", [fifo]).status !== 0) return null;
  heldFifoFds.push(fs.openSync(fifo, fs.constants.O_RDWR));
  return fifo;
}

describe("subcommands.readLogForRender", () => {
  it("reads a small file whole (byte-identical)", async () => {
    const { readLogForRender } = await loadModule();
    const p = path.join(testHome, "small.log");
    const body = Buffer.from("hello\nworld\n".repeat(100));
    await writeFile(p, body);
    const got = await readLogForRender(p);
    expect(Buffer.from(got)).toEqual(body);
  });

  it("caps an oversized file to its trailing window", async () => {
    const { readLogForRender } = await loadModule();
    const p = path.join(testHome, "big.log");
    // 300 KiB of distinct 16-byte lines; cap the read at 64 KiB.
    const lines: string[] = [];
    for (let i = 0; i < 300 * 64; i++) lines.push(String(i).padStart(15, "0"));
    const body = Buffer.from(lines.join("\n") + "\n");
    await writeFile(p, body);
    const cap = 64 * 1024;
    const got = await readLogForRender(p, cap);
    expect(got.byteLength).toBe(cap);
    // The window is the tail: it ends with the file's final bytes.
    expect(Buffer.from(got).subarray(-16)).toEqual(body.subarray(-16));
  });
});

describe("subcommands.isAgentSendTarget (ay send non-agent guard)", () => {
  const known = { claude: {}, codex: {}, bash: {}, cmd: {} };
  it("allows known agent CLIs", async () => {
    const { isAgentSendTarget } = await loadModule();
    expect(isAgentSendTarget("claude", known)).toBe(true);
    expect(isAgentSendTarget("codex", known)).toBe(true);
  });
  it("refuses shells even though they are configured CLIs", async () => {
    const { isAgentSendTarget } = await loadModule();
    for (const cli of ["bash", "cmd", "powershell", "zsh"])
      expect(isAgentSendTarget(cli, known)).toBe(false);
  });
  it("refuses unknown CLIs, but falls back to the shell check when defaults failed to load", async () => {
    const { isAgentSendTarget } = await loadModule();
    expect(isAgentSendTarget("some-tui", known)).toBe(false);
    expect(isAgentSendTarget("some-tui", {})).toBe(true);
    expect(isAgentSendTarget("bash", {})).toBe(false);
  });
});

describe("subcommands.controlCodeFromName", () => {
  it("confirms submit codes while excluding cancellation and navigation", async () => {
    const { isSubmitCode } = await loadModule();
    for (const code of ["\r", "\x1bm", "\x18\x13"]) expect(isSubmitCode(code)).toBe(true);
    for (const code of ["\x1b", "\x03", "\x18", "\x13", "\t", ""])
      expect(isSubmitCode(code)).toBe(false);
  });
  it("maps named codes to the right control bytes", async () => {
    const { controlCodeFromName } = await loadModule();
    expect(controlCodeFromName("enter")).toBe("\r");
    expect(controlCodeFromName("cr")).toBe("\r");
    expect(controlCodeFromName("alt-m")).toBe("\x1bm");
    expect(controlCodeFromName("alt+m")).toBe("\x1bm");
    expect(controlCodeFromName("ctrl-x-ctrl-s")).toBe("\x18\x13");
    expect(controlCodeFromName("ctrl+x+ctrl+s")).toBe("\x18\x13");
    expect(controlCodeFromName("ctrl-x ctrl-s")).toBe("\x18\x13");
    expect(controlCodeFromName("ctrl+x ctrl+s")).toBe("\x18\x13");
    expect(controlCodeFromName("ctrl-x")).toBe("\x18");
    expect(controlCodeFromName("ctrl-s")).toBe("\x13");
    expect(controlCodeFromName("esc")).toBe("\x1b");
    expect(controlCodeFromName("ctrl-c")).toBe("\x03");
    expect(controlCodeFromName("ctrl-y")).toBe("\x19");
    expect(controlCodeFromName("ctrl-d")).toBe("\x04");
    expect(controlCodeFromName("ctrl-\\")).toBe("\x1c");
    expect(controlCodeFromName("ctrl-backslash")).toBe("\x1c");
    expect(controlCodeFromName("tab")).toBe("\t");
    expect(controlCodeFromName("none")).toBe("");
    expect(controlCodeFromName("")).toBe("");
  });

  it("maps navigation keys to their ANSI sequences (for ay key / ay select)", async () => {
    const { controlCodeFromName } = await loadModule();
    expect(controlCodeFromName("up")).toBe("\x1b[A");
    expect(controlCodeFromName("down")).toBe("\x1b[B");
    expect(controlCodeFromName("right")).toBe("\x1b[C");
    expect(controlCodeFromName("left")).toBe("\x1b[D");
    expect(controlCodeFromName("space")).toBe(" ");
    expect(controlCodeFromName("backspace")).toBe("\x7f");
    expect(controlCodeFromName("pageup")).toBe("\x1b[5~");
    expect(controlCodeFromName("pagedown")).toBe("\x1b[6~");
  });

  it("supports raw:0xNN escape", async () => {
    const { controlCodeFromName } = await loadModule();
    expect(controlCodeFromName("raw:0x03")).toBe("\x03");
    expect(controlCodeFromName("raw:0x1b")).toBe("\x1b");
  });

  it("throws on unknown code names", async () => {
    const { controlCodeFromName } = await loadModule();
    expect(() => controlCodeFromName("nope")).toThrow(/unknown key\/code/);
  });
});

describe("subcommands.menuSelectKeys (ay select cursor arithmetic)", () => {
  it("sends Downs + Enter to reach an option below the cursor", async () => {
    const { menuSelectKeys } = await loadModule();
    expect(menuSelectKeys(1, 3)).toEqual(["down", "down", "enter"]);
  });
  it("sends Ups + Enter to reach an option above the cursor", async () => {
    const { menuSelectKeys } = await loadModule();
    expect(menuSelectKeys(3, 1)).toEqual(["up", "up", "enter"]);
  });
  it("sends only Enter when the cursor already sits on the target", async () => {
    const { menuSelectKeys } = await loadModule();
    expect(menuSelectKeys(2, 2)).toEqual(["enter"]);
  });
  it("encodes to the exact ANSI byte stream via controlCodeFromName", async () => {
    const { menuSelectKeys, controlCodeFromName } = await loadModule();
    const bytes = menuSelectKeys(2, 4).map((k) => controlCodeFromName(k));
    expect(bytes.join("")).toBe("\x1b[B\x1b[B\r"); // down, down, enter
  });
});

describe("subcommands.isSubcommand", () => {
  it("recognises attach and stop alongside the existing subcommands", async () => {
    const { isSubcommand } = await loadModule();
    expect(isSubcommand("attach")).toBe(true);
    expect(isSubcommand("stop")).toBe(true);
    expect(isSubcommand("tail")).toBe(true);
    expect(isSubcommand("send")).toBe(true);
    expect(isSubcommand("not-a-command")).toBe(false);
    expect(isSubcommand(undefined)).toBe(false);
  });

  it("gates manager-only `setup` on the generic manager, not cli-bound aliases", async () => {
    const { isSubcommand } = await loadModule();
    // `ay setup` (managerCommands defaults to true) → a subcommand.
    expect(isSubcommand("setup")).toBe(true);
    expect(isSubcommand("setup", true)).toBe(true);
    // `cy setup` (cli-bound alias) → NOT a subcommand, so it falls through to
    // running claude with that text.
    expect(isSubcommand("setup", false)).toBe(false);
    // Inspection subcommands stay universal — `cy ls` / `cy send` still work.
    expect(isSubcommand("ls", false)).toBe(true);
    expect(isSubcommand("send", false)).toBe(true);
  });

  it("gates the prompt-word verbs so `cy read …` / `cy connect …` are prompt text", async () => {
    const { isSubcommand } = await loadModule();
    // `read` / `share` / `connect` are ordinary English verbs: `cy read ts/cli.ts
    // and explain it` and `cy connect the frontend to the API` must reach claude.
    // The commands live on the manager entry (`ay read`, `ay share`, `ay connect`).
    // `kill` likewise: `cy kill the stale dev server on :3000` is a prompt.
    // `cron` / `schedules` / `sched` manage the host (`ay cron …`), so
    // `cy cron job is broken, fix it` must also stay a prompt.
    for (const sub of ["read", "share", "connect", "kill", "cron", "schedules", "sched"]) {
      expect(isSubcommand(sub, true)).toBe(true);
      expect(isSubcommand(sub, false)).toBe(false);
    }
    // Their siblings are not prompt openers, so they stay universal.
    expect(isSubcommand("cat", false)).toBe(true);
    expect(isSubcommand("tail", false)).toBe(true);
    expect(isSubcommand("head", false)).toBe(true);
  });
});

describe("subcommands ↔ rs/src/cli.rs subcommand mirror", () => {
  // The Rust runner keeps its OWN hardcoded copy of both lists (it must decide
  // whether to re-exec the JS launcher before clap swallows the word as prompt
  // text). Nothing enforced that copy, so it silently drifted: `key`, `select`,
  // `todo`, `tray` existed only on the TS side, and running them on the Rust
  // binary directly launched an agent with the subcommand as its prompt. Parse
  // both sources and require them to stay identical.
  const names = (src: string, re: RegExp): string[] =>
    [...(src.match(re)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();

  it("keeps SUBCOMMANDS and MANAGER_SUBCOMMANDS identical in both runtimes", async () => {
    const ts = await readFile(new URL("./subcommands.ts", import.meta.url), "utf8");
    const rs = await readFile(new URL("../rs/src/cli.rs", import.meta.url), "utf8");
    expect(names(rs, /pub const SUBCOMMANDS: &\[&str\] = &\[([\s\S]*?)\];/)).toEqual(
      names(ts, /const SUBCOMMANDS = new Set\(\[([\s\S]*?)\]\)/),
    );
    expect(names(rs, /pub const MANAGER_SUBCOMMANDS: &\[&str\] = &\[([\s\S]*?)\];/)).toEqual(
      names(ts, /const MANAGER_SUBCOMMANDS = new Set\(\[([\s\S]*?)\]\)/),
    );
  });

  it("actually parsed something (guards against a regex that silently matches nothing)", async () => {
    const rs = await readFile(new URL("../rs/src/cli.rs", import.meta.url), "utf8");
    expect(names(rs, /pub const SUBCOMMANDS: &\[&str\] = &\[([\s\S]*?)\];/).length).toBeGreaterThan(
      20,
    );
  });
});

describe("subcommands.isUnknownManagerToken (footgun guard)", () => {
  const CLIS = ["claude", "codex"];
  it("flags a bare non-cli non-subcommand word on the manager entry", async () => {
    const { isUnknownManagerToken } = await loadModule();
    // `ay frobnicate` / a newer subcommand on an older build — neither a
    // subcommand nor a CLI here → error (rather than spawn it as a prompt).
    expect(isUnknownManagerToken("frobnicate", true, CLIS)).toBe(true);
    expect(isUnknownManagerToken("xyzzy", true, CLIS)).toBe(true);
  });
  it("allows a known CLI, a subcommand, a flag, and empty", async () => {
    const { isUnknownManagerToken } = await loadModule();
    expect(isUnknownManagerToken("claude", true, CLIS)).toBe(false); // `ay claude …`
    expect(isUnknownManagerToken("ls", true, CLIS)).toBe(false); // subcommand
    expect(isUnknownManagerToken("--cli", true, CLIS)).toBe(false); // flag → explicit spawn
    expect(isUnknownManagerToken(undefined, true, CLIS)).toBe(false); // bare `ay`
  });
  it("never fires for a cli-bound alias (first word is the prompt)", async () => {
    const { isUnknownManagerToken } = await loadModule();
    // `cy widget ls` → managerCommands=false → "widget ls" is a prompt to claude.
    expect(isUnknownManagerToken("widget", false, CLIS)).toBe(false);
  });
});

describe("subcommands.isBareManagerInvocation", () => {
  it("fires for a bare manager entry (`ay` with no args) → help, not a spawn", async () => {
    const { isBareManagerInvocation } = await loadModule();
    expect(isBareManagerInvocation(["bun", "/x/dist/agent-yes.js"], true)).toBe(true);
  });
  it("never fires for a cli-bound alias (bare `cy` still spawns claude)", async () => {
    const { isBareManagerInvocation } = await loadModule();
    expect(isBareManagerInvocation(["bun", "/x/dist/cy.js"], false)).toBe(false);
  });
  it("does not fire once any arg is present, including a flags-only run", async () => {
    const { isBareManagerInvocation } = await loadModule();
    // `ay claude`, `ay ls`, `ay --continue` each asked for something specific.
    expect(isBareManagerInvocation(["bun", "/x/agent-yes.js", "claude"], true)).toBe(false);
    expect(isBareManagerInvocation(["bun", "/x/agent-yes.js", "ls"], true)).toBe(false);
    expect(isBareManagerInvocation(["bun", "/x/agent-yes.js", "--continue"], true)).toBe(false);
  });
});

describe("subcommands.cmdHelp", () => {
  const capture = async (managerCommands?: boolean) => {
    const { cmdHelp } = await loadModule();
    let out = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((s: unknown) => {
      out += String(s);
      return true;
    });
    try {
      await cmdHelp(managerCommands);
    } finally {
      spy.mockRestore();
    }
    return out;
  };

  it("hides the manager-only `setup` line for cli-bound aliases", async () => {
    expect(await capture(true)).toContain("ay setup"); // manager
    expect(await capture()).toContain("ay setup"); // default = manager
    expect(await capture(false)).not.toContain("ay setup"); // cli-bound alias (cy)
    expect(await capture(false)).toContain("ay ls"); // universal commands still shown
    expect(await capture()).toContain("ay notify watch --unread"); // Management entry
  });

  it("labels the ay-only lines for cli-bound aliases", async () => {
    // `read` / `share` / `connect` stay listed (pagination flags are worth
    // knowing; `ay share` is how the console is reached at all) but must not read
    // as invokable through `cy`, where those words are prompt text.
    const alias = await capture(false);
    expect(alias).toContain("ay read <keyword>");
    expect(alias).toContain("`cy read …` is a prompt");
    expect(alias).toContain("ay share");
    expect(alias).toContain("`cy share`/`cy connect` are prompts");
    const manager = await capture(true);
    expect(manager).not.toContain("is a prompt");
    expect(manager).not.toContain("are prompts");
  });

  it("stays plain for a human shell (no AGENT_YES_PID)", async () => {
    const out = await capture();
    expect(out).not.toContain("You are running inside an agent");
  });

  it("prints self + parent identity and sub-agent guidance when nested in an agent", async () => {
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const parentWrapperPid = 555001;
    const selfWrapperPid = 555002;
    await appendGlobalPid({
      pid: 900001,
      cli: "codex",
      prompt: "orchestrate the migration",
      cwd: "/work/parent",
      log_file: null,
      fifo_file: null,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
      wrapper_pid: parentWrapperPid,
    });
    await appendGlobalPid({
      pid: process.pid,
      cli: "claude",
      prompt: "fix the failing test",
      cwd: "/work/parent/child",
      log_file: null,
      fifo_file: null,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
      wrapper_pid: selfWrapperPid,
      parent_pid: parentWrapperPid,
    });
    const saved = process.env.AGENT_YES_PID;
    process.env.AGENT_YES_PID = String(selfWrapperPid);
    try {
      const out = await capture();
      expect(out).toContain("You are running inside an agent");
      expect(out).toContain(`You are agent pid ${process.pid} (claude)`);
      expect(out).toContain(`Spawned by agent pid 900001 (codex)`);
      expect(out).toContain("Spawn a sub-agent");
      expect(out).toContain(`ay ls --cwd /work/parent/child`);
      expect(out).toContain(`ay ls --watch --cwd /work/parent/child`);
      expect(out).toContain("ay notify watch --unread");
    } finally {
      if (saved === undefined) delete process.env.AGENT_YES_PID;
      else process.env.AGENT_YES_PID = saved;
    }
  });

  it("reports a nested-but-unresolved parent distinctly from top-level", async () => {
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const selfWrapperPid = 555004;
    await appendGlobalPid({
      pid: process.pid,
      cli: "claude",
      prompt: null,
      cwd: process.cwd(),
      log_file: null,
      fifo_file: null,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
      wrapper_pid: selfWrapperPid,
      parent_pid: 999999999, // no record ever registered for this wrapper pid
    });
    const saved = process.env.AGENT_YES_PID;
    process.env.AGENT_YES_PID = String(selfWrapperPid);
    try {
      const out = await capture();
      expect(out).not.toContain("Top-level agent");
      expect(out).toContain("Nested under a parent (wrapper pid 999999999)");
    } finally {
      if (saved === undefined) delete process.env.AGENT_YES_PID;
      else process.env.AGENT_YES_PID = saved;
    }
  });

  it("reports top-level (no parent) when parent_pid is absent", async () => {
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const selfWrapperPid = 555003;
    await appendGlobalPid({
      pid: process.pid,
      cli: "claude",
      prompt: null,
      cwd: process.cwd(),
      log_file: null,
      fifo_file: null,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
      wrapper_pid: selfWrapperPid,
    });
    const saved = process.env.AGENT_YES_PID;
    process.env.AGENT_YES_PID = String(selfWrapperPid);
    try {
      const out = await capture();
      expect(out).toContain("Top-level agent");
    } finally {
      if (saved === undefined) delete process.env.AGENT_YES_PID;
      else process.env.AGENT_YES_PID = saved;
    }
  });
});

describe("subcommands.stopTipForCli", () => {
  it("returns a hint for CLIs that ignore single Ctrl+C", async () => {
    const { stopTipForCli } = await loadModule();
    expect(stopTipForCli("claude", 1234)).toMatch(/ay stop 1234/);
    expect(stopTipForCli("claude", 1234)).toMatch(/\/exit/);
    expect(stopTipForCli("codex", 99)).toMatch(/ay stop 99/);
  });

  it("returns null for CLIs without a known graceful command", async () => {
    const { stopTipForCli } = await loadModule();
    expect(stopTipForCli("qwen", 1)).toBeNull();
    expect(stopTipForCli("copilot", 1)).toBeNull();
  });
});

describe("subcommands.GRACEFUL_EXIT_COMMANDS", () => {
  it("maps the known CLIs to their /exit-style commands", async () => {
    const { GRACEFUL_EXIT_COMMANDS } = await loadModule();
    expect(GRACEFUL_EXIT_COMMANDS["claude"]).toBe("/exit");
    expect(GRACEFUL_EXIT_COMMANDS["codex"]).toBe("/exit");
  });
});

describe("subcommands.readAgentPtysize (writer/reader pid fallback)", () => {
  const rec = (pid: number, wrapper_pid: number | null) =>
    ({
      pid,
      wrapper_pid,
      cli: "claude",
      prompt: null,
      cwd: "/x",
      log_file: null,
      status: "active" as const,
      exit_code: null,
      exit_reason: null,
      started_at: 0,
    }) as any;

  async function writeSidecar(pid: number, cols: number, rows: number) {
    const dir = path.join(testHome, ".agent-yes", "ptysize");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, String(pid)), `${cols} ${rows}\n`);
  }

  it("reads geometry keyed by the agent's own pid (Rust runtime)", async () => {
    const { readAgentPtysize } = await loadModule();
    await writeSidecar(500, 120, 40);
    expect(await readAgentPtysize(rec(500, 499))).toEqual({ cols: 120, rows: 40 });
  });

  it("falls back to wrapper_pid when the child pid has no sidecar (TS runtime)", async () => {
    const { readAgentPtysize } = await loadModule();
    // Only the wrapper pid's sidecar exists — mirrors ts/index.ts writing under process.pid
    await writeSidecar(499, 200, 50);
    expect(await readAgentPtysize(rec(500, 499))).toEqual({ cols: 200, rows: 50 });
  });

  it("returns null when neither pid has a sidecar", async () => {
    const { readAgentPtysize } = await loadModule();
    expect(await readAgentPtysize(rec(500, 499))).toBeNull();
    expect(await readAgentPtysize(rec(500, null))).toBeNull();
  });
});

describe("subcommands.matchKeyword", () => {
  const baseRecord = {
    pid: 1234,
    cli: "claude",
    prompt: "fix the parser bug",
    cwd: "/v1/code/snomiao/agent-yes",
    log_file: null,
    status: "active" as const,
    exit_code: null,
    exit_reason: null,
    started_at: 0,
  };

  it("matches by exact pid", async () => {
    const { matchKeyword } = await loadModule();
    expect(matchKeyword(baseRecord, "1234")).toBe(true);
    expect(matchKeyword(baseRecord, "9999")).toBe(false);
  });

  it("treats a numeric keyword as an identity selector (pid or agent_id prefix, no cwd/prompt match)", async () => {
    const { matchKeyword } = await loadModule();
    // pid mentioned inside another agent's prompt/cwd must NOT match by number.
    const r = {
      ...baseRecord,
      pid: 5678,
      prompt: "investigating crash in pid 1234",
      cwd: "/v1/code/proj-1234",
    };
    expect(matchKeyword(r, "1234")).toBe(false); // not this agent's pid, despite cwd/prompt mentions
    expect(matchKeyword(r, "5678")).toBe(true); // its actual pid
    // an all-digit agent_id prefix still resolves (ids are random hex).
    const idr = { ...baseRecord, pid: 5678, agent_id: "206812abcdef" };
    expect(matchKeyword(idr, "206812")).toBe(true); // agent_id prefix
    expect(matchKeyword(idr, "5678")).toBe(true); // pid still wins too
  });

  it("matches by cwd substring (case-insensitive)", async () => {
    const { matchKeyword } = await loadModule();
    expect(matchKeyword(baseRecord, "agent-yes")).toBe(true);
    expect(matchKeyword(baseRecord, "AGENT-YES")).toBe(true);
    expect(matchKeyword(baseRecord, "different-project")).toBe(false);
  });

  it("matches the effective work dir too (lane spawned in one dir, working in another)", async () => {
    const { matchKeyword } = await loadModule();
    const r = {
      ...baseRecord,
      workdir: "/repo/alpha/tree/feat-x",
      workdir_source: "observed" as const,
    };
    expect(matchKeyword(r, "feat-x")).toBe(true);
    expect(matchKeyword(r, "agent-yes")).toBe(true); // spawn dir still matches
    expect(matchKeyword(baseRecord, "feat-x")).toBe(false);
  });

  it("matches by exact cli name", async () => {
    const { matchKeyword } = await loadModule();
    expect(matchKeyword(baseRecord, "claude")).toBe(true);
    expect(matchKeyword(baseRecord, "codex")).toBe(false);
  });

  it("matches by prompt substring", async () => {
    const { matchKeyword } = await loadModule();
    expect(matchKeyword(baseRecord, "parser")).toBe(true);
    expect(matchKeyword(baseRecord, "rocketship")).toBe(false);
  });

  it("returns true for empty keyword (no filter)", async () => {
    const { matchKeyword } = await loadModule();
    expect(matchKeyword(baseRecord, "")).toBe(true);
  });

  it("ignores prompt match if prompt is null", async () => {
    const { matchKeyword } = await loadModule();
    const r = { ...baseRecord, prompt: null };
    expect(matchKeyword(r, "parser")).toBe(false);
  });

  it("treats '.' / './' as the current working directory (exact cwd match)", async () => {
    const { matchKeyword } = await loadModule();
    const here = { ...baseRecord, cwd: process.cwd() };
    const elsewhere = { ...baseRecord, cwd: "/some/other/place" };
    // sibling agent in this exact cwd resolves
    expect(matchKeyword(here, ".")).toBe(true);
    expect(matchKeyword(here, "./")).toBe(true);
    // an agent in a different cwd (even a subdir/parent) does not
    expect(matchKeyword(elsewhere, ".")).toBe(false);
    expect(matchKeyword({ ...baseRecord, cwd: process.cwd() + "/sub" }, ".")).toBe(false);
  });

  // Parity with the native match_keyword (rs/src/cli_read.rs): a keyword of
  // several whitespace-separated tokens matches when EVERY token matches a field.
  it("matches a multi-token keyword only when every token matches", async () => {
    const { matchKeyword } = await loadModule();
    const agy = {
      ...baseRecord,
      pid: 1001,
      cli: "agy",
      cwd: "/repo/alpha/tree/main",
      prompt: "fix extension build",
    };
    const claude = { ...agy, pid: 1002, cli: "claude", prompt: "review docs" };
    expect(matchKeyword(agy, "alpha agy")).toBe(true);
    expect(matchKeyword(claude, "alpha agy")).toBe(false);
    expect(matchKeyword(claude, "alpha claude")).toBe(true);
    expect(matchKeyword(agy, "agy extension")).toBe(true);
    expect(matchKeyword(agy, "agy nonexistent")).toBe(false);
    expect(matchKeyword(agy, "1001 agy")).toBe(true);
    expect(matchKeyword(claude, "1001 claude")).toBe(false);
    // The whole phrase is still tried as one token first.
    expect(matchKeyword(agy, "fix extension")).toBe(true);
    // Surrounding and repeated whitespace is ignored.
    expect(matchKeyword(agy, "  alpha   agy  ")).toBe(true);
    // `.` (this dir) combines with a cli name. Pin the cwd: a real checkout
    // path can itself contain a cli name (e.g. a `.claude/worktrees/` dir).
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue("/repo/alpha/tree/main");
    try {
      const here = { ...agy, cwd: process.cwd() };
      expect(matchKeyword(here, ". agy")).toBe(true);
      expect(matchKeyword(here, ". claude")).toBe(false);
    } finally {
      cwdSpy.mockRestore();
    }
  });

  it("matches by agent_id prefix", async () => {
    const { matchKeyword } = await loadModule();
    const r = { ...baseRecord, agent_id: "a1b2c3d4e5f6" };
    expect(matchKeyword(r, "a1b2c3d4e5f6")).toBe(true); // full id
    expect(matchKeyword(r, "a1b2c3")).toBe(true); // prefix
    expect(matchKeyword(r, "A1B2C3")).toBe(true); // case-insensitive
    expect(matchKeyword(r, "b2c3")).toBe(false); // not a prefix (mid-string)
    expect(matchKeyword({ ...baseRecord, agent_id: null }, "a1b2")).toBe(false);
  });

  // A vanished agent's id still sits in its sublanes' prompts ("reply: ay send
  // <id>"); an id-shaped keyword must never fall through to that prompt match.
  it("treats an id-shaped keyword as an identity selector (no cwd/prompt match)", async () => {
    const { matchKeyword } = await loadModule();
    const quoting = {
      ...baseRecord,
      agent_id: "0123456789ab",
      prompt: "you were spawned by d3e4f5a6b7c8 — reply: ay send d3e4f5a6b7c8",
      cwd: "/repo/alpha/tree/d3e4f5a6b7c8",
    };
    expect(matchKeyword(quoting, "d3e4f5a6b7c8")).toBe(false);
    expect(matchKeyword(quoting, "0123456789ab")).toBe(true); // its own id
    expect(matchKeyword(quoting, "0123456789AB")).toBe(true);
    // a short hex word is still an ordinary keyword
    expect(matchKeyword(quoting, "d3e4f5")).toBe(true);
  });
});

describe("subcommands.resolveOne exact-identity precedence", () => {
  const opts = { all: false, active: false, json: true, latest: true, cwdScope: null };

  it.runIf(process.platform === "win32")(
    "picks on Windows and leaves stdin usable for attach",
    async () => {
      const { resolveOne } = await loadModule();
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      for (const pid of [1111, 2222]) {
        await appendGlobalPid({
          pid,
          cli: "codex",
          cwd: "/repo/alpha",
          prompt: "pick-demo",
          started_at: Date.now() - pid,
          status: "active",
          log_file: null,
          exit_code: null,
          exit_reason: null,
        });
      }
      const input = Object.assign(new PassThrough(), {
        isTTY: false,
        isRaw: false,
        setRawMode: vi.fn(),
      });
      const stdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
      const tty = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
      Object.defineProperty(process, "stdin", { configurable: true, value: input });
      Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: true });
      try {
        const pick = () => resolveOne("pick-demo", { ...opts, latest: false });
        await expect(pick()).rejects.toThrow(/disambiguate/);
        input.isTTY = true;
        input.write("\x1b[B\r");
        expect((await pick()).pid).toBe(2222);
        expect(input.setRawMode.mock.calls).toEqual([[true], [false]]);
        expect(input.destroyed).toBe(false);
        expect(input.listenerCount("data")).toBe(0);
      } finally {
        Object.defineProperty(process, "stdin", stdin);
        if (tty) Object.defineProperty(process.stderr, "isTTY", tty);
        else Reflect.deleteProperty(process.stderr, "isTTY");
      }
    },
  );

  // Regression for the `/w/#room:206812` deep link rendering a sibling's terminal:
  // sharing the URL pastes the pid into other agents' prompts, so a bare pid
  // lookup fuzzily matched them too and the newest-first tiebreak won. Exact pid
  // must beat prompt-substring collisions.
  it("returns the agent whose pid IS the keyword over newer prompt-substring matches", async () => {
    const { resolveOne } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const now = Date.now();
    const base = {
      cwd: process.cwd(),
      log_file: null,
      status: "active" as const,
      exit_code: null,
      exit_reason: null,
    };
    // The real target — oldest.
    await appendGlobalPid({
      ...base,
      pid: 206812,
      cli: "codex",
      prompt: "do the thing",
      started_at: now - 60_000,
    });
    // Two newer claudes whose prompt embeds the share URL containing "206812".
    await appendGlobalPid({
      ...base,
      pid: 265959,
      cli: "claude",
      prompt: "https://agent-yes.com/w/#r2d058f:206812 is codex agent but renders claude",
      started_at: now - 2_000,
    });
    await appendGlobalPid({
      ...base,
      pid: 239973,
      cli: "claude",
      prompt: "look at https://agent-yes.com/w/#r2d058f:206812",
      started_at: now - 6_000,
    });

    const record = await resolveOne("206812", opts);
    expect(record.pid).toBe(206812);
    expect(record.cli).toBe("codex");
  });

  it("returns the agent whose agent_id IS the keyword over prompt-substring matches", async () => {
    const { resolveOne } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const now = Date.now();
    const base = {
      cwd: process.cwd(),
      log_file: null,
      status: "active" as const,
      exit_code: null,
      exit_reason: null,
    };
    await appendGlobalPid({
      ...base,
      pid: 111,
      cli: "codex",
      prompt: "target",
      agent_id: "a1b2c3d4e5f6",
      started_at: now - 60_000,
    });
    await appendGlobalPid({
      ...base,
      pid: 222,
      cli: "claude",
      prompt: "mentions a1b2c3d4e5f6 in passing",
      started_at: now - 1_000,
    });

    const record = await resolveOne("a1b2c3d4e5f6", opts);
    expect(record.pid).toBe(111);
  });
  // 2026-10-09: a parent's wrapper restarted under a new id; sends to the old
  // id keyword-matched every sublane whose prompt quoted it. With exactly one
  // such lane left, the send would have gone to that lane.
  it("refuses a stale id instead of resolving it to a lane that quotes it", async () => {
    const { resolveOne } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const base = {
      cwd: process.cwd(),
      log_file: null,
      exit_code: null,
      exit_reason: null,
      started_at: Date.now() - 1_000,
    };
    await appendGlobalPid({
      ...base,
      pid: 3333,
      cli: "claude",
      status: "active" as const,
      agent_id: "0123456789ab",
      prompt: "<ay-msg from parent — reply: ay send d3e4f5a6b7c8>",
    });
    await expect(resolveOne("d3e4f5a6b7c8", opts)).rejects.toThrow(/no live agent has id/);
    // the exited parent is named when its record is still in the index
    await appendGlobalPid({
      ...base,
      pid: 4444,
      cli: "claude",
      status: "exited" as const,
      agent_id: "d3e4f5a6b7c8",
      prompt: "cto",
    });
    await expect(resolveOne("d3e4f5a6b7c8", opts)).rejects.toThrow(/pid 4444 exited/);
    // the quoting lane is still reachable by its own id
    expect((await resolveOne("0123456789ab", opts)).pid).toBe(3333);
  });
});

describe("subcommands.runSubcommand routing", () => {
  it("returns null for unknown subcommands so cli.ts falls through", async () => {
    const { runSubcommand } = await loadModule();
    const code = await runSubcommand(["bun", "cli.js", "definitely-not-a-cmd"]);
    expect(code).toBeNull();
  });

  it.each([
    ["mint", "ay mint: usage: ay mint <pid|viewer|url|*> --caps "],
    ["term mint --ro=1 1111", "ay term: --ro takes no value\n"],
    ["ws ls everything", "ay ws: ws ls takes no positional args\n"],
  ])("says in one line what `ay %s` throws", async (args, line) => {
    const { runSubcommand } = await loadModule();
    const errors = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      expect(await runSubcommand(["bun", "cli.js", ...args.split(" ")])).toBe(1);
      expect(errors.mock.calls.flat().join("")).toMatch(/^.*\n$/);
      expect(errors.mock.calls.flat().join("")).toContain(line);
    } finally {
      errors.mockRestore();
    }
  });

  it("filters stale PIDs before attach and tail selection and tails every live match", async () => {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const errors = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const kill = vi.spyOn(process, "kill").mockImplementation((pid) => {
      if (pid === 1113) throw new Error("gone");
      return true;
    });
    try {
      for (const pid of [1111, 1112, 1113]) {
        const log_file = path.join(testHome, String(pid));
        await writeFile(log_file, "sample-" + pid + "\r\n");
        await appendGlobalPid({
          pid,
          cli: "demo",
          cwd: testHome,
          prompt: null,
          log_file,
          status: "active",
          exit_code: null,
          exit_reason: null,
          started_at: pid,
        });
      }
      const run = (...args: string[]) => runSubcommand(["bun", "cli.js", ...args]);
      expect(await run("attach", "demo", "--latest")).toBe(1);
      expect(errors.mock.calls.flat().join("")).toContain("pid 1112: no fifo_file");
      expect(await run("tail", "demo", "--latest")).toBe(0);
      expect(output.mock.calls.flat().join("").trim()).toBe("sample-1112");
      output.mockClear();
      expect(await run("tail", "--all")).toBe(0);
      const text = output.mock.calls.flat().join("");
      expect(text).toMatch(/pid 1112.*sample-1112.*pid 1111.*sample-1111/s);
      expect(text).not.toContain("1113");
    } finally {
      kill.mockRestore();
      output.mockRestore();
      errors.mockRestore();
    }
  });

  it("lists a message without its control characters", async () => {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const { recordInbox } = await import("./messageLog.ts");
    const to = { pid: 1111, cli: "demo", cwd: testHome };
    await appendGlobalPid({
      ...to,
      prompt: null,
      log_file: null,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: 1,
    });
    const body = "\x9b".repeat(100) + "a\ttab \x1b]0;title\x07 \x9b2J";
    await recordInbox({ at: 0, from: null, origin: "wire", to, body, wrapped: false });
    const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      expect(await runSubcommand(["bun", "cli.js", "msgs", "1111"])).toBe(0);
      expect(output.mock.calls.flat().join("")).toMatch(/ {2}← wire {16}a tab ]0;title 2J\n$/);
      output.mockClear();
      expect(await runSubcommand(["bun", "cli.js", "msgs", "1111", "--json"])).toBe(0);
      const json = output.mock.calls.flat().join("");
      expect(json).toMatch(/^\P{Cc}+\n$/u);
      expect(JSON.parse(json).body).toBe(body);
    } finally {
      output.mockRestore();
    }
  });

  // `ay attach . opencode` took `.` alone, which matched every agent in the dir.
  it("attach ANDs all of its positional tokens into one keyword", async () => {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const origCwd = process.cwd();
    const dir = await mkdtemp(path.join(tmpdir(), "ay-attach-kw-"));
    const stderr: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    try {
      process.chdir(dir);
      const base = {
        cwd: process.cwd(),
        prompt: null,
        log_file: null,
        status: "active" as const,
        exit_code: null,
        exit_reason: null,
      };
      const agents = [
        [3101, "claude"],
        [3102, "codex"],
        [process.pid, "opencode"],
      ] as const;
      for (const [pid, cli] of agents)
        await appendGlobalPid({ ...base, pid, cli, started_at: Date.now() - pid });
      (process.stderr as any).write = (s: any) => {
        stderr.push(String(s));
        return true;
      };
      // Resolves to the opencode agent alone; this fixture gives it no input channel.
      expect(await runSubcommand(["bun", "cli.js", "attach", ".", "opencode"])).toBe(1);
      expect(stderr.join("")).toContain(`ay attach: pid ${process.pid}: no fifo_file recorded`);
      stderr.length = 0;
      expect(await runSubcommand(["bun", "cli.js", "attach", ".", "nothing"])).toBe(1);
      expect(stderr.join("")).toContain('no agent matched ". nothing"');
    } finally {
      process.stderr.write = orig;
      process.chdir(origCwd);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("ls on an empty index prints 'no running agents'", async () => {
    const { runSubcommand } = await loadModule();
    const stderr: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (s: any) => {
      stderr.push(String(s));
      return true;
    };
    try {
      const code = await runSubcommand(["bun", "cli.js", "ls"]);
      expect(code).toBe(0);
      expect(stderr.join("")).toMatch(/no running agents/);
    } finally {
      process.stderr.write = orig;
    }
  });

  it("ls --json emits a parseable JSON array", async () => {
    const mod = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    await appendGlobalPid({
      pid: process.pid,
      cli: "claude",
      prompt: "live test",
      cwd: process.cwd(),
      log_file: null,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
    });

    const stdout: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (s: any) => {
      stdout.push(String(s));
      return true;
    };
    try {
      const code = await mod.runSubcommand(["bun", "cli.js", "ls", "--json"]);
      expect(code).toBe(0);
    } finally {
      process.stdout.write = orig;
    }

    const parsed = JSON.parse(stdout.join(""));
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed[0]).toMatchObject({ pid: process.pid, cli: "claude" });
  });

  it("read errors cleanly when keyword resolves to no agent", async () => {
    const { runSubcommand } = await loadModule();
    const stderr: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (s: any) => {
      stderr.push(String(s));
      return true;
    };
    try {
      const code = await runSubcommand(["bun", "cli.js", "read", "no-such-agent-keyword"]);
      expect(code).toBe(1);
      expect(stderr.join("")).toMatch(/no agent matched/);
    } finally {
      process.stderr.write = orig;
    }
  });

  it("send refuses when missing arguments", async () => {
    const { runSubcommand } = await loadModule();
    const stderr: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (s: any) => {
      stderr.push(String(s));
      return true;
    };
    try {
      const code = await runSubcommand(["bun", "cli.js", "send"]);
      expect(code).toBe(1);
      expect(stderr.join("")).toMatch(/usage:/);
    } finally {
      process.stderr.write = orig;
    }
  });

  it("send errors when matched record has no fifo_file", async () => {
    const mod = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    await appendGlobalPid({
      pid: process.pid,
      cli: "claude",
      prompt: "no-fifo-test",
      cwd: process.cwd(),
      log_file: null,
      fifo_file: null, // explicitly missing — old Rust agent
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
    });

    const stderr: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (s: any) => {
      stderr.push(String(s));
      return true;
    };
    try {
      const code = await mod.runSubcommand([
        "bun",
        "cli.js",
        "send",
        String(process.pid),
        "anything",
      ]);
      // Was 1. A record with no FIFO is the same fact as a FIFO nobody reads —
      // nothing can be delivered — so it now carries the same distinguishable
      // status. The message is unchanged.
      expect(code).toBe(3);
      expect(stderr.join("")).toMatch(/no fifo_file recorded/);
    } finally {
      process.stderr.write = orig;
    }
  });
});

describe("subcommands.cmdLs human table", () => {
  function captureStdout() {
    const chunks: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (s: any) => {
      chunks.push(String(s));
      return true;
    };
    return {
      get text() {
        return chunks.join("");
      },
      restore() {
        process.stdout.write = orig;
      },
    };
  }

  it("prints a header and row for each record", async () => {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    await appendGlobalPid({
      pid: process.pid,
      cli: "claude",
      prompt: "table format test",
      // A non-repo cwd: in a repo the NOTE column leads with the branch, and a
      // long branch name truncates the prompt this test looks for.
      cwd: testHome,
      log_file: null,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now() - 5000,
    });

    const cap = captureStdout();
    try {
      const code = await runSubcommand(["bun", "cli.js", "ls", "--cwd", testHome]);
      expect(code).toBe(0);
    } finally {
      cap.restore();
    }
    expect(cap.text).toMatch(/PID\s+CLI\s+STATUS\s+IDLE\s+COST\s+CWD\s+NOTE\/PROMPT/);
    expect(cap.text).toMatch(new RegExp(`${process.pid}\\s`));
    expect(cap.text).toMatch(/claude/);
    expect(cap.text).toMatch(/table format test/);
  });

  it("renders ages across seconds/minutes/hours/days correctly", async () => {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const now = Date.now();
    // four records with ages spanning the four units; use distinct fake pids
    // that won't pass liveOnly, so use process.pid for one and --all for full.
    await appendGlobalPid({
      pid: process.pid,
      cli: "claude",
      prompt: "x",
      cwd: process.cwd(),
      log_file: null,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: now - 2_000, // 2s
    });

    const cap = captureStdout();
    try {
      await runSubcommand(["bun", "cli.js", "ls"]);
    } finally {
      cap.restore();
    }
    // age column should show "2s"
    expect(cap.text).toMatch(/\b2s\b/);
  });

  it("scopes to --cwd <dir>", async () => {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    await appendGlobalPid({
      pid: process.pid,
      cli: "claude",
      prompt: "should appear",
      cwd: process.cwd(),
      log_file: null,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
    });
    const otherCwd = await mkdtemp(path.join(tmpdir(), "ay-other-"));
    try {
      // No record under otherCwd → scoped ls finds nothing
      const stderr: string[] = [];
      const orig = process.stderr.write.bind(process.stderr);
      (process.stderr as any).write = (s: any) => {
        stderr.push(String(s));
        return true;
      };
      try {
        const code = await runSubcommand(["bun", "cli.js", "ls", "--cwd", otherCwd]);
        expect(code).toBe(0);
        expect(stderr.join("")).toMatch(/no running agents/);
      } finally {
        process.stderr.write = orig;
      }
    } finally {
      await rm(otherCwd, { recursive: true, force: true }).catch(() => null);
    }
  });

  it.each([".", "./"])("ls %s only lists this directory even with cached remotes", async (dot) => {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const { writeRemoteAlias } = await import("./remotes.ts");
    const { writeRemoteSnapshot } = await import("./remoteCache.ts");
    const here = {
      pid: process.pid,
      cli: "codex",
      prompt: null,
      cwd: process.cwd(),
      log_file: null,
      status: "active" as const,
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
    };
    await appendGlobalPid(here);
    await appendGlobalPid({
      ...here,
      pid: here.pid + 1,
      cli: "nested",
      cwd: path.join(here.cwd, "child"),
    });
    await writeRemoteAlias("other", { url: "http://example.invalid", token: "test" });
    await writeRemoteSnapshot({
      version: 1,
      alias: "other",
      fetchedAt: Date.now(),
      records: [{ ...here, cli: "remote" }],
      error: null,
    });

    const cap = captureStdout();
    try {
      expect(await runSubcommand(["bun", "cli.js", "ls", dot])).toBe(0);
    } finally {
      cap.restore();
    }
    expect(cap.text).toMatch(new RegExp(`^\\s*${here.pid}\\s+codex\\s`, "m"));
    expect(cap.text).not.toMatch(/^HOST\s|^\s*\d+\s+nested\s|\d+\s+remote\s/m);
  });

  it("ls --cwd <dir> stays local and filters by cwd even with cached remotes", async () => {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const { writeRemoteAlias } = await import("./remotes.ts");
    const { writeRemoteSnapshot } = await import("./remoteCache.ts");
    const base = {
      pid: process.pid,
      cli: "codex",
      prompt: null,
      cwd: "/repo/alpha",
      log_file: null,
      status: "active" as const,
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
    };
    await appendGlobalPid(base);
    await appendGlobalPid({ ...base, pid: base.pid + 1, cli: "outside", cwd: "/repo/beta" });
    await writeRemoteAlias("other", { url: "http://example.invalid", token: "test" });
    await writeRemoteSnapshot({
      version: 1,
      alias: "other",
      fetchedAt: Date.now(),
      records: [
        { ...base, pid: 2222, cli: "remote-in", cwd: "/repo/alpha/sub" },
        { ...base, pid: 3333, cli: "remote-out", cwd: "/repo/gamma" },
        {
          ...base,
          pid: 4444,
          cli: "remote-wd",
          cwd: "/repo/delta",
          workdir: "/repo/alpha/worktree",
        },
      ],
      error: null,
    });

    const localCap = captureStdout();
    try {
      expect(await runSubcommand(["bun", "cli.js", "ls", "--cwd", "/repo/alpha"])).toBe(0);
    } finally {
      localCap.restore();
    }
    expect(localCap.text).toMatch(new RegExp(`^\\s*${base.pid}\\s+codex\\s`, "m"));
    expect(localCap.text).not.toMatch(/^HOST\s|\boutside\b|\bremote-in\b|\bremote-out\b/m);

    const allCap = captureStdout();
    try {
      expect(
        await runSubcommand([
          "bun",
          "cli.js",
          "ls",
          "--json",
          "--all-remotes",
          "--cwd",
          "/repo/alpha",
        ]),
      ).toBe(0);
    } finally {
      allCap.restore();
    }
    const parsed = JSON.parse(allCap.text);
    expect(parsed.local.map((r: any) => r.pid)).toEqual([base.pid]);
    expect(parsed.remotes.other.records.map((r: any) => r.pid)).toEqual([2222, 4444]);
  });

  it("ls <remote-alias> --cwd <dir> filters output while caching full snapshot", async () => {
    const { runSubcommand } = await loadModule();
    const { writeRemoteAlias } = await import("./remotes.ts");
    const { readRemoteSnapshot } = await import("./remoteCache.ts");
    await writeRemoteAlias("other", { url: "http://example.invalid", token: "test-token" });

    const remoteRows = [
      { pid: 2222, cli: "claude", cwd: "/repo/alpha/sub", status: "idle", started_at: Date.now() },
      { pid: 3333, cli: "codex", cwd: "/repo/gamma", status: "idle", started_at: Date.now() },
      {
        pid: 4444,
        cli: "opencode",
        cwd: "/repo/delta",
        workdir: "/repo/alpha/worktree",
        workdir_source: "observed",
        status: "idle",
        started_at: Date.now(),
      },
    ];
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify(remoteRows), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const cap = captureStdout();
    try {
      expect(
        await runSubcommand(["bun", "cli.js", "ls", "other", "--json", "--cwd", "/repo/alpha"]),
      ).toBe(0);
    } finally {
      cap.restore();
      vi.unstubAllGlobals();
    }

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const shown = JSON.parse(cap.text);
    expect(shown.map((r: any) => r.pid)).toEqual([2222, 4444]);

    const snap = await readRemoteSnapshot("other");
    expect(snap?.records.map((r: any) => r.pid)).toEqual([2222, 3333, 4444]);
  });

  it("--local forces the rich local-only table (IDLE column, no HOST column)", async () => {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    await appendGlobalPid({
      pid: process.pid,
      cli: "claude",
      prompt: "local only please",
      cwd: process.cwd(),
      log_file: null,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now() - 5000,
    });
    const cap = captureStdout();
    try {
      const code = await runSubcommand(["bun", "cli.js", "ls", "--local"]);
      expect(code).toBe(0);
    } finally {
      cap.restore();
    }
    // The local table has an IDLE column under NOTE/PROMPT; the aggregated remote
    // table has a HOST column and no COST. --local must pick the former.
    expect(cap.text).toMatch(/PID\s+CLI\s+STATUS\s+IDLE\s+COST\s+CWD\s+NOTE\/PROMPT/);
    expect(cap.text).not.toMatch(/^HOST\s/m);
    expect(cap.text).toMatch(new RegExp(`${process.pid}\\s`));
  });
});

describe("subcommands.cmdRead renders raw log via xterm-headless", () => {
  it("tail -n N emits last N lines of rendered output", async () => {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    // Build a tiny synthetic raw log: 100 newline-separated lines.
    const tmp = await mkdtemp(path.join(tmpdir(), "ay-raw-log-"));
    try {
      const logPath = path.join(tmp, "x.raw.log");
      const lines: string[] = [];
      for (let i = 0; i < 100; i++) lines.push(`line-${i}`);
      await writeFile(logPath, lines.join("\r\n") + "\r\n");

      await appendGlobalPid({
        pid: process.pid,
        cli: "claude",
        prompt: null,
        cwd: process.cwd(),
        log_file: logPath,
        status: "active",
        exit_code: null,
        exit_reason: null,
        started_at: Date.now(),
      });

      const stdout: string[] = [];
      const orig = process.stdout.write.bind(process.stdout);
      (process.stdout as any).write = (s: any) => {
        stdout.push(String(s));
        return true;
      };
      try {
        const code = await runSubcommand(["bun", "cli.js", "tail", String(process.pid), "-n", "5"]);
        expect(code).toBe(0);
      } finally {
        process.stdout.write = orig;
      }
      const text = stdout.join("");
      // last 5 lines should be 95..99
      expect(text).toMatch(/line-99/);
      expect(text).toMatch(/line-95/);
      // earlier lines should NOT be in output
      expect(text).not.toMatch(/line-50\b/);
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => null);
    }
  });

  it("read errors when log_file path is missing on disk", async () => {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    await appendGlobalPid({
      pid: process.pid,
      cli: "claude",
      prompt: null,
      cwd: process.cwd(),
      log_file: "/nonexistent/path/to/log",
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
    });
    const stderr: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (s: any) => {
      stderr.push(String(s));
      return true;
    };
    try {
      const code = await runSubcommand(["bun", "cli.js", "read", String(process.pid)]);
      expect(code).toBe(1);
      expect(stderr.join("")).toMatch(/log file not found/);
    } finally {
      process.stderr.write = orig;
    }
  });
});

describe("subcommands.FollowedLog", () => {
  it("reads on when the log was cut or taken away", async () => {
    const { FollowedLog } = await loadModule();
    const dir = await mkdtemp(path.join(tmpdir(), "ay-follow-"));
    const file = path.join(dir, "1111.raw.log");
    const written = `${"zero ".repeat(2_000)}one two `;
    await writeFile(file, written);
    const log = await FollowedLog.open(file);
    const more = async () => Buffer.from(await log.more()).toString();
    try {
      expect(Buffer.from(await log.soFar()).toString()).toBe(written);
      expect(await more()).toBe("");
      await appendFile(file, "three ");
      expect(await more()).toBe("three ");

      // In the same file, as the runtimes do it. They keep more than is compared.
      await writeFile(file, `${written.slice(-5_000)}three four `);
      expect(await more()).toBe("four ");
      // Of what it does not know, nobody can say what is new.
      await writeFile(file, "all new");
      expect(await more()).toBe("");

      const writer = await open(file, "a");
      await rm(file);
      await writer.write(", the last words");
      await writer.close();
      expect(await more()).toBe(", the last words");
      await expect(more()).rejects.toThrow(/ENOENT/);
    } finally {
      await log.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("subcommands.cmdSend writes bytes to FIFO", () => {
  // Skip on non-unix because FIFO creation requires mkfifo
  const itUnix = process.platform === "linux" || process.platform === "darwin";

  it.skipIf(!itUnix)("delivers a message to a real FIFO", async () => {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const { spawnSync } = await import("child_process");
    const tmp = await mkdtemp(path.join(tmpdir(), "ay-fifo-"));
    try {
      const fifo = path.join(tmp, "test.fifo");
      const r = spawnSync("mkfifo", [fifo]);
      if (r.status !== 0) {
        // mkfifo unavailable — skip
        return;
      }

      // Open RDWR side first (matches Rust behaviour) so writes don't block.
      const fs = await import("fs");
      const rdwrFd = fs.openSync(fifo, fs.constants.O_RDWR);

      await appendGlobalPid({
        pid: process.pid,
        cli: "claude",
        prompt: null,
        cwd: process.cwd(),
        log_file: null,
        fifo_file: fifo,
        status: "active",
        exit_code: null,
        exit_reason: null,
        started_at: Date.now(),
      });

      const stdout: string[] = [];
      const orig = process.stdout.write.bind(process.stdout);
      (process.stdout as any).write = (s: any) => {
        stdout.push(String(s));
        return true;
      };
      // Isolate from the send-safety guard: if the suite itself runs inside an
      // ay-managed agent, AGENT_YES_PID would make cmdSend treat this as an agent
      // sender (adding a "from …" prefix / blocking). Force-send to test pure
      // byte delivery. --force keeps the agent prefix off only when no agent
      // context resolves, so also clear AGENT_YES_PID for determinism.
      const savedAyPid = process.env.AGENT_YES_PID;
      delete process.env.AGENT_YES_PID;
      try {
        const code = await runSubcommand([
          "bun",
          "cli.js",
          "send",
          String(process.pid),
          "hello-fifo",
          "--force",
        ]);
        // Bytes written, but no destination log can prove submission: a distinct
        // retryable status, not "sent" and not the "still in input" failure (1).
        expect(code).toBe(5);
        expect(stdout.join("")).toMatch(/UNCONFIRMED/);
      } finally {
        process.stdout.write = orig;
        if (savedAyPid !== undefined) process.env.AGENT_YES_PID = savedAyPid;
      }

      // Now read the bytes back from our RDWR fd.
      const buf = Buffer.alloc(4096);
      const n = fs.readSync(rdwrFd, buf, 0, buf.length, null);
      const received = buf.subarray(0, n).toString();
      // Delivered as ONE bracketed paste (the target CLI declares the mode), so
      // the receiving TUI never has to guess the burst's boundaries.
      //
      // The CR after the END marker is the load-bearing half: inside a paste a
      // CR is content, so it would insert a newline and submit nothing, leaving
      // the message unsent in the composer with no error anywhere. This is the
      // guard against a refactor folding `trailing` into the framed string.
      expect(received).toBe(`${PASTE_START}hello-fifo${PASTE_END}\r`);
      fs.closeSync(rdwrFd);
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => null);
    }
  });

  it.skipIf(!itUnix)(
    "classifies an existing but unreadable log_file (e.g. a directory) as exit 5 UNCONFIRMED",
    async () => {
      const { runSubcommand } = await loadModule();
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      const { readMailbox } = await import("./messageLog.ts");
      const { spawnSync } = await import("child_process");
      const tmp = await mkdtemp(path.join(tmpdir(), "ay-fifo-dirlog-"));
      try {
        const fifo = path.join(tmp, "test.fifo");
        const dirLog = path.join(tmp, "not-a-file.raw.log");
        await mkdir(dirLog, { recursive: true });
        if (spawnSync("mkfifo", [fifo]).status !== 0) return;

        const fs = await import("fs");
        const rdwrFd = fs.openSync(fifo, fs.constants.O_RDWR);
        await appendGlobalPid({
          pid: process.pid,
          cli: "claude",
          prompt: null,
          cwd: tmp,
          log_file: dirLog,
          fifo_file: fifo,
          status: "active",
          exit_code: null,
          exit_reason: null,
          started_at: Date.now(),
        });

        const stdout: string[] = [];
        const orig = process.stdout.write.bind(process.stdout);
        (process.stdout as any).write = (s: any) => {
          stdout.push(String(s));
          return true;
        };
        const savedAyPid = process.env.AGENT_YES_PID;
        delete process.env.AGENT_YES_PID;
        try {
          const code = await runSubcommand([
            "bun",
            "cli.js",
            "send",
            String(process.pid),
            "hello-unreadable",
            "--force",
          ]);
          expect(code).toBe(5);
          expect(stdout.join("")).toMatch(/UNCONFIRMED/);
          const inbox = await readMailbox(tmp, "inbox");
          expect(inbox.at(-1)).toMatchObject({
            body: "hello-unreadable",
            confirmed: false,
            submission: "unconfirmed",
          });

          // Absent log_file takes the deliverBody fallback and also persists "unconfirmed".
          await appendGlobalPid({
            pid: process.pid,
            cli: "claude",
            prompt: null,
            cwd: tmp,
            log_file: null,
            fifo_file: fifo,
            status: "active",
            exit_code: null,
            exit_reason: null,
            started_at: Date.now(),
          });
          stdout.length = 0;
          const noLogCode = await runSubcommand([
            "bun",
            "cli.js",
            "send",
            String(process.pid),
            "hello-no-log",
            "--force",
          ]);
          expect(noLogCode).toBe(5);
          expect(stdout.join("")).toMatch(/UNCONFIRMED/);
          const inboxAfter = await readMailbox(tmp, "inbox");
          expect(inboxAfter.at(-1)).toMatchObject({
            body: "hello-no-log",
            confirmed: false,
            submission: "unconfirmed",
          });
        } finally {
          process.stdout.write = orig;
          if (savedAyPid !== undefined) process.env.AGENT_YES_PID = savedAyPid;
          fs.closeSync(rdwrFd);
        }
      } finally {
        await rm(tmp, { recursive: true, force: true }).catch(() => null);
      }
    },
  );

  it.skipIf(!itUnix)(
    "extractNeedsInput detects a menu prompt through a recovered /proc fd when expectedLogPath is passed",
    async () => {
      const { extractNeedsInput } = await loadModule();
      const { symlink } = await import("fs/promises");
      const tmp = await mkdtemp(path.join(tmpdir(), "ay-proc-menu-"));
      try {
        const log = path.join(tmp, "123.raw.log");
        await writeFile(log, "Do you want to proceed?\r\n❯ 1. Yes\r\n  2. No\r\nEsc to cancel\r\n");
        const fdDir = path.join(tmp, "proc", "123", "fd");
        const fdLink = path.join(fdDir, "12");
        await mkdir(fdDir, { recursive: true });
        await symlink(log, fdLink);

        // Without expectedLogPath, proc fd verification fails closed.
        expect(await extractNeedsInput(fdLink, "claude")).toBe(null);
        // With expectedLogPath, menu detection succeeds on the recovered descriptor.
        const ni = await extractNeedsInput(fdLink, "claude", log);
        expect(ni).not.toBe(null);
        expect(ni?.question).toContain("Do you want to proceed?");
      } finally {
        await rm(tmp, { recursive: true, force: true }).catch(() => null);
      }
    },
  );

  it.skipIf(!itUnix)(
    "preserves exit 5 UNCONFIRMED on an identical duplicate retry within 60s without re-writing to the FIFO",
    async () => {
      const { runSubcommand } = await loadModule();
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      const { spawnSync } = await import("child_process");
      const tmp = await mkdtemp(path.join(tmpdir(), "ay-fifo-dup-unconfirmed-"));
      try {
        const fifo = path.join(tmp, "test.fifo");
        if (spawnSync("mkfifo", [fifo]).status !== 0) return;

        const fs = await import("fs");
        const rdwrFd = fs.openSync(fifo, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
        const senderPid = 919191;
        await appendGlobalPid({
          pid: senderPid,
          cli: "claude",
          prompt: null,
          cwd: tmp,
          log_file: null,
          status: "active",
          exit_code: null,
          exit_reason: null,
          started_at: Date.now(),
          wrapper_pid: process.ppid,
          agent_id: "aa1122334455",
        });
        await appendGlobalPid({
          pid: process.pid,
          cli: "claude",
          prompt: null,
          cwd: tmp,
          log_file: null,
          fifo_file: fifo,
          status: "active",
          exit_code: null,
          exit_reason: null,
          started_at: Date.now(),
          agent_id: "bb1122334455",
        });
        // Satisfy the recency guard without --force (since --force bypasses dedupe).
        await writeFile(
          path.join(process.env.AGENT_YES_HOME!, "reads.jsonl"),
          JSON.stringify({ by: `agent:${senderPid}`, target: process.pid, at: Date.now() }) + "\n",
        );

        const stdout: string[] = [];
        const origOut = process.stdout.write.bind(process.stdout);
        (process.stdout as any).write = (s: any) => (stdout.push(String(s)), true);
        const origErr = process.stderr.write.bind(process.stderr);
        (process.stderr as any).write = () => true;
        const savedAyPid = process.env.AGENT_YES_PID;
        process.env.AGENT_YES_PID = String(process.ppid);
        try {
          const first = await runSubcommand([
            "bun",
            "cli.js",
            "send",
            String(process.pid),
            "hello-dup-unconfirmed",
          ]);
          expect(first).toBe(5);
          expect(stdout.join("")).toMatch(/UNCONFIRMED/);

          // Drain the first write from the FIFO.
          const buf = Buffer.alloc(4096);
          const n = fs.readSync(rdwrFd, buf, 0, buf.length, null);
          expect(n).toBeGreaterThan(0);

          // An identical retry within 60s must suppress the write and keep exit 5.
          stdout.length = 0;
          const retry = await runSubcommand([
            "bun",
            "cli.js",
            "send",
            String(process.pid),
            "hello-dup-unconfirmed",
          ]);
          expect(retry).toBe(5);
          expect(stdout.join("")).toMatch(/DUPLICATE/);
          expect(() => fs.readSync(rdwrFd, buf, 0, buf.length, null)).toThrow();
        } finally {
          process.stdout.write = origOut;
          process.stderr.write = origErr;
          if (savedAyPid === undefined) delete process.env.AGENT_YES_PID;
          else process.env.AGENT_YES_PID = savedAyPid;
          fs.closeSync(rdwrFd);
        }
      } finally {
        await rm(tmp, { recursive: true, force: true }).catch(() => null);
      }
    },
  );

  // The two ways framing must NOT happen, checked on the wire rather than on the
  // predicate — a wiring mistake here is invisible to a unit test.
  const fifoCase = async (cli: string, body: string) => {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const { spawnSync } = await import("child_process");
    const tmp = await mkdtemp(path.join(tmpdir(), "ay-fifo-"));
    const fifo = path.join(tmp, "test.fifo");
    if (spawnSync("mkfifo", [fifo]).status !== 0) return null;
    const fs = await import("fs");
    const rdwrFd = fs.openSync(fifo, fs.constants.O_RDWR);
    await appendGlobalPid({
      pid: process.pid,
      cli,
      prompt: null,
      cwd: process.cwd(),
      log_file: null,
      fifo_file: fifo,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
    });
    const orig = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = () => true;
    const savedAyPid = process.env.AGENT_YES_PID;
    delete process.env.AGENT_YES_PID;
    try {
      await runSubcommand([
        "bun",
        "cli.js",
        "send",
        String(process.pid),
        body,
        "--force",
        "--raw-keys",
      ]);
    } finally {
      process.stdout.write = orig;
      if (savedAyPid !== undefined) process.env.AGENT_YES_PID = savedAyPid;
    }
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(rdwrFd, buf, 0, buf.length, null);
    fs.closeSync(rdwrFd);
    await rm(tmp, { recursive: true, force: true }).catch(() => null);
    return buf.subarray(0, n).toString();
  };

  it.skipIf(!itUnix)("never frames a CLI that does not enable the mode", async () => {
    // bash would receive ESC[200~ as literal text on its command line.
    const received = await fifoCase("bash", "echo hi");
    if (received === null) return;
    expect(received).toBe("echo hi\r");
  });

  it.skipIf(!itUnix)("never frames a slash command — pasted text is not typing", async () => {
    // A CLI recognizes /exit only when typed; framing it would deliver the text
    // of a command the sender meant to run.
    const received = await fifoCase("claude", "/model opus");
    if (received === null) return;
    expect(received).toBe("/model opus\r");
  });

  it("--code=none skips the trailing CR", async () => {
    const { controlCodeFromName } = await loadModule();
    expect(controlCodeFromName("none")).toBe("");
  });

  it.skipIf(!itUnix)(
    "routes a bare 'exit' to the graceful /exit, not the literal word",
    async () => {
      const { runSubcommand } = await loadModule();
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      const { spawnSync } = await import("child_process");
      const tmp = await mkdtemp(path.join(tmpdir(), "ay-fifo-"));
      try {
        const fifo = path.join(tmp, "exit.fifo");
        if (spawnSync("mkfifo", [fifo]).status !== 0) return;
        const fs = await import("fs");
        const rdwrFd = fs.openSync(fifo, fs.constants.O_RDWR);
        await appendGlobalPid({
          pid: process.pid,
          cli: "claude",
          prompt: null,
          cwd: process.cwd(),
          log_file: null,
          fifo_file: fifo,
          status: "active",
          exit_code: null,
          exit_reason: null,
          started_at: Date.now(),
        });
        const stdout: string[] = [];
        const orig = process.stdout.write.bind(process.stdout);
        (process.stdout as any).write = (s: any) => (stdout.push(String(s)), true);
        const savedAyPid = process.env.AGENT_YES_PID;
        delete process.env.AGENT_YES_PID;
        try {
          const code = await runSubcommand([
            "bun",
            "cli.js",
            "send",
            String(process.pid),
            "exit",
            "--force",
          ]);
          expect(code).toBe(0);
          expect(stdout.join("")).toMatch(/exit requested/);
        } finally {
          process.stdout.write = orig;
          if (savedAyPid !== undefined) process.env.AGENT_YES_PID = savedAyPid;
        }
        const buf = Buffer.alloc(4096);
        const n = fs.readSync(rdwrFd, buf, 0, buf.length, null);
        // The real `/exit` command + Enter — NOT the literal "exit\r" that claude ignores.
        expect(buf.subarray(0, n).toString()).toBe("/exit\r");
        fs.closeSync(rdwrFd);
      } finally {
        await rm(tmp, { recursive: true, force: true }).catch(() => null);
      }
    },
  );
});

describe("subcommands.isExitRequest", () => {
  it("matches the bare exit word and the literal /exit (any case, trimmed)", async () => {
    const { isExitRequest } = await loadModule();
    for (const s of ["exit", "/exit", "  exit ", "EXIT", "/Exit", "\nexit\n"]) {
      expect(isExitRequest(s)).toBe(true);
    }
  });
  it("does NOT match a sentence that merely contains 'exit'", async () => {
    const { isExitRequest } = await loadModule();
    for (const s of [
      "please exit now",
      "exit the loop after step 3",
      "do not exit",
      "exiting",
      "",
    ]) {
      expect(isExitRequest(s)).toBe(false);
    }
  });
});

describe("subcommands.isSlashCommand", () => {
  it("matches a body that starts with a slash command (so it is sent unprefixed)", async () => {
    const { isSlashCommand } = await loadModule();
    for (const s of ["/compact", "/clear", "/model sonnet", "/resume\nmore text"]) {
      expect(isSlashCommand(s)).toBe(true);
    }
  });
  it("does NOT match plain prose, or a slash not at column 0", async () => {
    const { isSlashCommand } = await loadModule();
    for (const s of [
      "please run /compact",
      " /compact", // leading space — the CLI won't parse it as a command either
      "//two slashes... wait, no letter after first slash",
      "/ ",
      "hello",
      "",
    ]) {
      expect(isSlashCommand(s)).toBe(false);
    }
  });
});

describe("subcommands.waitForLogQuiet", () => {
  it("resolves once writes to the file stop for quietMs, with the final size", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-quiet-"));
    try {
      const log = path.join(dir, "a.log");
      await writeFile(log, "hello");
      const { waitForLogQuiet } = await loadModule();
      const size = await waitForLogQuiet(log, 50, 500);
      expect(size).toBe(5);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => null);
    }
  });

  it("returns the last observed size when maxWaitMs elapses without ever going quiet", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-quiet-"));
    try {
      const log = path.join(dir, "a.log");
      await writeFile(log, "x");
      const timer = setInterval(() => {
        appendFileSync(log, "x");
      }, 20);
      try {
        const { waitForLogQuiet } = await loadModule();
        const start = Date.now();
        const size = await waitForLogQuiet(log, 50, 200);
        expect(Date.now() - start).toBeGreaterThanOrEqual(190); // hit the cap, not the quiet window
        expect(size).toBeGreaterThan(0);
      } finally {
        clearInterval(timer);
      }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => null);
    }
  });

  it("returns null when the file can't be stat'd", async () => {
    const { waitForLogQuiet } = await loadModule();
    expect(await waitForLogQuiet("/no/such/file/here", 50, 200)).toBeNull();
  });
});

describe("subcommands.submitAndConfirm (ay send swallowed-Enter fix)", () => {
  const itUnix = process.platform === "linux" || process.platform === "darwin";
  // claude's shipped `working` busy marker — matches cliDefaults()["claude"].working.
  const BUSY = "⏺ Cogitating…\r\nesc to interrupt · ← for agents\r\n";
  const IDLE = "❯ some leftover unsent text\r\n"; // no busy marker, never changes

  const rec = (over: any) => ({
    pid: process.pid,
    cli: "claude",
    prompt: null,
    cwd: "/tmp",
    log_file: null,
    fifo_file: null,
    status: "active",
    exit_code: null,
    exit_reason: null,
    started_at: 0,
    ...over,
  });

  /**
   * `fn` gets the fifo path plus `onKeystroke()`, which resolves once
   * submitAndConfirm's trailing code actually lands on the fifo.
   *
   * Tests that need the agent to "react" MUST hang that reaction off
   * `onKeystroke()` rather than a `setTimeout`. submitAndConfirm snapshots the
   * log size and the current working-marker state BEFORE it writes to the fifo,
   * and it only does that after `cliDefaults()` has parsed the config — so a
   * wall-clock timer races that setup. Under load the setup wins, the "reaction"
   * lands in the pre-write snapshot, and the assertion flips: growth gets folded
   * into `sizeBefore`, and a busy marker reads as `wasAlreadyWorking` (which the
   * false-positive guard below deliberately treats as NOT confirmed).
   */
  async function withFifo(
    fn: (
      fifo: string,
      onKeystroke: (timeoutMs?: number, observe?: (bytes: string) => void) => Promise<boolean>,
    ) => Promise<void>,
  ) {
    const { spawnSync } = await import("child_process");
    const dir = await mkdtemp(path.join(tmpdir(), "ay-confirm-"));
    const fifo = path.join(dir, "test.fifo");
    try {
      const r = spawnSync("mkfifo", [fifo]);
      if (r.status !== 0) return; // mkfifo unavailable — skip
      const fs = await import("fs");
      const rdwrFd = fs.openSync(fifo, fs.constants.O_RDWR); // keeps writes from blocking
      // A SEPARATE non-blocking reader: rdwrFd is never read from, so the
      // keystroke is still here to be observed. O_NONBLOCK is load-bearing —
      // a blocking readSync on an empty fifo wedges the whole vitest worker.
      const readFd = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      const onKeystroke = async (
        timeoutMs = 5_000,
        observe?: (bytes: string) => void,
      ): Promise<boolean> => {
        const buf = Buffer.alloc(64);
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          try {
            const count = fs.readSync(readFd, buf, 0, buf.length, null);
            if (count > 0) {
              observe?.(buf.subarray(0, count).toString());
              return true;
            }
          } catch (err: any) {
            if (err?.code !== "EAGAIN") throw err; // EAGAIN = nothing yet
          }
          await new Promise((r) => setTimeout(r, 5));
        }
        return false;
      };
      try {
        await fn(fifo, onKeystroke);
      } finally {
        fs.closeSync(readFd);
        fs.closeSync(rdwrFd);
      }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => null);
    }
  }

  it.skipIf(!itUnix).each([
    ["agy", "\r"],
    ["claude", "\r"],
    ["codex", "\r"],
    ["agy", "\x1bm"],
  ])("delivers %s submit %j without substituting a cancellation key", async (cli, code) => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-immediate-"));
    try {
      const log = path.join(dir, "agent.log");
      const marker = "<ay-msg abc12345";
      const prompt = cli === "agy" ? ">" : "❯";
      const busy = cli === "agy" ? "Running command..." : "Working (esc to interrupt)";
      await writeFile(log, `${busy}\r\n${prompt} ${marker}\r\nAlt+M to send immediately\r\n`);
      const { submitAndConfirm } = await loadModule();
      await withFifo(async (fifo, onKeystroke) => {
        let bytes = "";
        const reaction = onKeystroke(5000, (value) => {
          bytes = value;
        }).then(async (got) => {
          if (got) await writeFile(log, `${prompt} ${marker}\r\nAccepted\r\n${prompt}\r\n`);
          return got;
        });
        const result = await submitAndConfirm(rec({ cli, log_file: log }), fifo, code, marker);
        expect(await reaction).toBe(true);
        expect(bytes).toBe(code);
        expect(result.submission).toBe("submitted");
        expect(result.confirmed).toBe(true);
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!itUnix)(
    "never retries an explicit immediate shortcut even when input stays in the composer",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-immediate-once-"));
      try {
        const log = path.join(dir, "agent.log");
        const marker = "<ay-msg abc12345";
        await writeFile(log, `> ${marker}\r\nAlt+M to send immediately\r\n`);
        const { submitAndConfirm } = await loadModule();
        await withFifo(async (fifo, onKeystroke) => {
          const received = onKeystroke();
          const result = await submitAndConfirm(
            rec({ cli: "agy", log_file: log }),
            fifo,
            "\x1bm",
            marker,
          );
          expect(await received).toBe(true);
          expect(result.confirmed).toBe(false);
          expect(await onKeystroke(100)).toBe(false);
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!itUnix)(
    "confirms on the first attempt when the busy marker newly appears after sending",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-confirm-log-"));
      try {
        const log = path.join(dir, "a.log");
        await writeFile(log, "❯ \r\n"); // idle — no busy marker yet
        const { submitAndConfirm } = await loadModule();
        await withFifo(async (fifo, onKeystroke) => {
          // The Enter kicks off work: the busy marker appears once the keystroke
          // has actually landed — a genuine idle→busy transition, and one that
          // provably happens AFTER submitAndConfirm's pre-write snapshot.
          const reacted = onKeystroke().then((got) => {
            if (got) appendFileSync(log, "some leftover unsent text\r\n" + BUSY + "❯ \r\n");
            return got;
          });
          const { confirmed, screen } = await submitAndConfirm(
            rec({ log_file: log }),
            fifo,
            "\r",
            "some leftover unsent text",
          );
          expect(await reacted).toBe(true); // the fifo really carried the Enter
          expect(confirmed).toBe(true);
          expect(screen.join("\n")).toContain("esc to interrupt");
        });
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
  );

  it.skipIf(!itUnix)(
    "does NOT confirm from a busy marker that was already on screen before sending (false-positive guard)",
    async () => {
      // A screen already showing "esc to interrupt" (busy from whatever the agent
      // was already doing) proves nothing about whether THIS Enter landed — e.g.
      // it could be sitting queued, unsubmitted, behind an unrelated in-flight
      // turn. Static and unchanging (no growth either), so this must NOT confirm.
      const dir = await mkdtemp(path.join(tmpdir(), "ay-confirm-log-"));
      try {
        const log = path.join(dir, "a.log");
        await writeFile(log, BUSY);
        const { submitAndConfirm } = await loadModule();
        await withFifo(async (fifo) => {
          const { confirmed } = await submitAndConfirm(
            rec({ log_file: log }),
            fifo,
            "\r",
            "some leftover unsent text",
          );
          expect(confirmed).toBe(false);
        });
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
    10_000,
  );

  // Codex review (2ecc427): counting copies in a 40-row window cannot confirm a
  // repeated raw message: the old "continue" scrolls out as the new one lands,
  // and the count stays 1. Leaving the visible composer is the evidence.
  it.skipIf(!itUnix)(
    "confirms a repeated raw message whose earlier copy scrolls out of the window",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-confirm-log-"));
      try {
        const log = path.join(dir, "a.log");
        const RULE = "─".repeat(20);
        await writeFile(log, `❯ continue\r\nok\r\n${RULE}\r\n❯ continue\r\n${RULE}\r\n`);
        const { submitAndConfirm } = await loadModule();
        await withFifo(async (fifo, onKeystroke) => {
          const reacted = onKeystroke().then((got) => {
            if (got) {
              const output = Array.from({ length: 50 }, (_, i) => `output line ${i}`).join("\r\n");
              appendFileSync(
                log,
                `\x1b[2J\x1b[H❯ continue\r\n${output}\r\n${RULE}\r\n❯ \r\n${RULE}\r\n`,
              );
            }
            return got;
          });
          const { confirmed, submission } = await submitAndConfirm(
            rec({ log_file: log }),
            fifo,
            "\r",
            "continue",
          );
          expect(await reacted).toBe(true);
          expect(submission).toBe("submitted");
          expect(confirmed).toBe(true);
        });
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
    10_000,
  );

  it.skipIf(!itUnix)(
    "does not take a vanished composer (a menu took the screen) for delivery",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-confirm-log-"));
      try {
        const log = path.join(dir, "a.log");
        const RULE = "─".repeat(20);
        await writeFile(log, `${RULE}\r\n❯ continue\r\n${RULE}\r\n`);
        const { submitAndConfirm } = await loadModule();
        await withFifo(async (fifo, onKeystroke) => {
          const reacted = onKeystroke().then((got) => {
            if (got)
              appendFileSync(
                log,
                `\x1b[2J\x1b[HDo you trust this folder?\r\n  1. Yes\r\n  2. No\r\n`,
              );
            return got;
          });
          const { confirmed } = await submitAndConfirm(
            rec({ log_file: log }),
            fifo,
            "\r",
            "continue",
          );
          expect(await reacted).toBe(true);
          expect(confirmed).toBe(false);
        });
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
    10_000,
  );

  it.skipIf(!itUnix)(
    "confirms a cleared composer after a response without a busy marker",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-confirm-log-"));
      try {
        const log = path.join(dir, "a.log");
        await writeFile(log, "❯ \r\n");
        const { submitAndConfirm } = await loadModule();
        await withFifo(async (fifo, onKeystroke) => {
          // The CLI starts responding once the Enter lands. Keyed off the actual
          // keystroke so the growth cannot be folded into `sizeBefore`.
          const reacted = onKeystroke().then((got) => {
            if (got)
              appendFileSync(
                log,
                "some leftover unsent text\r\nsome real response text appears here\r\n❯ \r\n",
              );
            return got;
          });
          const { confirmed } = await submitAndConfirm(
            rec({ log_file: log }),
            fifo,
            "\r",
            "some leftover unsent text",
          );
          expect(await reacted).toBe(true);
          expect(confirmed).toBe(true);
        });
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
  );

  it.skipIf(!itUnix)(
    "rejects growing logs while the message remains in the composer",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-redraw-"));
      try {
        const log = path.join(dir, "a.log");
        await writeFile(log, IDLE);
        const { submitAndConfirm } = await loadModule();
        await withFifo(async (fifo, onKeystroke) => {
          const reaction = onKeystroke().then((got) => {
            if (got) appendFileSync(log, BUSY + IDLE);
            return got;
          });
          const result = await submitAndConfirm(
            rec({ log_file: log }),
            fifo,
            "\r",
            "some leftover unsent text",
          );
          expect(await reaction).toBe(true);
          expect(result.confirmed).toBe(false);
          expect(result.submission).toBe("not-submitted");
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    10_000,
  );

  it.skipIf(!itUnix)("distinguishes a queued receipt from submission", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-queued-"));
    try {
      const log = path.join(dir, "a.log");
      await writeFile(log, IDLE);
      const { submitAndConfirm } = await loadModule();
      await withFifo(async (fifo, onKeystroke) => {
        const reaction = onKeystroke().then((got) => {
          if (got) appendFileSync(log, "❯ Press up to edit queued messages\r\n");
          return got;
        });
        const result = await submitAndConfirm(
          rec({ log_file: log }),
          fifo,
          "\r",
          "some leftover unsent text",
        );
        expect(await reaction).toBe(true);
        expect(result.confirmed).toBe(false);
        expect(result.submission).toBe("queued");
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Regression: the picker's `>` item was read as the input row, which hid the
  // typed command, so every slash command sent to agy was reported NOT
  // SUBMITTED (exit 1) after agy had run it (see AGY_SLASH_TYPED / _RAN).
  it.skipIf(!itUnix)("confirms a slash command agy ran in place", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-agy-slash-"));
    try {
      const log = path.join(dir, "agent.log");
      await writeFile(log, AGY_SLASH_TYPED.join("\r\n") + "\r\n");
      const { submitAndConfirm } = await loadModule();
      await withFifo(async (fifo, onKeystroke) => {
        let bytes = "";
        const reaction = onKeystroke(5000, (value) => {
          bytes = value;
        }).then(async (got) => {
          if (got) await writeFile(log, AGY_SLASH_RAN.join("\r\n") + "\r\n");
          return got;
        });
        const result = await submitAndConfirm(
          rec({ cli: "agy", log_file: log }),
          fifo,
          "\r",
          AGY_SLASH_BODY,
        );
        expect(await reaction).toBe(true);
        expect(bytes).toBe("\r");
        expect(result).toMatchObject({ confirmed: true, submission: "submitted" });
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // A bare `/model` opens agy's model dialog instead of echoing anything, and
  // the box held only `/mod` when it was read before Enter (agy draws slash
  // commands a character at a time). Leaving the box is the only evidence.
  it.skipIf(!itUnix)("confirms a bare slash command that opened an agy dialog", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-agy-dialog-"));
    try {
      const log = path.join(dir, "agent.log");
      const typed = [
        AGY_RULE,
        "> /mod",
        AGY_RULE,
        "> /model  Set a model",
        "",
        "  ↑/↓ Navigate · enter Select · tab Complete",
        "esc to cancel             auto · Model X · low",
      ];
      const dialog = [
        AGY_RULE,
        ">",
        AGY_RULE,
        "Switch Model",
        "",
        "> Model X     (current)",
        "  Model Y",
        "",
        "Keyboard: ↑/↓ Navigate  enter Select  esc Go Back",
        "",
        "                          auto · Model X · low",
      ];
      await writeFile(log, typed.join("\r\n") + "\r\n");
      const { submitAndConfirm } = await loadModule();
      await withFifo(async (fifo, onKeystroke) => {
        const reaction = onKeystroke(5000).then(async (got) => {
          if (got) await writeFile(log, dialog.join("\r\n") + "\r\n");
          return got;
        });
        const result = await submitAndConfirm(
          rec({ cli: "agy", log_file: log }),
          fifo,
          "\r",
          "/model",
        );
        expect(await reaction).toBe(true);
        expect(result).toMatchObject({ confirmed: true, submission: "submitted" });
        // One Enter only: a second one would pick the dialog's highlighted model.
        expect(await onKeystroke(100)).toBe(false);
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("confirms a send to agy, whose prompt row is a plain `>`", async () => {
    // Regression: agy received every message, but with no `❯` row on screen
    // `ay send` reported NOT SUBMITTED (rc 1) each time.
    const { submissionState } = await loadModule();
    const marker = "<ay-msg abc12345";
    const rule = "─".repeat(40);
    const sent = [rule, `> ${marker} from claude`, "  …", "", "  Done.", rule, ">", rule];
    expect(submissionState([...sent, "? for shortcuts"], marker, "agy")).toBe("submitted");
    expect(submissionState([rule, `> ${marker}`, rule], marker, "agy")).toBe("not-submitted");
  });

  it("requires our identity to move out of the composer into the transcript", async () => {
    const { submissionState, inspectSubmission } = await loadModule();
    const marker = "<ay-msg abc12345";
    expect(submissionState([`❯ ${marker}`, "────────"], marker)).toBe("not-submitted");
    expect(inspectSubmission(["❯", `  ${marker}`, "────────"], marker).retry).toBe(true);
    expect(submissionState([marker, "❯", "────────"], marker)).toBe("submitted");
    expect(
      submissionState([marker, "❯ Press up to edit queued messages", "────────"], marker),
    ).toBe("queued");
    expect(submissionState(["❯", "────────"], marker)).toBe("not-submitted");
    expect(submissionState([], marker)).toBe("not-submitted");
    expect(inspectSubmission(["❯ unrelated draft"], marker).retry).toBe(false);
    expect(inspectSubmission(["Codex", "› Ask Codex to do anything"], "x")).toMatchObject({
      submission: "not-submitted",
      retry: false,
    });
  });

  // A long message queued behind a busy Claude is echoed in full above the
  // composer; its `<ay-msg NONCE` header scrolls out of the rendered window and
  // only the closing `</ay-msg NONCE>` tag is left to attribute it.
  it("counts the closing tag as our identity when the header has scrolled away", async () => {
    const { submissionState, inspectSubmission } = await loadModule();
    const marker = "<ay-msg abc12345";
    const queued = [
      "  line 18: body",
      "  </ay-msg abc12345>",
      "  ctrl+x ctrl+s to send now",
      "✻ Working… (20s)",
      "────────",
      "❯ Press up to edit queued messages",
      "────────",
      "  paste again to expand",
    ];
    expect(submissionState(queued, marker)).toBe("queued");
    expect(
      submissionState(["  </ay-msg abc12345>", "❯", "────────", "  ? for shortcuts"], marker),
    ).toBe("submitted");
    // Still in the composer: the closing tag below the prompt row is not evidence.
    expect(
      inspectSubmission(
        ["────────", "❯ line 18: body", "  </ay-msg abc12345>", "────────"],
        marker,
      ),
    ).toMatchObject({ submission: "not-submitted", inComposer: true, transcriptMatches: 0 });
    // Another message's closing tag is not ours.
    expect(submissionState(["  </ay-msg ffff0000>", "❯", "────────"], marker)).toBe(
      "not-submitted",
    );
  });

  it.skipIf(!itUnix)(
    "reports a long collapsed paste queued behind a busy Claude as queued, not unsubmitted",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-queued-long-"));
      try {
        const log = path.join(dir, "a.log");
        const marker = "<ay-msg abc12345";
        const paste = "[Pasted text #1 +60 lines]";
        await writeFile(log, `✻ Working… (5s)\r\n────────\r\n❯ ${paste}\r\n────────\r\n`);
        const { submitAndConfirm } = await loadModule();
        await withFifo(async (fifo, onKeystroke) => {
          const reaction = onKeystroke().then((got) => {
            if (got) {
              const body = Array.from({ length: 60 }, (_, i) => `  line ${i}: body`);
              appendFileSync(
                log,
                "\x1b[2J\x1b[H" +
                  [
                    `  ${marker} from alice>`,
                    ...body,
                    "  </ay-msg abc12345>",
                    "  ctrl+x ctrl+s to send now",
                    "✻ Working… (6s)",
                    "────────",
                    "❯ Press up to edit queued messages",
                    "────────",
                    "  paste again to expand",
                  ].join("\r\n") +
                  "\r\n",
              );
            }
            return got;
          });
          const result = await submitAndConfirm(rec({ log_file: log }), fifo, "\r", marker, [
            "✻ Working… (5s)",
            "────────",
            "❯",
            "────────",
          ]);
          expect(await reaction).toBe(true);
          expect(result.submission).toBe("queued");
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    10_000,
  );

  // While Claude is busy it redraws only the spinner row, so the last 32 KB of
  // the log can hold neither the composer box nor the message queued above it;
  // a tail render then shows "Press up to edit queued messages" with no prompt
  // row, which cannot be attributed. The confirm must render from further back.
  it.skipIf(!itUnix)(
    "renders past spinner-only redraws to see the box when confirming a queued send",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-queued-redraw-"));
      try {
        const log = path.join(dir, "a.log");
        const marker = "<ay-msg abc12345";
        // history / spinner / rule / prompt / rule / footer, cursor parked below.
        let raw = "history\r\n✻ Working… 0\r\n────────\r\n❯ \r\n────────\r\n  ? for shortcuts\r\n";
        for (let i = 1; raw.length < 64 * 1024; i++)
          raw += `\x1b[5A\r\x1b[2K✻ Working… ${i}\x1b[5B\r`;
        await writeFile(log, raw);
        const { submitAndConfirm } = await loadModule();
        await withFifo(async (fifo, onKeystroke) => {
          const reaction = onKeystroke().then((got) => {
            // Only the changed cells: the echoed message's last row over the
            // spinner, and the hint after the (unchanged) `❯ ` of the prompt row.
            if (got)
              appendFileSync(
                log,
                "\x1b[5A\r\x1b[2K  </ay-msg abc12345>\x1b[2B\r\x1b[2CPress up to edit queued messages\x1b[3B\r",
              );
            return got;
          });
          const result = await submitAndConfirm(rec({ log_file: log }), fifo, "\r", marker);
          expect(await reaction).toBe(true);
          expect(result.submission).toBe("queued");
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    10_000,
  );

  // Codex review (2ecc427): the last prompt-looking row was taken for the prompt,
  // so a quoted `› line` inside our unsent message put its nonce in "transcript".
  it("does not take a quoted prompt glyph inside our unsent message for the prompt", async () => {
    const { inspectSubmission } = await loadModule();
    const marker = "<ay-msg abc12345";
    const screen = ["older history", "────────", `❯ ${marker}`, "  › quoted line", "────────"];
    expect(inspectSubmission(screen, marker)).toMatchObject({
      transcriptMatches: 0,
      retry: true,
      inComposer: true,
      composerVisible: true,
    });
  });

  it("recognizes captured Codex idle/working and Claude suggestion layouts only with our transcript identity", async () => {
    const { submissionState, inspectSubmission } = await loadModule();
    const marker = "<ay-msg abc12345";
    // Layouts from the reviewer's captured fleet screens, with synthetic message identity.
    const screens = [
      [
        "• Ran tests",
        "",
        "› Ask Codex to do anything",
        "  GPT-6-Astra low · ~/ws/x · Read brief",
        "  ? for shortcuts                ⚠ 2 warnings · f2 to view",
      ],
      [
        "• Working (10m 54s • esc to interrupt)",
        "  └ Tip: Start a fresh idea with /new",
        "› Ask Codex to do anything",
        "  GPT-6-Astra low · ~/ws/x · Read brief",
        "  ? for shortcuts",
      ],
      [
        "✻ Churned for 15s",
        "────────────",
        "❯ push it and open the PR",
        "────────────",
        "  ⏵⏵ auto mode on",
      ],
    ];
    for (const screen of screens) {
      expect(submissionState([marker, ...screen], marker)).toBe("submitted");
      expect(submissionState(screen, marker)).toBe("not-submitted");
      expect(inspectSubmission(screen, marker).retry).toBe(false);
    }
  });

  it.skipIf(!itUnix)(
    "sends zero extra Enters for unrelated composer text, placeholders and dialogs",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-no-retry-"));
      try {
        const log = path.join(dir, "a.log");
        const { submitAndConfirm } = await loadModule();
        for (const screen of [
          "❯ push it and open the PR",
          "› Ask Codex to do anything",
          "Allow this command?\r\n❯ 1. Yes",
        ]) {
          await writeFile(log, screen + "\r\n");
          await withFifo(async (fifo) => {
            const result = await submitAndConfirm(
              rec({ log_file: log }),
              fifo,
              "\r",
              "<ay-msg abc12345",
            );
            expect(result.confirmed).toBe(false);
            const fs = await import("fs");
            const fd = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
            try {
              const bytes = Buffer.alloc(16);
              const count = fs.readSync(fd, bytes, 0, bytes.length, null);
              expect(bytes.subarray(0, count).toString()).toBe("\r");
            } finally {
              fs.closeSync(fd);
            }
          });
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!itUnix)(
    "retries a swallowed Enter only for our composer and confirms its transcript",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-own-retry-"));
      try {
        const log = path.join(dir, "a.log");
        const marker = "<ay-msg abc12345";
        await writeFile(log, `❯ ${marker} hello\r\n`);
        const { submitAndConfirm } = await loadModule();
        await withFifo(async (fifo, onKeystroke) => {
          const reaction = (async () => {
            expect(await onKeystroke()).toBe(true); // first Enter is swallowed
            expect(await onKeystroke()).toBe(true); // only our message gets retried
            appendFileSync(
              log,
              `\r\n${marker} hello\r\n❯ push it and open the PR\r\n────────────\r\n`,
            );
          })();
          const result = await submitAndConfirm(rec({ log_file: log }), fifo, "\r", marker);
          await reaction;
          expect(result.confirmed).toBe(true);
          expect(result.submission).toBe("submitted");
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    10_000,
  );

  it("owns only a newly appeared Claude collapsed paste, never an existing or unreadable baseline", async () => {
    const { ownedCollapsedPaste } = await loadModule();
    const token = "[Pasted text #2 +12 lines]";
    const after = [`❯ ${token}`];
    expect(ownedCollapsedPaste("claude", ["❯"], after)).toBe(token);
    expect(ownedCollapsedPaste("claude", after, after)).toBeNull();
    expect(ownedCollapsedPaste("claude", [token, "❯"], after)).toBeNull();
    expect(ownedCollapsedPaste("claude", null, after)).toBeNull();
    expect(ownedCollapsedPaste("codex", ["❯"], after)).toBeNull();
    expect(ownedCollapsedPaste("claude", ["❯"], ["❯ unrelated draft"])).toBeNull();
  });

  it.skipIf(!itUnix)(
    "retries our newly collapsed paste until its nonce appears in the transcript",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-collapsed-"));
      try {
        const log = path.join(dir, "a.log");
        const marker = "<ay-msg abc12345";
        await writeFile(log, "❯ [Pasted text #2 +12 lines]\r\n");
        const { submitAndConfirm } = await loadModule();
        await withFifo(async (fifo, onKeystroke) => {
          const reaction = (async () => {
            expect(await onKeystroke()).toBe(true);
            expect(await onKeystroke()).toBe(true);
            appendFileSync(log, `\r\n${marker} hello\r\n❯\r\n────────────\r\n`);
          })();
          const result = await submitAndConfirm(rec({ log_file: log }), fifo, "\r", marker, ["❯"]);
          await reaction;
          expect(result.confirmed).toBe(true);
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    10_000,
  );

  it.skipIf(!itUnix)("does not retry a collapsed paste that existed before our write", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-existing-paste-"));
    try {
      const log = path.join(dir, "a.log");
      const screen = ["❯ [Pasted text #2 +12 lines]"];
      await writeFile(log, screen.join("\r\n"));
      const { submitAndConfirm } = await loadModule();
      await withFifo(async (fifo) => {
        const result = await submitAndConfirm(
          rec({ log_file: log }),
          fifo,
          "\r",
          "<ay-msg abc12345",
          screen,
        );
        expect(result.confirmed).toBe(false);
        const fs = await import("fs");
        const fd = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        try {
          const bytes = Buffer.alloc(16);
          const count = fs.readSync(fd, bytes, 0, bytes.length, null);
          expect(bytes.subarray(0, count).toString()).toBe("\r");
        } finally {
          fs.closeSync(fd);
        }
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!itUnix)(
    "gives up after exhausting retries when the Enter is swallowed (screen never changes)",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-confirm-log-"));
      try {
        const log = path.join(dir, "a.log");
        await writeFile(log, IDLE); // never touched again — nothing to confirm
        const { submitAndConfirm } = await loadModule();
        await withFifo(async (fifo) => {
          const { confirmed, screen } = await submitAndConfirm(
            rec({ log_file: log }),
            fifo,
            "\r",
            "some leftover unsent text",
          );
          expect(confirmed).toBe(false);
          expect(screen.join("\n")).toContain("leftover unsent text");
        });
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
    10_000,
  );
});

describe("subcommands.cmdSend end-to-end submit-confirm wiring", () => {
  const itUnix = process.platform === "linux" || process.platform === "darwin";
  const BUSY = "⏺ Cogitating…\r\nesc to interrupt · ← for agents\r\n";

  // A background drain so cmdSend's writes to the FIFO never block, mirroring
  // the "delivers a message to a real FIFO" setup above.
  async function withDrainedFifo(
    fn: (fifo: string) => Promise<void>,
    onBytes?: (bytes: string) => void,
  ) {
    const { spawnSync } = await import("child_process");
    const dir = await mkdtemp(path.join(tmpdir(), "ay-send-e2e-"));
    const fifo = path.join(dir, "test.fifo");
    try {
      if (spawnSync("mkfifo", [fifo]).status !== 0) return; // mkfifo unavailable — skip
      const fs = await import("fs");
      // O_NONBLOCK is REQUIRED here: without it, readSync on an empty FIFO BLOCKS
      // the whole event loop. An O_RDWR fd keeps a writer open, so the read waits
      // for bytes that only arrive once fn() calls writeToIpc — but fn() can't make
      // progress while the loop is blocked in readSync → deadlock. That froze the
      // vitest worker so hard its 30s testTimeout couldn't even fire, wedging the CI
      // job for the full 6h cap. The catch below expects EAGAIN, which only happens
      // with O_NONBLOCK. The sibling drain in "writeToIpc reliable delivery" already
      // opens O_NONBLOCK for exactly this reason.
      const rdwrFd = fs.openSync(fifo, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
      const drain = setInterval(() => {
        try {
          const bytes = Buffer.alloc(4096);
          const count = fs.readSync(rdwrFd, bytes, 0, bytes.length, null);
          if (count) onBytes?.(bytes.subarray(0, count).toString());
        } catch {
          /* EAGAIN or similar — nothing pending, ignore */
        }
      }, 20);
      // Belt-and-suspenders: never let the drain timer alone keep the worker alive.
      // If a future test's fn() hangs past testTimeout, the finally below won't run
      // (the awaited fn stays pending), but an unref'd timer can't wedge process exit.
      drain.unref();
      try {
        await fn(fifo);
      } finally {
        clearInterval(drain);
        fs.closeSync(rdwrFd);
      }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => null);
    }
  }

  async function send(
    fifo: string,
    log: string,
    body: string,
    extraArgs: string[] = [],
    cli = "claude",
    force = true,
  ) {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    await appendGlobalPid({
      pid: process.pid,
      cli,
      prompt: null,
      cwd: process.cwd(),
      log_file: log,
      fifo_file: fifo,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
    });
    const stdout: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (s: any) => {
      stdout.push(String(s));
      return true;
    };
    const savedAyPid = process.env.AGENT_YES_PID;
    delete process.env.AGENT_YES_PID; // isolate from the send-safety guard, as above
    try {
      const code = await runSubcommand([
        "bun",
        "cli.js",
        "send",
        String(process.pid),
        body,
        ...(force ? ["--force"] : []),
        ...extraArgs,
      ]);
      return { code, stdout: stdout.join("") };
    } finally {
      process.stdout.write = orig;
      if (savedAyPid !== undefined) process.env.AGENT_YES_PID = savedAyPid;
    }
  }

  // A keystroke marker written in place is empty for a moment, and a send that
  // reads it then takes the user for not typing.
  function stampTyping(marker: string) {
    writeFileSync(`${marker}.new`, String(Date.now()));
    renameSync(`${marker}.new`, marker);
  }

  // `ay send <pid> <body> --source stdin` WITHOUT --force, so the --source backpressure
  // path (busy wait, draft/typing wait) is exercised.
  async function sendSourced(fifo: string, log: string, pid: number, body: string) {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    await appendGlobalPid({
      pid,
      cli: "claude",
      prompt: null,
      cwd: process.cwd(),
      log_file: log,
      fifo_file: fifo,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
    });
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    let stderr = "";
    (process.stdout as any).write = () => true;
    (process.stderr as any).write = (s: any) => ((stderr += String(s)), true);
    const savedAyPid = process.env.AGENT_YES_PID;
    delete process.env.AGENT_YES_PID;
    try {
      const code = await runSubcommand([
        "bun",
        "cli.js",
        "send",
        String(pid),
        body,
        "--source",
        "stdin",
      ]);
      return { code, stderr };
    } finally {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
      if (savedAyPid !== undefined) process.env.AGENT_YES_PID = savedAyPid;
    }
  }

  it.skipIf(!itUnix)(
    "--source defers delivery when typing starts during the busy wait",
    async () => {
      const log = path.join(testHome, "source-typing.log");
      const box = "────────\r\n❯ \r\n────────\r\n";
      await writeFile(log, BUSY + box);
      const savedWait = process.env.AGENT_YES_STDIN_DRAFT_WAIT_MS;
      process.env.AGENT_YES_STDIN_DRAFT_WAIT_MS = "1200";
      const { stdinActivityPath } = await loadModule();
      await mkdir(path.dirname(stdinActivityPath(process.pid)), { recursive: true });
      const touch = () => stampTyping(stdinActivityPath(process.pid));
      let typing: ReturnType<typeof setInterval> | undefined;
      const timers: ReturnType<typeof setTimeout>[] = [];
      const chunks: string[] = [];
      try {
        await withDrainedFifo(
          async (fifo) => {
            // Typing starts while the agent is still busy, and goes on after it idles.
            timers.push(setTimeout(() => ((typing = setInterval(touch, 100)), touch()), 150));
            timers.push(setTimeout(() => appendFileSync(log, "\x1b[2J\x1b[H" + box), 500));
            const { code } = await sendSourced(fifo, log, process.pid, "piped-message");
            await new Promise((r) => setTimeout(r, 40));
            expect(code).toBe(4); // QUEUED: delivery stopped, nothing pasted into the typing
          },
          (bytes) => chunks.push(bytes),
        );
        expect(chunks.join("")).not.toContain("piped-message");
      } finally {
        if (typing) clearInterval(typing);
        for (const t of timers) clearTimeout(t);
        if (savedWait === undefined) delete process.env.AGENT_YES_STDIN_DRAFT_WAIT_MS;
        else process.env.AGENT_YES_STDIN_DRAFT_WAIT_MS = savedWait;
      }
    },
    20_000,
  );

  it.skipIf(!itUnix)(
    "--source never pastes into an interactive menu, even with an empty composer",
    async () => {
      const log = path.join(testHome, "source-menu.log");
      const rule = "────────";
      await writeFile(
        log,
        "\x1b[2J\x1b[H" +
          [rule, "❯ ", rule, "  > Yes, I trust this folder", "    No, exit"].join("\r\n"),
      );
      const savedWait = process.env.AGENT_YES_STDIN_DRAFT_WAIT_MS;
      process.env.AGENT_YES_STDIN_DRAFT_WAIT_MS = "600";
      const chunks: string[] = [];
      try {
        await withDrainedFifo(
          async (fifo) => {
            const { code } = await sendSourced(fifo, log, process.pid, "piped-message");
            await new Promise((r) => setTimeout(r, 40));
            expect(code).toBe(4); // QUEUED: delivery deferred, then given up on
          },
          (bytes) => chunks.push(bytes),
        );
        expect(chunks.join("")).not.toContain("piped-message");
      } finally {
        if (savedWait === undefined) delete process.env.AGENT_YES_STDIN_DRAFT_WAIT_MS;
        else process.env.AGENT_YES_STDIN_DRAFT_WAIT_MS = savedWait;
      }
    },
    20_000,
  );

  it.skipIf(!itUnix)(
    "--source stops without writing when the target exits during the busy wait",
    async () => {
      const { spawn } = await import("child_process");
      const child = spawn("sleep", ["30"], { stdio: "ignore" });
      const log = path.join(testHome, "source-exit.log");
      await writeFile(log, BUSY);
      const chunks: string[] = [];
      try {
        await withDrainedFifo(
          async (fifo) => {
            setTimeout(() => child.kill("SIGKILL"), 300);
            const { code, stderr } = await sendSourced(fifo, log, child.pid!, "piped-message");
            await new Promise((r) => setTimeout(r, 40));
            expect(code).not.toBe(0);
            expect(stderr).toContain("exited while waiting");
          },
          (bytes) => chunks.push(bytes),
        );
        expect(chunks.join("")).not.toContain("piped-message");
      } finally {
        child.kill("SIGKILL");
      }
    },
    20_000,
  );

  it.skipIf(!itUnix).each(["--interrupt", "-i"])(
    "%s cancels before pasting and waits for idle even with --no-wait",
    async (flag) => {
      const log = path.join(testHome, "interrupt.log");
      const box = "────────\r\n❯ \r\n────────\r\n";
      await writeFile(log, BUSY + box);
      const chunks: string[] = [];
      let idleDrawn = false;
      let pastedBeforeIdle = false;
      let transition: ReturnType<typeof setTimeout> | undefined;
      try {
        await withDrainedFifo(
          async (fifo) => {
            const result = await send(fifo, log, "replacement-task", [flag, "--no-wait"]);
            await new Promise((resolve) => setTimeout(resolve, 40));
            expect(result.code).toBe(0);
          },
          (bytes) => {
            chunks.push(bytes);
            if (bytes === "\x1b")
              transition = setTimeout(() => {
                appendFileSync(log, "\x1b[2J\x1b[H" + box);
                idleDrawn = true;
              }, 150);
            if (bytes.includes("replacement-task") && !idleDrawn) pastedBeforeIdle = true;
          },
        );
        expect(chunks[0]).toBe("\x1b");
        expect(chunks.join("")).toContain("replacement-task");
        expect(chunks.join("").endsWith("\r")).toBe(true);
        expect(pastedBeforeIdle).toBe(false);
        expect(idleDrawn).toBe(true);
      } finally {
        if (transition) clearTimeout(transition);
      }
    },
  );

  it("send --help documents interrupt and its short alias without needing a target", async () => {
    const { runSubcommand } = await loadModule();
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await runSubcommand(["bun", "cli.js", "send", "--help"])).toBe(0);
      const help = out.mock.calls.map(([value]) => String(value)).join("");
      expect(help).toContain("--interrupt");
      expect(help).toContain("-i");
      expect(help).toContain("permission/confirmation");
    } finally {
      out.mockRestore();
    }
  });

  it("reports a permission prompt without writing a cancellation key", async () => {
    const log = path.join(testHome, "permission.log");
    await writeFile(
      log,
      BUSY + "Do you want to allow this command?\r\n❯ 1. Allow\r\n  2. Deny\r\n",
    );
    const { interruptSendTarget } = await loadModule();
    const notice = await interruptSendTarget(
      {
        pid: 1111,
        cli: "claude",
        cwd: "/repo/alpha",
        prompt: null,
        log_file: log,
        status: "active",
        exit_code: null,
        exit_reason: null,
        started_at: 0,
      },
      path.join(testHome, "nonexistent.fifo"),
    );
    expect(notice).toContain("permission/confirmation prompt");
    expect(notice).toContain("sending as usual");
  });

  it.skipIf(!itUnix)(
    "exits 0 and reports 'sent' when a working marker appears after the Enter (genuine confirm)",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-send-e2e-log-"));
      const log = path.join(dir, "a.log");
      await writeFile(log, "❯ hello\r\n");
      try {
        await withDrainedFifo(
          async (fifo) => {
            const { code, stdout } = await send(fifo, log, "hello");
            expect(code).toBe(0);
            expect(stdout).toMatch(/^sent to pid/);
            expect(stdout).not.toMatch(/NOT confirmed/);
          },
          (bytes) => {
            if (bytes.includes("\r")) appendFileSync(log, "\r\nhello\r\n" + BUSY + "❯ \r\n");
          },
        );
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
  );

  it.skipIf(!itUnix)("captures collapsed-paste ownership before writing the body", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-collapse-wiring-"));
    const log = path.join(dir, "a.log");
    await writeFile(log, "❯\r\n");
    let enters = 0;
    try {
      await withDrainedFifo(
        async (fifo) => {
          const { code } = await send(fifo, log, "collapsed-message");
          expect(code).toBe(0);
          expect(enters).toBe(2);
        },
        (bytes) => {
          if (bytes.includes("collapsed-message"))
            appendFileSync(log, "\x1b[2J\x1b[H❯ [Pasted text #3 +20 lines]\r\n");
          if (bytes.includes("\r") && ++enters === 2)
            appendFileSync(log, "collapsed-message\r\n❯\r\n");
        },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!itUnix)("parks a send at a permission prompt and returns exit 6", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-blocked-send-"));
    const log = path.join(dir, "session.log");
    try {
      // Give the fixture an existing drainer so it keeps the pending record
      // available for inspection and never launches a background process.
      const pendingDir = path.join(process.env.AGENT_YES_HOME!, "pending");
      await mkdir(pendingDir, { recursive: true });
      await writeFile(path.join(pendingDir, process.pid + ".drainer"), String(process.pid));
      await writeFile(log, "May I proceed?\r\n❯ 1. Allow\r\n  2. Cancel\r\n");
      await withDrainedFifo(
        async (fifo) => {
          const { code, stdout } = await send(fifo, log, "queued example");
          expect(code).toBe(6);
          expect(stdout).toContain("QUEUED");
          const { listPending, readPending } = await import("./composerGuard.ts");
          const [queued] = await listPending(process.pid);
          expect((await readPending(process.pid, queued!))?.record.body).toBe("queued example");
        },
        () => {},
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!itUnix)(
    "keeps a live numbered Codex menu with footer chrome blocked (exit 6), not a draft (exit 4)",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-blocked-send-"));
      const log = path.join(dir, "session.log");
      try {
        const pendingDir = path.join(process.env.AGENT_YES_HOME!, "pending");
        await mkdir(pendingDir, { recursive: true });
        await writeFile(path.join(pendingDir, process.pid + ".drainer"), String(process.pid));
        await writeFile(
          log,
          "\x1b[2J" +
            [
              "  Would you like to run this command?",
              "\u203a 1. Allow",
              "  2. Cancel",
              "",
              "  gpt-5 default \u00b7 /repo/alpha",
            ]
              .map((t, i) => `\x1b[${40 + i};1H${t}`)
              .join(""),
        );
        await withDrainedFifo(
          async (fifo) => {
            const { code, stdout } = await send(fifo, log, "queued example", [], "codex");
            expect(code).toBe(6);
            expect(stdout).toContain("QUEUED");
          },
          () => {},
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!itUnix)(
    "a typing-backoff-parked send queued behind a prompt-parked message inherits parkedAtPrompt",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-inherit-send-"));
      const log = path.join(dir, "session.log");
      let typing: ReturnType<typeof setInterval> | undefined;
      try {
        const home = process.env.AGENT_YES_HOME!;
        const pendingDir = path.join(home, "pending");
        await mkdir(pendingDir, { recursive: true });
        // An existing drainer keeps the records for inspection (no background process).
        await writeFile(path.join(pendingDir, process.pid + ".drainer"), String(process.pid));
        await writeFile(log, "all done\r\n❯ \r\n");
        const { enqueuePending, listPending, readPending } = await import("./composerGuard.ts");
        await enqueuePending({
          queuedAt: Date.now() - 1000,
          pid: process.pid,
          fifoPath: "/x/fifo",
          fullBody: "first",
          trailing: "\r",
          identity: "first",
          record: {},
          parkedAtPrompt: true,
        });
        // The user keeps typing for longer than the send's typing backoff, so the new
        // send is parked by the typing guard (parkReason already set) behind it.
        const { stdinActivityPath } = await loadModule();
        await mkdir(path.dirname(stdinActivityPath(process.pid)), { recursive: true });
        const touch = () => stampTyping(stdinActivityPath(process.pid));
        touch();
        typing = setInterval(touch, 400);
        await withDrainedFifo(
          async (fifo) => {
            const { code } = await send(fifo, log, "second", [], "claude", false);
            expect(code).toBe(4);
            const names = await listPending(process.pid);
            const second = (await Promise.all(names.map((n) => readPending(process.pid, n)))).find(
              (m) => m?.fullBody.includes("second"),
            );
            expect(second?.parkedAtPrompt).toBe(true);
          },
          () => {},
        );
      } finally {
        if (typing) clearInterval(typing);
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.skipIf(!itUnix)("reports QUEUED with its distinct exit 4", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-queue-e2e-"));
    const log = path.join(dir, "a.log");
    await writeFile(log, "❯ waiting\r\n");
    try {
      await withDrainedFifo(
        async (fifo) => {
          const errs: string[] = [];
          const origErr = process.stderr.write.bind(process.stderr);
          process.stderr.write = ((c: string | Uint8Array) => (
            errs.push(String(c)),
            true
          )) as typeof process.stderr.write;
          let res: { code: number | null; stdout: string };
          try {
            res = await send(fifo, log, "queued-receipt-test");
          } finally {
            process.stderr.write = origErr;
          }
          const { code, stdout } = res;
          expect(code).toBe(4);
          expect(stdout).toMatch(/^QUEUED to pid/);
          // The receipt says so, so a lane does not read rc=4 as a failure and resend.
          expect(errs.join("")).toContain("Queued, do not resend.");
          const { readMailbox } = await import("./messageLog.ts");
          const receipt = (await readMailbox(process.cwd(), "outbox")).findLast(
            (r) => r.body === "queued-receipt-test",
          );
          expect(receipt?.confirmed).toBe(false);
          expect(receipt?.submission).toBe("queued");
        },
        (bytes) => {
          if (bytes.includes("\r"))
            appendFileSync(log, "queued-receipt-test\r\n❯ Press up to edit queued messages\r\n");
        },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!itUnix)(
    "exits non-zero and reports the leftover screen when submission can't be confirmed",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-send-e2e-log-"));
      try {
        const log = path.join(dir, "a.log");
        await writeFile(log, "❯ \r\n"); // stays this way — nothing ever confirms
        await withDrainedFifo(async (fifo) => {
          const { code, stdout } = await send(fifo, log, "hello");
          expect(code).toBe(1);
          expect(stdout).toMatch(/NOT confirmed/);
        });
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
    10_000,
  );

  it.skipIf(!itUnix)(
    "applies submit-confirm for --code=cr too, not just the default --code=enter",
    async () => {
      // canConfirm gates on the resolved trailing byte, not the code NAME, so
      // every alias that resolves to Enter must go through the same confirm
      // path — regression test for that alias-vs-byte gap.
      const dir = await mkdtemp(path.join(tmpdir(), "ay-send-e2e-log-"));
      try {
        const log = path.join(dir, "a.log");
        await writeFile(log, "❯ \r\n"); // never confirms — nothing ever changes
        await withDrainedFifo(async (fifo) => {
          const { code, stdout } = await send(fifo, log, "hello", ["--code=cr"]);
          expect(code).toBe(1);
          expect(stdout).toMatch(/NOT confirmed/);
        });
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
    10_000,
  );

  it.skipIf(!itUnix)("--no-wait skips confirmation entirely and always exits 0", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-send-e2e-log-"));
    try {
      const log = path.join(dir, "a.log");
      await writeFile(log, "❯ \r\n"); // would fail to confirm if checked — but we opt out
      await withDrainedFifo(async (fifo) => {
        // The log never grows, so the confirm path — had it run — would report
        // "NOT confirmed" and exit non-zero; these two asserts prove it was
        // skipped. (No wall-clock bound: a <1s limit flaked on a loaded host.)
        const { code, stdout } = await send(fifo, log, "hello", ["--no-wait"]);
        expect(code).toBe(0);
        expect(stdout).not.toMatch(/NOT confirmed/);
      });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => null);
    }
  });
});

describe("subcommands.writeToIpc reliable delivery", () => {
  const itUnix = process.platform === "linux" || process.platform === "darwin";

  it.skipIf(!itUnix)(
    "delivers a payload larger than the FIFO buffer to a slow reader",
    async () => {
      const { writeToIpc } = await loadModule();
      const { spawnSync } = await import("child_process");
      const fs = await import("fs");
      const tmp = await mkdtemp(path.join(tmpdir(), "ay-ipc-"));
      try {
        const fifo = path.join(tmp, "big.fifo");
        if (spawnSync("mkfifo", [fifo]).status !== 0) return;
        // Reader present (so open() doesn't ENXIO) but draining slowly, in small
        // chunks on a timer — this backs the ~8KB kernel buffer up and makes the
        // old single non-blocking writeFileSync EAGAIN/truncate.
        const rfd = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        const chunks: Buffer[] = [];
        const drain = setInterval(() => {
          const b = Buffer.alloc(1000);
          try {
            const n = fs.readSync(rfd, b, 0, b.length, null);
            if (n > 0) chunks.push(Buffer.from(b.subarray(0, n)));
          } catch {
            /* EAGAIN when momentarily empty */
          }
        }, 5);
        try {
          // 50KB >> the FIFO buffer: forces many partial writes + EAGAIN retries.
          const payload = "abcdefghij".repeat(5000);
          await writeToIpc(fifo, payload);
          // Let the drainer flush whatever is still buffered.
          const deadline = Date.now() + 3000;
          while (Buffer.concat(chunks).length < payload.length && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 10));
          }
          expect(Buffer.concat(chunks).toString("utf8")).toBe(payload);
        } finally {
          clearInterval(drain);
          fs.closeSync(rfd);
        }
      } finally {
        await rm(tmp, { recursive: true, force: true }).catch(() => null);
      }
    },
  );
});

describe("withIpcLock prevents two writers splicing into one FIFO", () => {
  const itUnix = process.platform === "linux" || process.platform === "darwin";

  // The failure this guards against is NOT "messages arrive in a surprising
  // order" — it is one message cut in half by another. writeToIpc loops on
  // EAGAIN/partial writes, and POSIX only promises atomicity up to PIPE_BUF
  // (512 bytes on macOS), so two concurrent writers of a large payload
  // interleave bytes mid-message. This test reproduces that against a real
  // FIFO with a real slow reader, exactly like the delivery test above.
  it.skipIf(!itUnix)("keeps each writer's payload contiguous", async () => {
    const { writeToIpc } = await loadModule();
    const { withIpcLock } = await import("./ipcLock.ts");
    const { spawnSync } = await import("child_process");
    const fs = await import("fs");
    const tmp = await mkdtemp(path.join(tmpdir(), "ay-splice-"));
    try {
      const fifo = path.join(tmp, "splice.fifo");
      if (spawnSync("mkfifo", [fifo]).status !== 0) return;
      const rfd = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      const chunks: Buffer[] = [];
      const drain = setInterval(() => {
        const b = Buffer.alloc(1000);
        try {
          const n = fs.readSync(rfd, b, 0, b.length, null);
          if (n > 0) chunks.push(Buffer.from(b.subarray(0, n)));
        } catch {
          /* EAGAIN when momentarily empty */
        }
      }, 5);
      try {
        // Two 20KB payloads of distinct repeated characters, each written as a
        // two-part transaction with a gap — the `ay send` shape (body, settle,
        // Enter). Locked, each must appear as one unbroken run.
        const a = "a".repeat(20_000);
        const b = "b".repeat(20_000);
        const txn = (ch: string, body: string) =>
          withIpcLock(987654, async () => {
            await writeToIpc(fifo, body);
            await new Promise((r) => setTimeout(r, 30));
            await writeToIpc(fifo, ch.toUpperCase());
          });
        await Promise.all([txn("a", a), txn("b", b)]);

        const deadline = Date.now() + 5000;
        const total = a.length + b.length + 2;
        while (Buffer.concat(chunks).length < total && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
        const got = Buffer.concat(chunks).toString("utf8");
        expect(got).toHaveLength(total);
        // Whichever transaction went first, the stream is exactly one complete
        // transaction followed by the other — never a's bytes inside b's run.
        expect(got === a + "A" + b + "B" || got === b + "B" + a + "A").toBe(true);
      } finally {
        clearInterval(drain);
        fs.closeSync(rfd);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => null);
    }
  });
});

describe("subcommands.cmdSend safety guards", () => {
  it("maps AGENT_YES_PID→wrapper_pid and blocks an agent from sending to itself", async () => {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    // We register an agent whose wrapper_pid is a known value, then run `ay send`
    // with AGENT_YES_PID set to that wrapper — so resolveSender maps it back to
    // this same agent, and sending to its own pid trips the self-send guard.
    const wrapperPid = 424242;
    // A live target: every guard below is about the SENDER or the BODY, and
    // `ay send` now refuses an unreachable target before reaching any of them.
    const fifo = await liveFifo(process.pid);
    if (!fifo) return; // no mkfifo on this box
    await appendGlobalPid({
      pid: process.pid,
      cli: "claude",
      prompt: null,
      cwd: process.cwd(),
      log_file: null,
      fifo_file: fifo,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
      wrapper_pid: wrapperPid,
    });
    const stderr: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (s: any) => {
      stderr.push(String(s));
      return true;
    };
    const savedAyPid = process.env.AGENT_YES_PID;
    process.env.AGENT_YES_PID = String(wrapperPid);
    try {
      const code = await runSubcommand(["bun", "cli.js", "send", String(process.pid), "loop?"]);
      expect(code).toBe(1);
      expect(stderr.join("")).toMatch(/refusing to send to yourself/);
    } finally {
      process.stderr.write = orig;
      if (savedAyPid === undefined) delete process.env.AGENT_YES_PID;
      else process.env.AGENT_YES_PID = savedAyPid;
    }
  });

  it("refuses an over-cap body and points at a remedy that WORKS (the path, not `-`)", async () => {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    // Register a target agent so resolveOne succeeds and we reach the length gate.
    await appendGlobalPid({
      pid: process.pid,
      cli: "claude",
      prompt: null,
      cwd: process.cwd(),
      log_file: null,
      fifo_file: await liveFifo(process.pid),
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
    });
    const stderr: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (s: any) => {
      stderr.push(String(s));
      return true;
    };
    try {
      const long = "x".repeat(1025);
      const code = await runSubcommand(["bun", "cli.js", "send", String(process.pid), long]);
      expect(code).toBe(1);
      expect(stderr.join("")).toMatch(/over the 1024-char limit/);
      // It must point at sending the PATH...
      expect(stderr.join("")).toMatch(/send the PATH/);
      expect(stderr.join("")).toMatch(/\/path\/to\/notes\.md/);
      // ...and must not resurrect `- < file.txt`, which hits this same cap. The
      // previous version of this test asserted that exact string, so the defect
      // was pinned GREEN: an operator followed the hint and was rejected again.
      expect(stderr.join("")).not.toMatch(/- < file\.txt/);
    } finally {
      process.stderr.write = orig;
    }
  });

  it("counts the envelope it adds — a body UNDER the cap that would transmit over it", async () => {
    // The defect: the cap was checked on the body, then ~134 chars of
    // <ay-msg …> envelope were added and the whole thing written. A body of
    // 1000 was accepted and ~1134 went down the pipe. The enforced number was
    // never the transmitted number.
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const sender = {
      pid: 900001,
      cli: "claude" as const,
      prompt: null,
      cwd: "/repo/beta",
      log_file: null,
      fifo_file: null,
      status: "active" as const,
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
      agent_id: "cccc0000dddd",
      wrapper_pid: 900001,
    };
    await appendGlobalPid(sender);
    await appendGlobalPid({
      pid: process.pid,
      cli: "claude",
      prompt: null,
      cwd: process.cwd(),
      log_file: null,
      // Deliberately a dead path, and it no longer matters: the envelope cap is
      // decided from the SENDER alone, before anything about the target is
      // touched. That is what keeps this test ungated and green on Windows,
      // where liveFifo() cannot create a FIFO at all.
      fifo_file: "/tmp/ay-envelope-cap-test.fifo",
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
    });
    const stderr: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (x: any) => {
      stderr.push(String(x));
      return true;
    };
    const savedAyPid = process.env.AGENT_YES_PID;
    process.env.AGENT_YES_PID = "900001"; // an AGENT sender, so the envelope is added
    try {
      const body = "x".repeat(1000); // comfortably under the 1024 body cap
      const code = await runSubcommand([
        "bun",
        "cli.js",
        "send",
        String(process.pid),
        body,
        "--force",
      ]);
      expect(code).toBe(1);
      const out = stderr.join("");
      expect(out).toMatch(/would transmit/);
      expect(out).toMatch(/1000 of body/);
      expect(out).toMatch(/envelope/);
    } finally {
      process.stderr.write = orig;
      if (savedAyPid === undefined) delete process.env.AGENT_YES_PID;
      else process.env.AGENT_YES_PID = savedAyPid;
    }
  });

  it.skipIf(process.platform === "win32")(
    "applies the same cap to the `-` (stdin) body — the form the old hint recommended",
    async () => {
      const { runSubcommand } = await loadModule();
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      await appendGlobalPid({
        pid: process.pid,
        cli: "claude",
        prompt: null,
        cwd: process.cwd(),
        log_file: null,
        fifo_file: await liveFifo(process.pid),
        status: "active",
        exit_code: null,
        exit_reason: null,
        started_at: Date.now(),
      });
      const stderr: string[] = [];
      const orig = process.stderr.write.bind(process.stderr);
      (process.stderr as any).write = (s: any) => {
        stderr.push(String(s));
        return true;
      };
      const origStdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
      const long = "y".repeat(1780);
      Object.defineProperty(process, "stdin", {
        configurable: true,
        value: (async function* () {
          yield Buffer.from(long, "utf-8");
        })(),
      });
      try {
        const code = await runSubcommand(["bun", "cli.js", "send", String(process.pid), "-"]);
        expect(code).toBe(1);
        // The cap is on the body however it arrives, so `-` buys nothing.
        expect(stderr.join("")).toMatch(/1780 chars, over the 1024-char limit/);
      } finally {
        process.stderr.write = orig;
        Object.defineProperty(process, "stdin", origStdin);
      }
    },
  );
});

// ---------------------------------------------------------------------------
// cmdLs additional arg coverage
// ---------------------------------------------------------------------------

describe("subcommands.cmdLs -h / --help", () => {
  function captureStdout() {
    const chunks: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (s: any) => {
      chunks.push(String(s));
      return true;
    };
    return {
      get text() {
        return chunks.join("");
      },
      restore() {
        process.stdout.write = orig;
      },
    };
  }

  it("ay ls -h prints usage to stdout and exits 0", async () => {
    const { runSubcommand } = await loadModule();
    const cap = captureStdout();
    let code: number | null;
    try {
      code = await runSubcommand(["bun", "cli.js", "ls", "-h"]);
    } finally {
      cap.restore();
    }
    expect(code).toBe(0);
    expect(cap.text).toMatch(/Usage:/);
    expect(cap.text).toMatch(/--all/);
    expect(cap.text).toMatch(/--json/);
  });

  it("ay ls --help prints usage to stdout and exits 0", async () => {
    const { runSubcommand } = await loadModule();
    const cap = captureStdout();
    let code: number | null;
    try {
      code = await runSubcommand(["bun", "cli.js", "ls", "--help"]);
    } finally {
      cap.restore();
    }
    expect(code).toBe(0);
    expect(cap.text).toMatch(/Usage:/);
  });
});

describe("subcommands.cmdLs --all / --active / keyword filter / aliases", () => {
  function captureOutput() {
    const out: string[] = [];
    const err: string[] = [];
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    (process.stdout as any).write = (s: any) => {
      out.push(String(s));
      return true;
    };
    (process.stderr as any).write = (s: any) => {
      err.push(String(s));
      return true;
    };
    return {
      get stdout() {
        return out.join("");
      },
      get stderr() {
        return err.join("");
      },
      restore() {
        process.stdout.write = origOut;
        process.stderr.write = origErr;
      },
    };
  }

  it("--all shows exited agents", async () => {
    const mod = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    await appendGlobalPid({
      pid: 1, // status: "exited" marks this row exited regardless of pid liveness
      cli: "claude",
      prompt: "exited agent",
      cwd: process.cwd(),
      log_file: null,
      status: "exited",
      exit_code: 0,
      exit_reason: "done",
      started_at: Date.now() - 10_000,
    });

    const cap = captureOutput();
    let code: number | null;
    try {
      code = await mod.runSubcommand(["bun", "cli.js", "ls", "--all", "--json"]);
    } finally {
      cap.restore();
    }
    expect(code).toBe(0);
    const parsed = JSON.parse(cap.stdout);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.some((r: any) => r.prompt === "exited agent")).toBe(true);
  });

  it("isPidAlive treats EPERM as alive and ESRCH as dead", async () => {
    const { isPidAlive } = await loadModule();
    const spy = vi.spyOn(process, "kill");
    try {
      spy.mockImplementationOnce(() => true);
      expect(isPidAlive(1111)).toBe(true);

      spy.mockImplementationOnce(() => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      });
      expect(isPidAlive(1111)).toBe(true);

      spy.mockImplementationOnce(() => {
        throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      });
      expect(isPidAlive(1111)).toBe(false);

      spy.mockImplementationOnce(() => {
        throw new Error("unexpected");
      });
      expect(isPidAlive(1111)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("--json surfaces the Rust unresponsive flag as state 'stuck'", async () => {
    const mod = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    await appendGlobalPid({
      pid: process.pid, // alive → not "stopped"
      cli: "claude",
      prompt: "wedged-agent-probe",
      cwd: process.cwd(),
      log_file: null,
      status: "active",
      unresponsive: true,
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
      // A wedged agent's wrapper is still alive and still reading its FIFO —
      // `stuck` is what it must report, not `unreachable`.
      fifo_file: await liveFifo(process.pid),
    });
    const cap = captureOutput();
    let code: number | null;
    try {
      code = await mod.runSubcommand(["bun", "cli.js", "ls", "--json"]);
    } finally {
      cap.restore();
    }
    expect(code).toBe(0);
    const row = JSON.parse(cap.stdout).find((r: any) => r.prompt === "wedged-agent-probe");
    expect(row?.state).toBe("stuck");
  });

  it("keyword filter restricts results to matching agents", async () => {
    const mod = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    await appendGlobalPid({
      pid: process.pid,
      cli: "claude",
      prompt: "unique-xyzzy-prompt",
      cwd: process.cwd(),
      log_file: null,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
    });

    const cap = captureOutput();
    let code: number | null;
    try {
      code = await mod.runSubcommand(["bun", "cli.js", "ls", "--json", "unique-xyzzy-prompt"]);
    } finally {
      cap.restore();
    }
    expect(code).toBe(0);
    const parsed = JSON.parse(cap.stdout);
    expect(parsed.every((r: any) => r.prompt?.includes("unique-xyzzy-prompt"))).toBe(true);
  });

  it("keyword filter returns 'no running agents' when nothing matches", async () => {
    const { runSubcommand } = await loadModule();
    const stderr: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (s: any) => {
      stderr.push(String(s));
      return true;
    };
    try {
      const code = await runSubcommand(["bun", "cli.js", "ls", "no-match-zzzzzz"]);
      expect(code).toBe(0);
      expect(stderr.join("")).toMatch(/no running agents matched/);
    } finally {
      process.stderr.write = orig;
    }
  });

  it("list alias routes to cmdLs", async () => {
    const { runSubcommand } = await loadModule();
    const stderr: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (s: any) => {
      stderr.push(String(s));
      return true;
    };
    try {
      const code = await runSubcommand(["bun", "cli.js", "list"]);
      expect(code).toBe(0);
    } finally {
      process.stderr.write = orig;
    }
  });

  it("ps alias routes to cmdLs", async () => {
    const { runSubcommand } = await loadModule();
    const stderr: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (s: any) => {
      stderr.push(String(s));
      return true;
    };
    try {
      const code = await runSubcommand(["bun", "cli.js", "ps"]);
      expect(code).toBe(0);
    } finally {
      process.stderr.write = orig;
    }
  });
});

// ---------------------------------------------------------------------------
// cmdRead — head and cat modes
// ---------------------------------------------------------------------------

describe("subcommands.cmdRead head and cat modes", () => {
  it("head emits first N lines", async () => {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const tmp = await mkdtemp(path.join(tmpdir(), "ay-head-log-"));
    try {
      const logPath = path.join(tmp, "x.raw.log");
      const lines: string[] = [];
      for (let i = 0; i < 50; i++) lines.push(`line-${i}`);
      await writeFile(logPath, lines.join("\r\n") + "\r\n");

      await appendGlobalPid({
        pid: process.pid,
        cli: "claude",
        prompt: null,
        cwd: process.cwd(),
        log_file: logPath,
        status: "active",
        exit_code: null,
        exit_reason: null,
        started_at: Date.now(),
      });

      const stdout: string[] = [];
      const orig = process.stdout.write.bind(process.stdout);
      (process.stdout as any).write = (s: any) => {
        stdout.push(String(s));
        return true;
      };
      const stderr_chunks: string[] = [];
      const origErr = process.stderr.write.bind(process.stderr);
      (process.stderr as any).write = (s: any) => {
        stderr_chunks.push(String(s));
        return true;
      };
      try {
        const code = await runSubcommand(["bun", "cli.js", "head", String(process.pid), "-n", "5"]);
        expect(code).toBe(0);
      } finally {
        process.stdout.write = orig;
        process.stderr.write = origErr;
      }
      const text = stdout.join("");
      expect(text).toMatch(/line-0/);
      expect(text).toMatch(/line-4/);
      expect(text).not.toMatch(/line-10\b/);
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => null);
    }
  });

  it("cat emits all lines", async () => {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const tmp = await mkdtemp(path.join(tmpdir(), "ay-cat-log-"));
    try {
      const logPath = path.join(tmp, "x.raw.log");
      await writeFile(logPath, "alpha\r\nbeta\r\ngamma\r\n");

      await appendGlobalPid({
        pid: process.pid,
        cli: "claude",
        prompt: null,
        cwd: process.cwd(),
        log_file: logPath,
        status: "active",
        exit_code: null,
        exit_reason: null,
        started_at: Date.now(),
      });

      const stdout: string[] = [];
      const orig = process.stdout.write.bind(process.stdout);
      (process.stdout as any).write = (s: any) => {
        stdout.push(String(s));
        return true;
      };
      const stderr_chunks: string[] = [];
      const origErr = process.stderr.write.bind(process.stderr);
      (process.stderr as any).write = (s: any) => {
        stderr_chunks.push(String(s));
        return true;
      };
      try {
        const code = await runSubcommand(["bun", "cli.js", "cat", String(process.pid)]);
        expect(code).toBe(0);
      } finally {
        process.stdout.write = orig;
        process.stderr.write = origErr;
      }
      const text = stdout.join("");
      expect(text).toMatch(/alpha/);
      expect(text).toMatch(/beta/);
      expect(text).toMatch(/gamma/);
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => null);
    }
  });
});

// ---------------------------------------------------------------------------
// cmdNote
// ---------------------------------------------------------------------------

describe("subcommands.cmdNote", () => {
  it("throws usage error when no keyword given", async () => {
    const { runSubcommand } = await loadModule();
    const stderr: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (s: any) => {
      stderr.push(String(s));
      return true;
    };
    try {
      const code = await runSubcommand(["bun", "cli.js", "note"]);
      expect(code).toBe(1);
      expect(stderr.join("")).toMatch(/usage:/i);
    } finally {
      process.stderr.write = orig;
    }
  });

  it("sets a note on a matched agent", async () => {
    const mod = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    await appendGlobalPid({
      pid: process.pid,
      cli: "claude",
      prompt: "note-target",
      cwd: process.cwd(),
      log_file: null,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
    });

    const stdout: string[] = [];
    const origOut = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (s: any) => {
      stdout.push(String(s));
      return true;
    };
    const origErr = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = () => true;
    try {
      const code = await mod.runSubcommand([
        "bun",
        "cli.js",
        "note",
        String(process.pid),
        "my note text",
      ]);
      expect(code).toBe(0);
      expect(stdout.join("")).toMatch(/note set/);
    } finally {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    }
  });

  it("clears a note when no text given", async () => {
    const mod = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    await appendGlobalPid({
      pid: process.pid,
      cli: "claude",
      prompt: "note-clear-target",
      cwd: process.cwd(),
      log_file: null,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
    });

    const stdout: string[] = [];
    const origOut = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (s: any) => {
      stdout.push(String(s));
      return true;
    };
    (process.stderr as any).write = () => true;
    // One that is not text stays as it is: the binary leaves such notes to this.
    const store = path.join(process.env.AGENT_YES_HOME!, "notes.jsonl");
    await writeFile(store, `{"pid":${process.pid},"note":"mine"}\n{"pid":9,"note":9}\n`);
    try {
      const code = await mod.runSubcommand(["bun", "cli.js", "note", String(process.pid)]);
      expect(code).toBe(0);
      expect(stdout.join("")).toMatch(/cleared note/);
      expect(JSON.parse(await readFile(store, "utf8"))).toMatchObject({ pid: 9, note: 9 });
    } finally {
      process.stdout.write = origOut;
      process.stderr.write = process.stderr.write; // no-op restore (silenced above)
    }
  });
});

// ---------------------------------------------------------------------------
// cmdStatus
// ---------------------------------------------------------------------------

describe("subcommands.cmdStatus", () => {
  // `ay status` reports the same states as `ay ls`, `unreachable` included. Give
  // the fixtures the reachable stdin FIFO a live agent has, so the wait loops are
  // measured on the state they are about rather than on a dead input channel.
  beforeEach(async () => {
    await liveFifo(process.pid);
  });

  it("throws usage error when no keyword given", async () => {
    const { runSubcommand } = await loadModule();
    const stderr: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (s: any) => {
      stderr.push(String(s));
      return true;
    };
    try {
      const code = await runSubcommand(["bun", "cli.js", "status"]);
      expect(code).toBe(1);
      expect(stderr.join("")).toMatch(/usage:/i);
    } finally {
      process.stderr.write = orig;
    }
  });

  it("emits JSON snapshot for a matched agent", async () => {
    const mod = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    await appendGlobalPid({
      pid: process.pid,
      cli: "claude",
      prompt: "status-test",
      cwd: process.cwd(),
      log_file: null,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now() - 1000,
    });

    const stdout: string[] = [];
    const origOut = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (s: any) => {
      stdout.push(String(s));
      return true;
    };
    (process.stderr as any).write = () => true;
    try {
      const code = await mod.runSubcommand(["bun", "cli.js", "status", String(process.pid)]);
      expect(code).toBe(0);
    } finally {
      process.stdout.write = origOut;
    }
    const snap = JSON.parse(stdout.join(""));
    expect(snap).toMatchObject({ pid: process.pid, cli: "claude" });
    expect(typeof snap.age_ms).toBe("number");
  });

  it("--wait-idle returns 0 immediately for an idle agent", async () => {
    const mod = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const logFile = path.join(testHome, "idle.raw.log");
    await writeFile(logFile, "old\n");
    // Stale mtime: > IDLE_THRESHOLD_MS (60s) in the past
    const stale = (Date.now() - 5 * 60 * 1000) / 1000;
    const { utimes } = await import("fs/promises");
    await utimes(logFile, stale, stale);
    await appendGlobalPid({
      pid: process.pid,
      cli: "claude",
      prompt: "wait-idle-test",
      cwd: process.cwd(),
      log_file: logFile,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now() - 10_000,
    });

    const stdout: string[] = [];
    (process.stdout as any).write = (s: any) => {
      stdout.push(String(s));
      return true;
    };
    (process.stderr as any).write = () => true;
    const code = await mod.runSubcommand([
      "bun",
      "cli.js",
      "status",
      String(process.pid),
      "--wait-idle",
      "--timeout=2s",
      "--interval=0.5",
    ]);
    expect(code).toBe(0);
    const snap = JSON.parse(stdout.join("").trim().split("\n").pop()!);
    expect(snap.state).toBe("idle");
  });

  it("--wait-idle returns 1 when the agent is stopped", async () => {
    const mod = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    // Pick a pid that is almost certainly not alive.
    const deadPid = 999_999;
    await appendGlobalPid({
      pid: deadPid,
      cli: "claude",
      prompt: "wait-idle-stopped",
      cwd: process.cwd(),
      log_file: null,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now() - 10_000,
    });

    (process.stdout as any).write = () => true;
    (process.stderr as any).write = () => true;
    const code = await mod.runSubcommand([
      "bun",
      "cli.js",
      "status",
      String(deadPid),
      "--wait-idle",
      "--interval=0.5",
    ]);
    expect(code).toBe(1);
  });

  it("--wait-idle returns 2 on timeout while still active", async () => {
    const mod = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const logFile = path.join(testHome, "active.raw.log");
    await writeFile(logFile, "fresh\n");
    // Fresh mtime keeps state = active
    await appendGlobalPid({
      pid: process.pid,
      cli: "claude",
      prompt: "wait-idle-timeout",
      cwd: process.cwd(),
      log_file: logFile,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now() - 10_000,
    });

    (process.stdout as any).write = () => true;
    (process.stderr as any).write = () => true;
    const code = await mod.runSubcommand([
      "bun",
      "cli.js",
      "status",
      String(process.pid),
      "--wait-idle",
      "--timeout=600ms",
      "--interval=0.5",
    ]);
    expect(code).toBe(2);
  });

  it("goes on with a wait that the binary began", async () => {
    const mod = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const logFile = path.join(testHome, "waited.raw.log");
    await writeFile(logFile, "fresh\n");
    for (const pid of [process.pid, process.ppid])
      await appendGlobalPid({
        pid,
        cli: "claude",
        prompt: "waited-test",
        cwd: "/repo/waited",
        log_file: logFile,
        status: "active",
        exit_code: null,
        exit_reason: null,
        started_at: Date.now() - 10_000,
      });
    const said: string[] = [];
    (process.stdout as any).write = (s: any) => said.push(String(s)) > 0;
    (process.stderr as any).write = () => true;
    const status = (...options: string[]) =>
      mod.runSubcommand(["bun", "cli.js", "status", "/repo/waited", ...options]);
    try {
      // Two agents match the word; the binary had already found which one is
      // meant. An hour of the wait is over, which leaves nothing of it.
      process.env.AGENT_YES_WAITED = JSON.stringify({ pid: process.pid, ms: 3_600_000 });
      expect(await status("--wait", "--timeout=1h")).toBe(2);
      expect(JSON.parse(said.join(""))).toMatchObject({ pid: process.pid, state: "active" });
      expect(process.env.AGENT_YES_WAITED).toBeUndefined();
      // Text from anywhere else does not count.
      process.env.AGENT_YES_WAITED = "{";
      expect(await status("--wait", "--timeout=1h")).toBe(1);
    } finally {
      delete process.env.AGENT_YES_WAITED;
    }
  });

  it("goes on with a watch that the binary began", async () => {
    const { takeNotified, takeWatched } = await loadModule();
    const agent = { pid: 1111, cli: "claude", cwd: "/repo/alpha", state: "idle", question: null };
    try {
      process.env.AGENT_YES_WAITED = JSON.stringify({ agents: [agent] });
      expect([...takeWatched()]).toEqual([[1111, agent]]);
      expect(process.env.AGENT_YES_WAITED).toBeUndefined();
      // Neither nothing nor what a wait left is the start of a watch.
      expect(takeWatched().size).toBe(0);
      process.env.AGENT_YES_WAITED = JSON.stringify({ pid: 1111, ms: 1 });
      expect(takeWatched().size).toBe(0);
      expect(takeNotified()).toBeNull();
      process.env.AGENT_YES_WAITED = JSON.stringify({ seq: 0 });
      expect(takeNotified()).toBe(0);
      expect(process.env.AGENT_YES_WAITED).toBeUndefined();
    } finally {
      delete process.env.AGENT_YES_WAITED;
    }
  });

  // The wrapper publishes the end of a turn in activity/<pid>.turn (see
  // ts/turnState.ts). Before it, idle meant "log quiet for 60s", so --wait-idle
  // returned a minute after the agent was done.
  describe("with the wrapper's turn marker", () => {
    const AGENT = "aaaabbbbcccc";

    async function agentQuietFor(ms: number): Promise<void> {
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      const logFile = path.join(testHome, "turn.raw.log");
      await writeFile(logFile, "screen\n");
      const at = (Date.now() - ms) / 1000;
      await utimes(logFile, at, at);
      await appendGlobalPid({
        pid: process.pid,
        agent_id: AGENT,
        cli: "claude",
        prompt: "turn-marker",
        cwd: process.cwd(),
        log_file: logFile,
        status: "active",
        exit_code: null,
        exit_reason: null,
        started_at: Date.now() - 30_000,
      });
    }

    async function writeTurn(turn: Record<string, unknown>): Promise<void> {
      const file = path.join(process.env.AGENT_YES_HOME!, "activity", `${process.pid}.turn`);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(
        file,
        JSON.stringify({ agent_id: AGENT, idle_start: null, idle_end: null, ...turn }),
      );
    }

    async function waitIdle(
      ...extra: string[]
    ): Promise<{ code: number | null; snap: any; ms: number }> {
      const mod = await loadModule();
      const stdout: string[] = [];
      (process.stdout as any).write = (s: any) => {
        stdout.push(String(s));
        return true;
      };
      (process.stderr as any).write = () => true;
      const t0 = Date.now();
      const code = await mod.runSubcommand([
        "bun",
        "cli.js",
        "status",
        String(process.pid),
        "--wait-idle",
        "--interval=0.5",
        ...extra,
      ]);
      const last = stdout.join("").trim().split("\n").pop()!;
      return { code, snap: JSON.parse(last), ms: Date.now() - t0 };
    }

    it("returns as soon as the turn has ended, not a minute later", async () => {
      await agentQuietFor(3_000);
      await writeTurn({ state: "idle", since: Date.now() - 3_000 });
      const { code, snap, ms } = await waitIdle("--timeout=5s");
      expect(code).toBe(0);
      expect(snap.state).toBe("idle");
      expect(ms).toBeLessThan(2_000);
    });

    it("flips from active to idle on the poll after the turn ends", async () => {
      await agentQuietFor(3_000);
      await writeTurn({ state: "working", since: Date.now() - 20_000 });
      const ended = setTimeout(() => {
        void writeTurn({ state: "idle", since: Date.now() - 2_000 });
      }, 700);
      try {
        const { code, snap, ms } = await waitIdle("--timeout=5s");
        expect(code).toBe(0);
        expect(snap.state).toBe("idle");
        expect(ms).toBeGreaterThanOrEqual(700);
        expect(ms).toBeLessThan(3_000);
      } finally {
        clearTimeout(ended);
      }
    });

    it("does not return while the wrapper says the turn still runs", async () => {
      // A quiet tool call: no output for a while, busy marker still on screen.
      await agentQuietFor(10_000);
      await writeTurn({ state: "working", since: Date.now() - 20_000 });
      const { code, snap } = await waitIdle("--timeout=1200ms");
      expect(code).toBe(2);
      expect(snap.state).toBe("active");
    });

    it("waits for the turn's end to settle, and for the log to go quiet", async () => {
      await agentQuietFor(3_000);
      await writeTurn({ state: "idle", since: Date.now() - 200 });
      expect((await waitIdle("--timeout=600ms")).code).toBe(2);
      await agentQuietFor(100);
      await writeTurn({ state: "idle", since: Date.now() - 10_000 });
      expect((await waitIdle("--timeout=600ms")).code).toBe(2);
    });

    it("ignores a marker another agent left on a recycled pid", async () => {
      await agentQuietFor(3_000);
      await writeTurn({ state: "idle", since: Date.now() - 3_000, agent_id: "ddddeeeeffff" });
      expect((await waitIdle("--timeout=600ms")).code).toBe(2);
      // Without an id, a marker older than the record is not this agent's.
      await writeTurn({ state: "idle", since: Date.now() - 60_000, agent_id: null });
      expect((await waitIdle("--timeout=600ms")).code).toBe(2);
    });

    it("still falls back to a minute of quiet when the marker says working", async () => {
      await agentQuietFor(5 * 60_000);
      await writeTurn({ state: "working", since: Date.now() - 10 * 60_000 });
      const { code, snap } = await waitIdle("--timeout=2s");
      expect(code).toBe(0);
      expect(snap.state).toBe("idle");
    });

    it("catches an idle stretch that ended between two polls", async () => {
      await agentQuietFor(3_000);
      await writeTurn({ state: "working", since: Date.now() - 20_000 });
      // Done, then an on-idle message started the next turn before the next look.
      const blip = setTimeout(() => {
        const start = Date.now();
        void writeTurn({
          state: "working",
          since: start + 1_600,
          idle_start: start,
          idle_end: start + 1_600,
        });
      }, 300);
      try {
        const { code, snap } = await waitIdle("--timeout=5s");
        expect(code).toBe(0);
        expect(snap.state).toBe("active");
      } finally {
        clearTimeout(blip);
      }
    });

    it("does not count an idle stretch from before the wait", async () => {
      await agentQuietFor(3_000);
      const before = Date.now() - 10_000;
      await writeTurn({
        state: "working",
        since: before + 5_000,
        idle_start: before,
        idle_end: before + 5_000,
      });
      expect((await waitIdle("--timeout=800ms")).code).toBe(2);
    });

    it("ay ls reads the same marker", async () => {
      const mod = await loadModule();
      await agentQuietFor(3_000);
      await writeTurn({ state: "idle", since: Date.now() - 3_000 });
      const { readGlobalPids } = await import("./globalPidIndex.ts");
      const rec = (await readGlobalPids()).find((r) => r.pid === process.pid)!;
      expect(await mod.deriveLiveStatus(rec)).toBe("idle");
      await writeTurn({ state: "working", since: Date.now() - 3_000 });
      expect(await mod.deriveLiveStatus(rec)).toBe("active");
    });
  });
});

// ---------------------------------------------------------------------------
// cmdRestart
// ---------------------------------------------------------------------------

describe("subcommands.cmdRestart", () => {
  // A live agent is now stopped-then-resumed. With no fifo_file the graceful
  // stop can't be sent, so it errors out *before* any kill — which also proves
  // the live test process (used as the fake pid) is never signalled.
  it("returns 1 when a live agent can't be gracefully stopped (no fifo_file)", async () => {
    const mod = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    await appendGlobalPid({
      pid: process.pid,
      cli: "claude",
      prompt: "restart-live-test",
      cwd: process.cwd(),
      log_file: null,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
    });

    const stderr: string[] = [];
    const origErr = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (s: any) => {
      stderr.push(String(s));
      return true;
    };
    try {
      const code = await mod.runSubcommand(["bun", "cli.js", "restart", String(process.pid)]);
      expect(code).toBe(1);
      expect(stderr.join("")).toMatch(/no fifo_file/);
    } finally {
      process.stderr.write = origErr;
    }
    // The live process must still be alive — restart must not have killed it.
    // (signal 0 throws only if the pid is gone / not signalable.)
    expect(() => process.kill(process.pid, 0)).not.toThrow();
  });

  it.skipIf(process.platform === "win32")(
    "does not start an agent of `ay box` outside its box",
    async () => {
      const mod = await loadModule();
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      const { writeRecord } = await import("./box/fork.ts");
      // One is running, but not by a runner that was started with the box.
      const { spawn: start } = await import("node:child_process");
      const live = start("sleep", ["60"], { stdio: "ignore" });
      onTestFinished(() => void live.kill());
      // No other starts here: the box's records say which agents were its own.
      const spawn = vi.fn();
      if (globalThis.Bun) vi.spyOn(Bun, "spawn").mockImplementation(spawn);
      else vi.stubGlobal("Bun", { spawn, which: () => null });
      const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      onTestFinished(() => void vi.restoreAllMocks().unstubAllGlobals());
      const run = (over: object) => ({
        stateKey: "",
        createdAt: "",
        rel: "",
        sessions: [],
        ...over,
      });
      const [clone, folder] = [path.join(testHome, "clone"), path.join(testHome, "folder")];
      const link = path.join(testHome, "link");
      await mkdir(path.join(clone, "sub"), { recursive: true });
      await symlink(clone, link);
      const resume = "ay box claude --resume b-session";
      // It names its session when it ends.
      const first = `ay stop ${live.pid}\n  ay restart ${live.pid}   # then names the command that goes on in the box`;
      const direct = `cd '${folder}' && ay box --rw claude`;
      const agents = [
        { pid: 4194401, cwd: path.join(clone, "sub"), says: resume },
        { pid: live.pid!, cwd: clone, says: first },
        { pid: 4194402, cwd: folder, wrapper_pid: 4194410, says: direct },
        { pid: 4194404, cwd: folder, wrapper_pid: 4194409, says: direct },
        { pid: 4194403, cwd: folder, wrapper_pid: 4194411, says: null },
      ];
      const sessions = ["a-session", "b-session"];
      writeRecord(
        run({
          id: "a",
          cli: "claude",
          mode: "fork",
          kind: "repo",
          clone: link,
          launchCwd: testHome,
          sessions,
        }) as never,
      );
      const runners = { ownerPid: 4194410, runners: [4194409, 4194410] };
      const rw = { mode: "rw", kind: "direct", launchCwd: folder, ...runners };
      writeRecord(run({ id: "b", cli: "claude", ...rw }) as never);
      for (const { says: _, ...agent } of agents)
        await appendGlobalPid({
          cli: "claude",
          prompt: null,
          log_file: null,
          status: "exited",
          exit_code: 0,
          exit_reason: null,
          started_at: Date.now(),
          ...agent,
        });
      for (const { pid, says } of agents) {
        const code = await mod.runSubcommand(["bun", "cli.js", "restart", String(pid)]);
        const said = write.mock.calls.map(([text]) => text).join("");
        write.mockClear();
        expect(code, said).toBe(says ? 1 : 0);
        if (says)
          expect(said).toBe(
            `pid ${pid} (claude) is an agent of ay box — ay restart would start it outside its box.\n  ${says}\n`,
          );
      }
      // (bun's child_process, which asks about the live one, goes through it as well.)
      const restarts = spawn.mock.calls.filter(([argv]) => Array.isArray(argv));
      expect(restarts).toEqual([[expect.any(Array), expect.objectContaining({ cwd: folder })]]);
      expect(live.exitCode ?? live.signalCode).toBeNull();
      // One whose runner has the box's shim goes back into its box.
      const boxed = { pid: 4194401, cwd: clone } as never;
      expect((await mod.lostBox(boxed, null))?.id).toBe("a");
      expect(await mod.lostBox(boxed, { AY_BOX_RUN: "a" })).toBeNull();
    },
  );

  // The post-restart hint must NOT print a pid (the resumed agent's pid races and
  // resolves to "no agent matched" — the reported "restart not working"). It must
  // instead key `ay tail` on the cwd, which is the one stable handle at this point.
  it("restartHintLines keys the watch hint on cwd, never a pid", async () => {
    const mod = await loadModule();
    const cwd = "/Users/x/ws/proj/tree/docs";
    const { out, err } = mod.restartHintLines("claude", cwd, "restoreArgs (--continue)");
    expect(out).toMatch(/restarted claude in/);
    expect(out).not.toMatch(/new pid/); // the old, broken phrasing
    // `ay tail -f <cwd>` — a substring of the agent's absolute cwd, so it resolves
    // regardless of which pid the resume settles on.
    expect(err).toMatch(/ay tail -f \/Users\/x\/ws\/proj\/tree\/docs/);
    expect(err).toMatch(/ay ls/);
    // No bare numeric pid anywhere in the hint.
    expect(`${out}${err}`).not.toMatch(/\bpid \d+/);
  });

  // An in-place restart keeps the wrapper, so its pid IS stable — print it.
  it("restartHintLines prints the stable pid for an in-place restart", async () => {
    const mod = await loadModule();
    const { out, err } = mod.restartHintLines("claude", "/repo/alpha", "restoreArgs", 1111);
    expect(out).toMatch(/restarted claude in place/);
    expect(out).toMatch(/pid 1111 unchanged/);
    expect(err).toMatch(/ay tail -f 1111/);
  });

  // Self-restart: only a live target restarted from inside its own process
  // tree is detached, and the detached copy (--scheduled) never re-detaches.
  it("shouldScheduleRestart detaches only a live self-restart, once", async () => {
    const mod = await loadModule();
    const s = mod.shouldScheduleRestart;
    expect(s({ scheduled: false, alive: true, callerIsDescendant: true })).toBe(true);
    expect(s({ scheduled: true, alive: true, callerIsDescendant: true })).toBe(false);
    expect(s({ scheduled: false, alive: false, callerIsDescendant: true })).toBe(false);
    expect(s({ scheduled: false, alive: true, callerIsDescendant: false })).toBe(false);
  });

  it("resolveResumeArgs tags how the args were chosen", async () => {
    const mod = await loadModule();
    const conf = { resumeCommand: /claude --resume (\S+)/, restoreArgs: ["--continue"] } as any;
    expect(mod.resolveResumeArgs(conf, "run claude --resume abc123", { fresh: false }).kind).toBe(
      "printed",
    );
    expect(mod.resolveResumeArgs(conf, "", { fresh: false }).kind).toBe("restore");
    expect(mod.resolveResumeArgs(conf, "", { fresh: true, prompt: "p" }).kind).toBe("fresh");
  });
});

// ---------------------------------------------------------------------------
// listRecords merges per-cwd TS file with global
// ---------------------------------------------------------------------------

describe("subcommands.listRecords merges per-cwd TS file with global", () => {
  it("includes records from <cwd>/.agent-yes/pid-records.jsonl", async () => {
    // Write a fake per-cwd file that uses the live process pid so liveOnly
    // doesn't drop it.
    const cwd = await mkdtemp(path.join(tmpdir(), "ay-pcwd-"));
    try {
      const dir = path.join(cwd, ".agent-yes");
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, "pid-records.jsonl");
      const record = {
        _id: "abc123",
        pid: process.pid,
        cli: "claude",
        prompt: "merged test",
        cwd,
        logFile: "/dev/null",
        fifoFile: "/dev/null",
        status: "active",
        exitReason: "",
        startedAt: Date.now(),
      };
      await writeFile(file, JSON.stringify(record) + "\n");

      const origCwd = process.cwd();
      process.chdir(cwd);
      try {
        const mod = await loadModule();
        const stdout: string[] = [];
        const orig = process.stdout.write.bind(process.stdout);
        (process.stdout as any).write = (s: any) => {
          stdout.push(String(s));
          return true;
        };
        try {
          const code = await mod.runSubcommand(["bun", "cli.js", "ls", "--json"]);
          expect(code).toBe(0);
        } finally {
          process.stdout.write = orig;
        }
        const parsed = JSON.parse(stdout.join(""));
        expect(parsed).toHaveLength(1);
        expect(parsed[0]).toMatchObject({
          pid: process.pid,
          cli: "claude",
          prompt: "merged test",
        });
      } finally {
        process.chdir(origCwd);
      }
    } finally {
      await rm(cwd, { recursive: true, force: true }).catch(() => null);
    }
  });
});

describe("subcommands.resolveReadWindow", () => {
  const total = 100;

  it("defaults: tail = last 16 (without input box), head = first 96, cat = all", async () => {
    const { resolveReadWindow } = await loadModule();
    expect(resolveReadWindow({ total: 200, mode: "tail" })).toEqual({ start: 184, end: 200 });
    expect(resolveReadWindow({ total: 200, mode: "head" })).toEqual({ start: 0, end: 96 });
    expect(resolveReadWindow({ total: 200, mode: "cat" })).toEqual({ start: 0, end: 200 });
  });

  it("smart tail default: 16 lines without input box, or 10 lines above input box preserving subagent rows", async () => {
    const { defaultTailSlice, resolveReadWindow } = await loadModule();

    // 1. No input box -> last 16 lines
    const plain = Array.from({ length: 40 }, (_, i) => `log line ${i + 1}`);
    const plainRes = defaultTailSlice(plain);
    expect(plainRes.start).toBe(24);
    expect(plainRes.lines).toHaveLength(16);
    expect(plainRes.lines[0]).toBe("log line 25");
    expect(plainRes.lines[plainRes.lines.length - 1]).toBe("log line 40");

    // 2. Boxed composer with subagent rows below -> starts 10 lines above the top rule
    //    and preserves ALL subagent/footer rows through the end (ignoring `> ● ...` as composer top)
    const boxed = [
      ...Array.from({ length: 30 }, (_, i) => `output ${i + 1}`),
      "────────────────────────────────────────", // index 30 (composer top)
      "> ",
      "────────────────────────────────────────",
      "> ● Agent(Researcher) running...",
      "  ● Agent(Builder) running...",
      "  ● Agent(Tester) running...",
      "  ● Agent(Reviewer) idle",
      "  Auto mode · 4 agents",
    ];
    const boxedRes = defaultTailSlice(boxed);
    expect(boxedRes.start).toBe(20);
    expect(boxedRes.lines[0]).toBe("output 21");
    expect(boxedRes.lines[boxedRes.lines.length - 1]).toBe("  Auto mode · 4 agents");
    expect(boxedRes.lines.some((l) => l.includes("> ● Agent(Researcher)"))).toBe(true);
    expect(boxedRes.lines.some((l) => l.includes("● Agent(Reviewer)"))).toBe(true);

    expect(resolveReadWindow({ total: boxed.length, lines: boxed, mode: "tail" })).toEqual({
      start: 20,
      end: boxed.length,
    });
    // Explicit -n 50 bypasses smart default
    expect(resolveReadWindow({ total: boxed.length, lines: boxed, mode: "tail", n: 50 })).toEqual({
      start: 0,
      end: boxed.length,
    });

    // 3. Standalone unboxed prompt row (e.g. codex `›`)
    const unboxed = [
      ...Array.from({ length: 30 }, (_, i) => `step ${i + 1}`),
      "› next prompt",
      "  ⏎ send · 80% context left",
    ];
    const unboxedRes = defaultTailSlice(unboxed);
    expect(unboxedRes.start).toBe(20);
    expect(unboxedRes.lines[0]).toBe("step 21");
    expect(unboxedRes.lines[unboxedRes.lines.length - 1]).toBe("  ⏎ send · 80% context left");
  });

  it("respects -n for tail/head; cat ignores -n (stays whole)", async () => {
    const { resolveReadWindow } = await loadModule();
    expect(resolveReadWindow({ total, mode: "tail", n: 10 })).toEqual({ start: 90, end: 100 });
    expect(resolveReadWindow({ total, mode: "head", n: 10 })).toEqual({ start: 0, end: 10 });
    expect(resolveReadWindow({ total, mode: "cat", n: 10 })).toEqual({ start: 0, end: 100 });
  });

  it("--last / --head override the mode", async () => {
    const { resolveReadWindow } = await loadModule();
    expect(resolveReadWindow({ total, mode: "cat", last: 5 })).toEqual({ start: 95, end: 100 });
    expect(resolveReadWindow({ total, mode: "tail", head: 5 })).toEqual({ start: 0, end: 5 });
  });

  it("--range A:B is 1-indexed inclusive and order-insensitive", async () => {
    const { resolveReadWindow } = await loadModule();
    expect(resolveReadWindow({ total, mode: "cat", range: "10:20" })).toEqual({
      start: 9,
      end: 20,
    });
    expect(resolveReadWindow({ total, mode: "cat", range: "20:10" })).toEqual({
      start: 9,
      end: 20,
    });
  });

  it("--before-line L shows the page of `limit` lines ending just above L", async () => {
    const { resolveReadWindow } = await loadModule();
    // page-up cursor: lines strictly before line 51, limit 10 -> [41..50] (0-idx 40..50)
    expect(resolveReadWindow({ total, mode: "cat", beforeLine: 51, limit: 10 })).toEqual({
      start: 40,
      end: 50,
    });
    // round-trip: first-visible of the above is line 41; paging up again from 41
    expect(resolveReadWindow({ total, mode: "cat", beforeLine: 41, limit: 10 })).toEqual({
      start: 30,
      end: 40,
    });
  });

  it("clamps out-of-range indices", async () => {
    const { resolveReadWindow } = await loadModule();
    expect(resolveReadWindow({ total: 5, mode: "tail", n: 999 })).toEqual({ start: 0, end: 5 });
    expect(resolveReadWindow({ total: 5, mode: "cat", range: "3:999" })).toEqual({
      start: 2,
      end: 5,
    });
    expect(resolveReadWindow({ total: 5, mode: "cat", beforeLine: 2, limit: 999 })).toEqual({
      start: 0,
      end: 1,
    });
  });

  it("ignores a malformed --range and falls through to the mode default", async () => {
    const { resolveReadWindow } = await loadModule();
    expect(resolveReadWindow({ total, mode: "head", range: "not-a-range" })).toEqual({
      start: 0,
      end: 96,
    });
  });
});

describe("subcommands.deriveLiveStatus", () => {
  const rec = (over: any) => ({
    pid: process.pid,
    cli: "claude",
    prompt: null,
    cwd: "/tmp",
    log_file: null,
    fifo_file: null,
    status: "active",
    exit_code: null,
    exit_reason: null,
    started_at: 0,
    ...over,
  });

  it("returns 'exited' for a dead pid", async () => {
    const mod = await loadModule();
    expect(await mod.deriveLiveStatus(rec({ pid: 2147483646 }))).toBe("exited");
  });

  it("returns 'exited' when the record is already exited", async () => {
    const mod = await loadModule();
    expect(await mod.deriveLiveStatus(rec({ status: "exited" }))).toBe("exited");
  });

  it("returns 'active' for an alive pid with no log file", async () => {
    const mod = await loadModule();
    expect(await mod.deriveLiveStatus(rec({ log_file: null }))).toBe("active");
  });

  it("returns 'active' for an alive pid with a freshly-written log", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-dls-"));
    try {
      const log = path.join(dir, "a.log");
      await writeFile(log, "hi");
      const mod = await loadModule();
      expect(await mod.deriveLiveStatus(rec({ log_file: log }))).toBe("active");
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => null);
    }
  });

  it("returns 'idle' when the log has been quiet past the threshold", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-dls-"));
    try {
      const log = path.join(dir, "a.log");
      await writeFile(log, "hi");
      const old = new Date(Date.now() - 5 * 60 * 1000); // 5 min ago > 60s threshold
      await utimes(log, old, old);
      const mod = await loadModule();
      expect(await mod.deriveLiveStatus(rec({ log_file: log }))).toBe("idle");
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => null);
    }
  });
});

describe("subcommands.isAgentStuck / stuck state", () => {
  // These fixtures are about the LOG-derived state (stuck / needs_input / idle),
  // so give every one of them the reachable stdin FIFO a live agent has —
  // otherwise the row is genuinely undeliverable and correctly reads
  // `unreachable`, which is a different question than the one under test.
  //
  // That dependency makes the suite unix-only: `liveFifo` is a no-op where
  // mkfifo does not exist, so on Windows every row here reads `unreachable` and
  // the assertions invert. Same reason as this file's other FIFO-backed suites.
  const itUnix = process.platform === "linux" || process.platform === "darwin";
  beforeEach(async () => {
    await liveFifo(process.pid);
  });

  const rec = (over: any) => ({
    pid: process.pid,
    cli: "claude",
    prompt: null,
    cwd: "/tmp",
    log_file: null,
    fifo_file: null,
    status: "active",
    exit_code: null,
    exit_reason: null,
    started_at: 0,
    ...over,
  });
  // A log whose rendered tail shows claude's shipped `working` busy marker.
  const BUSY = "⏺ Cogitating…\r\nesc to interrupt · ← for agents\r\n";
  const tenMinAgo = () => new Date(Date.now() - 10 * 60 * 1000);

  it.skipIf(!itUnix)(
    "isAgentStuck: true when a busy marker is on screen and the log is long-silent",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-stuck-"));
      try {
        const log = path.join(dir, "a.log");
        await writeFile(log, BUSY);
        await utimes(log, tenMinAgo(), tenMinAgo());
        const mod = await loadModule();
        expect(await mod.isAgentStuck(rec({ log_file: log }))).toBe(true);
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
  );

  it.skipIf(!itUnix)(
    "isAgentStuck: false when the busy log was written recently (still working)",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-stuck-"));
      try {
        const log = path.join(dir, "a.log");
        await writeFile(log, BUSY); // fresh mtime — under the stuck threshold
        const mod = await loadModule();
        expect(await mod.isAgentStuck(rec({ log_file: log }))).toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
  );

  it.skipIf(!itUnix)(
    "isAgentStuck: false when long-silent but no busy marker on screen (genuinely idle)",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-stuck-"));
      try {
        const log = path.join(dir, "a.log");
        await writeFile(log, "⏺ Done — all green.\r\n❯\r\n");
        await utimes(log, tenMinAgo(), tenMinAgo());
        const mod = await loadModule();
        expect(await mod.isAgentStuck(rec({ log_file: log }))).toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
  );

  it("snapshotStatus: includes the agent_id so remote senders can bind an exited target", async () => {
    const mod = await loadModule();
    const snap = await mod.snapshotStatus(
      rec({ agent_id: "abcdef123456", status: "exited", log_file: null }),
    );
    expect(snap.agent_id).toBe("abcdef123456");
    expect((await mod.snapshotStatus(rec({ agent_id: undefined, log_file: null }))).agent_id).toBe(
      null,
    );
  });

  it.skipIf(!itUnix)(
    "snapshotStatus: reports 'stuck' for a long-silent busy agent (not 'idle')",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-stuck-"));
      try {
        const log = path.join(dir, "a.log");
        await writeFile(log, BUSY);
        await utimes(log, tenMinAgo(), tenMinAgo());
        const mod = await loadModule();
        const snap = await mod.snapshotStatus(rec({ log_file: log }));
        expect(snap.state).toBe("stuck");
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
  );

  it.skipIf(!itUnix)(
    "snapshotStatus: reports 'stuck' when the Rust unresponsive flag is set (no log needed)",
    async () => {
      const mod = await loadModule();
      const snap = await mod.snapshotStatus(rec({ unresponsive: true, log_file: null }));
      expect(snap.state).toBe("stuck");
    },
  );

  it.skipIf(!itUnix)(
    "snapshotStatus: the unresponsive flag overrides a quiet (would-be idle) log",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-stuck-"));
      try {
        const log = path.join(dir, "a.log");
        // Long-silent, no busy marker → would read as `idle`; the flag forces `stuck`.
        await writeFile(log, "⏺ Done — all green.\r\n❯\r\n");
        await utimes(log, tenMinAgo(), tenMinAgo());
        const mod = await loadModule();
        expect((await mod.snapshotStatus(rec({ log_file: log }))).state).toBe("idle");
        expect((await mod.snapshotStatus(rec({ log_file: log, unresponsive: true }))).state).toBe(
          "stuck",
        );
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
  );
});

// A CLI like Claude Code repaints by moving the cursor UP over the previous
// frame and rewriting it. The up-count is the frame's height AT THE AGENT'S REAL
// WIDTH. Replayed narrower, the body line wraps to an extra row, the up-count
// undershoots, and every old frame strands below as a duplicate — the `ay tail`
// stutter. `bodyLen` chars stay one row at the real width but wrap below it.
function buildRedrawLog(frames: number, bodyLen: number): Buffer {
  const body = "BODY-" + "z".repeat(Math.max(0, bodyLen - 5));
  const frame = (i: number) => `HEADER-${i}\r\n${body}`;
  let bytes = frame(0) + "\r\n";
  for (let i = 1; i < frames; i++) bytes += `\x1b[2A\r` + frame(i) + "\r\n"; // up 2 = header+body at real width
  return Buffer.from(bytes);
}
const countHeaders = (s: string) => (s.match(/^HEADER-\d+/gm) ?? []).length;

describe("renderRawLog honors the agent's recorded PTY geometry", () => {
  it("collapses redraw frames at the recorded width but duplicates at a mismatched width", async () => {
    const { renderRawLog } = await loadModule();
    const buf = buildRedrawLog(6, 220); // one row at >=220 cols, two rows below that

    // Replayed at the real width, each repaint lands on the prior frame: one header.
    const correct = await renderRawLog(buf, { mode: "cat", n: 0, cols: 240, rows: 50 });
    expect(countHeaders(correct)).toBe(1);

    // Replayed narrower (the body wraps), repaints undershoot and pile up.
    const wrong = await renderRawLog(buf, { mode: "cat", n: 0, cols: 120, rows: 50 });
    expect(countHeaders(wrong)).toBeGreaterThan(1);
  });
});

describe("subcommands.cmdRead replays at the ptysize sidecar geometry", () => {
  it("renders at the recorded geometry, not the 200-col fallback", async () => {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const tmp = await mkdtemp(path.join(tmpdir(), "ay-raw-log-"));
    try {
      const logPath = path.join(tmp, "wide.raw.log");
      // Authored for a 240-col terminal; at the 200-col fallback the body wraps
      // and the redraw duplicates (see buildRedrawLog / renderRawLogLines).
      await writeFile(logPath, buildRedrawLog(6, 220));

      // ptysize sidecar lives under the (mocked) home: ~/.agent-yes/ptysize/<pid>.
      const ptDir = path.join(testHome, ".agent-yes", "ptysize");
      await mkdir(ptDir, { recursive: true });
      await writeFile(path.join(ptDir, String(process.pid)), "240 50\n");

      await appendGlobalPid({
        pid: process.pid,
        cli: "claude",
        prompt: null,
        cwd: process.cwd(),
        log_file: logPath,
        status: "active" as const,
        exit_code: null,
        exit_reason: null,
        started_at: Date.now(),
      });

      const stdout: string[] = [];
      const orig = process.stdout.write.bind(process.stdout);
      (process.stdout as any).write = (s: any) => {
        stdout.push(String(s));
        return true;
      };
      try {
        const code = await runSubcommand(["bun", "cli.js", "cat", String(process.pid)]);
        expect(code).toBe(0);
      } finally {
        process.stdout.write = orig;
      }
      // With the sidecar honored, the six repaints collapse to a single frame.
      expect(countHeaders(stdout.join(""))).toBe(1);
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => null);
    }
  });
});

describe("subcommands.launchFlagsFromArgv", () => {
  it("keeps every option after the first native flag native, long, short and attached", async () => {
    const { launchFlagsFromArgv } = await loadModule();
    // `--verbose` is also a wrapper flag, but after `--model opus` it is claude's own.
    expect(
      launchFlagsFromArgv(
        ["/x/agent-yes", "--cli=claude", "--model", "opus", "--verbose"],
        "claude",
      ),
    ).toEqual({ wrapper: [], native: ["--model", "opus", "--verbose"], passthrough: [] });
    expect(
      launchFlagsFromArgv(
        ["/x/agent-yes", "--cli=codex", "--model", "x", "-p=profile-a", "-c=model=example"],
        "codex",
      ),
    ).toEqual({
      wrapper: [],
      native: ["--model", "x", "-p=profile-a", "-c=model=example"],
      passthrough: [],
    });
    // Before any native flag the wrapper flag is still the wrapper's.
    expect(
      launchFlagsFromArgv(
        ["/x/agent-yes", "--cli=claude", "--verbose", "--model", "opus"],
        "claude",
      ).wrapper,
    ).toEqual(["--verbose"]);
  });
  it("keeps model flags and drops binary, --cli and the prompt", async () => {
    const { launchFlagsFromArgv } = await loadModule();
    expect(
      launchFlagsFromArgv(
        ["/x/agent-yes", "--cli=agy", "--model", "m-low", "--", "do the thing"],
        "agy",
        "do the thing",
      ),
    ).toEqual({ wrapper: [], native: ["--model", "m-low"], passthrough: [] });
  });
  it("treats everything after -- as prompt text and skips the bun script", async () => {
    const { launchFlagsFromArgv } = await loadModule();
    expect(
      launchFlagsFromArgv(
        [
          "bun",
          "/x/.bun/bin/agent-yes",
          "--cli=agy",
          "--",
          "--model",
          "m-high",
          "--effort",
          "high",
        ],
        "agy",
      ),
    ).toEqual({ wrapper: [], native: [], passthrough: [] });
  });
  it("drops a positional cli name and keeps flags before vs after it on the right side of the boundary", async () => {
    const { launchFlagsFromArgv } = await loadModule();
    expect(launchFlagsFromArgv(["/x/ay", "-y", "claude"], "claude")).toEqual({
      wrapper: ["-y"],
      native: [],
      passthrough: [],
    });
    expect(launchFlagsFromArgv(["/x/ay", "claude", "-y"], "claude")).toEqual({
      wrapper: [],
      native: ["-y"],
      passthrough: [],
    });
  });
  it("strips explicit --prompt, -p, --prompt= and -p= with their values", async () => {
    const { launchFlagsFromArgv } = await loadModule();
    expect(
      launchFlagsFromArgv(["/x/agent-yes", "--cli=claude", "--prompt", "hello"], "claude", "hello"),
    ).toEqual({ wrapper: [], native: [], passthrough: [] });
    expect(
      launchFlagsFromArgv(["/x/agent-yes", "--cli=claude", "-p", "hello"], "claude", "hello"),
    ).toEqual({ wrapper: [], native: [], passthrough: [] });
    expect(
      launchFlagsFromArgv(["/x/agent-yes", "--cli=claude", "--prompt=hello"], "claude", "hello"),
    ).toEqual({ wrapper: [], native: [], passthrough: [] });
    expect(
      launchFlagsFromArgv(["/x/agent-yes", "--cli=claude", "-p=hello"], "claude", "hello"),
    ).toEqual({ wrapper: [], native: [], passthrough: [] });
    expect(
      launchFlagsFromArgv(
        ["/x/agent-yes", "--cli=claude", "--prompt", "-leading-dash", "--model", "m"],
        "claude",
        "-leading-dash",
      ),
    ).toEqual({ wrapper: [], native: ["--model", "m"], passthrough: [] });
  });
  it("strips multiword positional prompts before and after -- while keeping boolean flags", async () => {
    const { launchFlagsFromArgv } = await loadModule();
    expect(
      launchFlagsFromArgv(
        ["/x/agent-yes", "--cli=claude", "hello", "world"],
        "claude",
        "hello world",
      ),
    ).toEqual({ wrapper: [], native: [], passthrough: [] });
    expect(
      launchFlagsFromArgv(
        ["/x/agent-yes", "--cli=claude", "-y", "--verbose", "hello", "world"],
        "claude",
        "hello world",
      ),
    ).toEqual({ wrapper: ["-y", "--verbose"], native: [], passthrough: [] });
    expect(
      launchFlagsFromArgv(
        ["/x/agent-yes", "--cli=claude", "--", "hello", "world"],
        "claude",
        "hello world",
      ),
    ).toEqual({ wrapper: [], native: [], passthrough: [] });
    expect(
      launchFlagsFromArgv(
        ["/x/agent-yes", "--cli=claude", "--", "--model", "m-high", "hello", "world"],
        "claude",
        "hello world",
      ),
    ).toEqual({ wrapper: [], native: [], passthrough: [] });
  });
  it("preserves genuine flag values even when they equal the prompt", async () => {
    const { launchFlagsFromArgv } = await loadModule();
    expect(
      launchFlagsFromArgv(
        ["/x/agent-yes", "--cli=claude", "--model", "hello", "--prompt", "hello"],
        "claude",
        "hello",
      ),
    ).toEqual({ wrapper: [], native: ["--model", "hello"], passthrough: [] });
    expect(
      launchFlagsFromArgv(
        ["/x/agent-yes", "--cli=claude", "--model", "hello", "hello"],
        "claude",
        "hello",
      ),
    ).toEqual({ wrapper: [], native: ["--model", "hello"], passthrough: [] });
    expect(
      launchFlagsFromArgv(
        ["/x/agent-yes", "--cli=claude", "--idle-action", "hello", "hello"],
        "claude",
        "hello",
      ),
    ).toEqual({ wrapper: ["--idle-action", "hello"], native: [], passthrough: [] });
    expect(
      launchFlagsFromArgv(
        ["/x/agent-yes", "--cli=claude", "--", "--model", "hello", "hello"],
        "claude",
        "hello",
      ),
    ).toEqual({ wrapper: [], native: [], passthrough: [] });
    // After a positional CLI name, `-p` belongs to the wrapped CLI (e.g. codex --profile)
    // and MUST stay in passthrough so relaunch never parses it as wrapper `--prompt`.
    expect(
      launchFlagsFromArgv(
        ["/x/ay", "codex", "-p", "profile-a", "hello", "world"],
        "codex",
        "hello world",
      ),
    ).toEqual({ wrapper: [], native: ["-p", "profile-a"], passthrough: [] });
    expect(
      launchFlagsFromArgv(
        ["/x/ay", "-y", "codex", "-p", "profile-a", "hello", "world"],
        "codex",
        "hello world",
      ),
    ).toEqual({ wrapper: ["-y"], native: ["-p", "profile-a"], passthrough: [] });
    // Wrapper `-c` alias is stripped before the positional CLI, while native `-c` after it stays in passthrough.
    expect(launchFlagsFromArgv(["/x/ay", "-c", "claude"], "claude")).toEqual({
      wrapper: [],
      native: [],
      passthrough: [],
    });
    expect(launchFlagsFromArgv(["/x/ay", "codex", "-c", "model=x"], "codex")).toEqual({
      wrapper: [],
      native: ["-c", "model=x"],
      passthrough: [],
    });
  });
});

describe("subcommands.withoutResumeFlags", () => {
  it("drops --continue and --resume with its value, keeps everything else", async () => {
    const { withoutResumeFlags } = await loadModule();
    expect(
      withoutResumeFlags(
        ["--model", "m", "--continue", "--resume", "old-id", "--resume=other", "-y"],
        ["--continue"],
      ),
    ).toEqual(["--model", "m", "-y"]);
  });
  it("drops a short resume flag only when this CLI uses it", async () => {
    const { withoutResumeFlags } = await loadModule();
    // `-c key=value` is a config override for some CLIs: keep it by default.
    expect(withoutResumeFlags(["-c", "model=x"], ["--continue"])).toEqual(["-c", "model=x"]);
    expect(withoutResumeFlags(["-c", "--model", "m"], ["-c"], ["-c"])).toEqual(["--model", "m"]);
  });
});

describe("subcommands.buildRestartArgv", () => {
  it("round-trips fresh prompts with no native flags through the launch parser", async () => {
    const { buildRestartArgv } = await loadModule();
    const { parseCliArgs } = await import("./parseCliArgs.ts");
    for (const prompt of ["fix the bug", "--model"]) {
      const argv = buildRestartArgv(
        "claude",
        ["/x/agent-yes", "--cli=claude"],
        prompt,
        [prompt],
        [],
        {
          fresh: true,
        },
      );
      expect(argv).toEqual(
        prompt.startsWith("-")
          ? ["--cli=claude", `--prompt=${prompt}`]
          : ["--cli=claude", "--prompt", prompt],
      );
      const parsed = parseCliArgs(["node", "agent-yes", ...argv]);
      expect(parsed.prompt).toBe(prompt);
      expect(parsed.cliArgs).toEqual([]);
    }
  });
  it("places a native --resume after the positional CLI selector and round-trips through the parser", async () => {
    const { buildRestartArgv } = await loadModule();
    const { parseCliArgs } = await import("./parseCliArgs.ts");
    const argv = buildRestartArgv(
      "claude",
      ["/x/agent-yes", "claude", "--model", "m"],
      undefined,
      ["--continue", "--resume", "abc"],
      [],
    );
    // Wrapper flag first, the CLI selector, then the CLI's own flags.
    expect(argv).toEqual(["--continue", "claude", "--resume", "abc", "--model", "m"]);
    const parsed = parseCliArgs(["node", "agent-yes", ...argv]);
    expect(parsed.cli).toBe("claude");
    expect(parsed.cliArgs).toEqual(["--resume", "abc", "--model", "m"]);
    expect(parsed.prompt).toBeUndefined();
  });

  it("treats -r after the first native flag as Claude's resume, not --robust", async () => {
    const { buildRestartArgv, launchFlagsFromArgv } = await loadModule();
    const live = ["/x/agent-yes", "--cli=claude", "--model", "m", "-r", "session-id"];
    const flags = launchFlagsFromArgv(live, "claude", undefined);
    expect(flags.wrapper).toEqual([]);
    expect(flags.native).toEqual(["--model", "m", "-r", "session-id"]);
    // The restart strips the native resume flag and its value, and never emits --robust.
    expect(buildRestartArgv("claude", live, undefined, ["--continue"], [])).toEqual([
      "--continue",
      "claude",
      "--model",
      "m",
    ]);
    // Before any native flag the same `-r` is still the wrapper's --robust.
    expect(
      launchFlagsFromArgv(["/x/agent-yes", "--cli=claude", "-r"], "claude", undefined).wrapper,
    ).toEqual(["-r"]);
  });

  it("keeps values of Codex -c / -p on a stream launch (Claude's boolean list is Claude-only)", async () => {
    const { launchFlagsFromArgv } = await loadModule();
    expect(
      launchFlagsFromArgv(
        [
          "/x/agent-yes",
          "--cli=codex",
          "--stream",
          "--",
          "exec",
          "--json",
          "-c",
          "model=x",
          "-p",
          "profile",
        ],
        "codex",
        undefined,
        { stream: true },
      ).native,
    ).toEqual(["exec", "--json", "-c", "model=x", "-p", "profile"]);
    expect(
      launchFlagsFromArgv(
        ["/x/agent-yes", "codex", "exec", "--json", "-c", "model=x", "-p", "profile"],
        "codex",
      ).native,
    ).toEqual(["exec", "--json", "-c", "model=x", "-p", "profile"]);
  });

  it("restarts Codex app-server as itself, with no resume injected", async () => {
    const { buildRestartArgv } = await loadModule();
    const argv = buildRestartArgv(
      "codex",
      ["/x/agent-yes", "codex", "app-server", "--listen", "stdio://"],
      undefined,
      ["resume", "--last"],
      ["resume", "--last"],
    );
    expect(argv).toEqual(["--cli=codex", "app-server", "--listen", "stdio://"]);
    // A fresh restart of it carries no prompt either.
    expect(
      buildRestartArgv("codex", ["/x/agent-yes", "codex", "app-server"], "hi", ["hi"], [], {
        fresh: true,
      }),
    ).toEqual(["--cli=codex", "app-server"]);
  });

  it("restarts `exec review` as itself: kept native, never resumed", async () => {
    const { buildRestartArgv, launchFlagsFromArgv } = await loadModule();
    const live = ["/x/agent-yes", "codex", "exec", "review", "--uncommitted"];
    expect(launchFlagsFromArgv(live, "codex").native).toEqual(["exec", "review", "--uncommitted"]);
    // Parent options stay in front of `review`, wherever they were written.
    expect(
      launchFlagsFromArgv(["/x/agent-yes", "codex", "--model", "m", "exec", "review"], "codex")
        .native,
    ).toEqual(["--model", "m", "exec", "review"]);
    const withOpts = ["/x/agent-yes", "codex", "exec", "--json", "review", "--uncommitted"];
    expect(launchFlagsFromArgv(withOpts, "codex").native).toEqual([
      "exec",
      "--json",
      "review",
      "--uncommitted",
    ]);
    const expected = ["--cli=codex", "exec", "--json", "review", "--uncommitted"];
    expect(
      buildRestartArgv("codex", withOpts, undefined, ["resume", "--last"], ["resume", "--last"]),
    ).toEqual(expected);
    expect(
      buildRestartArgv("codex", live, undefined, ["resume", "--last"], ["resume", "--last"]),
    ).toEqual(["--cli=codex", "exec", "review", "--uncommitted"]);
    // A flag VALUE `review` is not the subcommand (it is resumed like any exec).
    expect(
      launchFlagsFromArgv(["/x/agent-yes", "codex", "exec", "--model", "review"], "codex").native,
    ).toEqual(["exec", "--model", "review"]);
    // A literal `review` after `exec --` is prompt text.
    expect(
      launchFlagsFromArgv(["/x/agent-yes", "codex", "exec", "--", "review"], "codex").native,
    ).toEqual(["exec"]);
    // Instructions that repeat the word do not add a second subcommand.
    expect(
      launchFlagsFromArgv(["/x/agent-yes", "codex", "exec", "review", "review", "it"], "codex")
        .native,
    ).toEqual(["exec", "review"]);
  });

  it("a fresh `exec review` restart keeps its explicit instructions and never resumes", async () => {
    const { buildRestartArgv } = await loadModule();
    const live = [
      "/x/agent-yes",
      "codex",
      "exec",
      "--json",
      "review",
      "--uncommitted",
      "be strict",
    ];
    expect(
      buildRestartArgv("codex", live, "be strict", ["be strict"], [], { fresh: true }),
    ).toEqual(["--cli=codex", "exec", "--json", "review", "--uncommitted", "be strict"]);
    // Dash-leading instructions are escaped; a plain restart carries none.
    expect(buildRestartArgv("codex", live, "-x", ["-x"], [], { fresh: true }).slice(-2)).toEqual([
      "--",
      "-x",
    ]);
    expect(
      buildRestartArgv("codex", live, "be strict", ["resume", "--last"], ["resume", "--last"]),
    ).toEqual(["--cli=codex", "exec", "--json", "review", "--uncommitted"]);
  });

  it("a fresh Codex restart with -p survives both launch parsers (yargs and clap)", async () => {
    const { buildRestartArgv } = await loadModule();
    const { parseCliArgs } = await import("./parseCliArgs.ts");
    const { buildRustArgs } = await import("./buildRustArgs.ts");
    const argv = buildRestartArgv(
      "codex",
      ["/x/ay", "codex", "-p", "profile-a", "-c", "k=v", "hello", "world"],
      "hello world",
      ["hello world"],
      [],
      { fresh: true },
    );
    expect(argv).toEqual([
      "--prompt=hello world",
      "codex",
      "--profile",
      "profile-a",
      "--config",
      "k=v",
    ]);
    // yargs: the prompt is exactly the replayed one and the profile stays native.
    const parsed = parseCliArgs(["node", "agent-yes", ...argv]);
    expect(parsed.prompt).toBe("hello world");
    expect(parsed.cliArgs).toEqual(["--profile", "profile-a", "--config", "k=v"]);
    // clap-bound handoff: the CLI selector is hoisted, every native flag stays in order.
    expect(buildRustArgs(["node", "agent-yes", ...argv], undefined, ["claude", "codex"])).toEqual([
      "--cli=codex",
      "--prompt=hello world",
      "--profile",
      "profile-a",
      "--config",
      "k=v",
    ]);
  });

  it("keeps Codex exec leading when global flags precede it", async () => {
    const { buildRestartArgv } = await loadModule();
    const argv = buildRestartArgv(
      "codex",
      ["/x/agent-yes", "--stream", "codex", "--model", "example", "exec", "--json"],
      undefined,
      ["resume", "--last"],
      ["resume", "--last"],
      { stream: true },
    );
    // Top-level options stay in front of `exec` (it does not accept them itself).
    expect(argv).toEqual([
      "--cli=codex",
      "--stream",
      "--model",
      "example",
      "exec",
      "--json",
      "resume",
      "--last",
    ]);
    // A boolean top-level flag (`--search`) never turns into an `exec` option.
    expect(
      buildRestartArgv(
        "codex",
        ["/x/agent-yes", "codex", "--search", "exec", "--json"],
        undefined,
        ["resume", "--last"],
        ["resume", "--last"],
        { stream: true },
      ),
    ).toEqual(["--cli=codex", "--search", "exec", "--json", "resume", "--last"]);
    expect(
      buildRestartArgv(
        "codex",
        ["/x/agent-yes", "codex", "--search", "app-server", "--listen", "stdio://"],
        undefined,
        ["resume", "--last"],
        [],
      ),
    ).toEqual(["--cli=codex", "--search", "app-server", "--listen", "stdio://"]);
    // `exec` after a prompt word is prompt text, not the subcommand.
    expect(
      buildRestartArgv(
        "codex",
        ["/x/agent-yes", "codex", "fix", "exec"],
        undefined,
        ["resume", "--last"],
        ["resume", "--last"],
      ),
    ).toEqual(["--cli=codex", "resume", "--last"]);
  });
  it("keeps -c / -p native once native flags start after --cli=<cli>", async () => {
    const { launchFlagsFromArgv } = await loadModule();
    const flags = launchFlagsFromArgv(
      ["/x/agent-yes", "--cli=codex", "--model", "example", "-c", "model_reasoning_effort=high"],
      "codex",
    );
    expect(flags.native).toEqual(["--model", "example", "-c", "model_reasoning_effort=high"]);
    expect(flags.wrapper).toEqual([]);
  });
  it("keeps escaped stream prompt text out of recovered native flags", async () => {
    const { launchFlagsFromArgv } = await loadModule();
    expect(
      launchFlagsFromArgv(
        ["/x/agent-yes", "--stream", "claude", "--", "explain", "--model", "example"],
        "claude",
      ).native,
    ).toEqual([]);
    expect(
      launchFlagsFromArgv(
        ["/x/agent-yes", "claude", "--", "--output-format", "stream-json"],
        "claude",
      ).native,
    ).toEqual([]);
    // The Rust handoff form still carries native flags after `--`.
    expect(
      launchFlagsFromArgv(
        ["/x/agent-yes", "--cli=claude", "--stream", "--", "--model", "m"],
        "claude",
      ).native,
    ).toEqual(["--model", "m"]);
  });
  it("strips Claude's --session-id <uuid> and --session-id=<uuid> on restart and --fresh", async () => {
    const { buildRestartArgv } = await loadModule();
    for (const live of [
      ["/x/agent-yes", "claude", "--session-id", "0000-old", "--model", "m"],
      ["/x/agent-yes", "claude", "--session-id=0000-old", "--model", "m"],
    ]) {
      const normal = buildRestartArgv("claude", live, undefined, ["--continue"], []);
      expect(normal.join(" ")).not.toContain("0000-old");
      expect(normal).not.toContain("--session-id");
      expect(normal).toContain("--model");
      const fresh = buildRestartArgv("claude", live, "p", ["do it"], [], { fresh: true });
      expect(fresh.join(" ")).not.toContain("0000-old");
      expect(fresh).not.toContain("--session-id");
    }
  });
  it("strips Claude's native -r <session-id> on restart and --fresh, never the wrapper's -r", async () => {
    const { buildRestartArgv } = await loadModule();
    const live = ["/x/agent-yes", "claude", "-r", "old-session-id", "--model", "m"];
    const normal = buildRestartArgv("claude", live, undefined, ["--continue"], []);
    expect(normal).not.toContain("old-session-id");
    expect(normal).not.toContain("-r");
    expect(normal).toContain("--model");
    const fresh = buildRestartArgv("claude", live, "p", ["do it"], [], { fresh: true });
    expect(fresh).not.toContain("old-session-id");
    expect(fresh).not.toContain("-r");
    // `-r=<id>` form too.
    expect(
      buildRestartArgv(
        "claude",
        ["/x/agent-yes", "claude", "-r=old-id"],
        undefined,
        ["--continue"],
        [],
      ),
    ).not.toContain("-r=old-id");
    // The wrapper's own -r (--robust), before the CLI name, is kept.
    const robust = buildRestartArgv(
      "claude",
      ["/x/agent-yes", "-r", "claude", "-r", "old-session-id"],
      undefined,
      ["--continue"],
      [],
    );
    expect(robust).toContain("-r");
    expect(robust).not.toContain("old-session-id");
  });
  it("does not replay a prompt as the value of a Claude boolean flag outside stream mode", async () => {
    const { buildRestartArgv } = await loadModule();
    const argv = buildRestartArgv(
      "claude",
      ["/x/agent-yes", "claude", "--dangerously-skip-permissions", "implement the change"],
      "implement the change",
      ["--continue"],
      [],
    );
    expect(argv).toContain("--dangerously-skip-permissions");
    expect(argv).not.toContain("implement the change");
  });
  it("spells out -p / -c among the top-level options kept before exec / app-server", async () => {
    const { buildRestartArgv } = await loadModule();
    const resume = ["resume", "--last"];
    expect(
      buildRestartArgv(
        "codex",
        ["/x/agent-yes", "codex", "-p", "prof", "-c", "k=v", "exec", "--json"],
        undefined,
        resume,
        resume,
        { stream: true },
      ),
    ).toEqual(["--cli=codex", "--profile", "prof", "--config", "k=v", "exec", "--json", ...resume]);
    expect(
      buildRestartArgv(
        "codex",
        ["/x/agent-yes", "codex", "-p", "prof", "app-server"],
        undefined,
        resume,
        [],
      ),
    ).toEqual(["--cli=codex", "--profile", "prof", "app-server"]);
    expect(
      buildRestartArgv(
        "codex",
        ["/x/agent-yes", "codex", "-c", "k=v", "exec", "review", "--uncommitted"],
        undefined,
        resume,
        [],
      ),
    ).toEqual(["--cli=codex", "--config", "k=v", "exec", "review", "--uncommitted"]);
  });

  it("keeps exec's own options in front of resume, which takes none of them", async () => {
    const { buildRestartArgv } = await loadModule();
    const argv = buildRestartArgv(
      "codex",
      ["/x/agent-yes", "codex", "exec", "--sandbox", "workspace-write", "--json"],
      undefined,
      ["resume", "--last"],
      ["resume", "--last"],
      { stream: true },
    );
    expect(argv).toEqual([
      "--cli=codex",
      "exec",
      "--sandbox",
      "workspace-write",
      "--json",
      "resume",
      "--last",
    ]);
  });
  it("keeps Codex exec (and its --json protocol) ahead of the resume subcommand", async () => {
    const { buildRestartArgv } = await loadModule();
    const argv = buildRestartArgv(
      "codex",
      ["/x/agent-yes", "codex", "exec", "--json", "--model", "m"],
      undefined,
      ["resume", "--last"],
      ["resume", "--last"],
      { stream: true },
    );
    expect(argv).toEqual(["--cli=codex", "exec", "--json", "--model", "m", "resume", "--last"]);
    // Restarting the relaunched agent again is a fixed point (no duplicated resume flags).
    expect(
      buildRestartArgv(
        "codex",
        ["/x/agent-yes", ...argv],
        undefined,
        ["resume", "--last"],
        ["resume", "--last"],
        { stream: true },
      ),
    ).toEqual(argv);
  });
  it('does not replay a Codex prompt as the value of a boolean flag (exec --json "...")', async () => {
    const { buildRestartArgv } = await loadModule();
    const argv = buildRestartArgv(
      "codex",
      ["/x/agent-yes", "codex", "exec", "--json", "review the changes"],
      "review the changes",
      ["resume", "--last"],
      ["resume", "--last"],
      { stream: true },
    );
    expect(argv).toEqual(["--cli=codex", "exec", "--json", "resume", "--last"]);
    expect(argv).not.toContain("review the changes");
  });
  it("keeps a literal Codex prompt `resume` / `exec` after -- on a fresh restart", async () => {
    const { buildRestartArgv } = await loadModule();
    for (const word of ["resume", "exec"]) {
      const argv = buildRestartArgv(
        "codex",
        ["/x/agent-yes", "--cli=codex", "--", word],
        word,
        [word],
        [],
        { fresh: true },
      );
      expect(argv).toEqual(["--cli=codex", "--prompt", word]);
    }
  });
  it("restores the model flag and drops the prompt", async () => {
    const { buildRestartArgv } = await loadModule();
    expect(
      buildRestartArgv(
        "alpha",
        ["/x/agent-yes", "--cli=alpha", "--model", "m-low", "--", "do the thing"],
        "do the thing",
        ["--continue"],
        ["--continue"],
      ),
    ).toEqual(["--continue", "alpha", "--model", "m-low"]);
  });
  it("does not repeat --continue for an agent that was itself restarted", async () => {
    const { buildRestartArgv } = await loadModule();
    expect(
      buildRestartArgv(
        "alpha",
        ["/x/agent-yes", "--cli=alpha", "--model", "m", "--continue"],
        undefined,
        ["--continue"],
        ["--continue"],
      ),
    ).toEqual(["--continue", "alpha", "--model", "m"]);
  });
  it("drops args after -- (prompt text) and replaces an old printed resume id", async () => {
    const { buildRestartArgv } = await loadModule();
    expect(
      buildRestartArgv(
        "alpha",
        ["/x/agent-yes", "--cli=alpha", "--", "--settings", "{}", "--resume", "old"],
        undefined,
        ["--resume", "new"],
      ),
    ).toEqual(["--cli=alpha", "--resume", "new"]);
  });
  it("falls back to the bare resume when the live argv is unreadable", async () => {
    const { buildRestartArgv } = await loadModule();
    expect(buildRestartArgv("alpha", null, "p", ["--continue"])).toEqual([
      "--cli=alpha",
      "--continue",
    ]);
  });
  it("rebuilds explicit/inline/short prompt and multiword launches cleanly on resume", async () => {
    const { buildRestartArgv } = await loadModule();
    for (const argv of [
      ["/x/agent-yes", "--cli=claude", "--prompt", "hello"],
      ["/x/agent-yes", "--cli=claude", "-p", "hello"],
      ["/x/agent-yes", "--cli=claude", "--prompt=hello"],
      ["/x/agent-yes", "--cli=claude", "-p=hello"],
    ]) {
      expect(buildRestartArgv("claude", argv, "hello", ["--continue"], ["--continue"])).toEqual([
        "--cli=claude",
        "--continue",
      ]);
    }
    expect(
      buildRestartArgv(
        "claude",
        ["/x/agent-yes", "--cli=claude", "hello", "world"],
        "hello world",
        ["--continue"],
        ["--continue"],
      ),
    ).toEqual(["--cli=claude", "--continue"]);
    expect(
      buildRestartArgv(
        "claude",
        ["/x/agent-yes", "--cli=claude", "--", "hello", "world"],
        "hello world",
        ["--continue"],
        ["--continue"],
      ),
    ).toEqual(["--cli=claude", "--continue"]);
    expect(
      buildRestartArgv(
        "claude",
        ["/x/agent-yes", "--cli=claude", "--model", "hello", "--prompt", "hello"],
        "hello",
        ["--continue"],
        ["--continue"],
      ),
    ).toEqual(["--continue", "claude", "--model", "hello"]);
  });
  it("replays the prompt once without duplicating explicit or positional prompts on --fresh", async () => {
    const { buildRestartArgv } = await loadModule();
    expect(
      buildRestartArgv(
        "claude",
        ["/x/agent-yes", "--cli=claude", "--model", "m-low", "--prompt", "hello world"],
        "hello world",
        ["hello world"],
        ["--continue"],
        { fresh: true },
      ),
    ).toEqual(["--prompt=hello world", "claude", "--model", "m-low"]);
    expect(
      buildRestartArgv(
        "claude",
        ["/x/agent-yes", "--cli=claude", "-y", "--prompt=hello"],
        "hello",
        ["hello"],
        ["--continue"],
        { fresh: true },
      ),
    ).toEqual(["--cli=claude", "--prompt", "hello", "-y"]);
    expect(
      buildRestartArgv(
        "claude",
        ["/x/agent-yes", "--cli=claude", "--", "--settings", "{}", "hello", "world"],
        "hello world",
        ["hello world"],
        ["--continue"],
        { fresh: true },
      ),
    ).toEqual(["--cli=claude", "--prompt", "hello world"]);
    expect(
      buildRestartArgv(
        "claude",
        ["/x/agent-yes", "--cli=claude", "--model", "m-low", "--prompt", "-dash prompt"],
        "-dash prompt",
        ["-dash prompt"],
        ["--continue"],
        { fresh: true },
      ),
    ).toEqual(["--prompt=-dash prompt", "claude", "--model", "m-low"]);
  });
  it("keeps native flags across two successive Codex restarts", async () => {
    const { buildRestartArgv } = await loadModule();
    const resume = ["resume", "--last"];
    const first = buildRestartArgv(
      "codex",
      ["/x/ay", "-y", "codex", "-p", "profile-a", "hi"],
      "hi",
      resume,
      resume,
    );
    expect(first).toEqual(["--cli=codex", "-y", "resume", "--last", "-p", "profile-a"]);
    const second = buildRestartArgv("codex", ["/x/agent-yes", ...first], "hi", resume, resume);
    expect(second).toEqual(first);
  });
  it("does not treat the fresh prompt as resume flags or as a dash prompt source", async () => {
    const { buildRestartArgv } = await loadModule();
    expect(
      buildRestartArgv(
        "claude",
        ["/x/ay", "claude", "--model", "example", "--", "--model"],
        "--model",
        ["--model"],
        ["--continue"],
        { fresh: true },
      ),
    ).toEqual(["--prompt=--model", "claude", "--model", "example"]);
    // prompt assembled from --prompt plus post-`--` text: all of it is replayed once
    expect(
      buildRestartArgv(
        "claude",
        ["/x/ay", "--prompt", "explain", "claude", "--", "--model", "example"],
        "explain --model example",
        ["--continue"],
        ["--continue"],
      ),
    ).toEqual(["--cli=claude", "--continue"]);
  });
  it("keeps --stream native flags after the --cli handoff `--` and boolean flags do not eat the prompt", async () => {
    const { buildRestartArgv } = await loadModule();
    // Positional CLI: everything after `--` is literal prompt text, not native flags.
    expect(
      buildRestartArgv(
        "claude",
        ["/x/ay", "--stream", "claude", "--", "--model", "model-a"],
        undefined,
        ["--continue"],
        ["--continue"],
      ),
    ).toEqual(["--cli=claude", "--stream", "--continue"]);
    // `--cli=<cli> … -- <native>` handoff: flags after `--` are native.
    expect(
      buildRestartArgv(
        "claude",
        ["/x/ay", "--cli=claude", "--stream", "--", "--model", "model-a"],
        undefined,
        ["--continue"],
        ["--continue"],
      ),
    ).toEqual(["--stream", "--continue", "claude", "--model", "model-a"]);
    const verbose = ["/x/ay", "--stream", "claude", "--verbose", "run the task"];
    expect(
      buildRestartArgv("claude", verbose, "run the task", ["--continue"], ["--continue"]),
    ).toEqual(["--stream", "--continue", "claude", "--verbose"]);
    expect(
      buildRestartArgv("claude", verbose, "run the task", ["run the task"], ["--continue"], {
        fresh: true,
      }),
    ).toEqual(["--prompt=run the task", "--stream", "claude", "--verbose"]);
  });
  it("keeps native args after -- on implicit stream-json and recorded stream launches", async () => {
    const { buildRestartArgv } = await loadModule();
    const argv = [
      "/x/agent-yes",
      "--cli=claude",
      "--",
      "--output-format",
      "stream-json",
      "--verbose",
    ];
    expect(buildRestartArgv("claude", argv, undefined, ["--continue"], ["--continue"])).toEqual([
      "--continue",
      "claude",
      "--output-format",
      "stream-json",
      "--verbose",
    ]);
    expect(
      buildRestartArgv(
        "claude",
        ["/x/agent-yes", "--cli=claude", "--", "--model", "model-a"],
        undefined,
        ["--continue"],
        ["--continue"],
        { stream: true },
      ),
    ).toEqual(["--continue", "claude", "--model", "model-a"]);
  });
  it("keeps Codex resume in cliArgsForSpawn and native -c config across restarts", async () => {
    const { buildRestartArgv } = await loadModule();
    const { parseCliArgs } = await import("./parseCliArgs.ts");
    const resume = ["resume", "--last"];
    const first = buildRestartArgv(
      "codex",
      ["/x/ay", "codex", "-p", "profile-a", "-c", "foo=bar"],
      undefined,
      resume,
      resume,
    );
    expect(first).toEqual(["--cli=codex", "resume", "--last", "-p", "profile-a", "-c", "foo=bar"]);
    const parsed = parseCliArgs(["bun", "agent-yes", ...first], undefined, { quiet: true });
    expect(parsed.cliArgs).toEqual(["resume", "--last", "-p", "profile-a", "-c", "foo=bar"]);
    expect(
      buildRestartArgv("codex", ["/x/agent-yes", ...first], undefined, resume, resume),
    ).toEqual(first);
  });
  it("strips Claude native -c but keeps CLI-bound launcher flags as native", async () => {
    const { buildRestartArgv } = await loadModule();
    expect(
      buildRestartArgv("claude", ["/x/ay", "claude", "-c", "--model", "m"], undefined, [
        "--continue",
      ]),
    ).toEqual(["--continue", "claude", "--model", "m"]);
    expect(
      buildRestartArgv("claude", ["/x/cy", "--model", "m", "--", "hello"], "hello", ["--continue"]),
    ).toEqual(["--continue", "claude", "--model", "m"]);
  });
  it("keeps explicit boolean values and forwards recovered model flags natively", async () => {
    const { buildRestartArgv } = await loadModule();
    const { parseCliArgs } = await import("./parseCliArgs.ts");
    const parse = (a: string[]) =>
      parseCliArgs(["bun", "agent-yes", ...a], undefined, { quiet: true });
    const yes = buildRestartArgv(
      "claude",
      ["/x/ay", "--yes", "false", "claude"],
      undefined,
      ["--continue"],
      ["--continue"],
    );
    expect(yes).toEqual(["--cli=claude", "--yes", "false", "--continue"]);
    expect(parse(yes).skipPermissions).toBe(false);
    const model = buildRestartArgv(
      "claude",
      ["agent-yes", "--cli=claude", "--model", "m"],
      undefined,
      ["--continue"],
      ["--continue"],
    );
    const parsed = parse(model);
    expect(parsed.cliArgs).toEqual(["--model", "m"]);
    expect(parsed.prompt).toBeUndefined();
    expect(parsed.resume).toBe(true);
  });
  it("strips wrapper -c on both normal and --fresh restarts", async () => {
    const { buildRestartArgv } = await loadModule();
    expect(
      buildRestartArgv(
        "claude",
        ["/x/ay", "-c", "claude"],
        undefined,
        ["--continue"],
        ["--continue"],
      ),
    ).toEqual(["--cli=claude", "--continue"]);
    expect(
      buildRestartArgv("claude", ["/x/ay", "-c", "claude"], "hello", ["hello"], ["--continue"], {
        fresh: true,
      }),
    ).toEqual(["--cli=claude", "--prompt", "hello"]);
  });
  it("keeps native CLI flags after positional CLI in passthrough and preserves Codex resume --last", async () => {
    const { buildRestartArgv } = await loadModule();
    expect(
      buildRestartArgv(
        "codex",
        ["/x/ay", "codex", "-p", "profile-a", "hello", "world"],
        "hello world",
        ["resume", "--last"],
        ["resume", "--last"],
      ),
    ).toEqual(["--cli=codex", "resume", "--last", "-p", "profile-a"]);
    expect(
      buildRestartArgv(
        "codex",
        ["/x/ay", "-y", "codex", "-p", "profile-a", "hello", "world"],
        "hello world",
        ["resume", "--last"],
        ["resume", "--last"],
      ),
    ).toEqual(["--cli=codex", "-y", "resume", "--last", "-p", "profile-a"]);
    expect(
      buildRestartArgv(
        "codex",
        ["/x/ay", "-y", "codex", "-p", "profile-a", "hello", "world"],
        "hello world",
        ["hello world"],
        ["resume", "--last"],
        { fresh: true },
      ),
    ).toEqual(["--prompt=hello world", "-y", "codex", "--profile", "profile-a"]);
  });
});

describe("subcommands.buildRestartArgv through the launch parser", () => {
  it("round-trips native flags and Codex resume --last via parseCliArgs", async () => {
    const { buildRestartArgv } = await loadModule();
    const { parseCliArgs } = await import("./parseCliArgs.ts");
    const parse = (a: string[]) =>
      parseCliArgs(["bun", "agent-yes", ...a], undefined, { quiet: true });
    const claude = parse(
      buildRestartArgv("claude", ["/x/ay", "claude", "--model", "m-1"], undefined, ["--continue"]),
    );
    expect(claude.cli).toBe("claude");
    expect(claude.resume).toBe(true);
    expect(claude.cliArgs).toEqual(["--model", "m-1"]);
    expect(claude.prompt).toBeUndefined();
    const fresh = parse(
      buildRestartArgv(
        "claude",
        ["/x/ay", "-y", "claude", "--model", "m-1", "hi"],
        "hi",
        ["hi"],
        ["--continue"],
        { fresh: true },
      ),
    );
    expect(fresh.cliArgs).toEqual(["--model", "m-1"]);
    expect(fresh.prompt).toBe("hi");
    expect(fresh.resume).toBe(false);
    const codex = parse(
      buildRestartArgv(
        "codex",
        ["/x/ay", "codex", "-p", "profile-a", "hello"],
        "hello",
        ["resume", "--last"],
        ["resume", "--last"],
      ),
    );
    expect(codex.cli).toBe("codex");
    expect(codex.cliArgs).toEqual(expect.arrayContaining(["-p", "profile-a"]));
    expect(codex.prompt).toBeUndefined();
  });
});

describe("subcommands.restartEnv", () => {
  it("relaunches with the agent's own environment, not the caller's", async () => {
    const { restartEnv } = await loadModule();
    const env = restartEnv(
      { PATH: "/shim:/usr/bin", MODEL_BASE_URL: "http://127.0.0.1:1111" },
      { PATH: "/usr/bin", CALLER_SESSION_ID: "s-1" },
      "id-1",
    );
    expect(env).toEqual({
      PATH: "/shim:/usr/bin",
      MODEL_BASE_URL: "http://127.0.0.1:1111",
      AGENT_YES_AGENT_ID: "id-1",
    });
  });
  it("falls back to the caller's environment when the agent's is unreadable", async () => {
    const { restartEnv } = await loadModule();
    expect(restartEnv(null, { PATH: "/usr/bin" }, undefined)).toEqual({ PATH: "/usr/bin" });
  });
  it("parses a NUL-separated environ blob", async () => {
    const { parseEnviron } = await loadModule();
    expect(parseEnviron("A=1\0B=x=y\0\0NOEQ\0")).toEqual({ A: "1", B: "x=y" });
  });
});

describe("subcommands.resolveResumeArgs", () => {
  it("replays the original prompt when --fresh", async () => {
    const { resolveResumeArgs } = await loadModule();
    expect(
      resolveResumeArgs({ restoreArgs: ["--continue"] }, "irrelevant log", {
        fresh: true,
        prompt: "do the thing",
      }),
    ).toEqual({
      args: ["do the thing"],
      strategy: "fresh (replay original prompt)",
      kind: "fresh",
    });
  });

  it("--fresh with no prompt yields no args", async () => {
    const { resolveResumeArgs } = await loadModule();
    expect(resolveResumeArgs(undefined, "", { fresh: true })).toEqual({
      args: [],
      strategy: "fresh (no prompt)",
      kind: "fresh",
    });
  });

  it("scrapes a printed resume command (capture group 1, whitespace-split)", async () => {
    const { resolveResumeArgs } = await loadModule();
    const conf = { resumeCommand: /To resume run: agent (.+)/ };
    const log = "...\nTo resume run: agent --resume abc-123\n> ";
    expect(resolveResumeArgs(conf, log, { fresh: false })).toEqual({
      args: ["--resume", "abc-123"],
      strategy: "printed resume command: --resume abc-123",
      kind: "printed",
    });
  });

  it("ignores a stray global flag on resumeCommand and still captures", async () => {
    const { resolveResumeArgs } = await loadModule();
    const conf = { resumeCommand: /resume=(\S+)/g };
    expect(resolveResumeArgs(conf, "session resume=zzz here", { fresh: false }).args).toEqual([
      "zzz",
    ]);
  });

  it("falls back to restoreArgs when resumeCommand is absent or unmatched", async () => {
    const { resolveResumeArgs } = await loadModule();
    expect(
      resolveResumeArgs({ restoreArgs: ["--continue"] }, "no resume hint here", { fresh: false }),
    ).toEqual({ args: ["--continue"], strategy: "restoreArgs (--continue)", kind: "restore" });
    // resumeCommand present but no match in the log → still falls back.
    expect(
      resolveResumeArgs(
        { resumeCommand: /resume (\S+)/, restoreArgs: ["resume", "--last"] },
        "nothing matches",
        { fresh: false },
      ).args,
    ).toEqual(["resume", "--last"]);
  });

  it("falls back to --continue when neither resumeCommand nor restoreArgs exist", async () => {
    const { resolveResumeArgs } = await loadModule();
    expect(resolveResumeArgs(undefined, "", { fresh: false })).toEqual({
      args: ["--continue"],
      strategy: "--continue (fallback)",
      kind: "restore",
    });
  });
});

// A human terminal whose AGENT_YES_PID names a row that is no agent (a row
// recovered from a log file, cli "unknown", or a shell lane) must send PLAIN:
// wrapping it gave the receiver a reply route, and the receiving agent then
// answered with `ay send` instead of in its own session.
describe("subcommands sender attribution: only real agents are senders", () => {
  const envKey = "AGENT_YES_PID";
  let savedEnv: string | undefined;
  beforeEach(() => {
    savedEnv = process.env[envKey];
  });
  afterEach(() => {
    if (savedEnv === undefined) delete process.env[envKey];
    else process.env[envKey] = savedEnv;
  });

  const register = async (cli: string, pid: number, wrapper?: number) => {
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    await appendGlobalPid({
      pid,
      cli,
      prompt: null,
      cwd: "/repo/alpha",
      log_file: null,
      fifo_file: null,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
      ...(wrapper ? { wrapper_pid: wrapper } : {}),
      agent_id: "ab12cd34ef56",
    });
  };

  it.each(["unknown", "zsh"])("adds no envelope when the sender row's cli is %s", async (cli) => {
    await register(cli, 777001);
    process.env[envKey] = "777001";
    const { envelopeCostFor } = await loadModule();
    expect(await envelopeCostFor("Remember the code word ZEBRA42.", false)).toBe(0);
  });

  it("still wraps a message from a real agent", async () => {
    await register("claude", 777003, 777002);
    process.env[envKey] = "777002";
    const { envelopeCostFor } = await loadModule();
    expect(await envelopeCostFor("hello", false)).toBeGreaterThan(0);
  });
});

// Nobody types what a script sends, or `ssh box 'ay send …'`. Its text used to
// arrive plain, so the receiving agent took it for its own user's words.
describe("subcommands sender attribution: a send that nobody types", () => {
  const NAME = /shell [\w.-]+@[\w.-]+:[^"]*#\d+/.source;
  const wrapped = (body: string, attribution = "UNVERIFIED-SENDER") =>
    new RegExp(
      `^<ay-msg-([0-9a-f]{8}) from="${NAME}" t="[^"]+" reply='' attribution="${attribution}">${body}</ay-msg-\\1>$`,
    );

  beforeEach(() => {
    terminal.present = false;
    vi.stubEnv("AGENT_YES_PID", undefined);
    vi.stubEnv("SSH_CONNECTION", undefined);
  });
  afterEach(() => {
    terminal.present = true;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  /** What the target reads after `ay send <pid> …args`, without paste marks and
   * Enter; null where there is no mkfifo. */
  async function delivered(args: string[], cli = "claude"): Promise<string | null> {
    const fifo = await liveFifo(process.pid);
    if (!fifo) return null;
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    await appendGlobalPid({
      pid: process.pid,
      cli,
      prompt: null,
      cwd: testHome, // its mailbox, too
      log_file: null,
      fifo_file: fifo,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
    });
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const target = String(process.pid);
    await runSubcommand(["bun", "cli.js", "send", target, ...args, "--force", "--no-wait"]);
    vi.restoreAllMocks();
    const { readSync } = await import("fs");
    const buf = Buffer.alloc(8192);
    const text = buf.subarray(0, readSync(heldFifoFds.at(-1)!, buf)).toString();
    return text.replace(PASTE_START, "").replace(PASTE_END, "").replace(/\r$/, "");
  }

  it("is wrapped, with no reply route, and marked as unverified", async () => {
    const text = await delivered(["hello"]);
    if (text === null) return;
    expect(text).toMatch(wrapped("hello"));
    const { envelopeCostFor } = await loadModule();
    expect(await envelopeCostFor("hello", false)).toBe(text.length - "hello".length);
    const { readMailbox } = await import("./messageLog.ts");
    const [row] = await readMailbox(testHome, "inbox");
    expect(row).toMatchObject({
      from: null,
      from_via: "unattended",
      origin: "shell",
      wrapped: true,
      body: "hello",
    });
  });

  it("says when it came over ssh, without the address", async () => {
    vi.stubEnv("SSH_CONNECTION", "192.0.2.1 50000 192.0.2.2 22");
    const text = await delivered(["hello"]);
    if (text === null) return;
    expect(text).toMatch(wrapped("hello", "UNVERIFIED-SENDER via ssh"));
    expect(text).not.toContain("192.0.2");
  });

  it("stays plain when a person has a terminal", async () => {
    terminal.present = true;
    expect(["hello", null]).toContain(await delivered(["hello"]));
  });

  it.each([
    ["a slash command", ["/compact"], "/compact"],
    ["--raw", ["hello", "--raw"], "hello"],
    ["a reminder the user scheduled", ["hello", "--user-text"], "hello"],
  ])("stays plain for %s", async (_what, args, expected) => {
    expect([expected, null]).toContain(await delivered(args));
  });

  it("types only the text itself into a shell", async () => {
    expect(["make test", null]).toContain(await delivered(["make test", "--raw-keys"], "bash"));
  });

  it("leaves the envelope of a real agent as it was", async () => {
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    await appendGlobalPid({
      pid: 777003,
      cli: "claude",
      prompt: null,
      cwd: "/repo/alpha",
      log_file: null,
      fifo_file: null,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
      wrapper_pid: process.ppid,
      agent_id: "ab12cd34ef56",
    });
    vi.stubEnv("AGENT_YES_PID", String(process.ppid));
    const text = await delivered(["hello"]);
    if (text === null) return;
    expect(text).toMatch(/^<ay-msg-[0-9a-f]{8} from="claude [^"]*#777003" /);
    expect(text).toContain(`reply='ay send ab12cd34ef56 "..."'>hello<`);
    expect(text).not.toContain("attribution");
  });
});

describe("subcommands.cmdWhoami", () => {
  const envKey = "AGENT_YES_PID";
  let savedEnv: string | undefined;

  beforeEach(() => {
    savedEnv = process.env[envKey];
    delete process.env[envKey];
  });
  afterEach(() => {
    if (savedEnv === undefined) delete process.env[envKey];
    else process.env[envKey] = savedEnv;
  });

  it("outside an agent (no AGENT_YES_PID) exits 1 with a human-shell hint", async () => {
    const { runSubcommand } = await loadModule();
    const stderr: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (s: any) => {
      stderr.push(String(s));
      return true;
    };
    try {
      const code = await runSubcommand(["bun", "cli.js", "whoami"]);
      expect(code).toBe(1);
      expect(stderr.join("")).toMatch(/AGENT_YES_PID is unset/);
    } finally {
      process.stderr.write = orig;
    }
  });

  it("a set-but-unregistered AGENT_YES_PID reports 'unregistered' in --json and exits 1", async () => {
    const { runSubcommand } = await loadModule();
    process.env[envKey] = "999999";
    const stdout: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (s: any) => {
      stdout.push(String(s));
      return true;
    };
    try {
      const code = await runSubcommand(["bun", "cli.js", "whoami", "--json"]);
      expect(code).toBe(1);
    } finally {
      process.stdout.write = orig;
    }
    expect(JSON.parse(stdout.join(""))).toEqual({ agent: null, reason: "unregistered" });
  });

  it("resolves the caller via wrapper_pid and prints identity + reply address", async () => {
    const mod = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    await appendGlobalPid({
      pid: process.pid, // alive, so live-state derivation doesn't read it as exited
      cli: "claude",
      prompt: "whoami test",
      cwd: "/repo/alpha",
      log_file: null,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
      wrapper_pid: 424242,
      parent_pid: null,
      agent_id: "aaaa0000bbbb",
    });
    process.env[envKey] = "424242";

    const stdout: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (s: any) => {
      stdout.push(String(s));
      return true;
    };
    try {
      const code = await mod.runSubcommand(["bun", "cli.js", "whoami", "--json"]);
      expect(code).toBe(0);
    } finally {
      process.stdout.write = orig;
    }
    const parsed = JSON.parse(stdout.join(""));
    expect(parsed).toMatchObject({
      pid: process.pid,
      cli: "claude",
      cwd: "/repo/alpha",
      agent_id: "aaaa0000bbbb",
      wrapper_pid: 424242,
      reply: "ay send aaaa0000bbbb",
    });
    expect(typeof parsed.state).toBe("string");

    // Human-readable form carries the traceable envelope template.
    const stdout2: string[] = [];
    (process.stdout as any).write = (s: any) => {
      stdout2.push(String(s));
      return true;
    };
    try {
      const code = await mod.runSubcommand(["bun", "cli.js", "whoami"]);
      expect(code).toBe(0);
    } finally {
      process.stdout.write = orig;
    }
    const text = stdout2.join("");
    expect(text).toMatch(/agent {5}claude #\d+ {2}\(agent_id aaaa0000bbbb\)/);
    expect(text).toMatch(/reply {5}ay send aaaa0000bbbb/);
    expect(text).toMatch(
      /<ay-msg-00000000 from="claude [A-Za-z0-9._-]+@[A-Za-z0-9._-]+:\/repo\/alpha#\d+" t="\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z" reply='ay send aaaa0000bbbb "\.\.\."'>/,
    );
  });
});

describe("subcommands.cmdSend double-envelope warning", () => {
  const itUnix = process.platform === "linux" || process.platform === "darwin";

  it.skipIf(!itUnix)(
    "warns when an agent sender's body is already <ay-msg …>-wrapped (still delivers, still wraps)",
    async () => {
      const { runSubcommand } = await loadModule();
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      const { spawnSync } = await import("child_process");
      const tmp = await mkdtemp(path.join(tmpdir(), "ay-fifo-"));
      try {
        const fifo = path.join(tmp, "warn.fifo");
        if (spawnSync("mkfifo", [fifo]).status !== 0) return;
        const fs = await import("fs");
        const rdwrFd = fs.openSync(fifo, fs.constants.O_RDWR);
        // Target agent (owns the fifo) …
        await appendGlobalPid({
          pid: process.pid,
          cli: "claude",
          prompt: null,
          cwd: "/repo/alpha",
          log_file: null,
          fifo_file: fifo,
          status: "active",
          exit_code: null,
          exit_reason: null,
          started_at: Date.now(),
        });
        // … and a registered SENDER so cmdSend resolves an agent context and
        // engages the auto-envelope path the warning guards.
        await appendGlobalPid({
          pid: 900001,
          cli: "claude",
          prompt: null,
          cwd: "/repo/beta",
          log_file: null,
          status: "active",
          exit_code: null,
          exit_reason: null,
          started_at: Date.now(),
          // A wrapper that is a REAL ancestor of this test process. Two reasons it
          // is `ppid` and not `pid`: a pid that never existed cannot be
          // corroborated by the process tree, so the envelope would carry an
          // UNCORROBORATED marker and this fixture would stop testing the shape it
          // is named for; and the ancestry walk deliberately starts at the parent,
          // because a bare `ay send` is not its own sender. In production the
          // wrapper really is an ancestor — measured 26/26 on the live fleet — so
          // this is the production shape, not a workaround.
          wrapper_pid: process.ppid,
          agent_id: "cccc0000dddd",
        });
        const savedAyPid = process.env.AGENT_YES_PID;
        process.env.AGENT_YES_PID = String(process.ppid);
        const stderr: string[] = [];
        const origErr = process.stderr.write.bind(process.stderr);
        (process.stderr as any).write = (s: any) => (stderr.push(String(s)), true);
        const origOut = process.stdout.write.bind(process.stdout);
        (process.stdout as any).write = () => true;
        try {
          const code = await runSubcommand([
            "bun",
            "cli.js",
            "send",
            String(process.pid),
            '<ay-msg deadbeef from claude #900001 @ /repo/beta — reply: ay send 900001 "...">hi</ay-msg deadbeef>',
            "--force",
          ]);
          expect(code).toBe(5); // This FIFO fixture has no destination log: UNCONFIRMED.
          expect(stderr.join("")).toMatch(/DOUBLE wrapper/);
        } finally {
          process.stderr.write = origErr;
          process.stdout.write = origOut;
          if (savedAyPid === undefined) delete process.env.AGENT_YES_PID;
          else process.env.AGENT_YES_PID = savedAyPid;
        }
        // Delivered bytes carry BOTH envelopes — transport stamp outermost.
        const buf = Buffer.alloc(8192);
        const n = fs.readSync(rdwrFd, buf, 0, buf.length, null);
        const received = buf.subarray(0, n).toString();
        expect(received.startsWith(PASTE_START)).toBe(true);
        expect(received).toMatch(
          /<ay-msg-[0-9a-f]{8} from="claude [A-Za-z0-9._-]+@[A-Za-z0-9._-]+:\/repo\/beta#900001" /,
        );
        expect(received).toContain("&lt;ay-msg deadbeef");
        fs.closeSync(rdwrFd);
      } finally {
        await rm(tmp, { recursive: true, force: true }).catch(() => null);
      }
    },
  );

  it.skipIf(!itUnix)("plain agent-sender bodies do not trigger the warning", async () => {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const { spawnSync } = await import("child_process");
    const tmp = await mkdtemp(path.join(tmpdir(), "ay-fifo-"));
    try {
      const fifo = path.join(tmp, "plain.fifo");
      if (spawnSync("mkfifo", [fifo]).status !== 0) return;
      const fs = await import("fs");
      const rdwrFd = fs.openSync(fifo, fs.constants.O_RDWR);
      await appendGlobalPid({
        pid: process.pid,
        cli: "claude",
        prompt: null,
        cwd: "/repo/alpha",
        log_file: null,
        fifo_file: fifo,
        status: "active",
        exit_code: null,
        exit_reason: null,
        started_at: Date.now(),
      });
      await appendGlobalPid({
        pid: 900001,
        cli: "claude",
        prompt: null,
        cwd: "/repo/beta",
        log_file: null,
        status: "active",
        exit_code: null,
        exit_reason: null,
        started_at: Date.now(),
        // A wrapper that is a REAL ancestor of this test process. Two reasons it
        // is `ppid` and not `pid`: a pid that never existed cannot be
        // corroborated by the process tree, so the envelope would carry an
        // UNCORROBORATED marker and this fixture would stop testing the shape it
        // is named for; and the ancestry walk deliberately starts at the parent,
        // because a bare `ay send` is not its own sender. In production the
        // wrapper really is an ancestor — measured 26/26 on the live fleet — so
        // this is the production shape, not a workaround.
        wrapper_pid: process.ppid,
        agent_id: "cccc0000dddd",
      });
      const savedAyPid = process.env.AGENT_YES_PID;
      process.env.AGENT_YES_PID = String(process.ppid);
      const stderr: string[] = [];
      const origErr = process.stderr.write.bind(process.stderr);
      (process.stderr as any).write = (s: any) => (stderr.push(String(s)), true);
      const origOut = process.stdout.write.bind(process.stdout);
      (process.stdout as any).write = () => true;
      try {
        const code = await runSubcommand([
          "bun",
          "cli.js",
          "send",
          String(process.pid),
          "plain body, quoting <ay-msg deadbeef …> mid-text is fine",
          "--force",
        ]);
        expect(code).toBe(5); // This FIFO fixture has no destination log: UNCONFIRMED.
        expect(stderr.join("")).not.toMatch(/DOUBLE wrapper/);
      } finally {
        process.stderr.write = origErr;
        process.stdout.write = origOut;
        if (savedAyPid === undefined) delete process.env.AGENT_YES_PID;
        else process.env.AGENT_YES_PID = savedAyPid;
      }
      fs.closeSync(rdwrFd);
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => null);
    }
  });

  it.skipIf(!itUnix)("the envelope header carries the standardized identity", async () => {
    const { runSubcommand } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const { spawnSync } = await import("child_process");
    const tmp = await mkdtemp(path.join(tmpdir(), "ay-fifo-"));
    try {
      const fifo = path.join(tmp, "ident.fifo");
      if (spawnSync("mkfifo", [fifo]).status !== 0) return;
      const fs = await import("fs");
      const rdwrFd = fs.openSync(fifo, fs.constants.O_RDWR);
      // Sender cwd IS a git checkout, so the identity carries its branch.
      const senderCwd = path.join(tmp, "sender-repo");
      await mkdir(path.join(senderCwd, ".git"), { recursive: true });
      await writeFile(path.join(senderCwd, ".git", "HEAD"), "ref: refs/heads/crm-lane\n");
      await appendGlobalPid({
        pid: process.pid,
        cli: "claude",
        prompt: null,
        cwd: "/repo/alpha",
        log_file: null,
        fifo_file: fifo,
        status: "active",
        exit_code: null,
        exit_reason: null,
        started_at: Date.now(),
      });
      await appendGlobalPid({
        pid: 900001,
        cli: "claude",
        prompt: null,
        cwd: senderCwd,
        log_file: null,
        status: "active",
        exit_code: null,
        exit_reason: null,
        started_at: Date.now(),
        // A wrapper that is a REAL ancestor of this test process. Two reasons it
        // is `ppid` and not `pid`: a pid that never existed cannot be
        // corroborated by the process tree, so the envelope would carry an
        // UNCORROBORATED marker and this fixture would stop testing the shape it
        // is named for; and the ancestry walk deliberately starts at the parent,
        // because a bare `ay send` is not its own sender. In production the
        // wrapper really is an ancestor — measured 26/26 on the live fleet — so
        // this is the production shape, not a workaround.
        wrapper_pid: process.ppid,
        agent_id: "cccc0000dddd",
      });
      const savedAyPid = process.env.AGENT_YES_PID;
      process.env.AGENT_YES_PID = String(process.ppid);
      const origOut = process.stdout.write.bind(process.stdout);
      (process.stdout as any).write = () => true;
      try {
        const code = await runSubcommand([
          "bun",
          "cli.js",
          "send",
          String(process.pid),
          "hello from crm",
          "--force",
        ]);
        expect(code).toBe(5); // This FIFO fixture has no destination log: UNCONFIRMED.
      } finally {
        process.stdout.write = origOut;
        if (savedAyPid === undefined) delete process.env.AGENT_YES_PID;
        else process.env.AGENT_YES_PID = savedAyPid;
      }
      const buf = Buffer.alloc(4096);
      const n = fs.readSync(rdwrFd, buf, 0, buf.length, null);
      const received = buf.subarray(0, n).toString();
      // <user>@<host>:<path>:<branch>#<pid> — reply targets the agent_id. The
      // envelope now opens just inside the paste marker, so the anchor moves
      // from start-of-payload to start-of-paste.
      expect(received.startsWith(PASTE_START)).toBe(true);
      expect(received).toMatch(
        /<ay-msg-[0-9a-f]{8} from="claude [A-Za-z0-9._-]+@[A-Za-z0-9._-]+:.+:crm-lane#900001" t="\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z" reply='ay send cccc0000dddd "\.\.\."'>/,
      );
      fs.closeSync(rdwrFd);
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => null);
    }
  });
});

// ---------------------------------------------------------------------------
// Reachability: `ay ls` must not report an undeliverable row as `idle`
// ---------------------------------------------------------------------------

describe("subcommands.probeStdinReachable", () => {
  // FIFO-backed, so unix-only — same reason as the other FIFO suites in this
  // file. On Windows `probeStdinReachable` returns "unknown" by design (named
  // pipes need a connect, not an open), so these assertions cannot hold there
  // and skipping is the honest outcome rather than a weaker expectation.
  const itUnix = process.platform === "linux" || process.platform === "darwin";

  /** A real FIFO plus a held O_RDWR fd, which is how both runtimes keep it open. */
  async function withReadFifo(fn: (fifo: string) => Promise<void> | void) {
    const { spawnSync } = await import("child_process");
    const fs = await import("fs");
    const dir = await mkdtemp(path.join(tmpdir(), "ay-reach-"));
    const fifo = path.join(dir, "stdin.fifo");
    try {
      if (spawnSync("mkfifo", [fifo]).status !== 0) return; // no mkfifo — skip
      const fd = fs.openSync(fifo, fs.constants.O_RDWR);
      try {
        await fn(fifo);
      } finally {
        fs.closeSync(fd);
      }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => null);
    }
  }

  /** The same FIFO with NOBODY holding it open — the dead-agent shape. */
  async function withReaderlessFifo(fn: (fifo: string) => Promise<void> | void) {
    const { spawnSync } = await import("child_process");
    const dir = await mkdtemp(path.join(tmpdir(), "ay-reach-"));
    const fifo = path.join(dir, "stdin.fifo");
    try {
      if (spawnSync("mkfifo", [fifo]).status !== 0) return;
      await fn(fifo);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => null);
    }
  }

  it.skipIf(!itUnix)(
    "is 'ok' while something holds the FIFO open — the positive control",
    async () => {
      const mod = await loadModule();
      await withReadFifo((fifo) => {
        expect(mod.probeStdinReachable({ pid: process.pid, fifo_file: fifo })).toBe("ok");
      });
    },
  );

  it.skipIf(!itUnix)(
    "waits longer for a SEND than for a listing, because the costs differ",
    async () => {
      // A listing that is briefly wrong is cheap; refusing to deliver to an agent
      // that was merely still starting is not. The send window must therefore
      // outlast the display one, and a reader that appears between them must be
      // seen by the send.
      const { spawnSync } = await import("child_process");
      const fs = await import("fs");
      const dir = await mkdtemp(path.join(tmpdir(), "ay-reach-"));
      try {
        const fifo = path.join(dir, "stdin.fifo");
        if (spawnSync("mkfifo", [fifo]).status !== 0) return;
        const mod = await loadModule();
        const rec = { pid: process.pid, fifo_file: fifo };
        // Nothing is reading yet, and nothing will within the display window.
        expect(await mod.confirmStdinUnreachable(rec)).toBe(true);
        const late = setTimeout(() => fs.openSync(fifo, fs.constants.O_RDWR), 400);
        try {
          // …but the send keeps looking, and sees the reader arrive.
          expect(await mod.confirmStdinUnreachable(rec, 3_000)).toBe(false);
        } finally {
          clearTimeout(late);
        }
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
  );

  it.skipIf(!itUnix)(
    "costs ONE window for many dead rows probed together, not one each",
    async () => {
      // The property `ay notifyd` depends on: it derives every child's state in
      // parallel, so a fleet with several broken children costs one confirmation
      // window per tick rather than one per child. Serially this would be 5×.
      const { spawnSync } = await import("child_process");
      const dir = await mkdtemp(path.join(tmpdir(), "ay-reach-"));
      try {
        const fifos: string[] = [];
        for (let i = 0; i < 5; i++) {
          const f = path.join(dir, `stdin-${i}.fifo`);
          if (spawnSync("mkfifo", [f]).status !== 0) return;
          fifos.push(f);
        }
        const mod = await loadModule();
        const started = Date.now();
        const answers = await Promise.all(
          fifos.map((f) => mod.confirmStdinUnreachable({ pid: process.pid, fifo_file: f })),
        );
        const elapsed = Date.now() - started;
        expect(answers).toEqual([true, true, true, true, true]);
        // One window is 150ms; five serial ones would be 750ms. A generous bound,
        // so this fails on the shape (serial) and not on a slow machine.
        expect(elapsed).toBeLessThan(500);
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
  );

  it.skipIf(!itUnix)("is 'unreachable' for a FIFO nobody is reading (the ENXIO row)", async () => {
    const mod = await loadModule();
    await withReaderlessFifo((fifo) => {
      expect(mod.probeStdinReachable({ pid: process.pid, fifo_file: fifo })).toBe("unreachable");
    });
  });

  it.skipIf(!itUnix)("is 'unreachable' when the FIFO is gone entirely", async () => {
    const mod = await loadModule();
    expect(
      mod.probeStdinReachable({ pid: process.pid, fifo_file: path.join(testHome, "nope.fifo") }),
    ).toBe("unreachable");
  });

  it.skipIf(!itUnix)(
    "falls back to the conventional path when `fifo_file` was dropped",
    async () => {
      // The decisive test for the fallback, not just "a missing path is
      // unreachable": a LIVE agent whose record lost the optional field (a Rust
      // rewrite of pids.jsonl can drop it) must still read `ok`, because the FIFO
      // is right where both runtimes put it.
      const mod = await loadModule();
      const pid = 4242;
      const fifo = await liveFifo(pid); // creates <agentYesHome()>/fifo/4242.stdin
      if (!fifo) return;
      expect(mod.probeStdinReachable({ pid, fifo_file: null })).toBe("ok");
    },
  );

  it.skipIf(!itUnix)(
    "is 'unreachable' when no FIFO exists at the conventional path either",
    async () => {
      const mod = await loadModule();
      expect(mod.probeStdinReachable({ pid: 4243, fifo_file: null })).toBe("unreachable");
    },
  );

  // Portable: asserts the errno CLASSIFIER, which is a pure predicate — no
  // FIFO and no probe, so it holds on Windows too.
  it("classifies EPIPE as unreachable for a WRITE, though a probe can never see it", async () => {
    // A reader present at open() that vanishes mid-write gives EPIPE. Only the
    // write path produces it, so it belongs in the send's classification and not
    // in the probe — but it must land on the same exit status, because it is the
    // same mechanism noticed a moment later.
    const mod = await loadModule();
    expect(mod.isUnreachableWriteErrno("EPIPE")).toBe(true);
    expect(mod.isUnreachableWriteErrno("ENXIO")).toBe(true);
    expect(mod.isUnreachableWriteErrno("ENOENT")).toBe(true);
    // A full pipe means a reader EXISTS and is slow — that is the retry loop,
    // not a dead row.
    expect(mod.isUnreachableWriteErrno("EAGAIN")).toBe(false);
    expect(mod.isUnreachableWriteErrno("EACCES")).toBe(false);
    expect(mod.isUnreachableWriteErrno(undefined)).toBe(false);
  });

  it.skipIf(!itUnix)(
    "fails OPEN on any other errno rather than calling a live agent dead",
    async () => {
      const mod = await loadModule();
      // A directory: open(O_WRONLY) gives EISDIR, which says nothing about whether
      // an agent is reading. Anything but ENXIO/ENOENT must leave the state alone.
      expect(mod.probeStdinReachable({ pid: process.pid, fifo_file: testHome })).toBe("unknown");
    },
  );
});

describe("subcommands.deriveLiveState reachability", () => {
  // FIFO-backed, so unix-only — same reason as the other FIFO suites in this
  // file. On Windows `probeStdinReachable` returns "unknown" by design (named
  // pipes need a connect, not an open), so these assertions cannot hold there
  // and skipping is the honest outcome rather than a weaker expectation.
  const itUnix = process.platform === "linux" || process.platform === "darwin";

  const rec = (over: any) => ({
    pid: process.pid,
    cli: "codex",
    prompt: null,
    cwd: "/repo/alpha",
    log_file: null,
    fifo_file: null,
    status: "active",
    exit_code: null,
    exit_reason: null,
    started_at: 0,
    ...over,
  });

  /** A log old enough that deriveLiveStatus reads `idle`. */
  async function quietLog(dir: string): Promise<string> {
    const log = path.join(dir, "a.log");
    await writeFile(log, "waiting for work\n");
    const old = new Date(Date.now() - 5 * 60 * 1000);
    await utimes(log, old, old);
    return log;
  }

  it.skipIf(!itUnix)(
    "reports 'unreachable', not 'idle', for an alive pid whose FIFO takes no writer",
    async () => {
      const { spawnSync } = await import("child_process");
      const dir = await mkdtemp(path.join(tmpdir(), "ay-reach-"));
      try {
        const fifo = path.join(dir, "stdin.fifo");
        if (spawnSync("mkfifo", [fifo]).status !== 0) return;
        const log = await quietLog(dir);
        const mod = await loadModule();
        expect(await mod.deriveLiveState(rec({ log_file: log, fifo_file: fifo }))).toEqual({
          state: "unreachable",
          question: null,
        });
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
  );

  // Deliberately passes both before and after this change — that IS its job.
  // The brief's condition is that a genuinely idle, reachable lane keeps reading
  // `idle`; a fix that marked every quiet lane dead would look identical from
  // the outside without it. It guards the fix, it does not prove it.
  it.skipIf(!itUnix)(
    "still reports 'idle' for a quiet lane that IS reachable — the positive control",
    async () => {
      const { spawnSync } = await import("child_process");
      const fs = await import("fs");
      const dir = await mkdtemp(path.join(tmpdir(), "ay-reach-"));
      try {
        const fifo = path.join(dir, "stdin.fifo");
        if (spawnSync("mkfifo", [fifo]).status !== 0) return;
        const held = fs.openSync(fifo, fs.constants.O_RDWR);
        try {
          const log = await quietLog(dir);
          const mod = await loadModule();
          expect(await mod.deriveLiveState(rec({ log_file: log, fifo_file: fifo }))).toEqual({
            state: "idle",
            question: null,
          });
        } finally {
          fs.closeSync(held);
        }
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
  );

  it.skipIf(!itUnix)(
    "does NOT call a freshly spawned agent unreachable — the spawn-race guard",
    async () => {
      // Both runtimes register the record BEFORE the reader opens the FIFO, so a
      // healthy agent has a reader-less FIFO for a moment at spawn. Its log is
      // fresh then, so the row reads `active` and is never probed. If this ever
      // reports `unreachable`, every new agent flashes dead on the way up.
      const { spawnSync } = await import("child_process");
      const dir = await mkdtemp(path.join(tmpdir(), "ay-reach-"));
      try {
        const fifo = path.join(dir, "stdin.fifo");
        if (spawnSync("mkfifo", [fifo]).status !== 0) return;
        const log = path.join(dir, "a.log");
        await writeFile(log, "starting up\n"); // fresh mtime → `active`
        const mod = await loadModule();
        expect(await mod.deriveLiveState(rec({ log_file: log, fifo_file: fifo }))).toEqual({
          state: "active",
          question: null,
        });
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
  );

  it.skipIf(!itUnix)(
    "does NOT probe a young agent that INHERITED a stale log — the recycled-log race",
    async () => {
      // The quiet half of the grace period is not enough on its own. Rust's log
      // writer opens `<pid>.raw.log` in APPEND mode, so a recycled pid can inherit
      // a previous agent's log file and look quiet from its first millisecond —
      // while its reader has not opened the FIFO yet. The AGE half is what covers
      // this: the record was created seconds ago, so nothing is concluded from it.
      const { spawnSync } = await import("child_process");
      const dir = await mkdtemp(path.join(tmpdir(), "ay-reach-"));
      try {
        const fifo = path.join(dir, "stdin.fifo");
        if (spawnSync("mkfifo", [fifo]).status !== 0) return;
        const log = await quietLog(dir); // inherited: mtime 5 minutes old
        const mod = await loadModule();
        const state = await mod.deriveLiveState(
          rec({ log_file: log, fifo_file: fifo, started_at: Date.now() - 1_000 }),
        );
        expect(state.state).not.toBe("unreachable");
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
  );

  // Portable: `fifo_file: null` with no FIFO on disk is ENOENT on every
  // platform, so this needs neither mkfifo nor an ENXIO-capable pipe.
  // Unix-only for a reason worth stating: on Windows `probeStdinReachable`
  // returns "unknown" by design (named pipes need a connect, not an open), so
  // `unreachable` is not a state that platform can produce at all. Asserting it
  // there would be asserting a lie about the feature, not testing it.
  it.skipIf(process.platform === "win32")(
    "still probes an OLD record that has no log at all",
    async () => {
      // `log_file: null` reads `active` from the log heuristics because there is
      // nothing to judge by — it must not therefore become unprobeable, or a row
      // with no log could never be reported unreachable at all.
      const mod = await loadModule();
      expect(
        await mod.deriveLiveState(rec({ log_file: null, fifo_file: null, started_at: 0 })),
      ).toEqual({ state: "unreachable", question: null });
    },
  );

  // Also a guard rather than a proof: `stopped` must keep winning, so a dead pid
  // is never reported by the more specific-sounding `unreachable`.
  // Portable: a stored exit short-circuits before any probe runs.
  it("agrees with ay status on an exited record whose pid has been recycled", async () => {
    // `ay ls` has always honoured a stored exit; `ay status` asked the OS alone,
    // so a recycled pid made it call an exited row alive — and, once this change
    // existed, `unreachable` — while `ay ls` said `stopped`. The two must not
    // disagree about whether a row can be given work.
    const mod = await loadModule();
    const exited = rec({ status: "exited", pid: process.pid, fifo_file: null });
    expect((await mod.deriveLiveState(exited)).state).toBe("stopped");
    expect((await mod.snapshotStatus(exited)).state).toBe("stopped");
  });

  it.skipIf(!itUnix)(
    "keeps reporting 'stopped' for a dead pid without probing anything",
    async () => {
      const mod = await loadModule();
      expect(await mod.deriveLiveState(rec({ pid: 2147483646 }))).toEqual({
        state: "stopped",
        question: null,
      });
    },
  );
});

describe("subcommands.cmdStop retiring an unreachable row", () => {
  // FIFO-backed, so unix-only — same reason as the other FIFO suites in this
  // file. On Windows `probeStdinReachable` returns "unknown" by design (named
  // pipes need a connect, not an open), so these assertions cannot hold there
  // and skipping is the honest outcome rather than a weaker expectation.
  const itUnix = process.platform === "linux" || process.platform === "darwin";

  async function registerStopTarget(fifoFile: string | null) {
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    await appendGlobalPid({
      pid: process.pid,
      cli: "codex",
      prompt: "stop-reach-test",
      cwd: process.cwd(),
      log_file: null,
      fifo_file: fifoFile,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now() - 10 * 60 * 1000,
    });
  }

  async function statusOf(pid: number): Promise<string | undefined> {
    const { readGlobalPids } = await import("./globalPidIndex.ts");
    return (await readGlobalPids()).find((r) => r.pid === pid)?.status;
  }

  it.skipIf(!itUnix)("retires it WITHOUT sending any signal, and says why", async () => {
    // The only remedy that works on such a row: registry only. `ay send` points
    // here, so it has to actually work — that was the defect this replaces.
    const { spawnSync } = await import("child_process");
    const dir = await mkdtemp(path.join(tmpdir(), "ay-stop-"));
    try {
      const fifo = path.join(dir, "stdin.fifo");
      if (spawnSync("mkfifo", [fifo]).status !== 0) return;
      const mod = await loadModule();
      await registerStopTarget(fifo);
      const out: string[] = [];
      const origOut = process.stdout.write.bind(process.stdout);
      const origErr = process.stderr.write.bind(process.stderr);
      (process.stdout as any).write = (x: any) => (out.push(String(x)), true);
      (process.stderr as any).write = (x: any) => (out.push(String(x)), true);
      let code: number | null;
      try {
        code = await mod.runSubcommand(["bun", "cli.js", "stop", String(process.pid)]);
      } finally {
        process.stdout.write = origOut;
        process.stderr.write = origErr;
      }
      expect(code).toBe(0);
      expect(out.join("")).toMatch(/unreachable/);
      expect(out.join("")).toMatch(/no shutdown command was sent/);
      expect(out.join("")).toMatch(/ps -p \d+ -o comm=/);
      expect(await statusOf(process.pid)).toBe("exited");
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => null);
    }
  });

  it.skipIf(!itUnix)(
    "does NOT retire a row that is merely quiet — the control that matters",
    async () => {
      // A reachable agent with nothing to say must survive `ay stop` reaching the
      // new branch: it has to fall through to the real shutdown path, leaving the
      // record active. A stop that retires quiet lanes is worse than the bug.
      const { spawnSync } = await import("child_process");
      const fs = await import("fs");
      const dir = await mkdtemp(path.join(tmpdir(), "ay-stop-"));
      try {
        const fifo = path.join(dir, "stdin.fifo");
        if (spawnSync("mkfifo", [fifo]).status !== 0) return;
        const held = fs.openSync(fifo, fs.constants.O_RDWR); // a live reader
        try {
          const mod = await loadModule();
          await registerStopTarget(fifo);
          const out: string[] = [];
          const origOut = process.stdout.write.bind(process.stdout);
          const origErr = process.stderr.write.bind(process.stderr);
          (process.stdout as any).write = (x: any) => (out.push(String(x)), true);
          (process.stderr as any).write = (x: any) => (out.push(String(x)), true);
          try {
            await mod.runSubcommand(["bun", "cli.js", "stop", String(process.pid)]);
          } finally {
            process.stdout.write = origOut;
            process.stderr.write = origErr;
          }
          expect(out.join("")).not.toMatch(/unreachable/);
          expect(await statusOf(process.pid)).not.toBe("exited");
        } finally {
          fs.closeSync(held);
        }
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
  );
});

describe("subcommands.cmdSend unreachable exit status", () => {
  // FIFO-backed, so unix-only — same reason as the other FIFO suites in this
  // file. On Windows `probeStdinReachable` returns "unknown" by design (named
  // pipes need a connect, not an open), so these assertions cannot hold there
  // and skipping is the honest outcome rather than a weaker expectation.
  const itUnix = process.platform === "linux" || process.platform === "darwin";

  async function registerTarget(fifoFile: string | null) {
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    await appendGlobalPid({
      pid: process.pid,
      cli: "codex",
      prompt: "reach-test",
      cwd: process.cwd(),
      log_file: null,
      fifo_file: fifoFile,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: Date.now(),
    });
  }

  function captureStderr() {
    const out: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (s: any) => {
      out.push(String(s));
      return true;
    };
    return { out, restore: () => (process.stderr.write = orig) };
  }

  it.skipIf(!itUnix)(
    "exits SEND_EXIT_UNREACHABLE (not 1) for a FIFO nobody is reading",
    async () => {
      const { spawnSync } = await import("child_process");
      const dir = await mkdtemp(path.join(tmpdir(), "ay-reach-"));
      try {
        const fifo = path.join(dir, "stdin.fifo");
        if (spawnSync("mkfifo", [fifo]).status !== 0) return;
        const mod = await loadModule();
        await registerTarget(fifo);
        const cap = captureStderr();
        try {
          const code = await mod.runSubcommand([
            "bun",
            "cli.js",
            "send",
            String(process.pid),
            "hi",
          ]);
          expect(code).toBe(mod.SEND_EXIT_UNREACHABLE);
          expect(code).not.toBe(1);
          expect(cap.out.join("")).toMatch(/UNREACHABLE/);
          // The remedy it names must be one that WORKS on this row. `ay restart`
          // writes the shutdown command to this same FIFO and fails identically —
          // naming it was brief defect #1 reproduced inside its own fix.
          expect(cap.out.join("")).toMatch(/ay stop \d+/);
          expect(cap.out.join("")).toMatch(/Do NOT use ay restart/);
          expect(cap.out.join("")).toMatch(/ps -p \d+ -o comm=/);
        } finally {
          cap.restore();
        }
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
  );

  it.skipIf(!itUnix)("uses the same status when the agent never registered a FIFO", async () => {
    const mod = await loadModule();
    await registerTarget(null);
    const cap = captureStderr();
    try {
      const code = await mod.runSubcommand(["bun", "cli.js", "send", String(process.pid), "hi"]);
      expect(code).toBe(mod.SEND_EXIT_UNREACHABLE);
      expect(cap.out.join("")).toMatch(/no fifo_file recorded/);
    } finally {
      cap.restore();
    }
  });

  // Ungated: it asserts an ordering that happens BEFORE any FIFO is touched, so
  // it needs no pipe and holds on Windows.
  it("reports an over-cap argv body immediately, without probing a dead target", async () => {
    // Load-bearing twice over. The reachability probe can wait up to two
    // seconds; an over-cap argv body is wrong whatever the target's state and
    // costs nothing to detect. Probing first would make a caller wait to be told
    // its own input was malformed, and would answer `unreachable` (3) for a send
    // that was never going to be made — hiding the real, actionable error behind
    // an incidental one.
    const mod = await loadModule();
    await registerTarget(null); // deliberately unreachable
    const cap = captureStderr();
    const started = Date.now();
    let code: number | null;
    try {
      code = await mod.runSubcommand([
        "bun",
        "cli.js",
        "send",
        String(process.pid),
        "x".repeat(5000),
      ]);
    } finally {
      cap.restore();
    }
    const elapsed = Date.now() - started;
    expect(code).toBe(1); // the caller error, NOT SEND_EXIT_UNREACHABLE
    expect(cap.out.join("")).toMatch(/over the \d+-char limit/);
    expect(cap.out.join("")).not.toMatch(/UNREACHABLE/);
    // Well under the 2s confirm window, so it cannot pass by having probed.
    expect(elapsed).toBeLessThan(1_000);
  });

  it.skipIf(!itUnix)("does not consume piped stdin when the target is unreachable", async () => {
    // A send that cannot land must not eat the caller's body: `-` is resolved
    // AFTER the reachability gate, so the text is still theirs to re-send.
    const mod = await loadModule();
    await registerTarget(null);
    const cap = captureStderr();
    let stdinRead = false;
    const orig = Object.getOwnPropertyDescriptor(process, "stdin")!;
    Object.defineProperty(process, "stdin", {
      configurable: true,
      get() {
        stdinRead = true;
        return orig.get ? orig.get.call(process) : orig.value;
      },
    });
    try {
      const code = await mod.runSubcommand(["bun", "cli.js", "send", String(process.pid), "-"]);
      expect(code).toBe(mod.SEND_EXIT_UNREACHABLE);
      expect(stdinRead).toBe(false);
    } finally {
      Object.defineProperty(process, "stdin", orig);
      cap.restore();
    }
  });

  it.skipIf(!itUnix)(
    "parks a send, end to end, when the sparse viewport shows a live permission dialog",
    async () => {
      const fs = await import("fs");
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      const { listPending, pendingDir } = await import("./composerGuard.ts");
      const fifo = await liveFifo(process.pid);
      if (!fifo) return;
      const dir = await mkdtemp(path.join(tmpdir(), "ay-dialog-send-"));
      const savedForce = process.env.AGENT_YES_FORCE_SEND;
      const savedAyPid = process.env.AGENT_YES_PID;
      delete process.env.AGENT_YES_FORCE_SEND;
      delete process.env.AGENT_YES_PID;
      const cap = captureStderr();
      try {
        const rule = `\x1b[90m${"─".repeat(200)}\x1b[0m`;
        const menus = [
          ["  > Yes, I trust this folder", "    No, exit"],
          // A numbered menu's own prompt-looking row makes the box invalid.
          ["❯ 1. Allow", "  2. Deny"],
        ];
        for (const [i, menu] of menus.entries()) {
          const log_file = path.join(dir, `dialog${i}.raw.log`);
          await writeFile(
            log_file,
            "\x1b[2J\x1b[H" +
              ["  Running tool… (esc to interrupt)", rule, "❯ ", rule, ...menu].join("\r\n"),
          );
          await appendGlobalPid({
            pid: process.pid,
            cli: "claude",
            prompt: "dialog-test",
            cwd: process.cwd(),
            log_file,
            fifo_file: fifo,
            status: "active",
            exit_code: null,
            exit_reason: null,
            started_at: Date.now(),
          });
          const mod = await loadModule();
          await mod.runSubcommand([
            "bun",
            "cli.js",
            "send",
            String(process.pid),
            `hello-dialog-${i}`,
            "--no-wait",
          ]);
          // Nothing may reach the dialog's stdin; the message waits in the queue.
          const fd = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
          const buf = Buffer.alloc(4096);
          let got = 0;
          try {
            got = fs.readSync(fd, buf, 0, buf.length, null);
          } catch (err: any) {
            if (err?.code !== "EAGAIN") throw err;
          } finally {
            fs.closeSync(fd);
          }
          expect(got).toBe(0);
          expect((await listPending(process.pid)).length).toBe(1);
          // A queued message would park the next send by itself; start each fresh.
          await rm(pendingDir(process.pid), { recursive: true, force: true });
        }
      } finally {
        cap.restore();
        if (savedForce !== undefined) process.env.AGENT_YES_FORCE_SEND = savedForce;
        if (savedAyPid !== undefined) process.env.AGENT_YES_PID = savedAyPid;
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
  );

  it.skipIf(!itUnix)(
    "ay submit writes nothing when the sparse viewport shows a live permission dialog",
    async () => {
      const fs = await import("fs");
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      const fifo = await liveFifo(process.pid);
      if (!fifo) return;
      const dir = await mkdtemp(path.join(tmpdir(), "ay-dialog-submit-"));
      const savedForce = process.env.AGENT_YES_FORCE_SEND;
      const savedAyPid = process.env.AGENT_YES_PID;
      delete process.env.AGENT_YES_FORCE_SEND;
      delete process.env.AGENT_YES_PID;
      const cap = captureStderr();
      try {
        const rule = `\x1b[90m${"─".repeat(200)}\x1b[0m`;
        const log_file = path.join(dir, "dialog.raw.log");
        await writeFile(
          log_file,
          "\x1b[2J\x1b[H" +
            [
              "  Running tool… (esc to interrupt)",
              rule,
              "❯ ",
              rule,
              "  > Yes, I trust this folder",
              "    No, exit",
            ].join("\r\n"),
        );
        await appendGlobalPid({
          pid: process.pid,
          cli: "claude",
          prompt: "dialog-test",
          cwd: process.cwd(),
          log_file,
          fifo_file: fifo,
          status: "active",
          exit_code: null,
          exit_reason: null,
          started_at: Date.now(),
        });
        const mod = await loadModule();
        await mod.runSubcommand(["bun", "cli.js", "submit", String(process.pid)]);
        const fd = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        const buf = Buffer.alloc(64);
        let got = 0;
        try {
          got = fs.readSync(fd, buf, 0, buf.length, null);
        } catch (err: any) {
          if (err?.code !== "EAGAIN") throw err;
        } finally {
          fs.closeSync(fd);
        }
        expect(got).toBe(0);
      } finally {
        cap.restore();
        if (savedForce !== undefined) process.env.AGENT_YES_FORCE_SEND = savedForce;
        if (savedAyPid !== undefined) process.env.AGENT_YES_PID = savedAyPid;
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
  );

  it.skipIf(!itUnix)("exits the same way when the reader dies MID-SEND, end to end", async () => {
    // The window the preflight probe cannot cover, driven through cmdSend rather
    // than asserted on a predicate: reachable when the send starts, gone before
    // it finishes. `writeToIpc` opens per call, so the failure the SECOND write
    // meets here is ENXIO at open — EPIPE needs the reader to vanish inside one
    // write, which the sibling test below produces directly. Both errnos go
    // through the same catch, and this is the half that proves the catch is
    // wired to cmdSend's exit status at all.
    //
    // Hold the FIFO with a read-only fd: an O_RDWR fd would BE a reader forever
    // and the write could never fail.
    const { spawnSync } = await import("child_process");
    const fs = await import("fs");
    const dir = await mkdtemp(path.join(tmpdir(), "ay-epipe-"));
    const savedForce = process.env.AGENT_YES_FORCE_SEND;
    try {
      const fifo = path.join(dir, "stdin.fifo");
      if (spawnSync("mkfifo", [fifo]).status !== 0) return;
      const readFd = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      let closed = false;

      const mod = await loadModule();
      // No log_file: cmdSend then takes the plain "body, pause, trailing" path,
      // so there is a real gap between the two writes for the reader to vanish in.
      await registerTarget(fifo);
      process.env.AGENT_YES_FORCE_SEND = "1"; // this test is about delivery, not guards

      // Armed only NOW, after module load and registration: a watchdog started
      // before them can burn its deadline on a slow import under load, close the
      // reader before the send begins, and quietly turn this into a test of the
      // preflight probe instead of the mid-send path it is named for.
      const closeOnFirstByte = (async () => {
        const buf = Buffer.alloc(4096);
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          try {
            if (fs.readSync(readFd, buf, 0, buf.length, null) > 0) break;
          } catch (err: any) {
            if (err?.code !== "EAGAIN") break;
          }
          await new Promise((r) => setTimeout(r, 2));
        }
        fs.closeSync(readFd); // every reader gone → the next write fails
        closed = true;
      })();
      const cap = captureStderr();
      let code: number | null;
      try {
        code = await mod.runSubcommand(["bun", "cli.js", "send", String(process.pid), "hello"]);
      } finally {
        cap.restore();
      }
      await closeOnFirstByte;
      expect(closed).toBe(true);
      expect(code).toBe(mod.SEND_EXIT_UNREACHABLE);
      expect(cap.out.join("")).toMatch(/UNREACHABLE mid-send/);
    } finally {
      if (savedForce === undefined) delete process.env.AGENT_YES_FORCE_SEND;
      else process.env.AGENT_YES_FORCE_SEND = savedForce;
      await rm(dir, { recursive: true, force: true }).catch(() => null);
    }
  });

  it.skipIf(!itUnix)(
    "a reader lost INSIDE one write really does raise EPIPE, and it classifies",
    async () => {
      // Produces the errno rather than asserting a string: fill the pipe so
      // `writeToIpc` is looping on EAGAIN, then take the reader away mid-loop.
      // POSIX gives EPIPE for a write to a FIFO with no reader, and that is the
      // one shape a preflight open() can never predict.
      const { spawnSync } = await import("child_process");
      const fs = await import("fs");
      const dir = await mkdtemp(path.join(tmpdir(), "ay-epipe-"));
      try {
        const fifo = path.join(dir, "stdin.fifo");
        if (spawnSync("mkfifo", [fifo]).status !== 0) return;
        const readFd = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        const mod = await loadModule();
        // Far past any pipe buffer, and never drained, so the write backs up.
        const huge = "z".repeat(1024 * 1024);
        const write = mod.writeToIpc(fifo, huge);
        setTimeout(() => fs.closeSync(readFd), 50); // every reader gone, mid-write
        const err = await write.then(
          () => null,
          (e: NodeJS.ErrnoException) => e,
        );
        expect(err).not.toBeNull();
        expect(err!.code).toBe("EPIPE");
        expect(mod.isUnreachableWriteErrno(err!.code)).toBe(true);
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
  );

  // Guard, not proof: pins that exit 1 keeps meaning "your call was wrong",
  // so introducing 3 did not quietly widen into the caller-error cases.
  it.skipIf(!itUnix)("does not refuse a target whose reader opens a moment later", async () => {
    // The send-side half of the sustained reading: a wrapper that is still
    // starting has no reader for a moment, and refusing delivery to it would be
    // the same false positive as listing it dead.
    const { spawnSync } = await import("child_process");
    const fs = await import("fs");
    const dir = await mkdtemp(path.join(tmpdir(), "ay-reach-"));
    try {
      const fifo = path.join(dir, "stdin.fifo");
      if (spawnSync("mkfifo", [fifo]).status !== 0) return;
      const mod = await loadModule();
      // Unreachable right now; a reader appears inside the confirm window.
      const late = setTimeout(() => fs.openSync(fifo, fs.constants.O_RDWR), 100);
      try {
        expect(mod.probeStdinReachable({ pid: process.pid, fifo_file: fifo })).toBe("unreachable");
        expect(await mod.confirmStdinUnreachable({ pid: process.pid, fifo_file: fifo })).toBe(
          false,
        );
      } finally {
        clearTimeout(late);
      }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => null);
    }
  });

  // Guard, not proof: pins that exit 1 keeps meaning "your call was wrong",
  // so introducing 3 did not quietly widen into the caller-error cases.
  it.skipIf(!itUnix)(
    "keeps 1 for an over-cap body — that is a caller error, not a dead row",
    async () => {
      const { spawnSync } = await import("child_process");
      const fs = await import("fs");
      const dir = await mkdtemp(path.join(tmpdir(), "ay-reach-"));
      try {
        const fifo = path.join(dir, "stdin.fifo");
        if (spawnSync("mkfifo", [fifo]).status !== 0) return;
        const held = fs.openSync(fifo, fs.constants.O_RDWR);
        try {
          const mod = await loadModule();
          await registerTarget(fifo);
          const cap = captureStderr();
          try {
            const code = await mod.runSubcommand([
              "bun",
              "cli.js",
              "send",
              String(process.pid),
              "x".repeat(5000), // far past any cap this CLI has shipped
            ]);
            expect(code).toBe(1);
            expect(cap.out.join("")).toMatch(/over the \d+-char limit/);
          } finally {
            cap.restore();
          }
        } finally {
          fs.closeSync(held);
        }
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
    },
  );
});

// The drainer is spawned detached from `ay send`; a launcher that cannot start
// is silent (spawn's ENOENT is swallowed), so the parked message simply never
// moves. Pin the argv shape per runtime so the Windows regression (spawning the
// .js script bare) cannot come back.
describe("drainerLauncher", () => {
  it("re-runs the current script under bun, on every platform", async () => {
    const { drainerLauncher } = await loadModule();
    expect(
      drainerLauncher("/usr/local/bin/bun", "/repo/alpha/dist/cli.js", "/usr/local/bin/ay"),
    ).toEqual(["/usr/local/bin/bun", "/repo/alpha/dist/cli.js"]);
    expect(
      drainerLauncher(
        "C:\\Users\\alice\\.bun\\bin\\bun.exe",
        "C:\\repo\\alpha\\dist\\cli.js",
        null,
      ),
    ).toEqual(["C:\\Users\\alice\\.bun\\bin\\bun.exe", "C:\\repo\\alpha\\dist\\cli.js"]);
  });

  it("falls back to the ay on PATH only when there is no script, and to nothing when there is neither", async () => {
    const { drainerLauncher } = await loadModule();
    expect(drainerLauncher("/usr/local/bin/bun", undefined, "/usr/local/bin/ay")).toEqual([
      "/usr/local/bin/bun",
      "/usr/local/bin/ay",
    ]);
    expect(drainerLauncher("/usr/local/bin/bun", undefined, null)).toBeNull();
  });

  it("re-runs the CLI script when a Node sender starts a drainer", async () => {
    const { drainerLauncher } = await loadModule();
    expect(drainerLauncher("/usr/bin/node", "/repo/dist/cli.js", undefined)).toEqual([
      "/usr/bin/node",
      "/repo/dist/cli.js",
    ]);
  });

  it("re-runs a compiled single-file binary as itself", async () => {
    const { drainerLauncher } = await loadModule();
    expect(drainerLauncher("/opt/ay/ay", "/$bunfs/root/cli", "/usr/local/bin/ay")).toEqual([
      "/opt/ay/ay",
    ]);
    expect(drainerLauncher("C:\\tools\\ay.exe", undefined, null)).toEqual(["C:\\tools\\ay.exe"]);
  });
});

describe("send-drain recovery", () => {
  it.skipIf(process.platform === "win32")(
    "recovers a stale cached renderer after the reset deadline and delivers with no second send",
    async () => {
      const { cmdSendDrain, readComposerState } = await loadModule();
      const { enqueuePending, listPending } = await import("./composerGuard.ts");
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      const pid = process.pid;
      const fifo = path.join(testHome, "input");
      const log = path.join(testHome, "composer-stale.raw.log");
      await writeFile(fifo, "");
      const padTo = (s: string, bytes: number) => {
        const len = Buffer.byteLength(s, "utf-8");
        return s + " ".repeat(Math.max(0, bytes - len));
      };
      const fixedBytes = 128;
      // Start with a partial redraw showing only the background-agent footer.
      await writeFile(log, padTo("  ← 2 agents · ↓ to manage", fixedBytes));
      const record = {
        pid,
        cli: "claude",
        prompt: "",
        cwd: testHome,
        log_file: log,
        fifo_file: fifo,
        status: "active" as const,
        exit_code: null,
        exit_reason: null,
        started_at: Date.now(),
      };
      await appendGlobalPid(record);
      // Deterministically populate the incremental composer cache at fixedBytes,
      // then overwrite the log in place at the exact same byte length so the
      // cached renderer stays stale until the reset deadline drops it.
      expect((await readComposerState(record)).kind).toBe("unknown");
      await writeFile(
        log,
        padTo("\x1b[2J\x1b[H─────\r\n❯ \r\n─────\r\n  ← 2 agents · ↓ to manage", fixedBytes),
      );
      expect((await readComposerState(record)).kind).toBe("unknown");

      await enqueuePending({
        pid,
        queuedAt: Date.now(),
        fifoPath: fifo,
        fullBody: "fixture message",
        trailing: "",
        identity: "fixture message",
        record: { from: null, to: { pid, cli: "claude", cwd: testHome }, body: "fixture message" },
      });
      const lock = path.join(testHome, ".agent-yes", "pending", `${pid}.drainer`);
      let resets = 0;
      const drain = cmdSendDrain([String(pid)], {
        pollBaseMs: 20,
        pollCapMs: 40,
        rendererResetMs: 80,
        onRendererReset: () => {
          resets++;
        },
      });

      // Crossing the reset deadline drops the stale cache, replays the log
      // fresh, and delivers with no second send or manual restart.
      expect(await drain).toBe(0);
      expect(resets).toBeGreaterThanOrEqual(1);
      expect(await readFile(fifo, "utf-8")).toBe("fixture message");
      expect(await listPending(pid)).toEqual([]);
      await expect(readFile(lock)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps polling past the reset deadline without repeatedly resetting an unchanged log",
    async () => {
      const { cmdSendDrain } = await loadModule();
      const { enqueuePending, listPending, readPending } = await import("./composerGuard.ts");
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      const pid = process.pid;
      const fifo = path.join(testHome, "input");
      const log = path.join(testHome, "composer.raw.log");
      await writeFile(fifo, "");
      // A partial redraw shows the background-agent footer but no composer.
      await writeFile(log, "  ← 2 agents · ↓ to manage");
      await appendGlobalPid({
        pid,
        cli: "claude",
        prompt: "",
        cwd: testHome,
        log_file: log,
        fifo_file: fifo,
        status: "active",
        exit_code: null,
        exit_reason: null,
        started_at: Date.now(),
      });
      const message = await enqueuePending({
        pid,
        queuedAt: Date.now(),
        fifoPath: fifo,
        fullBody: "fixture message",
        trailing: "",
        identity: "fixture message",
        record: { from: null, to: { pid, cli: "claude", cwd: testHome }, body: "fixture message" },
      });
      const name = `${message.id}.json`;
      const lock = path.join(testHome, ".agent-yes", "pending", `${pid}.drainer`);
      let settled = false;
      let resets = 0;
      let resolveFirstReset!: () => void;
      const firstReset = new Promise<void>((r) => (resolveFirstReset = r));
      const drain = cmdSendDrain([String(pid)], {
        pollBaseMs: 20,
        pollCapMs: 40,
        rendererResetMs: 50,
        onRendererReset: () => {
          resets++;
          if (resets === 1) resolveFirstReset();
        },
      }).finally(() => {
        settled = true;
      });

      // Wait for the first reset, then across several more reset intervals
      // while the log is unchanged: the drainer must stay alive and reset at most once.
      await firstReset;
      await new Promise((r) => setTimeout(r, 180));
      expect(settled).toBe(false);
      expect(resets).toBe(1);
      expect((await readFile(lock, "utf-8")).trim()).toBe(String(pid));
      expect(await listPending(pid)).toEqual([name]);
      expect(await readPending(pid, name)).toEqual(message);
      expect(await readFile(fifo, "utf-8")).toBe("");

      // Once a sparse visible empty prompt appears, the same drainer delivers
      // the queued message with no second send and no manual restart.
      appendFileSync(log, "\x1b[2J\x1b[H─────\r\n❯ \r\n─────\r\n  ← 2 agents · ↓ to manage");
      expect(await drain).toBe(0);
      expect(await readFile(fifo, "utf-8")).toBe("fixture message");
      expect(await listPending(pid)).toEqual([]);
      await expect(readFile(lock)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not reset a cached renderer while it sees an active draft",
    async () => {
      const { cmdSendDrain } = await loadModule();
      const { enqueuePending, listPending } = await import("./composerGuard.ts");
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      const pid = process.pid;
      const fifo = path.join(testHome, "input");
      const log = path.join(testHome, "composer-draft.raw.log");
      await writeFile(fifo, "");
      await writeFile(
        log,
        "\x1b[2J\x1b[H─────\r\n❯ keep typing\r\n─────\r\n  ← 2 agents · ↓ to manage",
      );
      await appendGlobalPid({
        pid,
        cli: "claude",
        prompt: "",
        cwd: testHome,
        log_file: log,
        fifo_file: fifo,
        status: "active",
        exit_code: null,
        exit_reason: null,
        started_at: Date.now(),
      });
      await enqueuePending({
        pid,
        queuedAt: Date.now(),
        fifoPath: fifo,
        fullBody: "fixture message",
        trailing: "",
        identity: "fixture message",
        interrupt: true,
        record: { from: null, to: { pid, cli: "claude", cwd: testHome }, body: "fixture message" },
      });
      const lock = path.join(testHome, ".agent-yes", "pending", `${pid}.drainer`);
      let resets = 0;
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      try {
        const drain = cmdSendDrain([String(pid)], {
          pollBaseMs: 20,
          pollCapMs: 40,
          rendererResetMs: 60,
          onRendererReset: () => {
            resets++;
          },
        });

        // Append partial redraws while the draft stays active across multiple
        // reset deadlines: the cached renderer must not be dropped.
        await new Promise((r) => setTimeout(r, 100));
        appendFileSync(log, "\x1b[2;3Hkeep typing more");
        await new Promise((r) => setTimeout(r, 140));
        expect(resets).toBe(0);
        expect(await readFile(fifo, "utf-8")).toBe("");

        // Once the draft clears to an empty prompt, the drainer delivers.
        appendFileSync(log, "\x1b[2J\x1b[H─────\r\n❯ \r\n─────\r\n  ← 2 agents · ↓ to manage");
        expect(await drain).toBe(0);
        expect(resets).toBe(0);
        expect(await readFile(fifo, "utf-8")).toBe("fixture message");
        expect(await listPending(pid)).toEqual([]);
        await expect(readFile(lock)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        stderr.mockRestore();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "refreshes the cached renderer before resetting when a draft appears after an unknown poll",
    async () => {
      const { cmdSendDrain, readComposerState } = await loadModule();
      const { enqueuePending, listPending } = await import("./composerGuard.ts");
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      const pid = process.pid;
      const fifo = path.join(testHome, "input");
      const log = path.join(testHome, "composer-unknown-to-draft.raw.log");
      await writeFile(fifo, "");
      await writeFile(log, "  ← 2 agents · ↓ to manage");
      const record = {
        pid,
        cli: "claude",
        prompt: "",
        cwd: testHome,
        log_file: log,
        fifo_file: fifo,
        status: "active" as const,
        exit_code: null,
        exit_reason: null,
        started_at: Date.now(),
      };
      await appendGlobalPid(record);
      // Pre-warm the cache on the initial unknown screen so poll 1 completes immediately.
      expect((await readComposerState(record)).kind).toBe("unknown");
      await enqueuePending({
        pid,
        queuedAt: Date.now(),
        fifoPath: fifo,
        fullBody: "fixture message",
        trailing: "",
        identity: "fixture message",
        interrupt: true,
        record: { from: null, to: { pid, cli: "claude", cwd: testHome }, body: "fixture message" },
      });
      const lock = path.join(testHome, ".agent-yes", "pending", `${pid}.drainer`);
      let resets = 0;
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      try {
        const drain = cmdSendDrain([String(pid)], {
          pollBaseMs: 180,
          pollCapMs: 180,
          rendererResetMs: 100,
          onRendererReset: () => {
            resets++;
          },
        });

        // Wait for the drainer lock + poll 1 (unknown) to enter the 180ms backoff,
        // then append a draft before poll 2 crosses rendererResetMs (100ms).
        await new Promise((r) => setTimeout(r, 90));
        appendFileSync(
          log,
          "\x1b[2J\x1b[H─────\r\n❯ draft arrived before reset\r\n─────\r\n  ← 2 agents · ↓ to manage",
        );
        // Let poll 2 cross the reset deadline and refresh the cached renderer.
        await new Promise((r) => setTimeout(r, 220));
        expect(resets).toBe(0);
        expect(await readFile(fifo, "utf-8")).toBe("");

        // Once the draft clears, the drainer delivers with zero renderer resets.
        appendFileSync(log, "\x1b[2J\x1b[H─────\r\n❯ \r\n─────\r\n  ← 2 agents · ↓ to manage");
        expect(await drain).toBe(0);
        expect(resets).toBe(0);
        expect(await readFile(fifo, "utf-8")).toBe("fixture message");
        expect(await listPending(pid)).toEqual([]);
        await expect(readFile(lock)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        stderr.mockRestore();
      }
    },
  );
});

describe("readComposerState on a lane idle for hours", { timeout: 60_000 }, () => {
  // A renderer that addresses rows absolutely and re-emits only the rows that
  // changed: the full frame (both rules, the empty prompt) is drawn once, then
  // >32 KB of redraws touch only transcript rows, an old "❯" turn among them.
  const COLS = 200;
  const GRAY = "\x1b[38;2;153;153;153m";
  const at = (row: number, text: string) => `\x1b[${row};1H\x1b[2K${text}`;
  function idleLog(composer: string, staleBox?: string, bytes = 200 * 1024): string {
    const screen: string[] = [];
    for (let i = 0; i < 38; i++) screen.push(`● step ${i}: lorem ipsum dolor sit amet`);
    screen.push("❯ please summarise the plan");
    for (let i = 0; i < 7; i++) screen.push(`  answer line ${i}: sed do eiusmod tempor`);
    screen.push(
      `${GRAY}${"─".repeat(COLS)}\x1b[0m`,
      `❯ ${composer}`,
      `${GRAY}${"─".repeat(COLS)}\x1b[0m`,
    );
    screen.push(`${GRAY}  ? for shortcuts\x1b[0m`);
    let log = "\x1b[2J" + screen.map((t, i) => at(i + 1, t)).join("") + "\x1b[48;3H";
    for (let k = 0; log.length < bytes; k++) {
      for (let r = 39; r <= 46; r++) log += at(r, screen[r - 1]! + (r === 46 ? ` ${k % 10}` : ""));
      // A fragment of an older frame's box, still holding what was typed then.
      if (staleBox !== undefined)
        log +=
          at(30, `${GRAY}${"─".repeat(COLS)}\x1b[0m`) +
          at(31, `❯ ${staleBox}`) +
          at(32, `${GRAY}${"─".repeat(COLS)}\x1b[0m`);
      log += "\x1b[48;3H";
    }
    return log;
  }
  let logs = 0;
  async function stateOf(log: string, cli = "claude", windows?: number[]) {
    const { readComposerState } = await loadModule();
    const file = path.join(testHome, `${1111 + logs++}.raw.log`);
    await writeFile(file, log);
    return readComposerState({ pid: 1111, cli, log_file: file } as never, windows);
  }

  // A codex screen whose input box holds a whole `ay send` envelope, taller than
  // a draft may be for the box to count as on screen.
  function codexEnvelopeLog(withDraft: boolean | "plain" = true): string {
    const rows = ["• done: committed, not pushed", ""];
    if (withDraft === "plain") {
      rows.push("› a long pasted note");
      for (let i = 0; i < 12; i++) rows.push(`  - note ${i}`);
    } else if (withDraft) {
      rows.push(
        '› <ay-msg 1a2b3c4d from claude alice@box:/repo/alpha:main#1111 — reply: ay send 1111 "...">',
      );
      for (let i = 0; i < 12; i++) rows.push(`  - note ${i}`);
      rows.push("  </ay-msg 1a2b3c4d>");
    } else rows.push("› ");
    rows.push("", "  gpt-x default · ~/repo", "  ? for shortcuts");
    return "\x1b[2J" + rows.map((t, i) => at(50 - rows.length + i + 1, t)).join("");
  }

  it("reads ay's own tall envelope in a codex box as a draft it owns, not hidden", async () => {
    expect(await stateOf(codexEnvelopeLog(), "codex")).toEqual({
      kind: "draft",
      chars: expect.any(Number),
      own: "1a2b3c4d",
    });
  });

  describe("submitStableDraft", () => {
    async function setup(draft: string) {
      const { submitStableDraft } = await loadModule();
      const n = 2000 + logs++;
      const log_file = path.join(testHome, `${n}.raw.log`);
      const fifo_file = path.join(testHome, `${n}.fifo`);
      await writeFile(log_file, idleLog(draft));
      await writeFile(fifo_file, "");
      const record = { pid: n, cli: "claude", log_file, fifo_file } as never;
      return { submitStableDraft, record, log_file, fifo_file };
    }

    // writeToIpc connects to a named pipe on Windows; this fake FIFO is a plain file.
    it.skipIf(process.platform === "win32")(
      "submits a draft that is unchanged at every check, then sees the box clear",
      async () => {
        const { submitStableDraft, record, log_file, fifo_file } = await setup("btw how");
        const waits: number[] = [];
        const sent = await submitStableDraft(record, [1, 2, 4, 8], async (ms) => {
          waits.push(ms);
          // Once Enter has been written, the CLI redraws an empty box.
          if ((await readFile(fifo_file, "utf-8")).includes("\r"))
            await writeFile(log_file, idleLog(""));
        });
        expect(sent).toBe(true);
        expect(waits.slice(0, 4)).toEqual([1, 2, 4, 8]);
        expect(await readFile(fifo_file, "utf-8")).toBe("\r");
      },
    );

    it("leaves a draft alone when it changes between checks (someone is typing)", async () => {
      const { submitStableDraft, record, log_file, fifo_file } = await setup("btw how");
      let n = 0;
      const sent = await submitStableDraft(record, [1, 2, 4, 8], async () => {
        if (++n === 2) await writeFile(log_file, idleLog("btw how are you"));
      });
      expect(sent).toBe(false);
      expect(await readFile(fifo_file, "utf-8")).toBe("");
    });

    it("leaves a tall draft alone when an upper line above the last 8 rows changes", async () => {
      const { readComposerState, submitStableDraft } = await loadModule();
      const id = 2000 + logs++;
      const log_file = path.join(testHome, `${id}.raw.log`);
      const fifo_file = path.join(testHome, `${id}.fifo`);
      const rule = `${GRAY}${"─".repeat(COLS)}\x1b[0m`;
      const tallDraft = (firstLine: string) =>
        [
          "\x1b[2J\x1b[H",
          rule,
          `❯ ${firstLine}`,
          ...Array.from({ length: 8 }, (_, i) => `  line ${i + 1}`),
          rule,
          `${GRAY}  ? for shortcuts\x1b[0m`,
        ].join("\r\n");
      await writeFile(log_file, tallDraft("draft head v1"));
      await writeFile(fifo_file, "");
      const record = { pid: id, cli: "claude", log_file, fifo_file } as never;
      expect((await readComposerState(record)).kind).toBe("draft");
      let n = 0;
      const sent = await submitStableDraft(record, [1, 2, 4, 8], async () => {
        if (++n === 2) appendFileSync(log_file, tallDraft("draft head v2"));
      });
      expect(sent).toBe(false);
      expect(await readFile(fifo_file, "utf-8")).toBe("");
    });

    it("leaves a tall Codex draft alone when a line >8 rows up above a ›-prefixed continuation changes", async () => {
      const { readComposerState, submitStableDraft } = await loadModule();
      const id = 2000 + logs++;
      const log_file = path.join(testHome, `${id}.raw.log`);
      const fifo_file = path.join(testHome, `${id}.fifo`);
      const codexDraft = (firstLine: string) =>
        "\x1b[2J" +
        [
          at(37, "• done: ready"),
          at(39, `› ${firstLine}`),
          ...Array.from({ length: 6 }, (_, i) => at(40 + i, `  line ${i + 1}`)),
          at(46, "› quoted continuation"),
          at(49, "  gpt-x default · ~/repo"),
          at(50, "  ? for shortcuts"),
        ].join("");
      await writeFile(log_file, codexDraft("first line v1"));
      await writeFile(fifo_file, "");
      const record = { pid: id, cli: "codex", log_file, fifo_file } as never;
      expect((await readComposerState(record)).kind).toBe("draft");
      let n = 0;
      const sent = await submitStableDraft(record, [1, 2, 4, 8], async () => {
        if (++n === 2) appendFileSync(log_file, codexDraft("first line v2"));
      });
      expect(sent).toBe(false);
      expect(await readFile(fifo_file, "utf-8")).toBe("");
    });

    it("leaves a blank-separated tall Codex draft alone when its first paragraph changes", async () => {
      const { readComposerState, submitStableDraft } = await loadModule();
      const id = 2000 + logs++;
      const log_file = path.join(testHome, `${id}.raw.log`);
      const fifo_file = path.join(testHome, `${id}.fifo`);
      const codexDraft = (head: string) =>
        "\x1b[2J" +
        [
          at(30, "• finished turn output"),
          at(32, `› ${head}`),
          ...Array.from({ length: 4 }, (_, i) => at(33 + i, `  first ${i + 1}`)),
          at(38, "› second paragraph"),
          ...Array.from({ length: 6 }, (_, i) => at(39 + i, `  second ${i + 1}`)),
          at(49, "  gpt-x default · ~/repo"),
          at(50, "  ? for shortcuts"),
        ].join("");
      await writeFile(log_file, codexDraft("head v1"));
      await writeFile(fifo_file, "");
      const record = { pid: id, cli: "codex", log_file, fifo_file } as never;
      expect((await readComposerState(record)).kind).toBe("draft");
      let n = 0;
      const sent = await submitStableDraft(record, [1, 2, 4, 8], async () => {
        if (++n === 2) appendFileSync(log_file, codexDraft("head v2"));
      });
      expect(sent).toBe(false);
      expect(await readFile(fifo_file, "utf-8")).toBe("");
    });

    it("leaves a three-paragraph tall Codex draft alone when its first or middle paragraph changes", async () => {
      const { readComposerState, submitStableDraft } = await loadModule();
      for (const edited of ["first", "middle"]) {
        const id = 2000 + logs++;
        const log_file = path.join(testHome, `${id}.raw.log`);
        const fifo_file = path.join(testHome, `${id}.fifo`);
        const codexDraft = (v: string) =>
          "\x1b[2J" +
          [
            at(20, "• finished turn output"),
            at(22, `› first ${edited === "first" ? v : "v1"}`),
            at(24, `plain middle ${edited === "middle" ? v : "v1"}`),
            at(26, "› quoted paragraph"),
            ...Array.from({ length: 8 }, (_, i) => at(27 + i, `  quoted ${i + 1}`)),
            at(49, "  gpt-x default · ~/repo"),
            at(50, "  ? for shortcuts"),
          ].join("");
        await writeFile(log_file, codexDraft("v1"));
        await writeFile(fifo_file, "");
        const record = { pid: id, cli: "codex", log_file, fifo_file } as never;
        expect((await readComposerState(record)).kind).toBe("draft");
        let n = 0;
        const sent = await submitStableDraft(record, [1, 2, 4, 8], async () => {
          if (++n === 2) appendFileSync(log_file, codexDraft("v2"));
        });
        expect(sent).toBe(false);
        expect(await readFile(fifo_file, "utf-8")).toBe("");
      }
    });

    it("leaves a tall Codex draft alone when its opening paragraph above a bulleted paragraph changes", async () => {
      const { readComposerState, submitStableDraft } = await loadModule();
      const id = 2000 + logs++;
      const log_file = path.join(testHome, `${id}.raw.log`);
      const fifo_file = path.join(testHome, `${id}.fifo`);
      const codexDraft = (v: string) =>
        "\x1b[2J" +
        [
          at(20, "• finished turn output"),
          at(22, `› opening ${v}`),
          at(24, "  • bulleted draft item"),
          at(26, "› continuation"),
          ...Array.from({ length: 8 }, (_, i) => at(27 + i, `  more ${i + 1}`)),
          at(49, "  gpt-x default · ~/repo"),
          at(50, "  ? for shortcuts"),
        ].join("");
      await writeFile(log_file, codexDraft("v1"));
      await writeFile(fifo_file, "");
      const record = { pid: id, cli: "codex", log_file, fifo_file } as never;
      expect((await readComposerState(record)).kind).toBe("draft");
      let n = 0;
      const sent = await submitStableDraft(record, [1, 2, 4, 8], async () => {
        if (++n === 2) appendFileSync(log_file, codexDraft("v2"));
      });
      expect(sent).toBe(false);
      expect(await readFile(fifo_file, "utf-8")).toBe("");
    });

    it("never presses Enter on a permission dialog found on a sparse viewport", async () => {
      const { submitStableDraft } = await loadModule();
      const id = 2000 + logs++;
      const log_file = path.join(testHome, `${id}.raw.log`);
      const fifo_file = path.join(testHome, `${id}.fifo`);
      const rule = `${GRAY}${"─".repeat(COLS)}\x1b[0m`;
      await writeFile(
        log_file,
        "\x1b[2J\x1b[H" +
          [
            "  Running tool… (esc to interrupt)",
            rule,
            "❯ ",
            rule,
            "  > Yes, I trust this folder",
            "    No, exit",
          ].join("\r\n"),
      );
      await writeFile(fifo_file, "");
      const record = { pid: id, cli: "claude", log_file, fifo_file } as never;
      const waits: number[] = [];
      expect(
        await submitStableDraft(record, [1, 2, 4, 8], async (ms) => {
          waits.push(ms);
        }),
      ).toBe(false);
      expect(waits).toEqual([]);
      expect(await readFile(fifo_file, "utf-8")).toBe("");
    });

    // writeToIpc connects to a named pipe on Windows; this fake FIFO is a plain file.
    it.skipIf(process.platform === "win32")(
      "submits a stable Codex draft although unrelated output changes above a blank separator",
      async () => {
        const { submitStableDraft } = await loadModule();
        const id = 2000 + logs++;
        const log_file = path.join(testHome, `${id}.raw.log`);
        const fifo_file = path.join(testHome, `${id}.fifo`);
        const codexScreen = (stream: string, draft = true) =>
          "\x1b[2J" +
          [
            at(10, stream),
            at(37, `• streaming ${stream}`),
            ...(draft ? [at(39, "› stable draft"), at(40, "  second line")] : [at(39, "›")]),
            at(49, "  gpt-x default · ~/repo"),
            at(50, "  ? for shortcuts"),
          ].join("");
        await writeFile(log_file, codexScreen("tick 0"));
        await writeFile(fifo_file, "");
        const record = { pid: id, cli: "codex", log_file, fifo_file } as never;
        let n = 0;
        const sent = await submitStableDraft(record, [1, 2, 4, 8], async () => {
          if ((await readFile(fifo_file, "utf-8")).includes("\r"))
            await writeFile(log_file, codexScreen("tick 9", false));
          else await writeFile(log_file, codexScreen(`tick ${++n}`));
        });
        expect(sent).toBe(true);
        expect(await readFile(fifo_file, "utf-8")).toBe("\r");
      },
    );

    it.skipIf(process.platform === "win32")(
      "submits ay's own envelope left in a codex box at once, without the stability waits",
      async () => {
        const { submitStableDraft } = await loadModule();
        const n = 2000 + logs++;
        const log_file = path.join(testHome, `${n}.raw.log`);
        const fifo_file = path.join(testHome, `${n}.fifo`);
        await writeFile(log_file, codexEnvelopeLog());
        await writeFile(fifo_file, "");
        const record = { pid: n, cli: "codex", log_file, fifo_file } as never;
        const waits: number[] = [];
        const sent = await submitStableDraft(record, [1, 2, 4, 8], async (ms) => {
          waits.push(ms);
          if ((await readFile(fifo_file, "utf-8")).includes("\r"))
            await writeFile(log_file, codexEnvelopeLog(false));
        });
        expect(sent).toBe(true);
        expect(waits.slice(0, 4)).not.toEqual([1, 2, 4, 8]);
        expect(await readFile(fifo_file, "utf-8")).toBe("\r");
      },
    );

    it.skipIf(process.platform === "win32")(
      "submits a tall draft that reads hidden only after twice the wait",
      async () => {
        const { submitStableDraft } = await loadModule();
        const n = 2000 + logs++;
        const log_file = path.join(testHome, `${n}.raw.log`);
        const fifo_file = path.join(testHome, `${n}.fifo`);
        await writeFile(log_file, codexEnvelopeLog("plain"));
        await writeFile(fifo_file, "");
        const record = { pid: n, cli: "codex", log_file, fifo_file } as never;
        const waits: number[] = [];
        const sent = await submitStableDraft(record, [1, 2, 4, 8], async (ms) => {
          waits.push(ms);
          if ((await readFile(fifo_file, "utf-8")).includes("\r"))
            await writeFile(log_file, codexEnvelopeLog(false));
        });
        expect(sent).toBe(true);
        expect(waits.slice(0, 5)).toEqual([1, 2, 4, 8, 15]);
        expect(await readFile(fifo_file, "utf-8")).toBe("\r");
      },
    );

    it("does nothing for an empty box", async () => {
      const { submitStableDraft, record, fifo_file } = await setup("");
      expect(await submitStableDraft(record, [1], async () => {})).toBe(false);
      expect(await readFile(fifo_file, "utf-8")).toBe("");
    });
  });

  it("reads the empty composer drawn before the last 32 KB, not the transcript", async () => {
    // The 32 KB tail alone renders the old turn as the prompt and its answer as a draft.
    expect(await stateOf(idleLog(""))).toEqual({ kind: "empty", ghost: false });
  });

  it("searches as far back as `ay read` renders before giving up on the box", async () => {
    const { COMPOSER_WINDOWS, MAX_RENDER_BYTES } = await loadModule();
    expect(COMPOSER_WINDOWS.at(-1)).toBe(MAX_RENDER_BYTES);
    // Scaled down: windows that stop short of the box report it hidden, one more
    // that reaches it reads the empty composer.
    const log = idleLog("", undefined, 300 * 1024);
    expect((await stateOf(log, "claude", [32 * 1024, 64 * 1024])).kind).toBe("hidden");
    expect(await stateOf(log, "claude", [32 * 1024, 64 * 1024, 512 * 1024])).toEqual({
      kind: "empty",
      ghost: false,
    });
  });

  it("does not stop at an older box that history was drawn under", async () => {
    expect(await stateOf(idleLog("", "old draft"))).toEqual({ kind: "empty", ghost: false });
  });

  it("still reads a typed draft in that composer", async () => {
    expect(await stateOf(idleLog("btw how"))).toEqual({ kind: "draft", chars: 6 });
  });

  it("widens past a top-of-viewport box in the 32 KB tail to find a real draft at the bottom", async () => {
    const rule = `${GRAY}${"─".repeat(COLS)}\x1b[0m`;
    // Real draft at rows 47–49 drawn before the last 32 KB, followed by >32 KB
    // of absolute-position redraws of an empty box at rows 1–3.
    let log =
      "\x1b[2J" +
      at(47, rule) +
      at(48, "❯ btw how") +
      at(49, rule) +
      at(50, `${GRAY}  ? for shortcuts\x1b[0m`);
    for (let k = 0; log.length < 48 * 1024; k++) {
      log += at(1, rule) + at(2, "❯ ") + at(3, rule) + at(4, `${GRAY}  status ${k % 10}\x1b[0m`);
    }
    expect(await stateOf(log)).toEqual({ kind: "draft", chars: 6 });
  });

  it("keeps the sparse viewport fallback when stale menu text sits above an empty Claude box", async () => {
    const rule = `${GRAY}${"─".repeat(COLS)}\x1b[0m`;
    const log =
      "\x1b[2J\x1b[H" +
      ["  > Yes, I trust this folder", "  ❯ 1. Review", rule, "❯ ", rule].join("\r\n");
    expect(await stateOf(log)).toEqual({ kind: "empty", ghost: false });
  });

  it("rejects the sparse viewport fallback for a boxed menu whose cursor row is the prompt row", async () => {
    const rule = `${GRAY}${"─".repeat(COLS)}\x1b[0m`;
    const log =
      "\x1b[2J\x1b[H" +
      [rule, "❯ 1. Yes", "  2. No", rule, "  > Yes, I trust this folder"].join("\r\n");
    expect((await stateOf(log)).kind).not.toBe("empty");
  });

  it("rejects the sparse viewport fallback when a permission dialog sits below an empty Claude box", async () => {
    const rule = `${GRAY}${"─".repeat(COLS)}\x1b[0m`;
    const log =
      "\x1b[2J\x1b[H" +
      [
        "  Running tool… (esc to interrupt)",
        rule,
        "❯ ",
        rule,
        "  > Yes, I trust this folder",
        "    No, exit",
      ].join("\r\n");
    expect((await stateOf(log)).kind).not.toBe("empty");
  });

  it("reads an ordinary boxed draft starting with `1. ` as a draft, not a dialog", async () => {
    const rule = `${GRAY}${"─".repeat(COLS)}\x1b[0m`;
    const log =
      "\x1b[2J\x1b[H" +
      ["  Running tool… (esc to interrupt)", rule, "❯ 1. Review the changes", rule].join("\r\n");
    const state = await stateOf(log);
    expect(state.kind).toBe("draft");
    expect(state).not.toHaveProperty("picker");
  });

  it("blocks a boxed numbered permission menu with no trust banner, but not a lone `1.` draft", async () => {
    const rule = `${GRAY}${"─".repeat(COLS)}\x1b[0m`;
    const menu = "\x1b[2J\x1b[H" + [rule, "❯ 1. Allow", "  2. Deny", rule].join("\r\n");
    expect(await stateOf(menu)).toMatchObject({ kind: "hidden", picker: true });
    const lone = "\x1b[2J\x1b[H" + [rule, "❯ 1. Review the changes", rule].join("\r\n");
    expect((await stateOf(lone)).kind).toBe("draft");
  });

  it("reads a two-item numbered boxed draft as a draft, a boxed Allow/Deny menu as blocked", async () => {
    const rule = `${GRAY}${"─".repeat(COLS)}\x1b[0m`;
    const draft =
      "\x1b[2J\x1b[H" +
      [rule, "❯ 1. Review the changes", "  2. Run the tests", rule, "  ? for shortcuts"].join(
        "\r\n",
      );
    const st = await stateOf(draft);
    expect(st.kind).toBe("draft");
    expect(st).not.toHaveProperty("picker");
    const menu =
      "\x1b[2J\x1b[H" + [rule, "❯ 1. Allow", "  2. Deny", rule, "  Esc to cancel"].join("\r\n");
    expect(await stateOf(menu)).toMatchObject({ kind: "hidden", picker: true });
  });

  it("fails closed on an unrecognised boxed choice menu, whatever its wording", async () => {
    const rule = `${GRAY}${"─".repeat(COLS)}\x1b[0m`;
    const menu = "\x1b[2J\x1b[H" + [rule, "❯ 1. Continue", "  2. Exit", rule].join("\r\n");
    expect(await stateOf(menu)).toMatchObject({ kind: "hidden", picker: true });
  });

  it("ignores history above the box: an earlier 'permission' mention never blocks a real draft", async () => {
    const rule = `${GRAY}${"─".repeat(COLS)}\x1b[0m`;
    const log =
      "\x1b[2J\x1b[H" +
      [
        "  The permission model works like this",
        rule,
        "❯ 1. Review the changes",
        "  2. Run the tests",
        rule,
        "  ? for shortcuts",
      ].join("\r\n");
    const state = await stateOf(log);
    expect(state.kind).toBe("draft");
    expect(state).not.toHaveProperty("picker");
  });

  it("blocks a boxed trust dialog whose cursor row matches a configured pattern", async () => {
    const rule = `${GRAY}${"─".repeat(COLS)}\x1b[0m`;
    const log =
      "\x1b[2J\x1b[H" + [rule, "❯ Yes, I trust this folder", "  No, exit", rule].join("\r\n");
    expect(await stateOf(log)).toMatchObject({ kind: "hidden", picker: true });
  });

  it("blocks a boxed selection dialog whose chrome sits inside the box", async () => {
    const rule = `${GRAY}${"─".repeat(COLS)}\x1b[0m`;
    const log =
      "\x1b[2J\x1b[H" + [rule, "❯ Continue", "  Exit", "  Enter to select", rule].join("\r\n");
    expect(await stateOf(log)).toMatchObject({ kind: "hidden", picker: true });
  });

  it("blocks an unnumbered boxed selection dialog identified by its dialog footer", async () => {
    const rule = `${GRAY}${"─".repeat(COLS)}\x1b[0m`;
    const log =
      "\x1b[2J\x1b[H" + [rule, "❯ Continue", "  Exit", rule, "  Enter to select"].join("\r\n");
    expect(await stateOf(log)).toMatchObject({ kind: "hidden", picker: true });
  });

  it("parks behind a sparse numbered permission menu drawn under an empty Claude box", async () => {
    const rule = `${GRAY}${"─".repeat(COLS)}\x1b[0m`;
    const log =
      "\x1b[2J\x1b[H" +
      ["  Running tool… (esc to interrupt)", rule, "❯ ", rule, "❯ 1. Allow", "  2. Deny"].join(
        "\r\n",
      );
    expect(await stateOf(log)).toMatchObject({ kind: "hidden", picker: true });
  });

  it("reads a Claude screen that never shows its box as hidden, not as a draft", async () => {
    const turn = "❯ please summarise the plan\r\n  answer: sed do eiusmod tempor\r\n";
    expect(await stateOf(turn.repeat(3000))).toEqual({
      kind: "hidden",
      reason: "its input box is not on screen",
    });
    // Codex has no rule, but a prompt row with no footer under it is history too.
    expect((await stateOf(turn.repeat(3000), "codex")).kind).toBe("hidden");
  });

  // agy: past turns are a rule over a `> …` row, like its input row; the box is
  // followed by a task list, a rule and the footer. The full frame is drawn once,
  // then >32 KB of redraws touch only the last past turn, the tasks and the footer.
  function agyIdleLog(composer: string, bytes = 200 * 1024): string {
    const rule = `${GRAY}${"─".repeat(COLS)}\x1b[0m`;
    const screen: string[] = [];
    for (let i = 0; i < 30; i++) screen.push(`  step ${i}: lorem ipsum dolor sit amet`);
    screen.push(rule, "> please summarise the plan", "  answer 1", "  answer 2", "  answer 3");
    screen.push("", rule, `> ${composer}`, rule);
    screen.push("  ● [10:00:00] build", "  ● [10:01:00] test", "  ↓ 3 more", rule);
    screen.push(`${GRAY}? for shortcuts\x1b[0m`);
    const redrawn = new Set([31, 32, 33, 34, 35, 40, 41, 42, 44]);
    let log = "\x1b[2J" + screen.map((t, i) => at(i + 1, t)).join("") + "\x1b[38;3H";
    for (let k = 0; log.length < bytes; k++) {
      for (const r of redrawn) log += at(r, screen[r - 1]! + (r === 42 ? ` ${k % 10}` : ""));
      log += "\x1b[38;3H";
    }
    return log;
  }

  // An agy dialog (the model list a bare `/model` opens) drawn under its empty
  // input box, or the completion list under a half-typed slash command.
  function agyPickerLog(composer: string): string {
    const rule = `${GRAY}${"─".repeat(COLS)}\x1b[0m`;
    const rows = ["  step 1: lorem ipsum", "", rule, `> ${composer}`, rule];
    if (composer) rows.push("> /model  Set a model", "  /mcp    Manage servers", "");
    else
      rows.push(
        "Switch Model",
        "",
        "  Search:",
        `          ${"─".repeat(20)}`,
        "",
        "> Model X  (current)",
        "  Model Y",
        "",
      );
    rows.push(
      composer
        ? "  ↑/↓ Navigate · enter Select · tab Complete"
        : "Keyboard: ↑/↓ Navigate  enter Select  esc Go Back",
      `${GRAY}                         auto · Model X · low\x1b[0m`,
    );
    return "\x1b[2J" + rows.map((t, i) => at(50 - rows.length + i + 1, t)).join("");
  }

  it("parks behind an agy dialog under its empty box instead of typing into it", async () => {
    expect(await stateOf(agyPickerLog(""), "agy")).toEqual({
      kind: "hidden",
      reason: "a selection dialog is open under its input box",
      picker: true,
    });
    // A half-typed slash command with its completion list stays a draft.
    expect(await stateOf(agyPickerLog("/mo"), "agy")).toEqual({
      kind: "draft",
      chars: 3,
      picker: true,
    });
  });

  it("never presses Enter on an open agy picker for its owner", async () => {
    const { submitStableDraft } = await loadModule();
    for (const composer of ["", "/mo"]) {
      const n = 2000 + logs++;
      const log_file = path.join(testHome, `${n}.raw.log`);
      const fifo_file = path.join(testHome, `${n}.fifo`);
      await writeFile(log_file, agyPickerLog(composer));
      await writeFile(fifo_file, "");
      const record = { pid: n, cli: "agy", log_file, fifo_file } as never;
      const waits: number[] = [];
      const sent = await submitStableDraft(record, [1, 2, 4, 8], async (ms) => {
        waits.push(ms);
      });
      expect(sent).toBe(false);
      expect(waits).toEqual([]);
      expect(await readFile(fifo_file, "utf-8")).toBe("");
    }
  });

  it("reads agy's empty box drawn before the last 32 KB, not a past `>` turn", async () => {
    // The 32 KB tail alone shows the past turn as the prompt and its answer as a draft.
    expect(await stateOf(agyIdleLog(""), "agy")).toEqual({ kind: "empty", ghost: false });
  });

  it("still reads a typed draft in agy's box", async () => {
    expect(await stateOf(agyIdleLog("btw how"), "agy")).toEqual({ kind: "draft", chars: 6 });
  });

  it("follows what is appended after the first reading, and a truncated log", async () => {
    const { readComposerState } = await loadModule();
    const file = path.join(testHome, "2222.raw.log");
    const record = { pid: 2222, cli: "claude", log_file: file } as never;
    await writeFile(file, idleLog(""));
    expect(await readComposerState(record)).toEqual({ kind: "empty", ghost: false });
    appendFileSync(file, at(48, "❯ btw how"));
    expect(await readComposerState(record)).toEqual({ kind: "draft", chars: 6 });
    appendFileSync(file, at(48, "❯ "));
    expect(await readComposerState(record)).toEqual({ kind: "empty", ghost: false });
    const box = `${GRAY}${"─".repeat(COLS)}\x1b[0m\r\n❯ hi\r\n${GRAY}${"─".repeat(COLS)}\x1b[0m\r\n`;
    await writeFile(file, "x\r\n".repeat(100) + box);
    expect(await readComposerState(record)).toEqual({ kind: "draft", chars: 2 });
  });

  it("keeps a typed draft on screen in the 32 KB tail", async () => {
    const box = `${GRAY}${"─".repeat(COLS)}\x1b[0m\r\n❯ btw how\r\n${GRAY}${"─".repeat(COLS)}\x1b[0m\r\n`;
    expect(await stateOf("x\r\n".repeat(20000) + box)).toEqual({ kind: "draft", chars: 6 });
  });
});

// A plain shell (cmd, bash, an ssh session) has no composer row. Its evidence
// of a submitted raw send is the echoed command line followed by a NEW prompt;
// the same text on the final line is the command typed but not yet entered.
// Without this every `ay send --raw` to a shell reported NOT SUBMITTED (exit 1)
// after the command had visibly run.
describe("inspectSubmission: shells without a composer", () => {
  it("counts an echoed command above a fresh prompt as submitted", async () => {
    const { inspectSubmission } = await loadModule();
    const ran = ["alice@box:~/repo$ echo PIPE_OK_1", "PIPE_OK_1", "", "alice@box:~/repo$ "];
    expect(inspectSubmission(ran, "echo PIPE_OK_1")).toMatchObject({
      submission: "submitted",
      retry: false,
      transcriptMatches: 1,
      composerVisible: false,
      inComposer: false,
    });
  });

  it("does not count the command while it is still on the last line, nor a wrapped message", async () => {
    const { inspectSubmission } = await loadModule();
    const typed = ["alice@box:~/repo$ ls", "a  b", "alice@box:~/repo$ echo PIPE_OK_1"];
    expect(inspectSubmission(typed, "echo PIPE_OK_1").submission).toBe("not-submitted");
    expect(inspectSubmission(typed, "echo PIPE_OK_1").retry).toBe(false);
    const wrapped = ["alice@box:~/repo$ <ay-msg abc12345 from x>", "hi", "alice@box:~/repo$ "];
    expect(inspectSubmission(wrapped, "<ay-msg abc12345 from x>").submission).toBe("not-submitted");
    expect(inspectSubmission(["alice@box:~/repo$ "], "echo PIPE_OK_1").submission).toBe(
      "not-submitted",
    );
  });
});

describe("ay send: a target blocked at a prompt", () => {
  it("names the prompt as the park reason, with its question", async () => {
    const { promptParkReason } = await loadModule();
    expect(promptParkReason({ state: "needs_input", question: "Do you want to proceed?" })).toBe(
      "it is waiting at a prompt (needs_input): Do you want to proceed?",
    );
    expect(promptParkReason({ state: "needs_input", question: null })).toBe(
      "it is waiting at a prompt (needs_input)",
    );
  });

  it("is not a reason for any other state", async () => {
    const { promptParkReason } = await loadModule();
    for (const state of ["active", "idle", "stuck", "stopped", "unreachable"])
      expect(promptParkReason({ state, question: "x?" })).toBeNull();
    expect(promptParkReason(null)).toBeNull();
  });

  it("exits 6 (distinct from 4) and tells the sender how to unblock it", async () => {
    const { SEND_EXIT_NEEDS_INPUT, SEND_EXIT_QUEUED, blockedPromptHint } = await loadModule();
    expect(SEND_EXIT_NEEDS_INPUT).toBe(6);
    expect(SEND_EXIT_NEEDS_INPUT).not.toBe(SEND_EXIT_QUEUED);
    const hint = blockedPromptHint(1111);
    expect(hint).toMatch(/blocked at a prompt/);
    expect(hint).toMatch(/ay select 1111 <N>/);
    expect(hint).toMatch(/delivered once it clears/);
  });

  it("recommends ay select only for numbered menus", async () => {
    const { blockedPromptHint } = await loadModule();
    const unnumbered = blockedPromptHint(1111, false);
    expect(unnumbered).not.toMatch(/ay select/);
    expect(unnumbered).toMatch(/ay key 1111 enter/);
    expect(unnumbered).toMatch(/ay attach 1111/);
    expect(blockedPromptHint(1111, true)).toMatch(/ay select 1111 <N>/);
  });

  it("treats a fresh empty composer below a historical numbered line as not blocked", async () => {
    const { readComposerState } = await loadModule();
    const dir = await mkdtemp(path.join(tmpdir(), "ay-composer-"));
    const file = path.join(dir, "1111.raw.log");
    await writeFile(
      file,
      "\x1b[2J" +
        [
          "\u203a 1. old prompt",
          "  answer to the old prompt",
          "",
          "\u203a ",
          "",
          "  gpt-5 default \u00b7 /repo/alpha",
        ]
          .map((t, i) => `\x1b[${40 + i};1H${t}`)
          .join(""),
    );
    const state = await readComposerState({ pid: 1111, cli: "codex", log_file: file } as never);
    expect(state, JSON.stringify(state)).toMatchObject({ kind: "empty" });
  });

  it("reads a typed draft below a historical numbered line as a draft, not a blocked prompt", async () => {
    const { readComposerState } = await loadModule();
    const dir = await mkdtemp(path.join(tmpdir(), "ay-composer-"));
    const file = path.join(dir, "1111.raw.log");
    await writeFile(
      file,
      "\x1b[2J" +
        [
          "\u203a 1. old prompt",
          "  answer to the old prompt",
          "",
          "\u203a half typed",
          "",
          "  gpt-5 default \u00b7 /repo/alpha",
        ]
          .map((t, i) => `\x1b[${40 + i};1H${t}`)
          .join(""),
    );
    const state = await readComposerState({ pid: 1111, cli: "codex", log_file: file } as never);
    expect(state.kind).toBe("draft");
  });

  async function menuRecord(cli: string, rows: string[]) {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-composer-"));
    const file = path.join(dir, "1111.raw.log");
    await writeFile(file, "\x1b[2J" + rows.map((t, i) => `\x1b[${40 + i};1H${t}`).join(""));
    return { pid: 1111, cli, log_file: file } as never;
  }

  it("treats unnumbered needsInput cursors as the menu, not a composer", async () => {
    const { composerIsMenuCursor } = await loadModule();
    for (const rows of [
      ["Do you trust the files in this folder?", "\u276f Yes, I trust this folder", "  No, exit"],
      ["Choose the text style", "\u276f \u2714 Dark mode", "  Light mode"],
    ]) {
      expect(await composerIsMenuCursor(await menuRecord("claude", rows))).toBe(true);
    }
  });

  it("does not read a lone boxed `❯ 1. ...` draft as a menu cursor, but keeps a real menu", async () => {
    const { composerIsMenuCursor } = await loadModule();
    const rule = "\u2500".repeat(40);
    const draft = await menuRecord("claude", [
      "  done with the last step",
      rule,
      "\u276f 1. Review the changes",
      rule,
      "  ? for shortcuts",
    ]);
    expect(await composerIsMenuCursor(draft)).toBe(false);
    const menu = await menuRecord("claude", [
      "Do you want to proceed?",
      "\u276f 1. Allow",
      "  2. Deny",
      "  Esc to cancel",
    ]);
    expect(await composerIsMenuCursor(menu)).toBe(true);
  });

  it("never reads an inverse-highlighted numbered menu cursor as a free composer", async () => {
    const { composerIsMenuCursor, readComposerState } = await loadModule();
    const record = await menuRecord("claude", [
      "Do you want to proceed?",
      "\x1b[7m\u276f 1. Yes\x1b[0m",
      "  2. No",
      "  Esc to cancel",
    ]);
    // Whatever kind the composer reader assigns, the drainer must see a live menu.
    expect(await composerIsMenuCursor(record)).toBe(true);
    expect(["empty", "unknown", "hidden", "draft"]).toContain(
      (await readComposerState(record)).kind,
    );
  });

  it("never presses Enter on a live numbered menu that reads as a draft", async () => {
    const { submitStableDraft, readComposerState, composerIsMenuCursor } = await loadModule();
    const dir = await mkdtemp(path.join(tmpdir(), "ay-menu-draft-"));
    const n = 4321;
    const fifo_file = path.join(dir, `${n}.fifo`);
    await writeFile(fifo_file, "");
    const base = await menuRecord("codex", [
      "Do you want to proceed?",
      "\u276f 1. Yes",
      "  2. No",
      "",
      "  ? for shortcuts",
    ]);
    const record = { ...(base as object), pid: n, fifo_file } as never;
    expect(await composerIsMenuCursor(record)).toBe(true);
    expect((await readComposerState(record)).kind).toBe("draft");
    const sent = await submitStableDraft(record, [1, 2, 4, 8], async () => {});
    expect(sent).toBe(false);
    expect(await readFile(fifo_file, "utf-8")).toBe("");
    await rm(dir, { recursive: true, force: true });
  });

  it("parks an initial send at an OpenCode permission dialog instead of pasting into it", async () => {
    const { enterDialogShown } = await loadModule();
    const dir = await mkdtemp(path.join(tmpdir(), "ay-opencode-"));
    try {
      const dialog = path.join(dir, "dialog.log");
      const ready = path.join(dir, "ready.log");
      await writeFile(
        dialog,
        "\x1b[2J\x1b[H\u25b3 Permission required\r\n  Access external directory /repo/alpha\r\n  Allow once  Allow always  Reject\r\n",
      );
      await writeFile(ready, "\x1b[2J\x1b[H  Build the thing\r\n\r\n  tab agents\r\n");
      expect(await enterDialogShown(dialog, "opencode")).toBe(true);
      expect(await enterDialogShown(ready, "opencode")).toBe(false);
      expect(await enterDialogShown(undefined, "opencode")).toBe(false);

      // End to end: `ay send` exits 6 (blocked at a prompt) and writes nothing.
      const { spawnSync } = await import("child_process");
      const fs = await import("fs");
      const fifo = path.join(dir, "stdin.fifo");
      if (process.platform === "win32" || spawnSync("mkfifo", [fifo]).status !== 0) return;
      const readFd = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      try {
        const { appendGlobalPid } = await import("./globalPidIndex.ts");
        await appendGlobalPid({
          pid: process.pid,
          cli: "opencode",
          prompt: "dialog-test",
          cwd: process.cwd(),
          log_file: dialog,
          fifo_file: fifo,
          status: "active",
          exit_code: null,
          exit_reason: null,
          started_at: Date.now(),
        });
        const mod = await loadModule();
        const orig = process.stderr.write.bind(process.stderr);
        (process.stderr as any).write = () => true;
        let code: number | null;
        try {
          code = await mod.runSubcommand(["bun", "cli.js", "send", String(process.pid), "hello"]);
        } finally {
          process.stderr.write = orig;
        }
        expect(code).toBe(mod.SEND_EXIT_NEEDS_INPUT);
        const buf = Buffer.alloc(64);
        let got = 0;
        try {
          got = fs.readSync(readFd, buf, 0, 64, null);
        } catch {}
        expect(got).toBe(0);
      } finally {
        fs.closeSync(readFd);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("drains an OpenCode message once its confirm dialog gives way to the ready screen", async () => {
    const { promptStillShown } = await loadModule();
    const dir = await mkdtemp(path.join(tmpdir(), "ay-opencode-"));
    try {
      const dialog = path.join(dir, "dialog.log");
      const ready = path.join(dir, "ready.log");
      await writeFile(
        dialog,
        "\x1b[2J\x1b[H  Confirm   Cancel                      \u21c6 select  enter confirm\r\n",
      );
      await writeFile(
        ready,
        "\x1b[2J\x1b[H  Build the thing\r\n\r\n  tab agents  ctrl+p commands\r\n",
      );
      expect(await promptStillShown(dialog, "opencode")).toBe(true);
      expect(await promptStillShown(ready, "opencode")).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps stdin streaming running when batches are parked at a prompt (exit 6)", async () => {
    const { SEND_EXIT_NEEDS_INPUT, SEND_EXIT_QUEUED, streamSendBatches } = await loadModule();
    const sent: string[] = [];
    const results = [SEND_EXIT_NEEDS_INPUT, SEND_EXIT_QUEUED, 0];
    async function* chunks() {
      yield "first\n";
      await new Promise((r) => setTimeout(r, 20));
      yield "second\n";
      await new Promise((r) => setTimeout(r, 20));
      yield "third\n";
    }
    const code = await streamSendBatches(
      chunks(),
      async (body) => {
        sent.push(body);
        return results.shift() ?? 0;
      },
      (body) => body.split("\n").length <= 2,
      { debounceMs: 5, maxWaitMs: 15 },
    );
    expect(sent).toEqual(["first\n", "second\n", "third\n"]);
    expect(code).toBe(SEND_EXIT_NEEDS_INPUT);
  });
});

describe("subcommands quota-wait state", () => {
  const at = (h: number, m: number) => new Date(2026, 0, 1, h, m).getTime();
  const rec = (over: any) => ({
    pid: process.pid,
    cli: "agy",
    prompt: null,
    cwd: "/repo/alpha",
    log_file: null,
    fifo_file: null,
    status: "active",
    exit_code: null,
    exit_reason: null,
    started_at: Date.now(),
    ...over,
  });

  it("reads an agent waiting out a quota cap as quota-wait, not idle or stuck", async () => {
    const mod = await loadModule();
    const quota_wait = { until: at(15, 20), next_at: at(15, 2), attempt: 1 };
    expect(await mod.deriveLiveState(rec({ quota_wait, unresponsive: true }))).toEqual({
      state: "quota-wait",
      question: null,
    });
    expect((await mod.deriveLiveState(rec({ quota_wait: null }))).state).toBe("active");
  });

  it("labels the wait with the expected recovery and the next resend", async () => {
    const mod = await loadModule();
    expect(mod.quotaWaitLabel({ until: at(15, 20), next_at: at(15, 2), attempt: 0 })).toBe(
      "⏳ quota cap, back ~15:20 (next resend 15:02)",
    );
    expect(mod.quotaWaitLabel({ until: at(9, 5), next_at: at(9, 1), attempt: 3 })).toBe(
      "⏳ quota cap, back ~09:05 (next resend 09:01, 3 failed)",
    );
  });
});

// Windows has no `ps`: the caller's process ancestry is unreadable there, so AGENT_YES_PID can
// never be corroborated and `ay reply` fails closed (env-uncorroborated) by design. Tests that
// need a corroborated identity cannot run on it.
const WINDOWS_NO_PS = process.platform === "win32";

describe("subcommands.cmdReply", () => {
  const envKey = "AGENT_YES_PID";
  let savedEnv: string | undefined;
  let stderr: string[];
  let origErr: typeof process.stderr.write;

  beforeEach(() => {
    savedEnv = process.env[envKey];
    delete process.env[envKey];
    stderr = [];
    origErr = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (s: any) => {
      stderr.push(String(s));
      return true;
    };
  });
  afterEach(() => {
    process.stderr.write = origErr;
    if (savedEnv === undefined) delete process.env[envKey];
    else process.env[envKey] = savedEnv;
  });

  it.skipIf(process.platform === "win32")(
    "a parked reply is dropped, not typed, when its target pid now belongs to another session",
    async () => {
      const { runSubcommand } = await loadModule();
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      const { enqueuePending, listPending } = await import("./composerGuard.ts");
      const pid = process.pid;
      const fifo = path.join(testHome, "recycled.input");
      const log = path.join(testHome, "recycled.raw.log");
      await writeFile(fifo, "");
      await writeFile(log, "\x1b[2J\x1b[H─────\r\n❯ \r\n─────\r\n  ← 2 agents · ↓ to manage");
      const startedAt = Date.now() - 60_000;
      // The pid is now held by a DIFFERENT session than the one addressed.
      await appendGlobalPid({
        pid,
        cli: "claude",
        prompt: "",
        cwd: testHome,
        log_file: log,
        fifo_file: fifo,
        status: "active",
        exit_code: null,
        exit_reason: null,
        started_at: startedAt,
        agent_id: "ee0000000002",
      });
      await enqueuePending({
        pid,
        queuedAt: Date.now(),
        fifoPath: fifo,
        fullBody: "reply for the old session",
        trailing: "",
        identity: "reply for the old session",
        record: { from: null, to: { pid, cli: "claude", cwd: testHome }, body: "reply" },
        expected: { agentId: "ee0000000001", startedAt: startedAt - 120_000 },
      });
      expect(await runSubcommand(["bun", "cli.js", "send-drain", String(pid)])).toBe(0);
      expect(await listPending(pid)).toEqual([]);
      expect(await readFile(fifo, "utf-8")).toBe("");
    },
  );

  it("sessionChanged compares the exact addressed session, ignoring an absent expectation", async () => {
    const { sessionChanged } = await loadModule();
    const live = { agent_id: "ee0000000001", started_at: 1000 };
    expect(sessionChanged(live, undefined)).toBe(false);
    expect(sessionChanged(live, { agentId: "ee0000000001", startedAt: 1000 })).toBe(false);
    expect(sessionChanged(live, { agentId: "ee0000000002" })).toBe(true);
    expect(sessionChanged(live, { startedAt: 999 })).toBe(true);
    expect(sessionChanged({ ...live, agent_id: null }, { agentId: "ee0000000001" })).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "retires a parked reply, writing nothing, when the pid changed session before the drainer ran",
    async () => {
      const { runSubcommand } = await loadModule();
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      const { enqueuePending, listPending } = await import("./composerGuard.ts");
      const { withIpcLock } = await import("./ipcLock.ts");
      const pid = process.pid;
      const fifo = path.join(testHome, "swap.input");
      const log = path.join(testHome, "swap.raw.log");
      await writeFile(fifo, "");
      await writeFile(log, "\x1b[2J\x1b[H─────\r\n❯ \r\n─────\r\n  ← 2 agents · ↓ to manage");
      const startedAt = Date.now() - 60_000;
      const base = {
        pid,
        cli: "claude",
        prompt: "",
        cwd: testHome,
        log_file: log,
        fifo_file: fifo,
        status: "active" as const,
        exit_code: null,
        exit_reason: null,
        started_at: startedAt,
      };
      await appendGlobalPid({ ...base, agent_id: "ee0000000001" });
      await enqueuePending({
        pid,
        queuedAt: Date.now(),
        fifoPath: fifo,
        fullBody: "reply for the first session",
        trailing: "",
        identity: "reply for the first session",
        record: { from: null, to: { pid, cli: "claude", cwd: testHome }, body: "reply" },
        expected: { agentId: "ee0000000001", startedAt },
      });
      // The session changes hands before the drainer looks. (The under-lock re-read is
      // `drainSessionMismatch`, unit-tested above: a lock held by THIS process cannot
      // block an in-process drainer, so the lock window itself is not reproducible here.)
      await withIpcLock(pid, async () => {
        await appendGlobalPid({ ...base, agent_id: "ee0000000002" });
      });
      expect(await runSubcommand(["bun", "cli.js", "send-drain", String(pid)])).toBe(0);
      expect(await listPending(pid)).toEqual([]);
      expect(await readFile(fifo, "utf-8")).toBe("");
    },
  );

  it.skipIf(process.platform === "win32")(
    "send-drain records a retired entry for every pending message dropped when the target exited",
    async () => {
      const { runSubcommand } = await loadModule();
      const { enqueuePending, listPending } = await import("./composerGuard.ts");
      const { readMailbox } = await import("./messageLog.ts");
      const cwd = await mkdtemp(path.join(tmpdir(), "ay-drain-gone-"));
      try {
        const pid = 2147483646; // not a live process
        for (const [i, body] of ["first parked", "second parked"].entries()) {
          await enqueuePending({
            pid,
            queuedAt: Date.now() + i,
            fifoPath: path.join(cwd, "gone.input"),
            fullBody: body,
            trailing: "",
            identity: body,
            record: {
              nonce: `0000000${i + 1}`,
              from: null,
              to: { pid, cli: "claude", cwd },
              body,
            },
          });
        }
        expect(await runSubcommand(["bun", "cli.js", "send-drain", String(pid)])).toBe(1);
        expect(await listPending(pid)).toEqual([]);
        const retired = (await readMailbox(cwd, "inbox")).filter((r) => r.submission === "retired");
        expect(retired.map((r) => r.body).sort()).toEqual(["first parked", "second parked"]);
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
  );

  it("pinnedTargetChanged refuses a pinned send whose pid is gone or changed session", async () => {
    // `withIpcLock` is re-entrant inside one process, so lock contention cannot be
    // staged here; the check cmdSend runs under the lock is tested directly.
    const { pinnedTargetChanged } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const started = Date.now() - 60_000;
    const base = {
      pid: process.pid,
      cli: "claude",
      prompt: null,
      cwd: testHome,
      log_file: null,
      status: "active" as const,
      exit_code: null,
      exit_reason: null,
      started_at: started,
    };
    await appendGlobalPid({ ...base, agent_id: "pe000000bbbb" });
    const pinned = { pid: process.pid, agent_id: "pe000000bbbb", started_at: started };
    expect(await pinnedTargetChanged(pinned)).toBeNull();
    // Recycled pid: same pid, another session identity.
    await appendGlobalPid({ ...base, agent_id: "pe000000cccc" });
    expect(await pinnedTargetChanged(pinned)).toMatch(/different session/);
    // Registration gone entirely.
    expect(await pinnedTargetChanged({ ...pinned, pid: 2147483646 })).toMatch(/is gone/);
  });

  it("pinnedTargetChanged validates a legacy per-dir PID agent that is not in the global index", async () => {
    const { pinnedTargetChanged } = await loadModule();
    const dir = await mkdtemp(path.join(tmpdir(), "ay-legacy-pin-"));
    const cwd0 = process.cwd();
    const started = Date.now() - 60_000;
    try {
      await mkdir(path.join(dir, ".agent-yes"), { recursive: true });
      await writeFile(
        path.join(dir, ".agent-yes", "pid-records.jsonl"),
        JSON.stringify({
          _id: "legacy",
          pid: process.pid,
          cli: "claude",
          cwd: dir,
          status: "active",
          startedAt: started,
        }) + "\n",
      );
      process.chdir(dir);
      const pinned = { pid: process.pid, agent_id: null, started_at: started };
      expect(await pinnedTargetChanged(pinned)).toBeNull();
      expect(await pinnedTargetChanged({ ...pinned, started_at: started - 1000 })).toMatch(
        /different session/,
      );
    } finally {
      process.chdir(cwd0);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("assertPinnedTarget refuses a pinned stream reply or exit request whose target changed", async () => {
    const { assertPinnedTarget } = await loadModule();
    const { appendGlobalPid } = await import("./globalPidIndex.ts");
    const started = Date.now() - 60_000;
    await appendGlobalPid({
      pid: process.pid,
      cli: "claude",
      prompt: null,
      cwd: testHome,
      log_file: null,
      status: "active",
      exit_code: null,
      exit_reason: null,
      started_at: started,
      agent_id: "pe000000bbbb",
    });
    const pinned = { pid: process.pid, agent_id: "pe000000bbbb", started_at: started };
    await expect(assertPinnedTarget(pinned, true)).resolves.toBeUndefined();
    // Another session now holds the pid, or the registration is gone: refuse (both the
    // `sendStream` and `gracefulExitAgent` paths call this before acting).
    await expect(assertPinnedTarget({ ...pinned, agent_id: "pe000000dddd" }, true)).rejects.toThrow(
      /different session.*nothing was sent/,
    );
    await expect(assertPinnedTarget({ ...pinned, pid: 2147483646 }, true)).rejects.toThrow(
      /is gone.*nothing was sent/,
    );
    // An unpinned send is never blocked by this.
    await expect(
      assertPinnedTarget({ ...pinned, pid: 2147483646 }, false),
    ).resolves.toBeUndefined();
  });

  it("drainSessionMismatch treats a missing live registration as a mismatch", async () => {
    const { drainSessionMismatch } = await loadModule();
    const expected = { agentId: "pe000000bbbb", startedAt: 5 };
    expect(drainSessionMismatch(undefined, expected)).toBe(true);
    expect(drainSessionMismatch({ agent_id: "pe000000cccc", started_at: 5 }, expected)).toBe(true);
    expect(drainSessionMismatch({ agent_id: "pe000000bbbb", started_at: 5 }, expected)).toBe(false);
    // Unpinned messages keep draining without a registration check.
    expect(drainSessionMismatch(undefined, undefined)).toBe(false);
  });

  // writeToIpc connects to a named pipe on Windows; this fake FIFO is a plain file.
  it.skipIf(process.platform === "win32")(
    "submitStableDraft will not press Enter for a pinned reply whose registration is gone or changed",
    async () => {
      const { submitStableDraft } = await loadModule();
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      const dir = await mkdtemp(path.join(tmpdir(), "ay-pinned-draft-"));
      try {
        const n = process.pid;
        const log = path.join(dir, "1111.raw.log");
        const fifo_file = path.join(dir, "in.fifo");
        const rule = "\u2500".repeat(40);
        await writeFile(
          log,
          "\x1b[2J" +
            ["  done", rule, "\u276f half-typed reply", rule, "  ? for shortcuts"]
              .map((t, i) => `\x1b[${40 + i};1H${t}`)
              .join(""),
        );
        const started = Date.now() - 60_000;
        const record = {
          pid: n,
          cli: "claude",
          prompt: null,
          cwd: testHome,
          log_file: log,
          fifo_file,
          status: "active" as const,
          exit_code: null,
          exit_reason: null,
          started_at: started,
          agent_id: "pe000000bbbb",
        };
        const expected = { agentId: "pe000000bbbb", startedAt: started };
        // The registration changed session: nothing may be written.
        await appendGlobalPid({ ...record, agent_id: "pe000000cccc" });
        await writeFile(fifo_file, "");
        expect(await submitStableDraft(record as never, [], async () => {}, expected)).toBe(false);
        expect(await readFile(fifo_file, "utf-8")).toBe("");
        // The registration is back to the expected session: the stale draft is submitted.
        await appendGlobalPid({ ...record });
        await submitStableDraft(record as never, [], async () => {}, expected);
        expect(await readFile(fifo_file, "utf-8")).toBe("\r");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("is a manager subcommand (so `cy reply to the email` still reaches the agent)", async () => {
    const mod = await loadModule();
    expect(mod.isSubcommand("reply", true)).toBe(true);
    expect(mod.isSubcommand("reply", false)).toBe(false);
  });

  it("rejects a missing or malformed nonce", async () => {
    const { runSubcommand } = await loadModule();
    expect(await runSubcommand(["bun", "cli.js", "reply"])).toBe(1);
    expect(await runSubcommand(["bun", "cli.js", "reply", "not-a-nonce", "hi"])).toBe(1);
    expect(stderr.join("")).toMatch(/not a message nonce/);
  });

  it("replyCorroborationError accepts only corroborated identities", async () => {
    const { replyCorroborationError } = await loadModule();
    expect(replyCorroborationError("env")).toBeNull();
    expect(replyCorroborationError("ancestry")).toBeNull();
    expect(replyCorroborationError("env-uncorroborated")).toMatch(/not corroborated/);
    expect(replyCorroborationError("env-unverified")).toMatch(/not corroborated/);
  });

  it("ambiguousReplyIdentity flags two live sessions sharing the caller's agent_id", async () => {
    const { ambiguousReplyIdentity } = await loadModule();
    const me = { pid: 1111, agent_id: "dd0000000002" };
    expect(ambiguousReplyIdentity([me], me)).toBeNull();
    expect(ambiguousReplyIdentity([me, { pid: 2222, agent_id: "ee0000000003" }], me)).toBeNull();
    expect(ambiguousReplyIdentity([me, { pid: 2222, agent_id: me.agent_id }], me)).toMatch(
      /2 live agents share agent_id/,
    );
    expect(ambiguousReplyIdentity([], { pid: 1, agent_id: null })).toBeNull();
  });

  it.skipIf(WINDOWS_NO_PS)(
    "refuses to reply when two live agents share the sender's agent_id",
    async () => {
      const { runSubcommand } = await loadModule();
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      const { recordInbox } = await import("./messageLog.ts");
      const cwd = await mkdtemp(path.join(tmpdir(), "ay-reply-dup-"));
      // Duplicates only count while LIVE, so the second holder must be a real process.
      const dupLive = (await import("child_process")).spawn(
        process.execPath,
        ["-e", "setTimeout(() => {}, 30000)"],
        {
          stdio: "ignore",
        },
      );
      try {
        const base = {
          cli: "claude",
          prompt: null,
          cwd,
          log_file: null,
          status: "active" as const,
          exit_code: null,
          exit_reason: null,
          started_at: Date.now() - 60_000,
          agent_id: "dd0000000001",
        };
        await appendGlobalPid({ ...base, pid: process.ppid });
        await appendGlobalPid({ ...base, pid: dupLive.pid! });
        await appendGlobalPid({
          ...base,
          cli: "codex",
          pid: process.pid,
          wrapper_pid: process.ppid,
          parent_pid: null,
          agent_id: "aaaa0000dddd",
        });
        process.env[envKey] = String(process.ppid);
        await recordInbox({
          at: Date.now() - 120_000,
          nonce: "d00d0001",
          from: { pid: process.ppid, cli: "claude", cwd, agent_id: "dd0000000001" },
          to: { pid: process.pid, cli: "codex", cwd, agent_id: "aaaa0000dddd" },
          body: "dup",
          wrapped: true,
        });
        expect(await runSubcommand(["bun", "cli.js", "reply", "d00d0001", "--no-wait", "ok"])).toBe(
          1,
        );
        expect(stderr.join("")).toMatch(/duplicate identity/);
      } finally {
        dupLive.kill();
        await rm(cwd, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(WINDOWS_NO_PS)(
    "a --cwd scope cannot hide a duplicate live sender identity",
    async () => {
      const { runSubcommand } = await loadModule();
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      const { recordInbox } = await import("./messageLog.ts");
      const cwd = await mkdtemp(path.join(tmpdir(), "ay-reply-dup-"));
      // Duplicates only count while LIVE, so the second holder must be a real process.
      const dupLive = (await import("child_process")).spawn(
        process.execPath,
        ["-e", "setTimeout(() => {}, 30000)"],
        {
          stdio: "ignore",
        },
      );
      try {
        const base = {
          cli: "claude",
          prompt: null,
          cwd,
          log_file: null,
          status: "active" as const,
          exit_code: null,
          exit_reason: null,
          started_at: Date.now() - 60_000,
          agent_id: "dd0000000001",
        };
        await appendGlobalPid({ ...base, pid: process.ppid });
        await appendGlobalPid({ ...base, pid: dupLive.pid!, cwd: "/repo/elsewhere" });
        await appendGlobalPid({
          ...base,
          cli: "codex",
          pid: process.pid,
          wrapper_pid: process.ppid,
          parent_pid: null,
          agent_id: "aaaa0000dddd",
        });
        process.env[envKey] = String(process.ppid);
        await recordInbox({
          at: Date.now() - 120_000,
          nonce: "d00d0002",
          from: { pid: process.ppid, cli: "claude", cwd, agent_id: "dd0000000001" },
          to: { pid: process.pid, cli: "codex", cwd, agent_id: "aaaa0000dddd" },
          body: "dup",
          wrapped: true,
        });
        expect(
          await runSubcommand([
            "bun",
            "cli.js",
            "reply",
            "d00d0002",
            "--no-wait",
            "--cwd",
            cwd,
            "ok",
          ]),
        ).toBe(1);
        expect(stderr.join("")).toMatch(/duplicate identity/);
      } finally {
        dupLive.kill();
        await rm(cwd, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(WINDOWS_NO_PS)(
    "waits briefly for a delivery record that is written just after the first read",
    async () => {
      const { runSubcommand } = await loadModule();
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      const { recordInbox } = await import("./messageLog.ts");
      const cwd = await mkdtemp(path.join(tmpdir(), "ay-reply-late-"));
      const savedRetry = process.env.AGENT_YES_REPLY_RETRY_MS;
      process.env.AGENT_YES_REPLY_RETRY_MS = "40";
      try {
        await appendGlobalPid({
          pid: process.pid,
          cli: "codex",
          prompt: null,
          cwd,
          log_file: null,
          status: "active",
          exit_code: null,
          exit_reason: null,
          wrapper_pid: process.ppid,
          parent_pid: null,
          started_at: Date.now() - 60_000,
          agent_id: "aaaa0000eeee",
        });
        process.env[envKey] = String(process.ppid);
        const late = setTimeout(() => {
          void recordInbox({
            at: Date.now(),
            nonce: "1a7e0001",
            from: { pid: 999999, cli: "claude", cwd, agent_id: "bb0000000009" },
            to: { pid: process.pid, cli: "codex", cwd, agent_id: "aaaa0000eeee" },
            body: "late",
            wrapped: true,
          });
        }, 60);
        await runSubcommand(["bun", "cli.js", "reply", "1a7e0001", "--no-wait", "ok"]);
        clearTimeout(late);
        expect(stderr.join("")).not.toMatch(/was delivered to you/);
        expect(stderr.join("")).toMatch(/answering message 1a7e0001/);
      } finally {
        if (savedRetry === undefined) delete process.env.AGENT_YES_REPLY_RETRY_MS;
        else process.env.AGENT_YES_REPLY_RETRY_MS = savedRetry;
        await rm(cwd, { recursive: true, force: true });
      }
    },
  );

  it("--help prints usage and exits 0", async () => {
    const { runSubcommand } = await loadModule();
    const out: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (s: any) => (out.push(String(s)), true);
    try {
      expect(await runSubcommand(["bun", "cli.js", "reply", "--help"])).toBe(0);
    } finally {
      process.stdout.write = orig;
    }
    expect(out.join("")).toMatch(/Usage: ay reply <nonce>/);
  });

  it("refuses outside an agent", async () => {
    const { runSubcommand } = await loadModule();
    expect(await runSubcommand(["bun", "cli.js", "reply", "3f9a1c2e", "hi"])).toBe(1);
    expect(stderr.join("")).toMatch(/run it from inside an agent/);
  });

  it.skipIf(WINDOWS_NO_PS)(
    "explains an unknown nonce, and routes a known one to the sender from the inbox",
    async () => {
      const { runSubcommand } = await loadModule();
      const { appendGlobalPid } = await import("./globalPidIndex.ts");
      const { recordInbox } = await import("./messageLog.ts");
      const cwd = await mkdtemp(path.join(tmpdir(), "ay-reply-"));
      try {
        await appendGlobalPid({
          pid: process.pid,
          cli: "codex",
          prompt: null,
          cwd,
          log_file: null,
          status: "active",
          exit_code: null,
          exit_reason: null,
          started_at: Date.now(),
          wrapper_pid: process.ppid,
          parent_pid: null,
          agent_id: "aaaa0000cccc",
        });
        process.env[envKey] = String(process.ppid);
        expect(await runSubcommand(["bun", "cli.js", "reply", "3f9a1c2e", "hi"])).toBe(1);
        expect(stderr.join("")).toMatch(/no message 3f9a1c2e was delivered to you/);

        await recordInbox({
          at: Date.now(),
          nonce: "3f9a1c2e",
          from: { pid: 999991, cli: "claude", cwd: "/repo/alpha", agent_id: "pe000000bbbb" },
          to: { pid: process.pid, cli: "codex", cwd, agent_id: "aaaa0000cccc" },
          body: "please review",
          wrapped: true,
        });
        stderr.length = 0;
        await runSubcommand(["bun", "cli.js", "reply", "3f9a1c2e", "--no-wait", "done"]);
        // The route was chosen from the inbox record; delivery itself fails here
        // because no such agent is registered — which is exactly what we stub.
        expect(stderr.join("")).toMatch(/answering message 3f9a1c2e → pe000000bbbb/);

        // Remote wire messages lack verified transport provenance, so `ay reply`
        // fails closed and never dispatches automatically.
        await recordInbox({
          at: Date.now(),
          from: { pid: 999992, cli: "claude", cwd: "/repo/remote", agent_id: "re000000eeee" },
          to: { pid: process.pid, cli: "codex", cwd, agent_id: "aaaa0000cccc" },
          body: `<ay-remote-msg-deadbeef from="claude remote@box:/repo:main#999992" reply='ay send fleet:re000000eeee "..."'>\nhi\n</ay-remote-msg-deadbeef>`,
          wrapped: false,
          remote: "wire",
        });
        stderr.length = 0;
        expect(
          await runSubcommand(["bun", "cli.js", "reply", "deadbeef", "--no-wait", "done"]),
        ).toBe(1);
        expect(stderr.join("")).toMatch(/remote delivery without verified transport provenance/);
        expect(stderr.join("")).not.toMatch(/answering message deadbeef/);

        // A legacy local PID reply must require exact PID match and never fall
        // through to another live agent whose agent_id starts with those digits.
        await appendGlobalPid({
          pid: 888888,
          cli: "claude",
          prompt: null,
          cwd,
          log_file: null,
          status: "active",
          exit_code: null,
          exit_reason: null,
          started_at: Date.now(),
          agent_id: "777777abcdef",
        });
        await recordInbox({
          at: Date.now(),
          nonce: "cafe1234",
          from: { pid: 777777, cli: "claude", cwd: "/repo/alpha", agent_id: null },
          to: { pid: process.pid, cli: "codex", cwd, agent_id: "aaaa0000cccc" },
          body: "legacy pid ping",
          wrapped: true,
        });
        stderr.length = 0;
        await expect(
          runSubcommand(["bun", "cli.js", "reply", "cafe1234", "--no-wait", "done"]),
        ).resolves.toBe(1);
        expect(stderr.join("")).toMatch(/no live agent has exact pid 777777/);

        // A legacy PID reply must be refused when the current live process holding
        // that PID started AFTER the message was recorded (recycled sender PID).
        const recycledSentAt = Date.now() - 60_000;
        await appendGlobalPid({
          pid: process.ppid,
          cli: "claude",
          prompt: null,
          cwd,
          log_file: null,
          status: "active",
          exit_code: null,
          exit_reason: null,
          started_at: recycledSentAt + 30_000,
          agent_id: "re9999990000",
        });
        await recordInbox({
          at: recycledSentAt,
          nonce: "babe5678",
          from: { pid: process.ppid, cli: "claude", cwd: "/repo/alpha", agent_id: null },
          to: { pid: process.pid, cli: "codex", cwd, agent_id: "aaaa0000cccc" },
          body: "from earlier pid holder",
          wrapped: true,
        });
        stderr.length = 0;
        await expect(
          runSubcommand(["bun", "cli.js", "reply", "babe5678", "--no-wait", "done"]),
        ).resolves.toBe(1);
        expect(stderr.join("")).toMatch(/restarted\/recycled after the message was sent/);

        // A legacy PID target whose registration carries no start time
        // (started_at 0) cannot be proven older than the message: refuse it.
        const base = {
          cli: "claude",
          prompt: null,
          cwd,
          log_file: null,
          status: "active" as const,
          exit_code: null,
          exit_reason: null,
        };
        await appendGlobalPid({
          ...base,
          pid: process.ppid,
          started_at: 0,
          agent_id: "00aa00000000",
        });
        await recordInbox({
          at: Date.now() - 1000,
          nonce: "0ff00001",
          from: { pid: process.ppid, cli: "claude", cwd: "/repo/alpha", agent_id: null },
          to: { pid: process.pid, cli: "codex", cwd, agent_id: "aaaa0000cccc" },
          body: "no start time",
          wrapped: true,
        });
        stderr.length = 0;
        await expect(
          runSubcommand(["bun", "cli.js", "reply", "0ff00001", "--no-wait", "done"]),
        ).resolves.toBe(1);
        expect(stderr.join("")).toMatch(/no live agent has exact pid/);

        // Two live sessions shared the sender's agent_id; the sender (pid 2_999_998)
        // sent and exited. The surviving sibling was already running when the
        // message was sent, so it must NOT receive the reply.
        await appendGlobalPid({
          ...base,
          pid: process.ppid,
          started_at: Date.now() - 300_000,
          agent_id: "dd0000000002",
        });
        await recordInbox({
          at: Date.now() - 1000,
          nonce: "0ff00003",
          from: { pid: 2_999_998, cli: "claude", cwd: "/repo/alpha", agent_id: "dd0000000002" },
          to: { pid: process.pid, cli: "codex", cwd, agent_id: "aaaa0000cccc" },
          body: "sibling survives",
          wrapped: true,
        });
        stderr.length = 0;
        await expect(
          runSubcommand(["bun", "cli.js", "reply", "0ff00003", "--no-wait", "done"]),
        ).resolves.toBe(1);
        expect(stderr.join("")).toMatch(/no live agent has exact id/);

        // A genuine post-send restart of the same id still gets the reply.
        await recordInbox({
          at: Date.now() - 600_000,
          nonce: "0ff00004",
          from: { pid: 2_999_998, cli: "claude", cwd: "/repo/alpha", agent_id: "dd0000000002" },
          to: { pid: process.pid, cli: "codex", cwd, agent_id: "aaaa0000cccc" },
          body: "sender restarted",
          wrapped: true,
        });
        stderr.length = 0;
        await runSubcommand(["bun", "cli.js", "reply", "0ff00004", "--no-wait", "done"]).catch(
          () => 1,
        );
        expect(stderr.join("")).toMatch(/answering message 0ff00004/);

        // Two live holders of the sender's id, both already running when the message
        // was sent: ambiguous, so refuse instead of filtering the sibling out.
        const sib = (await import("child_process")).spawn(
          process.execPath,
          ["-e", "setTimeout(() => {}, 30000)"],
          { stdio: "ignore" },
        );
        try {
          await appendGlobalPid({
            ...base,
            pid: process.ppid,
            started_at: Date.now() - 300_000,
            agent_id: "dd0000000003",
          });
          await appendGlobalPid({
            ...base,
            pid: sib.pid!,
            started_at: Date.now() - 290_000,
            agent_id: "dd0000000003",
          });
          await recordInbox({
            at: Date.now() - 1000,
            nonce: "0ff00005",
            from: { pid: 2_999_997, cli: "claude", cwd: "/repo/alpha", agent_id: "dd0000000003" },
            to: { pid: process.pid, cli: "codex", cwd, agent_id: "aaaa0000cccc" },
            body: "two predating holders",
            wrapped: true,
          });
          stderr.length = 0;
          await expect(
            runSubcommand(["bun", "cli.js", "reply", "0ff00005", "--no-wait", "done"]),
          ).resolves.toBe(1);
          expect(stderr.join("")).toMatch(/duplicate identity/);
        } finally {
          sib.kill();
        }

        // A dead stale registration sharing the sender's agent_id must not make the
        // identity "duplicate" and block the reply to the sole live restarted session.
        await appendGlobalPid({
          ...base,
          pid: 2_999_999,
          started_at: Date.now() - 120_000,
          agent_id: "dd0000000001",
        });
        await appendGlobalPid({
          ...base,
          pid: process.ppid,
          started_at: Date.now() - 90_000,
          agent_id: "dd0000000001",
        });
        await recordInbox({
          at: Date.now() - 1000,
          nonce: "0ff00002",
          from: { pid: process.ppid, cli: "claude", cwd: "/repo/alpha", agent_id: "dd0000000001" },
          to: { pid: process.pid, cli: "codex", cwd, agent_id: "aaaa0000cccc" },
          body: "restarted sender",
          wrapped: true,
        });
        stderr.length = 0;
        await runSubcommand(["bun", "cli.js", "reply", "0ff00002", "--no-wait", "done"]).catch(
          () => 1,
        );
        expect(stderr.join("")).toMatch(/answering message 0ff00002/);
        expect(stderr.join("")).not.toMatch(/duplicate identity|share agent_id/);
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
  );
});

describe("agy slash commands: picker rows and in-place echoes", () => {
  const RULE = AGY_RULE;
  const BODY = AGY_SLASH_BODY;
  const TYPED = AGY_SLASH_TYPED;
  const RAN = AGY_SLASH_RAN;
  const rows = (texts: string[]) =>
    texts.map((text) => ({
      text,
      cells: [...text].map((ch) => ({ ch, dim: false, inverse: false, colored: false })),
    }));

  it("reads the typed command, not the picker's highlighted item, as the input row", async () => {
    const { composerBoxed, composerPromptRow, classifyComposer } =
      await import("./composerGuard.ts");
    const { inspectSubmission } = await loadModule();
    expect(composerPromptRow(TYPED, "agy")).toBe(3);
    expect(composerBoxed(TYPED, "agy")).toBe(true);
    expect(classifyComposer(rows(TYPED), "agy")).toEqual({
      kind: "draft",
      chars: 20,
      picker: true,
    });
    expect(inspectSubmission(TYPED, BODY, "agy")).toMatchObject({
      submission: "not-submitted",
      retry: true,
      composerVisible: true,
      inComposer: true,
    });
    // The picker a bare `/` opens, highlighted on its first command.
    const slash = [
      RULE,
      "> /",
      RULE,
      "> /add-dir      Add a directory",
      "  /agents       List agents",
    ];
    const menu = [...slash, "", "  ↑/↓ Navigate · enter Select · tab Complete", "? for shortcuts"];
    expect(composerPromptRow(menu, "agy")).toBe(1);
    // Other CLIs keep reading a `>` row as a markdown quote, never a prompt.
    expect(composerPromptRow(TYPED, "claude")).toBe(-1);
  });

  it("counts agy's in-place echo of a slash command as its transcript copy", async () => {
    const { inspectSubmission } = await loadModule();
    expect(inspectSubmission(RAN, BODY, "agy")).toMatchObject({
      submission: "submitted",
      transcriptMatches: 1,
      composerVisible: true,
      inComposer: false,
    });
    // The name alone, with no `⎿` result row under it, is not evidence.
    const bare = ["> /model", "", "some other output", RULE, ">", RULE, "? for shortcuts"];
    expect(inspectSubmission(bare, BODY, "agy").transcriptMatches).toBe(0);
    // Another command's echo is not ours.
    const other = ["> /mode", "  ⎿  Mode set", RULE, ">", RULE, "? for shortcuts"];
    expect(inspectSubmission(other, BODY, "agy").transcriptMatches).toBe(0);
    // A plain message that merely starts like a command name is not a command.
    expect(inspectSubmission(RAN, "model model-x-medium", "agy").transcriptMatches).toBe(0);
  });

  it("parks behind an agy dialog that has replaced the input box", async () => {
    const { classifyComposer, composerPromptRow } = await import("./composerGuard.ts");
    const dialog = [
      "Switch Model",
      "",
      "  Search:",
      `          ${"─".repeat(20)}`,
      "",
      "> Model X     (current)",
      "  Model Y",
      "",
      "Keyboard: ↑/↓ Navigate  ←/→ Effort  enter Select  esc Go Back",
      "",
      "                          auto · Model X · medium",
    ];
    expect(composerPromptRow(dialog, "agy")).toBe(-1);
    expect(classifyComposer(rows(dialog), "agy")).toMatchObject({ kind: "hidden", picker: true });
    // agy keeps its empty input box drawn above the dialog: still the dialog.
    const boxed = [RULE, ">", RULE, ...dialog];
    expect(classifyComposer(rows(boxed), "agy")).toMatchObject({ kind: "hidden", picker: true });
    // A picker left in history above an empty box is closed: the box is empty.
    expect(classifyComposer(rows([...dialog, RULE, ">", RULE, "? for shortcuts"]), "agy")).toEqual({
      kind: "empty",
      ghost: false,
    });
  });

  it("reads a slash command agy is still drawing as ours, without a retry", async () => {
    const { inspectSubmission } = await loadModule();
    // agy pauses mid-command while it recomputes its completion list.
    const drawing = [
      RULE,
      "> /mod",
      RULE,
      "> /model  Set a model",
      "",
      "  ↑/↓ Navigate · enter Select · tab Complete",
      "esc to cancel             auto · Model X · low",
    ];
    expect(inspectSubmission(drawing, "/model", "agy")).toMatchObject({
      submission: "not-submitted",
      retry: false,
      inComposer: true,
    });
    // The whole command keeps its retry.
    const whole = drawing.map((l) => (l === "> /mod" ? "> /model" : l));
    expect(inspectSubmission(whole, "/model", "agy")).toMatchObject({
      retry: true,
      inComposer: true,
    });
    // Only for an agy slash command: a prefix of plain text, or on another CLI, is not ours.
    const plain = [RULE, "> hello", RULE, "? for shortcuts"];
    expect(inspectSubmission(plain, "hello world", "agy").inComposer).toBe(false);
    const claude = ["────────", "❯ /mod", "────────", "  ? for shortcuts"];
    expect(inspectSubmission(claude, "/model", "claude").inComposer).toBe(false);
    // Another command in the box is not ours either.
    expect(inspectSubmission(drawing, "/mcp", "agy").inComposer).toBe(false);
  });

  it("does not take a draft line that quotes the picker hint for a picker", async () => {
    const { classifyComposer, composerPromptRow } = await import("./composerGuard.ts");
    const draft = [
      RULE,
      "> the hint reads:",
      "  ↑/↓ Navigate · enter Select · tab Complete",
      RULE,
      "? for shortcuts",
    ];
    expect(composerPromptRow(draft, "agy")).toBe(1);
    expect(classifyComposer(rows(draft), "agy")).toMatchObject({ kind: "draft" });
  });
});

describe("agy subagent focus and composer guard", () => {
  const RULE = "─".repeat(40);
  const rec = (over: any = {}) => ({
    pid: process.pid,
    cli: "agy",
    prompt: null,
    cwd: "/repo/alpha",
    log_file: null,
    fifo_file: null,
    status: "active",
    exit_code: null,
    exit_reason: null,
    started_at: Date.now(),
    ...over,
  });

  it("detects focused subagent and background-task rows below the agy composer", async () => {
    const { hasAgyFocusedSubagentRow } = await loadModule();
    expect(
      hasAgyFocusedSubagentRow([
        RULE,
        ">",
        RULE,
        "> ● Agent(self: Worker) running step 1",
        RULE,
        "? for shortcuts",
      ]),
    ).toBe(true);
    expect(
      hasAgyFocusedSubagentRow([
        RULE,
        ">",
        RULE,
        "  ● Agent(self: Worker) running step 1",
        "> ● [12:00:00] task build",
        RULE,
        "? for shortcuts",
      ]),
    ).toBe(true);
    expect(
      hasAgyFocusedSubagentRow([
        RULE,
        ">",
        RULE,
        "  ● Agent(self: Worker) running step 1",
        "  ● [12:00:00] task build",
        RULE,
        "? for shortcuts",
      ]),
    ).toBe(false);
    expect(hasAgyFocusedSubagentRow([RULE, "> normal draft text", RULE, "? for shortcuts"])).toBe(
      false,
    );
  });

  it("detects the agy subagent detail viewer overlay without confusing the normal composer", async () => {
    const { isAgySubagentViewer } = await loadModule();
    expect(
      isAgySubagentViewer([
        "Agent(self: Worker)",
        RULE,
        "Running checks...",
        RULE,
        "↑/↓ scroll · shift+k kill · esc back",
      ]),
    ).toBe(true);
    expect(
      isAgySubagentViewer([
        "Agent(self: Worker)",
        RULE,
        "Finished.",
        RULE,
        "shift+k kill · esc back",
      ]),
    ).toBe(true);
    expect(
      isAgySubagentViewer([
        "Agent(self: Worker)",
        RULE,
        "Finished.",
        RULE,
        "↑/↓ scroll · esc back",
      ]),
    ).toBe(true);
    expect(
      isAgySubagentViewer([
        RULE,
        ">",
        RULE,
        "  ● Agent(self: Worker) running",
        RULE,
        "? for shortcuts",
      ]),
    ).toBe(false);
    expect(isAgySubagentViewer([RULE, "> shift+k kill · esc back", RULE, "? for shortcuts"])).toBe(
      false,
    );
  });

  it("ignores focused subagent rows in agy composer prompt and box detection", async () => {
    const { composerBoxed, composerPromptRow } = await import("./composerGuard.ts");
    const { inspectSubmission } = await loadModule();
    const screen = [
      RULE,
      "> normal draft text",
      RULE,
      "> ● Agent(self: Worker) running",
      RULE,
      "? for shortcuts",
    ];
    expect(composerPromptRow(screen, "agy")).toBe(1);
    expect(composerBoxed(screen, "agy")).toBe(true);
    expect(inspectSubmission(screen, "normal draft text", "agy")).toMatchObject({
      submission: "not-submitted",
      composerVisible: true,
      inComposer: true,
    });
  });

  it("exits the agy subagent viewer with Esc and moves focus back to the composer with Up", async () => {
    const { ensureAgyComposerFocus } = await loadModule();
    const frames = [
      ["Agent(self: Worker)", RULE, "Running...", RULE, "shift+k kill · esc back"],
      [
        RULE,
        ">",
        RULE,
        "  ● Agent(self: Helper)",
        "> ● Agent(self: Worker)",
        RULE,
        "? for shortcuts",
      ],
      [
        RULE,
        ">",
        RULE,
        "> ● Agent(self: Helper)",
        "  ● Agent(self: Worker)",
        RULE,
        "? for shortcuts",
      ],
      [
        RULE,
        ">",
        RULE,
        "  ● Agent(self: Helper)",
        "  ● Agent(self: Worker)",
        RULE,
        "? for shortcuts",
      ],
    ];
    let idx = 0;
    const writes: string[] = [];
    const sleeps: number[] = [];

    const changed = await ensureAgyComposerFocus(rec(), "/tmp/fake.fifo", {
      readRows: async () => frames[Math.min(idx++, frames.length - 1)]!,
      write: async (data) => {
        writes.push(data);
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(changed).toBe(true);
    expect(writes).toEqual(["\x1b", "\x1b[A", "\x1b[A"]);
    expect(sleeps).toEqual([120, 100, 100]);
  });

  it("bounds Up presses and no-ops when composer is already focused or CLI is not agy", async () => {
    const { ensureAgyComposerFocus } = await loadModule();
    const stuckScreen = [RULE, ">", RULE, "> ● Agent(self: Worker)", RULE, "? for shortcuts"];
    const writes: string[] = [];

    const changed = await ensureAgyComposerFocus(rec(), "/tmp/fake.fifo", {
      readRows: async () => stuckScreen,
      write: async (data) => {
        writes.push(data);
      },
      sleep: async () => {},
      maxUpPresses: 3,
    });
    expect(changed).toBe(true);
    expect(writes).toEqual(["\x1b[A", "\x1b[A", "\x1b[A"]);

    const idleWrites: string[] = [];
    const normalScreen = [RULE, ">", RULE, "  ● Agent(self: Worker)", RULE, "? for shortcuts"];
    expect(
      await ensureAgyComposerFocus(rec(), "/tmp/fake.fifo", {
        readRows: async () => normalScreen,
        write: async (data) => {
          idleWrites.push(data);
        },
        sleep: async () => {},
      }),
    ).toBe(false);
    expect(idleWrites).toEqual([]);

    expect(
      await ensureAgyComposerFocus(rec({ cli: "claude" }), "/tmp/fake.fifo", {
        readRows: async () => stuckScreen,
        write: async (data) => {
          idleWrites.push(data);
        },
        sleep: async () => {},
      }),
    ).toBe(false);
    expect(idleWrites).toEqual([]);
  });
});

describe("ay attach replay formatting", () => {
  it("keeps TTY colors and resumes live echo inside the composer above the footer", async () => {
    const { renderAttachReplay, formatAttachReplayOutput } = await loadModule();
    const { Terminal } = await import("@xterm/headless");
    const size = { cols: 20, rows: 6 };
    const raw = "\x1b[?1049h\x1b[31mRED\x1b[0m\x1b[4;1H│ >        │\x1b[6;1HF\x1b[4;5H";
    const replay = await renderAttachReplay(Buffer.from(raw), size, true);
    const live = "x\x1b[38;2;1;2;3m界\x1b[0m";
    async function screen(snapshot: string) {
      const term = new Terminal({ ...size, allowProposedApi: true });
      try {
        await new Promise<void>((done) => term.write(snapshot + live, done));
        const buffer = term.buffer.active;
        return {
          red: buffer.getLine(0)?.getCell(0)?.getFgColor(),
          composer: buffer.getLine(3)?.translateToString(true),
          rgb: buffer.getLine(3)?.getCell(5)?.getFgColor(),
          footer: buffer.getLine(5)?.translateToString(true),
          cursor: [buffer.cursorX, buffer.cursorY],
        };
      } finally {
        term.dispose();
      }
    }
    const original = await screen(raw);
    expect(original).toMatchObject({
      red: 1,
      composer: "│ > x界    │",
      rgb: 0x010203,
      footer: "F",
    });
    expect(await screen(formatAttachReplayOutput(replay, true, true))).toEqual(original);
  });

  it("replays at the agent PTY geometry while clamping to a smaller attach viewport", async () => {
    const { renderAttachReplay, formatAttachReplayOutput } = await loadModule();
    const { Terminal } = await import("@xterm/headless");
    // Normal-screen session with cursor on row 2 (0-based 1) and footer on row 8:
    // rowOffset shifts to 1 so the cursor row stays visible at viewport row 0
    // while rows/cols outside the 15x4 viewport are safely clamped.
    const raw =
      "\x1b[1;1H" + "X".repeat(30) + "\x1b[2;1H" + "Y".repeat(25) + "\x1b[8;1HFOOTER\x1b[2;4H";
    const replay = await renderAttachReplay(Buffer.from(raw), { cols: 30, rows: 8 }, true, {
      cols: 15,
      rows: 4,
    });
    const term = new Terminal({ cols: 15, rows: 4, scrollback: 0, allowProposedApi: true });
    try {
      await new Promise<void>((done) =>
        term.write(formatAttachReplayOutput(replay, true, false), done),
      );
      const buf = term.buffer.active;
      expect(buf.getLine(0)?.translateToString(true)).toBe("Y".repeat(15));
      expect(buf.getLine(1)?.translateToString(true)).toBe("");
      expect(buf.getLine(2)?.translateToString(true)).toBe("");
      expect(buf.getLine(3)?.translateToString(true)).toBe("");
      expect([buf.cursorX, buf.cursorY]).toEqual([3, 0]);
    } finally {
      term.dispose();
    }
  });

  it("preserves pending autowrap across the replay-to-live boundary for ASCII and wide glyphs", async () => {
    const { renderAttachReplay, formatAttachReplayOutput } = await loadModule();
    const { Terminal } = await import("@xterm/headless");
    const size = { cols: 10, rows: 4 };

    for (const raw of ["\x1b[32m1234567890\x1b[0m", "\x1b[32m12345678界\x1b[0m"]) {
      const replay = await renderAttachReplay(Buffer.from(raw), size, true, size);
      const live = "Z";

      const run = async (stream: string) => {
        const term = new Terminal({ ...size, scrollback: 0, allowProposedApi: true });
        try {
          await new Promise<void>((done) => term.write(stream, done));
          const buf = term.buffer.active;
          return {
            row0: buf.getLine(0)?.translateToString(true),
            row1: buf.getLine(1)?.translateToString(true),
            fg0: buf.getLine(0)?.getCell(0)?.getFgColor(),
            fg1: buf.getLine(1)?.getCell(0)?.getFgColor(),
            cursor: [buf.cursorX, buf.cursorY],
          };
        } finally {
          term.dispose();
        }
      };

      const original = await run(raw + live);
      expect(original.row1).toBe("Z");
      expect(original.cursor).toEqual([1, 1]);
      expect(await run(formatAttachReplayOutput(replay, true, false) + live)).toEqual(original);
    }
  });

  it("stays top-anchored for truncated alt-screen logs when initialAltScreen is true", async () => {
    const { renderAttachReplay, formatAttachReplayOutput } = await loadModule();
    const { Terminal } = await import("@xterm/headless");
    // Truncated tail slice does NOT contain `\x1b[?1049h` (it appeared only in headBuf).
    const tailOnly = "\x1b[1;1HTUI-HEADER\x1b[8;1HSTATUS\x1b[8;7H";
    const replay = await renderAttachReplay(
      Buffer.from(tailOnly),
      { cols: 20, rows: 8 },
      true,
      { cols: 20, rows: 4 },
      true,
    );
    const term = new Terminal({ cols: 20, rows: 4, scrollback: 0, allowProposedApi: true });
    try {
      await new Promise<void>((done) =>
        term.write(formatAttachReplayOutput(replay, true, true), done),
      );
      const buf = term.buffer.active;
      // Top-anchored at row 0: preserves TUI header instead of shifting rowOffset to bottom rows.
      expect(buf.getLine(0)?.translateToString(true)).toBe("TUI-HEADER");
      expect(buf.getLine(3)?.translateToString(true)).toBe("");
    } finally {
      term.dispose();
    }
  });

  it("preserves active SGR rendition across the replay-to-live boundary including pending-wrap", async () => {
    const { renderAttachReplay, formatAttachReplayOutput } = await loadModule();
    const { Terminal } = await import("@xterm/headless");
    const size = { cols: 10, rows: 4 };

    // Case 1: active red SGR without trailing reset, mid-row.
    // Case 2: active red SGR set without printing a cell.
    // Case 3: active red SGR ending exactly at right margin (pending-wrap path).
    for (const raw of ["\x1b[31mred", "\x1b[31m", "\x1b[31m1234567890"]) {
      const replay = await renderAttachReplay(Buffer.from(raw), size, true, size);
      const live = "more";

      const run = async (stream: string) => {
        const term = new Terminal({ ...size, scrollback: 0, allowProposedApi: true });
        try {
          await new Promise<void>((done) => term.write(stream, done));
          const buf = term.buffer.active;
          const liveRow = raw.endsWith("1234567890") ? 1 : 0;
          const liveCol = raw === "\x1b[31mred" ? 3 : 0;
          const cell = buf.getLine(liveRow)?.getCell(liveCol);
          return {
            row0: buf.getLine(0)?.translateToString(true),
            row1: buf.getLine(1)?.translateToString(true),
            liveChar: cell?.getChars(),
            liveFg: cell?.getFgColor(),
            cursor: [buf.cursorX, buf.cursorY],
          };
        } finally {
          term.dispose();
        }
      };

      const original = await run(raw + live);
      expect(original.liveChar).toBe("m");
      expect(original.liveFg).toBe(1);
      expect(await run(formatAttachReplayOutput(replay, true, false) + live)).toEqual(original);
    }
  });

  it("renders initial attach replay at the terminal's cols and rows", async () => {
    const { renderAttachReplay } = await loadModule();
    const longLine = "A".repeat(45);
    const buf = new TextEncoder().encode(`${longLine}\r\n`);

    const wrapped = await renderAttachReplay(buf, { cols: 20, rows: 10 });
    const lines = wrapped.split("\n");
    expect(lines).toEqual(["A".repeat(20), "A".repeat(20), "A".repeat(5)]);

    const tailed = await renderAttachReplay(buf, { cols: 20, rows: 2 });
    expect(tailed.split("\n")).toEqual(["A".repeat(20), "A".repeat(5)]);
  });

  it("clears screen and homes cursor on TTY without appending an extra newline", async () => {
    const { formatAttachReplayOutput } = await loadModule();
    expect(formatAttachReplayOutput("line1\nline2", true)).toBe("\x1b[2J\x1b[Hline1\nline2");
    expect(formatAttachReplayOutput("", true)).toBe("\x1b[2J\x1b[H");
    expect(formatAttachReplayOutput("line1\nline2", false)).toBe("line1\nline2\n");
    expect(formatAttachReplayOutput("line1\n", false)).toBe("line1\n");
    expect(formatAttachReplayOutput("", false)).toBe("");
  });
});

describe("drainMayDeliver", () => {
  it("releases a prompt-parked message on an unsupported-composer CLI once the prompt clears", async () => {
    const { drainMayDeliver } = await import("./composerGuard.ts");
    // Still at the blocking prompt: keep waiting.
    expect(drainMayDeliver("unknown", true, true)).toBe(false);
    // Prompt cleared, composer unrecognized: deliver instead of stranding forever.
    expect(drainMayDeliver("unknown", true, false)).toBe(true);
    // Not parked at a prompt: an unreadable composer still waits.
    expect(drainMayDeliver("unknown", undefined, false)).toBe(false);
    expect(drainMayDeliver("draft", true, false)).toBe(false);
    expect(drainMayDeliver("hidden", true, false)).toBe(false);
    expect(drainMayDeliver("empty", undefined, false)).toBe(true);
  });
});

describe("prompt-parked drain safety", () => {
  it("keeps a prompt-parked message queued when the log is unreadable", async () => {
    const { promptStillShown } = await import("./subcommands.ts");
    expect(await promptStillShown("/nonexistent/alpha/session.log", "claude")).toBe(true);
    expect(await promptStillShown(undefined, "claude")).toBe(true);
  });

  it("marks earlier queued heads as prompt-parked so they wait for the prompt too", async () => {
    const { enqueuePending, markPendingParkedAtPrompt, listPending, readPending, pendingDir } =
      await import("./composerGuard.ts");
    const { rm } = await import("node:fs/promises");
    const { drainReleaseOk } = await loadModule();
    const pid = 987655;
    const base = {
      pid,
      fifoPath: "/x/fifo",
      fullBody: "b",
      trailing: "\r",
      identity: "b",
      record: {},
    };
    try {
      // An earlier head parked behind someone's draft; a later send parked at a prompt.
      await enqueuePending({ ...base, queuedAt: 1_000 });
      await enqueuePending({ ...base, queuedAt: 2_000, parkedAtPrompt: true });
      await markPendingParkedAtPrompt(pid);
      const names = await listPending(pid);
      expect(names).toHaveLength(2);
      for (const name of names) expect((await readPending(pid, name))?.parkedAtPrompt).toBe(true);
      // Idempotent, and the rewrite leaves no stray files behind.
      await markPendingParkedAtPrompt(pid);
      expect(await listPending(pid)).toEqual(names);

      // The flagged head no longer drains into a still-open prompt on a composerless CLI.
      const dir = await mkdtemp(path.join(tmpdir(), "ay-head-prompt-"));
      const log = path.join(dir, "dialog.log");
      await writeFile(
        log,
        "\x1b[2J\x1b[H\u25b3 Permission required\r\n  Allow once  Allow always  Reject\r\n",
      );
      const opencode = { pid, cli: "opencode", log_file: log } as never;
      expect(await drainReleaseOk(opencode, "empty", undefined)).toBe(true); // before: delivered into it
      expect(await drainReleaseOk(opencode, "empty", true)).toBe(false); // after marking: waits
      await rm(dir, { recursive: true, force: true });
    } finally {
      await rm(pendingDir(pid), { recursive: true, force: true });
    }
  });

  it("blockingDialogOpen sees an auto-answered confirmation dialog, not only needs_input prompts", async () => {
    const { blockingDialogOpen } = await loadModule();
    const dir = await mkdtemp(path.join(tmpdir(), "ay-blocking-dialog-"));
    try {
      const dialog = path.join(dir, "dialog.log");
      const ready = path.join(dir, "ready.log");
      await writeFile(
        dialog,
        "\x1b[2J\x1b[H\u25b3 Permission required\r\n  Allow once  Allow always  Reject\r\n",
      );
      await writeFile(ready, "\x1b[2J\x1b[H  Build the thing\r\n\r\n  tab agents\r\n");
      // OpenCode's permission dialog is an `enter` pattern, not a needsInput one.
      expect(await blockingDialogOpen({ pid: 1, cli: "opencode", log_file: dialog } as never)).toBe(
        true,
      );
      expect(await blockingDialogOpen({ pid: 1, cli: "opencode", log_file: ready } as never)).toBe(
        false,
      );
      expect(await blockingDialogOpen({ pid: 1, cli: "opencode", log_file: null } as never)).toBe(
        false,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("never submits a stable draft next to an open confirmation dialog", async () => {
    const { submitStableDraft } = await loadModule();
    const { readFile } = await import("node:fs/promises");
    const dir = await mkdtemp(path.join(tmpdir(), "ay-stable-dialog-"));
    try {
      const rule = "\u2500".repeat(40);
      const make = async (name: string, rows: string[]) => {
        const log = path.join(dir, `${name}.raw.log`);
        const fifo = path.join(dir, `${name}.fifo`);
        await writeFile(log, "\x1b[2J" + rows.map((t, i) => `\x1b[${40 + i};1H${t}`).join(""));
        await writeFile(fifo, "");
        return {
          record: { pid: 4343, cli: "claude", log_file: log, fifo_file: fifo } as never,
          fifo,
        };
      };
      // Control: a plain stable draft is submitted (Enter written). Writing the Enter needs
      // a real FIFO, which Windows cannot fake with a regular file, so only the refusal
      // below (which never writes) runs there.
      if (process.platform !== "win32") {
        const plain = await make("plain", [
          "  done",
          rule,
          "\u276f half typed",
          rule,
          "  ? for shortcuts",
        ]);
        await submitStableDraft(plain.record, [1], async () => {});
        expect(await readFile(plain.fifo, "utf-8")).toContain("\r");
      }
      // The same draft with Claude's confirmation dialog (an `enter` pattern) on screen is not.
      const dialog = await make("dialog", [
        " > 1. Yes, I trust this folder",
        rule,
        "\u276f half typed",
        rule,
        "  ? for shortcuts",
      ]);
      expect(await submitStableDraft(dialog.record, [1], async () => {})).toBe(false);
      expect(await readFile(dialog.fifo, "utf-8")).toBe("");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("lets a send queued behind a prompt-parked message inherit the flag", async () => {
    const { enqueuePending, pendingParkedAtPrompt } = await import("./composerGuard.ts");
    const pid = 987654;
    const base = {
      pid,
      fifoPath: "/x/fifo",
      fullBody: "b",
      trailing: "\r",
      identity: "b",
      record: {},
    };
    expect(await pendingParkedAtPrompt(pid)).toBe(false);
    await enqueuePending({ ...base, queuedAt: Date.now() });
    expect(await pendingParkedAtPrompt(pid)).toBe(false);
    await enqueuePending({ ...base, queuedAt: Date.now(), parkedAtPrompt: true });
    expect(await pendingParkedAtPrompt(pid)).toBe(true);
    const { rm } = await import("node:fs/promises");
    const { pendingDir } = await import("./composerGuard.ts");
    await rm(pendingDir(pid), { recursive: true, force: true });
  });

  it("does not release a prompt-parked message into an unrecognized or auto-answered dialog", async () => {
    const { promptStillShown } = await import("./subcommands.ts");
    const dir = await mkdtemp(path.join(tmpdir(), "ay-prompt-shown-"));
    try {
      const dialog = path.join(dir, "dialog.log");
      await writeFile(
        dialog,
        "△ Permission required\r\n  Access external directory /repo/alpha\r\n  Allow once  Allow always  Reject\r\n",
      );
      // OpenCode: dialog is under `enter`, and `ready: []` gives no positive evidence.
      expect(await promptStillShown(dialog, "opencode")).toBe(true);
      // Claude: a nonblank screen with no ready marker (unrecognized dialog) is not ready.
      const unknown = path.join(dir, "unknown.log");
      await writeFile(unknown, "Some unrecognized dialog\r\n  [A] accept  [B] decline\r\n");
      expect(await promptStillShown(unknown, "claude")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not drain a partially redrawn Claude screen, but drains OpenCode's ready screen", async () => {
    const { promptStillShown } = await import("./subcommands.ts");
    const { hasSupportedComposer } = await import("./composerGuard.ts");
    const dir = await mkdtemp(path.join(tmpdir(), "ay-prompt-shown-"));
    try {
      const partial = path.join(dir, "partial.log");
      const ready = path.join(dir, "ready.log");
      await writeFile(partial, "\x1b[2J\x1b[H" + "\u2500".repeat(40) + "\r\n");
      await writeFile(
        ready,
        "\x1b[2J\x1b[H  Build the thing\r\n\r\n  tab agents  ctrl+p commands\r\n",
      );
      expect(hasSupportedComposer("claude")).toBe(true);
      expect(hasSupportedComposer("opencode")).toBe(false);
      expect(await promptStillShown(partial, "claude")).toBe(true);
      expect(await promptStillShown(ready, "opencode")).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reads a cursor on a LATER numbered option (`› 2. Cancel`) as a live menu", async () => {
    const { composerIsMenuCursor } = await loadModule();
    const dir = await mkdtemp(path.join(tmpdir(), "ay-menu-later-"));
    try {
      const rows = [
        "Allow this command?",
        "  1. Allow",
        "\u203a 2. Cancel",
        "  gpt-5 default \u00b7 /repo/alpha",
      ];
      const file = path.join(dir, "1111.raw.log");
      await writeFile(file, "\x1b[2J" + rows.map((t, i) => `\x1b[${40 + i};1H${t}`).join(""));
      for (const cli of ["claude", "codex"])
        expect(await composerIsMenuCursor({ pid: 1111, cli, log_file: file } as never)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("releases a prompt-parked Cursor send once its trust dialog gives way to `/ commands`", async () => {
    const { promptStillShown } = await import("./subcommands.ts");
    const { hasSupportedComposer } = await import("./composerGuard.ts");
    for (const cli of ["cursor", "opencode", "grok"]) expect(hasSupportedComposer(cli)).toBe(false);
    for (const cli of ["claude", "codex", "gemini", "agy"])
      expect(hasSupportedComposer(cli)).toBe(true);
    const dir = await mkdtemp(path.join(tmpdir(), "ay-cursor-drain-"));
    try {
      const dialog = path.join(dir, "dialog.log");
      const ready = path.join(dir, "ready.log");
      await writeFile(
        dialog,
        "\x1b[2J\x1b[H  Workspace Trust Required\r\n\r\n  \u25b6 [a] Trust this workspace\r\n  [q] Quit\r\n",
      );
      await writeFile(ready, "\x1b[2J\x1b[H  Cursor Agent\r\n\r\n  / commands\r\n");
      expect(await promptStillShown(dialog, "cursor")).toBe(true);
      expect(await promptStillShown(ready, "cursor")).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("never parks a send at an auto-answered dialog for a CLI with no release path (Amp)", async () => {
    const { enterDialogShown } = await import("./subcommands.ts");
    const dir = await mkdtemp(path.join(tmpdir(), "ay-amp-dialog-"));
    try {
      const log = path.join(dir, "amp.log");
      await writeFile(log, "\x1b[2J\x1b[H  \u2713 Approve running `ls`?\r\n");
      // Amp has no supported composer, no ready pattern and no drain marker.
      expect(await enterDialogShown(log, "amp")).toBe(false);
      // OpenCode has a drain marker, so its dialog still parks.
      const oc = path.join(dir, "oc.log");
      await writeFile(
        oc,
        "\x1b[2J\x1b[H  \u25b3 Permission required\r\n  Allow once  Allow always  Reject\r\n",
      );
      expect(await enterDialogShown(oc, "opencode")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reads a ruleless Codex numbered draft under its footer as a draft, but a menu with dialog chrome as a menu", async () => {
    const { composerIsMenuCursor } = await loadModule();
    const dir = await mkdtemp(path.join(tmpdir(), "ay-codex-draft-"));
    try {
      const write = async (name: string, rows: string[]) => {
        const file = path.join(dir, name);
        await writeFile(file, "\x1b[2J" + rows.map((t, i) => `\x1b[${40 + i};1H${t}`).join(""));
        return { pid: 1111, cli: "codex", log_file: file } as never;
      };
      const draft = await write("draft.log", [
        "  done with the last step",
        "",
        "\u203a 1. First",
        "  2. Second",
        "",
        "  ? for shortcuts                                   100% context left",
      ]);
      expect(await composerIsMenuCursor(draft)).toBe(false);
      const menu = await write("menu.log", [
        "  Would you like to run this command?",
        "\u203a 1. First",
        "  2. Second",
        "",
        "  Esc to cancel",
      ]);
      expect(await composerIsMenuCursor(menu)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "linux")(
    "keeps the recovered-log expected path through the menu-cursor, dialog and prompt checks",
    async () => {
      const { composerIsMenuCursor, enterDialogShown, promptStillShown } = await loadModule();
      const { withLiveLogPath, liveLogExpectedPath } = await import("./liveLogPath.ts");
      const { openSync, closeSync, unlinkSync } = await import("node:fs");
      const dir = await mkdtemp(path.join(tmpdir(), "ay-recovered-log-"));
      const rule = "\u2500".repeat(40);
      const opened: number[] = [];
      // A log whose file was unlinked while its writer keeps the descriptor open: only
      // `/proc/<pid>/fd/<n>` still reaches it, and only with the original path as proof.
      const recover = async (name: string, text: string, cli: string) => {
        const file = path.join(dir, name);
        await writeFile(file, text);
        opened.push(openSync(file, "r"));
        unlinkSync(file);
        const found = await withLiveLogPath({ pid: process.pid, cli, log_file: file } as never);
        expect(liveLogExpectedPath(found)).toBe(file);
        return found as { log_file: string; cli: string; pid: number };
      };
      try {
        const menuRows = [
          "Do you want to proceed?",
          rule,
          "\u276f 1. First item",
          "  2. Second item",
          rule,
          "  Esc to cancel",
        ];
        const menu = await recover(
          "menu.log",
          "\x1b[2J" + menuRows.map((t, i) => `\x1b[${40 + i};1H${t}`).join(""),
          "claude",
        );
        expect(await composerIsMenuCursor(menu as never)).toBe(true);

        const dialog = await recover(
          "dialog.log",
          "\x1b[2J\x1b[H\u25b3 Permission required\r\n  Allow once  Allow always  Reject\r\n",
          "opencode",
        );
        const expected = liveLogExpectedPath(dialog);
        expect(await enterDialogShown(dialog.log_file, "opencode", expected)).toBe(true);
        expect(await promptStillShown(dialog.log_file, "opencode", expected)).toBe(true);

        const ready = await recover(
          "ready.log",
          "\x1b[2J\x1b[H  Build the thing\r\n\r\n  tab agents ctrl+p commands\r\n",
          "opencode",
        );
        // A positive ready marker releases through the recovered path; without the expected
        // path the log is unreadable, which keeps the prompt "shown".
        expect(await promptStillShown(ready.log_file, "opencode", liveLogExpectedPath(ready))).toBe(
          false,
        );
        expect(await promptStillShown(ready.log_file, "opencode")).toBe(true);
      } finally {
        for (const fd of opened) closeSync(fd);
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("matches a line-anchored ready pattern without /m on any row, not just the first", async () => {
    const { promptStillShown } = await loadModule();
    const dir = await mkdtemp(path.join(tmpdir(), "ay-anchored-rows-"));
    try {
      // Copilot's ready marker `^ +> ` has no /m flag: on a joined screen it only matched row 0.
      const filler = Array.from({ length: 5 }, (_, i) => `output row ${i}`);
      const ready = path.join(dir, "ready.log");
      await writeFile(ready, "\x1b[2J\x1b[H" + [...filler, "  > Ask anything"].join("\r\n"));
      expect(await promptStillShown(ready, "copilot")).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reads a boxed multi-line numbered draft under composer footer chrome as a draft", async () => {
    const { composerIsMenuCursor } = await loadModule();
    const dir = await mkdtemp(path.join(tmpdir(), "ay-boxed-draft-"));
    try {
      const rule = "\u2500".repeat(40);
      const write = async (name: string, rows: string[]) => {
        const file = path.join(dir, name);
        await writeFile(file, "\x1b[2J" + rows.map((t, i) => `\x1b[${40 + i};1H${t}`).join(""));
        return { pid: 1111, cli: "claude", log_file: file } as never;
      };
      const draft = await write("draft.log", [
        "  done with the last step",
        rule,
        "\u276f 1. First item",
        "  2. Second item",
        rule,
        "  ? for shortcuts",
      ]);
      expect(await composerIsMenuCursor(draft)).toBe(false);
      // The same box under a DIALOG footer is a live menu.
      const menu = await write("menu.log", [
        "Do you want to proceed?",
        rule,
        "\u276f 1. First item",
        "  2. Second item",
        rule,
        "  Esc to cancel",
      ]);
      expect(await composerIsMenuCursor(menu)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("never releases a prompt-parked OpenCode send into an open dialog behind a stray `›` + separator", async () => {
    const { drainReleaseOk } = await loadModule();
    const dir = await mkdtemp(path.join(tmpdir(), "ay-opencode-stray-"));
    try {
      const rule = "\u2500".repeat(40);
      const write = async (name: string, rows: string[]) => {
        const file = path.join(dir, name);
        await writeFile(file, "\x1b[2J" + rows.map((t, i) => `\x1b[${40 + i};1H${t}`).join(""));
        return { pid: 1111, cli: "opencode", log_file: file } as never;
      };
      const open = await write("open.log", [
        "\u203a an earlier prompt",
        rule,
        "  \u25b3 Permission required",
        "  Allow once  Allow always  Reject",
      ]);
      // A stray `›` + separator can read as an empty composer (the reader's kind for this
      // exact screen varies); the open dialog must hold a prompt-parked message whichever
      // reading it gets.
      expect(await drainReleaseOk(open, "empty", true)).toBe(false);
      expect(await drainReleaseOk(open, "unknown", true)).toBe(false);
      // Dialog answered and the footer is back: it drains (empty or unknown reading).
      const ready = await write("ready.log", [
        "\u203a an earlier prompt",
        rule,
        "  tab agents  ctrl+p commands",
      ]);
      expect(await drainReleaseOk(ready, "empty", true)).toBe(true);
      expect(await drainReleaseOk(ready, "unknown", true)).toBe(true);
      // Not prompt-parked, or a CLI with a supported composer: the reading alone decides.
      expect(await drainReleaseOk(open, "empty", false)).toBe(true);
      expect(
        await drainReleaseOk({ ...(open as object), cli: "claude" } as never, "empty", true),
      ).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("parks an INITIAL OpenCode send at an open dialog even when a stray `›` + separator reads as a composer", async () => {
    const { initialPromptPark } = await loadModule();
    const dir = await mkdtemp(path.join(tmpdir(), "ay-initial-park-"));
    try {
      const rule = "\u2500".repeat(40);
      const write = async (name: string, cli: string, rows: string[]) => {
        const file = path.join(dir, name);
        await writeFile(file, "\x1b[2J" + rows.map((t, i) => `\x1b[${40 + i};1H${t}`).join(""));
        return { pid: 1111, cli, log_file: file } as never;
      };
      const dialog = [
        "\u203a ",
        rule,
        "  \u25b3 Permission required",
        "  Allow once  Allow always  Reject",
      ];
      const open = await write("open.log", "opencode", dialog);
      // Whatever the composer reader makes of the stray prompt row, the dialog parks it.
      expect(await initialPromptPark(open, null)).toMatch(/confirmation dialog/);
      // A snapshot-detected prompt is not discarded by a false empty/draft reading either.
      expect(await initialPromptPark(open, "it is at a prompt")).toBe("it is at a prompt");
      // Dialog gone, footer back: nothing to park at.
      const ready = await write("ready.log", "opencode", [
        "\u203a ",
        rule,
        "  tab agents  ctrl+p commands",
      ]);
      expect(await initialPromptPark(ready, null)).toBeNull();
      // A CLI with a supported composer still lets a live empty composer clear a stale prompt.
      const idle = await write("idle.log", "claude", [
        "  done",
        rule,
        "\u276f ",
        rule,
        "  ? for shortcuts",
      ]);
      expect(await initialPromptPark(idle, "stale `\u203a 1.` line")).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps waiting on a cleared screen, and releases only on a visible prompt-free screen", async () => {
    const { promptStillShown } = await import("./subcommands.ts");
    const dir = await mkdtemp(path.join(tmpdir(), "ay-prompt-shown-"));
    try {
      const prompt = path.join(dir, "prompt.log");
      const cleared = path.join(dir, "cleared.log");
      const clean = path.join(dir, "clean.log");
      await writeFile(prompt, "May I proceed?\r\n❯ 1. Allow\r\n  2. Cancel\r\n");
      await writeFile(cleared, "earlier text\x1b[2J\x1b[H");
      await writeFile(clean, "all done\r\n? for shortcuts\r\n");
      // Interrupt did not dismiss the prompt: still shown.
      expect(await promptStillShown(prompt, "claude")).toBe(true);
      // Blank screen during a fullscreen redraw: no positive evidence, keep waiting.
      expect(await promptStillShown(cleared, "claude")).toBe(true);
      // Prompt dismissed and the screen has content: a CLI without a composer
      // reader releases on its ready marker...
      const ocReady = path.join(dir, "oc-ready.log");
      await writeFile(
        ocReady,
        "\x1b[2J\x1b[H  Build the thing\r\n\r\n  tab agents  ctrl+p commands\r\n",
      );
      expect(await promptStillShown(ocReady, "opencode")).toBe(false);
      // ...but one with a supported composer needs a positive empty composer.
      expect(await promptStillShown(clean, "claude")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("opencode drain readiness stays out of `ready`", () => {
  it("keeps ready empty so stdin is enabled at startup", async () => {
    const { loadSharedCliDefaults } = await import("./configShared.ts");
    const clis = await loadSharedCliDefaults(import.meta.url);
    expect(clis.opencode?.ready ?? []).toEqual([]);
  });
});

describe("reply dedupe lanes", () => {
  it("keeps identical queued replies to different nonces apart, and a retry together", async () => {
    const { drainDupKey } = await loadModule();
    const from = { agent_id: "alice", pid: 1111 };
    const base = { record: { from, body: "done" } };
    const a = drainDupKey({ ...base, replyNonce: "aaaaaaaa" });
    const b = drainDupKey({ ...base, replyNonce: "bbbbbbbb" });
    expect(a).not.toBeNull();
    expect(a).not.toBe(b);
    expect(drainDupKey({ ...base, replyNonce: "aaaaaaaa" })).toBe(a);
    // A plain send (no nonce) keeps its own lane; streams stay exempt.
    expect(drainDupKey(base)).not.toBe(a);
    expect(drainDupKey({ ...base, dedupe: false })).toBeNull();
  });

  it("treats a mixed-case nonce retry as the same lane", async () => {
    const { composerGuard } = { composerGuard: await import("./composerGuard.ts") };
    const from = { agent_id: "alice", pid: 1111 };
    const lane = (n: string) =>
      composerGuard.dedupeLaneKey(from, composerGuard.normalizeReplyNonce(n));
    expect(lane("ABCDEF12")).toBe(lane("abcdef12"));
  });
});

describe("drainerStartFailedNote", () => {
  it("names the manual drain command", async () => {
    const { drainerStartFailedNote } = await loadModule();
    expect(drainerStartFailedNote(1111)).toBe(
      "ay send: the drainer did not start; run: ay send-drain 1111\n",
    );
  });
});

describe("remote --source bodies", () => {
  it("flattens --source text for a remote harness that types instead of pasting", async () => {
    const { remoteSourceBody } = await loadModule();
    const known = {
      codex: { bracketedPaste: true },
      copilot: {},
    } as Record<string, { bracketedPaste?: boolean } | undefined>;
    const text = "first\nsecond\n/exit\n";
    // A pasting harness keeps its line breaks (one paste, one Enter after it).
    expect(remoteSourceBody(text, "codex", known)).toBe(text);
    // A typing harness (copilot, or an unknown CLI) gets ONE line: no line break can submit.
    for (const cli of ["copilot", "unknown-tui"]) {
      const flat = remoteSourceBody(text, cli, known);
      expect(flat).not.toContain("\n");
      expect(flat).toContain("first");
      expect(flat).toContain("/exit");
    }
  });
});
