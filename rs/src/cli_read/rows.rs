//! What is new on an agent's terminal, as rows of text: for `ay tail -f` into a
//! pipe and `--until`. (ts/followRows.ts)
//!
//! A program that prints moves its cursor down, and a row is complete once the
//! cursor has left it. One that draws, on a whole screen or above an input box,
//! writes wherever something changes. Its rows are told apart by their text: each
//! picture is compared with the rows known so far, and what is not among them is
//! new, once it has stood still or is pushed off the screen. What is where it was
//! is the same row, from the top down: a text can be there many times.
//!
//! tests/fixtures/follow.json has examples for both languages.

use super::{find_input_box_top, is_composer_top_rule, is_rule, js};
use crate::terminal::{Screen, Terminal};
use once_cell::sync::Lazy;
use regex::bytes::{Match, Regex};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};

/// For so long a row stands still, in ms. A clock or a spinner does not.
const STILL: u64 = 1_500;
/// What was erased is often drawn again. Until nothing more comes for so long,
const QUIET: u64 = 500;
/// or at most for so long, the rows from before are waited for.
const AGAIN: u64 = 3_000;
/// A picture is not looked at while it is drawn, but for so long at most.
const DRAWING: u64 = 1_000;
/// Where nothing says that it is complete, it is when nothing more has come for so long,
pub(super) const PAUSE: u64 = 30;
/// or for so long at most.
const LONGEST: u64 = 200;
/// A row that was there for so long, or away, was not so in a picture half drawn.
const SEEN: u64 = 200;
/// If so few rows at the top are where they were, that can be by chance.
const TITLE: usize = 3;
/// A picture is full if no more rows than this are empty at its top and its end,
const MARGIN: usize = 2;
/// and above an input box, where what the agent is doing comes and goes.
const ABOVE_BOX: usize = 4;
/// From so many characters on a text is looked for in another.
const LONG: usize = 20;
/// Fewer bytes than this for each row do not push one off the screen.
const ROW: usize = 10;
/// How many rows are known at most, and with how many at a time they are compared.
const KNOWN: usize = 2_000;
const COMPARED: usize = 4_000;

/// Rows that a followed terminal keeps above its screen, at most.
pub(super) const KEPT: usize = 20_000;
/// Bytes to draw at a time, at most: each can be a row, and none may be pushed out
/// before it was looked at.
const PIECE: usize = 16 * 1024;
/// With less room than this it is time to look.
const ROOM: usize = 1_024;

fn regex(sequences: &str) -> Regex {
    Regex::new(&format!(r"(?-u)\x1b(?:{sequences})")).unwrap()
}

/// What brings the cursor back up, changes rows above it or shows the other
/// screen: more than printing.
static MOVES: Lazy<Regex> = Lazy::new(|| {
    regex(concat!(
        r"\[[0-9;]*[AFHSTdfru]|[8Mc]|\[\??[0-9;]*[123][0-9;]*J",
        r"|\[\?(?:[0-9]+;)*(?:47|1047|1049)(?:;[0-9]+)*h"
    ))
});
/// What empties the screen, and what empties the rows above it.
static ERASES: Lazy<Regex> =
    Lazy::new(|| regex(r"\[[23]J|c|\[(?:1;1)?H\x1b\[0?J|\[\?(?:[0-9]+;)*(?:47|1047|1049)h"));
static ERASES_ABOVE: Lazy<Regex> = Lazy::new(|| regex(r"\[3J|c"));
/// A picture begins where the cursor is hidden and ends where it is shown.
static DRAWS: Lazy<Regex> = Lazy::new(|| regex(r"\[\?(?:2026h|2026l|25h|25l)"));

fn ends_picture(mark: &Match) -> bool {
    matches!(mark.as_bytes(), b"\x1b[?25h" | b"\x1b[?2026l")
}
/// What hides the cursor, and what shows it again.
static HIDES: Lazy<Regex> = Lazy::new(|| regex(r"\[\?25[hl]|c"));
/// Where a picture ends, and where the program goes to the other screen (`h`) or back.
static ENDS: Lazy<Regex> =
    Lazy::new(|| regex(r"\[\?(?:2026l|25h|(?:[0-9]+;)*(?:47|1047|1049)(?:;[0-9]+)*[hl])"));

/// Whether the cursor is hidden after the last of these.
fn hides<'a>(marks: impl Iterator<Item = Match<'a>>, before: bool) -> bool {
    marks
        .last()
        .map_or(before, |mark| mark.as_bytes().ends_with(b"l"))
}

/// When a picture is looked at, and what of it is not in its rows.
#[derive(Clone, Copy)]
struct Look {
    now: u64,
    /// It has been the same since then.
    drawn: u64,
    /// Where the screen was at the last look, or is, if it was erased: its first row.
    /// `None`: nowhere.
    from: Option<usize>,
    /// Rows can have been pushed off: it goes on to the end of the screen.
    is_full: bool,
    /// The program says that it is complete.
    is_marked: bool,
    /// There is an input box, which comes last.
    has_box: bool,
    /// What was there was erased, and this was written then,
    is_again: bool,
    /// perhaps in rows of another length.
    is_resized: bool,
    /// No more of it is waited for.
    is_over: bool,
    /// It is the last one.
    ends: bool,
}

impl Look {
    /// Whether the row is where it was `shown`, if nothing has moved the screen since,
    fn is_there(&self, row: &Row, shown: Option<usize>) -> bool {
        let was = self.from.zip(shown);
        was.is_some_and(|(from, shown)| row.at == from + shown)
    }

    /// or further up.
    fn is_up(&self, row: &Row, shown: Option<usize>) -> bool {
        let was = self.from.zip(shown);
        was.is_some_and(|(from, shown)| row.at < from + shown)
    }
}

/// A row with text in it now.
struct Row {
    at: usize,
    text: String,
    /// There is an empty one above it.
    gap: bool,
    /// Its row on the screen. `None`: it is above, where nothing changes it.
    shown: Option<usize>,
    /// The cursor is in it: more of it can be written.
    is_open: bool,
}

/// One that was seen, in the order in which they stand, as in the last picture with it.
#[derive(Clone)]
struct Known {
    text: String,
    gap: bool,
    shown: Option<usize>,
    is_open: bool,
    /// When it was seen first, if it was not printed yet.
    since: Option<u64>,
    /// It went by itself, and is known only until then: the picture can be half drawn.
    until: Option<u64>,
}

impl Row {
    fn known(self, since: Option<u64>) -> Known {
        Known {
            text: self.text,
            gap: self.gap,
            shown: self.shown,
            is_open: self.is_open,
            since,
            until: None,
        }
    }
}

/// What a row is compared by: the dot before what an agent does blinks.
fn key(text: &str) -> Cow<'_, str> {
    let start = text.len() - js::trim_start(text).len();
    let after = text[start..].strip_prefix(['●', '⏺', '•', '◦', '○']);
    match after.filter(|after| after.starts_with(' ')) {
        Some(after) => Cow::Owned(format!("{} {after}", &text[..start])),
        None => Cow::Borrowed(text),
    }
}

/// Those with text. The screen begins at `above`, and the cursor is in the row `open`.
fn rows_of(
    texts: impl IntoIterator<Item = String>,
    from: usize,
    above: usize,
    open: Option<usize>,
) -> Vec<Row> {
    let mut gap = false;
    let rows = (from..).zip(texts).filter_map(|(at, text)| {
        let gap = std::mem::replace(&mut gap, text.is_empty());
        (!text.is_empty()).then_some(Row {
            at,
            text,
            gap,
            shown: at.checked_sub(above),
            is_open: Some(at) == open,
        })
    });
    rows.collect()
}

