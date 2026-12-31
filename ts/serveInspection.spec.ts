import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const inspectionHome = vi.hoisted(() => ({ value: "" }));
const oxmgrBin = vi.hoisted(() => ({ value: null as string | null }));
vi.mock("os", async () => ({
  ...(await vi.importActual("os")),
  homedir: () => inspectionHome.value,
}));

vi.mock("./nodeRuntime.ts", async () => ({
  ...(await vi.importActual("./nodeRuntime.ts")),
  resolveOxmgrBin: () => oxmgrBin.value,
}));

it("daemon inspection with no token is read-only and reports HTTP down", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ay-inspect-test-"));
  const previous = process.env.AGENT_YES_HOME;
  inspectionHome.value = dir;
  process.env.AGENT_YES_HOME = dir;
  try {
    if (globalThis.Bun) vi.spyOn(Bun, "which").mockReturnValue(null);
    else vi.stubGlobal("Bun", { which: () => null });
    const { inspectServeDaemon, loadTokenReadOnly } = await import("./serve.ts");
    expect(await loadTokenReadOnly()).toBeNull();
    const state = await inspectServeDaemon();
    expect(state.httpUp).toBe(false);
    expect(state.token === "").toBe(true);
    expect(state.args).toBeNull();
    expect(await readdir(dir)).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (previous === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

it("daemon inspection writes no node→bun shim on a bun-only box with a manager present", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ay-inspect-test-"));
  const previous = process.env.AGENT_YES_HOME;
  const savedPath = process.env.PATH;
  inspectionHome.value = dir;
  process.env.AGENT_YES_HOME = dir;
  // pm2 is on PATH (a synthetic path that cannot run), bun is, node is not:
  // the manager probe used to write $AGENT_YES_HOME/bin/node to run pm2.
  const which = (cmd: string) =>
    cmd === "pm2" ? "/x/missing/pm2" : cmd === "bun" ? "/x/missing/bun" : null;
  try {
    if (globalThis.Bun) vi.spyOn(Bun, "which").mockImplementation(which as typeof Bun.which);
    else vi.stubGlobal("Bun", { which });
    const { inspectServeDaemon } = await import("./serve.ts");
    const state = await inspectServeDaemon();
    expect(state.args).toBeNull();
    expect(state.running).toBe(false);
    expect(await readdir(dir)).toEqual([]);
    expect(process.env.PATH).toBe(savedPath);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    process.env.PATH = savedPath;
    if (previous === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("native ayrs-serve unit parsing and inspection", () => {
  const ROOM = "r000000000000";
  const SECRET = "ab".repeat(32);
  const ROOM_URL = `webrtc://${ROOM}:e1.${SECRET}@s.agent-yes.com`;

  it("parses macOS launchd plist WebRTC-only args without phantom port, and explicit room link", async () => {
    const { parseNativeUnitArgs } = await import("./serve.ts");
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Label</key><string>com.snomiao.ayrs-serve</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/ay</string>
    <string>serve</string>
    <string>--webrtc</string>
    <string>--sighost</string>
    <string>s.agent-yes.com</string>
  </array>
</dict>
</plist>`;
    expect(parseNativeUnitArgs(plist, "plist")).toEqual([
      "--webrtc",
      "--sighost",
      "s.agent-yes.com",
    ]);

    const withRoom = plist.replace(
      "</dict>",
      `  <key>EnvironmentVariables</key>
  <dict>
    <key>AY_WEBRTC_URL</key><string>${ROOM_URL}</string>
  </dict>
</dict>`,
    );
    expect(parseNativeUnitArgs(withRoom, "plist")).toEqual([
      "--webrtc",
      ROOM_URL,
      "--sighost",
      "s.agent-yes.com",
    ]);
  });

  it("parses Linux systemd unit ExecStart and Environment AY_WEBRTC_URL", async () => {
    const { parseNativeUnitArgs } = await import("./serve.ts");
    const unit = `[Unit]
Description=agent-yes Rust serve daemon (ayrs)

[Service]
Type=simple
Environment="AY_WEBRTC_URL=${ROOM_URL}"
ExecStart='/opt/ay/bin/ay' 'serve' '--webrtc' '--sighost' 's.agent-yes.com'
Restart=always
`;
    expect(parseNativeUnitArgs(unit, "systemd")).toEqual([
      "--webrtc",
      ROOM_URL,
      "--sighost",
      "s.agent-yes.com",
    ]);
  });

  it("parses Windows Task Scheduler .cmd launcher args and AY_WEBRTC_URL", async () => {
    const { parseNativeUnitArgs } = await import("./serve.ts");
    const cmd = [
      "@echo off",
      `set "AY_WEBRTC_URL=${ROOM_URL}"`,
      ":run",
      `"C:\\bin\\ay.exe" "serve" "--webrtc" "--sighost" "s.agent-yes.com" >> "%AYRS_OUT_LOG%" 2>> "%AYRS_ERR_LOG%"`,
    ].join("\r\n");
    expect(parseNativeUnitArgs(cmd, "cmd")).toEqual([
      "--webrtc",
      ROOM_URL,
      "--sighost",
      "s.agent-yes.com",
    ]);
  });

  it("inspectNativeServeService reports running/stopped WebRTC-only native units across OS formats", async () => {
    const { inspectNativeServeService } = await import("./serve.ts");
    const dir = await mkdtemp(path.join(tmpdir(), "ay-native-inspect-"));
    try {
      // macOS launchd plist
      const launchAgents = path.join(dir, "Library", "LaunchAgents");
      await mkdir(launchAgents, { recursive: true });
      await writeFile(
        path.join(launchAgents, "com.snomiao.ayrs-serve.plist"),
        `<plist><dict><key>ProgramArguments</key><array>
          <string>/x/ay</string><string>serve</string>
          <string>--webrtc</string><string>--sighost</string><string>s.agent-yes.com</string>
        </array></dict></plist>`,
      );
      expect(
        await inspectNativeServeService({
          platform: "darwin",
          home: dir,
          ayHome: dir,
          statusOut: async () =>
            "unit: .../com.snomiao.ayrs-serve.plist (present)\nstate = running\npid = 1111\n",
        }),
      ).toEqual({ args: ["--webrtc", "--sighost", "s.agent-yes.com"], running: true });
      expect(
        await inspectNativeServeService({
          platform: "darwin",
          home: dir,
          ayHome: dir,
          statusOut: async () =>
            "unit: .../com.snomiao.ayrs-serve.plist (present)\nstate = not loaded\n",
        }),
      ).toEqual({ args: ["--webrtc", "--sighost", "s.agent-yes.com"], running: false });

      // Receipt fallback when ayrs status output is empty
      await writeFile(
        path.join(dir, ".ayrs-serve.receipt"),
        JSON.stringify({ version: "1.0.0", pid: 1111, args: ["serve", "--webrtc"] }),
      );
      expect(
        await inspectNativeServeService({
          platform: "darwin",
          home: dir,
          ayHome: dir,
          statusOut: async () => "",
          pidAlive: (pid) => pid === 1111,
        }),
      ).toEqual({ args: ["--webrtc", "--sighost", "s.agent-yes.com"], running: true });
      expect(
        await inspectNativeServeService({
          platform: "darwin",
          home: dir,
          ayHome: dir,
          statusOut: async () => "",
          pidAlive: () => false,
        }),
      ).toEqual({ args: ["--webrtc", "--sighost", "s.agent-yes.com"], running: false });

      // Linux systemd unit
      const systemdDir = path.join(dir, ".config", "systemd", "user");
      await mkdir(systemdDir, { recursive: true });
      await writeFile(
        path.join(systemdDir, "com.snomiao.ayrs-serve.service"),
        `[Service]\nExecStart='/x/ay' 'serve' '--webrtc' '--sighost' 's.agent-yes.com'\n`,
      );
      expect(
        await inspectNativeServeService({
          platform: "linux",
          home: dir,
          ayHome: dir,
          statusOut: async () => "Active: active (running) since Mon\n",
        }),
      ).toEqual({ args: ["--webrtc", "--sighost", "s.agent-yes.com"], running: true });

      // Windows Task Scheduler .cmd
      await writeFile(
        path.join(dir, "com.snomiao.ayrs-serve.cmd"),
        `@echo off\r\n:run\r\n"C:\\bin\\ay.exe" "serve" "--webrtc" "--sighost" "s.agent-yes.com" >> log\r\n`,
      );
      expect(
        await inspectNativeServeService({
          platform: "win32",
          home: dir,
          ayHome: dir,
          statusOut: async () => "TaskName: \\com.snomiao.ayrs-serve\r\nStatus: Running\r\n",
        }),
      ).toEqual({ args: ["--webrtc", "--sighost", "s.agent-yes.com"], running: true });
      // Explicit Windows stopped states (Ready/Disabled/Queued) must NOT fall back to a stale receipt PID
      for (const stopped of ["Ready", "Disabled", "Queued"]) {
        expect(
          await inspectNativeServeService({
            platform: "win32",
            home: dir,
            ayHome: dir,
            statusOut: async () => `TaskName: \\com.snomiao.ayrs-serve\r\nStatus: ${stopped}\r\n`,
            pidAlive: (pid) => pid === 1111,
          }),
        ).toEqual({ args: ["--webrtc", "--sighost", "s.agent-yes.com"], running: false });
      }
      // Localized non-English Windows status (no English Status match) still falls back to live receipt PID
      expect(
        await inspectNativeServeService({
          platform: "win32",
          home: dir,
          ayHome: dir,
          statusOut: async () => "Aufgabenname: \\com.snomiao.ayrs-serve\r\nStatus: Aktiv\r\n",
          pidAlive: (pid) => pid === 1111,
        }),
      ).toEqual({ args: ["--webrtc", "--sighost", "s.agent-yes.com"], running: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("inspectServeDaemon surfaces a running native WebRTC-only unit without phantom port 7432", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-inspect-native-daemon-"));
    const previous = process.env.AGENT_YES_HOME;
    inspectionHome.value = dir;
    process.env.AGENT_YES_HOME = dir;
    try {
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
        path.join(dir, ".ayrs-serve.receipt"),
        JSON.stringify({ version: "1.0.0", pid: process.pid, args: ["serve", "--webrtc"] }),
      );
      if (globalThis.Bun) vi.spyOn(Bun, "which").mockReturnValue(null);
      else vi.stubGlobal("Bun", { which: () => null });
      const rustBin = await import("./rustBinary.ts");
      vi.spyOn(rustBin, "findAyrsBinary").mockReturnValue(undefined);
      const { inspectServeDaemon } = await import("./serve.ts");
      const state = await inspectServeDaemon();
      expect(state).toMatchObject({
        args: ["--webrtc", "--sighost", "s.agent-yes.com"],
        port: null,
        httpUp: false,
        running: true,
        manager: "native",
      });
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      if (previous === undefined) delete process.env.AGENT_YES_HOME;
      else process.env.AGENT_YES_HOME = previous;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("prefers a running native WebRTC-only service over a stopped oxmgr agent-yes --port 7432 entry", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-inspect-native-vs-oxmgr-"));
    const previous = process.env.AGENT_YES_HOME;
    inspectionHome.value = dir;
    process.env.AGENT_YES_HOME = dir;
    oxmgrBin.value = "/x/fake-oxmgr";
    const fakeProc = (stdout: string, code = 0) => ({
      stdout: new Response(stdout).body,
      stderr: new Response("").body,
      exited: Promise.resolve(code),
      kill: vi.fn(),
    });
    try {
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
        path.join(dir, ".ayrs-serve.receipt"),
        JSON.stringify({ version: "1.0.0", pid: process.pid, args: ["serve", "--webrtc"] }),
      );
      const spawnImpl = (cmd: string[]) => {
        if (cmd[0] === "/x/fake-oxmgr" && cmd[1] === "--version") return fakeProc("oxmgr 0.7.0\n");
        if (cmd[0] === "/x/fake-oxmgr" && cmd[1] === "status" && cmd[2] === "agent-yes") {
          return fakeProc("Name: agent-yes\nStatus: stopped\nCommand: /x/ay serve --port 7432\n");
        }
        return fakeProc("", 1);
      };
      if (globalThis.Bun) {
        vi.spyOn(Bun, "which").mockReturnValue(null);
        vi.spyOn(Bun, "spawn").mockImplementation(spawnImpl as unknown as typeof Bun.spawn);
      } else {
        vi.stubGlobal("Bun", { which: () => null, spawn: spawnImpl });
      }
      const rustBin = await import("./rustBinary.ts");
      vi.spyOn(rustBin, "findAyrsBinary").mockReturnValue(undefined);
      const { inspectServeDaemon } = await import("./serve.ts");
      const state = await inspectServeDaemon();
      expect(state).toMatchObject({
        args: ["--webrtc", "--sighost", "s.agent-yes.com"],
        port: null,
        httpUp: false,
        running: true,
        manager: "native",
      });
    } finally {
      oxmgrBin.value = null;
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      if (previous === undefined) delete process.env.AGENT_YES_HOME;
      else process.env.AGENT_YES_HOME = previous;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
