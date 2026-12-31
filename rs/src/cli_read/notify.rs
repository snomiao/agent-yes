//! `ay notify`: an agent reads what became of those it started, as the daemon
//! `ay notifyd` saw it. (`cmdNotify` and `cmdNotifyd` in ts/subcommands.ts,
//! ts/notifyInbox.ts, ts/notifyStore.ts and ts/notifyDaemon.ts.)

use super::follow::{end_on_signals, printed_in_vain, was_stopped};
use super::js::{self, Js, JsObj, Parsed};
use super::*;
use crate::git_look::printed;
use crate::identity::raw_hostname;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

/// `notifyHelp` in ts/subcommands.ts, written here by ts/frontDoor/corpus.ts.
const HELP: &str = include_str!("../ay-notify-help.txt");

/// A daemon that was silent for longer is gone (`OWNER_TTL_MS`).
const DAEMON_SILENT_MS: f64 = 30_000.0;

const SHAPE: Shape = Shape {
    flags: &[
        "--unread",
        "--ack",
        "--json",
        "--postmortem",
        "--no-ensure-daemon",
    ],
    texts: &["--consumer", "--interval"],
    counts: &["--parent", "--since", "--since-ts", "--started-at"],
};

const CURSOR: Shape = Shape {
    flags: &[],
    texts: &["--consumer"],
    counts: &["--parent"],
};

fn state_dir() -> PathBuf {
    global_dir().join("notify")
}

/// `sanitizeSegment`: a name as one part of a path.
fn segment(name: &str, otherwise: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        match c {
            'a'..='z' | 'A'..='Z' | '0'..='9' | '.' | '_' | '-' => out.push(c),
            _ => out.extend(std::iter::repeat_n('_', c.len_utf16())),
        }
    }
    match out.as_str() {
        "" | "." | ".." => otherwise.to_string(),
        _ => out,
    }
}

/// `atomicWrite`: nobody reads half of it, and nothing is said when it fails.
fn write_whole(file: &Path, text: &str) {
    let _ = file.parent().map(fs::create_dir_all);
    let mut new = file.as_os_str().to_owned();
    new.push(format!(".{}.tmp", std::process::id()));
    let new = PathBuf::from(new);
    if fs::write(&new, text)
        .and_then(|()| fs::rename(&new, file))
        .is_err()
    {
        let _ = fs::remove_file(&new);
    }
}

/// What the daemon wrote to one agent, and how far one reader is with it.
struct Inbox {
    parent: usize,
    file: PathBuf,
    cursor: PathBuf,
}

impl Inbox {
    /// `None`: whose it is to be was not said.
    fn of(argv: &Args) -> Native<Option<Self>> {
        let parent = match argv.count("--parent").filter(|pid| *pid > 0) {
            Some(pid) => pid,
            None => match std::env::var("AGENT_YES_PID") {
                Err(std::env::VarError::NotPresent) => return Ok(None),
                Ok(pid) if pid.is_empty() || pid == "0" => return Ok(None),
                Ok(pid) if is_count(&pid) => pid.parse().map_err(|_| OnlyJs)?,
                _ => return Err(OnlyJs),
            },
        };
        let host = segment(&raw_hostname(), "localhost");
        let reader = segment(argv.text("--consumer").unwrap_or("parent"), "parent");
        let cursors = state_dir().join("cursors").join(&host);
        Ok(Some(Inbox {
            parent,
            file: state_dir()
                .join("inbox")
                .join(host)
                .join(format!("{parent}.ndjson")),
            cursor: cursors
                .join(parent.to_string())
                .join(format!("{reader}.json")),
        }))
    }

    /// `readInbox`. Half a line at the end is not yet an event.
    fn events(&self) -> Native<Vec<JsObj>> {
        let Ok(raw) = fs::read(&self.file) else {
            return Ok(Vec::new());
        };
        let mut events = Vec::new();
        for line in String::from_utf8_lossy(&raw).split('\n').map(js::trim) {
            match js::parse(line) {
                Parsed::Value(Js::Obj(event)) if is_event(&event) => events.push(event),
                Parsed::Value(_) | Parsed::Invalid => {}
                Parsed::OnlyJs => return Err(OnlyJs),
            }
        }
        Ok(events)
    }

    fn read_so_far(&self) -> Native<f64> {
        let doc = json_file(&self.cursor)?;
        let seq = doc.and_then(|doc| finite(&doc, "seq"));
        Ok(seq.filter(|seq| *seq > 0.0).unwrap_or(0.0))
    }

