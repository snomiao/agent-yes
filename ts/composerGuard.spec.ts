import { mkdtemp, readdir, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Terminal } from "@xterm/headless";
import {
  claimPending,
  classifyComposer,
  composerBoxed,
  composerFingerprintRows,
  composerPromptRow,
  isKnownComposerHint,
  ownEnvelopeNonce,
  DUPLICATE_WINDOW_MS,
  enqueuePending,
  dedupeLaneKey,
  findRecentDuplicate,
  listPending,
  noteRecentSend,
  queuedReceipt,
  readPending,
  recentSendsPath,
  retirePending,
  rowsFromXterm,
  senderKey,
} from "./composerGuard.ts";

const RULE = "─".repeat(40);
const FOOTER = "\x1b[38;2;153;153;153m  ⏵⏵ auto mode on (shift+tab to cycle)\x1b[39m";

async function classify(frame: string, cols = 60, cli?: string) {
  const term = new Terminal({ cols, rows: 12, allowProposedApi: true });
  await new Promise<void>((r) => term.write(frame, r));
  return classifyComposer(rowsFromXterm(term as never, 40), cli);
}

const box = (inner: string) => `history\r\n${RULE}\r\n❯ ${inner}\x1b[0m\r\n${RULE}\r\n${FOOTER}`;

it("does not revive a prompt from scrollback after the viewport is cleared", async () => {
  const term = new Terminal({ cols: 60, rows: 8, allowProposedApi: true });
  const frame = box("") + "\r\n".repeat(8) + "\x1b[2J\x1b[H";
  await new Promise<void>((resolve) => term.write(frame, resolve));
  expect(term.buffer.active.baseY).toBeGreaterThan(0);
  expect(rowsFromXterm(term as never, 40, "viewport")).toEqual([]);
  term.dispose();
});

describe("ownEnvelopeNonce", () => {
  it("recognizes XML envelopes only with their matching end id and closing tag", () => {
    for (const tag of ["ay-msg", "ay-remote-msg"]) {
      const rows = [
        `› <${tag}-deadbeef from="alice" reply='ay send 1111 "..."'>`,
        "  body",
        `  </${tag}-deadbeef>`,
        "",
        "  ? for shortcuts",
      ];
      expect(ownEnvelopeNonce(rows, "codex")).toBe("deadbeef");
      expect(
        ownEnvelopeNonce(
          rows.map((t) => t.replace(`</${tag}-deadbeef>`, `</${tag}-00000000>`)),
          "codex",
        ),
      ).toBeNull();
    }
  });
  const head =
    '› <ay-msg 1a2b3c4d from claude alice@box:/repo/alpha:main#1111 — reply: ay send 1111 "...">';
  const lines = Array.from({ length: 20 }, (_, i) => `  - note ${i}`);
  const footer = ["", "  gpt-x default · ~/repo", "  ? for shortcuts"];
  it("finds an ay envelope left whole in the box, however tall", () => {
    expect(ownEnvelopeNonce([head, ...lines, "  </ay-msg 1a2b3c4d>", ...footer], "codex")).toBe(
      "1a2b3c4d",
    );
  });
  it("is null for a typed draft, a half-pasted envelope, or a foreign closer", () => {
    expect(ownEnvelopeNonce(["› btw how", ...footer], "codex")).toBeNull();
    expect(ownEnvelopeNonce([head, ...lines, ...footer], "codex")).toBeNull();
    expect(
      ownEnvelopeNonce([head, ...lines, "  </ay-msg 99999999>", ...footer], "codex"),
    ).toBeNull();
  });
  it("is null when the closer is followed by more than a footer", () => {
    const after = Array.from({ length: 12 }, (_, i) => `  typed ${i}`);
    expect(
      ownEnvelopeNonce([head, "  </ay-msg 1a2b3c4d>", ...after, ...footer], "codex"),
    ).toBeNull();
  });
});

