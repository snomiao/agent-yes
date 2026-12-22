import { afterEach, describe, expect, test, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { cmdUsage, prepareUsage, startUsageMonitor } from "./usageCli.ts";
import { ingestUsage } from "./usageStore.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("ay usage CLI", () => {
  test("prints help cleanly", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await cmdUsage(["--help"])).toBe(0);
    expect(log).toHaveBeenCalled();
  });

  test("shows empty message or JSON array for workspace without observations", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-usage-cli-"));
    const home = path.join(dir, "home");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("CODEX_HOME", path.join(dir, "codex"));
    vi.stubEnv("GEMINI_HOME", path.join(dir, "gemini"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await cmdUsage(["show", "--cwd", dir])).toBe(0);
      expect(log).toHaveBeenCalledWith("No usage observations for this workspace yet.");
      log.mockClear();
      expect(await cmdUsage(["show", "--json", "--cwd", dir])).toBe(0);
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reads and updates pace policy and waits on unthrottled provider", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-usage-pace-cli-"));
    const home = path.join(dir, "home");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("CODEX_HOME", path.join(dir, "codex"));
    vi.stubEnv("GEMINI_HOME", path.join(dir, "gemini"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await cmdUsage(["pace", "--cwd", dir])).toBe(0);
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
        mode: "off",
        minIntervalMs: 0,
        staleMs: 300_000,
      });
      log.mockClear();
      expect(
        await cmdUsage([
          "pace",
          "manual",
          "--min-interval-ms",
          "2000",
          "--stale-ms",
          "60000",
          "--cwd",
          dir,
        ]),
      ).toBe(0);
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
        mode: "manual",
        minIntervalMs: 2000,
        staleMs: 60000,
      });
      const runtime = JSON.parse(
        await readFile(path.join(dir, ".agent-yes/usage/runtime-codex.json"), "utf8"),
      );
      expect(runtime.minIntervalMs).toBe(2000);
      expect(await cmdUsage(["wait", "codex", "--cwd", dir])).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("formats ingested snapshots including stale markers", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-usage-show-"));
    const home = path.join(dir, "home");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("CODEX_HOME", path.join(dir, "codex"));
    vi.stubEnv("GEMINI_HOME", path.join(dir, "gemini"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await ingestUsage(dir, "codex", {
        type: "event_msg",
        timestamp: "2025-01-01T00:00:00Z",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
          rate_limits: { primary: { used_percent: 42.5, resets_at: 1735700000 } },
        },
      });
      expect(await cmdUsage(["show", "--cwd", dir])).toBe(0);
      const output = String(log.mock.calls[0]?.[0]);
      expect(output).toContain("codex");
      expect(output).toContain("tokens=15");
      expect(output).toContain("42.5% used (stale)");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects unknown actions, invalid providers, and invalid parent pids", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-usage-err-"));
    try {
      await expect(cmdUsage(["bogus", "--cwd", dir])).rejects.toThrow(
        "Unknown usage action: bogus",
      );
      await expect(cmdUsage(["wait", "bogus", "--cwd", dir])).rejects.toThrow(
        "Provider must be claude, codex, or gemini",
      );
      await expect(cmdUsage(["ingest", "bogus", "--cwd", dir])).rejects.toThrow(
        "Provider must be claude, codex, or gemini",
      );
      await expect(cmdUsage(["show", "--parent", "0", "--cwd", dir])).rejects.toThrow(
        "Invalid monitor parent PID",
      );
      startUsageMonitor(dir, "bash");
      await prepareUsage(dir, "bash");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("cmdUsage wait and prepareUsage return immediately with a fresh 100% snapshot when pacing is off", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ay-usage-default-off-"));
    const home = path.join(dir, "home");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("CODEX_HOME", path.join(dir, "codex"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(dir, "claude"));
    vi.stubEnv("GEMINI_CLI_HOME", path.join(dir, "gemini"));
    const prevArgv1 = process.argv[1];
    process.argv[1] = "";
    try {
      await ingestUsage(dir, "codex", {
        type: "event_msg",
        timestamp: new Date().toISOString(),
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
          rate_limits: {
            primary: { used_percent: 100, resets_at: Math.floor((Date.now() + 300_000) / 1000) },
          },
        },
      });
      expect(await cmdUsage(["wait", "codex", "--cwd", dir])).toBe(0);
      await prepareUsage(dir, "codex");
    } finally {
      process.argv[1] = prevArgv1!;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