    fn set_read(&self, seq: f64) {
        let doc = JsObj::new().with("seq", seq.floor().max(0.0));
        write_whole(&self.cursor, &Js::Obj(doc).stringify());
    }

    /// Never back: another reader of the same name can be further.
    fn acknowledge(&self, seq: f64) -> Native<()> {
        if seq > self.read_so_far()? {
            self.set_read(seq);
        }
        Ok(())
    }

    /// `resolveParentStartedAt`: when the agent of this inbox started, which
    /// tells it from an earlier one with its pid. `None`: there is none.
    fn owner(&self) -> Native<Option<f64>> {
        let Ok(parent) = u32::try_from(self.parent) else {
            return Ok(None); // No pid is that high.
        };
        let all = ListOpts {
            all: true,
            ..ListOpts::default()
        };
        let is_it = |r: &EnrichedRecord| {
            [Some(r.record.pid), r.record.wrapper_pid].contains(&Some(parent)) && r.is_alive()
        };
        let agents = list_records(None, &all)?;
        let mut found = agents.iter().filter(|r| is_it(r));
        let (Some(agent), None) = (found.next(), found.next()) else {
            return Ok(None);
        };
        Ok(finite(&agent.raw, "started_at").filter(|at| *at > 0.0))
    }
}

/// `isValidEvent`
fn is_event(event: &JsObj) -> bool {
    let is_number = |key| matches!(event.get(key), Some(Js::Num(_)));
    let is_text = |key| matches!(event.get(key), Some(Js::Str(_)));
    ["seq", "ts", "parent_pid", "child_pid"]
        .into_iter()
        .all(is_number)
        && ["host", "cli", "cwd", "state"].into_iter().all(is_text)
        && matches!(
            event.get("edge").and_then(Js::as_str),
            Some("needs_input" | "idle" | "exited")
        )
        && matches!(event.get("question"), Some(Js::Null | Js::Str(_)))
}

fn seq(event: &JsObj) -> f64 {
    event.get("seq").and_then(Js::as_f64).unwrap_or(0.0)
}

/// `--since-ts`
fn is_recent(event: &JsObj, argv: &Args) -> bool {
    let since = argv.count("--since-ts").unwrap_or(0) as f64;
    event.get("ts").and_then(Js::as_f64).unwrap_or(0.0) >= since
}

fn highest(events: &[JsObj]) -> f64 {
    events.iter().map(seq).fold(0.0, f64::max)
}

/// `printNotifyEvents`
fn shown(events: &[JsObj], as_json: bool) -> Native<String> {
    let mut out = String::new();
    for event in events {
        if as_json {
            out.push_str(&Js::Obj(event.clone()).stringify());
            out.push('\n');
            continue;
        }
        let text = |key: &str| match event.get(key).filter(|v| v.truthy()) {
            Some(value) => value.as_str().map(Some).ok_or(OnlyJs),
            None => Ok(None),
        };
        let number = |key| js::number(event.get(key).and_then(Js::as_f64).unwrap_or(0.0));
        out.push_str(&format!(
            "[{}] [{}] pid {} ({}) {}\n",
            number("seq"),
            text("edge")?.unwrap_or_default(),
            number("child_pid"),
            text("cli")?.unwrap_or_default(),
            text("cwd")?.unwrap_or_default(),
        ));
        if let Some(head) = text("git_head")? {
            out.push_str(&format!("      HEAD {head}\n"));
        }
        if let Some(question) = text("question")? {
            out.push_str(&format!("      Q: {question}\n"));
        }
        for line in text("tail")?.into_iter().flat_map(|tail| tail.split('\n')) {
            out.push_str(&format!("      | {line}\n"));
        }
    }
    Ok(out)
}

