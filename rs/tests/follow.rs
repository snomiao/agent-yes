//! `ay tail -f` and `--until`: how they end, whoever ends them.
#![cfg(unix)]

mod stand_in;

use stand_in::Agent;
use std::io::{BufRead, BufReader, Read};
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

#[test]
fn a_signal_ends_it_with_the_row_that_has_begun() {
    for signal in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP] {
        let agent = Agent::showing("one\r\n");
        let follower = agent.ay("tail", &["-f"]);
        assert_eq!(follower.next(), "one");
        // What it prints before it follows is of the log as it was then.
        std::thread::sleep(Duration::from_millis(300));
        agent.shows("two\r\nthr");
        assert_eq!(follower.next(), "two");
        follower.signal(signal);
        let ended = follower.end();
        assert_eq!((ended.code, ended.lines), (Some(0), vec!["thr".into()]));
    }
}

#[test]
fn a_wait_that_is_stopped_found_nothing() {
    let agent = Agent::showing("one\r\n");
    let wait = agent.ay("tail", &["--until", "two", "-q"]);
    std::thread::sleep(Duration::from_millis(500));
    wait.signal(libc::SIGTERM);
    let ended = wait.end();
    assert_eq!((ended.code, ended.lines), (Some(2), vec![]));
    let said: Vec<&str> = ended.stderr.lines().skip(1).collect();
    assert_eq!(
        said,
        [
            "waiting for \"two\"… (Ctrl-C / SIGTERM to stop)",
            "[until] stopped before a match",
        ]
    );
}

#[test]
fn it_ends_when_nobody_reads_it_any_more() {
    // The text that nobody reads any more is found all the same.
    let wait = |text| ["--until", text];
    for (options, code) in [
        (&["-f"][..], 0),
        (&wait("never"), 2),
        (&wait("two"), 0),
        (&wait("three"), 0),
    ] {
        let agent = Agent::showing("one\r\n");
        let mut follower = agent.ay("tail", options);
        assert_eq!(follower.next(), "one");
        follower.stop_reading();
        std::thread::sleep(Duration::from_millis(300));
        // The reader notices with the next line, and the follower with the one after.
        agent.shows("two\r\n");
        std::thread::sleep(Duration::from_millis(300));
        agent.shows("three\r\n");
        assert_eq!(follower.end().code, Some(code), "{options:?}");
    }
}

#[test]
fn what_the_reader_that_is_gone_did_not_get_is_found_too() {
    let many = "a row of a long log\r\n".repeat(12_000);
    let agent = Agent::showing(&format!("{many}found\r\n"));
    let options = ["--until", "found", "--match-backlog", "-n", "12000"];
    let mut wait = agent.ay("tail", &options);
    assert_eq!(wait.next(), "a row of a long log");
    wait.stop_reading();
    assert_eq!(wait.end().code, Some(0));

    // In what an agent leaves at its end.
    let mut agent = Agent::showing("one\r\n");
    let (reader, writer) = std::io::pipe().unwrap();
    let wait = agent.ay_into(OwnedFd::from(writer).into(), "tail", &["--until", "found"]);
    let mut rows = BufReader::new(reader).lines().map(Result::unwrap);
    assert_eq!(rows.next().as_deref(), Some("one"));
    drop(rows);
    agent.ends("one\nlast words\nfound\n");
    assert_eq!(wait.end().code, Some(0));
}

#[test]
fn a_cursor_that_was_saved_in_a_long_log_is_where_it_was() {
    let editor = "\x1b[2J\x1b[Hprompt:\r\nlast job: DONE\r\nfooter\x1b[1;8H\x1b[?1049h";
    let agent = Agent::showing(&("an old one\r\n".repeat(21_000) + editor));
    let options = ["--until", "DONE", "--timeout", "2s", "-n", "1"];
    let wait = agent.ay("tail", &options);
    std::thread::sleep(Duration::from_millis(1000));
    agent.shows("\x1b[?1049l");
    assert_eq!(wait.end().code, Some(2));
}

#[test]
fn it_ends_although_nobody_takes_what_it_prints() {
    for (options, code) in [(&["-f"][..], 0), (&["--until", "never"], 2)] {
        let agent = Agent::showing(&"a row of a long log\r\n".repeat(40_000));
        let (mut reader, writer) = UnixStream::pair().unwrap();
        let options = [options, &["-n", "40000"]].concat();
        let follower = agent.ay_into(OwnedFd::from(writer).into(), "tail", &options);
        reader.read_exact(&mut [0]).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        follower.signal(libc::SIGINT);
        assert_eq!(follower.end().code, Some(code), "{options:?}");
        drop(reader);
    }
}

