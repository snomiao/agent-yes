import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  OFFICIAL_AUTH_URL,
  cmdAuth,
  discoverLocalDeployments,
  normalizeBaseUrl,
  readAuthState,
  resolveLoginTarget,
} from "./authCli.ts";

describe("authCli", () => {
  it("normalizes deployment URLs with or without scheme", () => {
    expect(normalizeBaseUrl("https://agent-yes.com/")).toBe("https://agent-yes.com");
    expect(normalizeBaseUrl("http://localhost:7432/")).toBe("http://localhost:7432");
    expect(normalizeBaseUrl("ay.example.com")).toBe("https://ay.example.com");
  });

  it("discovers only reachable local deployments", async () => {
    const found = await discoverLocalDeployments(
      ["http://localhost:7432", "http://localhost:3000"],
      async (url) => url.endsWith(":7432"),
    );
    expect(found).toEqual([
      { url: "http://localhost:7432", label: "Local (http://localhost:7432)" },
    ]);
  });

  it("lets interactive users choose official, discovered local, or custom URL", async () => {
    const probe = async (url: string) => url === "http://localhost:7432";

    // Default (empty) -> official
    expect(
      await resolveLoginTarget(
        {},
        { probe, prompt: async () => "", stdout: () => {}, isTTY: true },
      ),
    ).toBe(OFFICIAL_AUTH_URL);

    // Choice 2 -> discovered localhost
    expect(
      await resolveLoginTarget(
        {},
        { probe, prompt: async () => "2", stdout: () => {}, isTTY: true },
      ),
    ).toBe("http://localhost:7432");

    // Choice 3 -> custom URL
    const answers = ["3", "https://fleet.internal:8443/"];
    expect(
      await resolveLoginTarget(
        {},
        { probe, prompt: async () => answers.shift() ?? "", stdout: () => {}, isTTY: true },
      ),
    ).toBe("https://fleet.internal:8443");
  });

  it("persists auth state on login and clears on logout", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ay-auth-test-"));
    try {
      const lines: string[] = [];
      const code = await cmdAuth(
        ["login", "--url", "http://localhost:7432", "--token", "tok123", "--no-open"],
        {
          home,
          stdout: (l) => lines.push(l),
        },
      );
      expect(code).toBe(0);
      expect(readAuthState(home)?.url).toBe("http://localhost:7432");
      expect(readAuthState(home)?.token).toBe("tok123");

      const statusLines: string[] = [];
      expect(await cmdAuth(["status"], { home, stdout: (l) => statusLines.push(l) })).toBe(0);
      expect(statusLines.join("\n")).toContain("http://localhost:7432");
      expect(statusLines.join("\n")).toContain("***");

      expect(await cmdAuth(["logout"], { home, stdout: () => {} })).toBe(0);
      expect(readAuthState(home)).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