/// Texts one after the other, without the blanks: a row can end anywhere.
fn joined<'a>(texts: impl Iterator<Item = &'a str>) -> String {
    let mut all = String::new();
    for text in texts {
        all.extend(key(text).chars().filter(|c| !js::is_space(*c)));
    }
    all
}

fn is_long(text: &str) -> bool {
    text.chars().count() >= LONG
}

impl Known {
    fn is_shown(&self) -> bool {
        self.shown.is_some()
    }

    fn is_still(&self, now: u64) -> bool {
        self.since.is_some_and(|since| now >= since + STILL) && !self.is_open
    }

    /// Prints it, if it was not.
    fn give(&mut self, given: &mut Vec<String>) {
        if self.since.take().is_some() {
            if self.gap {
                given.push(String::new());
            }
            given.push(self.text.clone());
        }
    }
}

/// For each row which of the known it is.
type Places = Vec<Option<usize>>;

/// What was found out about a picture.
struct Placed {
    /// So many rows at its top are where they were.
    title: usize,
    /// The others are told by their text.
    places: Places,
    /// The first known row that these were compared with.
    passed: usize,
}

/// One of the two screens of a program that draws.
#[derive(Default)]
struct Drawn {
    known: Vec<Known>,
    /// There were rows before the first look here. What is written again can begin with them.
    has_older: bool,
    /// Some of them can be above the screen, and come back when somebody looks back.
    has_above: bool,
    /// The last picture went on to the end of the screen.
    was_full: bool,
    /// The first row of the next picture, counted from the oldest one there is.
    base: usize,
    /// When it was erased, until it is seen what was drawn then.
    erased: Option<u64>,
    /// Its rows have another length since then.
    resized: bool,
    /// So many rows at the top have stayed when those below moved: a title.
    titled: usize,
}

impl Drawn {
    fn first_shown(&self, from: usize) -> Option<usize> {
        let shown = self.known.iter().skip(from).position(Known::is_shown);
        shown.map(|at| from + at)
    }

    fn last_shown(&self) -> Option<usize> {
        self.known.iter().rposition(Known::is_shown)
    }

    /// Which of the known rows from `passed` on each of `rows` is, of those that count.
    fn places(&self, rows: &[Row], passed: usize) -> Places {
        let left_out = rows.len().saturating_sub(COMPARED);
        let places = places_of(&rows[left_out..], &self.known[passed..]);
        let places = places.into_iter().map(|place| Some(passed + place?));
        std::iter::repeat_n(None, left_out).chain(places).collect()
    }

    /// The places of the rows that are where they were, from the top down.
    fn stay(&self, rows: &[Row], look: Look) -> Vec<usize> {
        let mut places = Vec::new();
        let known = self.known.iter().enumerate();
        for (at, known) in known.filter(|(_, row)| row.is_shown()) {
            let is_same =
                |row: &&Row| look.is_there(row, known.shown) && key(&row.text) == key(&known.text);
            if rows.get(places.len()).filter(is_same).is_none() {
                break;
            }
            places.push(at);
        }
        places
    }

    /// How `rows` have moved down that were on the screen, of the known ones from `from` on.
    fn moved(&self, rows: &[Row], places: &[Option<usize>], from: usize) -> Moved {
        // How far each is down from where it was, or 0.
        let moves: Vec<Option<usize>> = rows
            .iter()
            .zip(places)
            .map(|(row, place)| {
                let before = place.and_then(|place| self.known[place].shown)?;
                Some(row.shown?.saturating_sub(before))
            })
            .collect();
        let is_down = |by: &usize| *by > 0;
        let mut down: Vec<usize> = moves.iter().copied().flatten().filter(is_down).collect();
        down.sort_unstable();
        // Who looks back by a page sees none of them any more, but some from above them all.
        let top = self.first_shown(from);
        let is_above = places.iter().any(|place| place.is_some() && *place < top);
        let is_page = down.is_empty() && is_above && self.is_filled(from);
        let by = match is_page {
            true => usize::MAX,
            false => down.get(down.len() / 2).copied().unwrap_or(0),
        };
        // Rows of a title that was there before can have moved as well, and others from
        // above are below them. More than a few rows are no title: they only stayed once.
        let is_title = from == 0 && self.titled <= TITLE;
        let begin = top.map(|top| top + if is_title { self.titled } else { 0 });
        let has_moved = |at: &usize| moves[*at].is_some_and(|by| by > 0) && places[*at] >= begin;
        let first = (0..rows.len()).find(has_moved);
        let above = &moves[..first.unwrap_or(0)];
        let last = moves.iter().rposition(|one| one.is_some_and(|by| by > 0));
        let end = last.map_or(0, |at| at + 1);
        Moved {
            count: down.len(),
            by,
            first,
            still: above.iter().filter(|one| **one == Some(0)).count(),
            fixed: rows[end..].iter().map(|row| row.shown).collect(),
        }
    }

    /// Whether there was no room above those that are known from `from` on. Where there was
    /// some, others neither push them off nor come in from above.
    fn is_filled(&self, from: usize) -> bool {
        let shown = |at: usize| self.known[at].shown;
        let top = self.first_shown(from).and_then(shown).unwrap_or(0);
        let begin = from
            .checked_sub(1)
            .and_then(shown)
            .map_or(0, |last| last + 1);
        top <= begin + MARGIN
    }

    /// Whether so many rows at the top are a title, and not there by chance.
    fn is_title(&self, title: usize) -> bool {
        title <= TITLE || title == self.titled
    }

    /// How many of the last `most` rows that `count` there are, and are in `places`.
    fn back(
        &self,
        places: &Places,
        most: usize,
        count: impl Fn(&Known, usize) -> bool,
    ) -> (usize, usize) {
        let there: HashSet<usize> = places.iter().flatten().copied().collect();
        let known = self.known.iter().enumerate().rev();
        let last = known.filter(|(at, row)| count(row, *at)).take(most);
        last.fold((0, 0), |(all, found), (at, _)| {
            (all + 1, found + usize::from(there.contains(&at)))
        })
    }

    /// Whether nothing of the last picture is left, and a few rows only look like some
    /// above it: when somebody looks back, most of them are known. Those from `passed` on
    /// were compared.
    fn is_other(&self, places: &Places, passed: usize) -> bool {
        let found = places.iter().flatten();
        // Above all that is known can be older ones.
        let first = places.iter().position(|place| *place == Some(passed));
        let older = first.filter(|_| self.has_above).unwrap_or(0);
        if found.clone().count() * 2 > places.len() - older {
            return false;
        }
        let last = self.last_shown();
        let is_below = |at| last.is_some_and(|last| at > last);
        !found
            .copied()
            .any(|at| self.known[at].is_shown() || is_below(at))
    }

    /// Whether rows can come back from above: only where more are than fit on the screen, or
    /// did, before a question had its answer.
    fn can_come_back(&self, look: Look) -> bool {
        look.is_full || self.was_full
    }

