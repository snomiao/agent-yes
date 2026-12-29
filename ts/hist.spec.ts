import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { cmdHist, renderRecord, snippet } from "./hist.ts";
import {
  createHistFollower,
  encodeProjectSlug,
  readLinesBackward,
  type HistRecord,
} from "./histStore.ts";

let testHome: string;

vi.mock("os", async () => {
  const actual = await vi.importActual<typeof import("os")>("os");
  return {
    ...actual,
    homedir: () => testHome,
  };
});

beforeEach(async () => {
  testHome = await mkdtemp(path.join(tmpdir(), "ay-hist-test-"));
});

afterEach(async () => {
  await rm(testHome, { recursive: true, force: true }).catch(() => null);
});

const rec: HistRecord = {
  ts: "2026-08-06T09:29:37.533Z",
  role: "user",
  text: "hello there",
  source: "claude",
  sessionId: "ff1f38ee-78aa-48a6",
  file: "/tmp/x.jsonl",
  offset: 0,
};

describe("snippet", () => {
  it("leaves short text alone", () => {
    expect(snippet("short", 100)).toBe("short");
  });

  it("truncates and reports what was withheld", () => {
    const out = snippet("a".repeat(50) + "\n" + "b".repeat(50), 10);
    expect(out.startsWith("a".repeat(10))).toBe(true);
    expect(out).toContain("+91 chars");
    expect(out).toContain("2 more lines");
  });

  it("treats max 0 as unlimited, for --full", () => {
    const long = "x".repeat(5000);
    expect(snippet(long, 0)).toBe(long);
  });
});

