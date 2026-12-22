import { describe, expect, it } from "vitest";
import {
  isMeaningfulSendInput,
  isRedundantViewerReply,
  isTerminalQueryOnly,
  isTerminalReply,
  isTerminalReplyChatter,
  StdinReplyTracker,
  isUnpromptedTerminalReply,
} from "./terminalReply.ts";

describe("isTerminalReply", () => {
  it("matches single auto-replies (CPR, DECXCPR, DA1, DA2, DSR)", () => {
    expect(isTerminalReply("\x1b[5;10R")).toBe(true); // CPR (ESC[6n answer)
    expect(isTerminalReply("\x1b[?1;1R")).toBe(true); // DECXCPR (ESC[?6n answer)
    expect(isTerminalReply("\x1b[?1;1;1R")).toBe(true); // DECXCPR with page
    expect(isTerminalReply("\x1b[?1;2c")).toBe(true); // DA1
    expect(isTerminalReply("\x1b[>0;276;0c")).toBe(true); // DA2
    expect(isTerminalReply("\x1b[0n")).toBe(true); // DSR status OK
  });

  it("matches a burst of replies concatenated in one chunk", () => {
    // A viewer attach replays a tail full of queries; xterm answers them all
    // in one onData chunk.
    expect(isTerminalReply("\x1b[?1;1R\x1b[?1;1R\x1b[?1;1R")).toBe(true);
    expect(isTerminalReply("\x1b[1;1R\x1b[?1;2c\x1b[0n")).toBe(true);
  });

  it("never matches real typing", () => {
    expect(isTerminalReply("hello")).toBe(false);
    expect(isTerminalReply("\r")).toBe(false);
    expect(isTerminalReply("\x1b[A")).toBe(false); // arrow key
    expect(isTerminalReply("\x1b[1;5C")).toBe(false); // ctrl+arrow (no R/c/n final)
    expect(isTerminalReply("\x1b")).toBe(false);
    expect(isTerminalReply("")).toBe(false);
    expect(isTerminalReply("\x1b[R")).toBe(false); // malformed — not a reply xterm emits
  });

  it("never matches a chunk that mixes a reply with real input", () => {
    expect(isTerminalReply("\x1b[?1;1Ry")).toBe(false);
    expect(isTerminalReply("y\x1b[?1;1R")).toBe(false);
    expect(isTerminalReply("\x1b[1;1R\r")).toBe(false);
  });
});

