import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import YAML from "yaml";
import { machoSignature } from "../.github/scripts/macho-signed.mjs";

// The launcher rejects a macOS runner that `codesign --verify` fails
// (ts/rustBinary.ts hasValidMacSignature). zig signed the arm64 build but not
// the x64 one, so on Intel Macs the packaged and downloaded runner was thrown
// away on every start. rust-build.yml now signs x64 and checks every macOS
// binary with .github/scripts/macho-signed.mjs before it is shipped.

const script = path.resolve(".github/scripts/macho-signed.mjs");
const LC_SEGMENT_64 = 0x19,
  LC_CODE_SIGNATURE = 0x1d;

/** A minimal 64-bit Mach-O header followed by the given load commands. */
function thin(cmds: number[], cpu = 0x01000007): Buffer {
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeInt32LE(cpu, 4);
  header.writeUInt32LE(2, 12); // MH_EXECUTE
  header.writeUInt32LE(cmds.length, 16);
  const bodies = cmds.map((cmd) => {
    const body = Buffer.alloc(cmd === LC_CODE_SIGNATURE ? 16 : 72);
    body.writeUInt32LE(cmd, 0);
    body.writeUInt32LE(body.length, 4);
    return body;
  });
  header.writeUInt32LE(
    bodies.reduce((n, b) => n + b.length, 0),
    20,
  );
  return Buffer.concat([header, ...bodies]);
}

/** A universal (fat) file holding the given slices, each in its own 4 KiB page. */
function fat(slices: Buffer[]): Buffer {
  const header = Buffer.alloc(4096);
  header.writeUInt32BE(0xcafebabe, 0);
  header.writeUInt32BE(slices.length, 4);
  const pages = slices.map((slice, i) => {
    header.writeUInt32BE(4096 * (i + 1), 8 + i * 20 + 8); // offset
    header.writeUInt32BE(slice.length, 8 + i * 20 + 12); // size
    const page = Buffer.alloc(4096);
    slice.copy(page);
    return page;
  });
  return Buffer.concat([header, ...pages]);
}

describe("machoSignature", () => {
  it("finds LC_CODE_SIGNATURE in a thin binary", () => {
    expect(machoSignature(thin([LC_SEGMENT_64, LC_CODE_SIGNATURE]))).toBe("signed");
  });

  it("reports a thin binary without one as unsigned (zig's x86_64 output)", () => {
    expect(machoSignature(thin([LC_SEGMENT_64, LC_SEGMENT_64]))).toBe("unsigned");
  });

  it("requires every slice of a universal binary to be signed", () => {
    const signed = thin([LC_SEGMENT_64, LC_CODE_SIGNATURE]);
    const unsigned = thin([LC_SEGMENT_64]);
    expect(machoSignature(fat([signed, signed]))).toBe("signed");
    expect(machoSignature(fat([signed, unsigned]))).toBe("unsigned");
  });

  it("rejects files that are not Mach-O or are truncated", () => {
    expect(machoSignature(Buffer.from("\x7fELF not a mach-o binary at all"))).toBe("not a Mach-O");
    expect(machoSignature(Buffer.alloc(0))).toBe("not a Mach-O");
    expect(machoSignature(thin([LC_SEGMENT_64, LC_CODE_SIGNATURE]).subarray(0, 40))).toBe(
      "not a Mach-O",
    );
  });
});

describe("macho-signed.mjs command", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "macho-signed-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...files: string[]) =>
    spawnSync("node", [script, ...files], {
      encoding: "utf8",
    });

  it("passes when every file is signed and fails on the first unsigned one", () => {
    const signed = path.join(dir, "signed");
    const unsigned = path.join(dir, "unsigned");
    writeFileSync(signed, thin([LC_SEGMENT_64, LC_CODE_SIGNATURE]));
    writeFileSync(unsigned, thin([LC_SEGMENT_64]));
    expect(run(signed).status).toBe(0);
    const failed = run(signed, unsigned);
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain(`unsigned: ${unsigned}`);
  });
});

describe("rust-build.yml signs every macOS binary", () => {
  const workflow = YAML.parse(readFileSync(".github/workflows/rust-build.yml", "utf8"));
  const build = workflow.jobs.build;
  const darwin = build.strategy.matrix.include.filter((leg: { target: string }) =>
    leg.target.endsWith("-apple-darwin"),
  );
  const step = (name: string) => build.steps.find((s: { name?: string }) => s.name === name);

  it("ad-hoc signs each zig-built darwin leg the linker leaves unsigned", () => {
    expect(darwin.length).toBeGreaterThan(0);
    for (const leg of darwin) {
      // zig signs aarch64 links itself; everything else needs rcodesign.
      if (!leg.target.startsWith("aarch64-")) expect(leg["adhoc-sign"], leg.target).toBe(true);
    }
    // rcodesign needs header room for the signature load command.
    expect(step("Build darwin with cargo-zigbuild (Docker)").run).toContain(
      "CARGO_TARGET_X86_64_APPLE_DARWIN_RUSTFLAGS=-C link-arg=-Wl,-headerpad_max_install_names",
    );
    const sign = step("Ad-hoc sign darwin binaries (rcodesign)");
    expect(sign.if).toBe("matrix.adhoc-sign");
    expect(sign.run).toContain('rcodesign" sign');
    expect(sign.run).toContain("sha256sum -c");
  });

  it("checks every darwin binary before it becomes an artifact", () => {
    for (const leg of darwin) expect(leg.zig, leg.target).toBe(true);
    const check = step("Check darwin binaries are signed");
    expect(check.if).toBe("matrix.zig");
    expect(check.run).toContain(".github/scripts/macho-signed.mjs");
    for (const bin of ["agent-yes", "ayrs"]) expect(check.run).toContain(`release/${bin}`);
    const names = build.steps.map((s: { name?: string }) => s.name);
    expect(names.indexOf("Check darwin binaries are signed")).toBeLessThan(
      names.indexOf("Prepare artifact"),
    );
    expect(names.indexOf("Ad-hoc sign darwin binaries (rcodesign)")).toBeLessThan(
      names.indexOf("Check darwin binaries are signed"),
    );
  });
});