#[test]
fn a_slow_reader_gets_everything() {
    let agent = Agent::showing(&"a row of a long log\r\n".repeat(20_000));
    let (reader, writer) = std::io::pipe().unwrap();
    // As a program that has the pipe too can leave it.
    // SAFETY: the flags of a descriptor that `writer` holds open.
    unsafe { libc::fcntl(writer.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) };
    let options = ["--until", "never", "-n", "20000"];
    let wait = agent.ay_into(OwnedFd::from(writer).into(), "tail", &options);
    let mut rows = BufReader::new(reader).lines().map(Result::unwrap);
    assert_eq!(rows.next().as_deref(), Some("a row of a long log"));
    std::thread::sleep(Duration::from_millis(1000));
    agent.shows("the last one\r\n");
    assert_eq!(rows.nth(19_999).as_deref(), Some("the last one"));
    wait.signal(libc::SIGINT);
    assert_eq!(wait.end().code, Some(2));
}

#[test]
fn a_session_that_is_text_is_printed_as_it_comes() {
    let agent = Agent::saying("you: hi\n");
    let follower = agent.ay("tail", &["-f"]);
    assert_eq!(follower.next(), "you: hi");
    std::thread::sleep(Duration::from_millis(300));
    agent.shows("agent: hel");
    std::thread::sleep(Duration::from_millis(200));
    agent.shows("lo\nyou: th");
    assert_eq!(follower.next(), "agent: hello");
    follower.signal(libc::SIGINT);
    let ended = follower.end();
    assert_eq!((ended.code, ended.lines), (Some(0), vec!["you: th".into()]));
}

/// A whole screen with an input box, as an agent draws it: the cursor never passes a
/// row.
fn screen(rows: &[&str]) -> String {
    let rule = "──────────";
    let input = [rule, "❯ ", rule];
    let rows = rows.iter().chain(&input).enumerate();
    let rows = rows.map(|(at, row)| format!("\x1b[{};1H\x1b[K{row}", at + 1));
    format!("\x1b[?25l{}\x1b[?25h", rows.collect::<String>())
}

#[test]
fn a_row_on_the_screen_of_a_program_that_draws_is_found() {
    let agent = Agent::showing(&format!("\x1b[?1049h{}", screen(&["● Read a file"])));
    let wait = agent.ay("tail", &["--until", "done", "-q"]);
    std::thread::sleep(Duration::from_millis(500));
    // It is typed there, and that is no answer.
    agent.shows("\x1b[3;1H❯ is it done?");
    std::thread::sleep(Duration::from_millis(2000));
    for text in ["● All", "● All is", "● All is done"] {
        agent.shows(&screen(&["● Read a file", "", text]));
        std::thread::sleep(Duration::from_millis(100));
    }
    let ended = wait.end();
    assert_eq!(ended.lines, ["● All is done"], "{}", ended.stderr);
    assert_eq!(ended.code, Some(0));
}

#[test]
fn what_is_drawn_again_for_another_size_is_not_new() {
    let agent = Agent::showing("");
    agent.has_size(10, 40);
    let (begin, end) = ("one row that is longer than", "the other size has room for");
    agent.shows(&screen(&["first", begin, end]));
    let follower = agent.ay("tail", &["-f"]);
    while !follower.next().starts_with("❯") {}
    std::thread::sleep(Duration::from_millis(300));
    agent.has_size(12, 80);
    let old = format!("{begin} {end}");
    agent.shows(&format!("\x1b[2J{}", screen(&["first", &old, "a new one"])));
    let next = std::iter::repeat_with(|| follower.next());
    let new = next.skip_while(|row| row.starts_with('─')).next();
    assert_eq!(new.as_deref(), Some("a new one"));
    follower.signal(libc::SIGINT);
    let ended = follower.end();
    assert_eq!((ended.code, ended.lines), (Some(0), vec![]));
}

/// So many take some time to draw.
const ROWS: usize = 1_000_000;
fn many_rows() -> String {
    (0..ROWS).map(|i| format!("row {i}\r\n")).collect()
}

#[test]
fn it_ends_soon_after_its_time_is_up_and_with_a_whole_row() {
    for is_gone in [false, true] {
        let mut agent = Agent::showing("before\r\n");
        let wait = agent.ay("tail", &["--until", "never", "--timeout", "2s"]);
        assert_eq!(wait.next(), "before");
        let start = Instant::now();
        agent.shows(&many_rows());
        if is_gone {
            agent.dies();
        }
        let ended = wait.end();
        // Two seconds, and one for what it had begun to read.
        let took = start.elapsed();
        assert!(took < Duration::from_secs(6), "{took:?}");
        assert!(!ended.lines.is_empty());
        // A fast machine is done before the time is up.
        let is_all = ended.lines.len() == ROWS;
        let code = if is_gone && is_all { 1 } else { 2 };
        assert_eq!(ended.code, Some(code), "{}", ended.stderr);
        let rows = ended.lines.iter().enumerate();
        let wrong: Vec<_> = rows
            .filter(|(i, row)| **row != format!("row {i}"))
            .take(3)
            .collect();
        assert_eq!(wrong, []);
    }
}