describe("renderRecord", () => {
  it("labels the human as user and the agent by its source", () => {
    expect(renderRecord(rec, { color: false, max: 0 })).toContain("user");
    expect(renderRecord({ ...rec, role: "assistant" }, { color: false, max: 0 })).toContain(
      "claude",
    );
    expect(
      renderRecord({ ...rec, role: "assistant", source: "codex" }, { color: false, max: 0 }),
    ).toContain("codex");
  });

  it("emits no ANSI when color is off, so pipes stay clean", () => {
    const out = renderRecord(rec, { color: false, max: 0 });
    // eslint-disable-next-line no-control-regex
    expect(/\x1b\[/.test(out)).toBe(false);
  });

  it("stays ANSI-free when color is off AND the turn is truncated", () => {
    // The truncation note carried hardcoded dim/reset, so `ay hist | cat` leaked
    // escapes on exactly the turns long enough to be shortened. The max:0 case
    // above never truncates, so it cannot catch this.
    const out = renderRecord({ ...rec, text: "x".repeat(900) }, { color: false, max: 600 });
    expect(out).toContain("(+300 chars");
    // eslint-disable-next-line no-control-regex
    expect(/\x1b\[/.test(out)).toBe(false);
  });

  it("still tints the truncation note when color is on", () => {
    const out = renderRecord({ ...rec, text: "x".repeat(900) }, { color: true, max: 600 });
    expect(out).toContain(`${"\x1b[2m"}(+300 chars`);
  });

  it("colors user and agent turns differently when color is on", () => {
    const user = renderRecord(rec, { color: true, max: 0 });
    const agent = renderRecord({ ...rec, role: "assistant" }, { color: true, max: 0 });
    expect(user).toContain("\x1b[36m");
    expect(agent).toContain("\x1b[32m");
  });

  it("indents the body and shows a short session id", () => {
    const out = renderRecord(rec, { color: false, max: 0 });
    expect(out).toContain("\n  hello there");
    expect(out).toContain("ff1f38ee");
    expect(out).not.toContain("ff1f38ee-78aa");
  });

  it("distinguishes Codex sessions by ID instead of showing the common filename prefix", () => {
    const sessionId = "rollout-2026-01-02T03-04-05-aaaa1111-bbbb-cccc-dddd-eeeeeeeeeeee";
    const out = renderRecord({ ...rec, source: "codex", sessionId }, { color: false, max: 0 });
    expect(out).toContain("aaaa1111");
    expect(out).not.toContain("rollout-");
  });

  it("survives a missing timestamp", () => {
    expect(renderRecord({ ...rec, ts: null }, { color: false, max: 0 })).toContain("??:??");
  });

  it("renders an unparseable timestamp as ??:??", () => {
    expect(renderRecord({ ...rec, ts: "not-a-date" }, { color: false, max: 0 })).toContain("??:??");
  });

  it("shows a bare HH:MM for a same-day timestamp and MM-DD for older ones", () => {
    const today = renderRecord({ ...rec, ts: new Date().toISOString() }, { color: false, max: 0 });
    expect(today).not.toMatch(/\d{2}-\d{2} \d{2}:\d{2}/);
    const old = renderRecord({ ...rec, ts: "2020-01-02T03:04:05.000Z" }, { color: false, max: 0 });
    expect(old).toMatch(/\d{2}-\d{2} \d{2}:\d{2}/);
  });
});

describe("following transcripts", () => {
  const cwd = "/repo/alpha";
  const ts = "2026-01-01T00:00:00Z";
  const line = (record: object) => JSON.stringify({ timestamp: ts, ...record }) + "\n";
  const meta = (dir = cwd) => line({ type: "session_meta", payload: { cwd: dir } });
  const agent = (text: string) =>
    line({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: { type: "AgentMessage", content: [{ type: "Text", text }] },
      },
    });
  const claude = (text: string, isSidechain = false) =>
    line({ type: "user", isSidechain, message: { role: "user", content: text } });
  async function transcript(name: string, body: string) {
    const file = path.join(testHome, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body);
    return file;
  }

  it("prints an initial page, then every newly terminated line once across chunk boundaries", async () => {
    const prefix = meta() + agent("old") + agent("initial");
    const partial = agent("🦊".repeat(100));
    const file = await transcript(".codex/sessions/rollout-a.jsonl", prefix + partial.trimEnd());
    const poll = createHistFollower({ home: testHome, cwd, limit: 1, chunkSize: 17 });
    expect((await poll()).map((r) => r.text)).toEqual(["initial"]);
    expect(await poll()).toEqual([]);
    await appendFile(file, "\n" + agent("same") + agent("same"));
    const turns = await poll();
    expect(turns.map((r) => r.text)).toEqual(["🦊".repeat(100), "same", "same"]);
    expect(turns.map((r) => r.offset)).toEqual([
      Buffer.byteLength(prefix),
      Buffer.byteLength(prefix + partial),
      Buffer.byteLength(prefix + partial + agent("same")),
    ]);
    expect(await poll()).toEqual([]);
  });

  it("starts empty, discovers sessions and keeps source, project and role filters", async () => {
    const poll = createHistFollower({
      home: testHome,
      cwd,
      limit: 6,
      role: "assistant",
      sources: ["codex"],
    });
    expect(await poll()).toEqual([]);
    await transcript(".codex/sessions/rollout-other.jsonl", meta("/repo/other") + agent("other"));
    const file = await transcript(
      ".codex/sessions/2026/01/01/rollout-b.jsonl",
      meta().slice(0, 15),
    );
    expect(await poll()).toEqual([]);
    const user = line({ type: "event_msg", payload: { type: "user_message", message: "hello" } });
    const raw = line({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "new" }],
      },
    });
    await appendFile(file, meta().slice(15) + user + raw + agent("new"));
    await transcript(
      ".claude/projects/-repo-alpha/c.jsonl",
      line({ type: "assistant", message: { role: "assistant", content: "other source" } }),
    );
    expect((await poll()).map((r) => r.text)).toEqual(["new"]);
    expect(await poll()).toEqual([]);
  });

  it("tracks sessions beyond the page cap without replay and notices replacements and truncation", async () => {
    const file = await transcript(".claude/projects/-repo-alpha/a.jsonl", claude("past"));
    const poll = createHistFollower({ home: testHome, limit: 6, maxFiles: 0 });
    expect(await poll()).toEqual([]);
    await appendFile(file, claude("resumed") + claude("side", true));
    await transcript(".codex/sessions/rollout-a.jsonl", agent("new project"));
    expect((await poll()).map((r) => r.text)).toEqual(["resumed", "new project"]);
    await writeFile(file, claude("short"));
    expect((await poll()).map((r) => r.text)).toEqual(["short"]);
    await rename(file, file + ".old");
    await writeFile(file, claude("replacement"));
    expect((await poll()).map((r) => r.text)).toEqual(["replacement"]);
    await rm(file);
    expect(await poll()).toEqual([]);
  });

  it("can start at EOF and include sidechain turns emitted later", async () => {
    const file = await transcript(".claude/projects/-repo-alpha/a.jsonl", claude("before"));
    const poll = createHistFollower({ home: testHome, cwd, limit: 0, includeSidechains: true });
    expect(await poll()).toEqual([]);
    await appendFile(file, claude("after", true));
    expect((await poll()).map((r) => r.text)).toEqual(["after"]);
  });

  it("bounds a snapshot by byte position and skips oversized lines without losing neighbors", async () => {
    const contents = "first\n" + "a".repeat(30) + "\nlast\n";
    const file = await transcript("bounded.jsonl", contents + "later\n");
    const lines = [];
    for await (const row of readLinesBackward(file, {
      end: contents.length,
      chunkSize: 3,
      maxRecordBytes: 5,
    })) {
      lines.push(row.text);
    }
    expect(lines).toEqual(["last", "first"]);
  });
});

