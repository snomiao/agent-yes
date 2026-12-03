import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  extractSessionId,
  extractSessionIdFromSessionMeta,
  getSessionForCwd,
  storeSessionForCwd,
} from "./codexSessionManager";

describe("codexSessionManager", () => {
  describe("extractSessionId", () => {
    it("should extract UUID session ID from output", () => {
      const output = "Some text with session ID: 0199e659-0e5f-7843-8876-5a65c64e77c0 in it";
      const sessionId = extractSessionId(output);
      expect(sessionId).toBe("0199e659-0e5f-7843-8876-5a65c64e77c0");
    });

    it("should return null if no session ID found", () => {
      const output = "Some text without session ID";
      const sessionId = extractSessionId(output);
      expect(sessionId).toBe(null);
    });

    it("should handle uppercase UUIDs", () => {
      const output = "Session: 0199E659-0E5F-7843-8876-5A65C64E77C0";
      const sessionId = extractSessionId(output);
      expect(sessionId).toBe("0199E659-0E5F-7843-8876-5A65C64E77C0");
    });
  });

  describe("extractSessionIdFromSessionMeta", () => {
    it("should extract session ID from session metadata JSON", () => {
      const sessionContent = `{"timestamp":"2025-10-15T05:30:20.265Z","type":"session_meta","payload":{"id":"0199e659-0e5f-7843-8876-5a65c64e77c0","timestamp":"2025-10-15T05:30:20.127Z","cwd":"/some/path"}}
{"timestamp":"2025-10-15T05:30:20.415Z","type":"response_item","payload":{"type":"message","role":"user"}}`;

      const sessionId = extractSessionIdFromSessionMeta(sessionContent);
      expect(sessionId).toBe("0199e659-0e5f-7843-8876-5a65c64e77c0");
    });

    it("should fall back to regex extraction if JSON parsing fails", () => {
      const sessionContent = "Invalid JSON but contains 0199e659-0e5f-7843-8876-5a65c64e77c0";
      const sessionId = extractSessionIdFromSessionMeta(sessionContent);
      expect(sessionId).toBe("0199e659-0e5f-7843-8876-5a65c64e77c0");
    });

    it("should return null if no session ID found", () => {
      const sessionContent = "No session ID here";
      const sessionId = extractSessionIdFromSessionMeta(sessionContent);
      expect(sessionId).toBe(null);
    });
  });
});

it("resumes legacy Rust sessions and preserves concurrent updates to the shared map", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "resume-map-"));
  vi.stubEnv("CLI_YES_TEST_HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", path.join(home, "xdg"));
  try {
    const config =
      process.platform === "darwin"
        ? path.join(home, "Library", "Application Support")
        : process.platform === "win32"
          ? path.join(home, "AppData", "Roaming")
          : path.join(home, "xdg");
    const dir = path.join(config, "agent-yes");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "codex-sessions.json"),
      JSON.stringify({
        "/repo/a": { sessionId: "previous", lastUsed: "2024-01-01T01:00:00Z" },
      }),
    );
    expect(await getSessionForCwd("/repo/a")).toBe("previous");
    await Promise.all([
      storeSessionForCwd("/repo/a", "current"),
      storeSessionForCwd("/repo/b", "other"),
    ]);
    expect(await getSessionForCwd("/repo/a")).toBe("current");
    expect(await getSessionForCwd("/repo/b")).toBe("other");
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});
