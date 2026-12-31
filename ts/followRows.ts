/**
 * What is new on an agent's terminal, as rows of text: for `ay tail -f` into a
 * pipe and `--until`. (rs/src/cli_read/rows.rs)
 *
 * A program that prints moves its cursor down, and a row is complete once the
 * cursor has left it. One that draws, on a whole screen or above an input box,
 * writes wherever something changes. Its rows are told apart by their text: each
 * picture is compared with the rows known so far, and what is not among them is
 * new, once it has stood still or is pushed off the screen. What is where it was
 * is the same row, from the top down: a text can be there many times.
 *
 * tests/fixtures/follow.json has examples for both languages.
 */

import { type Cursor, findInputBox, type InputBox } from "./inputBox.ts";

/** For so long a row stands still, in ms. A clock or a spinner does not. */
const STILL = 1_500;
/** What was erased is often drawn again. Until nothing more comes for so long, */
const QUIET = 500;
/** or at most for so long, the rows from before are waited for. */
const AGAIN = 3_000;
/** A picture is not looked at while it is drawn, but for so long at most. */
const DRAWING = 1_000;
/** Where nothing says that it is complete, it is when nothing more has come for so long, */
export const PAUSE = 30;
/** or for so long at most. */
const LONGEST = 200;
/** A row that was there for so long, or away, was not so in a picture half drawn. */
const SEEN = 200;
/** If so few rows at the top are where they were, that can be by chance. */
const TITLE = 3;
/** A picture is full if no more rows than this are empty at its top and its end, */
const MARGIN = 2;
/** and above an input box, where what the agent is doing comes and goes. */
const ABOVE_BOX = 4;
/** From so many characters on a text is looked for in another. */
const LONG = 20;
/** Fewer bytes than this for each row do not push one off the screen. */
export const ROW = 10;
/** How many rows are known at most, and with how many at a time they are compared. */
const KNOWN = 2_000;
const COMPARED = 4_000;

/** Rows that a followed terminal keeps above its screen, at most. */
export const FOLLOW_SCROLLBACK = 20_000;
/**
 * Bytes to draw at a time, at most: each can be a row, and none may be pushed out
 * before it was looked at.
 */
const PIECE = 16 * 1024;
/** With less room than this it is time to look. */
const ROOM = 1_024;

const ESC = "\x1b";
/**
 * What brings the cursor back up, changes rows above it or shows the other
 * screen: more than printing.
 */
const MOVES = new RegExp(
  `${ESC}(?:\\[[0-9;]*[AFHSTdfru]|[8Mc]|\\[\\??[0-9;]*[123][0-9;]*J` +
    `|\\[\\?(?:[0-9]+;)*(?:47|1047|1049)(?:;[0-9]+)*h)`,
  "g",
);
/** What empties the screen, and what empties the rows above it. */
const ERASES = new RegExp(
  `${ESC}(?:\\[[23]J|c|\\[(?:1;1)?H${ESC}\\[0?J|\\[\\?(?:[0-9]+;)*(?:47|1047|1049)h)`,
  "g",
);
const ERASES_ABOVE = new RegExp(`${ESC}(?:\\[3J|c)`, "g");
/** A picture begins where the cursor is hidden and ends where it is shown. */
const DRAWS = new RegExp(`${ESC}\\[\\?(?:2026h|2026l|25h|25l)`, "g");
const endsPicture = (mark: string) => mark.endsWith("[?25h") || mark.endsWith("[?2026l");
/** What hides the cursor, and what shows it again. */
const HIDES = new RegExp(`${ESC}(?:\\[\\?25[hl]|c)`, "g");
/** Where one ends, and where the program goes to the other screen (`h`) or back. */
const ENDS = new RegExp(
  `${ESC}\\[\\?(?:2026l|25h|(?:[0-9]+;)*(?:47|1047|1049)(?:;[0-9]+)*([hl]))`,
  "g",
);

/** One character for each byte: the sequences above are ASCII. */
const latin1 = (bytes: Uint8Array) =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");

/** How many bytes there are up to a character at the end that is not complete. */
function whole(bytes: Uint8Array): number {
  const begin = bytes.findLastIndex((byte) => byte < 0x80 || byte >= 0xc0);
  const first = bytes[begin] ?? 0;
  const length = first < 0xc0 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
  return begin + length > bytes.length ? begin : bytes.length;
}

/** What of it `find` finds first, looking at a part at a time. */
function inParts<T>(log: Uint8Array, find: (part: string) => T | undefined): T | undefined {
  const step = 1 << 20;
  for (let at = 0; at < log.length; at += step) {
    const found = find(latin1(log.subarray(at, at + step + 64)));
    if (found !== undefined) return found;
  }
  return undefined;
}
/** Whether `log` does more than print. */
const draws = (log: Uint8Array) =>
  inParts(log, (part) => part.search(MOVES) >= 0 || undefined) ?? false;
/** Whether the cursor is hidden after these. */
const hides = (marks: readonly string[], before: boolean) =>
  marks.length ? marks.at(-1)!.endsWith("l") : before;
function endsHidden(log: Uint8Array): boolean {
  let isHidden = false;
  inParts(log, (part) => {
    isHidden = hides(part.match(HIDES) ?? [], isHidden);
    return undefined;
  });
  return isHidden;
}