describe("cmdHist", () => {
  function capture() {
    const out: string[] = [];
    const err: string[] = [];
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    (process.stdout as any).write = (s: any) => (out.push(String(s)), true);
    (process.stderr as any).write = (s: any) => (err.push(String(s)), true);
    return {
      out,
      err,
      restore() {
        process.stdout.write = origOut;
        process.stderr.write = origErr;
      },
    };
  }

  /** Drop a two-turn Claude transcript for `cwd` under the mocked home. */
  async function writeClaudeFixture(cwd: string) {
    const dir = path.join(testHome, ".claude", "projects", encodeProjectSlug(cwd));
    await mkdir(dir, { recursive: true });
    const lines = [
      JSON.stringify({
        type: "user",
        timestamp: "2026-08-06T09:00:00.000Z",
        message: { role: "user", content: "fix the bug" },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-08-06T09:00:05.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "done, tests pass" }] },
      }),
    ];
    await writeFile(path.join(dir, "ff1f38ee-78aa-48a6.jsonl"), lines.join("\n") + "\n");
  }

  it("exits 1 with guidance when the scoped cwd has no history", async () => {
    const cap = capture();
    try {
      expect(await cmdHist(["--cwd", path.join(testHome, "nowhere")])).toBe(1);
      expect(cap.err.join("")).toContain("no agent conversation history for");
      expect(cap.err.join("")).toContain("ay hist --all");
    } finally {
      cap.restore();
    }
  });

  it("rejects paging backwards while following", async () => {
    const cap = capture();
    try {
      expect(await cmdHist(["--follow", "--before", "2026-01-01"])).toBe(2);
      expect(cap.err.join("")).toContain("--before");
    } finally {
      cap.restore();
    }
  });

  it("follows as JSONL until interrupted and removes signal handlers", async () => {
    await writeClaudeFixture(process.cwd());
    const cap = capture();
    const before = process.listeners("SIGINT");
    const run = cmdHist(["-f", "--cwd", ".", "--json", "-n", "1"]);
    try {
      await vi.waitFor(() => expect(cap.out).toHaveLength(1));
      expect(JSON.parse(cap.out[0]!)).toMatchObject({
        role: "assistant",
        text: "done, tests pass",
      });
      expect(cap.err).toEqual([]);
    } finally {
      const handler = process.listeners("SIGINT").find((fn) => !before.includes(fn));
      handler?.("SIGINT");
      cap.restore();
    }
    expect(await run).toBe(0);
    expect(process.listeners("SIGINT")).toEqual(before);
  });

  it("exits 1 without the --all hint when already unscoped", async () => {
    const cap = capture();
    try {
      expect(await cmdHist(["--all"])).toBe(1);
      expect(cap.err.join("")).toContain("on this machine");
      expect(cap.err.join("")).not.toContain("ay hist --all");
    } finally {
      cap.restore();
    }
  });

  it("--json emits one JSONL record per turn (and exits 1 on empty)", async () => {
    const cap = capture();
    try {
      expect(await cmdHist(["--all", "--json"])).toBe(1);
      expect(cap.out.join("")).toBe("");
      await writeClaudeFixture("/repo/demo");
      expect(await cmdHist(["--all", "--json"])).toBe(0);
      const records = cap.out
        .join("")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      expect(records.length).toBe(2);
      expect(records.map((r) => r.role).sort()).toEqual(["assistant", "user"]);
    } finally {
      cap.restore();
    }
  });

  it("renders turns and prints a pagination cursor when older turns remain", async () => {
    await writeClaudeFixture("/repo/demo");
    const cap = capture();
    try {
      expect(await cmdHist(["--cwd", "/repo/demo", "-n", "1"])).toBe(0);
      expect(cap.out.join("")).toContain("done, tests pass");
      expect(cap.err.join("")).toContain("older: ay hist --before ");
    } finally {
      cap.restore();
    }
  });

  it("--source/--role/--full/--tools narrow and widen the page", async () => {
    await writeClaudeFixture("/repo/demo");
    const cap = capture();
    try {
      expect(
        await cmdHist([
          "--all",
          "--source",
          "claude",
          "--role",
          "user",
          "--full",
          "--tools",
          "--sidechains",
          "--json",
        ]),
      ).toBe(0);
      const records = cap.out
        .join("")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      expect(records.every((r) => r.role === "user")).toBe(true);
      expect(await cmdHist(["--all", "--source", "codex", "--json"])).toBe(1);
    } finally {
      cap.restore();
    }
  });
});
