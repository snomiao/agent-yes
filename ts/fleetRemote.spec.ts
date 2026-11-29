import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  expandEnv,
  hostValues,
  inlineRef,
  isRemoteRef,
  remoteConfig,
  remoteLabel,
  remoteTarget,
  remoteTemplate,
  restoreTemplates,
  saveRemoteRefs,
  savedRef,
  secretFreeDocument,
  secretFreeDraft,
  templateRef,
} from "./fleetRemote.ts";
import { deleteRemoteAlias, readRemotes, writeRemoteAlias } from "./remotes.ts";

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

it("refuses to store a credential and re-picks an alias another credential took first", async () => {
  await expect(saveRemoteRefs([undefined, "local", "${FLEET_REMOTE}"])).resolves.toBeUndefined();
  await expect(saveRemoteRefs([share])).rejects.toThrow(/Refusing to store a remote credential/);
  // Between parsing and saving, another process saves a different credential under the name.
  const link = "https://host-e.example/#k=tok-synthetic-e0e0";
  const ref = inlineRef(link);
  await writeRemoteAlias(ref, { url: "https://host-e.example", token: "other" });
  await saveRemoteRefs([ref]);
  expect(savedRef(ref)).toBe(`${ref}-2`);
  expect(remoteTarget(ref)).toBe(`${ref}-2`);
  expect((await readRemotes()).get(`${ref}-2`)).toEqual(remoteConfig(link));
  expect((await readRemotes()).get(ref)).toEqual({ url: "https://host-e.example", token: "other" });
  // One that saved the same credential under another name first is reused.
  const again = "https://host-g.example/#k=tok-synthetic-a0a0";
  const pending = inlineRef(again);
  await writeRemoteAlias("box-g", remoteConfig(again));
  await saveRemoteRefs([pending]);
  expect(savedRef(pending)).toBe("box-g");
  // That name is never issued again for another credential to the same host.
  const rotated = "https://host-g.example/#k=tok-synthetic-a1a1";
  const next = inlineRef(rotated);
  expect(next).not.toBe(pending);
  await saveRemoteRefs([next]);
  expect(savedRef(next)).toBe(next);
  expect((await readRemotes()).get(next)).toEqual(remoteConfig(rotated));
});

it("keeps both aliases when two fleets save at the same time", async () => {
  const a = inlineRef("synthetic-a@host-a.example:7432");
  const b = inlineRef("synthetic-b@host-b.example:7432");
  await Promise.all([saveRemoteRefs([a]), saveRemoteRefs([b])]);
  const remotes = await readRemotes();
  expect(remotes.has(a) && remotes.has(b)).toBe(true);
});

it("keeps every alias when fleets and remote commands save at the same time", async () => {
  // Two fleets against different hosts, plus `ay remote add` and `rm`, all at once.
  const refs = [
    "https://host-h.example/#k=tok-synthetic-h1h1",
    "tok-synthetic-i2i2@host-i.example:7432",
  ].map(inlineRef);
  await writeRemoteAlias("gone", { url: "https://host-j.example", token: "tok-synthetic-j3j3" });
  await Promise.all([
    saveRemoteRefs([refs[0]]),
    saveRemoteRefs([refs[1]]),
    writeRemoteAlias("box", { url: "https://host-k.example", token: "tok-synthetic-k4k4" }),
    deleteRemoteAlias("gone"),
  ]);
  expect([...(await readRemotes()).keys()].sort()).toEqual(
    ["box", "fleet-host-h.example", "fleet-host-i.example-7432"].sort(),
  );
});

it("replaces the store atomically with an owner-only file", async () => {
  const store = path.join(dir, "remotes.yaml");
  await writeFile(
    store,
    "remotes: {old: {url: 'https://host-l.example', token: tok-synthetic-l5l5}}\n",
    {
      mode: 0o644,
    },
  );
  const before = await stat(store);
  await writeRemoteAlias("box", { url: "https://host-m.example", token: "tok-synthetic-m6m6" });
  const after = await stat(store);
  if (process.platform !== "win32") {
    expect(after.mode & 0o777).toBe(0o600);
    expect(after.ino).not.toBe(before.ino);
  }
  expect([...(await readRemotes()).keys()]).toEqual(["old", "box"]);
  expect((await readdir(dir)).filter((name) => name.startsWith("remotes.yaml"))).toEqual([
    "remotes.yaml",
  ]);
});