    /// With how many from above the rows below the title begin: somebody looks back, on a
    /// full screen, or all of it is written again. New ones come in there above a footer, too.
    /// Those known from `passed` on were compared.
    fn older(&self, rows: &[Row], placed: &Placed, look: Look) -> usize {
        let Placed { title, passed, .. } = *placed;
        let (rows, places) = (&rows[title..], &placed.places[title..]);
        let Some(known) = places.iter().position(Option::is_some) else {
            return 0;
        };
        if look.is_again && title == 0 {
            return known;
        }
        if !self.can_come_back(look) || !self.is_title(title) {
            return 0;
        }
        let moved = self.moved(rows, places, passed);
        // A title that was there before is known as well, and is above those that have moved.
        // Where the first row is another one, a few below it can be part of the title.
        let is_above = moved.still <= if title > 0 { 0 } else { TITLE };
        let first = moved.first.filter(|_| is_above).unwrap_or(known);
        let place = places[first].unwrap_or(passed);
        // More have moved down than have stayed. Where the first one had another above it,
        // some have to be gone as well.
        let is_next = places[known] == Some(passed);
        if is_next && moved.count > title.max(2) && self.is_filled(passed) {
            return first;
        }

        // About as many are gone at the end, or away, as have come above.
        let there: HashSet<usize> = places.iter().flatten().copied().collect();
        let below = self.known.iter().enumerate().skip(place + 1);
        let gone: Vec<&Known> = below
            .filter(|(at, _)| !there.contains(at))
            .map(|(_, row)| row)
            .collect();
        let added = (first..rows.len())
            .filter(|at| places[*at].is_none() && !moved.fixed.contains(&rows[*at].shown));
        match gone.len() * 2 >= first + added.count() * 2 && moved.is_away(gone) {
            true => first,
            false => 0,
        }
    }

    /// What is where in a picture, and how many rows at its top are not new, though they can be
    /// none of the known. `asked`: the places of all rows, if they were asked for already.
    fn compared(&mut self, rows: &[Row], look: Look, asked: Option<Places>) -> (Placed, usize) {
        let from = match self.can_come_back(look) || look.is_again {
            true => 0,
            false => self.first_shown(0).unwrap_or(self.known.len()),
        };
        let placed = self.placed(rows, look, from, asked);
        let Placed { title, passed, .. } = placed;
        let older = self.older(rows, &placed, look);
        if older > 0 && title > 0 && placed.places[0] > Some(0) {
            // The title is above all of them, also above those that are out of view.
            self.known[..passed].sort_by_key(|row| !row.is_shown());
            return self.compared(rows, look, None);
        }
        // Where nobody missed any, those that are not known are new.
        let can_be_old = match look.is_again && title == 0 {
            true => self.has_older,
            false => self.has_above,
        };
        (placed, title + if can_be_old { older } else { 0 })
    }

    /// `from`: the first known row to compare with where nothing is in its place.
    fn placed(&mut self, rows: &[Row], look: Look, from: usize, asked: Option<Places>) -> Placed {
        let mut stay = self.stay(rows, look);
        // Those next to a title can look the same by chance.
        if self.titled > 0 {
            stay.truncate(self.titled);
        }

        let title = stay.len();
        let passed = stay.last().map_or(from, |last| last + 1);
        let asked = asked.filter(|_| title == 0);
        let mut below = asked.unwrap_or_else(|| self.places(&rows[title..], passed));
        if self.is_other(&below, passed) {
            below.fill(None);
        }
        let next = below.first().copied().flatten().filter(|_| title > 0);
        if let Some(next) = next.filter(|next| self.known[*next].is_shown()) {
            // Rows have stayed above others that moved. They are a title, if only whole rows
            // are gone between them.
            let is_new = |since: u64| look.now < since + SEEN;
            let mut gone = self.known[passed..next].iter();
            if gone.all(|row| !row.is_shown() || !row.since.is_some_and(is_new)) {
                self.titled = title;
            }
        }
        Placed {
            title,
            places: stay.into_iter().map(Some).chain(below).collect(),
            passed,
        }
    }

    /// What is new and complete in a picture. `None`: more of what was erased may come.
    fn look(&mut self, rows: Vec<Row>, look: Look) -> Option<Vec<String>> {
        let mut given = Vec::new();
        let is_known = |row: &Known| row.until.is_none_or(|until| look.now < until);
        self.known.retain(is_known);
        let mut asked = None;
        if look.is_again {
            let places = self.places(&rows, 0);
            // One of the last ones can be a spinner.
            let (last, found) = self.back(&places, 3, |_, _| true);
            let mut is_back = last == 0 || found * 2 > last;
            // With an input box all is there. The last ones can be gone then: a question
            // that has its answer.
            let end = places.iter().rev().flatten().next();
            let is_above = |row: &Known, at| row.is_shown() && Some(&at) <= end;
            let (above, found) = self.back(&places, KNOWN, is_above);
            is_back |= look.has_box && found * 2 > above;
            if !is_back && !look.is_over {
                return None;
            }
            let (all, found) = self.back(&places, KNOWN, |row, _| row.is_shown());
            let goes_on = places.contains(&self.last_shown());
            if is_back || look.is_resized || goes_on || found * 3 >= all {
                asked = Some(places);
            } else {
                // There is something else now, and all of it is new.
                let there: HashSet<usize> = places.into_iter().flatten().collect();
                for (at, mut row) in std::mem::take(&mut self.known).into_iter().enumerate() {
                    if !there.contains(&at) {
                        row.give(&mut given);
                    }
                }
                (self.has_older, self.has_above) = (false, false);
            }
            self.erased = None;
            self.resized = false;
        }

        let (Placed { title, places, .. }, older) = self.compared(&rows, look, asked);
        // Nothing of a whole page is known: others can be above it that nobody saw.
        let is_unknown = places.len() > TITLE && places.iter().all(Option::is_none);
        self.has_above |= look.is_full && !look.is_again && is_unknown;
        self.was_full = look.is_full;
        if !look.is_resized {
            given.extend(self.merge(rows, &places, title, |at| at < older, |_| false, look));
            return Some(given);
        }
        // What was printed is not new in rows of another length, and what was not is still
        // there in them. The end of a row can be one by itself now.
        let texts = |rows: &[Row]| joined(rows.iter().map(|row| row.text.as_str()));
        let printed = self.known.iter().filter(|row| row.since.is_none());
        let before = joined(printed.map(|row| row.text.as_str()));
        let all = texts(&rows);
        let is_old = |at: usize| {
            let mut text = texts(&rows[at..=at]);
            if at > 0 && !is_long(&text) {
                text = texts(&rows[at - 1..=at]);
            }
            at < older || (is_long(&text) && before.contains(&text))
        };
        let is_old: Vec<bool> = (0..rows.len()).map(is_old).collect();
        let is_there = |row: &Known| all.contains(&joined([row.text.as_str()].into_iter()));
        given.extend(self.merge(rows, &places, title, |at| is_old[at], is_there, look));
        Some(given)
    }

