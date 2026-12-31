import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { Readable } from "stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import {
  cmdRemote,
  deleteRemoteAlias,
  MASK,
  maskRemoteUrl,
  readRemotes,
  updateRemotes,
  writeRemoteAlias,
} from "./remotes.ts";
import { parseWebrtcLink } from "./webrtcLink.ts";

// Synthetic secrets only — a v2 share secret shape (e1.<64 hex>) and a plain token.
const SECRET = "e1.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const TOKEN = "tok-aaaaaaaabbbbbbbbcccccccc";

describe("maskRemoteUrl", () => {
  it("masks the token of a webrtc:// link, keeping room and host", () => {
    expect(maskRemoteUrl(`webrtc://room1:${SECRET}@s.example.com`)).toBe(
      `webrtc://room1:${MASK}@s.example.com`,
    );
  });
  it("masks a positional /w/ share link, with and without a sighost", () => {
    expect(maskRemoteUrl(`https://agent-yes.com/w/#room1:${SECRET}`)).toBe(
      `https://agent-yes.com/w/#room1:${MASK}`,
    );
    expect(maskRemoteUrl(`https://agent-yes.com/w/#room1:${SECRET}@s.example.com`)).toBe(
      `https://agent-yes.com/w/#room1:${MASK}@s.example.com`,
    );
  });
  it("masks a key=value room link's join secret too", () => {
    expect(maskRemoteUrl(`https://agent-yes.com/room/#room=room1&s=${SECRET}&j=j1.${TOKEN}`)).toBe(
      `https://agent-yes.com/room/#room=room1&s=${MASK}&j=${MASK}`,
    );
  });
  it("masks s= and k= in a key=value fragment, keeping the other keys", () => {
    expect(maskRemoteUrl(`https://agent-yes.com/room/#room=room1&s=${SECRET}&sig=s.x`)).toBe(
      `https://agent-yes.com/room/#room=room1&s=${MASK}&sig=s.x`,
    );
    expect(maskRemoteUrl(`https://box.example.ts.net/ay/#k=${TOKEN}`)).toBe(
      `https://box.example.ts.net/ay/#k=${MASK}`,
    );
  });
  it("masks percent-encoded secret keys, which URLSearchParams decodes on use", () => {
    expect(maskRemoteUrl(`https://agent-yes.com/room/#room=room1&%73=${SECRET}`)).toBe(
      `https://agent-yes.com/room/#room=room1&%73=${MASK}`,
    );
    expect(maskRemoteUrl(`https://agent-yes.com/room/#%73=${SECRET}&room=room1`)).toBe(
      `https://agent-yes.com/room/#%73=${MASK}&room=room1`,
    );
    expect(maskRemoteUrl(`https://box.example.ts.net/ay/#?%6B=${TOKEN}`)).toBe(
      `https://box.example.ts.net/ay/#?%6B=${MASK}`,
    );
  });
  it("treats a room id containing `=` as positional, like the parser does", () => {
    expect(maskRemoteUrl(`https://agent-yes.com/w/#room1=demo:${SECRET}`)).toBe(
      `https://agent-yes.com/w/#room1=demo:${MASK}`,
    );
  });
  it("masks a malformed webrtc:// link that has no @host", () => {
    expect(maskRemoteUrl(`webrtc://room1:${SECRET}`)).toBe(`webrtc://room1:${MASK}`);
  });
  it("masks userinfo credentials", () => {
    expect(maskRemoteUrl(`http://${TOKEN}@192.0.2.5:7432`)).toBe(`http://${MASK}@192.0.2.5:7432`);
  });
  it("leaves a URL without secrets untouched", () => {
    expect(maskRemoteUrl("http://192.0.2.5:7432")).toBe("http://192.0.2.5:7432");
    expect(maskRemoteUrl("https://box.example.ts.net/ay")).toBe("https://box.example.ts.net/ay");
  });
});

