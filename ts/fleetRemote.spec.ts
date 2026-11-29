import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  expandEnv,
  hostRefs,
  inlineRef,
  isRemoteRef,
  referenceHosts,
  remoteConfig,
  remoteLabel,
  remoteTarget,
  remoteTemplate,
  saveRemoteRefs,
  templateRef,
} from "./fleetRemote.ts";
import { readRemotes, writeRemoteAlias } from "./remotes.ts";

// Synthetic secrets, distinctive enough to grep for in stored files.
const roomSecret = "e1." + "5ec2e7".repeat(10) + "5ec2";
const joinSecret = "j1." + "7015ec".repeat(4);
const hostLink = `webrtc://room-alpha:${roomSecret}:${joinSecret}@signal.example`;
const viewLink = `webrtc://room-alpha:${roomSecret}@signal.example`;
const share = "https://host-b.example/#k=tok-synthetic-4f1d";
const direct = "tok-synthetic-9a2b@host-c.example:7432";
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "fleet-remote-"));
  vi.stubEnv("AGENT_YES_HOME", dir);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

it("tells references from links and expands templates only where used", () => {
  for (const ref of ["local", "team-room:host-b", "${FLEET_REMOTE}", "team-room:${MEMBER}"])
    expect(isRemoteRef(ref)).toBe(true);
  for (const link of [hostLink, share, direct]) expect(isRemoteRef(link)).toBe(false);
  // A literal credential around a variable is still a credential.
  for (const mixed of ["tok@${FLEET_BOX}:7432", "https://${FLEET_BOX}/#k=tok"])
    expect(isRemoteRef(mixed)).toBe(false);
  expect(remoteTemplate("team-room:${MEMBER}")).toBe("team-room:${MEMBER}");
  expect(remoteTemplate("tok@${FLEET_BOX}:7432")).toBeUndefined();
  expect(remoteTemplate(undefined)).toBeUndefined();
  expect(templateRef("Note ${FLEET_NOTE}.")).toBe("Note ${FLEET_NOTE}.");
  expect(templateRef("${FLEET_REMOTE}")).toBe("${FLEET_REMOTE}");
  expect(templateRef("host-b")).toBeUndefined();
  expect(templateRef(undefined)).toBeUndefined();
  vi.stubEnv("FLEET_MEMBER", "host-b");
  expect(expandEnv("team-room:${FLEET_MEMBER}")).toBe("team-room:host-b");
  expect(() => expandEnv("${FLEET_UNSET}")).toThrow("Missing environment variable FLEET_UNSET");
});

it("saves what a client needs for each kind of link", () => {
  // A room's join secret is for hosts only.
  expect(remoteConfig(hostLink)).toEqual({ url: viewLink, token: "" });
  expect(remoteConfig(viewLink)).toEqual({ url: viewLink, token: "" });
  expect(remoteConfig(share)).toEqual({
    url: "https://host-b.example",
    token: "tok-synthetic-4f1d",
  });
  expect(remoteConfig(direct)).toEqual({
    url: "http://host-c.example:7432",
    token: "tok-synthetic-9a2b",
  });
  for (const spec of [direct + ":agt_aaaa1111", "not a link"])
    expect(() => remoteConfig(spec)).toThrow(/Expected a host alias/);
});

it("names links without their secrets, reuses saved credentials and never overwrites another", async () => {
  // The same room through its host and view links is one destination.
  const room = inlineRef(hostLink);
  expect(room).toBe("fleet-room-room-alpha");
  expect(inlineRef(viewLink)).toBe(room);
  expect(remoteTarget(room)).toBe(hostLink);
  // A second credential for the same host gets its own alias, in this process and once saved.
  expect(inlineRef(direct)).toBe("fleet-host-c.example-7432");
  const rotated = "tok-synthetic-77aa@host-c.example:7432";
  expect(inlineRef(rotated)).toBe("fleet-host-c.example-7432-2");
  await saveRemoteRefs([room, "fleet-host-c.example-7432", "fleet-host-c.example-7432-2"]);
  expect(inlineRef(rotated)).toBe("fleet-host-c.example-7432-2");
  expect(remoteTarget("fleet-host-c.example-7432-2")).toBe("fleet-host-c.example-7432-2");
  // A user's own alias for the same credential is reused; one for another credential is kept.
  await writeRemoteAlias("box", remoteConfig(share));
  expect(inlineRef(share)).toBe("box");
  await writeRemoteAlias("fleet-host-d.example", { url: "https://host-d.example", token: "other" });
  expect(inlineRef("https://host-d.example/#k=tok-synthetic-d0d0")).toBe("fleet-host-d.example-2");
  const remotes = await readRemotes();
  expect(remotes.get("fleet-host-d.example")).toEqual({
    url: "https://host-d.example",
    token: "other",
  });
  expect(remotes.get(room)).toEqual({ url: viewLink, token: "" });
  const text = await readFile(path.join(dir, "remotes.yaml"), "utf8");
  expect(text).not.toContain(joinSecret);
  if (process.platform !== "win32")
    expect((await stat(path.join(dir, "remotes.yaml"))).mode & 0o777).toBe(0o600);
});

it("refuses to store a credential or replace an alias another credential took", async () => {
  await expect(saveRemoteRefs([undefined, "local", "${FLEET_REMOTE}"])).resolves.toBeUndefined();
  await expect(saveRemoteRefs([share])).rejects.toThrow(/Refusing to store a remote credential/);
  const ref = inlineRef("https://host-e.example/#k=tok-synthetic-e0e0");
  await writeRemoteAlias(ref, { url: "https://host-e.example", token: "other" });
  await expect(saveRemoteRefs([ref])).rejects.toThrow(`${ref} now holds a different credential`);
  // Another process saving the same credential under that name first is fine.
  const same = inlineRef("https://host-g.example/#k=tok-synthetic-a0a0");
  await writeRemoteAlias(same, remoteConfig("https://host-g.example/#k=tok-synthetic-a0a0"));
  await expect(saveRemoteRefs([same])).resolves.toBeUndefined();
  expect(remoteTarget(same)).toBe(same);
});

it("labels references without their credentials", () => {
  vi.stubEnv("FLEET_REMOTE", share);
  expect(remoteLabel("team-room:host-b")).toBe("team-room:host-b");
  expect(remoteLabel("${FLEET_REMOTE}")).toBe("host-b.example");
  expect(remoteLabel("${FLEET_UNSET}")).toBe("${FLEET_UNSET}");
});

it("replaces inline hosts in a document and lists its host fields", () => {
  const doc = {
    defaults: { host: direct },
    hosts: { "room-b": { remote: hostLink }, "share-b": { remote: "${FLEET_REMOTE}" }, bare: null },
    agents: { lead: { host: "room-b" }, worker: {}, gone: null },
  };
  expect(referenceHosts(doc)).toBe(true);
  expect(doc).toMatchObject({
    defaults: { host: "fleet-host-c.example-7432" },
    hosts: {
      "room-b": { remote: "fleet-room-room-alpha" },
      "share-b": { remote: "${FLEET_REMOTE}" },
    },
  });
  expect(referenceHosts(doc)).toBe(false);
  expect(hostRefs(doc)).toEqual([
    "fleet-host-c.example-7432",
    "fleet-room-room-alpha",
    "${FLEET_REMOTE}",
    "room-b",
  ]);
  expect(referenceHosts({})).toBe(false);
  expect(hostRefs({})).toEqual([]);
});