    /// Puts what is known and the picture in one order, and gives what is new and
    /// complete. `is_old`: a row is none of the known, but not new either. `is_there`: one
    /// that is gone is part of others now. The first `title` rows are where they were.
    /// Only those can be pushed off that come next.
    fn merge(
        &mut self,
        rows: Vec<Row>,
        places: &Places,
        title: usize,
        is_old: impl Fn(usize) -> bool,
        is_there: impl Fn(&Known) -> bool,
        look: Look,
    ) -> Vec<String> {
        let first = (title..rows.len()).find(|at| places[*at].is_some());
        let below = title.checked_sub(1).and_then(|last| places[last]);
        let from = below.map_or(0, |below| below + 1);
        let mut moved = self.moved(&rows[title..], &places[title..], from);
        if look.is_resized {
            moved.by = 0;
        }

        // So many below the title are not gone by themselves: others have pushed them off.
        // Where there was room, as many others are there now.
        let can_be_page = look.is_full && self.is_title(title);
        let is_filled = self.is_filled(from);
        let is_page = |gone: &[Known], added: usize| {
            let gone = gone.iter().filter(|row| row.is_shown()).count();
            can_be_page && gone > TITLE && (is_filled || added * 2 >= gone)
        };

        let until = look.now + if look.has_box { 0 } else { SEEN };
        let mut order = Order {
            look,
            is_there,
            merged: Vec::with_capacity(self.known.len() + rows.len()),
            given: Vec::new(),
        };
        // Those below others that stay can also have been in the way of a picture half
        // drawn.
        let is_sure = title == 0 || title == self.titled || look.is_marked;
        let least = if is_sure { 0 } else { SEEN };
        let mut known = std::mem::take(&mut self.known).into_iter();
        let mut passed = 0;
        // The rows since the last known one.
        let mut added = Vec::new();
        for (at, row) in rows.into_iter().enumerate() {
            let Some(place) = places[at] else {
                let since = (!is_old(at)).then_some(look.drawn);
                added.push(row.known(since));
                continue;
            };
            let gone: Vec<Known> = known.by_ref().take(place - passed).collect();
            let mut entry = known.next().expect("the places are in order");
            passed = place + 1;
            let is_first = Some(at) == first;
            // It has moved up, over those that are not there any more.
            let is_up = is_first && (!entry.is_shown() || look.is_up(&row, entry.shown));
            let is_pushed = is_first && !is_up && is_page(&gone, added.len());
            if moved.is_away(&gone) {
                order.hide(gone);
            } else if is_pushed {
                order.unseen(gone, 0, Some(0));
            } else {
                // Another header took the place of the last one, and not of one that was
                // pushed off.
                let headers = match is_up {
                    true => at.min(self.titled).saturating_sub(title),
                    false => 0,
                };
                order.unseen(gone, added.len() - headers, is_up.then_some(least));
            }
            added.drain(..).for_each(|row| order.seen(row));
            // With its dot.
            if js::trim_start(&row.text).len() > js::trim_start(&entry.text).len() {
                entry.text = row.text;
            }
            // One that was away begins anew.
            if !entry.is_shown() && entry.since.is_some() {
                entry.since = Some(look.drawn);
            }
            entry.until = None;
            entry.shown = row.shown;
            entry.is_open = row.is_open;
            order.seen(entry);
        }
        let mut rest: Vec<Known> = known.collect();
        let is_page = is_page(&rest, added.len());
        if first.is_none() && (title == 0 || is_page) {
            // An agent can draw only its input box again when the terminal has another size.
            let is_box = !is_page && look.is_resized;
            let least = (is_page || is_box).then_some(0);
            let added = if is_box { added.len() } else { 0 };
            order.unseen(std::mem::take(&mut rest), added, least);
        }
        added.into_iter().for_each(|row| order.seen(row));
        if !moved.is_away(&rest) {
            for row in rest.iter_mut().filter(|row| row.is_shown()) {
                row.until = Some(until);
            }
        }
        order.hide(rest);

        let Order {
            mut merged, given, ..
        } = order;
        let mut extra = merged.len().saturating_sub(KNOWN);
        if extra > 0 {
            (self.has_older, self.has_above) = (true, true);
        }
        // The oldest out of view are left out. They can be below a title.
        merged.retain(|row| {
            let stays = row.is_shown() || extra == 0;
            extra -= usize::from(!stays);
            stays
        });
        self.known = merged;
        given
    }

    /// What is on the other screen is not new on this one.
    fn knows(&mut self, other: &[Known]) {
        let rows = other.iter().map(|row| Known {
            shown: None,
            since: None,
            ..row.clone()
        });
        self.known.splice(..0, rows);
        if !other.is_empty() {
            (self.has_older, self.has_above) = (true, true);
        }
    }
}

/// How the rows below the title have moved down, as they do when somebody looks back.
struct Moved {
    /// So many of them have,
    count: usize,
    /// and most of those so far.
    by: usize,
    /// The first one that did.
    first: Option<usize>,
    /// So many above that one have not moved down.
    still: usize,
    /// Where there are rows below the last of them, which do not move with them.
    fixed: HashSet<Option<usize>>,
}

impl Moved {
    /// Whether `gone` are only out of view: they take no more room than the others have
    /// moved down. Where some of them were can be a row that does not move: a spinner, a
    /// list, or a line that says how to get back. Others went by themselves: a question
    /// that has its answer now.
    fn is_away<'a>(&self, gone: impl IntoIterator<Item = &'a Known>) -> bool {
        let gone = gone.into_iter().map(|row| row.shown);
        let mut rows = gone.filter(|shown| !self.fixed.contains(shown)).flatten();
        let first = rows.next();
        let height = first.map_or(0, |first| rows.last().unwrap_or(first) + 1 - first);
        self.by > 0 && self.by >= height
    }
}

/// The known rows and those of a picture in one order, and what is given of them.
struct Order<T> {
    look: Look,
    is_there: T,
    merged: Vec<Known>,
    given: Vec<String>,
}

impl<T: Fn(&Known) -> bool> Order<T> {
    /// A row of the picture.
    fn seen(&mut self, mut row: Known) {
        if !row.is_shown() || self.look.ends || row.is_still(self.look.now) {
            row.give(&mut self.given);
        }
        self.merged.push(row);
    }

    /// Known rows that may be in a later picture again.
    fn hide(&mut self, rows: Vec<Known>) {
        let rows = rows.into_iter().map(|row| Known { shown: None, ..row });
        self.merged.extend(rows);
    }

    /// Known rows that are not in the picture, where it has `added` others: each took
    /// the place of one, and the rest is above. Complete are those that were there for
    /// `least` ms, or none.
    fn unseen(&mut self, rows: Vec<Known>, added: usize, least: Option<u64>) {
        let above = rows.iter().filter(|row| row.is_shown()).count();
        let mut above = above.saturating_sub(added);
        for mut row in rows {
            if row.is_shown() {
                if above == 0 {
                    continue;
                }
                above -= 1;
                let is_seen = |since| least.is_some_and(|least| self.look.now >= since + least);
                if !row.since.is_none_or(is_seen) || (row.since.is_some() && (self.is_there)(&row))
                {
                    continue;
                }
                row.give(&mut self.given);
                row.shown = None;
            }
            self.merged.push(row);
        }
    }
}

/// A step past one of the picture, or past both, which are the same. Else past a known
/// one.
const PAST_ROW: u8 = 1;
const SAME: u8 = 2;
/// Past both if the two before them are the same, too.
const GOES_ON: u8 = 4;