pub(super) fn notify(args: &[String]) -> Native<i32> {
    let (verb, rest) = match args.split_first() {
        Some((verb, rest)) => (verb.as_str(), rest),
        None => ("", args),
    };
    if verb == "help" || wants_help(args) {
        write_stdout(HELP);
        return Ok(0);
    }
    if verb == "cursor" {
        return cursor(rest);
    }
    if verb != "read" && verb != "watch" {
        write_stderr(
            "usage: ay notify <read|watch|cursor> [--parent <pid>] [--since <seq>] [--since-ts <ms>] [--unread] [--ack] [--json] [--postmortem]\n",
        );
        return Ok(1);
    }

    let argv = read_args(rest, &SHAPE)?;
    let Some(inbox) = Inbox::of(&argv)? else {
        return fail("notify", NO_PARENT);
    };
    let is_postmortem = argv.has("--postmortem");
    if is_postmortem && verb != "read" {
        return fail(
            "notify",
            "--postmortem is read-only — use `ay notify read --postmortem`",
        );
    }
    let owner = if is_postmortem {
        match owner_by_events(&inbox.events()?, argv.count("--started-at"))? {
            Ok(owner) => owner,
            Err(why) => return fail("notify", &why),
        }
    } else {
        inbox.owner()?
    };
    let Some(owner) = owner.or(is_postmortem.then_some(0.0)) else {
        let parent = inbox.parent;
        return fail(
            "notify",
            &format!(
                "cannot resolve identity for pid {parent} (no live agent record) — \
                 refusing to open the notification path (pass --parent for a live agent, \
                 or `ay notify read --postmortem --parent {parent}` to inspect a finished one)."
            ),
        );
    };
    if verb == "watch" {
        return watch(&inbox, owner, &argv);
    }

    let mut events = theirs(inbox.events()?, owner);
    if argv.has("--unread") {
        let read = inbox.read_so_far()?;
        events.retain(|event| seq(event) > read);
    } else {
        let since = argv.count("--since").unwrap_or(0) as f64;
        events.retain(|event| since == 0.0 || seq(event) > since);
        events.retain(|event| is_recent(event, &argv));
    }
    if let Some(code) = printed_in_vain(&shown(&events, argv.has("--json"))?) {
        return Ok(code); // and nothing is read yet
    }
    let highest = highest(&events);
    if argv.has("--ack") && highest > 0.0 {
        inbox.acknowledge(highest)?;
    }
    Ok(0)
}

const NO_PARENT: &str =
    "ay notify: not running inside an agent (no AGENT_YES_PID) — pass --parent <pid>";

/// Those for the agent that started then, not for an earlier one with its pid.
fn theirs(mut events: Vec<JsObj>, owner: f64) -> Vec<JsObj> {
    let is_theirs = |event: &JsObj| event.get("parent_started_at") == Some(&Js::Num(owner));
    events.retain(|event| owner <= 0.0 || is_theirs(event));
    events
}

/// `postmortemStartedAt`: whose events these are, when their agent is gone. With
/// several to choose from, the user has to say it.
fn owner_by_events(events: &[JsObj], asked: Option<usize>) -> Native<Result<Option<f64>, String>> {
    if let Some(asked) = asked.filter(|at| *at > 0) {
        return Ok(Ok(Some(asked as f64)));
    }
    let mut owners: Vec<f64> = Vec::new();
    for event in events {
        match event.get("parent_started_at") {
            None | Some(Js::Null) => {}
            Some(Js::Num(at)) if *at <= 0.0 || owners.contains(at) => {}
            Some(Js::Num(at)) => owners.push(*at),
            Some(_) => return Err(OnlyJs),
        }
    }
    if owners.len() < 2 {
        return Ok(Ok(owners.first().copied()));
    }
    owners.sort_by(f64::total_cmp);
    let each: Vec<String> = owners.into_iter().map(js::number).collect();
    Ok(Err(format!(
        "inbox holds edges from {} incarnations of this pid (started_at {}) — \
         pass --started-at <ms> to pick one.",
        each.len(),
        each.join(", ")
    )))
}

fn cursor(args: &[String]) -> Native<i32> {
    let argv = read_args(args.get(1..).unwrap_or_default(), &CURSOR)?;
    let Some(inbox) = Inbox::of(&argv)? else {
        return fail("notify", NO_PARENT);
    };
    match args.first().map(String::as_str) {
        Some("get") => {
            write_stdout(&format!("{}\n", js::number(inbox.read_so_far()?)));
            Ok(0)
        }
        Some("set") => match argv.words.first() {
            Some(seq) if is_count(seq) => {
                inbox.set_read(seq.parse().map_err(|_| OnlyJs)?);
                Ok(0)
            }
            Some(_) => Err(OnlyJs),
            None => fail("notify", "ay notify cursor set <seq>"),
        },
        _ => {
            write_stderr("usage: ay notify cursor <get|set <seq>> [--parent <pid>]\n");
            Ok(1)
        }
    }
}

/// That somebody watches. The daemon writes for nobody else, and ends when there is
/// none. It counts for 15 seconds (`WATCHER_TTL_MS`).
struct Registration {
    file: PathBuf,
    parent: usize,
    owner: f64,
    is_over: Mutex<bool>,
}

impl Registration {
    fn renew(&self) {
        let is_over = self.is_over.lock().unwrap_or_else(PoisonError::into_inner);
        if !*is_over {
            let beat = JsObj::new()
                .with("pid", self.parent)
                .with("started_at", self.owner)
                .with("ts", now_ms())
                .with("watch_pid", std::process::id());
            write_whole(&self.file, &Js::Obj(beat).stringify());
        }
    }

