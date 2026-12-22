import { afterEach, expect, it, vi } from "vitest";
import { expandEnv, isHostRef, literalSecrets, maskSecrets, strings } from "./fleetRemote.ts";

// Synthetic secrets, distinctive enough to grep for.
const roomSecret = "e1." + "5ec2e7".repeat(10) + "5ec2";
const joinSecret = "j1." + "7015ec".repeat(4);
afterEach(() => vi.unstubAllEnvs());

it("stores a host as written only when it can't hold a credential", () => {
  for (const ref of ["local", "host-b", "team-room:host-b", "${FLEET_REMOTE}", "team-room:${M}"])
    expect(isHostRef(ref)).toBe(true);
  for (const link of [
    `webrtc://room-alpha:${roomSecret}@signal.example`,
    "https://host-b.example/#k=tok-synthetic-4f1d",
    "abcd@short.example:7432",
    // A literal credential around a variable is still a credential.
    "tok-synthetic-9a2b@${FLEET_BOX}:7432",
  ])
    expect(isHostRef(link)).toBe(false);
  vi.stubEnv("FLEET_MEMBER", "host-b");
  expect(expandEnv("team-room:${FLEET_MEMBER}")).toBe("team-room:host-b");
  expect(() => expandEnv("${FLEET_UNSET}")).toThrow("Missing environment variable FLEET_UNSET");
});

it("finds every credential written literally in a recognised link", () => {
  const cases: [string, string[]][] = [
    [`webrtc://room-alpha:${roomSecret}:${joinSecret}@signal.example`, [roomSecret, joinSecret]],
    [
      `See https://agent-yes.example/room/#room=alpha&s=${roomSecret}&j=${joinSecret} first.`,
      [roomSecret, joinSecret],
    ],
    ["Open https://host-b.example/#k=tok-synthetic-4f1d now", ["tok-synthetic-4f1d"]],
    ["abcd@short.example:7432", ["abcd"]],
    ["Try abcd@short.example:7432:agt_aaaa1111 later", ["abcd"]],
    ["tok-synthetic-9a2b@${FLEET_BOX}:7432", ["tok-synthetic-9a2b"]],
    // From the environment, not written literally.
    ["${FLEET_REMOTE}", []],
    ["https://host-b.example/#k=${FLEET_TOKEN}", []],
    [`https://agent-yes.example/room/#room=alpha&s=\${FLEET_ROOM}&j=${joinSecret}`, [joinSecret]],
    // Not a credential.
    ["ssh://git@host-p.example:2222/acme/acme", []],
    ["https://docs.example/fleet#setup", []],
    ["Masked https://host-b.example/#k=*** already", []],
    ["webrtc://broken", []],
    // An ordinary URL whose fragment has a colon parses as a room link, but not as a secret one.
    ["See https://docs.example/page#setup:steps", []],
    ["Open https://agent-yes.example/w/#room-alpha:" + "c0ffee".repeat(3), ["c0ffee".repeat(3)]],
    ["Reach me at 7432 or later", []],
  ];
  for (const [text, secrets] of cases) expect(literalSecrets(text), text).toEqual(secrets);
});

it("masks secrets in every string of a document and leaves its keys alone", () => {
  const doc = { abcd: ["Token abcd", { note: "abcd@short.example:7432" }], n: 1, none: null };
  expect(strings(doc)).toEqual(["Token abcd", "abcd@short.example:7432"]);
  expect(maskSecrets(doc, ["abcd", ""])).toEqual({
    abcd: ["Token ***", { note: "***@short.example:7432" }],
    n: 1,
    none: null,
  });
});