interface Marker {
  /** Where its row is now; -1 when it was pushed out. */
  line: number;
  dispose(): void;
}

/** One of the terminal's two screens. */
interface Screen {
  type: "normal" | "alternate";
  /** Rows above it. */
  baseY: number;
  cursorX: number;
  cursorY: number;
  getLine(
    at: number,
  ): { translateToString(trim: boolean, from?: number, end?: number): string } | undefined;
}

/** What this needs of an @xterm/headless terminal. */
export interface FollowTerminal {
  rows: number;
  write(data: Uint8Array, done: () => void): void;
  registerMarker(cursorYOffset: number): Marker | undefined;
  buffer: { active: Screen; normal: Screen };
}

export interface FollowSize {
  rows: number;
  cols: number;
}

/** When a picture is looked at, and what of it is not in its rows. */
interface Look {
  now: number;
  /** It has been the same since then. */
  drawn: number;
  /** Where the screen was at the last look, or is, if it was erased: its first row. */
  from: number;
  /** Rows can have been pushed off: it goes on to the end of the screen. */
  isFull: boolean;
  /** The program says that it is complete. */
  isMarked: boolean;
  /** There is an input box, which comes last. */
  hasBox: boolean;
  /** What was there was erased, and this was written then, */
  isAgain: boolean;
  /** perhaps in rows of another length. */
  isResized: boolean;
  /** No more of it is waited for. */
  isOver: boolean;
  /** It is the last one. */
  ends: boolean;
}

/** A row with text in it now. */
interface Row {
  at: number;
  text: string;
  /** What it is compared by: the dot before what an agent does blinks. */
  key: string;
  /** There is an empty one above it. */
  gap: boolean;
  /** Its row on the screen. `null`: it is above, where nothing changes it. */
  shown: number | null;
  /** The cursor is in it: more of it can be written. */
  isOpen: boolean;
}

/** One that was seen, in the order in which they stand, as in the last picture with it. */
interface Known extends Omit<Row, "at"> {
  /** When it was seen first, if it was not printed yet. */
  since: number | null;
  /** It went by itself, and is known only until then: the picture can be half drawn. */
  until?: number;
}

/** Those with text. The screen begins at `above`, and the cursor is in the row `open`. */
function rowsOf(
  texts: readonly string[],
  from: number,
  above: number,
  open: number | null = null,
): Row[] {
  const rows: Row[] = [];
  let gap = false;
  texts.forEach((text, i) => {
    const at = from + i;
    const key = text.replace(/^(\s*)[●⏺•◦○](?= )/u, "$1 ");
    const shown = at < above ? null : at - above;
    if (text) rows.push({ at, text, key, gap, shown, isOpen: at === open });
    gap = !text;
  });
  return rows;
}

/** Their texts one after the other, without the blanks: a row can end anywhere. */
const joined = (rows: readonly Pick<Row, "key">[]) =>
  rows.map(({ key }) => key.replace(/\s+/gu, "")).join("");
const isLong = (text: string) => [...text].length >= LONG;

const isShown = (row: Known) => row.shown !== null;
const isStill = (row: Known, now: number) =>
  row.since !== null && now >= row.since + STILL && !row.isOpen;

/** Prints it, if it was not. */
function give(row: Known, given: string[]): void {
  if (row.since === null) return;
  row.since = null;
  if (row.gap) given.push("");
  given.push(row.text);
}

/** How the rows below the title have moved down, as they do when somebody looks back. */
interface Moved {
  /** So many of them have, */
  count: number;
  /** and most of those so far. */
  by: number;
  /** The first one that did, or -1. */
  first: number;
  /** So many above that one have not moved down. */
  still: number;
  /** Where there are rows below the last of them, which do not move with them. */
  fixed: ReadonlySet<number | null>;
}

/**
 * Whether `gone` are only out of view: they take no more room than the others have moved
 * down. Where some of them were can be a row that does not move: a spinner, a list, or a
 * line that says how to get back. Others went by themselves: a question that has its
 * answer now.
 */
function isAway(gone: readonly Known[], { by, fixed }: Moved): boolean {
  const rows = gone.filter((row) => isShown(row) && !fixed.has(row.shown));
  const height = rows.length && rows.at(-1)!.shown! - rows[0]!.shown! + 1;
  return by > 0 && by >= height;
}

/** For each row which of the known it is, or -1. */
type Places = number[];

/** One of the two screens of a program that draws. */
class Drawn {
  known: Known[] = [];
  /** There were rows before the first look here. What is written again can begin with them. */
  hasOlder = false;
  /** Some of them can be above the screen, and come back when somebody looks back. */
  hasAbove = false;
  /** The last picture went on to the end of the screen. */
  wasFull = false;
  /** The first row of the next picture, counted from the oldest one there is. */
  base = 0;
  /** When it was erased, until it is seen what was drawn then. */
  erased: number | null = null;
  /** Its rows have another length since then. */
  resized = false;
  /** So many rows at the top have stayed when those below moved: a title. */
  private titled = 0;

