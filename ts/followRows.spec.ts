/**
 * What is new on a followed terminal, drawn by @xterm/headless. (`mod tests` in
 * rs/src/cli_read/rows.rs)
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FOLLOW_SCROLLBACK,
  FollowRows,
  type FollowSize,
  type FollowTerminal,
  PAUSE,
  ROW,
} from "./followRows.ts";

const { Terminal } = await import("@xterm/headless");
const newTerminal = ({ rows, cols }: FollowSize): FollowTerminal =>
  new Terminal({ rows, cols, scrollback: FOLLOW_SCROLLBACK, allowProposedApi: true });

/** Follows from the end of `seed`. */
async function follow(size: FollowSize, seed: Uint8Array, cli = "claude"): Promise<FollowRows> {
  const terminal = newTerminal(size);
  await new Promise<void>((done) => terminal.write(seed, done));
  return new FollowRows(terminal, cli, seed, newTerminal);
}

describe("examples for both languages", () => {
  type Written = { text?: string; draw?: string[]; draws?: string[][] };
  type Step = Written & { at: number; size?: [number, number]; more?: true; gives: string[] };
  interface Example {
    name: string;
    size: [number, number];
    cli?: string;
    seed: Written;
    steps: Step[];
    left?: string;
    end: string[] | null;
  }
  const file = path.join(import.meta.dirname, "..", "tests", "fixtures", "follow.json");
  const { cases } = JSON.parse(readFileSync(file, "utf8")) as { cases: Example[] };

  const RULE = "──────────";
  const INPUT = [RULE, "❯ ", RULE, "  ? for shortcuts"];
  const sizeOf = ([rows, cols]: [number, number]): FollowSize => ({ rows, cols });

  /** Every row of the screen, written at its place. */
  function drawn(picture: string[], { rows }: FollowSize): string {
    const lines = picture.flatMap((row) => (row === "▣" ? INPUT : [row]));
    expect(lines.length).toBeLessThanOrEqual(rows);
    return Array.from(
      { length: rows },
      (_, at) => `\x1b[${at + 1};1H\x1b[2K${lines[at] ?? ""}`,
    ).join("");
  }
  function written({ text, draw, draws }: Written, size: FollowSize): Uint8Array {
    // Each is long enough to be looked at by itself.
    const end = "\x1b[m".repeat((size.rows * ROW) / 3) + "\x1b[?25h";
    return Buffer.from(
      (text ?? "").replaceAll("\n", "\r\n").replaceAll("␛", "\x1b") +
        (draws ?? []).map((picture) => drawn(picture, size) + end).join("") +
        (draw ? drawn(draw, size) : ""),
    );
  }

  it.each(cases)("$name", async ({ size, seed, cli, steps, left, end }) => {
    let current = sizeOf(size);
    const rows = await follow(current, written(seed, current), cli);
    let now = 0;
    for (const step of steps) {
      now = step.at;
      const given = step.size ? await rows.resize((current = sizeOf(step.size)), now) : [];
      const bytes = written(step, current);
      given.push(...(bytes.length ? await rows.feed(bytes, now) : rows.wait(now)));
      if (bytes.length && !step.more) given.push(...rows.wait(now + PAUSE));
      expect(given, `at ${now}`).toEqual(step.gives);
    }
    expect(left === undefined ? rows.finish(now) : rows.finishWith(left, now)).toEqual(end);
  });
});

it("keeps a character that is read in two or three pieces", async () => {
  const rows = await follow({ rows: 5, cols: 40 }, Buffer.from("before\r\n"));
  for (const byte of Buffer.from("no … — ’ • 、 😀 é one is lost"))
    expect(await rows.feed(Buffer.of(byte), 0)).toEqual([]);
  expect(await rows.feed(Buffer.from("\r\n"), 0)).toEqual(["no … — ’ • 、 😀 é one is lost"]);
});

