import { describe, it, expect } from "vitest";
import {
  privateRoomMatches,
  validatePrivateRoomSnapshot,
  type PrivateRoomSnapshot,
} from "./privateRoomContract.ts";

const roomUrl =
  "webrtc://r000000000000:e1." +
  "a".repeat(64) +
  ":j1." +
  "b".repeat(64) +
  "@signal.example.invalid";
const snapshot: PrivateRoomSnapshot = {
  platform: "linux",
  path: "/repo/private-room.json",
  contents: JSON.stringify({ version: 1, roomUrl, memberName: "alpha" }),
  regularFile: true,
  symlink: false,
  ownerMatches: true,
  mode: 0o600,
  identity: "fixture-inode-v1",
};
describe("private room snapshot contract (no filesystem IO)", () => {
  it("returns only a nonsecret path bound to the exact normalized room", () => {
    const result = validatePrivateRoomSnapshot(snapshot);
    expect(result).toEqual({ kind: "validated", file: { path: snapshot.path } });
    if (result.kind !== "validated") throw new Error();
    expect(privateRoomMatches(result.file, roomUrl)).toBe(true);
    expect(privateRoomMatches(result.file, roomUrl.replace("r000000000000", "r111111111111"))).toBe(
      false,
    );
    expect(privateRoomMatches({ ...result.file })).toBe(false);
    expect(JSON.stringify(result)).not.toContain("e1.");
  });
  it.each([
    { regularFile: false },
    { symlink: true },
    { ownerMatches: false },
    { mode: 0o644 },
    { mode: 0o400 },
    { mode: 0o4600 },
    { identity: "" },
    { path: "relative" },
    { contents: "invalid synthetic JSON" },
    { contents: "null" },
    { contents: "[]" },
    { contents: " ".repeat(65537) },
    ...[
      { version: 2, roomUrl },
      { version: 1, roomUrl, extra: true },
      { version: 1 },
      { version: 1, roomUrl: 12 },
      { version: 1, roomUrl: "invalid" },
      { version: 1, roomUrl: roomUrl.replace("e1.", "e2.") },
      { version: 1, roomUrl, memberName: 12 },
      { version: 1, roomUrl, memberName: "bad\nname" },
    ].map((row) => ({ contents: JSON.stringify(row) })),
  ])("refuses unsafe or invalid evidence %# without leaking contents", (change) => {
    const result = validatePrivateRoomSnapshot({ ...snapshot, ...change });
    expect(result.kind).toBe("refuse");
    expect(JSON.stringify(result)).not.toContain("e1.");
  });
  it("requires independent private ACL evidence on Windows", () => {
    expect(
      validatePrivateRoomSnapshot({ ...snapshot, platform: "win32", path: "C:\\repo\\room.json" })
        .kind,
    ).toBe("refuse");
    expect(
      validatePrivateRoomSnapshot({
        ...snapshot,
        platform: "win32",
        path: "C:\\repo\\room.json",
        aclPrivate: true,
      }).kind,
    ).toBe("validated");
  });
  it("accepts a view-only file without inventing a join credential", () => {
    expect(
      validatePrivateRoomSnapshot({
        ...snapshot,
        contents: JSON.stringify({ version: 1, roomUrl: roomUrl.replace(/:j1\.[a-f0-9]{64}/, "") }),
      }).kind,
    ).toBe("validated");
  });
});
