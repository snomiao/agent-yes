import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContainerBackend } from "./backend.ts";
import { BOX_CLIS, type BoxCliSpec } from "./clis.ts";
import {
  credentialStamp,
  describeSource,
  detectCredentialSource,
  readCredential,
  watchCredential,
} from "./credentials.ts";
import { ensureBoxImage } from "./image.ts";
import { boxExecEntry, prepareBoxLaunch } from "./launch.ts";
import { janitorScript, pidAlive, prepareRunDir, runsDir } from "./plan.ts";

const mocked = vi.hoisted(() => ({
  live: [] as { pid: number; cwd: string }[],
  prepare: null as null | ((cwd: string, name: string) => Promise<string>),
}));
vi.mock("../globalPidIndex.ts", () => ({ readGlobalPids: async () => mocked.live }));
vi.mock("../managedWorktree.ts", () => ({
  prepareManagedWorktree: (cwd: string, name: string) => mocked.prepare!(cwd, name),
}));

const claude = BOX_CLIS.claude!;

let tmp: string;
const savedEnv = { ...process.env };
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "ay-box-io-"));
  process.env.AGENT_YES_HOME = path.join(tmp, "ayhome");
});
afterEach(() => {
  process.env = { ...savedEnv };
  rmSync(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
  mocked.live = [];
  mocked.prepare = null;
});

const fakeSpec = (paths: string[]): BoxCliSpec => ({
  ...claude,
  hostCredentialCandidates: () => paths.map((p) => ({ kind: "file", path: p })),
});

describe.skipIf(process.platform === "win32")("credential sources (files)", () => {
  it("reads, stamps and describes a file source; missing → null", async () => {
    const f = path.join(tmp, "c.json");
    expect(await readCredential({ kind: "file", path: f })).toBeNull();
    expect(await credentialStamp({ kind: "file", path: f })).toBeNull();
    writeFileSync(f, "{}");
    expect(await readCredential({ kind: "file", path: f })).toBe("{}");
    const s1 = await credentialStamp({ kind: "file", path: f });
    utimesSync(f, new Date(2000, 1, 1), new Date(2000, 1, 1));
    expect(await credentialStamp({ kind: "file", path: f })).not.toBe(s1);
    expect(await readCredential({ kind: "none" })).toBeNull();
    expect(await credentialStamp({ kind: "none" })).toBeNull();
    expect(describeSource({ kind: "none" })).toBe("none");
    expect(describeSource({ kind: "keychain", service: "svc", account: "alice" })).toMatch(
      /Keychain "svc" \(account alice\)/,
    );
    expect(describeSource({ kind: "file", path: path.join(os.homedir(), "x") })).toBe("~/x");
  });

  it("detection skips missing and unusable candidates", async () => {
    const missing = path.join(tmp, "missing.json");
    const bad = path.join(tmp, "bad.json");
    const good = path.join(tmp, "good.json");
    writeFileSync(bad, JSON.stringify({ other: 1 }));
    writeFileSync(good, JSON.stringify({ claudeAiOauth: { accessToken: "a" } }));
    expect(await detectCredentialSource(fakeSpec([missing, bad, good]))).toEqual({
      kind: "file",
      path: good,
    });
    expect(await detectCredentialSource(fakeSpec([missing, bad]))).toBeNull();
  });

  it("unreadable file errors propagate (not mistaken for 'missing')", async () => {
    const dir = path.join(tmp, "adir");
    mkdirSync(dir);
    await expect(readCredential({ kind: "file", path: dir })).rejects.toThrow();
  });

  it("keychain sources read nothing off macOS", async () => {
    if (process.platform === "darwin") return;
    expect(await readCredential({ kind: "keychain", service: "x" })).toBeNull();
    expect(await credentialStamp({ kind: "keychain", service: "x" })).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("credential watcher", () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("re-stages when the host login changes and runs the host refresh near expiry", async () => {
    const src = path.join(tmp, "host.json");
    const creds = path.join(tmp, "creds");
    const soon = Date.now() + 1000;
    writeFileSync(
      src,
      JSON.stringify({ claudeAiOauth: { accessToken: "a1", refreshToken: "r", expiresAt: soon } }),
    );
    const marker = path.join(tmp, "refreshed");
    const logs: string[] = [];
    const stop = watchCredential({
      spec: claude,
      src: { kind: "file", path: src },
      credsDir: creds,
      // Stands in for `claude auth status`: the host refreshes its own login.
      refreshCommand: [
        process.execPath,
        "-e",
        `require("fs").writeFileSync(${JSON.stringify(marker)}, "1");
         require("fs").writeFileSync(${JSON.stringify(src)}, JSON.stringify({claudeAiOauth:{accessToken:"a2",refreshToken:"r2",expiresAt:${soon + 3_600_000}}}))`,
      ],
      env: process.env,
      intervalMs: 30,
      log: (m) => logs.push(m),
    });
    try {
      for (let i = 0; i < 100 && !existsSync(path.join(creds, "claude", ".credentials.json")); i++)
        await wait(30);
      const staged = JSON.parse(
        readFileSync(path.join(creds, "claude", ".credentials.json"), "utf8"),
      );
      expect(existsSync(marker)).toBe(true);
      expect(staged.claudeAiOauth.accessToken).toBe("a2");
      expect(JSON.stringify(staged)).not.toMatch(/r2|refresh/);
      expect(logs.join("\n")).toMatch(/login changed/);
      expect(logs.join("\n")).not.toMatch(/a2|r2/); // never logs a token
    } finally {
      stop();
    }
  });

  it("reports (without secrets) when the host login becomes unusable", async () => {
    const src = path.join(tmp, "host.json");
    writeFileSync(src, JSON.stringify({ claudeAiOauth: { accessToken: "a1" } }));
    const logs: string[] = [];
    const stop = watchCredential({
      spec: claude,
      src: { kind: "file", path: src },
      credsDir: path.join(tmp, "creds"),
      refreshCommand: [],
      env: process.env,
      intervalMs: 20,
      log: (m) => logs.push(m),
    });
    try {
      await wait(60);
      writeFileSync(src, "garbage-not-json");
      for (let i = 0; i < 50 && !logs.length; i++) await wait(20);
      expect(logs.join("\n")).toMatch(/credential watcher: .*not valid JSON/);
    } finally {
      stop();
    }
  });
});

describe.skipIf(process.platform === "win32")("box image", () => {
  const fakeBackend = (images: Record<string, string>, user = "agent") => {
    const calls: string[] = [];
    const b = {
      imageId: async (ref: string) => images[ref] ?? null,
      imageUser: async () => user,
      pullImage: async (ref: string) => {
        calls.push(`pull ${ref}`);
        images[ref] = "sha256:base";
      },
      buildImage: async (tag: string, dockerfile: string) => {
        calls.push(`build ${tag}`);
        expect(dockerfile).toContain(`ENV AY_BOX_USER=${user}`);
        images[tag] = "sha256:box";
      },
    } as unknown as ContainerBackend;
    return { b, calls };
  };

  it("pulls a missing base, builds once, then reuses the tag", async () => {
    const { b, calls } = fakeBackend({});
    const logs: string[] = [];
    const r1 = await ensureBoxImage(b, "example/base:1", [claude], (m) => logs.push(m));
    expect(r1.built).toBe(true);
    const r2 = await ensureBoxImage(b, "example/base:1", [claude], (m) => logs.push(m));
    expect(r2).toEqual({ tag: r1.tag, built: false });
    expect(calls).toEqual(["pull example/base:1", `build ${r1.tag}`]);
  });

  it("fails clearly when the base cannot be pulled", async () => {
    const b = {
      imageId: async () => null,
      imageUser: async () => "",
      pullImage: async () => undefined,
    } as unknown as ContainerBackend;
    await expect(ensureBoxImage(b, "nope:1", [], () => undefined)).rejects.toThrow(/not available/);
  });
});

describe.skipIf(process.platform === "win32")("run staging + janitor", () => {
  it("prepares a 0700 run dir with an executable entrypoint and owner pid", () => {
    const dir = path.join(runsDir(), "abc");
    expect(dir.startsWith(path.join(tmp, "ayhome", "box", "runs"))).toBe(true);
    prepareRunDir(dir, "#!/bin/bash\necho hi\n", 1111);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(dir, "creds")).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(dir, "ctl", "entrypoint.sh")).mode & 0o111).not.toBe(0);
    expect(readFileSync(path.join(dir, "owner.pid"), "utf8")).toBe("1111");
  });

  it("pidAlive", () => {
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(0)).toBe(false);
    expect(pidAlive(-5)).toBe(false);
    expect(pidAlive(2 ** 22 + 12345)).toBe(false);
  });

  it("janitor waits for the owner to die, then runs the release commands and removes staging", () => {
    if (process.platform === "win32") return;
    const dir = path.join(tmp, "run");
    mkdirSync(dir);
    const log = path.join(tmp, "released");
    // Owner = a pid that is already gone, so the loop ends at once.
    const script = janitorScript(
      2 ** 22 + 54321,
      [
        ["sh", "-c", `echo "$0" >> ${log}`, "rm container"],
        ["sh", "-c", `echo net >> ${log}`],
      ],
      dir,
    );
    expect(script).toContain("while kill -0 4248625");
    const r = spawnSync("/bin/sh", ["-c", script]);
    expect(r.status).toBe(0);
    expect(readFileSync(log, "utf8")).toBe("rm container\nnet\n");
    expect(existsSync(dir)).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("boxed launch rewrite", () => {
  it("finds the exec entry: bundled box-exec.js first, else the source", () => {
    expect(boxExecEntry()).toMatch(/execEntry\.ts$/);
    writeFileSync(path.join(tmp, "box-exec.js"), "");
    writeFileSync(path.join(tmp, "execEntry.ts"), "");
    expect(boxExecEntry(tmp)).toBe(path.join(tmp, "box-exec.js"));
    expect(() => boxExecEntry(path.join(tmp, "nope"))).toThrow(/exec entry/);
  });

  it("puts the shim first on PATH and rewrites argv to a normal launch", async () => {
    process.env.PATH = "/usr/bin:/bin";
    const argv = [
      "/rt/bun",
      path.join(tmp, "cli.js"),
      "box",
      "--timeout",
      "5m",
      "claude",
      "-p",
      "x",
    ];
    await prepareBoxLaunch(argv, {
      cli: "claude",
      ayFlags: ["--timeout", "5m"],
      args: ["-p", "x"],
    });
    expect(argv).toEqual([
      "/rt/bun",
      path.join(tmp, "cli.js"),
      "--timeout",
      "5m",
      "claude",
      "-p",
      "x",
    ]);
    const shimDir = process.env.AY_BOX_SHIM_DIR!;
    expect(process.env.PATH).toBe(`${shimDir}:/usr/bin:/bin`);
    const shim = readFileSync(path.join(shimDir, "claude"), "utf8");
    expect(shim).toContain("execEntry.ts' 'claude' \"$@\"");
    expect(shim).toContain(process.execPath);
  });

  it("refuses a CLI disabled in prefs", async () => {
    mkdirSync(path.join(tmp, "ayhome"), { recursive: true });
    writeFileSync(path.join(tmp, "ayhome", "box.yaml"), "clis:\n  codex:\n    enabled: false\n");
    await expect(
      prepareBoxLaunch(["/rt", "/cli.js", "box", "codex"], { cli: "codex", ayFlags: [], args: [] }),
    ).rejects.toThrow(/disabled/);
  });

  it("sameFolder=worktree moves into a managed worktree only when the folder is busy", async () => {
    mkdirSync(path.join(tmp, "ayhome"), { recursive: true });
    writeFileSync(path.join(tmp, "ayhome", "box.yaml"), "sameFolder: worktree\n");
    const here = process.cwd();
    const wt = path.join(tmp, "wt");
    mkdirSync(wt);
    mocked.live = [{ pid: 1111, cwd: here }];
    const prepare = vi.fn(async () => wt);
    mocked.prepare = prepare;
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await prepareBoxLaunch(["/rt", "/cli.js", "box", "claude"], {
        cli: "claude",
        ayFlags: [],
        args: [],
      });
      expect(prepare).toHaveBeenCalledWith(
        path.resolve(here),
        expect.stringMatching(/^box-\d{8}-[a-z0-9]+$/),
      );
      expect(process.cwd()).toBe(realpathSync(wt));
      expect(String(err.mock.calls[0]?.[0])).toMatch(/running in worktree/);
    } finally {
      process.chdir(here);
    }
    mocked.live = [];
    prepare.mockClear();
    await prepareBoxLaunch(["/rt", "/cli.js", "box", "claude"], {
      cli: "claude",
      ayFlags: [],
      args: [],
    });
    expect(prepare).not.toHaveBeenCalled();
    mocked.live = [{ pid: 1111, cwd: here }];
    prepare.mockRejectedValueOnce(new Error("dirty"));
    await prepareBoxLaunch(["/rt", "/cli.js", "box", "claude"], {
      cli: "claude",
      ayFlags: [],
      args: [],
    });
    expect(process.cwd()).toBe(here);
    expect(err.mock.calls.map((c) => String(c[0])).join("")).toMatch(/continuing in place/);
  });
});