/// Which of the `known` rows each of `rows` is: as many as can be in the same order.
/// Where there is a choice, those that follow each other in both, and then the first of
/// `rows` and the last of `known`. One of the last picture, or below it, with a text of
/// its own counts more than all from above: those come back above it, and what is below
/// it only looks like them.
fn places_of(rows: &[Row], known: &[Known]) -> Places {
    let mut numbers: HashMap<Cow<str>, usize> = HashMap::new();
    let mut number = |text| {
        let next = numbers.len();
        *numbers.entry(key(text)).or_insert(next)
    };
    let known_text: Vec<usize> = known.iter().map(|row| number(&row.text)).collect();
    let text: Vec<usize> = rows.iter().map(|row| number(&row.text)).collect();

    let mut times = vec![0; numbers.len()];
    known_text.iter().for_each(|number| times[*number] += 1);
    let last_shown = known.iter().rposition(Known::is_shown);

    // What those count that are the same from there on, and if the two before are, too.
    let width = text.len() + 1;
    let mut steps = vec![0u8; known.len() * width];
    let (mut count, mut count_on) = (vec![0u64; width], vec![0u64; width]);
    let (mut below, mut below_on) = (count.clone(), count.clone());
    for (i, steps) in steps.chunks_exact_mut(width).enumerate().rev() {
        std::mem::swap(&mut count, &mut below);
        std::mem::swap(&mut count_on, &mut below_on);
        let is_near = known[i].is_shown() || Some(i) > last_shown;
        let is_own = is_near && times[known_text[i]] == 1;
        let counts = (if is_own { 2 * COMPARED } else { 1 } * width) as u64;
        for j in (0..text.len()).rev() {
            let is_same = known_text[i] == text[j];
            let same = if is_same { below_on[j + 1] + counts } else { 0 };
            let most = below[j].max(same).max(count[j + 1]);
            let is_on = is_same && same + 1 >= most;
            count[j] = most;
            count_on[j] = if is_on { same + 1 } else { most };
            let step = match most {
                most if most == below[j] => 0,
                most if most == same => SAME,
                _ => PAST_ROW,
            };
            steps[j] = if is_on { step | GOES_ON } else { step };
        }
    }
    let mut places = vec![None; text.len()];
    let (mut i, mut j, mut goes_on) = (0, 0, false);
    while i < known.len() && j < text.len() {
        let step = steps[i * width + j];
        goes_on = step & if goes_on { SAME | GOES_ON } else { SAME } != 0;
        if goes_on {
            places[j] = Some(i);
            (i, j) = (i + 1, j + 1);
        } else if step & PAST_ROW != 0 {
            j += 1;
        } else {
            i += 1;
        }
    }
    places
}

/// The terminal's cursor.
#[derive(Clone, Copy)]
struct Cursor {
    row: usize,
    is_shown: bool,
}

/// An agent's input box: from the row `top` to before `end`, with the hints below it.
#[derive(Clone, Copy)]
struct InputBox {
    top: usize,
    end: usize,
}

/// The input box of an agent, if it has one. While it reads there, all that is below is no
/// output either. When the cursor is shown elsewhere, or there is none in a text that
/// an agent has left, it does not read any more, and there can be output below.
/// (`findInputBox` in ts/inputBox.ts)
fn find_input_box(lines: &[String], cursor: Option<Cursor>, is_codex: bool) -> Option<InputBox> {
    let top = find_input_box_top(lines)?;
    let all = lines.len();
    // More of the text at the prompt, or a hint.
    let is_below = |line: &String| line.starts_with("  ") || js::trim(line).is_empty();
    if is_composer_top_rule(&lines[top]) {
        let rule = (top + 2..all).find(|at| is_rule(&lines[*at], ['╰', '└']));
        let last = rule.unwrap_or(all - 1);
        let is_read = |cursor: Cursor| !cursor.is_shown || (top..=last).contains(&cursor.row);
        let end = match cursor.is_some_and(is_read) {
            true => all,
            false => {
                let after = (last + 1..all).find(|at| !is_below(&lines[*at]));
                after.unwrap_or(all)
            }
        };
        return Some(InputBox { top, end });
    }
    // A `>` by itself can be any row, and that of a shell stays above what its command
    // prints. The messages of a user look like the prompt of codex.
    let is_prompt = match is_codex {
        false => cursor.is_some_and(|cursor| cursor.row == top),
        true => {
            let shown = cursor.filter(|cursor| cursor.is_shown);
            let last = shown.map_or(all - 1, |cursor| cursor.row);
            last >= top && lines[top + 1..=last].iter().all(is_below)
        }
    };
    is_prompt.then_some(InputBox { top, end: all })
}

/// The new rows of a terminal that a log is drawn on, each once.
pub(super) struct Rows {
    terminal: Terminal,
    cli: String,
    /// The first row that was not printed.
    next: usize,
    /// The same of a program that draws, for the normal screen and the other.
    drawn: Option<[Drawn; 2]>,
    /// When something was written last.
    fed: u64,
    /// The end of it, where a sequence can have begun.
    end: Vec<u8>,
    /// Since when a picture is drawn.
    drawing: Option<u64>,
    /// How many bytes were drawn since the last look,
    unseen: usize,
    /// and when the first of them came.
    drawn_first: Option<u64>,
    /// The cursor is not shown.
    is_hidden: bool,
}

impl Rows {
    /// `log` is on `terminal`. Everything up to the cursor there was printed, or is as
    /// old.
    pub(super) fn new(mut terminal: Terminal, cli: &str, log: &[u8]) -> Self {
        // What was lost until now is not counted in the row of the cursor.
        terminal.take_lost();
        let mut rows = Rows {
            next: terminal.shown().cursor_row(),
            terminal,
            cli: cli.to_string(),
            drawn: None,
            fed: 0,
            end: Vec::new(),
            drawing: None,
            unseen: 0,
            drawn_first: None,
            is_hidden: hides(HIDES.find_iter(log), false),
        };
        if MOVES.is_match(log) {
            rows.start_drawing(None);
        }
        rows
    }

    /// Draws what is new, and gives the rows that are complete now.
    pub(super) fn feed(&mut self, bytes: &[u8], now: u64) -> Vec<String> {
        // What is read at once can be many pictures.
        let mut given = Vec::new();
        let screen = self.terminal.shown();
        let height = screen.rows() - screen.rows_above();
        let least = (height * ROW).max(bytes.len() >> 7);
        let mut from = 0;
        let mut is_alternate = self.terminal.is_alternate();
        // One of these can come in two pieces.
        let begun = self.end.len();
        let all = [&self.end, bytes].concat();
        let marks = ENDS.find_iter(&all).filter(|mark| mark.end() > begun);
        let mut marks = marks.peekable();
        while let Some(mark) = marks.next() {
            let (start, end) = (mark.start().saturating_sub(begun), mark.end() - begun);
            if ends_picture(&mark) {
                // Before the next one can push a row off. It can end in the next read.
                let is_far = |next: &Match| self.unseen + next.end() - begun - from >= least;
                if marks.peek().is_none_or(is_far) {
                    given.extend(self.feed_picture(&bytes[from..end], now, true));
                    from = end;
                }
            } else if mark.as_bytes().ends_with(b"h") != is_alternate {
                is_alternate = !is_alternate;
                given.extend(self.feed_picture(&bytes[from..start], now, false));
                // What is on the screen that it leaves is all there will be.
                if self.drawn.is_none() {
                    self.start_drawing(Some(now));
                }
                given.extend(self.look(now, true, false));
                let [normal, alternate] = self.drawn.as_mut().expect("it draws");
                if is_alternate {
                    alternate.knows(&normal.known);
                }
                given.extend(self.feed_picture(&bytes[start..end], now, false));
                from = end;
            }
        }
        given.extend(self.feed_picture(&bytes[from..], now, false));
        given
    }

