import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isUserTyping, lastStdinAt } from "./subcommands.ts";
import { inputActivityFile, lastInputAt, touchInputActivity } from "./stdinActivity.ts";

describe("touchInputActivity", () => {
  let home = "";
  let prev: string | undefined;
  beforeEach(async () => {
    prev = process.env.AGENT_YES_HOME;
    home = await mkdtemp(path.join(tmpdir(), "ay-input-activity-"));
    process.env.AGENT_YES_HOME = home;
  });
  afterEach(async () => {
    if (prev === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = prev;
    await rm(home, { recursive: true, force: true });
  });

  it("stamps activity/<pid>.input, never the human .stdin marker", async () => {
    await touchInputActivity(1111);
    expect(inputActivityFile(1111)).toBe(path.join(home, "activity", "1111.input"));
    expect(await lastInputAt(1111)).toBeGreaterThan(0);
    expect(await lastStdinAt(1111)).toBeNull();
    expect(await isUserTyping(1111)).toBe(false);
  });
});
