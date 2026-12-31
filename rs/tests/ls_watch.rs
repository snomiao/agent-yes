//! `ay ls --watch`: what it prints, how it ends, and what the JavaScript gets
//! when only that can go on.
#![cfg(unix)]

mod stand_in;

use serde_json::{json, Value};
use stand_in::{Agent, Running};
use std::io::Write;
use std::process::Stdio;
use std::time::{Duration, Instant, SystemTime};

const WORKING: &str = "✻ Baking… (12s · esc to interrupt)\r\n";
const QUESTION: &str = "\x1b[2J\x1b[HDo you want to proceed?\r\n❯ 1. Yes\r\n  2. No\r\n";

fn next(watch: &Running) -> Value {
    let mut line: Value = serde_json::from_str(&watch.next()).unwrap();
    let ts = line.as_object_mut().unwrap().remove("ts").unwrap();
    assert!(ts.as_u64().unwrap() > 1_700_000_000_000);
    line
}

fn registers(agent: &Agent, record: &Value) {
    let path = agent.path("home/.agent-yes/pids.jsonl");
    let mut file = std::fs::OpenOptions::new().append(true).open(path).unwrap();
    writeln!(file, "{record}").unwrap();
}

#[test]
fn it_prints_each_change_until_it_is_ended() {
    for signal in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP] {
        let agent = Agent::showing(WORKING);
        let pid = agent.pid();
        let watch = agent.ay("ls", &["--watch"]);
        let line = |state: &str, question: Value, before: Value| {
            json!({
                "pid": pid, "cli": "claude", "cwd": "/repo/alpha",
                "state": state, "question": question, "prev_state": before,
            })
        };
        assert_eq!(next(&watch), line("active", Value::Null, Value::Null));
        // The same state again is no news.
        agent.shows("\r");
        std::thread::sleep(Duration::from_millis(700));
        agent.shows(QUESTION);
        let asks = next(&watch);
        let question = asks["question"].clone();
        assert!(question.as_str().unwrap().contains("1. Yes"));
        assert_eq!(asks, line("needs_input", question, json!("active")));

        // It is gone, and nobody wrote that down.
        drop(agent);
        assert_eq!(
            next(&watch),
            line("stopped", Value::Null, json!("needs_input"))
        );
        watch.signal(signal);
        let ended = watch.end();
        assert_eq!((ended.code, ended.lines), (Some(0), vec![]));
        assert_eq!(ended.stderr, "watching agents… (Ctrl-C to stop)\n");
    }
}

#[test]
fn it_prints_that_a_turn_is_over_before_the_log_is_quiet_for_long() {
    let agent = Agent::showing("Done.\r\n");
    let mut open = std::fs::File::options();
    let log = open.append(true).open(agent.path("alpha.raw.log")).unwrap();
    log.set_modified(SystemTime::now() - Duration::from_secs(5))
        .unwrap();
    let epoch = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH);
    let since = epoch.unwrap().as_millis() as u64 - 5000;
    agent.has_turn(&json!({ "state": "working", "since": since }));
    let watch = agent.ay("ls", &["--watch"]);
    assert_eq!(next(&watch)["state"], "active");

    let start = Instant::now();
    agent.has_turn(&json!({ "state": "idle", "since": since }));
    let line = next(&watch);
    // Whether anybody reads its input is asked only of an idle agent. Nobody does.
    assert_eq!(line["state"], "unreachable");
    assert_eq!(line["prev_state"], "active");
    // All agents are looked at again only after half a minute.
    assert!(start.elapsed() < Duration::from_secs(12));
}

#[test]
fn it_ends_when_nobody_reads_it_any_more() {
    let agent = Agent::showing(WORKING);
    let mut watch = agent.ay("ls", &["-w"]);
    watch.next();
    watch.stop_reading();
    // The reader notices with the next line, and the watch with the one after.
    agent.shows(QUESTION);
    std::thread::sleep(Duration::from_millis(1000));
    agent.shows("\x1b[2J\x1b[HDone.\r\n");
    assert_eq!(watch.end().code, Some(0));
}