  /** Which of the known rows from `passed` on each of `rows` is, of those that count. */
  places(rows: readonly Row[], passed = 0): Places {
    const leftOut = Math.max(0, rows.length - COMPARED);
    const places = placesOf(rows.slice(leftOut), this.known.slice(passed));
    return [
      ...Array<number>(leftOut).fill(-1),
      ...places.map((place) => (place < 0 ? place : place + passed)),
    ];
  }

  /** The places of the rows that are where they were, from the top down. */
  private stay(rows: readonly Row[], from: number): Places {
    const places: Places = [];
    const first = this.known.findIndex(isShown);
    for (let at = first; first >= 0 && at < this.known.length; at++) {
      const { key, shown } = this.known[at]!;
      const row = rows[places.length];
      if (shown === null) continue;
      if (!row || row.key !== key || row.at - from !== shown) break;
      places.push(at);
    }
    return places;
  }

  /** How `rows` have moved down that were on the screen, of the known ones from `from` on. */
  private moved(rows: readonly Row[], places: Places, from: number): Moved {
    // How far each is down from where it was.
    const moves = rows.map(({ shown }, at) => {
      const before = this.known[places[at]!]?.shown ?? null;
      return before === null || shown === null ? null : shown - before;
    });
    const isDown = (move: number | null) => move !== null && move > 0;
    const down = moves.filter(isDown).sort((a, b) => a! - b!);
    // Who looks back by a page sees none of them any more, but some from above them all.
    const top = this.known.findIndex((row, at) => at >= from && isShown(row));
    const isAbove = places.some((place) => place >= 0 && place < top);
    const isPage = down.length === 0 && isAbove && this.isFilled(from);
    const by = isPage ? Infinity : (down[down.length >> 1] ?? 0);
    // Rows of a title that was there before can have moved as well, and others from above
    // are below them. More than a few rows are no title: they only stayed once.
    const begin = top + (from === 0 && this.titled <= TITLE ? this.titled : 0);
    const first = moves.findIndex((move, at) => isDown(move) && places[at]! >= begin);
    const below = rows.slice(moves.findLastIndex(isDown) + 1);
    return {
      count: down.length,
      by,
      first,
      still: moves.slice(0, Math.max(0, first)).filter((move) => move !== null && move <= 0).length,
      fixed: new Set(below.map(({ shown }) => shown)),
    };
  }

  /**
   * Whether there was no room above those that are known from `from` on. Where there was
   * some, others neither push them off nor come in from above.
   */
  private isFilled(from: number): boolean {
    const top = this.known.slice(from).find(isShown)?.shown ?? 0;
    return top - (this.known[from - 1]?.shown ?? -1) <= 1 + MARGIN;
  }

  /** Whether so many rows at the top are a title, and not there by chance. */
  private isTitle(title: number): boolean {
    return title <= TITLE || title === this.titled;
  }

  /** How many of the last `most` rows that `count` there are, and are in `places`. */
  private back(
    places: Places,
    most: number,
    count: (row: Known, at: number) => boolean,
  ): { all: number; found: number } {
    const there = new Set(places);
    const known = this.known.flatMap((row, at) => (count(row, at) ? [there.has(at)] : []));
    const last = known.slice(-most);
    return { all: last.length, found: last.filter((isThere) => isThere).length };
  }

  /**
   * Whether nothing of the last picture is left, and a few rows only look like some
   * above it: when somebody looks back, most of them are known. Those from `passed` on
   * were compared.
   */
  private isOther(places: Places, passed: number): boolean {
    const found = places.filter((place) => place >= 0);
    // Above all that is known can be older ones.
    const older = this.hasAbove ? Math.max(0, places.indexOf(passed)) : 0;
    const last = this.known.findLastIndex(isShown);
    if (found.length * 2 > places.length - older) return false;
    return !found.some((place) => isShown(this.known[place]!) || (last >= 0 && place > last));
  }

  /**
   * Whether rows can come back from above: only where more are than fit on the screen, or
   * did, before a question had its answer.
   */
  private canComeBack(look: Look): boolean {
    return look.isFull || this.wasFull;
  }

  /**
   * With how many from above `rows` begin, which are below the title: somebody looks back,
   * on a full screen, or all of it is written again. New ones come in there above a footer,
   * too. Those known from `passed` on were compared.
   */
  private older(
    rows: readonly Row[],
    places: Places,
    title: number,
    passed: number,
    look: Look,
  ): number {
    const known = places.findIndex((place) => place >= 0);
    if (known < 0) return 0;
    if (look.isAgain && title === 0) return known;
    if (!this.canComeBack(look) || !this.isTitle(title)) return 0;
    const moved = this.moved(rows, places, passed);
    // A title that was there before is known as well, and is above those that have moved.
    // Where the first row is another one, a few below it can be part of the title.
    const isAbove = moved.still <= (title ? 0 : TITLE);
    const first = moved.first >= 0 && isAbove ? moved.first : known;
    // More have moved down than have stayed. Where the first one had another above it, some
    // have to be gone as well.
    const isNext = places[known] === passed;
    if (isNext && moved.count > Math.max(2, title) && this.isFilled(passed)) return first;

    // About as many are gone at the end, or away, as have come above.
    const there = new Set(places);
    const gone = this.known.filter((row, at) => at > places[first]! && !there.has(at));
    const added = rows.filter(
      ({ shown }, at) => at > first && places[at]! < 0 && !moved.fixed.has(shown),
    );
    return isAway(gone, moved) && (gone.length - added.length) * 2 >= first ? first : 0;
  }

