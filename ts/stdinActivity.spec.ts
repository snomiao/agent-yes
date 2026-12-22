import { mkdtemp, readFile, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lastStdinAt } from "./subcommands.ts";
import { stdinActivityFile, touchStdinActivity } from "./stdinActivity.ts";

describe("touchStdinActivity", () => {
  let home = "";
  let prev: string | undefined;
  beforeEach(async () => {
    prev = process.env.AGENT_YES_HOME;
    home = await mkdtemp(path.join(tmpdir(), "ay-stdin-activity-"));
    process.env.AGENT_YES_HOME = home;
  });
  afterEach(async () => {
    if (prev === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = prev;
    await rm(home, { recursive: true, force: true });
  });

  it("stamps activity/<pid>.stdin so the local idle clock sees delivered input", async () => {
    await touchStdinActivity(1111, 1_700_000_000_000);
    expect(stdinActivityFile(1111)).toBe(path.join(home, "activity", "1111.stdin"));
    expect(await readFile(stdinActivityFile(1111), "utf-8")).toBe("1700000000000");
    expect(await lastStdinAt(1111)).toBe(1_700_000_000_000);
  });
});