describe("composerBoxed without a rule (Codex)", () => {
  const live = ["› hello", "", "  gpt-x default · ~/repo", "  ? for shortcuts"];
  it("accepts a prompt row followed by Codex's footer", () => {
    expect(composerBoxed(live, "codex", false)).toBe(true);
  });
  it("rejects an echoed › message with only transcript under it", () => {
    const stale = [
      "› start the app",
      "",
      "• queued a request",
      "  Worked for 18s",
      "  ↳ Recap: done",
    ];
    expect(composerBoxed(stale, "codex", false)).toBe(false);
    expect(composerBoxed(stale)).toBe(false);
  });
});

describe("classifyComposer", () => {
  it("reads an empty prompt as empty", async () => {
    expect(await classify(box(""))).toEqual({ kind: "empty", ghost: false });
  });

  it("reads typed text as a draft (the 2026-10-08 'btw how' case)", async () => {
    expect(await classify(box("btw how"))).toEqual({ kind: "draft", chars: 6 });
  });

  it("reads Claude Code's dim prompt suggestion as ghost, not a draft", async () => {
    // Byte-for-byte the suggestion frame from a live lane's PTY log.
    expect(await classify(box("\x1b[2mwater the plants\x1b[22m"))).toEqual({
      kind: "empty",
      ghost: true,
    });
  });

  it("reads the dim queued-messages hint as ghost", async () => {
    expect(await classify(box("\x1b[2mPress up to edit queued messages\x1b[22m"))).toEqual({
      kind: "empty",
      ghost: true,
    });
  });

  it("ignores an inverse fake cursor painted over the ghost", async () => {
    expect(await classify(box("\x1b[7mw\x1b[27m\x1b[2mater the plants\x1b[22m"))).toEqual({
      kind: "empty",
      ghost: true,
    });
  });

  it("still sees a draft when the user's text sits before a ghost tail", async () => {
    expect((await classify(box("hi\x1b[2m there\x1b[22m"))).kind).toBe("draft");
  });

  it("counts a wrapped second line of the draft", async () => {
    const frame = `${RULE}\r\n❯\u00a0first\r\n  second line typed\r\n${RULE}\r\n${FOOTER}`;
    expect(await classify(frame)).toEqual({ kind: "draft", chars: 20 });
  });

  it("reads a collapsed paste placeholder as a draft", async () => {
    expect((await classify(box("[Pasted text #1 +4 lines]"))).kind).toBe("draft");
  });

  it("does not count history above the prompt or the footer below it", async () => {
    const frame = `❯ old submitted turn\r\nreply text\r\n${RULE}\r\n❯ \r\n${RULE}\r\n${FOOTER}`;
    expect(await classify(frame)).toEqual({ kind: "empty", ghost: false });
  });

  it("does not count a footer when the bottom rule is missing (2026-10-08 replay)", async () => {
    const frame = `${RULE}\r\n❯\u00a0\r\n\r\n\x1b[38;2;153;153;153m                · ← for agents\x1b[39m`;
    expect(await classify(frame)).toEqual({ kind: "empty", ghost: false });
  });

  it("keeps a blank line inside a multi-line draft in the box (codex review)", async () => {
    const frame = `${RULE}\r\n❯\u00a0\r\n  \r\n  human draft\r\n${RULE}\r\n${FOOTER}`;
    expect(await classify(frame)).toEqual({ kind: "draft", chars: 10 });
  });

  it("keeps a draft line that starts with a prompt glyph in the box (codex review)", async () => {
    const frame = `${RULE}\r\n❯\u00a0human draft\r\n  › \r\n${RULE}\r\n${FOOTER}`;
    expect(await classify(frame)).toEqual({ kind: "draft", chars: 11 });
  });

  it("is unknown when no composer is on screen", async () => {
    expect((await classify("Do you trust this folder?\r\n  1. Yes\r\n  2. No")).kind).toBe(
      "unknown",
    );
  });

  // Codex review (2ecc427): without a top rule the scan stopped at the first
  // blank row, so a multi-line Codex draft read as empty and was typed into.
  it("keeps a blank line inside an unboxed (Codex) multi-line draft", async () => {
    expect(await classify(`history\r\n› \r\n\r\n  human draft\r\n`)).toEqual({
      kind: "draft",
      chars: 10,
    });
  });
  it("still ends an unboxed composer at Codex's footer, past blank rows", async () => {
    expect(
      await classify(
        `› \x1b[2mAsk Codex to do anything\x1b[22m\r\n\r\n  ⏎ send   ⌃J newline   ⌃T transcript\r\n  100% context left\r\n`,
      ),
    ).toEqual({
      kind: "empty",
      ghost: true,
    });
  });

  it("reads Codex's › prompt the same way", async () => {
    expect((await classify(`› fix the bug\r\n`)).kind).toBe("draft");
    expect(await classify(`› \x1b[2mAsk Codex to do anything\x1b[22m\r\n`)).toEqual({
      kind: "empty",
      ghost: true,
    });
  });

  // 2026-10-09: idle Claude lanes rendered without the composer's rules in the
  // 32 KB tail, and their status footer led with other segments, so the footer
  // row was counted as a 26-43 char "draft" and every send was parked (rc=4).
  describe("Claude's status footer with leading segments", () => {
    const GRAY = (s: string) => `\x1b[38;2;153;153;153m${s}\x1b[39m`;
    const footers = [
      "                  · 1 shell · ← for agents · ↓ to manage",
      "                      shell · ← for agents · ↓ to manage",
      "  1 shell · esc to interrupt · ← 2 agents · ↓ to manage",
      "  shell, 1 monitor · esc to interrupt · ← for agents · ↓ …",
      "  PR #1234 · 2 shells · ← 2 agents · ↓ to manage",
      // ink partial redraws leave the row garbled in the replayed tail
      "  1       · esc to interrupt · ← 2 agents · ↓ t…",
      "                  (shift+tab to cy le)",
    ];
    it.each(footers)("does not count a dim suggestion over %j", async (footer) => {
      const frame = `reply\r\n\r\n❯ \x1b[2mbump the dependency pin\x1b[22m\r\n\r\n${GRAY(footer)}`;
      expect(await classify(frame, 80)).toEqual({ kind: "empty", ghost: true });
    });
    it.each(footers)("does not count an empty composer over %j", async (footer) => {
      const frame = `reply\r\n\r\n❯ \r\n\r\n${GRAY(footer)}`;
      expect(await classify(frame, 80)).toEqual({ kind: "empty", ghost: false });
    });
    it.each(footers)("still counts real typed text over %j", async (footer) => {
      const frame = `reply\r\n\r\n❯ btw how\r\n\r\n${GRAY(footer)}`;
      expect(await classify(frame, 80)).toEqual({ kind: "draft", chars: 6 });
    });
    it("ignores the update banner above the composer's top rule", async () => {
      const frame = `${GRAY("                ✔ Update installed · Restart to update")}\r\n${RULE}\r\n❯ \r\n${RULE}\r\n${GRAY(footers[0]!)}`;
      expect(await classify(frame, 80)).toEqual({ kind: "empty", ghost: false });
    });
    it("still counts a typed draft line that reads like a footer segment (luna review)", async () => {
      const frame = `❯\u00a0notes\r\n  then · esc to interrupt · ↓ to manage\r\n\r\n${GRAY(footers[0]!)}`;
      expect(await classify(frame, 80)).toEqual({ kind: "draft", chars: 34 });
    });
    it("still counts a draft line that merely contains a middle dot", async () => {
      const frame = `❯ first\r\n  a · b\r\n\r\n${GRAY(footers[0]!)}`;
      expect(await classify(frame, 80)).toEqual({ kind: "draft", chars: 8 });
    });
  });
});

