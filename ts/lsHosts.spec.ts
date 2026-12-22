import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { createServer, type Server } from "http";
import { hostname, tmpdir } from "os";
import path from "path";
import {
  collectHostRows,
  formatHostsJson,
  formatHostsTable,
  hostInfo,
  hostNote,
  httpRow,
  localRow,
  markOlder,
  MEMBER_MEMORY_MS,
  membersPath,
  probeHttpRemote,
  readRememberedMembers,
  rememberMembers,
  roomLink,
  scrubSecrets,
  secretsOf,
  webrtcRows,
  writeRememberedMembers,
  type HostRow,
  type HttpProbe,
  type LsHostsDeps,
  type RememberedMember,
} from "./lsHosts.ts";
import type { MemberProbe, RoomProbe } from "./webrtcRemote.ts";

// Synthetic fixtures only. Each secret is distinctive so a leak is unambiguous.
const T = 1_800_000_000_000;
const ROOM = "r0alpha1";
const VIEW_SECRET = "feedface".repeat(8);
const JOIN_SECRET = `j1.${"c0ffee00".repeat(8)}`;
const TOKEN = "TOKENzzzz2222";
const LINK = `webrtc://${ROOM}:e1.${VIEW_SECRET}@sig.example.test`;
const HOST_LINK = `https://sig.example.test/room/#room=${ROOM}&s=e1.${VIEW_SECRET}&j=${JOIN_SECRET}`;
const room = { url: LINK, token: "" };
const http = { url: "http://10.0.0.5:7432", token: TOKEN };
const SECRETS = [VIEW_SECRET, JOIN_SECRET, TOKEN, LINK];

const noLeak = (out: string) => {
  for (const s of SECRETS) expect(out).not.toContain(s);
};

const lsOf = (n: number) => Array.from({ length: n }, (_, i) => ({ pid: 1111 + i }));
const member = (
  name: string,
  over: Partial<MemberProbe> = {},
  peer = `h-${name}`,
): MemberProbe => ({
  member: { peer, name },
  self: false,
  dialed: true,
  connected: true,
  error: null,
  ls: lsOf(2),
  version: { version: "1.2.3" },
  host: { host: name, platform: "linux", arch: "x64" },
  ...over,
});
const probe = (members: MemberProbe[], over: Partial<RoomProbe> = {}): RoomProbe => ({
  members,
  error: null,
  phase: null,
  roster: true,
  ...over,
});
const local = localRow(5, "1.2.3");

describe("hostInfo", () => {
  it("picks the agent count, version and OS fields", () => {
    expect(
      hostInfo(
        lsOf(3),
        { version: "1.2.3", features: [] },
        {
          host: "alpha",
          platform: "linux",
          arch: "x64",
          mem: { total: 1 },
        },
      ),
    ).toEqual({ agents: 3, version: "1.2.3", hostname: "alpha", platform: "linux", arch: "x64" });
  });

  it("leaves a field null when its endpoint is missing or answers something else", () => {
    expect(hostInfo(null, null, null)).toEqual({
      agents: null,
      version: null,
      hostname: null,
      platform: null,
      arch: null,
    });
    expect(hostInfo({ rows: [] }, { version: 7 }, "x").agents).toBeNull();
    expect(hostInfo([], { version: "" }, { host: "" })).toMatchObject({
      agents: 0,
      version: null,
      hostname: null,
    });
  });
});

