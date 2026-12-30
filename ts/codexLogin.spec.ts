import { programInPath } from "./windowsPrograms.ts";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cmdCodexProfiles, selectCodexProfile } from "./codexProfiles.ts";

const { spawn, home } = vi.hoisted(() => ({ spawn: vi.fn(), home: vi.fn() }));
vi.mock("node:child_process", async (load) => ({
  ...(await load<typeof import("node:child_process")>()),
  spawn,
}));
vi.mock("node:os", async (load) => ({
  ...(await load<typeof import("node:os")>()),
  homedir: home,
}));

let dir: string;
let file: string;
let mode: "chatgpt" | "apiKey" | "invalid" | "malformed" | "noQuota";
let loginCode: number;

// Exercise registration on platforms without executable shell fixtures too.
// A fake app-server reports metadata only. No login or network is involved.
beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), "ay-codex-login-")));
  home.mockReturnValue(dir);
  file = path.join(dir, ".config", "agent-yes", "codex-profiles.json");
  mode = "chatgpt";
  loginCode = 0;
  spawn.mockImplementation((binary, args, options) => {
    expect(binary).toBe(programInPath("codex"));
    expect(options.cwd).toBe(options.env.CODEX_HOME);
    expect(options.env.OPENAI_API_KEY).toBeUndefined();
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      exitCode: null,
      kill: vi.fn(),
    });
    if (args[0] === "login") {
      queueMicrotask(() => child.emit("exit", loginCode));
      return child;
    }
    child.stdin.on("data", (line) => {
      const { id, method } = JSON.parse(String(line));
      if (!id) return;
      if (mode === "malformed") return queueMicrotask(() => child.stdout.end("untrusted-data\n"));
      const result =
        method === "initialize"
          ? {}
          : method === "account/read"
            ? mode === "apiKey"
              ? { account: { type: "apiKey" } }
              : {
                  userId: "id",
                  account: {
                    type: mode === "invalid" ? "unknown" : "chatgpt",
                    email: "dev@example.test",
                  },
                }
            : mode === "noQuota"
              ? {}
              : {
                  rateLimits: {
                    primary: { usedPercent: 17, resetsAt: 1800000000, windowDurationMins: 120 },
                    secondary: { usedPercent: 3 },
                  },
                };
      queueMicrotask(() => child.stdout.write(JSON.stringify({ id, result }) + "\n"));
    });
    return child;
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await rm(dir, { recursive: true, force: true });
});
async function call(...args: string[]) {
  const rows: string[] = [];
  await cmdCodexProfiles(args, (s) => rows.push(s));
  return rows.join("\n");
}

it("isolates new logins, rechecks saved defaults and reports quota without credentials", async () => {
  vi.stubEnv("OPENAI_API_KEY", "fixture");
  expect(await call()).toMatch(/No registered/);
  expect(await call("--help")).toContain("switch");
  await call("add", "primary");
  expect(spawn.mock.calls[0]![1]).toEqual(["login"]);
  await call("switch", "dev@");
  await call("update", "primary", "local");
  expect(await call("list")).toContain("* local");
  expect(await call("usage")).toMatch(/17% used until .*3% used/);
  expect(await call("show", "local", "--show-email")).toContain("dev@example.test");
  expect((await selectCodexProfile("codex-cloud", undefined, "codex", {}))?.alias).toBe("local");
  await expect(selectCodexProfile("codex", "local", "other", {})).rejects.toThrow(/binary/);
  await expect(
    selectCodexProfile("codex", "local", undefined, {}, { CODEX_API_KEY: "fixture" }),
  ).rejects.toThrow(/Conflicting/);
  expect(await selectCodexProfile("other", undefined, undefined, {})).toBeUndefined();
  mode = "noQuota";
  await expect(call("usage")).rejects.toThrow("Codex quota unavailable");
  await call("remove", "local");
  expect(await call("list", "--json")).toBe("[]");
});

it("handles API-key login via stdin and shares only the home", async () => {
  const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  try {
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    await expect(call("add", "build", "--api-key")).rejects.toThrow(/stdin/);
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    mode = "apiKey";
    await call("add", "build", "--api-key", "--email", "build@example.test");
    expect(spawn.mock.calls[0]![1]).toEqual(["login", "--with-api-key"]);
    expect(spawn.mock.calls[0]![2].stdio).toEqual(["inherit", "ignore", "ignore"]);
    await call("add", "shared", "--from", "build");
    expect(await call("usage", "shared")).toContain("quota unavailable");
    await expect(selectCodexProfile("codex-cloud", "shared", "codex", {})).rejects.toThrow(
      /ChatGPT/,
    );
    mode = "chatgpt";
    await expect(call("add", "bad", "--api-key")).rejects.toThrow(/did not register/);
  } finally {
    if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
    else Reflect.deleteProperty(process.stdin, "isTTY");
  }
});