    /// Draws a part of it, and looks at the picture if that is whole then.
    fn feed_picture(&mut self, bytes: &[u8], now: u64, is_whole: bool) -> Vec<String> {
        let mut given = Vec::new();
        let mut rest = bytes;
        while !rest.is_empty() {
            let (piece, after) = rest.split_at(self.room().clamp(1, rest.len()));
            given.extend(self.draw(piece, now));
            rest = after;
            let is_marked = is_whole && rest.is_empty();
            if self.drawn.is_some() && (is_marked || self.room() < ROOM) {
                given.extend(self.look(now, false, is_marked));
            }
        }
        given
    }

    /// How many rows can come before one that was not looked at is pushed out.
    fn room(&self) -> usize {
        let unseen = match &self.drawn {
            Some([normal, _]) if !self.terminal.is_alternate() => {
                let above = self.terminal.shown().rows_above() + self.terminal.lost();
                above.saturating_sub(normal.base)
            }
            _ => 0,
        };
        KEPT.saturating_sub(unseen).min(PIECE)
    }

    /// Draws it, and gives the rows of a program that only printed until then.
    fn draw(&mut self, bytes: &[u8], now: u64) -> Vec<String> {
        // A sequence can come in two pieces.
        let begun = self.end.len();
        let mut all = std::mem::take(&mut self.end);
        all.extend(bytes);
        self.end = all[all.len().saturating_sub(16)..].to_vec();
        self.fed = now;
        self.unseen += bytes.len();
        self.drawn_first.get_or_insert(now);
        let is_new = |found: &Match| found.end() > begun;
        self.is_hidden = hides(HIDES.find_iter(&all).filter(is_new), self.is_hidden);

        let mut given = Vec::new();
        let mut rest = bytes;
        if self.drawn.is_none() {
            let first = MOVES.find_iter(&all).find(is_new);
            let at = first.map_or(bytes.len(), |first| first.start().saturating_sub(begun));
            given = self.printed(&bytes[..at]);
            if first.is_none() {
                return given;
            }
            self.start_drawing(Some(now));
            rest = &bytes[at..];
        }
        for mark in DRAWS.find_iter(&all).filter(is_new) {
            self.drawing = match ends_picture(&mark) {
                true => None,
                false => self.drawing.or(Some(now)),
            };
        }
        self.terminal.feed(rest);
        let erases = |sequences: &Regex| sequences.find_iter(&all).any(|found| is_new(&found));
        if erases(&ERASES) {
            self.side().erased.get_or_insert(now);
        }
        if erases(&ERASES_ABOVE) && !self.terminal.is_alternate() {
            self.terminal.take_lost();
            self.side().base = 0;
        }
        given
    }

    /// The rows that are complete because time has passed.
    pub(super) fn wait(&mut self, now: u64) -> Vec<String> {
        if self.drawn.is_none() {
            return Vec::new();
        }
        let is_over = self.is_over(now);
        let is_whole = |first| now >= self.fed + PAUSE || now >= first + LONGEST;
        let is_drawn = self.drawn_first.is_some_and(is_whole);
        let side = self.side();
        let is_due = match side.erased {
            Some(_) => is_over,
            None => {
                let mut known = side.known.iter();
                known.any(|row| row.is_shown() && row.is_still(now))
            }
        };
        match is_drawn || is_due {
            true => self.look(now, false, false),
            false => Vec::new(),
        }
    }

    /// What is on the screen and was not printed yet, though it is not complete.
    pub(super) fn finish(&mut self, now: u64) -> Vec<String> {
        if self.drawn.is_some() {
            return self.look(now, true, false);
        }
        let screen = self.terminal.shown();
        let mut rows = vec![screen.row(screen.cursor_row())];
        rows.retain(|row| !row.is_empty());
        rows
    }

    /// The same of `text`, all that was left of the terminal in the end. `None`:
    /// nothing in it is known.
    pub(super) fn finish_with(&mut self, text: &str, now: u64) -> Option<Vec<String>> {
        if self.drawn.is_none() {
            self.start_drawing(Some(now));
        }
        let lines = text.split('\n').map(|line| js::trim_end(line).to_string());
        let mut lines: Vec<String> = lines.collect();
        self.without_box(&mut lines, None);
        let end = lines.len();
        let rows = rows_of(lines, 0, end, None);
        let side = self.side();
        let places = side.places(&rows, 0);
        let last = places.iter().rposition(Option::is_some)?;
        // Everything is there, and nothing pushed off.
        let look = Look {
            now,
            drawn: now,
            from: None,
            is_full: false,
            is_marked: false,
            has_box: false,
            is_again: false,
            is_resized: false,
            is_over: true,
            ends: true,
        };
        Some(side.merge(rows, &places, 0, |at| at < last, |_| false, look))
    }

    /// The terminal has another size, and a program that draws does all of it again.
    pub(super) fn resize(&mut self, (rows, cols): (usize, usize), now: u64) -> Vec<String> {
        let given = match (&self.drawn, self.drawn_first) {
            (Some(_), Some(_)) => self.look(now, false, false),
            _ => Vec::new(),
        };
        let mut again = Vec::new();
        if self.terminal.is_alternate() {
            again.extend(b"\x1b[?1049h");
        }
        if self.drawn.is_none() {
            // One that prints goes on where it is.
            again.extend(self.terminal.shown().begun_row().bytes());
            self.next = 0;
        } else {
            self.fed = now;
        }
        again.extend(self.terminal.begun());
        self.terminal = Terminal::new(rows, cols, KEPT);
        self.terminal.feed(&again);
        for side in self.drawn.iter_mut().flatten() {
            side.base = 0;
            side.erased = Some(now);
            side.resized = true;
        }
        given
    }

    /// The rows of a program that prints: those the cursor has passed.
    fn printed(&mut self, bytes: &[u8]) -> Vec<String> {
        self.terminal.feed(bytes);
        let from = self.next.saturating_sub(self.terminal.take_lost());
        let screen = self.terminal.shown();
        self.next = screen.cursor_row();
        (from..self.next).map(|row| screen.row(row)).collect()
    }

    /// It draws from now on, or `None`: did so before.
    fn start_drawing(&mut self, now: Option<u64>) {
        let side = |screen: &Screen| {
            let base = screen.rows_above();
            let (rows, was_full, _) = self.picture(screen, base.saturating_sub(KNOWN / 4));
            let known = rows.into_iter().map(|row| {
                // The row the cursor is in was not printed.
                let since = now.filter(|_| row.at >= self.next);
                // The empty rows above it were.
                let gap = false;
                Known {
                    gap,
                    ..row.known(since)
                }
            });
            let known: Vec<Known> = known.collect();
            Drawn {
                has_older: !known.is_empty(),
                // The log was read from its beginning: nothing is above a screen that is not full.
                has_above: was_full,
                was_full,
                known,
                base,
                ..Drawn::default()
            }
        };
        // The normal screen is still there behind the other one.
        let normal = side(self.terminal.normal());
        let alternate = match self.terminal.is_alternate() {
            true => side(self.terminal.shown()),
            false => Drawn::default(),
        };
        self.drawn = Some([normal, alternate]);
    }

    fn side(&mut self) -> &mut Drawn {
        let at = usize::from(self.terminal.is_alternate());
        &mut self.drawn.as_mut().expect("it draws")[at]
    }

    /// Whether what was erased is not waited for any longer.
    fn is_over(&mut self, now: u64) -> bool {
        let fed = self.fed;
        let erased = self.side().erased;
        erased.is_none_or(|erased| now >= erased + AGAIN || now >= fed + QUIET)
    }