    /// It is not renewed any more.
    fn leave(&self) -> MutexGuard<'_, bool> {
        let mut is_over = self.is_over.lock().unwrap_or_else(PoisonError::into_inner);
        *is_over = true;
        is_over
    }

    fn end(&self) {
        let _is_over = self.leave();
        let _ = fs::remove_file(&self.file);
    }
}

/// Prints each new event until it is stopped or nobody can read them any more.
fn watch(inbox: &Inbox, owner: f64, argv: &Args) -> Native<i32> {
    let interval = argv.text("--interval").map_or(Ok(2.0), decimal)?.max(0.5);
    let interval = Duration::from_secs_f64(interval);
    let ensures = !argv.has("--no-ensure-daemon");
    if ensures && IN_BACKGROUND.get().is_none() {
        return Err(OnlyJs);
    }
    let here = Arc::new(Registration {
        file: state_dir()
            .join("watchers")
            .join(format!("{}.json", inbox.parent)),
        parent: inbox.parent,
        owner,
        is_over: Mutex::new(false),
    });

    let there = Arc::clone(&here);
    end_on_signals(0, move || there.end());
    here.renew();
    if ensures {
        ensure_daemon()?;
    }
    // Before anything is left to the JavaScript, which would not know of it.
    if was_stopped() {
        here.end();
        return Ok(0);
    }
    let mut last = match (argv.has("--unread"), argv.count("--since")) {
        (true, _) => inbox.read_so_far()?,
        (false, Some(since)) => since as f64,
        (false, None) => highest(&inbox.events()?),
    };
    // By itself: the reader may take nothing for a while.
    let there = Arc::clone(&here);
    let often = interval.min(Duration::from_secs(5));
    std::thread::spawn(move || loop {
        std::thread::sleep(often);
        there.renew();
    });
    let mut looked_at = None;
    loop {
        let signs = fs::metadata(&inbox.file)
            .ok()
            .map(|file| (file.len(), file.modified().ok()));
        if looked_at.as_ref() != Some(&signs) {
            let look = || {
                let mut events = theirs(inbox.events()?, owner);
                events.retain(|event| seq(event) > last);
                events.retain(|event| argv.has("--unread") || is_recent(event, argv));
                Ok((shown(&events, argv.has("--json"))?, highest(&events)))
            };
            let looked = look();
            if looked.is_err() && was_stopped() {
                // The JavaScript would not know of the signal.
                here.end();
                return Ok(0);
            }
            let (text, highest) = looked.inspect_err(|_| {
                // The JavaScript goes on from here. (`takeNotified` in ts/subcommands.ts.)
                let so_far = Js::Obj(JsObj::new().with("seq", last));
                std::env::set_var("AGENT_YES_WAITED", so_far.stringify());
                drop(here.leave());
            })?;
            if let Some(code) = printed_in_vain(&text) {
                here.end();
                return Ok(code);
            }
            if highest > last {
                last = highest;
                if argv.has("--ack") {
                    inbox.acknowledge(last)?;
                }
            }
            looked_at = Some(signs);
        }
        std::thread::park_timeout(interval);
        let is_read = has_reader();
        if ensures && is_read && !was_stopped() {
            ensure_daemon()?;
        }
        if was_stopped() || !is_read {
            here.end();
            return Ok(0);
        }
    }
}

/// What the system says of when a process started, which tells it from a later
/// one with its pid. (`osProcessStartToken`)
fn started(pid: u32) -> Option<String> {
    if cfg!(target_os = "linux") {
        let stat = fs::read(format!("/proc/{pid}/stat")).ok()?;
        let stat = String::from_utf8_lossy(&stat).into_owned();
        let fields = stat.get(stat.rfind(')')? + 1..)?;
        let at = fields.split_whitespace().nth(19)?;
        return at
            .bytes()
            .all(|b| b.is_ascii_digit())
            .then(|| at.to_string());
    }
    if cfg!(windows) {
        return None;
    }
    let at = printed(
        own_env(&mut Command::new("ps")).args(["-o", "lstart=", "-p", &pid.to_string()]),
        Some(GIT_TIMEOUT),
    )?;
    Some(js::trim(&at).to_string()).filter(|at| !at.is_empty())
}

