import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cmdMint } from "./widget.ts";

describe("ay mint --help / -h", () => {
  let out = "";
  let err = "";

  beforeEach(() => {
    out = "";
    err = "";
    vi.spyOn(process.stdout, "write").mockImplementation((c: any) => ((out += String(c)), true));
    vi.spyOn(process.stderr, "write").mockImplementation((c: any) => ((err += String(c)), true));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prints usage and exits 0 on --help and -h instead of throwing unknown flag", async () => {
    expect(await cmdMint(["--help"])).toBe(0);
    expect(out).toContain("Usage:");
    expect(out).toContain("ay mint <pid|viewer|url|*> --caps");
    expect(err).toBe("");

    out = "";
    expect(await cmdMint(["-h"])).toBe(0);
    expect(out).toContain("Usage:");
    expect(out).toContain("--ttl");
    expect(err).toBe("");

    out = "";
    expect(await cmdMint(["1111", "--help"])).toBe(0);
    expect(out).toContain("Usage:");
  });

  it("still rejects unknown flags and missing arguments", async () => {
    await expect(cmdMint(["--bogus"])).rejects.toThrow("unknown flag --bogus");
    await expect(cmdMint([])).rejects.toThrow("usage: ay mint <pid|viewer|url|*> --caps");
  });

  it("routes `ay mint --help` and `ay mint -h` cleanly through runSubcommand with exit 0", async () => {
    const { runSubcommand } = await import("./subcommands.ts");
    expect(await runSubcommand(["bun", "cli.js", "mint", "--help"])).toBe(0);
    expect(out).toContain("Usage:");
    expect(err).toBe("");

    out = "";
    expect(await runSubcommand(["bun", "cli.js", "mint", "-h"])).toBe(0);
    expect(out).toContain("ay mint <pid|viewer|url|*> --caps");
    expect(err).toBe("");
  });
});
