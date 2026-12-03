import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  NATIVE_LS_CHILD_ENV,
  NATIVE_LS_FALLBACK_EXIT,
  nativeLsBinaryCandidates,
  runNativeLs,
  wantsNativeLs,
} from "./nativeLs.ts";

describe("wantsNativeLs", () => {
  it("takes only ls/list with --json", () => {
    expect(wantsNativeLs(["ls", "--json"], {})).toBe(true);
    expect(wantsNativeLs(["list", "repo", "--json=true", "--all"], {})).toBe(true);
    expect(wantsNativeLs(["ls"], {})).toBe(false);
    expect(wantsNativeLs(["ls", "--json=false"], {})).toBe(false);
    expect(wantsNativeLs(["status", "--json"], {})).toBe(false);
    expect(wantsNativeLs(["claude", "ls", "--json"], {})).toBe(false);
  });

  it("stays off for a nested launcher and on opt-out", () => {
    expect(wantsNativeLs(["ls", "--json"], { [NATIVE_LS_CHILD_ENV]: "1" })).toBe(false);
    expect(wantsNativeLs(["ls", "--json"], { AGENT_YES_NO_NATIVE_LS: "1" })).toBe(false);
  });
});

describe("nativeLsBinaryCandidates", () => {
  it("lists the dev build, the package bin dir and the version-scoped cache", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ay-native-ls-"));
    try {
      writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "9.9.9" }));
      const c = nativeLsBinaryCandidates(
        root,
        { AGENT_YES_CACHE_DIR: "/cache/ay" },
        "linux",
        "x64",
      );
      expect(c).toEqual([
        path.join(root, "rs/target/release/agent-yes"),
        path.join(root, "rs/target/debug/agent-yes"),
        path.join(root, "bin/agent-yes-linux-x64-musl"),
        path.join("/cache/ay", "bin/9.9.9/agent-yes-linux-x64-musl"),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === "win32")("runNativeLs", () => {
  let root = "";
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = "";
  });

  // A stand-in Rust binary at the dev-build path that exits with `code`.
  const fakeBinary = (code: number): void => {
    root = mkdtempSync(path.join(tmpdir(), "ay-native-ls-"));
    const dir = path.join(root, "rs/target/release");
    mkdirSync(dir, { recursive: true });
    const bin = path.join(dir, "agent-yes");
    writeFileSync(bin, `#!/bin/sh\n[ -n "$${NATIVE_LS_CHILD_ENV}" ] || exit 3\nexit ${code}\n`);
    chmodSync(bin, 0o755);
  };

  it("returns the binary's exit code when it answered", () => {
    fakeBinary(0);
    expect(runNativeLs(["ls", "--json"], root)).toBe(0);
  });

  it("continues in TS when the binary hands the call back", () => {
    fakeBinary(NATIVE_LS_FALLBACK_EXIT);
    expect(runNativeLs(["ls", "--json"], root)).toBeNull();
  });

  it("continues in TS when there is no binary or the call is not a JSON listing", () => {
    root = mkdtempSync(path.join(tmpdir(), "ay-native-ls-"));
    expect(runNativeLs(["ls", "--json"], root)).toBeNull();
    fakeBinary(0);
    expect(runNativeLs(["ls"], root)).toBeNull();
  });
});