/// `daemonIdentity`: the pid and the token of the daemon that runs.
fn daemon() -> Native<Option<(u32, Option<Js>)>> {
    let Some(doc) = json_file(&state_dir().join("notifyd.lock").join("owner.json"))? else {
        return Ok(None);
    };
    let number = |key| doc.get(key).and_then(Js::as_f64);
    let (Some(pid), Some(started_at), Some(ts)) =
        (number("pid"), number("started_at"), number("ts"))
    else {
        return Ok(None);
    };
    if pid <= 0.0 || started_at <= 0.0 || now_ms() as f64 - ts > DAEMON_SILENT_MS {
        return Ok(None);
    }
    if pid.fract() != 0.0 || pid > f64::from(i32::MAX) {
        return Err(OnlyJs);
    }
    let pid = pid as u32;
    if !is_process_alive(pid) {
        return Ok(None);
    }
    // What either side does not know speaks for nothing.
    if let Some(recorded) = doc.get("os_start").and_then(Js::as_str) {
        if !recorded.is_empty() && started(pid).is_some_and(|at| at != recorded) {
            return Ok(None);
        }
    }
    let token = doc.get("token").filter(|token| token.as_str().is_some());
    Ok(Some((pid, token.cloned())))
}

/// `ensureDaemon`: starts one unless there is one, and waits up to three seconds
/// for it to say so.
fn ensure_daemon() -> Native<Option<u32>> {
    if let Some((pid, _)) = daemon()? {
        return Ok(Some(pid));
    }
    let start = IN_BACKGROUND.get().ok_or(OnlyJs)?;
    // It runs on for all agents, and must not hold on to a project's directory.
    let dir = state_dir();
    let _ = fs::create_dir_all(&dir);
    if !start(&["notifyd".to_string(), "run".to_string()], Some(&dir)) {
        return Ok(None);
    }
    let (mut pause, mut waited) = (50.0, 0.0);
    while waited < 3000.0 && !was_stopped() {
        std::thread::park_timeout(Duration::from_secs_f64(pause / 1000.0));
        waited += pause;
        if let Some((pid, _)) = daemon()? {
            return Ok(Some(pid));
        }
        pause = (pause * 1.618_f64).round().min(800.0);
    }
    Ok(None)
}

/// `run` and `once` are the daemon itself, which is JavaScript's.
pub(super) fn notifyd(args: &[String]) -> Native<i32> {
    let (text, code) = match args.first().map_or("status", String::as_str) {
        "status" => match daemon()? {
            Some((pid, _)) => (format!("notifyd running (pid {pid})\n"), 0),
            None => ("notifyd: not running\n".to_string(), 1),
        },
        "start" => match ensure_daemon()? {
            Some(pid) => (format!("notifyd running (pid {pid})\n"), 0),
            None => ("notifyd: failed to start\n".to_string(), 1),
        },
        "stop" => match stop_daemon()? {
            Some(pid) => (
                format!("notifyd: stop requested (pid {pid} will exit shortly)\n"),
                0,
            ),
            None => ("notifyd: not running\n".to_string(), 0),
        },
        "run" | "once" => return Err(OnlyJs),
        _ => {
            write_stderr("usage: ay notifyd <run|once|start|status|stop>\n");
            return Ok(1);
        }
    };
    write_stdout(&text);
    Ok(code)
}

/// `requestDaemonStop`: a daemon whose lock is gone ends by itself. Its pid could
/// be another program's by now, so it gets no signal.
fn stop_daemon() -> Native<Option<u32>> {
    let Some((pid, Some(token))) = daemon()? else {
        return Ok(None);
    };
    let lock = state_dir().join("notifyd.lock");
    let owner = json_file(&lock.join("owner.json"))?;
    if owner.as_ref().and_then(|owner| owner.get("token")) != Some(&token) {
        return Ok(None);
    }
    let _ = fs::remove_dir_all(&lock);
    Ok(Some(pid))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_stays_within_its_directory() {
        assert_eq!(segment("Box-1.local_2", "x"), "Box-1.local_2");
        assert_eq!(segment("a/b c", "x"), "a_b_c");
        assert_eq!(segment("é😀", "x"), "___");
        for odd in ["", ".", ".."] {
            assert_eq!(segment(odd, "x"), "x");
        }
        assert_eq!(segment("...", "x"), "...");
    }

    #[test]
    #[cfg(unix)]
    fn a_process_is_known_by_when_it_started() {
        let me = std::process::id();
        let mut other = Command::new("sleep").arg("60").spawn().unwrap();
        let at = started(me);
        assert!(at.is_some());
        assert_eq!(at, started(me));
        assert_eq!(started(other.id()), started(other.id()));
        other.kill().unwrap();
        other.wait().unwrap();
        assert_eq!(started(other.id()), None);
    }
}
