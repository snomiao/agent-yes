import { chmod, mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { Readable } from "stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

  it.skipIf(process.platform === "win32")(
    "keeps remotes.yaml owner-only, also when an older copy was world-readable",
    async () => {
      const file = path.join(home, "remotes.yaml");
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      await chmod(file, 0o644);
      await writeRemoteAlias("other", { url: "http://192.0.2.9:7432", token: TOKEN });
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    },
  );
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

  it("reads an HTTP token from a file via --token-file (both space and = forms)", async () => {
    const tokFile = path.join(home, "tok.txt");
    await writeFile(tokFile, `${TOKEN}\n`, { mode: 0o600 });
    expect(
      await cmdRemote([
        "add",
        "work",
        "https://host.example.test/ay/index.html",
        "--token-file",
        tokFile,
      ]),
    ).toBe(0);
    expect((await readRemotes()).get("work")).toEqual({
      url: "https://host.example.test/ay",
      token: TOKEN,
    });
    expect(out + err).not.toContain(TOKEN);

    out = "";
    err = "";
    expect(
      await cmdRemote([
        "add",
        "work2",
        "https://host.example.test:7432",
        `--token-file=${tokFile}`,
      ]),
    ).toBe(0);
    expect((await readRemotes()).get("work2")).toEqual({
      url: "https://host.example.test:7432",
      token: TOKEN,
    });
  });

  it("supports WebRTC links and HTTP share URLs via --url-stdin", async () => {
    const rtcUrl = `https://agent-yes.com/w/#room1:${SECRET}`;
    expect(
      await cmdRemote(["add", "rtc", "--url-stdin"], { stdin: Readable.from([`${rtcUrl}\n`]) }),
    ).toBe(0);
    expect(out).toBe(`remote 'rtc' added → https://agent-yes.com/w/#room1:${MASK} (webrtc)\n`);
    expect(out + err).not.toContain(SECRET);
    expect((await readRemotes()).get("rtc")).toEqual({ url: rtcUrl, token: "" });

    out = "";
    err = "";
    const shareUrl = `https://host.example.test/ay/#k=${TOKEN}`;
    expect(
      await cmdRemote(["add", "shared", "--url-stdin"], {
        stdin: Readable.from([`${shareUrl}\n`]),
      }),
    ).toBe(0);
    expect(out).toBe("remote 'shared' added → https://host.example.test/ay\n");
    expect(out + err).not.toContain(TOKEN);
    expect((await readRemotes()).get("shared")).toEqual({
      url: "https://host.example.test/ay",
      token: TOKEN,
    });
  });

  it("rejects empty tokens, conflicting flags, embedded tokens, and invalid inputs without leaking secrets", async () => {
    // empty stdin token
    expect(
      await cmdRemote(["add", "work", "https://host.example.test/ay", "--token-stdin"], {
        stdin: Readable.from(["  \n"]),
      }),
    ).toBe(1);
    expect(err).toContain("empty");

    // empty token file
    const emptyFile = path.join(home, "empty.txt");
    await writeFile(emptyFile, "\n");
    err = "";
    expect(
      await cmdRemote(["add", "work", "https://host.example.test/ay", "--token-file", emptyFile]),
    ).toBe(1);
    expect(err).toContain("empty");

    // missing token file
    err = "";
    expect(
      await cmdRemote([
        "add",
        "work",
        "https://host.example.test/ay",
        "--token-file",
        path.join(home, "no-such-token"),
      ]),
    ).toBe(1);
    expect(err).toContain("cannot read token file");

    // combining --token-stdin and --token-file
    err = "";
    expect(
      await cmdRemote([
        "add",
        "work",
        "https://host.example.test/ay",
        "--token-stdin",
        "--token-file",
        emptyFile,
      ]),
    ).toBe(1);
    expect(err).toContain("cannot combine --token-stdin and --token-file");

    // conflicting token embedded in URL (#k= and userinfo) — must not leak the secret in stderr
    err = "";
    expect(
      await cmdRemote(
        ["add", "work", `https://host.example.test/ay/#k=${TOKEN}`, "--token-stdin"],
        {
          stdin: Readable.from([TOKEN]),
        },
      ),
    ).toBe(1);
    expect(err).toContain("already contains a token");
    expect(err).not.toContain(TOKEN);

    err = "";
    expect(
      await cmdRemote(["add", "work", `http://${TOKEN}@host.example.test:7432`, "--token-stdin"], {
        stdin: Readable.from([TOKEN]),
      }),
    ).toBe(1);
    expect(err).toContain("already contains a token");
    expect(err).not.toContain(TOKEN);

    // WebRTC URL with --token-stdin
    err = "";
    expect(
      await cmdRemote(["add", "rtc", `https://agent-yes.com/w/#room1:${SECRET}`, "--token-stdin"], {
        stdin: Readable.from([TOKEN]),
      }),
    ).toBe(1);
    expect(err).toContain("--url-stdin");
    expect(err).not.toContain(SECRET);

    // --url-stdin with positional URL
    err = "";
    expect(
      await cmdRemote(["add", "rtc", "https://host.example.test/ay", "--url-stdin"], {
        stdin: Readable.from(["https://host.example.test/ay"]),
      }),
    ).toBe(1);
    expect(err).toContain("--url-stdin");

    // unknown flag
    err = "";
    expect(await cmdRemote(["add", "work", "https://host.example.test/ay", "--bogus"])).toBe(1);
    expect(err).toContain("unknown flag '--bogus'");

    expect((await readRemotes()).size).toBe(0);
  });

  it("never leaks secrets in stderr for raw stdin tokens, scheme-less creds, or uppercase-scheme links", async () => {
    // Raw token piped to --url-stdin must NEVER appear in stderr
    err = "";
    expect(
      await cmdRemote(["add", "raw", "--url-stdin"], { stdin: Readable.from([`${TOKEN}\n`]) }),
    ).toBe(1);
    expect(err).toContain("invalid URL from stdin");
    expect(err).not.toContain(TOKEN);

    // Scheme-less token@host:port (with and without --token-stdin) must mask the token
    err = "";
    expect(await cmdRemote(["add", "direct", `${TOKEN}@host.example.test:7432`])).toBe(1);
    expect(err).not.toContain(TOKEN);
    expect(err).toContain(`${MASK}@host.example.test:7432`);

    err = "";
    expect(
      await cmdRemote(["add", "direct2", `${TOKEN}@host.example.test:7432`, "--token-stdin"], {
        stdin: Readable.from([TOKEN]),
      }),
    ).toBe(1);
    expect(err).not.toContain(TOKEN);
    expect(err).toContain(`${MASK}@host.example.test:7432`);

    // Bare non-URL token passed as <url> must NEVER echo back
    err = "";
    expect(await cmdRemote(["add", "bare", TOKEN])).toBe(1);
    expect(err).not.toContain(TOKEN);

    // Uppercase-scheme WebRTC links with --token-stdin must be rejected, not silently stripped
    err = "";
    expect(
      await cmdRemote(
        ["add", "upper-rtc", `HTTPS://agent-yes.com/w/#room1:${SECRET}`, "--token-stdin"],
        { stdin: Readable.from([TOKEN]) },
      ),
    ).toBe(1);
    expect(err).toContain("--url-stdin");
    expect(err).not.toContain(SECRET);

    err = "";
    expect(
      await cmdRemote(
        ["add", "upper-webrtc", `WEBRTC://room1:${SECRET}@host.example.test`, "--token-stdin"],
        { stdin: Readable.from([TOKEN]) },
      ),
    ).toBe(1);
    expect(err).toContain("--url-stdin");
    expect(err).not.toContain(SECRET);

    // Arbitrary non-empty fragment with --token-stdin must be rejected without leaking the fragment
    err = "";
    expect(
      await cmdRemote(
        ["add", "frag", `https://host.example.test/ay/#frag-${TOKEN}`, "--token-stdin"],
        { stdin: Readable.from([TOKEN]) },
      ),
    ).toBe(1);
    expect(err).toContain("fragment");
    expect(err).not.toContain(TOKEN);

    expect((await readRemotes()).size).toBe(0);

    // Uppercase-scheme WebRTC link via --url-stdin works and normalizes the scheme
    out = "";
    err = "";
    expect(
      await cmdRemote(["add", "upper-ok", "--url-stdin"], {
        stdin: Readable.from([`HTTPS://agent-yes.com/w/#room1:${SECRET}\n`]),
      }),
    ).toBe(0);
    expect(out + err).not.toContain(SECRET);
    expect((await readRemotes()).get("upper-ok")).toEqual({
      url: `https://agent-yes.com/w/#room1:${SECRET}`,
      token: "",
    });
  });

  it("enforces 64 KiB cap, TTY stdin guard, and rejects `--token-file -`", async () => {
    const huge = "x".repeat(64 * 1024 + 10);

    // Oversized --token-stdin
    err = "";
    expect(
      await cmdRemote(["add", "big1", "https://host.example.test/ay", "--token-stdin"], {
        stdin: Readable.from([huge]),
      }),
    ).toBe(1);
    expect(err).toContain("exceeds 65536 bytes");
    expect(err).not.toContain("xxxxxxxxxx");

    // Oversized --url-stdin
    err = "";
    expect(await cmdRemote(["add", "big2", "--url-stdin"], { stdin: Readable.from([huge]) })).toBe(
      1,
    );
    expect(err).toContain("exceeds 65536 bytes");

    // Oversized --token-file
    const hugeFile = path.join(home, "huge.txt");
    await writeFile(hugeFile, huge);
    err = "";
    expect(
      await cmdRemote(["add", "big3", "https://host.example.test/ay", "--token-file", hugeFile]),
    ).toBe(1);
    expect(err).toContain("exceeds 65536 bytes");

    // `--token-file -` and `--token-file=-` suggest --token-stdin
    err = "";
    expect(
      await cmdRemote(["add", "dash1", "https://host.example.test/ay", "--token-file", "-"]),
    ).toBe(1);
    expect(err).toContain("--token-stdin");

    err = "";
    expect(
      await cmdRemote(["add", "dash2", "https://host.example.test/ay", "--token-file=-"]),
    ).toBe(1);
    expect(err).toContain("--token-stdin");

    // TTY stdin guard fails immediately instead of hanging
    const stdinDesc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", {
      value: true,
      configurable: true,
      writable: true,
    });
    try {
      err = "";
      expect(
        await cmdRemote(["add", "tty1", "https://host.example.test/ay", "--token-stdin"]),
      ).toBe(1);
      expect(err).toContain("stdin is a terminal");

      err = "";
      expect(await cmdRemote(["add", "tty2", "--url-stdin"])).toBe(1);
      expect(err).toContain("stdin is a terminal");
    } finally {
      if (stdinDesc) Object.defineProperty(process.stdin, "isTTY", stdinDesc);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }

    expect((await readRemotes()).size).toBe(0);
  });

  it("prints help for `ay remote --help` and `ay remote add --help` with exit 0", async () => {
    expect(await cmdRemote(["--help"])).toBe(0);
    expect(out).toContain("--token-stdin");
    expect(out).toContain("--token-file");

    out = "";
    expect(await cmdRemote(["add", "--help"])).toBe(0);
    expect(out).toContain("--token-stdin");
    expect(out).toContain("--token-file");
    expect(out).toContain("--url-stdin");
  });
});

describe("the remote store", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "remotes-store-"));
    vi.stubEnv("AGENT_YES_HOME", dir);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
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