// agy (Antigravity CLI 1.5.6) draws a claude-shaped box with a plain `>` prompt,
// as read off a live lane's PTY log.
const agyBox = (inner: string) =>
  `history\r\n${RULE}\r\n>${inner}\r\n${RULE}\r\n? for shortcuts      Gemini 3.8 Flash · low`;

describe("agy's ASCII `>` prompt", () => {
  it("reads agy's empty box as empty, not as a one-char draft", async () => {
    expect(await classify(agyBox(""), 60, "agy")).toEqual({ kind: "empty", ghost: false });
  });

  it("reads agy's gray mode notice in an empty box as ghost text, not a draft", async () => {
    const notice = " \x1b[90mAuto mode: edits & safe commands auto-approved\x1b[0m";
    expect(await classify(agyBox(notice), 60, "agy")).toEqual({ kind: "empty", ghost: true });
  });
  it("reads agy's mode hint as ghost text when the screen has no colour (TERM=dumb)", async () => {
    const hint = " Auto mode: edits & safe commands auto-approved (shift+tab to cycle)";
    expect(await classify(agyBox(hint), 100, "agy")).toEqual({ kind: "empty", ghost: true });
  });
  it("still reads a draft that merely contains the hint text as a draft", async () => {
    const typed = " Auto mode: edits & safe commands auto-approved (shift+tab to cycle) please";
    expect((await classify(agyBox(typed), 120, "agy")).kind).toBe("draft");
  });
  it("only applies a CLI's known hints to that CLI", () => {
    const hint = "Auto mode: edits & safe commands auto-approved (shift+tab to cycle)";
    expect(isKnownComposerHint(hint, "agy")).toBe(true);
    expect(isKnownComposerHint(hint, "claude")).toBe(false);
    expect(isKnownComposerHint(hint)).toBe(false);
    expect(isKnownComposerHint("", "agy")).toBe(false);
  });
  it("reads typed text in agy's box as a draft", async () => {
    expect(await classify(agyBox(" hi"), 60, "agy")).toEqual({ kind: "draft", chars: 2 });
  });

  it("keeps `>` a markdown quote, not a prompt, for other CLIs", async () => {
    expect((await classify(agyBox(""), 60)).kind).toBe("unknown");
    expect(composerBoxed(["history", RULE, "> quoted", RULE, "? for shortcuts"])).toBe(false);
    expect(composerBoxed(["history", RULE, ">", RULE, "? for shortcuts"], "agy")).toBe(true);
  });

  // agy draws each past user turn as a rule over a `> …` row, the same shape as
  // its input row, and puts a task list and a second rule under its box.
  const TASKS = [
    "  ● [10:00:00] build",
    "  ● [10:01:00] test",
    "  ↓ 3 more",
    RULE,
    "? for shortcuts",
  ];
  const turn = [RULE, "> old question", "", "  old answer"];

  it("finds agy's live box under a transcript of past turns", () => {
    expect(composerBoxed([...turn, "", RULE, ">", RULE, ...TASKS], "agy")).toBe(true);
    expect(composerBoxed([...turn, "", RULE, "> btw how", RULE, ...TASKS], "agy")).toBe(true);
  });

  it("does not take a past agy turn for the box when the box is off screen", () => {
    // A partial redraw left only the transcript, the task list and the footer.
    expect(composerBoxed([...turn, "", ...TASKS.filter((t) => t !== RULE)], "agy")).toBe(false);
  });

  it("ignores a focused agy subagent row below the composer box", () => {
    const focused = [
      RULE,
      ">",
      RULE,
      "> ● Agent(self: Worker) running",
      "  ● [12:00:00] task",
      RULE,
      "? for shortcuts",
    ];
    expect(composerPromptRow(focused, "agy")).toBe(1);
    expect(composerBoxed(focused, "agy")).toBe(true);
  });
});

