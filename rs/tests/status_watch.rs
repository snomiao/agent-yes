//! `ay status --watch` and `--wait` while an agent's screen changes: what is
//! printed, how a watch ends, and what the JavaScript gets when only it can
//! answer.
#![cfg(unix)]

mod stand_in;

use serde_json::Value;
use stand_in::{Agent, Running};
use std::time::{Duration, Instant, SystemTime};

const WORKING: &str = "✻ Baking… (12s · esc to interrupt)\r\n";
/// On a screen of its own, as the "esc to interrupt" goes when an agent asks.
const QUESTION: &str = "\x1b[2J\x1b[HDo you want to proceed?\r\n❯ 1. Yes\r\n  2. No\r\n";

fn status(agent: &Agent, options: &[&str]) -> Running {
    agent.ay("status", &[&["--interval", "0.5"], options].concat())
}

fn next(running: &Running) -> Value {
    serde_json::from_str(&running.next()).unwrap()
}

/// The agent's turn runs, and the last time between two of them was this one.
fn was_idle(agent: &Agent, start: u64, end: u64) {
    let activity = agent.path("home/.agent-yes/activity");
    std::fs::create_dir_all(&activity).unwrap();
    let turn = serde_json::json!({
        "agent_id": "0123456789ab", "state": "working", "since": end,
        "idle_start": start, "idle_end": end,
    });
    std::fs::write(
        activity.join(format!("{}.turn", agent.pid())),
        turn.to_string(),
    )
    .unwrap();
}

#[test]
fn a_watch_prints_what_changes_until_ctrl_c() {
    let agent = Agent::showing(WORKING);
    let watch = status(&agent, &["--watch"]);
    let first = next(&watch);
    assert_eq!(first["state"], "active");
    assert_eq!(first["activity"], "✳ Baking…");
    assert!(first["ts"].as_u64().unwrap() > 1_700_000_000_000);
    // Nothing for a log that only grew.
    agent.shows("\r");
    std::thread::sleep(Duration::from_millis(1500));
    agent.shows(QUESTION);
    let second = next(&watch);
    assert_eq!(second["state"], "needs_input");
    assert!(second["question"].as_str().unwrap().contains("1. Yes"));

    watch.signal(libc::SIGINT);
    let ended = watch.end();
    assert_eq!(ended.code, Some(0), "{}", ended.stderr);
    let pid = agent.pid();
    assert_eq!(
        ended.stderr,
        format!("watching pid {pid} every 0.5s… (Ctrl-C to stop)\n")
    );
}

#[test]
fn a_wait_ends_with_a_turn_that_ended_between_two_looks() {
    let agent = Agent::showing(WORKING);
    let epoch = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH);
    let now = epoch.unwrap().as_millis() as u64;
    let before = (now - 60_000, now - 50_000);
    for (start, end) in [before, (now + 60_000, now + 61_499)] {
        was_idle(&agent, start, end);
        let wait = status(&agent, &["--wait-idle", "--timeout", "1s"]);
        assert_eq!(wait.end().code, Some(2), "{start} to {end}");
    }

    let waits = [
        status(&agent, &["--wait-idle"]),
        status(&agent, &["--wait"]),
    ];
    std::thread::sleep(Duration::from_millis(700));
    was_idle(&agent, now + 60_000, now + 61_500);
    for wait in waits {
        assert_eq!(next(&wait)["state"], "active");
        assert_eq!(wait.end().code, Some(0));
    }

    // The part of the wait that another `ay` did counts.
    was_idle(&agent, before.0, before.1);
    let waited = serde_json::json!({ "pid": agent.pid(), "ms": 3_600_000 });
    let wait = agent.ay_after(&waited, "status", &["--wait"]);
    assert_eq!(next(&wait)["state"], "active");
    assert_eq!(wait.end().code, Some(0));
}

#[test]
fn a_watch_that_nobody_reads_ends() {
    let agent = Agent::showing(WORKING);
    let mut watch = status(&agent, &["-w"]);
    watch.next();
    watch.stop_reading();
    // The reader notices with the next line, and the watch with the one after.
    agent.shows(QUESTION);
    std::thread::sleep(Duration::from_millis(1500));
    agent.shows("\x1b[2J\x1b[HDone.\r\n");
    assert_eq!(watch.end().code, Some(1));
}

#[test]
fn the_javascript_gets_the_rest_of_a_wait_and_not_a_new_one() {
    let agent = Agent::showing(WORKING);
    let pid = agent.pid();
    let start = Instant::now();
    let wait = status(&agent, &["--wait", "--timeout", "1h"]);
    let watch = status(&agent, &["--watch"]);
    assert_eq!(next(&watch)["state"], "active");
    std::thread::sleep(Duration::from_millis(1200));
    agent.gets_an_odd_note();

    let waited = next(&wait);
    assert_eq!(waited["pid"], pid);
    let ms = waited["ms"].as_f64().unwrap();
    assert!(
        ms > 500.0 && ms < start.elapsed().as_secs_f64() * 1000.0,
        "{ms}"
    );
    assert_eq!(waited.get("printed"), None);

    let watched = next(&watch);
    assert_eq!(watched["pid"], pid);
    let printed = serde_json::json!({
        "state": "active", "activity": "✳ Baking…", "question": null,
    });
    assert_eq!(watched["printed"], printed);
}

#[test]
fn a_watch_goes_on_where_another_ay_left_it() {
    let agent = Agent::showing(WORKING);
    let mut waited = serde_json::json!({
        "pid": agent.pid(), "ms": 3_600_000,
        "printed": { "state": "active", "activity": "✳ Baking…", "question": null },
    });
    let watch = agent.ay_after(&waited, "status", &["--watch", "--interval", "0.5"]);
    std::thread::sleep(Duration::from_millis(1200));
    agent.shows(QUESTION);
    // That it works was printed already.
    let line = next(&watch);
    assert_eq!(line["state"], "needs_input");
    agent.gets_an_odd_note();
    let left = next(&watch);
    assert!(left["ms"].as_f64().unwrap() > 3_601_000.0, "{left}");
    waited["printed"] = serde_json::json!({
        "state": "needs_input", "activity": line["activity"], "question": line["question"],
    });
    waited["ms"] = left["ms"].clone();
    assert_eq!(left, waited);
    assert_eq!(watch.end().stderr, "");
}