it.each([
  ["on the normal screen", "\x1b[H"],
  ["on the alternate one", "\x1b[?1049h\x1b[H"],
])("keeps a character that a resize comes in the middle of, %s", async (_, seed) => {
  const rows = await follow({ rows: 10, cols: 40 }, Buffer.from(seed));
  const text = Buffer.from("… goes on\r\n");
  expect(await rows.feed(text.subarray(0, 2), 0)).toEqual([]);
  await rows.resize({ rows: 12, cols: 40 }, 100);
  expect(await rows.feed(text.subarray(2), 100)).toEqual([]);
  expect(rows.wait(5_000)).toEqual(["… goes on"]);
});

describe("a long history", () => {
  const SIZE = { rows: 10, cols: 40 };
  const numbered = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => `row ${from + i}`);
  const lines = (rows: string[]) => Buffer.from(rows.map((row) => `${row}\r\n`).join(""));
  /** More than are kept. */
  const FULL = FOLLOW_SCROLLBACK + 5_000;

  it("gives each row once, however many are printed", async () => {
    const rows = await follow(SIZE, lines(["before"]));
    const all = numbered(0, 3 * FULL);
    expect(await rows.feed(lines(all.slice(0, 20)), 0)).toEqual(all.slice(0, 20));
    expect(await rows.feed(lines(all.slice(20)), 0)).toEqual(all.slice(20));
    // It is full by now, and stays so.
    expect(await rows.feed(Buffer.from("working 1\rworking 2"), 0)).toEqual([]);
    expect(await rows.feed(Buffer.from("\r\x1b[Kdone\r\n\r\n"), 0)).toEqual(["done", ""]);
    // Each byte can be a row.
    expect(await rows.feed(Buffer.alloc(60_000, "\n"), 0)).toHaveLength(60_000);
  });

  it("can be full from the start", async () => {
    const rows = await follow(SIZE, lines(Array<string>(FULL).fill("an old one")));
    expect(await rows.feed(lines(["a new one"]), 0)).toEqual(["a new one"]);
    expect(await rows.feed(lines(["another"]), 0)).toEqual(["another"]);
  });

  it("gives each row once that scrolls above a footer", async () => {
    const rows = await follow(SIZE, Buffer.from("\x1b[10;1Hfooter\x1b[1;8r\x1b[H"));
    const all = numbered(0, 2 * FULL);
    const given = await rows.feed(lines(all.slice(0, 500)), 0);
    given.push(...(await rows.feed(lines(all.slice(500)), 0)), ...rows.wait(PAUSE));
    // Seven are on the screen, where they can still change.
    expect(given).toEqual(all.slice(0, -7));
    expect(rows.wait(1_500)).toEqual(all.slice(-7));
  });

  it("loses no row of a program that draws, however many empty ones push it out", async () => {
    const rows = await follow(SIZE, Buffer.from("\x1b[H"));
    const empty = "\r" + "\n".repeat(7_000);
    const picture = `\x1b[?25l${numbered(0, 9).join(empty)}${empty}\x1b[?25h`;
    const given = await rows.feed(Buffer.from(picture), 0);
    expect(given).toEqual(numbered(0, 9).flatMap((row, i) => (i ? ["", row] : [row])));
  });

  it("shows a full screen as it is in the end", async () => {
    const rows = await follow(SIZE, lines(["before"]));
    const states = Array.from(
      { length: 400 },
      (_, i) => `\x1b[H${`state ${i}\x1b[K\r\n`.repeat(8)}`,
    );
    const text = `${"x\r\n".repeat(5_000)}\x1b[?1049h${states.join("")}`;
    expect(await rows.feed(Buffer.from(text), 0)).toEqual(Array<string>(5_000).fill("x"));
    expect(rows.wait(1_500)).toEqual(Array<string>(8).fill("state 399"));
    expect(await rows.feed(Buffer.from("\x1b[?1049l"), 2_000)).toEqual([]);
  });

  it("does not give a row again that is written again after it was cleared", async () => {
    // The first of those that are known can be one that is there often.
    const old = numbered(0, 500).flatMap((row) => [row, "done"]);
    const rows = await follow(SIZE, lines(old));
    const clear = "\x1b[2J\x1b[3J\x1b[H";
    const again = Buffer.concat([Buffer.from(clear), lines([...old, "new 1", "new 2"])]);
    expect(await rows.feed(again, 0)).toEqual([]);
    expect(rows.wait(1_500)).toEqual(["new 1", "new 2"]);
    // For good: what comes later is new.
    expect(await rows.feed(Buffer.from(clear), 2_000)).toEqual([]);
    expect(rows.wait(4_000)).toEqual([]);
    expect(await rows.feed(lines(["row 0", "after"]), 5_000)).toEqual([]);
    expect(rows.wait(6_500)).toEqual(["row 0", "after"]);
  });

  it("gives all that comes after it was cleared", async () => {
    const rows = await follow(SIZE, lines(numbered(0, 1_000)));
    const next = [Buffer.from("\x1b[2J\x1b[3J\x1b[H"), lines(numbered(2_000, 40))];
    expect(await rows.feed(Buffer.concat(next), 0)).toEqual([]);
    // Now it is clear that the old ones do not come back.
    expect(rows.wait(500)).toEqual(numbered(2_000, 31));
    expect(rows.wait(1_500)).toEqual(numbered(2_031, 9));
  });

  it("does not give a long one again either", async () => {
    const old = numbered(0, 18_000);
    const rows = await follow(SIZE, lines(old));
    const again = [Buffer.from("\x1b[2J\x1b[3J\x1b[H"), lines([...old, "new"])];
    expect(await rows.feed(Buffer.concat(again), 0)).toEqual([]);
    expect(rows.wait(1_500)).toEqual(["new"]);
  });

  it("does not give one again that is longer than what it knows of it", async () => {
    const rows = await follow(SIZE, Buffer.from("\x1b[H"));
    const all = numbered(0, 3_000);
    expect([...(await rows.feed(lines(all), 0)), ...rows.wait(1_500)]).toEqual(all);
    const again = [Buffer.from("\x1b[2J\x1b[3J\x1b[H"), lines([...all, "new"])];
    expect(await rows.feed(Buffer.concat(again), 2_000)).toEqual([]);
    expect(rows.wait(3_500)).toEqual(["new"]);
  });

  it("knows the last 2,000 rows below a title that stays", async () => {
    const page = (from: number) => {
      const rows = ["title", ...numbered(from, 8)].map((row) => `${row}\x1b[K\r\n`);
      return Buffer.from(`\x1b[?25l\x1b[H${rows.join("")}\x1b[?25h`);
    };
    const rows = await follow(SIZE, Buffer.from("\x1b[H"));
    // It begins with two rows: nothing is above them.
    const given = await rows.feed(Buffer.from("\x1b[?25l\x1b[Htitle\r\nrow 0\r\n\x1b[?25h"), 0);
    given.push(...rows.wait(1_500));
    let now = 0;
    const shown = async (from: number) => {
      now += 5_000;
      return [...(await rows.feed(page(from), now)), ...rows.wait(now + 1_500)];
    };
    for (let i = 0; i < 300; i++) given.push(...(await shown(8 * i)));
    expect(given).toEqual(["title", ...numbered(0, 2_400)]);
    // Somebody has looked back very far: as far as it knows, a bit farther, and far beyond.
    expect(await shown(480)).toEqual([]);
    expect(await shown(396)).toEqual([]);
    expect(await shown(0)).toEqual(numbered(0, 8));
  });

  it("is not lost behind another screen", async () => {
    const rows = await follow(SIZE, lines(numbered(0, FULL)));
    const pager = Buffer.from("typed\x1b[?1049h\x1b[Hpage 1");
    expect(await rows.feed(pager, 0)).toEqual(["typed"]);
    const back = Buffer.concat([Buffer.from("\x1b[?1049l\r\n"), lines(numbered(FULL, 20))]);
    const given = [...(await rows.feed(back, 1_000)), ...rows.wait(1_000 + PAUSE)];
    expect(given).toEqual(["page 1", ...numbered(FULL, 11)]);
    expect(rows.wait(2_500)).toEqual(numbered(FULL + 11, 9));
  });
});