describe("secretsOf / scrubSecrets", () => {
  it("covers a room link's view and join secrets and the link itself", () => {
    const s = secretsOf({ url: HOST_LINK, token: "" });
    expect(s).toContain(HOST_LINK);
    expect(s).toContain(JOIN_SECRET);
    expect(s.some((x) => x.includes(VIEW_SECRET))).toBe(true);
  });

  it("covers an http token but not a plain base URL (shown, masked, as `url`)", () => {
    expect(secretsOf(http)).toEqual([TOKEN]);
    expect(secretsOf({ url: `http://${TOKEN}@10.0.0.5:7432`, token: "" })).toEqual([
      `http://${TOKEN}@10.0.0.5:7432`,
    ]);
  });

  it("masks every occurrence, longest secret first", () => {
    const text = `join ${LINK} failed; secret e1.${VIEW_SECRET} again ${VIEW_SECRET}`;
    const out = scrubSecrets(text, secretsOf(room));
    noLeak(out);
    expect(out).toBe("join *** failed; secret e1.*** again ***");
    expect(scrubSecrets("nothing here", [])).toBe("nothing here");
  });
});

describe("localRow", () => {
  it("is this machine, online, with its own identity", () => {
    expect(local).toMatchObject({
      host: "local",
      kind: "local",
      self: true,
      state: "online",
      agents: 5,
      version: "1.2.3",
      hostname: hostname(),
    });
  });
});

describe("httpRow", () => {
  const answered = (over: Partial<HttpProbe> = {}): HttpProbe => ({
    answered: true,
    status: 200,
    error: null,
    ls: lsOf(4),
    version: { version: "1.2.3" },
    host: { host: "beta", platform: "darwin", arch: "arm64" },
    ...over,
  });

  it("an answering host is online with its info and its masked URL", () => {
    expect(httpRow("beta", http, answered())).toMatchObject({
      host: "beta",
      kind: "http",
      remote: "beta",
      state: "online",
      agents: 4,
      version: "1.2.3",
      hostname: "beta",
      url: "http://10.0.0.5:7432",
      error: null,
    });
    const legacy = httpRow("beta", { url: `http://${TOKEN}@10.0.0.5:7432`, token: "" }, answered());
    expect(legacy.url).toBe("http://***@10.0.0.5:7432");
  });

  it("a host too old for /api/host is still online", () => {
    const r = httpRow("beta", http, answered({ host: null, version: null }));
    expect(r.state).toBe("online");
    expect(r.hostname).toBeNull();
  });

  it("a refusal is `error` (it answered), with the token scrubbed from the reason", () => {
    const r = httpRow(
      "beta",
      http,
      answered({ status: 401, error: `HTTP 401: bad token ${TOKEN}\nmore`, ls: null }),
    );
    expect(r.state).toBe("error");
    expect(r.agents).toBeNull();
    expect(r.error).toBe("HTTP 401: bad token ***");
  });

  it("no answer is `offline`", () => {
    const r = httpRow("beta", http, {
      answered: false,
      status: null,
      error: "The operation timed out.",
      ls: null,
      version: null,
      host: null,
    });
    expect(r).toMatchObject({ state: "offline", agents: null, error: "The operation timed out." });
  });
});

