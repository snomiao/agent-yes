import { afterEach, describe, expect, test, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { collectUsage, parseUsage } from "./usageStore.ts";
import { encodeProjectSlug } from "./histStore.ts";

afterEach(() => vi.unstubAllEnvs());
describe("provider usage observations", () => {
  test("Codex cumulative totals are not summed; quota-only events still refresh windows", () => {
    const parsed = parseUsage(
      "codex",
      [
        { type: "session_meta", payload: { id: "session-a" } },
        {
          type: "event_msg",
          timestamp: "2026-01-01T00:00:00Z",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 100,
                output_tokens: 20,
                total_tokens: 120,
              },
            },
            rate_limits: {
              primary: { used_percent: 20, resets_at: 1767240000 },
            },
          },
        },
        {
          type: "event_msg",
          timestamp: "2026-01-01T00:01:00Z",
          payload: {
            type: "token_count",
            info: null,
            rate_limits: {
              primary: { used_percent: 90, resets_at: 1767240000 },
            },
          },
        },
      ],
      0,
    );
    expect(parsed.tokens?.total).toBe(120);
    expect(parsed.quotas[0]?.usedPercent).toBe(90);
    expect(parsed.quotas[0]?.observedAt).toBe(Date.parse("2026-01-01T00:01:00Z"));
  });
  test("Claude streaming duplicates replace the same message; cache tokens count once", () => {
    const result = parseUsage(
      "claude",
      [
        {
          type: "assistant",
          message: {
            id: "m1",
            usage: {
              input_tokens: 10,
              output_tokens: 1,
              cache_read_input_tokens: 100,
            },
          },
        },
        {
          type: "assistant",
          message: {
            id: "m1",
            usage: {
              input_tokens: 10,
              output_tokens: 5,
              cache_read_input_tokens: 100,
            },
          },
        },
        {
          type: "assistant",
          message: {
            id: "m2",
            usage: {
              input_tokens: 20,
              output_tokens: 5,
              cache_creation_input_tokens: 30,
            },
          },
        },
      ],
      1000,
    );
    expect(result.tokens).toEqual({
      input: 30,
      output: 10,
      cached: 100,
      cacheCreation: 30,
      reasoning: 0,
      total: 170,
    });
    expect(result.quotas).toEqual([]);
  });
  test("statusline quota is separate from context-window percentage", () => {
    const result = parseUsage(
      "claude",
      [
        {
          session_id: "a",
          context_window: {
            used_percentage: 99,
            total_input_tokens: 10,
            total_output_tokens: 2,
          },
          rate_limits: { five_hour: { used_percentage: 40, resets_at: 12345 } },
          cost: { total_cost_usd: 0.12 },
        },
      ],
      1000,
    );
    expect(result.quotas).toEqual([
      {
        name: "five_hour",
        usedPercent: 40,
        resetsAt: 12345000,
        observedAt: 1000,
      },
    ]);
    expect(result.costUsd).toBe(0.12);
  });
  test("Gemini tokens and quota buckets use independent provider fields", () => {
    const result = parseUsage(
      "gemini",
      [
        {
          type: "gemini",
          id: "a",
          tokens: { input: 10, output: 4, cached: 3, thoughts: 2, total: 16 },
        },
        {
          buckets: [
            {
              modelId: "model-a",
              remainingFraction: 0.2,
              resetTime: "2026-01-02T00:00:00Z",
            },
          ],
        },
      ],
      1000,
    );
    expect(result.tokens?.total).toBe(16);
    expect(result.quotas[0]?.usedPercent).toBe(80);
    expect(
      parseUsage("gemini", [{ type: "gemini", id: "b", content: "no tokens" }], 1000).tokens,
    ).toBeNull();
  });
  test("collects only the workspace, persists no prompt text, and preserves observation freshness", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "ay-usage-"));
    const cwd = path.join(home, "workspace");
    vi.stubEnv("CODEX_HOME", path.join(home, ".codex"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(home, ".claude"));
    vi.stubEnv("GEMINI_CLI_HOME", home);
    const save = async (file: string, value: unknown) => {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(value) + "\n");
    };
    try {
      const codex = path.join(home, ".codex/sessions/2026/01/01/rollout-a.jsonl");
      await save(codex, {
        type: "session_meta",
        payload: { id: "codex-a", cwd },
      });
      await writeFile(
        codex,
        JSON.stringify({
          type: "session_meta",
          payload: { id: "codex-a", cwd },
        }) +
          "\n" +
          JSON.stringify({
            type: "event_msg",
            timestamp: "2026-01-01T00:00:00Z",
            payload: {
              type: "token_count",
              info: { total_token_usage: { total_tokens: 42 } },
            },
          }) +
          '\n{"partial":',
      );
      await save(path.join(home, ".claude/projects", encodeProjectSlug(cwd), "claude-a.jsonl"), {
        sessionId: "claude-a",
        timestamp: "2026-01-01T00:00:00Z",
        type: "assistant",
        message: {
          id: "a",
          content: "PRIVATE_PROMPT",
          usage: { input_tokens: 3, output_tokens: 4 },
        },
      });
      await save(path.join(home, ".gemini/projects.json"), {
        projects: { [cwd]: "workspace-a" },
      });
      await save(path.join(home, ".gemini/tmp/workspace-a/chats/session-a.json"), {
        sessionId: "gemini-a",
        messages: [
          {
            type: "gemini",
            id: "a",
            timestamp: "2026-01-01T00:00:00Z",
            tokens: { input: 4, output: 5, total: 9 },
          },
        ],
      });
      const snapshots = await collectUsage(cwd, home);
      expect(snapshots).toHaveLength(3);
      expect(snapshots.find((s) => s.provider === "codex")?.tokens?.total).toBe(42);
      expect(JSON.stringify(snapshots)).not.toContain("PRIVATE_PROMPT");
      expect((await collectUsage(cwd, home)).map((s) => s.observedAt)).toEqual(
        snapshots.map((s) => s.observedAt),
      );
      expect(await collectUsage(path.join(home, "other"), home)).toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
