import { describe, expect, it } from "vitest";
import {
  MAX_RESULT_CHARS,
  MCP_TOOLS,
  findTool,
  listedTools,
  parseScopes,
  sanitizeResult,
  textResult,
} from "./mcpTools.ts";

describe("mcpTools", () => {
  it("parses scopes, dropping unknown ones and keeping canonical order", () => {
    expect(parseScopes("ay:write  ay:read openid")).toEqual(["ay:read", "ay:write"]);
    expect(parseScopes("")).toEqual([]);
    expect(parseScopes(null)).toEqual([]);
  });

  it("advertises the five core tools, each with a scope and a closed schema", () => {
    expect(MCP_TOOLS.map((t) => t.name)).toEqual([
      "ay_ls",
      "ay_status",
      "ay_tail",
      "ay_send",
      "ay_spawn",
    ]);
    for (const t of MCP_TOOLS) {
      expect(t.inputSchema.additionalProperties).toBe(false);
      expect(t.annotations.readOnlyHint).toBe(t.scope === "ay:read");
    }
    expect(findTool("ay_tail")?.scope).toBe("ay:read");
    expect(findTool("rm_rf")).toBeUndefined();
  });

  it("lists only what a token's scopes allow, without the internal scope field", () => {
    const read = listedTools(["ay:read"]);
    expect(read.map((t) => t.name)).toEqual(["ay_ls", "ay_status", "ay_tail"]);
    expect(read.every((t) => !("scope" in t))).toBe(true);
    expect(listedTools(["ay:read", "ay:write"])).toHaveLength(5);
    expect(listedTools([])).toEqual([]);
  });

  it("turns malformed host results into errors and clips oversized text", () => {
    expect(sanitizeResult(null)).toEqual(textResult("malformed result from host", true));
    expect(sanitizeResult({ content: "x" }).isError).toBe(true);
    expect(sanitizeResult({ content: [{ type: "image", data: "…" }] })).toEqual(
      textResult("empty result from host", true),
    );
    const big = "a".repeat(MAX_RESULT_CHARS + 10);
    const clipped = sanitizeResult({
      content: [
        { type: "text", text: big },
        { type: "text", text: "more" },
      ],
    });
    expect(clipped.content).toHaveLength(1);
    expect(clipped.content[0]!.text.endsWith("…[truncated]")).toBe(true);
    expect(sanitizeResult({ content: [{ type: "text", text: "boom" }], isError: true })).toEqual(
      textResult("boom", true),
    );
    expect(sanitizeResult({ content: [{ type: "text", text: "ok" }], isError: "yes" })).toEqual(
      textResult("ok"),
    );
  });
});