  /**
   * The places of `rows`: `title` of them are where they were, and the others are told
   * by their text. Those of the first `older` that are not known are not new either. `asked`:
   * the places of all rows, if they were asked for already.
   */
  private compared(
    rows: readonly Row[],
    look: Look,
    asked?: Places,
  ): { title: number; places: Places; older: number } {
    const shown = this.known.findIndex(isShown);
    const from = this.canComeBack(look) || look.isAgain ? 0 : shown < 0 ? this.known.length : shown;
    const { title, places, passed } = this.placed(rows, look, from, asked);
    const older = this.older(rows.slice(title), places.slice(title), title, passed, look);
    if (older && title && places[0]! > 0) {
      // The title is above all of them, also above those that are out of view.
      const above = this.known.splice(0, passed);
      const hidden = above.filter((row) => !isShown(row));
      this.known.unshift(...above.filter(isShown), ...hidden);
      return this.compared(rows, look);
    }
    // Where nobody missed any, those that are not known are new.
    const canBeOld = look.isAgain && title === 0 ? this.hasOlder : this.hasAbove;
    return { title, places, older: title + (canBeOld ? older : 0) };
  }

  /** The same, with the known row up to which the title goes, or `from`. */
  private placed(
    rows: readonly Row[],
    look: Look,
    from: number,
    asked?: Places,
  ): { title: number; places: Places; passed: number } {
    const stay = this.stay(rows, look.from);
    // Those next to a title can look the same by chance.
    if (this.titled) stay.splice(this.titled);

    const title = stay.length;
    const passed = title ? stay.at(-1)! + 1 : from;
    const below = (title === 0 && asked) || this.places(rows.slice(title), passed);
    if (this.isOther(below, passed)) below.fill(-1);
    const next = this.known[below[0] ?? -1];
    if (title && next && isShown(next)) {
      // Rows have stayed above others that moved. They are a title, if only whole rows are
      // gone between them.
      const gone = this.known.slice(passed, below[0]).filter(isShown);
      if (gone.every(({ since }) => since === null || look.now >= since + SEEN))
        this.titled = title;
    }
    return { title, places: [...stay, ...below], passed };
  }

  /** What is new and complete in a picture. `null`: more of what was erased may come. */
  look(rows: readonly Row[], look: Look): string[] | null {
    const given: string[] = [];
    this.known = this.known.filter(({ until = Infinity }) => look.now < until);
    let asked: Places | undefined;
    if (look.isAgain) {
      const places = (asked = this.places(rows));
      const shown = this.back(places, KNOWN, isShown);
      // One of the last ones can be a spinner.
      const last = this.back(places, 3, () => true);
      // With an input box all is there. The last ones can be gone then: a question that
      // has its answer.
      const end = places.findLast((place) => place >= 0) ?? -1;
      const above = this.back(places, KNOWN, (row, at) => isShown(row) && at <= end);
      const isBack =
        last.all === 0 || last.found * 2 > last.all || (look.hasBox && above.found * 2 > above.all);
      if (!isBack && !look.isOver) return null;
      const goesOn = places.includes(this.known.findLastIndex(isShown));
      if (!isBack && !look.isResized && !goesOn && shown.found * 3 < shown.all) {
        // There is something else now, and all of it is new.
        const there = new Set(places);
        this.known.forEach((row, at) => there.has(at) || give(row, given));
        this.known = [];
        this.hasOlder = this.hasAbove = false;
        asked = undefined;
      }
      this.erased = null;
      this.resized = false;
    }

    const { title, places, older } = this.compared(rows, look, asked);
    // Nothing of a whole page is known: others can be above it that nobody saw.
    const isUnknown = places.length > TITLE && places.every((place) => place < 0);
    if (look.isFull && !look.isAgain && isUnknown) this.hasAbove = true;
    let isOld = (at: number) => at < older;
    let isThere = (_row: Known) => false;
    if (look.isResized) {
      // What was printed is not new in rows of another length, and what was not is still
      // there in them. The end of a row can be one by itself now.
      const before = joined(this.known.filter((row) => row.since === null));
      const all = joined(rows);
      isOld = (at) => {
        let text = joined([rows[at]!]);
        if (at > 0 && !isLong(text)) text = joined([rows[at - 1]!]) + text;
        return at < older || (isLong(text) && before.includes(text));
      };
      isThere = (row) => all.includes(joined([row]));
    }
    given.push(...this.merge(rows, places, { isOld, isThere, title }, look));
    this.wasFull = look.isFull;
    return given;
  }

