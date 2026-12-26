/**
 * tests/fixtures/terminal.jsonl: logs, and the rows that xterm.js makes of each.
 * The binary draws logs with a terminal of its own (rs/src/terminal.rs), whose
 * tests read the same file. After an update of xterm.js
 *
 *   bun ts/tests/terminalCorpus.ts
 *
 * draws the file's logs again. Most were chosen from many random ones: the
 * shortest that together notice every change to that terminal's code. When it
 * does change, compare it with new random ones (a seed and how many), and take
 * the file back afterwards:
 *
 *   bun ts/tests/terminalCorpus.ts --random 7 40000 && (cd rs && cargo test --release --lib terminal)
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as xterm from "@xterm/headless";

export const CORPUS_FILE = path.join(import.meta.dirname, "../../tests/fixtures/terminal.jsonl");

interface Size {
  rows: number;
  cols: number;
  scrollback: number;
}

export interface Drawing extends Size {
  /** One character for each byte. */
  log: string;
  lines: string[];
}

/** What xterm.js makes of a log, or null where it throws. */
export function draw(size: Size, log: Uint8Array): string[] | null {
  // The package is CommonJS: node has its exports in `default`.
  const { Terminal } = (xterm as unknown as { default?: typeof xterm }).default ?? xterm;
  const term = new Terminal({ ...size, allowProposedApi: true, logLevel: "off" });
  try {
    // `write` does the same later, and nobody could catch what it throws.
    (term as unknown as { _core: { writeSync(data: Uint8Array): void } })._core.writeSync(log);
  } catch {
    return null;
  }
  const { active } = term.buffer;
  const lines = Array.from({ length: active.length }, (_, i) =>
    active.getLine(i)!.translateToString(false).trimEnd(),
  );
  while (lines.at(-1) === "") lines.pop();
  term.dispose();
  return lines;
}

/** Pseudo-random numbers (mulberry32): the same ones everywhere. */
function numbers(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const below = (n: number) => Math.floor(next() * n);
  const pick = <T>(from: ArrayLike<T>) => from[below(from.length)]!;
  return { next, below, pick };
}

const LETTERS = "abcdefghijklmnopqrstuvwxyzABCDEFXYZ`~{}[]#@\\|^_ -";
const TEXTS = [
  ..."日 한 é ─ ｱ Ａ ✅ 日本 漢字かな 👩‍💻 ⚠️ e\u0301 日\u0301 ─│╭ \u{20000}".split(" "),
  ..."\u0301 \u0301\u0302 \u200d \u{e0067} \u303f \u00ad".split(" "),
  "\u00a0",
  "\ufeff",
];
// Those with an effect more than once.
const CONTROLS = [
  ..."\r\n\n\n\b\b\t\v\f\x07\x0e\x0f\0\x18\x1a\x1f\x7f\u0084\u0085\u0088\u009c\u0099",
  "\r\n",
];
const SGR = [
  ..."0 1 31 38;5;0 38;2;0;0;0 48;5;1;0 38:5:0 4:0 38;5 1;38;2;1;2;3;0 38;2;1;2;3".split(" "),
  ..."58:2::0:0:0 38;7;0;0;0;0;0;1 1;0;1".split(" "),
  "",
];
const MODES = "1049 1049 47 1047 1048 6 7 7 45 25 2026 2 3 12;25 6;7".split(" ");
const ESCAPES = "7 8 7 8 D E H M M = > c n o | } ~ %@ %G #8 #3 \\ Z g".split(" ");
const STRINGS = [
  "\x1b]0;title é日\x07",
  "\x1b]8;;http://x\x1b\\",
  "\x1b]0;a\u0085b\x07",
  "\x1b]52;c;AAAA\x07",
  "\x1b]0;x\x18y",
  "\x1b]0;a\nb\x07",
  "\x1bPq1é2\x1b\\",
  "\x1bP$qm\x1b\\",
  "\x1bP1;2|a\u009cb",
  "\x1b_Gaéb\x1b\\",
  "\x1b^pm\x07\x1b\\",
  "\x1bXsos\x1b\\",
  "\x1bP1é",
  "\x1bP$é",
  "\x1bP1<2q\x07\x1b\\",
  "\x1bP1\x1f;q\x1f\x1b\\",
  "\x1bP?1q1\x1b\\",
  "\x1bP1?q1\x1b\\",
  "\x1bP1/q1\x1b\\",
  "\x1bP /q1\x1b\\",
  "\x1bP ?q1\x1b\\",
  "\u0098sos\x1b\\",
  "\u009epm\u009c",
  "\u009fapc\x1b\\",
  "\x1b]0;a\u009c",
  "\x1b]0;a\x1bé",
];
const ODD = [
  "\x1b[1\n2C",
  "\x1b[1é",
  "\x1b[<1;2M",
  "\x1b[>1u",
  "\x1b[?u",
  "\x1b[=1;1u",
  "\x1b[1<2Cx",
  "\x1b[1 2Cx",
  "\x1b[1$ 3x",
  "\x1b\x1b[C",
  "\x1b[\x1b[C",
  "\x1b(\nB",
  "\x1b(\x7f0",
  "\u009b2C",
  "\u009d0;x\x07",
  "\u0090q\x1b\\",
  "\x1b[1é日2C",
  "\x1b[1?2C",
  "\x1b[ ?2C",
  "\x1b[/2C",
  "\x1b[2/C",
  "\x1b[2:3C",
  "\x1b[:3C",
  "\x1b[2;3:4:5H",
  // more numbers than it takes
  ...[30, 31, 32, 33].flatMap((many) => [
    `\x1b[${"0;".repeat(many)}4h`,
    `\x1b[${"0;".repeat(many)}4l`,
    `\x1b[1${"1;".repeat(many)}38:5m`,
    `\x1b[1;${"1;".repeat(many)}0m`,
  ]),
];
/** Bytes that are no character, or a part of one. */
const BROKEN = [0xff, 0xc3, 0x80, 0xe6, 0xf0, 0x9f, 0xed, 0xa0, 0xc0, 0xaf, 0xf8, 0xf4, 0x90];