describe("pending queue", () => {
  let home: string;
  const prev = process.env.AGENT_YES_HOME;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "ay-pending-"));
    process.env.AGENT_YES_HOME = home;
  });
  afterEach(async () => {
    if (prev === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = prev;
    await rm(home, { recursive: true, force: true });
  });

  const msg = (queuedAt: number, fullBody: string) => ({
    queuedAt,
    pid: 4242,
    fifoPath: "/nonexistent",
    fullBody,
    trailing: "\r",
    identity: fullBody,
    record: { body: fullBody },
  });

  it("lists parked messages in send order", async () => {
    await enqueuePending(msg(2000, "second"));
    await enqueuePending(msg(1000, "first"));
    const names = await listPending(4242);
    expect(names).toHaveLength(2);
    expect((await readPending(4242, names[0]!))?.fullBody).toBe("first");
  });

  it("keeps send order for messages parked in the same millisecond", async () => {
    const bodies = ["b1", "b2", "b3", "b4", "b5", "b6"];
    for (const b of bodies) await enqueuePending(msg(5000, b));
    const names = await listPending(4242);
    const got = await Promise.all(names.map(async (n) => (await readPending(4242, n))?.fullBody));
    expect(got).toEqual(bodies);
    // A claimed head does not let a later message jump ahead of the rest.
    await claimPending(4242, names[0]!);
    await enqueuePending(msg(5000, "b7"));
    const after = await listPending(4242);
    expect((await readPending(4242, after.at(-1)!))?.fullBody).toBe("b7");
  });

  it("claims a message exactly once", async () => {
    await enqueuePending(msg(1, "only"));
    const [name] = await listPending(4242);
    expect(await claimPending(4242, name!)).toBe(true);
    expect(await claimPending(4242, name!)).toBe(false);
    expect(await listPending(4242)).toEqual([]);
  });

  it("retires a message out of the queue but keeps it on disk", async () => {
    await enqueuePending(msg(1, "stale"));
    const [name] = await listPending(4242);
    await retirePending(4242, name!, "expired");
    expect(await listPending(4242)).toEqual([]);
    const kept = await readdir(path.join(home, "pending", "4242", "undelivered"));
    expect(kept.sort()).toEqual([name!, `${name!}.why`].sort());
  });
});

