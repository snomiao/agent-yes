import { expect, it } from "vitest";
import { spawnOptionArgs } from "./spawnOptions.ts";

it("converts typed serve options to separate vendor arguments", () => {
  expect(
    spawnOptionArgs("claude", { model: "vendor/model:v1", advisor: "model@v2", effort: "xhigh" }),
  ).toEqual(["--model", "vendor/model:v1", "--advisor", "model@v2", "--effort", "xhigh"]);
  expect(spawnOptionArgs("agy", { effort: "low" })).toEqual(["--effort", "low"]);
});
it.each([
  ["codex", { advisor: "v1" }],
  ["codex", { effort: "low" }],
  ["claude", { effort: "urgent" }],
  ["claude", { model: "--yes" }],
  ["claude", { model: "a".repeat(81) }],
  ["claude", { advisor: "v1\n" }],
  ["claude", { model: null }],
  ["claude", { args: ["--yes"] }],
] as const)("rejects unsupported spawn options for %s", (cli, options) => {
  expect(() => spawnOptionArgs(cli, options)).toThrow();
});
