import { posix, win32 } from "node:path";
import { toWebrtcUrl } from "./webrtcLink.ts";

/** Offline evidence only. A future reader must open without following symlinks,
 * fstat that handle and revalidate identity under the install lock. */
export type PrivateRoomSnapshot = {
  platform: "darwin" | "linux" | "win32";
  path: string;
  contents: string;
  regularFile: boolean;
  symlink: boolean;
  ownerMatches: boolean;
  mode: number;
  aclPrivate?: boolean;
  identity: string;
};
export type PrivateRoomFile = { readonly path: string };
const evidence = new WeakMap<PrivateRoomFile, { room: string; identity: string }>();

/** Validate a supplied snapshot, without filesystem IO or environment writes.
 * Only a path is returned; credentials stay in private, transient evidence. */
export function validatePrivateRoomSnapshot(snapshot: PrivateRoomSnapshot) {
  const fail = () =>
    ({
      kind: "refuse",
      reason: "Private room snapshot is invalid or insufficiently protected",
    }) as const;
  if (!snapshot.regularFile || snapshot.symlink || !snapshot.ownerMatches || !snapshot.identity)
    return fail();
  if (!(snapshot.platform === "win32" ? win32 : posix).isAbsolute(snapshot.path)) return fail();
  if (
    snapshot.platform === "win32"
      ? snapshot.aclPrivate !== true
      : (snapshot.mode & 0o7777) !== 0o600
  )
    return fail();
  if (Buffer.byteLength(snapshot.contents, "utf8") > 65536) return fail();
  let data: unknown;
  try {
    data = JSON.parse(snapshot.contents);
  } catch {
    return fail();
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return fail();
  const row = data as Record<string, unknown>;
  if (
    Object.keys(row).some((k) => !["version", "roomUrl", "memberName"].includes(k)) ||
    row.version !== 1 ||
    typeof row.roomUrl !== "string"
  )
    return fail();
  if (
    row.memberName !== undefined &&
    (typeof row.memberName !== "string" || !/^[a-zA-Z0-9._ -]{1,64}$/.test(row.memberName))
  )
    return fail();
  const room = toWebrtcUrl(row.roomUrl, { join: true });
  if (!room || !/^webrtc:\/\/[^:\s]+:e1\.[0-9a-f]{64}(?::j1\.[0-9a-f]{64})?@[^\s/]+$/i.test(room))
    return fail();
  const file: PrivateRoomFile = Object.freeze({ path: snapshot.path });
  evidence.set(file, { room, identity: snapshot.identity });
  return { kind: "validated", file } as const;
}

/** A copied/deserialized path alone is not validated evidence. */
export function privateRoomMatches(
  file: PrivateRoomFile,
  normalizedRoom?: string,
  requireJoin = false,
) {
  const value = evidence.get(file);
  return (
    value !== undefined &&
    (normalizedRoom === undefined || value.room === normalizedRoom) &&
    (!requireJoin || value.room.includes(":j1."))
  );
}