// Cross-check against the real parser: whatever it accepts as a working share
// link, the masked form must not contain the secret it would connect with.
describe("maskRemoteUrl vs parseWebrtcLink", () => {
  const HEX = SECRET.slice(3);
  const links = [
    `webrtc://room1:${SECRET}@s.example.com`,
    `https://agent-yes.com/w/#room1:${SECRET}`,
    `https://agent-yes.com/w/#room1:${SECRET}@s.example.com`,
    `https://agent-yes.com/w/#room1=demo:${SECRET}`,
    `https://agent-yes.com/room/#room=room1&s=${SECRET}`,
    `https://agent-yes.com/room/#?room=room1&s=${SECRET}&sig=s.example.com`,
    `https://agent-yes.com/room/#room=room1&%73=${SECRET}`,
    `https://agent-yes.com/room/#s=${SECRET}&room=room1`,
  ];
  for (const link of links) {
    it(`hides the secret of ${link.replace(SECRET, "<secret>")}`, () => {
      expect(parseWebrtcLink(link)?.s).toBe(HEX); // the parser accepts it
      expect(maskRemoteUrl(link)).not.toContain(HEX.slice(0, 16));
    });
  }
});

describe("ay remote ls", () => {
  let home: string;
  let out: string;
  let prevHome: string | undefined;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "ay-remotes-"));
    prevHome = process.env.AGENT_YES_HOME;
    process.env.AGENT_YES_HOME = home;
    out = "";
    vi.spyOn(process.stdout, "write").mockImplementation((c: any) => ((out += String(c)), true));
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await writeRemoteAlias("rtc", { url: `https://agent-yes.com/w/#room1:${SECRET}`, token: "" });
    await writeRemoteAlias("lan", { url: "http://192.0.2.5:7432", token: TOKEN });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    if (prevHome === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  it("masks every secret by default", async () => {
    expect(await cmdRemote(["ls"])).toBe(0);
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain(TOKEN.slice(0, 8));
    expect(out).toContain(`rtc\thttps://agent-yes.com/w/#room1:${MASK}\n`);
    expect(out).toContain(`lan\thttp://192.0.2.5:7432\ttoken:${MASK}\n`);
  });
  it("reveals secrets with --show-secrets", async () => {
    expect(await cmdRemote(["ls", "--show-secrets"])).toBe(0);
    expect(out).toContain(SECRET);
    expect(out).toContain(`token:${TOKEN}`);
  });
  it("accepts the flag without the ls verb", async () => {
    expect(await cmdRemote(["--show-secrets"])).toBe(0);
    expect(out).toContain(SECRET);
  });
  it("rejects an unknown flag instead of ignoring it", async () => {
    expect(await cmdRemote(["ls", "--show-secret"])).toBe(1);
    expect(out).toBe("");
  });
});