    /// Takes the input box out of the rows: that is the user's.
    fn without_box(&self, rows: &mut [String], cursor: Option<Cursor>) -> Option<InputBox> {
        let input = find_input_box(rows, cursor, self.cli == "codex")?;
        rows[input.top..input.end]
            .iter_mut()
            .for_each(String::clear);
        Some(input)
    }

    /// The rows with text from `from` on, without the input box, whether they fill the
    /// screen, and whether there is such a box.
    fn picture(&self, screen: &Screen, from: usize) -> (Vec<Row>, bool, bool) {
        let above = screen.rows_above();
        let texts = |rows: std::ops::Range<usize>| rows.map(|at| screen.row(at));
        let mut shown: Vec<String> = texts(above..screen.rows()).collect();
        let last_of = |rows: &[String]| rows.iter().rposition(|row| !row.is_empty());
        let end = last_of(&shown);
        let cursor = Cursor {
            row: screen.cursor_row() - above,
            is_shown: !self.is_hidden,
        };
        let input = self.without_box(&mut shown, Some(cursor));
        let has_box = input.is_some();
        let is_full = {
            let is_near = |last: Option<usize>, end: usize, margin: usize| {
                last.is_some_and(|last| last + 1 + margin >= end)
            };
            let first = shown.iter().position(|row| !row.is_empty());
            let last = last_of(&shown);
            let is_above = |input: InputBox| is_near(last, input.top, ABOVE_BOX);
            first.is_some_and(|first| first <= MARGIN)
                && is_near(end, shown.len(), MARGIN)
                && input.is_none_or(is_above)
        };
        let open = (!self.is_hidden).then_some(screen.cursor_row());
        let rows = rows_of(texts(from..above).chain(shown), from, above, open);
        (rows, is_full, has_box)
    }

