import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  binaryOnPath,
  buildSpawnTutorial,
  confirmAgentStarted,
  forkedChildStdin,
  detachedChildEnv,
  predictedLogPath,
  shouldForkNested,
  stripDetachFlag,
  waitForRegistration,
} from "./forkNested";

describe("shouldForkNested", () => {
  it("forks when stdout is not a TTY", () => {
    expect(shouldForkNested({ isTTY: false, ayPid: "1234", attach: false })).toBe(true);
  });

  it("does NOT fork on an interactive TTY (a human running it directly)", () => {
    expect(shouldForkNested({ isTTY: true, ayPid: "1234", attach: false })).toBe(false);
  });

  it("forks on any non-TTY stdout, even without AGENT_YES_PID (scrubbed env, plain pipe)", () => {
    expect(shouldForkNested({ isTTY: false, ayPid: undefined, attach: false })).toBe(true);
    expect(shouldForkNested({ isTTY: false, ayPid: "", attach: false })).toBe(true);
    expect(shouldForkNested({ isTTY: false, attach: false })).toBe(true);
  });

  it("does NOT fork when attach opts out, regardless of context", () => {
    expect(shouldForkNested({ isTTY: false, ayPid: "1234", attach: true })).toBe(false);
  });

  it("--detach forks in any context — a TTY, not nested (e.g. a human over ssh)", () => {
    for (const isTTY of [true, false])
      for (const ayPid of [undefined, "1234"])
        expect(shouldForkNested({ isTTY, ayPid, attach: false, detach: true })).toBe(true);
  });
});

describe("stripDetachFlag", () => {
  it("strips a leading bare --detach", () => {
    expect(stripDetachFlag(["--detach", "claude", "--", "hi"], true)).toEqual({
      ok: true,
      args: ["claude", "--", "hi"],
    });
  });
  it("leaves args alone without any detach token, and never touches prompt text", () => {
    const args = ["claude", "--verbose", "--", "--detach"];
    expect(stripDetachFlag(args, false)).toEqual({ ok: true, args });
    expect(stripDetachFlag(["--detach", "claude", "--", "--detach"], true)).toEqual({
      ok: true,
      args: ["claude", "--", "--detach"],
    });
  });
  it("refuses every other spelling or position yargs could read as detach", () => {
    for (const [args, parsed] of [
      [["--detach=true", "claude"], true],
      [["--detach", "true", "claude"], true],
      [["--detach", "false", "claude"], false],
      [["--no-detach", "claude"], false],
      [["--cli", "claude", "--detach", "--", "hi"], true],
      [["--verbose", "--detach", "claude"], true],
      [["--detach", "--detach", "claude"], true],
      [["--verbose", "--detach=false", "claude"], false],
      [["claude", "--detach"], false], // even after the CLI name: refused, not forwarded
    ] as const) {
      const r = stripDetachFlag([...args], parsed);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/ay --detach <cli>/);
    }
  });
});

describe("waitForRegistration", () => {
  let home: string;
  let prevHome: string | undefined;

  const appendPid = (record: Record<string, unknown>) =>
    appendFileSync(path.join(home, "pids.jsonl"), JSON.stringify(record) + "\n");

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "ay-forknested-"));
    prevHome = process.env.AGENT_YES_HOME;
    process.env.AGENT_YES_HOME = home;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  it("resolves true once the pid registry has a live record for this pid", async () => {
    // Register the pid a poll-tick after the wait starts, like a real spawn.
    setTimeout(
      () =>
        appendPid({
          pid: 111,
          cli: "claude",
          prompt: null,
          cwd: "/tmp",
          log_file: null,
          status: "active",
          exit_code: null,
          exit_reason: null,
          started_at: Date.now(),
        }),
      60,
    );
    const say = vi.fn();
    await expect(waitForRegistration(111, 2000, undefined, say)).resolves.toBe(true);
    expect(say).not.toHaveBeenCalled();
  });

  it("times out false when the agent never registers", async () => {
    await expect(waitForRegistration(222, 120)).resolves.toBe(false);
  });

  it("gives a slow start half a minute, and says after a while which one it is", async () => {
    // Whoever asks for the time gets it a second later than the one before.
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 1000));
    try {
      setTimeout(() => appendPid({ pid: 555, cli: "claude", cwd: "/tmp", status: "active" }), 1000);
      const say = vi.fn();
      await expect(waitForRegistration(555, undefined, undefined, say)).resolves.toBe(true);
      expect(say.mock.calls).toEqual([[expect.stringContaining("ay tail 555")]]);
    } finally {
      clock.mockRestore();
    }
  });

  it("does NOT count a record whose status is already exited", async () => {
    appendPid({
      pid: 333,
      cli: "claude",
      prompt: null,
      cwd: "/tmp",
      log_file: null,
      status: "exited",
      exit_code: 1,
      exit_reason: "crash",
      started_at: Date.now(),
    });
    await expect(waitForRegistration(333, 120)).resolves.toBe(false);
  });

  it("fails fast when aborted() reports the child already died", async () => {
    const start = Date.now();
    await expect(waitForRegistration(444, 5000, () => true)).resolves.toBe(false);
    expect(Date.now() - start).toBeLessThan(1000); // no full-timeout wait
  });
});