  /**
   * Puts what is known and the picture in one order, and gives what is new and
   * complete. `isOld`: a row is none of the known, but not new either. `isThere`: one
   * that is gone is part of others now. The first `title` rows are where they were.
   * Only those can be pushed off that come next.
   */
  merge(
    rows: readonly Row[],
    places: Places,
    {
      isOld = () => false,
      isThere = () => false,
      title = 0,
    }: {
      isOld?: (at: number) => boolean;
      isThere?: (row: Known) => boolean;
      title?: number;
    },
    look: Look,
  ): string[] {
    const first = places.findIndex((place, at) => at >= title && place >= 0);
    const below = title ? places[title - 1]! : -1;
    const moved = this.moved(rows.slice(title), places.slice(title), below + 1);
    if (look.isResized) moved.by = 0;

    // So many below the title are not gone by themselves: others have pushed them off.
    // Where there was room, as many others are there now.
    const isFilled = this.isFilled(below + 1);
    const isPage = (gone: readonly Known[]) => {
      const { length } = gone.filter(isShown);
      const isMuch = isFilled || added.length * 2 >= length;
      return look.isFull && this.isTitle(title) && length > TITLE && isMuch;
    };

    const until = look.now + (look.hasBox ? 0 : SEEN);
    const order = new Order(look, isThere);
    // Those below others that stay can also have been in the way of a picture half drawn.
    const isSure = title === 0 || title === this.titled;
    const least = isSure || look.isMarked ? 0 : SEEN;
    let passed = 0;
    /** The rows since the last known one. */
    let added: Known[] = [];
    rows.forEach((row, at) => {
      const place = places[at]!;
      if (place < 0) {
        added.push({ ...row, since: isOld(at) ? null : look.drawn });
        return;
      }
      const known = this.known[place]!;
      const gone = this.known.slice(passed, place);
      // It has moved up, over those that are not there any more.
      const isUp = at === first && (known.shown === null || row.at - look.from < known.shown);
      const isPushed = at === first && !isUp && isPage(gone);
      // Another header took the place of the last one, and not of one that was pushed off.
      const headers = isUp ? Math.max(0, Math.min(first, this.titled) - title) : 0;
      if (isAway(gone, moved)) order.hide(gone);
      else if (isPushed) order.unseen(gone, 0, 0);
      else order.unseen(gone, added.length - headers, isUp ? least : Infinity);
      for (const one of added) order.seen(one);
      added = [];
      passed = place + 1;
      // With its dot.
      if (row.text.trimStart().length > known.text.trimStart().length) known.text = row.text;
      // One that was away begins anew.
      if (known.shown === null && known.since !== null) known.since = look.drawn;
      known.until = undefined;
      known.shown = row.shown;
      known.isOpen = row.isOpen;
      order.seen(known);
    });
    let rest = this.known.slice(passed);
    if (first < 0 && (title === 0 || isPage(rest))) {
      if (isPage(rest)) order.unseen(rest, 0, 0);
      // An agent can draw only its input box again when the terminal has another size.
      else if (look.isResized) order.unseen(rest, added.length, 0);
      else order.unseen(rest, 0, Infinity);
      rest = [];
    }
    for (const one of added) order.seen(one);
    if (!isAway(rest, moved)) for (const row of rest.filter(isShown)) row.until = until;
    order.hide(rest);

    const { merged, given } = order;
    let extra = merged.length - KNOWN;
    if (extra > 0) this.hasOlder = this.hasAbove = true;
    // The oldest out of view are left out. They can be below a title.
    this.known = merged.filter((row) => isShown(row) || extra-- <= 0);
    return given;
  }

  /** What is on the other screen is not new on this one. */
  knows(other: readonly Known[]): void {
    this.known.unshift(...other.map((row) => ({ ...row, since: null, shown: null })));
    if (other.length) this.hasOlder = this.hasAbove = true;
  }
}

/** The known rows and those of a picture in one order, and what is given of them. */
class Order {
  readonly merged: Known[] = [];
  readonly given: string[] = [];

  constructor(
    private readonly look: Look,
    private readonly isThere: (row: Known) => boolean,
  ) {}

  /** A row of the picture. */
  seen(row: Known): void {
    const { now, ends } = this.look;
    if (!isShown(row) || ends || isStill(row, now)) give(row, this.given);
    this.merged.push(row);
  }

  /** Known rows that may be in a later picture again. */
  hide(rows: readonly Known[]): void {
    this.merged.push(...rows.map((row) => ({ ...row, shown: null })));
  }

  /**
   * Known rows that are not in the picture, where it has `added` others: each took
   * the place of one, and the rest is above. Complete are those that were there for
   * `least` ms.
   */
  unseen(rows: readonly Known[], added: number, least: number): void {
    let above = rows.filter(isShown).length - added;
    for (const row of rows) {
      if (isShown(row)) {
        if (above-- <= 0) continue;
        if (row.since !== null && (this.look.now < row.since + least || this.isThere(row)))
          continue;
        give(row, this.given);
        row.shown = null;
      }
      this.merged.push(row);
    }
  }
}

/** A step past one of the picture, or past both, which are the same. Else past a known one. */
const PAST_ROW = 1;
const SAME = 2;
/** Past both if the two before them are the same, too. */
const GOES_ON = 4;

/**
 * Which of the `known` rows each of `rows` is: as many as can be in the same order.
 * Where there is a choice, those that follow each other in both, and then the first of
 * `rows` and the last of `known`. One of the last picture, or below it, with a text of
 * its own counts more than all from above: those come back above it, and what is below
 * it only looks like them.
 */