// Observed live: a lane sent the same report twice, 6 s apart, after
// reading rc=4 QUEUED as a failure. The sink drops the resend.
describe("duplicate suppression at the sink", () => {
  let home: string;
  const prev = process.env.AGENT_YES_HOME;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "ay-dedupe-"));
    process.env.AGENT_YES_HOME = home;
  });
  afterEach(async () => {
    if (prev === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = prev;
    await rm(home, { recursive: true, force: true });
  });

  const lane = senderKey({ agent_id: "alice-1", pid: 1111 })!;
  const other = senderKey({ agent_id: "bob-1", pid: 2222 })!;
  const T = 1_800_000_000_000;

  it("an identical body from the same agent within 60 s is a duplicate, and keeps the first outcome", async () => {
    await noteRecentSend(4242, lane, "[alice] report", "queued", T);
    expect(await findRecentDuplicate(4242, lane, "[alice] report", T + 6_000)).toMatchObject({
      outcome: "queued",
      at: T,
    });
  });

  it("is NOT a duplicate: another sender, another body, another target, or past the window", async () => {
    await noteRecentSend(4242, lane, "report", "sent", T);
    expect(await findRecentDuplicate(4242, other, "report", T + 1_000)).toBeNull();
    expect(await findRecentDuplicate(4242, lane, "report v2", T + 1_000)).toBeNull();
    expect(await findRecentDuplicate(4343, lane, "report", T + 1_000)).toBeNull();
    expect(await findRecentDuplicate(4242, lane, "report", T + DUPLICATE_WINDOW_MS + 1)).toBeNull();
  });

  it("scopes a reply's duplicate check to the nonce it answers", async () => {
    const from = { agent_id: "alice-1", pid: 1111 };
    const laneA = dedupeLaneKey(from, "aaaa0001")!;
    const laneB = dedupeLaneKey(from, "bbbb0002")!;
    expect(laneA).not.toBe(laneB);
    expect(dedupeLaneKey(from)).toBe(lane);
    expect(dedupeLaneKey(null, "aaaa0001")).toBeNull();
    // "done" answering nonce A, then "done" answering nonce B inside the window.
    await noteRecentSend(4242, laneA, "done", "sent", T);
    expect(await findRecentDuplicate(4242, laneB, "done", T + 1_000)).toBeNull();
    // A retry of the same reply nonce is still dropped.
    expect(await findRecentDuplicate(4242, laneA, "done", T + 1_000)).toMatchObject({
      outcome: "sent",
    });
  });

  it("a person at a shell (no agent) is never deduped", () => {
    expect(senderKey(null)).toBeNull();
    expect(senderKey({ pid: null })).toBeNull();
    expect(senderKey({ pid: 7 })).toBe("p:7");
  });

  it("the ledger keeps hashes, not bodies, and forgets entries past the window", async () => {
    await noteRecentSend(4242, lane, "secret customer detail", "sent", T);
    await noteRecentSend(4242, lane, "later", "sent", T + DUPLICATE_WINDOW_MS + 10);
    const { readFile } = await import("fs/promises");
    const raw = await readFile(recentSendsPath(4242), "utf-8");
    expect(raw).not.toContain("secret customer detail");
    expect(raw.trim().split("\n")).toHaveLength(1);
  });

  it("every rc=4 receipt tells the caller not to resend", () => {
    for (const kind of ["parked", "cli-queued", "duplicate"] as const) {
      expect(queuedReceipt(kind, "x")).toMatch(/do not resend/i);
    }
    expect(queuedReceipt("parked", "its input box holds a draft (3 chars)")).toContain(
      "Queued, do not resend.",
    );
  });
});