describe("confirmAgentStarted", () => {
  let home: string;
  let proj: string;
  let prevHome: string | undefined;

  const appendPid = (record: Record<string, unknown>) =>
    appendFileSync(path.join(home, "pids.jsonl"), JSON.stringify(record) + "\n");

  const live = (pid: number, over: Record<string, unknown> = {}) => ({
    pid,
    cli: "claude",
    prompt: null,
    cwd: proj,
    log_file: null,
    status: "active",
    exit_code: null,
    exit_reason: null,
    started_at: Date.now(),
    ...over,
  });

  /** Write the raw log the wrapper produces once the CLI is really up. */
  const writeRawLog = (pid: number, body = "\x1b[?25l hello") => {
    mkdirSync(path.join(proj, ".agent-yes"), { recursive: true });
    writeFileSync(predictedLogPath(proj, pid), body);
  };

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "ay-confirm-home-"));
    proj = mkdtempSync(path.join(tmpdir(), "ay-confirm-proj-"));
    prevHome = process.env.AGENT_YES_HOME;
    process.env.AGENT_YES_HOME = home;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
    rmSync(proj, { recursive: true, force: true });
  });

  it("fails when the agent flips to exited inside the grace window — the #387 race", async () => {
    appendPid(live(501));
    setTimeout(
      () => appendPid(live(501, { status: "exited", exit_code: 1, exit_reason: "fatal" })),
      60,
    );
    const res = await confirmAgentStarted(501, 2000);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toContain("exited during startup");
      expect(res.reason).toContain("fatal");
      expect(res.reason).toContain("ay tail 501");
    }
  });

  it("puts the agent's own error output in the failure message", async () => {
    const errLog = path.join(proj, "boom.log");
    writeFileSync(errLog, "error: unknown option '--cwd'\n");
    appendPid(
      live(502, { status: "exited", exit_code: 1, exit_reason: "fatal", log_file: errLog }),
    );
    const res = await confirmAgentStarted(502, 300);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("error: unknown option '--cwd'");
  });

  it("reports death even when the agent produced output before dying", async () => {
    writeRawLog(503);
    appendPid(live(503, { status: "exited", exit_code: 1, exit_reason: "fatal" }));
    // Liveness must never outrank the failure check within a tick.
    await expect(confirmAgentStarted(503, 300)).resolves.toMatchObject({ ok: false });
  });

  it("returns early once the raw log proves the CLI is up", async () => {
    appendPid(live(504));
    writeRawLog(504);
    const start = Date.now();
    await expect(confirmAgentStarted(504, 5000)).resolves.toEqual({ ok: true });
    expect(Date.now() - start).toBeLessThan(1000); // did not pay the whole grace
  });

  it("succeeds at the deadline when the agent is alive but quiet", async () => {
    appendPid(live(505));
    await expect(confirmAgentStarted(505, 250)).resolves.toEqual({ ok: true });
  });

  it("fails when aborted() reports the wrapper already died", async () => {
    appendPid(live(506));
    const res = await confirmAgentStarted(506, 5000, () => true);
    expect(res.ok).toBe(false);
  });

  it("fails when the record vanished — compaction drops dead+exited agents", async () => {
    const res = await confirmAgentStarted(507, 300);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("disappeared from the registry");
  });
});

describe("predictedLogPath", () => {
  it("matches the Rust wrapper's <cwd>/.agent-yes/<pid>.raw.log convention", () => {
    expect(predictedLogPath("/home/u/proj", 4242)).toBe(
      path.join("/home/u/proj", ".agent-yes", "4242.raw.log"),
    );
  });
});

describe("buildSpawnTutorial", () => {
  it("names the cli + pid and lists the drive commands with that pid", () => {
    const out = buildSpawnTutorial("claude", 4242);
    expect(out).toContain("Spawned claude agent as pid 4242");
    expect(out).toContain("ay tail 4242");
    expect(out).toContain("ay send 4242");
    expect(out).toContain("ay ls");
    expect(out).toContain("ay result get 4242");
    expect(out).toContain("ay exit 4242");
    expect(out).toContain("ay notify watch --unread");
    expect(out).toContain("Monitor (preferred");
  });
});