function placesOf(rows: readonly Row[], known: readonly Known[]): number[] {
  const numbers = new Map<string, number>();
  const number = ({ key }: { key: string }) => {
    let number = numbers.get(key);
    if (number === undefined) numbers.set(key, (number = numbers.size));
    return number;
  };
  const knownText = known.map(number);
  const text = rows.map(number);

  const times = Array<number>(numbers.size).fill(0);
  for (const number of knownText) times[number]!++;
  const lastShown = known.findLastIndex(isShown);

  // What those count that are the same from there on, and if the two before are, too.
  const width = text.length + 1;
  const steps = new Uint8Array(known.length * width);
  let [count, countOn] = [new Float64Array(width), new Float64Array(width)];
  let [below, belowOn] = [new Float64Array(width), new Float64Array(width)];
  for (let i = known.length - 1; i >= 0; i--) {
    [count, below, countOn, belowOn] = [below, count, belowOn, countOn];
    const isNear = isShown(known[i]!) || i > lastShown;
    const counts = (isNear && times[knownText[i]!] === 1 ? 2 * COMPARED : 1) * width;
    for (let j = text.length - 1; j >= 0; j--) {
      const isSame = knownText[i] === text[j];
      const same = isSame ? belowOn[j + 1]! + counts : 0;
      const most = Math.max(below[j]!, same, count[j + 1]!);
      const isOn = isSame && same + 1 >= most;
      count[j] = most;
      countOn[j] = isOn ? same + 1 : most;
      const step = most === below[j] ? 0 : most === same ? SAME : PAST_ROW;
      steps[i * width + j] = isOn ? step | GOES_ON : step;
    }
  }
  const places = Array<number>(text.length).fill(-1);
  let goesOn = false;
  for (let i = 0, j = 0; i < known.length && j < text.length;) {
    const step = steps[i * width + j]!;
    goesOn = (step & (goesOn ? SAME | GOES_ON : SAME)) !== 0;
    if (goesOn) places[j++] = i++;
    else if (step & PAST_ROW) j++;
    else i++;
  }
  return places;
}

/** The new rows of a terminal that a log is drawn on, each once. */
export class FollowRows {
  /** The first row that was not printed. */
  private next: number;
  /** The same of a program that draws. */
  private drawn: { normal: Drawn; alternate: Drawn } | null = null;
  /** The last row above the screen when this was asked last, and where it was then. */
  private above?: { marker: Marker; line: number };
  /** When something was written last. */
  private fed = 0;
  /** The end of it, where a sequence can have begun. */
  private end = "";
  /** Since when a picture is drawn. */
  private drawing: number | null = null;
  /** How many bytes were drawn since the last look, */
  private unseen = 0;
  /** and when the first of them came. */
  private drawnFirst: number | null = null;
  /** The cursor is not shown. */
  private isHidden: boolean;
  /** A character that is not complete yet: xterm.js loses many that come in pieces. */
  private begun: Uint8Array = Buffer.alloc(0);

  /** `log` is on `term`. Everything up to the cursor there was printed, or is as old. */
  constructor(
    private term: FollowTerminal,
    private cli: string,
    log: Uint8Array,
    private newTerminal: (size: FollowSize) => FollowTerminal,
  ) {
    this.takeLost();
    this.next = this.cursorRow;
    this.isHidden = endsHidden(log);
    if (draws(log)) this.startDrawing(null);
  }

  /** Draws what is new, and gives the rows that are complete now. */
  async feed(bytes: Uint8Array, now: number): Promise<string[]> {
    // What is read at once can be many pictures.
    const given: string[] = [];
    const least = Math.max(this.term.rows * ROW, bytes.length >> 7);
    let from = 0;
    const upTo = async (end: number, isWhole: boolean) => {
      const part = bytes.subarray(from, Math.max(from, end));
      if (part.length) given.push(...(await this.feedPicture(part, now, isWhole)));
      from = end;
    };
    let isAlternate = this.term.buffer.active.type === "alternate";
    // One of these can come in two pieces.
    const all = this.end + latin1(bytes);
    const marks = [...all.matchAll(ENDS)].flatMap(({ 0: mark, 1: screen, index }) => {
      const at = index - this.end.length;
      const end = at + mark.length;
      return end > 0 ? [{ index: Math.max(0, at), end, screen }] : [];
    });
    for (const [i, { index, end, screen }] of marks.entries()) {
      if (screen && (screen === "h") !== isAlternate) {
        isAlternate = !isAlternate;
        await upTo(index, false);
        // What is on the screen that it leaves is all there will be.
        if (!this.drawn) this.startDrawing(now);
        given.push(...this.look(now, true));
        const { normal, alternate } = this.drawn!;
        if (isAlternate) alternate.knows(normal.known);
        await upTo(end, false);
      } else if (!screen) {
        // Before the next one can push a row off. It can end in the next read.
        const next = marks[i + 1];
        if (!next || this.unseen + next.end - from >= least) await upTo(end, true);
      }
    }
    await upTo(bytes.length, false);
    return given;
  }