describe("composerBoxed", () => {
  const RULE = "─".repeat(40);
  const FOOTER = "  ? for shortcuts";
  it("accepts the box at the bottom, closed by its rule or the footer", () => {
    expect(composerBoxed(["● done", RULE, "❯ ", RULE, FOOTER])).toBe(true);
    expect(composerBoxed(["● done", RULE, "❯ btw how", FOOTER])).toBe(true);
  });

  it("rejects a box a partial redraw left open, however short", () => {
    expect(composerBoxed(["● done", RULE, "❯ btw how"])).toBe(false);
    expect(composerBoxed([RULE, "❯ ", "  answer line"])).toBe(false);
  });
  it("rejects a screen whose prompt row has no rule above it", () => {
    expect(composerBoxed(["● done", "❯ please summarise", "  answer"])).toBe(false);
  });
  it("rejects a stale box that history has been drawn under", () => {
    expect(
      composerBoxed([RULE, "❯ old draft", RULE, "● done", "❯ please summarise", "  answer"]),
    ).toBe(false);
    expect(composerBoxed([RULE, "❯ ", RULE, "  a", "  b", "  c", "  d", "  e"])).toBe(false);
    // Left open by a partial redraw, with history drawn under it.
    expect(composerBoxed([RULE, "❯ ", "● done", "❯ please summarise", "  answer"])).toBe(false);
    expect(
      composerBoxed([RULE, "❯ ", "  a", "  b", "  c", "  d", "  e", "  f", "  g", "  h", "  i"]),
    ).toBe(false);
    // Transcript drawn under a stale prompt, with chrome further down.
    expect(composerBoxed([RULE, "❯ ", "● done", "❯ please summarise", "  answer", RULE])).toBe(
      false,
    );
    expect(
      composerBoxed([RULE, "❯ ", ...Array.from({ length: 9 }, (_, i) => `  row ${i}`), FOOTER]),
    ).toBe(false);
  });

  it("accepts a short multi-line draft inside the box", () => {
    expect(composerBoxed([RULE, "❯ first line", "  second line", "  third", RULE, FOOTER])).toBe(
      true,
    );
  });
});