describe("buildSpawnTutorial — the parent's half of the contract", () => {
  it("offers the monitor route first, for a harness that has one", () => {
    const out = buildSpawnTutorial("claude", 4242);
    expect(out).toContain("ay ls --watch --json");
    expect(out).toContain("ay status 4242");
    expect(out).toContain("--wait-idle");
  });

  it("tells the parent the push is a fallback that yields to a watcher", () => {
    const out = buildSpawnTutorial("claude", 4242);
    expect(out).toContain("<ay-report");
    expect(out).toMatch(/finishes, gets stuck, or exits/);
    expect(out).toContain("stays quiet while you are actively watching");
  });

  it("still lists the drive commands (a parent may want to intervene early)", () => {
    const out = buildSpawnTutorial("codex", 7);
    expect(out).toContain("ay tail 7");
    expect(out).toContain(`ay send 7 "..."`);
  });
});

describe("detachedChildEnv", () => {
  it("replaces TERM=dumb with a colour-capable terminal", () => {
    expect(detachedChildEnv({ TERM: "dumb", A: "1" })).toEqual({ TERM: "xterm-256color", A: "1" });
  });
  it("fills in a missing or blank TERM", () => {
    expect(detachedChildEnv({}).TERM).toBe("xterm-256color");
    expect(detachedChildEnv({ TERM: "  " }).TERM).toBe("xterm-256color");
  });
  it("keeps a TERM the user set", () => {
    expect(detachedChildEnv({ TERM: "screen-256color" }).TERM).toBe("screen-256color");
  });
  it("does not mutate the input", () => {
    const env = { TERM: "dumb" };
    detachedChildEnv(env);
    expect(env.TERM).toBe("dumb");
  });
});

describe("forkedChildStdin", () => {
  it("hands a piped or file stdin to the detached agent from a plain shell", () => {
    expect(forkedChildStdin({ stdinKind: "pipe", nested: false })).toBe("inherit");
    expect(forkedChildStdin({ stdinKind: "file", nested: false })).toBe("inherit");
  });
  it("ignores a terminal, /dev/null, or closed stdin", () => {
    for (const stdinKind of ["tty", "null", "closed"] as const)
      expect(forkedChildStdin({ stdinKind, nested: false })).toBe("ignore");
  });
  it("keeps a nested spawn's stdin detached, as before", () => {
    expect(forkedChildStdin({ stdinKind: "pipe", nested: true })).toBe("ignore");
  });
});

describe("shouldForkNested: help, version and a missing CLI stay in the foreground", () => {
  const piped = { isTTY: false, attach: false };
  it("does not fork a help or version request to the CLI", () => {
    for (const flag of ["-h", "--help", "-v", "-V", "--version"])
      expect(shouldForkNested({ ...piped, cliArgs: ["--model", "x", flag] })).toBe(false);
    expect(shouldForkNested({ ...piped, cliArgs: ["--model", "x"] })).toBe(true);
  });
  it("does not fork when the CLI's binary is not on PATH, even with --detach", () => {
    expect(shouldForkNested({ ...piped, cliFound: false })).toBe(false);
    expect(shouldForkNested({ ...piped, cliFound: false, detach: true })).toBe(false);
    expect(shouldForkNested({ ...piped, cliFound: true })).toBe(true);
    expect(shouldForkNested({ ...piped, cliFound: undefined })).toBe(true);
  });
});

describe("binaryOnPath", () => {
  const files = new Set(["/opt/bin/alpha", "C:\\tools\\beta.CMD", "/abs/gamma"]);
  const isFile = (p: string) => files.has(p);
  it("walks PATH on POSIX, skipping empty entries", () => {
    expect(binaryOnPath("alpha", ":/usr/bin:/opt/bin", { platform: "linux", isFile })).toBe(true);
    expect(binaryOnPath("delta", "/usr/bin:/opt/bin", { platform: "linux", isFile })).toBe(false);
    expect(binaryOnPath("alpha", undefined, { platform: "linux", isFile })).toBe(false);
  });
  it("tries PATHEXT on Windows", () => {
    expect(
      binaryOnPath("beta", "C:\\x;C:\\tools", { platform: "win32", pathExt: ".EXE;.CMD", isFile }),
    ).toBe(true);
    expect(binaryOnPath("beta", "C:\\tools", { platform: "win32", pathExt: ".EXE", isFile })).toBe(
      false,
    );
  });
  it("takes a name with a separator as a path", () => {
    expect(binaryOnPath("/abs/gamma", "", { platform: "linux", isFile })).toBe(true);
    expect(binaryOnPath("/abs/alpha", "/opt/bin", { platform: "linux", isFile })).toBe(false);
  });
});