    /// Compares the picture with what is known. `ends`: it is the last one.
    fn look(&mut self, now: u64, ends: bool, is_marked: bool) -> Vec<String> {
        let is_urgent = ends || self.room() < ROOM;
        let is_drawing = self.drawing.is_some_and(|since| now < since + DRAWING);
        if is_drawing && !is_urgent {
            return Vec::new();
        }
        self.unseen = 0;
        self.drawn_first = None;
        let lost = self.terminal.take_lost();
        let [normal, _] = self.drawn.as_mut().expect("it draws");
        normal.base = normal.base.saturating_sub(lost);
        let above = self.terminal.shown().rows_above();
        let from = self.side().base.min(above);
        let (rows, is_full, has_box) = self.picture(self.terminal.shown(), from);
        let side = self.side();
        if rows.is_empty() && side.known.iter().any(Known::is_shown) {
            // However it was done.
            side.erased.get_or_insert(now);
        }
        let is_again = side.erased.is_some();
        let is_over = is_urgent || self.is_over(now);
        let drawn = self.fed;
        let side = self.side();
        let look = Look {
            now,
            drawn,
            // What is written again begins at the top.
            from: Some(if is_again { above } else { from }),
            is_full,
            is_marked,
            has_box,
            is_again,
            is_resized: side.resized,
            is_over,
            ends,
        };
        let Some(given) = side.look(rows, look) else {
            return Vec::new();
        };
        side.base = above;
        given
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    /// Follows from the end of `seed`.
    fn follow(seed: &str) -> Rows {
        let mut terminal = Terminal::new(10, 40, KEPT);
        terminal.feed(seed.as_bytes());
        Rows::new(terminal, "claude", seed.as_bytes())
    }

    fn numbered(rows: std::ops::Range<usize>) -> Vec<String> {
        rows.map(|i| format!("row {i}")).collect()
    }

    fn lines(rows: &[String]) -> String {
        rows.iter().flat_map(|row| [row, "\r\n"]).collect()
    }

    /// More rows than are kept.
    const FULL: usize = KEPT + 5_000;

    #[test]
    fn a_row_is_new_once_it_is_complete_however_many_there_are() {
        let mut rows = follow("before\r\n");
        let all = numbered(0..2 * FULL);
        let (first, rest) = all.split_at(20);
        assert_eq!(rows.feed(lines(first).as_bytes(), 0), first);
        assert_eq!(rows.feed(lines(rest).as_bytes(), 0), rest);
        // The history is full by now, and stays so.
        assert_eq!(rows.feed(b"working 1\rworking 2", 0), [""; 0]);
        assert_eq!(rows.feed(b"\r\x1b[Kdone\r\n\r\n", 0), ["done", ""]);
        // Each byte can be a row.
        assert_eq!(rows.feed(&[b'\n'; 60_000], 0).len(), 60_000);
    }

    #[test]
    fn a_character_that_a_read_cuts_in_two_goes_on_after_a_resize() {
        for screen in ["\x1b[H", "\x1b[?1049h\x1b[H"] {
            let mut rows = follow(screen);
            let text = "… goes on\r\n".as_bytes();
            assert_eq!(rows.feed(&text[..2], 0), [""; 0]);
            assert_eq!(rows.resize((12, 40), 100), [""; 0]);
            assert_eq!(rows.feed(&text[2..], 100), [""; 0]);
            assert_eq!(rows.wait(5_000), ["… goes on"]);
        }
    }

    #[test]
    fn no_row_is_lost_however_many_empty_ones_push_it_out() {
        let mut rows = follow("\x1b[H");
        let empty = format!("\r{}", "\n".repeat(7_000));
        let shown = numbered(0..9).join(&empty);
        let new = rows.feed(format!("\x1b[?25l{shown}{empty}\x1b[?25h").as_bytes(), 0);
        assert_eq!(new.join("\n"), numbered(0..9).join("\n\n"));
    }

    #[test]
    fn a_full_screen_counts_as_it_is_in_the_end() {
        let mut rows = follow("before\r\n");
        let state = |i| format!("\x1b[H{}", format!("state {i}\x1b[K\r\n").repeat(8));
        let states: String = (0..400).map(state).collect();
        let text = format!("{}\x1b[?1049h{states}", "x\r\n".repeat(5_000));
        assert_eq!(rows.feed(text.as_bytes(), 0), ["x"; 5_000]);
        assert_eq!(rows.wait(1_500), ["state 399"; 8]);
        assert_eq!(rows.feed(b"\x1b[?1049l", 2_000), [""; 0]);
    }

    #[test]
    fn all_that_comes_after_a_clear_is_new() {
        let mut rows = follow(&lines(&numbered(0..1_000)));
        let next = format!("\x1b[2J\x1b[3J\x1b[H{}", lines(&numbered(2_000..2_040)));
        assert_eq!(rows.feed(next.as_bytes(), 0), [""; 0]);
        // Now it is clear that the old ones do not come back.
        assert_eq!(rows.wait(500), numbered(2_000..2_031));
        assert_eq!(rows.wait(1_500), numbered(2_031..2_040));
    }

    #[test]
    fn a_long_history_that_is_cleared_and_drawn_again_is_not_new() {
        let old = lines(&numbered(0..18_000));
        let mut rows = follow(&old);
        let again = format!("\x1b[2J\x1b[3J\x1b[H{old}new\r\n");
        assert_eq!(rows.feed(again.as_bytes(), 0), [""; 0]);
        assert_eq!(rows.wait(1_500), ["new"]);
    }

    #[test]
    fn a_log_can_be_too_long_from_the_start() {
        let mut rows = follow(&"an old one\r\n".repeat(FULL));
        assert_eq!(rows.feed(b"a new one\r\n", 0), ["a new one"]);
        assert_eq!(rows.feed(b"another\r\n", 0), ["another"]);
    }

    #[test]
    fn a_row_that_scrolls_above_a_footer_is_given_once() {
        let mut rows = follow("\x1b[10;1Hfooter\x1b[1;8r\x1b[H");
        let all = numbered(0..2 * FULL);
        let (first, rest) = all.split_at(500);
        let mut given = rows.feed(lines(first).as_bytes(), 0);
        given.extend(rows.feed(lines(rest).as_bytes(), 0));
        given.extend(rows.wait(PAUSE));
        // Seven are on the screen, where they can still change.
        let (above, shown) = all.split_at(all.len() - 7);
        assert_eq!(given, above);
        assert_eq!(rows.wait(STILL), shown);
    }

    #[test]
    fn a_row_that_is_written_again_after_it_was_cleared_is_not_new() {
        // The first of those that are known can be one that is there often.
        let old: String = numbered(0..500)
            .iter()
            .flat_map(|row| [row, "\r\ndone\r\n"])
            .collect();
        let mut rows = follow(&old);
        let clear = "\x1b[2J\x1b[3J\x1b[H";
        let again = format!("{clear}{old}new 1\r\nnew 2\r\n");
        assert_eq!(rows.feed(again.as_bytes(), 0), [""; 0]);
        assert_eq!(rows.wait(1_500), ["new 1", "new 2"]);
        // For good: what comes later is new.
        assert_eq!(rows.feed(clear.as_bytes(), 2_000), [""; 0]);
        assert_eq!(rows.wait(4_000), [""; 0]);
        assert_eq!(rows.feed(b"row 0\r\nafter\r\n", 5_000), [""; 0]);
        assert_eq!(rows.wait(6_500), ["row 0", "after"]);
    }

    #[test]
    fn a_history_that_is_longer_than_what_is_known_of_it_is_not_new_when_it_is_drawn_again() {
        let mut rows = follow("\x1b[H");
        let all = numbered(0..3_000);
        let mut given = rows.feed(lines(&all).as_bytes(), 0);
        given.extend(rows.wait(1_500));
        assert_eq!(given, all);
        let again = format!("\x1b[2J\x1b[3J\x1b[H{}new\r\n", lines(&all));
        assert_eq!(rows.feed(again.as_bytes(), 2_000), [""; 0]);
        assert_eq!(rows.wait(3_500), ["new"]);
    }

    #[test]
    fn the_last_2000_rows_below_a_title_that_stays_are_known() {
        let page = |from: usize| {
            let rows = numbered(from..from + 8).join("\x1b[K\r\n");
            format!("\x1b[?25l\x1b[Htitle\x1b[K\r\n{rows}\x1b[K\r\n\x1b[?25h")
        };
        let mut rows = follow("\x1b[H");
        // It begins with two rows: nothing is above them.
        let mut given = rows.feed(b"\x1b[?25l\x1b[Htitle\r\nrow 0\r\n\x1b[?25h", 0);
        given.extend(rows.wait(1_500));
        let mut now = 0;
        let mut shown = |from: usize| {
            now += 5_000;
            let mut given = rows.feed(page(from).as_bytes(), now);
            given.extend(rows.wait(now + 1_500));
            given
        };
        given.extend((0..300).flat_map(|i| shown(8 * i)));
        assert_eq!(given[0], "title");
        assert_eq!(given[1..], numbered(0..2_400));
        // Somebody has looked back very far: as far as it knows, a bit farther, and far beyond.
        assert_eq!(shown(480), [""; 0]);
        assert_eq!(shown(396), [""; 0]);
        assert_eq!(shown(0), numbered(0..8));
    }

    #[test]
    fn a_long_history_is_not_lost_behind_another_screen() {
        let mut rows = follow(&lines(&numbered(0..FULL)));
        assert_eq!(rows.feed(b"typed\x1b[?1049h\x1b[Hpage 1", 0), ["typed"]);
        let new = numbered(FULL..FULL + 20);
        let back = format!("\x1b[?1049l\r\n{}", lines(&new));
        let mut want = vec!["page 1".to_string()];
        want.extend_from_slice(&new[..11]);
        let mut given = rows.feed(back.as_bytes(), 1_000);
        given.extend(rows.wait(1_000 + PAUSE));
        assert_eq!(given, want);
        assert_eq!(rows.wait(2_500), new[11..]);
    }

    /// The bytes of a step of tests/fixtures/follow.json.
    fn written(step: &Value, height: usize) -> Vec<u8> {
        let text = step["text"].as_str().unwrap_or_default();
        let mut all = text.replace('\n', "\r\n").replace('␛', "\x1b");
        for picture in step["draws"].as_array().into_iter().flatten() {
            all += &drawn(picture, height);
            // Each is long enough to be looked at by itself.
            all += &("\x1b[m".repeat(height * ROW / 3) + "\x1b[?25h");
        }
        if step["draw"].is_array() {
            all += &drawn(&step["draw"], height);
        }
        all.into_bytes()
    }

    fn drawn(rows: &Value, height: usize) -> String {
        let rule = "──────────";
        let input = [rule, "❯ ", rule, "  ? for shortcuts"];
        let rows = rows.as_array().unwrap().iter();
        let rows = rows.flat_map(|row| match row.as_str().unwrap() {
            "▣" => input.to_vec(),
            row => vec![row],
        });
        let mut rows: Vec<&str> = rows.collect();
        assert!(rows.len() <= height);
        rows.resize(height, "");
        let place = |(at, row)| format!("\x1b[{};1H\x1b[2K{row}", at + 1);
        rows.into_iter().enumerate().map(place).collect()
    }

    #[test]
    fn a_program_that_draws_is_followed_by_its_text() {
        let text = include_str!("../../../tests/fixtures/follow.json");
        let examples: Value = serde_json::from_str(text).unwrap();
        for case in examples["cases"].as_array().unwrap() {
            let size_of = |of: &Value| {
                let number = |at: usize| of["size"][at].as_u64().map(|number| number as usize);
                Some((number(0)?, number(1)?))
            };
            let mut size = size_of(case).unwrap();
            let mut terminal = Terminal::new(size.0, size.1, KEPT);
            let seed = written(&case["seed"], size.0);
            terminal.feed(&seed);
            let cli = case["cli"].as_str().unwrap_or("claude");
            let mut rows = Rows::new(terminal, cli, &seed);
            let mut now = 0;
            for step in case["steps"].as_array().unwrap() {
                now = step["at"].as_u64().unwrap();
                let mut new = Vec::new();
                if let Some(other) = size_of(step) {
                    size = other;
                    new = rows.resize(size, now);
                }
                let bytes = written(step, size.0);
                match bytes.is_empty() {
                    true => new.extend(rows.wait(now)),
                    false => new.extend(rows.feed(&bytes, now)),
                }
                if !bytes.is_empty() && step["more"].is_null() {
                    new.extend(rows.wait(now + PAUSE));
                }
                assert_eq!(Value::from(new), step["gives"], "{} at {now}", case["name"]);
            }
            let new = match case["left"].as_str() {
                Some(text) => rows.finish_with(text, now).map_or(Value::Null, Value::from),
                None => Value::from(rows.finish(now)),
            };
            assert_eq!(new, case["end"], "{} at the end", case["name"]);
        }
    }
}