it("labels references without their credentials", () => {
  vi.stubEnv("FLEET_REMOTE", share);
  expect(remoteLabel("team-room:host-b")).toBe("team-room:host-b");
  expect(remoteLabel("${FLEET_REMOTE}")).toBe("host-b.example");
  expect(remoteLabel("${FLEET_UNSET}")).toBe("${FLEET_UNSET}");
});

it("scrubs every recognised credential from a document and references its hosts", async () => {
  const stray = "https://host-n.example/#k=tok-synthetic-n7n7";
  const doc = {
    defaults: { host: direct },
    hosts: {
      "room-b": { remote: hostLink, description: `Room ${hostLink}` },
      "share-b": {
        remote: "${FLEET_REMOTE}",
        description: "Shared via tok-synthetic-9a2b@host-c.example:7432",
      },
      bare: null,
    },
    channels: [`Ask in ${stray} or https://docs.example/fleet#setup`],
    agents: {
      lead: {
        host: "room-b",
        prompt: `Join ${viewLink}. Token ${roomSecret}. Keep \${FLEET_NOTE}.`,
        from: "ssh://git@host-p.example:2222/acme/acme",
      },
      worker: {},
      gone: null,
    },
  };
  const draft = secretFreeDraft(doc, [hostLink, direct]);
  const text = JSON.stringify(draft);
  for (const secret of [roomSecret, joinSecret, "tok-synthetic-9a2b", "tok-synthetic-n7n7"])
    expect(text).not.toContain(secret);
  expect(draft).toMatchObject({
    defaults: { host: "fleet-host-c.example-7432" },
    hosts: {
      "room-b": { remote: "fleet-room-room-alpha" },
      "share-b": { remote: "${FLEET_REMOTE}" },
    },
    channels: ["Ask in https://host-n.example/#k=*** or https://docs.example/fleet#setup"],
    agents: {
      lead: {
        host: "room-b",
        prompt: "Join webrtc://room-alpha:***@signal.example. Token ***. Keep ${FLEET_NOTE}.",
      },
    },
  });
  expect(doc.hosts["room-b"].remote).toBe(hostLink);
  // A user@host:port inside another URL, such as a workspace source, is left alone.
  expect(draft.agents.lead.from).toBe("ssh://git@host-p.example:2222/acme/acme");
  expect(hostValues(draft)).toEqual([
    "fleet-host-c.example-7432",
    "fleet-room-room-alpha",
    "${FLEET_REMOTE}",
    "room-b",
  ]);
  expect(hostValues({})).toEqual([]);
  // A malformed room link or a link without a token has no credential to find.
  expect(
    secretFreeDraft({ note: "webrtc://broken" }, ["webrtc://broken", "https://host-o.example/"]),
  ).toEqual({
    note: "webrtc://broken",
  });
  // Saving names only saved aliases.
  const saved = await secretFreeDocument(doc, [hostLink, direct]);
  const remotes = await readRemotes();
  for (const ref of hostValues(saved)) expect(isRemoteRef(ref)).toBe(true);
  expect(remotes.has("fleet-room-room-alpha") && remotes.has("fleet-host-c.example-7432")).toBe(
    true,
  );
});

it("writes a value back as its template only when it still equals the expansion", () => {
  vi.stubEnv("FLEET_NOTE", "note-synthetic-3c3c");
  const raw = {
    prompt: "Note ${FLEET_NOTE}.",
    channels: ["${FLEET_NOTE}"],
    cwd: "${FLEET_NOTE}/x",
  };
  expect(
    restoreTemplates(
      {
        prompt: "Note note-synthetic-3c3c.",
        channels: ["note-synthetic-3c3c", "extra"],
        cwd: "/x",
        n: 1,
      },
      raw,
    ),
  ).toEqual({
    prompt: "Note ${FLEET_NOTE}.",
    channels: ["${FLEET_NOTE}", "extra"],
    cwd: "/x",
    n: 1,
  });
});