  /** Draws a part of it, and looks at the picture if that is whole then. */
  private async feedPicture(bytes: Uint8Array, now: number, isWhole: boolean): Promise<string[]> {
    const given: string[] = [];
    for (let at = 0; at < bytes.length;) {
      const piece = bytes.subarray(at, at + Math.max(1, this.room));
      given.push(...(await this.draw(piece, now)));
      at += piece.length;
      const isMarked = isWhole && at >= bytes.length;
      if (this.drawn && (isMarked || this.room < ROOM))
        given.push(...this.look(now, false, isMarked));
    }
    return given;
  }

  /** How many rows can come before one that was not looked at is pushed out. */
  private get room(): number {
    const { type, baseY } = this.term.buffer.active;
    if (!this.drawn || type === "alternate") return PIECE;
    const unseen = Math.max(0, baseY + this.lost - this.drawn.normal.base);
    return Math.min(PIECE, Math.max(0, FOLLOW_SCROLLBACK - unseen));
  }

  /** Draws it, and gives the rows of a program that only printed until then. */
  private async draw(bytes: Uint8Array, now: number): Promise<string[]> {
    // A sequence can come in two pieces.
    const begun = this.end.length;
    const all = this.end + latin1(bytes);
    this.end = all.slice(-16);
    this.fed = now;
    this.unseen += bytes.length;
    this.drawnFirst ??= now;
    const isNew = (found: RegExpMatchArray) => found.index! + found[0].length > begun;
    const find = (what: RegExp) => [...all.matchAll(what)].filter(isNew);
    const marks = find(HIDES).map(([mark]) => mark);
    this.isHidden = hides(marks, this.isHidden);

    const given: string[] = [];
    let rest = bytes;
    if (!this.drawn) {
      const [first] = find(MOVES);
      const at = first ? Math.max(0, first.index! - begun) : bytes.length;
      given.push(...(await this.printed(bytes.subarray(0, at))));
      if (!first) return given;
      this.startDrawing(now);
      rest = bytes.subarray(at);
    }
    for (const [mark] of find(DRAWS))
      this.drawing = endsPicture(mark) ? null : (this.drawing ?? now);
    await this.write(rest);
    const side = this.side!;
    if (find(ERASES).length) side.erased ??= now;
    if (find(ERASES_ABOVE).length && side === this.drawn!.normal) {
      this.takeLost();
      side.base = 0;
    }
    return given;
  }

  /** The rows that are complete because time has passed. */
  wait(now: number): string[] {
    const { side } = this;
    if (!side) return [];
    const isDue =
      (this.drawnFirst !== null && (now >= this.fed + PAUSE || now >= this.drawnFirst + LONGEST)) ||
      (side.erased === null
        ? side.known.some((row) => isShown(row) && isStill(row, now))
        : this.isOver(now));
    return isDue ? this.look(now, false) : [];
  }

  /** What is on the screen and was not printed yet, though it is not complete. */
  finish(now: number): string[] {
    if (this.drawn) return this.look(now, true);
    const row = this.row(this.cursorRow);
    return row ? [row] : [];
  }

  /**
   * The same of `text`, all that was left of the terminal in the end. `null`:
   * nothing in it is known.
   */
  finishWith(text: string, now: number): string[] | null {
    if (!this.drawn) this.startDrawing(now);
    const lines = text.split("\n").map((line) => line.trimEnd());
    const rows = rowsOf(this.own(lines, null).own, 0, Infinity);
    const side = this.side!;
    const places = side.places(rows);
    const last = places.findLastIndex((place) => place >= 0);
    if (last < 0) return null;
    // Everything is there, and nothing pushed off.
    const look: Look = {
      now,
      drawn: now,
      from: -Infinity,
      isFull: false,
      isMarked: false,
      hasBox: false,
      isAgain: false,
      isResized: false,
      isOver: true,
      ends: true,
    };
    return side.merge(rows, places, { isOld: (at) => at < last }, look);
  }

  /** The terminal has another size, and a program that draws does all of it again. */
  async resize(size: FollowSize, now: number): Promise<string[]> {
    const { type, cursorX } = this.term.buffer.active;
    if (!this.drawn) {
      // One that prints goes on where it is.
      const row = this.term.buffer.active.getLine(this.cursorRow);
      const begun = row?.translateToString(false, 0, cursorX) ?? "";
      const after = row?.translateToString(true, cursorX).trimEnd();
      this.term = this.newTerminal(size);
      this.above = undefined;
      this.next = 0;
      await this.pass(Buffer.from(after ? `${begun}${ESC}7${after}${ESC}8` : begun));
      return [];
    }
    const given = this.drawnFirst === null ? [] : this.look(now, false);
    this.term = this.newTerminal(size);
    this.above = undefined;
    if (type === "alternate") await this.pass(Buffer.from(`${ESC}[?1049h`));
    this.fed = now;
    for (const side of Object.values(this.drawn)) {
      side.base = 0;
      side.erased = now;
      side.resized = true;
    }
    return given;
  }

  private write(bytes: Uint8Array): Promise<void> {
    const all = Buffer.concat([this.begun, bytes]);
    const end = whole(all);
    this.begun = all.subarray(end);
    return this.pass(all.subarray(0, end));
  }

  private pass(bytes: Uint8Array): Promise<void> {
    return new Promise((done) => this.term.write(bytes, done));
  }