describe("ay remote add (--token-stdin, --token-file, --url-stdin)", () => {
  let home: string;
  let out: string;
  let err: string;
  let prevHome: string | undefined;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "ay-remote-add-"));
    prevHome = process.env.AGENT_YES_HOME;
    process.env.AGENT_YES_HOME = home;
    out = "";
    err = "";
    vi.spyOn(process.stdout, "write").mockImplementation((c: any) => ((out += String(c)), true));
    vi.spyOn(process.stderr, "write").mockImplementation((c: any) => ((err += String(c)), true));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (prevHome === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  it("reads an HTTP token from stdin via --token-stdin, trimming whitespace and keeping 0600", async () => {
    const stdin = Readable.from([`  ${TOKEN}\r\n`]);
    expect(
      await cmdRemote(["add", "work", "https://host.example.test/ay/", "--token-stdin"], { stdin }),
    ).toBe(0);
    expect(out).toBe("remote 'work' added → https://host.example.test/ay\n");
    expect(out + err).not.toContain(TOKEN);
    expect((await readRemotes()).get("work")).toEqual({
      url: "https://host.example.test/ay",
      token: TOKEN,
    });
    if (process.platform !== "win32") {
      expect((await stat(path.join(home, "remotes.yaml"))).mode & 0o777).toBe(0o600);
    }
  });

  it("reads an HTTP token from a file via --token-file", async () => {
    const tokFile = path.join(home, "tok.txt");
    await writeFile(tokFile, `${TOKEN}\n`, { mode: 0o600 });
    expect(
      await cmdRemote(["add", "work", "https://host.example.test/ay", "--token-file", tokFile]),
    ).toBe(0);
    expect((await readRemotes()).get("work")).toEqual({
      url: "https://host.example.test/ay",
      token: TOKEN,
    });
    expect(out + err).not.toContain(TOKEN);
  });

  it("supports WebRTC links via --url-stdin and rejects conflicting flags or embedded tokens", async () => {
    const rtcUrl = `https://agent-yes.com/w/#room1:${SECRET}`;
    expect(
      await cmdRemote(["add", "rtc", "--url-stdin"], { stdin: Readable.from([`${rtcUrl}\n`]) }),
    ).toBe(0);
    expect(out).toBe(`remote 'rtc' added → https://agent-yes.com/w/#room1:${MASK} (webrtc)\n`);
    expect(out + err).not.toContain(SECRET);

    err = "";
    expect(
      await cmdRemote(["add", "bad", `https://host.example.test/ay/#k=${TOKEN}`, "--token-stdin"], {
        stdin: Readable.from([TOKEN]),
      }),
    ).toBe(1);
    expect(err).toContain("already contains a token");
    expect(err).not.toContain(TOKEN);

    err = "";
    expect(
      await cmdRemote([
        "add",
        "bad2",
        "https://host.example.test/ay",
        "--token-stdin",
        "--token-file",
        "/x/tok",
      ]),
    ).toBe(1);
    expect(err).toContain("cannot combine --token-stdin and --token-file");

    // Raw token to --url-stdin, scheme-less creds, uppercase WebRTC scheme, 64 KiB cap, and --token-file -
    err = "";
    expect(
      await cmdRemote(["add", "raw", "--url-stdin"], { stdin: Readable.from([`${TOKEN}\n`]) }),
    ).toBe(1);
    expect(err).not.toContain(TOKEN);

    err = "";
    expect(await cmdRemote(["add", "direct", `${TOKEN}@host.example.test:7432`])).toBe(1);
    expect(err).not.toContain(TOKEN);

    err = "";
    expect(
      await cmdRemote(
        ["add", "upper", `HTTPS://agent-yes.com/w/#room1:${SECRET}`, "--token-stdin"],
        { stdin: Readable.from([TOKEN]) },
      ),
    ).toBe(1);
    expect(err).toContain("--url-stdin");
    expect(err).not.toContain(SECRET);

    err = "";
    expect(
      await cmdRemote(["add", "dash", "https://host.example.test/ay", "--token-file", "-"]),
    ).toBe(1);
    expect(err).toContain("--token-stdin");

    err = "";
    expect(
      await cmdRemote(["add", "huge", "https://host.example.test/ay", "--token-stdin"], {
        stdin: Readable.from(["x".repeat(64 * 1024 + 5)]),
      }),
    ).toBe(1);
    expect(err).toContain("exceeds 65536 bytes");
  });
});

describe("the remote store", () => {
  let dir: string;
  let prevHome: string | undefined;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "remotes-store-"));
    prevHome = process.env.AGENT_YES_HOME;
    process.env.AGENT_YES_HOME = dir;
  });
  afterEach(async () => {
    if (prevHome === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  });
  it("keeps every entry when remote commands change it at the same time", async () => {
    await writeRemoteAlias("gone", { url: "https://host-j.example", token: "tok-synthetic-j3j3" });
    await Promise.all([
      writeRemoteAlias("box-a", { url: "http://host-a.example:7432", token: "synthetic-a" }),
      writeRemoteAlias("box-b", { url: "http://host-b.example:7432", token: "synthetic-b" }),
      updateRemotes(
        (remotes) => void remotes.set("box-c", { url: "https://host-c.example", token: "c" }),
      ),
      deleteRemoteAlias("gone"),
    ]);
    expect([...(await readRemotes()).keys()].sort()).toEqual(["box-a", "box-b", "box-c"]);
  });
  it("leaves no temporary file when the replacement fails", async () => {
    await mkdir(path.join(dir, "remotes.yaml"));
    await expect(
      writeRemoteAlias("box", { url: "https://host-n.example", token: "tok-synthetic-n7n7" }),
    ).rejects.toThrow();
    expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
  it("recovers a lock a crashed process left behind", async () => {
    const lock = path.join(dir, "remotes.yaml.lock");
    await mkdir(lock);
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    await writeRemoteAlias("box", { url: "https://host-o.example", token: "tok-synthetic-o8o8" });
    expect((await readRemotes()).has("box")).toBe(true);
  });
  it("replaces the file with a new owner-only one and leaves no temporary file", async () => {
    const store = path.join(dir, "remotes.yaml");
    await writeFile(store, "remotes: {old: {url: 'https://host-l.example', token: tok-l5l5}}\n", {
      mode: 0o644,
    });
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
});
