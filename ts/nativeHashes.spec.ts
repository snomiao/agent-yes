import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { hashNatives } from "./nativeHashes.ts";

it("lists the binaries of every platform and nothing else beside them", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ay-natives-"));
  const names = ["agent-yes-native", "ayrs"];
  try {
    expect(hashNatives(path.join(dir, "none"), names)).toBeUndefined();
    for (const file of ["linux-x64/ayrs", "win32-x64/ayrs.exe", "win32-x64/agent-yes-native.exe"]) {
      mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
      writeFileSync(path.join(dir, file), file);
      writeFileSync(path.join(dir, path.dirname(file), "THIRD-PARTY-NOTICES"), "");
    }
    // printf linux-x64/ayrs | sha256sum
    expect(hashNatives(dir, names)).toEqual({
      "linux-x64": { ayrs: "99580827b78a9b8e02a5f072ea63740fd510a303d15afc46f3df3b672199b58f" },
      "win32-x64": {
        "agent-yes-native.exe": "5d10980e7a118d2ad9cd24acb9d82789447f377bb2b7b56b9ddc19ddb32528f3",
        "ayrs.exe": "371899d8e87fd7ba2deace496c22381508874a46ea1ae423dc2da9a1b70551a8",
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