function randomText(seed: number): { size: Size; log: Uint8Array } {
  const { next, below, pick } = numbers(seed);
  const number = () =>
    pick(["", "0", "1", "2", "3", `${below(14)}`, `${below(30)}`, next() < 0.1 ? "300" : "4"]);
  const numbersOf = () => Array.from({ length: pick([0, 1, 1, 1, 2, 2, 3]) }, number).join(";");
  const texts = [
    () => Array.from({ length: 1 + below(12) }, () => pick(LETTERS)).join(""),
    () => pick(TEXTS),
    () => " ".repeat(below(6)),
  ];
  const sequences = [
    () => pick(CONTROLS),
    () => pick(CONTROLS),
    () => `\x1b[${numbersOf()}${pick("ABCDEFGHHHIJJKKLMPSTXZ@`abdefgr")}`,
    () => `\x1b[${numbersOf()}${pick("ABCDEFGHHHIJJKKLMPSTXZ@`abdefgrsu")}`,
    () => `\x1b[${pick("0123")}${pick("JK")}`,
    () => `\x1b[${1 + below(8)};${1 + below(10)}r`,
    () => `\x1b[?${pick(MODES)}${pick("hl")}`,
    () => `\x1b[${pick(["4", "20", "4;20", "5"])}${pick("hl")}`,
    () => `\x1b[${pick(SGR)}m`,
    () => `\x1b[${pick(["", "0", "1", "1", "2", "3"])}"q`,
    () => `\x1b[?${pick(["", "0", "1", "2"])}${pick("JK")}`,
    () => `\x1b[${number()}${pick([" @", " A", "'}", "'~", "!p", "$p", " q"])}`,
    () => `\x1b${pick(ESCAPES)}`,
    () => `\x1b${pick("()*+-./")}${pick("0AB4C5RQKYE6ZH7=0BBX")}`,
    () => pick(STRINGS),
    () => pick(ODD),
  ];
  const size = {
    rows: 1 + below(8),
    cols: 2 + below(18),
    scrollback: pick([0, 1, 3, 12, 50]),
  };
  const share = 0.3 + next() * 0.5;
  // With few kinds of sequences the same ones meet more often.
  const some =
    next() < 0.5 ? sequences : Array.from({ length: 1 + below(4) }, () => pick(sequences));
  let text = "";
  if (next() < 0.5) text += `\x1b[?${pick(["45", "45;7", "6", "1049", "47"])}h`;
  if (next() < 0.2) text += '\x1b[1"q';
  for (let i = 4 + below(60); i > 0; i--) {
    const part = pick(next() < share ? texts : some)();
    text += next() < 0.2 ? part.repeat(1 + below(6)) : part;
  }
  // Where rows are counted from the first that scrolls, xterm.js writes this
  // pattern across the oldest rows as well once it has as many as it keeps.
  if (text.includes("\x1b[?6")) text = text.replaceAll("\x1b#8", "");
  const log = [...Buffer.from(text)];
  for (let i = next() < 0.1 ? 1 + below(4) : 0; i > 0; i--)
    log.splice(below(log.length + 1), below(2), pick(BROKEN));
  return { size, log: Uint8Array.from(log) };
}

/** The same logs as in `text`, and what xterm.js makes of them now. */
export function drawAgain(text: string): string {
  const drawings = text
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as Drawing);
  return drawings
    .map(({ log, lines: _, ...size }) => ({ log, size, bytes: Buffer.from(log, "latin1") }))
    .map(({ log, size, bytes }) => JSON.stringify({ ...size, log, lines: draw(size, bytes) }))
    .join("\n")
    .concat("\n");
}

function randomDrawings(seed: number, count: number): string {
  let text = "";
  for (let i = 0; i < count; i++) {
    const { size, log } = randomText(seed * 1_000_003 + i);
    const lines = draw(size, log);
    const drawing = { ...size, log: Buffer.from(log).toString("latin1"), lines };
    if (lines) text += JSON.stringify(drawing) + "\n";
  }
  return text;
}

if (import.meta.main) {
  const [mode, seed, count] = process.argv.slice(2);
  const text =
    mode === "--random"
      ? randomDrawings(Number(seed), Number(count))
      : drawAgain(readFileSync(CORPUS_FILE, "utf8"));
  writeFileSync(CORPUS_FILE, text);
}
