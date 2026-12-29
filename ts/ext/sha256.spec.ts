import { createHash } from "crypto";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "./sha256.ts";

describe("sha256Hex", () => {
  it("matches node:crypto for empty, short, multi-block and non-ASCII input", () => {
    for (const s of [
      "",
      "abc",
      "https://shop.example/prices#top",
      "x".repeat(55),
      "x".repeat(56),
      "x".repeat(64),
      "y".repeat(1000),
      "ページ 頁面 🧪",
    ])
      expect(sha256Hex(s)).toBe(createHash("sha256").update(s).digest("hex"));
  });
});