// Byte shapes below are terminal protocol observed in a live incident; no fleet
// data is involved in reproducing them.
describe("isUnpromptedTerminalReply", () => {
  it("matches the replies a terminal sends that nobody asked for", () => {
    expect(isUnpromptedTerminalReply("\x1b[?59;3R")).toBe(true); // DECXCPR
    expect(isUnpromptedTerminalReply("\x1b[?1;4R")).toBe(true);
    expect(isUnpromptedTerminalReply("\x1b[?1;2c")).toBe(true); // DA1
    expect(isUnpromptedTerminalReply("\x1b[>0;276;0c")).toBe(true); // DA2
    expect(isUnpromptedTerminalReply("\x1b[0n")).toBe(true); // DSR
    expect(isUnpromptedTerminalReply("\x1b]11;rgb:0d0d/1111/1717\x1b\\")).toBe(true); // OSC 11, ST
    expect(isUnpromptedTerminalReply("\x1b]10;rgb:c9c9/d1d1/d9d9\x07")).toBe(true); // OSC 10, BEL
    expect(isUnpromptedTerminalReply("\x1b]4;1;rgb:1111/2222/3333\x1b\\")).toBe(true); // palette
  });

  it("matches a burst, including one that mixes CSI and OSC families", () => {
    expect(isUnpromptedTerminalReply("\x1b[?59;29R" + "\x1b[?59;3R".repeat(6))).toBe(true);
    // The attach handshake: cursor report, both colour replies, device
    // attributes — one write. Two predicates OR'd together cannot see this,
    // because each would anchor over only its own alphabet.
    expect(
      isUnpromptedTerminalReply(
        "\x1b[?1;1R\x1b]10;rgb:1f1f/2323/2828\x1b\\\x1b]11;rgb:ffff/ffff/ffff\x1b\\\x1b[?1;2c",
      ),
    ).toBe(true);
  });

  it("REFUSES plain CPR, because xterm's modified F3 is the same shape", () => {
    // `ESC[1;2R` is modified F3, not a cursor report — `R` ends both, so the
    // final byte does NOT separate an input from a reply. Measured over 128,827
    // stored rows: plain CPR appears once, `?`-prefixed DECXCPR 46,693 times.
    expect(isUnpromptedTerminalReply("\x1b[1;2R")).toBe(false);
    expect(isUnpromptedTerminalReply("\x1b[1;1R")).toBe(false);
    expect(isUnpromptedTerminalReply("\x1b[5;10R")).toBe(false);
    // serve's predicate still accepts these; that difference is deliberate.
    expect(isTerminalReply("\x1b[1;2R")).toBe(true);
  });

  it("REFUSES SGR mouse, because a click in a TUI is something a person did", () => {
    // `M` is press/wheel/motion and `m` is release. Pointer drift and a
    // deliberate button click emit the same bytes.
    expect(isUnpromptedTerminalReply("\x1b[<65;24;18M")).toBe(false);
    expect(isUnpromptedTerminalReply("\x1b[<0;12;27m")).toBe(false);
    expect(isUnpromptedTerminalReply("\x1b[<35;61;12M\x1b[<35;60;12M")).toBe(false);
  });

  it("never matches keys, prose, or a chunk that merely contains a reply", () => {
    for (const key of [
      "\x1b[A",
      "\x1b[B",
      "\x1b[C",
      "\x1b[D",
      "\x1b[H",
      "\x1b[F",
      "\x1b[3~",
      "\x1b[6~",
      "\x1b[I",
      "\x1b[O",
      "\x1b[1;2C",
      "\x1b",
    ])
      expect(isUnpromptedTerminalReply(key), `key ${JSON.stringify(key)}`).toBe(false);
    expect(isUnpromptedTerminalReply("\x7f")).toBe(false); // backspace
    expect(isUnpromptedTerminalReply("\r")).toBe(false);
    expect(isUnpromptedTerminalReply("the deploy is green")).toBe(false);
    expect(isUnpromptedTerminalReply("cursor came back as \x1b[?59;3R — ignore it")).toBe(false);
    expect(isUnpromptedTerminalReply("\x1b[?59;3R done")).toBe(false);
    expect(isUnpromptedTerminalReply("done \x1b[?59;3R")).toBe(false);
    expect(isUnpromptedTerminalReply("")).toBe(false);
  });
});

describe("isRedundantViewerReply (nothing reaches the FIFO)", () => {
  it("drops unambiguous raw terminal replies", () => {
    expect(isRedundantViewerReply(true, "\x1b[?12;1R\x1b[?1;2c")).toBe(true);
  });
  it("keeps real keystrokes and non-raw sends", () => {
    for (const modifier of [2, 3, 4, 5, 6, 7, 8]) {
      expect(isRedundantViewerReply(true, `\x1b[1;${modifier}R`)).toBe(false);
    }
    expect(isRedundantViewerReply(true, "\x1b[12;1R")).toBe(false);
    expect(isRedundantViewerReply(true, "\x1b[1;2R\x1b[?1;2c")).toBe(false);
    expect(isRedundantViewerReply(true, "R")).toBe(false);
    expect(isRedundantViewerReply(true, "\x1b[A")).toBe(false);
    expect(isRedundantViewerReply(false, "\x1b[12;1R")).toBe(false);
  });
});