  /** The row the cursor is in, counted from the oldest one there is. */
  private get cursorRow(): number {
    const { baseY, cursorY } = this.term.buffer.active;
    return baseY + cursorY;
  }

  /** The text of a row, counted in the same way. */
  private row(at: number, screen = this.term.buffer.active): string {
    return screen.getLine(at)?.translateToString(false).trimEnd() ?? "";
  }

  /**
   * How many rows a full history has lost since `takeLost`: the others moved up by
   * as many. Only a marker shows that: each new row pushes out the oldest one, and
   * the cursor's index stays where it is.
   */
  private get lost(): number {
    return this.above ? this.above.line - this.above.marker.line : 0;
  }

  private takeLost(): number {
    const { type, baseY, cursorY } = this.term.buffer.active;
    if (type === "alternate") return 0;
    const { lost } = this;
    this.above?.marker.dispose();
    const marker = baseY > 0 ? this.term.registerMarker(-1 - cursorY) : undefined;
    this.above = marker && { marker, line: baseY - 1 };
    return lost;
  }

  /** The rows of a program that prints: those the cursor has passed. */
  private async printed(bytes: Uint8Array): Promise<string[]> {
    await this.write(bytes);
    const from = Math.max(0, this.next - this.takeLost());
    this.next = this.cursorRow;
    return Array.from({ length: Math.max(0, this.next - from) }, (_, i) => this.row(from + i));
  }

  /** It draws from now on, or `null`: did so before. */
  private startDrawing(now: number | null): void {
    this.drawn = { normal: new Drawn(), alternate: new Drawn() };
    // The normal screen is still there behind the other one.
    const { active, normal } = this.term.buffer;
    for (const screen of new Set([normal, active])) {
      const { type, baseY } = screen;
      const { rows, isFull } = this.picture(Math.max(0, baseY - KNOWN / 4), screen);
      const side = this.drawn[type];
      side.known = rows.map((row) => ({
        ...row,
        // The empty rows above the cursor were printed.
        gap: false,
        // The row the cursor is in was not.
        since: row.at >= this.next ? now : null,
      }));
      side.hasOlder = rows.length > 0;
      // The log was read from its beginning: nothing is above a screen that is not full.
      side.hasAbove = side.wasFull = isFull;
      side.base = baseY;
    }
  }

  private get side(): Drawn | undefined {
    return this.drawn?.[this.term.buffer.active.type];
  }

  /** Whether what was erased is not waited for any longer. */
  private isOver(now: number): boolean {
    const erased = this.side?.erased ?? null;
    return erased === null || now >= erased + AGAIN || now >= this.fed + QUIET;
  }

  /** The rows without an input box, which is the user's, and that. */
  private own(rows: string[], cursor: Cursor | null): { own: string[]; box: InputBox | null } {
    const box = findInputBox(rows, cursor, this.cli === "codex");
    if (!box) return { own: rows, box };
    return { own: rows.map((row, at) => (at >= box.top && at < box.end ? "" : row)), box };
  }

  /** The rows with text from `from` on, without the input box, and whether they fill the screen. */
  private picture(
    from: number,
    screen = this.term.buffer.active,
  ): { rows: Row[]; isFull: boolean; hasBox: boolean } {
    const { baseY, cursorY } = screen;
    const texts = (first: number, end: number) =>
      Array.from({ length: end - first }, (_, i) => this.row(first + i, screen));
    const shown = texts(baseY, baseY + this.term.rows);
    const { own, box } = this.own(shown, { row: cursorY, isShown: !this.isHidden });
    const open = this.isHidden ? null : baseY + cursorY;
    const rows = rowsOf([...texts(from, baseY), ...own], from, baseY, open);
    const first = own.findIndex(Boolean);
    const last = own.findLastIndex(Boolean);
    const isFull =
      first >= 0 &&
      first <= MARGIN &&
      shown.findLastIndex(Boolean) >= shown.length - 1 - MARGIN &&
      (!box || last >= box.top - 1 - ABOVE_BOX);
    return { rows, isFull, hasBox: box !== null };
  }

  /** Compares the picture with what is known. `ends`: it is the last one. */
  private look(now: number, ends: boolean, isMarked = false): string[] {
    const isUrgent = ends || this.room < ROOM;
    const isDrawing = this.drawing !== null && now < this.drawing + DRAWING;
    if (isDrawing && !isUrgent) return [];
    this.unseen = 0;
    this.drawnFirst = null;
    const { normal } = this.drawn!;
    normal.base = Math.max(0, normal.base - this.takeLost());
    const { baseY } = this.term.buffer.active;
    const side = this.side!;
    let from = Math.min(side.base, baseY);
    const { rows, isFull, hasBox } = this.picture(from);
    // However it was done.
    if (rows.length === 0 && side.known.some(isShown)) side.erased ??= now;
    // What is written again begins at the top.
    if (side.erased !== null) from = baseY;
    const isOver = isUrgent || this.isOver(now);
    const given = side.look(rows, {
      now,
      drawn: this.fed,
      from,
      isFull,
      isMarked,
      hasBox,
      isAgain: side.erased !== null,
      isResized: side.resized,
      isOver,
      ends,
    });
    if (given === null) return [];
    side.base = baseY;
    return given;
  }
}