#[test]
fn the_javascript_goes_on_from_what_was_printed() {
    let agent = Agent::showing(WORKING);
    let pid = agent.pid();
    let watch = agent.ay("ls", &["--watch"]);
    let mut first = next(&watch);
    registers(&agent, &json!({ "pid": pid, "title": 5 }));
    std::thread::sleep(Duration::from_millis(700));
    registers(&agent, &json!({ "pid": pid, "cli": 5 }));
    let told: Value = serde_json::from_str(&watch.next()).unwrap();
    first.as_object_mut().unwrap().remove("prev_state");
    assert_eq!(told, json!({ "agents": [first] }));
}

#[test]
fn a_log_change_rechecks_the_observed_workdir() {
    check_workdir_filter(true);
    check_workdir_filter(false);
}

fn check_workdir_filter(by_keyword: bool) {
    let agent = Agent::showing(WORKING);
    let scope = agent.path("scope");
    std::fs::create_dir(&scope).unwrap();
    let sample = agent.path(&format!("home/.agent-yes/workdir/{}.json", agent.pid()));
    std::fs::create_dir_all(sample.parent().unwrap()).unwrap();
    let record = json!({ "workdir": scope, "agent_id": "0123456789ab", "at": 1234 });
    std::fs::write(&sample, record.to_string()).unwrap();
    let watch = if by_keyword {
        agent.run(Stdio::piped(), &["ls", "--watch", "scope"])
    } else {
        agent.run(
            Stdio::piped(),
            &["ls", "--watch", "--cwd", scope.to_str().unwrap()],
        )
    };
    assert_eq!(next(&watch)["state"], "active");
    // Only the sample and the log change. The spawn directory is outside the filter.
    std::fs::remove_file(sample).unwrap();
    agent.shows(QUESTION);
    let gone = next(&watch);
    assert_eq!(gone["prev_state"], "active");
    assert_eq!(gone["state"], "stopped");
    assert_eq!(gone["question"], Value::Null);
    watch.signal(libc::SIGTERM);
    assert!(watch.end().lines.is_empty());
}

fn add_many_agents(agent: &Agent) {
    let registry = agent.path("home/.agent-yes/pids.jsonl");
    let mut rows = std::fs::read(&registry).unwrap();
    for other in 1..=150 {
        let record = json!({
            "pid": 5_000_000 + other, "cli": "claude", "cwd": format!("/{}", "x".repeat(1000)),
            "status": "exited", "started_at": 1_700_000_000_000_u64,
        });
        writeln!(rows, "{record}").unwrap();
    }
    // The watch must see the new list in a single snapshot.
    let tmp = registry.with_extension("tmp");
    std::fs::write(&tmp, rows).unwrap();
    std::fs::rename(tmp, registry).unwrap();
}

#[test]
fn an_oversized_baseline_is_left_to_javascript_before_printing() {
    let agent = Agent::showing(WORKING);
    add_many_agents(&agent);
    let watch = agent.run(Stdio::piped(), &["ls", "--watch", "--all"]);
    // Even a present but empty value would suppress the initial JS banner.
    assert_eq!(watch.next(), "unset");
    assert_eq!(watch.end().stderr, "");
}

#[test]
fn when_the_list_outgrows_the_handover_javascript_gets_the_last_printed_snapshot() {
    let agent = Agent::showing(WORKING);
    let watch = agent.run(Stdio::piped(), &["ls", "--watch", "--all"]);
    let mut first = next(&watch);
    first.as_object_mut().unwrap().remove("prev_state");
    add_many_agents(&agent);
    let told: Value = serde_json::from_str(&watch.next()).unwrap();
    assert_eq!(told, json!({ "agents": [first] }));
    assert!(watch.end().lines.is_empty());
}

#[test]
fn it_leaves_what_another_ay_began_to_the_javascript() {
    let agent = Agent::showing(WORKING);
    let waited = json!({ "agents": [] });
    let ended = agent.ay_after(&waited, "ls", &["--watch"]).end();
    assert_eq!(ended.lines, [waited.to_string()]);
    assert_eq!(ended.stderr, "");
}