describe("isTerminalQueryOnly", () => {
  it("matches an idle Claude's DECXCPR polling, single and coalesced", () => {
    expect(isTerminalQueryOnly("\x1b[?6n")).toBe(true);
    expect(isTerminalQueryOnly("\x1b[?6n\x1b[?6n\x1b[?6n")).toBe(true);
    expect(isTerminalQueryOnly("\x1b[6n\x1b[5n")).toBe(true);
  });

  it("matches the other query families", () => {
    for (const q of [
      "\x1b[c",
      "\x1b[0c",
      "\x1b[>c",
      "\x1b[>0c",
      "\x1b[=c",
      "\x1b[>q",
      "\x1b[>0q",
      "\x1b[?u",
      "\x1b[?2026$p",
      "\x1b[4$p",
      "\x1b]11;?\x07",
      "\x1b]10;?\x1b\\",
      "\x1b]4;1;?\x07",
      "\x1b[>0q\x1b[?u\x1b[c",
    ])
      expect(isTerminalQueryOnly(q)).toBe(true);
  });

  it("rejects anything that draws, sets state, or is incomplete", () => {
    for (const out of [
      "",
      "hello",
      "\x1b[?6nhi", // a query plus text is real output
      "hi\x1b[?6n",
      "\x1b[?25h", // cursor visibility
      "\x1b[2J", // clear screen
      "\x1b[38;2;1;2;3m", // SGR
      "\x1b[5;10H", // cursor move
      "\x1b]0;title\x07", // title set
      "\x1b[>4;2n", // XTMODKEYS reset sets state
      "\x1b[>1u", // kitty keyboard push sets state
      "\x1b[2 q", // cursor style
      "\x1b[1c", // not a DA request
      "\x1b[?6", // split mid-sequence
      "\x1b",
      "\x1b]11;?", // unterminated OSC
      "\x1b]4;?\x07", // OSC 4 without an index
      "\x1b[$p", // DECRQM without a mode
    ])
      expect(isTerminalQueryOnly(out)).toBe(false);
  });
});

describe("isMeaningfulSendInput", () => {
  it("does not stamp input activity for cursor or OSC colour auto-replies", () => {
    expect(isMeaningfulSendInput("\x1b[?1;2c")).toBe(false);
    expect(isMeaningfulSendInput("\x1b[12;40R")).toBe(false);
    expect(isMeaningfulSendInput("\x1b]11;rgb:1e1e/1e1e/1e1e\x07")).toBe(false);
    expect(isMeaningfulSendInput("\x1b]10;rgb:ffff/ffff/ffff\x1b\\")).toBe(false);
  });
  it("still counts real typing", () => {
    expect(isMeaningfulSendInput("hello")).toBe(true);
    expect(isMeaningfulSendInput("\x1b[A")).toBe(true);
    expect(isMeaningfulSendInput("")).toBe(true);
  });
});

describe("mixed CSI + OSC reply chunks", () => {
  const mixed = "\x1b[12;40R\x1b]11;rgb:ffff/ffff/ffff\x07";
  it("recognizes any concatenation of both reply families", () => {
    expect(isTerminalReplyChatter(mixed)).toBe(true);
    expect(isTerminalReplyChatter("\x1b]11;rgb:0/0/0\x1b\\\x1b[?6;1R\x1b[0n")).toBe(true);
    expect(isTerminalReplyChatter(`${mixed}ls`)).toBe(false);
    expect(isTerminalReplyChatter("\x1b[A")).toBe(false);
  });
  it("is not meaningful send input", () => {
    expect(isMeaningfulSendInput(mixed)).toBe(false);
    expect(isMeaningfulSendInput(`${mixed}y`)).toBe(true);
  });
});

describe("StdinReplyTracker (replies split across reads)", () => {
  it("treats ESC[12; + 40R as one reply, not typing", () => {
    const t = new StdinReplyTracker();
    expect(t.isHuman("\x1b[12;")).toBe(false);
    expect(t.isHuman("40R")).toBe(false);
    expect(t.isHuman("a")).toBe(true); // nothing is left over afterwards
  });
  it("handles a split OSC reply and a mixed chunk", () => {
    const t = new StdinReplyTracker();
    expect(t.isHuman("\x1b[12;40R\x1b]11;rgb:ff")).toBe(false);
    expect(t.isHuman("ff/ffff/ffff\x07")).toBe(false);
  });
  it("flushes a held prefix as typing when normal text follows", () => {
    const t = new StdinReplyTracker();
    expect(t.isHuman("\x1b[12;")).toBe(false);
    expect(t.isHuman("hello")).toBe(true);
  });
  it("never holds a bare Escape key or a complete key sequence", () => {
    const t = new StdinReplyTracker();
    expect(t.isHuman("\x1b")).toBe(true);
    expect(t.isHuman("\x1b[A")).toBe(true);
  });
  it("bounds the held prefix", () => {
    const t = new StdinReplyTracker();
    expect(t.isHuman(`\x1b]11;${"a".repeat(200)}`)).toBe(true);
  });
});