describe("composerFingerprintRows", () => {
  const pad = Array.from({ length: 12 }, () => "");
  it("stops an unboxed (Codex) draft at the blank row above it", () => {
    const texts = ["stream A", "", "› head", "  body", "› quoted", ...pad, "  ? for shortcuts"];
    const rows = composerFingerprintRows(texts, "codex");
    expect(rows[0]).toBe("› head");
    expect(rows).not.toContain("stream A");
  });
  it("covers a tall unboxed draft up to its first line", () => {
    const body = Array.from({ length: 10 }, (_, i) => `  line ${i}`);
    const texts = ["old", "", "› head", ...body, "› quoted", ...pad];
    expect(composerFingerprintRows(texts, "codex")[0]).toBe("› head");
  });
  it("uses every row when no prompt is on screen", () => {
    expect(composerFingerprintRows(["a", "b"], "codex")).toEqual(["a", "b"]);
  });
  it("climbs over blank rows into an earlier ›-led draft paragraph", () => {
    const texts = [
      "• finished turn output",
      "",
      "› first paragraph",
      "  more first",
      "",
      "› second paragraph",
      "  more second",
      ...pad,
      "  ? for shortcuts",
    ];
    const rows = composerFingerprintRows(texts, "codex");
    expect(rows[0]).toBe("› first paragraph");
    expect(rows).not.toContain("• finished turn output");
  });
  it("does not climb past turn output into an older prompt", () => {
    const texts = ["› old prompt", "", "• reply", "", "› draft", ...pad];
    expect(composerFingerprintRows(texts, "codex")[0]).toBe("› draft");
  });
  it("covers unprefixed middle paragraphs up to the draft's first line", () => {
    const texts = [
      "• finished turn output",
      "",
      "› first",
      "",
      "plain middle paragraph",
      "",
      "› quoted",
      ...pad,
      "  ? for shortcuts",
    ];
    const rows = composerFingerprintRows(texts, "codex");
    expect(rows[0]).toBe("› first");
    expect(rows).toContain("plain middle paragraph");
    expect(rows).not.toContain("• finished turn output");
  });
  it("leaves unprefixed output with no draft prompt above it out", () => {
    const texts = ["stream A", "", "more stream", "", "› draft", ...pad];
    expect(composerFingerprintRows(texts, "codex")[0]).toBe("› draft");
  });
  it("keeps an indented bulleted draft paragraph and the opening paragraph above it", () => {
    const texts = [
      "• finished turn output",
      "",
      "› opening paragraph",
      "",
      "  • bulleted draft item",
      "",
      "› continuation",
      ...pad,
      "  ? for shortcuts",
    ];
    const rows = composerFingerprintRows(texts, "codex");
    expect(rows[0]).toBe("› opening paragraph");
    expect(rows).not.toContain("• finished turn output");
  });
  it("climbs over a bare rule line inside a draft to its opening paragraph", () => {
    const texts = [
      "• finished turn output",
      "",
      "› opening paragraph",
      "  ───",
      "› continuation",
      ...pad,
      "  ? for shortcuts",
    ];
    const rows = composerFingerprintRows(texts, "codex");
    expect(rows[0]).toBe("› opening paragraph");
    expect(rows).not.toContain("• finished turn output");
  });
  it("leaves streaming status above a short unboxed draft near the bottom out", () => {
    const texts = [
      ...Array.from({ length: 30 }, () => ""),
      "• Working (3s • esc to interrupt)",
      "",
      "› short draft",
      "",
      "  gpt-x default · ~/repo",
      "  ? for shortcuts",
    ];
    const rows = composerFingerprintRows(texts, "codex");
    expect(rows[0]).toBe("› short draft");
    expect(rows).not.toContain("• Working (3s • esc to interrupt)");
  });
  it("keeps an earlier paragraph whose indented line quotes footer-like text", () => {
    const texts = [
      "• finished turn output",
      "",
      "› first paragraph",
      "  ? for shortcuts (quoted in the draft)",
      "",
      "› continuation",
      ...pad,
      "  ? for shortcuts",
    ];
    const rows = composerFingerprintRows(texts, "codex");
    expect(rows[0]).toBe("› first paragraph");
    expect(rows).not.toContain("• finished turn output");
  });
  it("still stops at a paragraph that is purely footer chrome", () => {
    const texts = ["› old", "", "? for shortcuts", "", "› draft", ...pad];
    expect(composerFingerprintRows(texts, "codex")[0]).toBe("› draft");
  });
  it("keeps a labelled indented rule line inside the draft fingerprint", () => {
    const texts = [
      "• finished turn output",
      "",
      "› opening",
      "  ─── section",
      "  › continuation",
      ...pad,
      "  ? for shortcuts",
    ];
    const rows = composerFingerprintRows(texts, "codex");
    expect(rows.slice(0, 3)).toEqual(["› opening", "  ─── section", "  › continuation"]);
    expect(rows).not.toContain("• finished turn output");
  });
  it("still stops at an unindented full-width rule", () => {
    const texts = ["› old", "─".repeat(40), "› draft", ...pad];
    expect(composerFingerprintRows(texts, "codex")[0]).toBe("› draft");
  });
  it("keeps the opening paragraph when an indented footer-like paragraph sits inside a short draft", () => {
    const texts = [
      ...Array.from({ length: 12 }, () => ""),
      "• streaming status",
      "",
      "› opening",
      "",
      "  ? for shortcuts",
      "",
      "  › continuation",
      "",
      "  gpt-x default · ~/repo",
      "  ? for shortcuts",
    ];
    const rows = composerFingerprintRows(texts, "codex");
    expect(rows).toContain("› opening");
    expect(rows).toContain("  › continuation");
  });
});