describe("probeHttpRemote", () => {
  let server: Server;
  let base = "";
  let routes: Record<string, (res: any) => void> = {};
  beforeEach(async () => {
    routes = {};
    server = createServer((req, res) => {
      const route = routes[req.url ?? ""];
      if (route) return route(res);
      res.statusCode = 404;
      res.end("not found");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const json = (body: unknown) => (res: any) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(body));
  };

  it("reads /api/ls, /api/version and /api/host with the bearer token", async () => {
    let auth = "";
    routes["/api/ls"] = (res) => {
      json(lsOf(2))(res);
    };
    routes["/api/version"] = json({ version: "1.2.3" });
    routes["/api/host"] = json({ host: "beta", platform: "linux", arch: "x64" });
    server.on("request", (req) => (auth ||= String(req.headers.authorization)));
    const p = await probeHttpRemote({ url: `${base}/`, token: TOKEN }, 2000);
    expect(p).toMatchObject({ answered: true, status: 200, error: null, ls: lsOf(2) });
    expect(hostInfo(p.ls, p.version, p.host).hostname).toBe("beta");
    expect(auth).toBe(`Bearer ${TOKEN}`);
  });

  it("a host without /api/host or /api/version is still answered", async () => {
    routes["/api/ls"] = json([]);
    const p = await probeHttpRemote({ url: base, token: TOKEN }, 2000);
    expect(p).toMatchObject({ answered: true, error: null, ls: [], version: null, host: null });
  });

  it("a refusal keeps its status and body", async () => {
    routes["/api/ls"] = (res) => {
      res.statusCode = 401;
      res.end("unauthorized");
    };
    const p = await probeHttpRemote({ url: base, token: TOKEN }, 2000);
    expect(p).toMatchObject({ answered: true, status: 401, error: "HTTP 401: unauthorized" });
  });

  it("a host that never answers is reported within the timeout, not waited on", async () => {
    routes["/api/ls"] = () => {}; // hold the request open forever
    routes["/api/version"] = () => {};
    routes["/api/host"] = () => {};
    const t0 = Date.now();
    const p = await probeHttpRemote({ url: base, token: TOKEN }, 300);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(p.answered).toBe(false);
    expect(p.error).toBeTruthy();
  });

  it("an unreachable host is not answered", async () => {
    const p = await probeHttpRemote({ url: "http://127.0.0.1:1", token: TOKEN }, 2000);
    expect(p).toMatchObject({ answered: false, status: null, ls: null });
  });

  it("an injected fetch that throws a non-Error still yields a row", async () => {
    const p = await probeHttpRemote(http, 100, () => Promise.reject("boom"));
    expect(p).toMatchObject({ answered: false, error: "boom" });
  });
});

describe("rememberMembers", () => {
  const seen = (name: string, at: number, peer = `h-${name}`): RememberedMember => ({
    peer,
    name,
    lastSeenAt: at,
  });

  it("records every roster member as seen now and keeps recent absent ones", () => {
    const next = rememberMembers(
      [seen("gamma", T - 60_000)],
      probe([member("alpha"), member("beta")]),
      T,
    );
    expect(next).toEqual([seen("gamma", T - 60_000), seen("alpha", T), seen("beta", T)]);
  });

  it("forgets a member gone longer than the memory, and one from the future", () => {
    const next = rememberMembers(
      [seen("old", T - MEMBER_MEMORY_MS), seen("future", T + 1)],
      probe([member("alpha")]),
      T,
    );
    expect(next.map((m) => m.name)).toEqual(["alpha"]);
  });

  it("a member that rejoined under a new peer id replaces its old entry", () => {
    const next = rememberMembers(
      [seen("alpha", T - 1000, "h-old")],
      probe([member("alpha", {}, "h-new")]),
      T,
    );
    expect(next).toEqual([seen("alpha", T, "h-new")]);
  });

  it("without a roster nothing is learned, only aged out", () => {
    const prev = [seen("alpha", T - 1000), seen("old", T - MEMBER_MEMORY_MS - 1)];
    expect(rememberMembers(prev, probe([], { roster: false }), T)).toEqual([prev[0]!]);
  });

  it("never remembers the unnamed host of a single-host room", () => {
    expect(rememberMembers([], probe([member("", {}, "host")]), T)).toEqual([]);
  });
});

describe("webrtcRows", () => {
  const rows = (p: RoomProbe, remembered: RememberedMember[] = []) =>
    webrtcRows("fleet", room, p, remembered, local, T);

  it("one row for the room, then one per member: online, no answer, and this machine", () => {
    const out = rows(
      probe([
        member("beta", { ls: lsOf(3) }),
        member("gamma", {
          connected: false,
          error: "no answer (offline or asleep)",
          ls: null,
          version: null,
          host: null,
        }),
        member("alpha", { self: true, dialed: false, connected: false, ls: null }),
      ]),
    );
    expect(out.map((r) => [r.host, r.kind, r.state, r.agents])).toEqual([
      ["fleet", "webrtc", "online", 3],
      ["fleet:alpha", "member", "self", 5],
      ["fleet:beta", "member", "online", 3],
      ["fleet:gamma", "member", "offline", null],
    ]);
    expect(out[0]).toMatchObject({ members: 3, url: null, error: null });
    expect(out[1]).toMatchObject({ self: true, peer: "h-alpha", hostname: local.hostname });
    expect(out[2]).toMatchObject({ version: "1.2.3", hostname: "beta", platform: "linux" });
    expect(out[3]).toMatchObject({ peer: "h-gamma", error: "no answer (offline or asleep)" });
    expect(hostNote(out[0]!, out)).toBe("3 members: 1 online, 1 offline, 1 self");
    expect(hostNote(out[1]!, out)).toBe("this machine (agents under local)");
  });

  it("a room where nobody answers lists every member offline, not one unreachable row", () => {
    const silent = { connected: false, error: "no answer within 25s", ls: null };
    const out = rows(
      probe([member("beta", silent), member("gamma", silent)], { error: "no host answered" }),
    );
    expect(out.map((r) => [r.host, r.state])).toEqual([
      ["fleet", "offline"],
      ["fleet:beta", "offline"],
      ["fleet:gamma", "offline"],
    ]);
    expect(out[0]).toMatchObject({ agents: null, error: "no host answered" });
    expect(hostNote(out[0]!, out)).toBe("no host answered");
  });

  it("a rejected join is `error`, with the secrets scrubbed from the reason", () => {
    const out = rows(
      probe([], { roster: false, phase: "rejected", error: `forbidden for ${LINK}` }),
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ state: "error", error: "forbidden for ***", members: 0 });
  });

  it("a single unnamed host is folded into the room row", () => {
    const one = rows(probe([member("", { ls: lsOf(1) }, "host")]));
    expect(one).toHaveLength(1);
    expect(one[0]).toMatchObject({ state: "online", agents: 1, version: "1.2.3", members: 1 });
    expect(hostNote(one[0]!, one)).toBe("");
    const down = rows(
      probe([member("", { connected: false, error: "no WebRTC data channel", ls: null }, "host")], {
        error: "room-level",
      }),
    );
    expect(down[0]).toMatchObject({ state: "offline", error: "no WebRTC data channel" });
  });

  it("members sharing a name are addressed by peer id", () => {
    const out = rows(probe([member("beta", {}, "h-1111"), member("beta", {}, "h-2222")]));
    expect(out.slice(1).map((r) => r.host)).toEqual(["fleet:h-1111", "fleet:h-2222"]);
    expect(out[0]!.agents).toBe(4);
  });

  it("a connected member whose /api/ls failed still counts as online", () => {
    const out = rows(probe([member("beta", { ls: null })]));
    expect(out[0]).toMatchObject({ state: "online", agents: null });
    expect(out[1]).toMatchObject({ state: "online", agents: null, version: "1.2.3" });
  });

  it("a remembered member that left the room still has a row", () => {
    const gone = { peer: "h-gamma", name: "gamma", lastSeenAt: T - 2 * 3600_000 };
    const out = rows(probe([member("beta")]), [gone]);
    expect(out[2]).toMatchObject({
      host: "fleet:gamma",
      state: "offline",
      lastSeenAt: gone.lastSeenAt,
      error: "not in the room (seen 2h ago)",
    });
    const unreached = rows(probe([], { roster: false, error: "signaling did not open" }), [gone]);
    expect(unreached[1]!.error).toBe("room not reached (seen 2h ago)");
    expect(hostNote(unreached[0]!, unreached)).toBe("signaling did not open");
  });

  it("a member that does not answer shows the version it reported to the room", () => {
    const said = (name: string, ver: string) => ({ peer: `h-${name}`, name, ver });
    const out = rows(
      probe([
        member("beta", { member: said("beta", "1.2.0") }), // its own /api/version wins
        member("gamma", { member: said("gamma", "1.1.0"), version: null }),
        member("delta", {
          member: said("delta", "1.0.0"),
          connected: false,
          error: "no answer (offline or asleep)",
          ls: null,
          version: null,
          host: null,
        }),
      ]),
    );
    expect(out.slice(1).map((r) => [r.host, r.state, r.version])).toEqual([
      ["fleet:beta", "online", "1.2.3"],
      ["fleet:delta", "offline", "1.0.0"],
      ["fleet:gamma", "online", "1.1.0"],
    ]);
    const one = { peer: "host", name: "", ver: "1.0.0" }; // a single-host room
    const down = rows(probe([member("", { member: one, connected: false, ls: null }, "host")]));
    expect(down[0]).toMatchObject({ state: "offline", version: "1.0.0" });
    const older = rows(probe([member("", { connected: false, ls: null }, "host")]));
    expect(older[0]!.version).toBeNull(); // a room from before versions: nothing to show
  });

  it("a remembered member named like this machine is marked self", () => {
    const prev = process.env.AY_NAME;
    process.env.AY_NAME = "alpha";
    try {
      const out = rows(probe([member("beta")]), [{ peer: "h-a", name: "alpha", lastSeenAt: T }]);
      expect(out[2]).toMatchObject({ host: "fleet:alpha", self: true, state: "offline" });
    } finally {
      if (prev === undefined) delete process.env.AY_NAME;
      else process.env.AY_NAME = prev;
    }
  });
});

describe("hostNote", () => {
  it("counts error members, and says nothing for a plain online row", () => {
    const out = webrtcRows(
      "fleet",
      room,
      probe([member("beta"), member("gamma", { connected: false, error: "x", dialed: true })]),
      [],
      local,
      T,
    );
    out[2]!.state = "error";
    expect(hostNote(out[0]!, out)).toBe("2 members: 1 online, 1 error");
    expect(hostNote(local, [local])).toBe("");
  });
});

describe("markOlder", () => {
  it("marks a row whose agent-yes is older than this machine's, and nothing else", () => {
    const at = (version: string | null): HostRow => ({ ...local, version });
    const marked = markOlder(
      [at("1.2.3"), at("1.2.2"), at("1.10.0"), at("1.2.3-beta.1"), at(null), at("custom")],
      "1.2.3",
    ).map((r) => r.older);
    expect(marked).toEqual([false, true, false, true, false, false]);
    expect(markOlder([at("1.0.0")], null)[0]!.older).toBe(false);
  });

  it("says so in the VERSION column", () => {
    const [old] = markOlder([{ ...local, version: "1.2.0" }], "1.2.3");
    const table = formatHostsTable([local, old!]);
    expect(table).toContain(" 1.2.0 (older) ");
    expect(table.split("\n")[1]).not.toContain("(older)");
  });
});

describe("formatHostsTable / formatHostsJson", () => {
  const sample = (): HostRow[] => [
    local,
    ...webrtcRows(
      "fleet",
      room,
      probe([
        member("beta"),
        member("gamma", {
          connected: false,
          error: `no answer (offline or asleep) ${VIEW_SECRET}`,
          ls: null,
        }),
      ]),
      [],
      local,
      T,
    ),
    httpRow("build", http, {
      answered: false,
      status: null,
      error: `refused at ${TOKEN}`,
      ls: null,
      version: null,
      host: null,
    }),
  ];

  it("prints a header and one aligned line per host", () => {
    const lines = formatHostsTable(sample()).trimEnd().split("\n");
    expect(lines[0]).toMatch(
      /^HOST\s+KIND\s+STATE\s+AGENTS\s+VERSION\s+OS\s+HOSTNAME\s+PEER\s+NOTE$/,
    );
    expect(lines.map((l) => l.split(/\s+/)[0])).toEqual([
      "HOST",
      "local",
      "fleet",
      "fleet:beta",
      "fleet:gamma",
      "build",
    ]);
    const col = lines[0]!.indexOf("STATE");
    for (const l of lines.slice(1)) expect(l[col - 1]).toBe(" ");
    expect(lines[3]).toContain("linux/x64");
    expect(lines[4]).toContain("no answer (offline or asleep) ***");
  });

  it("truncates only NOTE, and only for a terminal", () => {
    const rows = sample();
    rows[1]!.error = "x".repeat(300); // the room row: line 2 under the header
    const wide = formatHostsTable(rows);
    expect(wide).toContain("x".repeat(300));
    const narrow = formatHostsTable(rows, 80).split("\n")[2]!;
    expect(narrow).toMatch(/x…$/);
    expect(narrow).not.toContain("x".repeat(300));
    expect(formatHostsTable([{ ...local, platform: "linux", arch: null }])).toContain(" linux ");
  });

  it("never carries a secret, in the table or the JSON", () => {
    const rows = sample();
    noLeak(formatHostsTable(rows));
    const json = formatHostsJson(rows);
    noLeak(json);
    const parsed = JSON.parse(json) as HostRow[];
    expect(parsed.map((r) => r.host)).toEqual(rows.map((r) => r.host));
    expect(parsed.find((r) => r.kind === "webrtc")!.url).toBeNull();
  });
});

describe("remembered members on disk", () => {
  let home = "";
  const prevHome = process.env.AGENT_YES_HOME;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "ay-lshosts-"));
    process.env.AGENT_YES_HOME = home;
  });
  afterEach(async () => {
    if (prevHome === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  it("round-trips per alias and room, and ignores another room's list", async () => {
    const m = [{ peer: "h-beta", name: "beta", lastSeenAt: T }];
    await writeRememberedMembers("fleet", ROOM, m);
    expect(membersPath("fleet")).toBe(path.join(home, "remotes", "fleet.members.json"));
    expect(await readRememberedMembers("fleet", ROOM)).toEqual(m);
    expect(await readRememberedMembers("fleet", "r0other")).toEqual([]);
    expect(await readRememberedMembers("absent", ROOM)).toEqual([]);
  });

  it("drops malformed entries and survives a corrupt file", async () => {
    await writeRememberedMembers("fleet", ROOM, [
      { peer: "h-beta", name: "beta", lastSeenAt: T },
      { peer: 1, name: "x", lastSeenAt: T } as any,
      { peer: "h-x", name: "x", lastSeenAt: Infinity } as any,
      null as any,
    ]);
    expect((await readRememberedMembers("fleet", ROOM)).map((m) => m.name)).toEqual(["beta"]);
    await writeFile(membersPath("fleet"), "{not json");
    expect(await readRememberedMembers("fleet", ROOM)).toEqual([]);
  });

  describe("collectHostRows", () => {
    const remotes = new Map([
      ["fleet", room],
      ["build", http],
    ]);
    const deps = (over: Partial<LsHostsDeps> = {}): LsHostsDeps => ({
      readRemotes: async () => remotes,
      localAgents: async () => 5,
      localVersion: "1.2.3",
      probeRoom: async () =>
        probe([member("beta"), member("gamma", { connected: false, error: "x", ls: null })]),
      probeHttp: async () => ({
        answered: true,
        status: 200,
        error: null,
        ls: lsOf(1),
        version: null,
        host: null,
      }),
      now: () => T,
      ...over,
    });
    const opts = { timeoutMs: 1000, graceMs: 100 };

    it("local first, then each remote in config order, and remembers the roster", async () => {
      const rows = await collectHostRows(opts, deps());
      expect(rows.map((r) => r.host)).toEqual([
        "local",
        "fleet",
        "fleet:beta",
        "fleet:gamma",
        "build",
      ]);
      expect((await readRememberedMembers("fleet", ROOM)).map((m) => m.name)).toEqual([
        "beta",
        "gamma",
      ]);
      noLeak(formatHostsJson(rows));
      noLeak(await readFile(membersPath("fleet"), "utf-8"));
    });

    it("marks every row older than this machine's agent-yes", async () => {
      const rows = await collectHostRows(
        opts,
        deps({
          probeRoom: async () =>
            probe([member("beta", { version: { version: "1.2.0" } }), member("gamma")]),
        }),
      );
      expect(rows.map((r) => [r.host, r.version, r.older])).toEqual([
        ["local", "1.2.3", false],
        ["fleet", null, false],
        ["fleet:beta", "1.2.0", true],
        ["fleet:gamma", "1.2.3", false],
        ["build", null, false],
      ]);
    });

    it("passes the timeout and grace on, and caps an http remote like plain `ay ls`", async () => {
      const seen: unknown[] = [];
      await collectHostRows(
        { timeoutMs: 30_000, graceMs: 3000 },
        deps({
          probeRoom: async (_link, o) => (seen.push(o), probe([])),
          probeHttp: async (_cfg, ms) => (
            seen.push(ms),
            { answered: false, status: null, error: "x", ls: null, version: null, host: null }
          ),
        }),
      );
      expect(seen).toHaveLength(2);
      expect(seen).toContainEqual({ timeoutMs: 30_000, graceMs: 3000 });
      expect(seen).toContain(8000);
    });

    it("narrows to one remote, or to local", async () => {
      expect(
        (await collectHostRows({ ...opts, only: "build" }, deps())).map((r) => r.host),
      ).toEqual(["build"]);
      expect(
        (await collectHostRows({ ...opts, only: "local" }, deps())).map((r) => r.host),
      ).toEqual(["local"]);
    });

    it("a probe that never returns still yields its rows within the budget", async () => {
      await writeRememberedMembers("fleet", ROOM, [
        { peer: "h-beta", name: "beta", lastSeenAt: T },
      ]);
      const t0 = Date.now();
      const rows = await collectHostRows(
        { timeoutMs: 50, graceMs: 0, slackMs: 50 },
        deps({ probeRoom: () => new Promise(() => {}), probeHttp: () => new Promise(() => {}) }),
      );
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(rows.map((r) => [r.host, r.state, r.error])).toEqual([
        ["local", "online", null],
        ["fleet", "offline", "timed out after 1s"],
        ["fleet:beta", "offline", "room not reached (seen 0s ago)"],
        ["build", "offline", "timed out after 1s"],
      ]);
    });

    it("a probe that throws is a row too, and a failing local count is null", async () => {
      const rows = await collectHostRows(
        opts,
        deps({
          localAgents: () => Promise.reject(new Error("x")),
          probeRoom: () => Promise.reject(new Error("boom")),
        }),
      );
      expect(rows[0]!.agents).toBeNull();
      expect(rows[1]).toMatchObject({ host: "fleet", state: "offline", error: "boom" });
    });

    it("a saved room link that does not parse is an error row, not a crash", async () => {
      const bad = { url: `webrtc://${ROOM}:e1.${TOKEN}@sig.example.test`, token: "" };
      expect(roomLink(bad.url)).toBeNull();
      expect(roomLink(http.url)).toBeNull();
      expect(roomLink(LINK)).toMatchObject({ room: ROOM, s: VIEW_SECRET });
      const rows = await collectHostRows(
        { ...opts, only: "bad" },
        deps({ readRemotes: async () => new Map([["bad", bad]]) }),
      );
      expect(rows).toEqual([
        expect.objectContaining({ host: "bad", kind: "webrtc", state: "error" }),
      ]);
      expect(formatHostsJson(rows)).not.toContain(TOKEN);
    });

    it("probes http remotes with the real prober by default", async () => {
      const rows = await collectHostRows(
        { ...opts, only: "dead" },
        deps({
          readRemotes: async () => new Map([["dead", { url: "http://127.0.0.1:1", token: TOKEN }]]),
          probeHttp: undefined,
          now: undefined,
        }),
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ host: "dead", state: "offline" });
      noLeak(formatHostsJson(rows));
    });
  });
});