it("rejects conflicting sources and unsupported profile operations", async () => {
  for (const args of [
    ["unknown"],
    ["show"],
    ["list", "--current"],
    ["show", "x", "--reset"],
    ["switch", "--reset", "x"],
  ])
    await expect(call(...args)).rejects.toThrow(/ay auth profiles/);
  await expect(call("add", "x", "--current", "--api-key")).rejects.toThrow(/one login source/);
  await expect(call("add", "x", "--email", "bad")).rejects.toThrow(/email label/);
  await expect(call("add", "x", "--email", "x@example.test")).rejects.toThrow(/only for API/);
  await expect(call("add", "x", "--home", "relative")).rejects.toThrow(/ABSOLUTE/);
  vi.stubEnv("CODEX_HOME", "");
  await expect(call("add", "x", "--current")).rejects.toThrow(/does not exist/);
  vi.stubEnv("CODEX_HOME", dir);
  await expect(call("add", "x", "--current", "--email", "x@example.test")).rejects.toThrow(
    /only for API/,
  );
  await call("add", "x", "--current");
  await expect(call("add", "X")).rejects.toThrow(/already registered/);
  await expect(call("add", "y", "--from", "x")).rejects.toThrow(/API-key/);
  loginCode = 1;
  await expect(call("add", "y")).rejects.toThrow(/did not finish/);
  for (const bad of ["invalid", "malformed"] as const) {
    mode = bad;
    await expect(call("add", "y", "--current")).rejects.toThrow(
      "Could not verify a signed-in Codex profile",
    );
  }
});

it("fails closed on corrupt metadata, directories and moved homes", async () => {
  await mkdir(path.dirname(file), { recursive: true });
  for (const invalid of [
    "{",
    JSON.stringify({ selected: 1, profiles: [] }),
    JSON.stringify({ selected: null, profiles: [{}] }),
  ]) {
    await writeFile(file, invalid);
    await expect(call()).rejects.toThrow(/Invalid Codex profile registry/);
  }
  await writeFile(
    file,
    JSON.stringify({
      selected: "gone",
      profiles: [{ kind: "apiKey", alias: "gone", home: path.join(dir, "absent") }],
    }),
  );
  await expect(selectCodexProfile("codex", undefined, "codex", {})).rejects.toThrow(/moved/);
  await rm(file);
  await mkdir(file);
  await expect(call()).rejects.toThrow(/Cannot read/);
});

it("saves the current email privately without fresh login or duplicate entries", async () => {
  vi.stubEnv("CODEX_HOME", dir);
  expect(await call("add")).toContain("login email");
  expect(await call("add", "--current")).toContain("already saved");
  expect(await call("save")).toContain("already saved");
  expect(spawn.mock.calls.some(([, args]) => args[0] === "login")).toBe(false);
  expect(await call("list", "--json")).not.toContain("@");
  expect(JSON.parse(await call("show", "dev@", "--show-email", "--json"))[0].name).toBe(
    "dev@example.test",
  );
  await expect(call("login")).rejects.toThrow(/already registered/);
  await call("update", "dev@", "local");
  expect(await call("list", "--show-email")).toContain("local");
  await call("remove", "local");
  expect(await call("login")).toContain("login email");
  await call("remove", "dev@");
  expect(await call("login", "work")).toContain("work");
});

it("requires a name for API keys and rejects conflicting login sources", async () => {
  vi.stubEnv("CODEX_HOME", dir);
  mode = "apiKey";
  await expect(call("save")).rejects.toThrow(/save ALIAS/);
  await expect(call("login", "--current")).rejects.toThrow();
  await expect(call("save", "--home", dir)).rejects.toThrow();
  expect(await call("save", "local")).toContain("local");
});

it("forwards device auth only for isolated Codex login", async () => {
  vi.stubEnv("CODEX_HOME", dir);
  for (const args of [
    ["save"],
    ["add", "work"],
    ["login", "--api-key"],
    ["login", "--current"],
    ["login", "--home", dir],
  ]) {
    await expect(call(...args, "--device-auth")).rejects.toThrow();
  }
  expect(spawn).not.toHaveBeenCalled();
  for (const args of [["--device-auth"], ["work", "--device-auth"]]) {
    spawn.mockClear();
    await call("login", ...args);
    expect(spawn.mock.calls[0]![1]).toEqual(["login", "--device-auth"]);
    expect(spawn.mock.calls[0]![2].env.CODEX_HOME).not.toBe(dir);
    expect(await call("list")).not.toContain("@");
    await call("remove", "dev@");
  }
});
