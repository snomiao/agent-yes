//! `ay ls --watch`: a line for each agent, and then one for each that changes
//! its state. (`cmdLs` in ts/subcommands.ts and ts/lsWatch.ts.)

use super::follow::{end_on_signals, print, was_stopped};
use super::js::{Js, JsObj};
use super::{
    decimal, derive_live_state, find_unreachable, global_dir, list_records, mtime_ms, now_ms,
    quiet_state, state_by_mtime, stream_events, was_quiet_long, write_stderr, Args, EnrichedRecord,
    ListOpts, Native, OnlyJs,
};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// How often to see whether anything has changed.
const LOOK: Duration = Duration::from_millis(250);
/// The longest pause. A look that took long may have been held up, by Ctrl-Z or a disk.
const PAUSE: Duration = Duration::from_secs(3);
/// What a system surely takes as the value of one variable. (Linux: 128 KB, Windows:
/// 32,767 characters.)
const MAX_HAND_OVER: usize = if cfg!(windows) { 30_000 } else { 100_000 };

/// Windows polls the whole list. On Unix, log changes trigger snapshots between
/// the slower rescans for files that may have been replaced.
fn rescan_interval(interval: f64, windows: bool) -> Duration {
    let seconds = if windows {
        interval.max(0.5)
    } else {
        (interval * 15.0).max(15.0)
    };
    Duration::from_secs_f64(seconds.min(86_400.0))
}

/// Windows calls schedule on a fixed interval after the baseline. Its 75 ms
/// timer shifts the whole series once. A slow snapshot can leave a poll due,
/// but a suspended process need not replay every tick it missed.
fn next_poll(last: Option<Instant>, now: Instant, every: Duration) -> Instant {
    match last {
        None => now + every + Duration::from_millis(75),
        Some(at) => (at + every).max(now),
    }
}

fn poll_pause(deadline: Instant, now: Instant) -> Duration {
    deadline.saturating_duration_since(now).min(LOOK)
}

/// What tells of a change without reading a file.
#[derive(PartialEq)]
struct Signs {
    len: Option<u64>,
    mtime: Option<f64>,
    is_alive: bool,
    /// What changes with the time alone.
    by_time: (&'static str, bool),
}

impl Signs {
    fn of(file: &Path, agent: Option<&EnrichedRecord>) -> Self {
        let file = fs::metadata(file).ok();
        let mtime = file.as_ref().and_then(mtime_ms);
        let state = match (state_by_mtime(mtime), agent) {
            // Its wrapper can have seen the turn end before the log is quiet for long.
            ("active", Some(agent)) if !agent.is_stream() => quiet_state(agent, mtime),
            (state, _) => state,
        };
        Signs {
            len: file.map(|file| file.len()),
            mtime,
            is_alive: agent.is_some_and(EnrichedRecord::is_alive),
            by_time: (state, was_quiet_long(mtime)),
        }
    }

    fn of_agent(agent: &EnrichedRecord) -> Self {
        let log = if agent.is_stream() {
            PathBuf::from(stream_events(agent))
        } else {
            agent.log_file().unwrap_or_default().into()
        };
        Signs::of(&log, Some(agent))
    }
}

/// An agent, and what was printed of it. The signs are from before that was
/// looked up, so that nothing between the two is missed.
struct Known {
    agent: EnrichedRecord,
    signs: Signs,
    seen: JsObj,
}

impl Known {
    fn state(&self) -> Option<&Js> {
        self.seen.get("state")
    }

    fn line(&self, before: Option<&Js>) -> JsObj {
        let mut line = JsObj::new().with("ts", now_ms());
        line.spread(self.seen.clone());
        line.with("prev_state", before.cloned().unwrap_or(Js::Null))
    }
}

struct Watch<'a> {
    keyword: Option<&'a str>,
    opts: &'a ListOpts,
    registries: Vec<PathBuf>,
    /// All agents are looked at this often: not everything has a sign, such as
    /// a reader that is gone.
    at_least_every: Duration,
    looked_at_all: Option<Instant>,
    /// How long the last look took.
    took: Duration,
    listed: Vec<Signs>,
    known: Vec<Known>,
    /// The exact snapshot JavaScript needs to resume after the last output.
    hand_over: String,
}

impl Watch<'_> {
    fn signs_of_registries(&self) -> Vec<Signs> {
        let each = self.registries.iter().map(|file| Signs::of(file, None));
        each.collect()
    }

    fn is_time_for_all(&self) -> bool {
        self.looked_at_all
            .is_none_or(|at| at.elapsed() >= self.at_least_every)
    }

    fn has_changed(&self) -> bool {
        let changed = |known: &Known| known.signs != Signs::of_agent(&known.agent);
        self.is_time_for_all()
            || self.signs_of_registries() != self.listed
            || self.known.iter().any(changed)
    }

    fn find(&self, pid: u32) -> Option<&Known> {
        self.known
            .iter()
            .find(|known| known.agent.record.pid == pid)
    }

    /// The lines for what is new.
    fn look(&mut self) -> Native<Vec<JsObj>> {
        let all = cfg!(windows) || self.is_time_for_all();
        let began = Instant::now();
        let listed = self.signs_of_registries();
        // A sampled working directory can enter or leave a filter without any
        // change to the PID registry. Recheck membership on every snapshot.
        let filtered = self.keyword.is_some() || self.opts.cwd_scope.is_some();
        let agents = if all || filtered || listed != self.listed {
            list_records(self.keyword, self.opts)?
        } else {
            self.known.iter().map(|known| known.agent.clone()).collect()
        };
        let signs: Vec<Signs> = agents.iter().map(Signs::of_agent).collect();
        let is_same = |(agent, signs): (&EnrichedRecord, &Signs)| {
            let known = self.find(agent.record.pid);
            !all && known.is_some_and(|known| known.signs == *signs && known.agent.raw == agent.raw)
        };
        let same: Vec<bool> = agents.iter().zip(&signs).map(is_same).collect();
        let changed = agents.iter().zip(&same).filter(|(_, same)| !**same);
        let changed: Vec<EnrichedRecord> = changed.map(|(agent, _)| agent.clone()).collect();
        let unreachable = find_unreachable(&changed)?;

        let mut now = Vec::with_capacity(agents.len());
        let mut lines = Vec::new();
        for ((agent, signs), same) in agents.into_iter().zip(signs).zip(same) {
            let before = self.find(agent.record.pid);
            let seen = match before {
                Some(before) if same => before.seen.clone(),
                _ => {
                    let live = derive_live_state(&agent, &unreachable)?;
                    JsObj::new()
                        .with("pid", agent.record.pid)
                        .with_copied("cli", &agent.raw, "cli")
                        .with_copied("cwd", &agent.raw, "cwd")
                        .with("state", live.state)
                        .with("question", live.question)
                }
            };
            let known = Known { agent, signs, seen };
            let is_news = |before: &Known| {
                let question = |known: &Known| known.seen.get("question").cloned();
                before.state() != known.state() || question(before) != question(&known)
            };
            if before.is_none_or(is_news) {
                lines.push(known.line(before.and_then(Known::state)));
            }
            now.push(known);
        }
        // Let JavaScript take over before printing a snapshot it could not
        // resume from. If this is the baseline, it starts the watch itself.
        let agents: Vec<Js> = now
            .iter()
            .map(|known| Js::Obj(known.seen.clone()))
            .collect();
        let hand_over = Js::Obj(JsObj::new().with("agents", agents)).stringify();
        if hand_over.len() > MAX_HAND_OVER {
            return Err(OnlyJs);
        }
        self.hand_over = hand_over;

        // One that is not listed any more has stopped.
        let stopped = Js::from("stopped");
        for gone in std::mem::take(&mut self.known) {
            let is_there = |known: &Known| known.agent.record.pid == gone.agent.record.pid;
            if gone.state() != Some(&stopped) && !now.iter().any(is_there) {
                let mut line = gone.line(gone.state());
                line.set("state", stopped.clone());
                line.set("question", Js::Null);
                lines.push(line);
            }
        }
        (self.known, self.listed) = (now, listed);
        if all {
            self.looked_at_all = Some(began);
        }
        self.took = began.elapsed();
        Ok(lines)
    }
}

pub(super) fn watch(keyword: Option<&str>, opts: &ListOpts, argv: &Args) -> Native<i32> {
    if std::env::var_os("AGENT_YES_WAITED").is_some() {
        return Err(OnlyJs); // Another `ay` began it, and only the JavaScript goes on.
    }
    let interval = argv.text("--interval").map_or(Ok(2.0), decimal)?;
    let local = |dir: &Path| dir.join(".agent-yes").join("pid-records.jsonl");
    let mut registries = vec![global_dir().join("pids.jsonl")];
    registries.extend(std::env::current_dir().ok().map(|dir| local(&dir)));
    registries.extend(opts.cwd_scope.as_deref().map(|dir| local(Path::new(dir))));
    let mut last_poll = None;
    let mut watch = Watch {
        keyword,
        opts,
        registries,
        at_least_every: rescan_interval(interval, cfg!(windows)),
        looked_at_all: None,
        took: Duration::ZERO,
        listed: Vec::new(),
        known: Vec::new(),
        hand_over: String::new(),
    };

    let mut lines = watch.look()?;
    end_on_signals(0, || {});
    write_stderr("watching agents… (Ctrl-C to stop)\n");
    loop {
        for line in lines {
            print(&format!("{}\n", Js::Obj(line).stringify()), None);
        }
        if cfg!(windows) {
            let deadline = next_poll(last_poll, Instant::now(), watch.at_least_every);
            while !was_stopped() {
                let pause = poll_pause(deadline, Instant::now());
                if pause.is_zero() {
                    break;
                }
                std::thread::sleep(pause);
            }
            last_poll = Some(deadline);
        } else {
            // Limit work between Unix rescans.
            std::thread::sleep((watch.took * 4).clamp(LOOK, PAUSE));
            while !was_stopped() && !watch.has_changed() {
                std::thread::sleep(LOOK);
            }
        }
        if was_stopped() {
            return Ok(0);
        }
        lines = match watch.look() {
            // The JavaScript would not know of the signal.
            Err(_) if was_stopped() => return Ok(0),
            looked => looked.inspect_err(|_| {
                // `takeWatched` in ts/subcommands.ts resumes from the previous snapshot.
                std::env::set_var("AGENT_YES_WAITED", &watch.hand_over);
            })?,
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_polling_keeps_fractional_intervals_and_debounces_once() {
        let start = Instant::now();
        let ms = Duration::from_millis;
        let every = rescan_interval(0.6, true);
        let first = next_poll(None, start, every);
        assert_eq!(first, start + ms(675));
        assert_eq!(poll_pause(first, start), LOOK);
        assert_eq!(poll_pause(first, start + ms(500)), ms(175));
        assert_eq!(poll_pause(first, start + ms(676)), Duration::ZERO);
        let second = next_poll(Some(first), first + ms(50), every);
        assert_eq!(second, start + ms(1275));
        assert_eq!(poll_pause(second, first + ms(500)), ms(100));
        let resumed = start + ms(60_000);
        assert_eq!(next_poll(Some(second), resumed, every), resumed);
    }

    #[test]
    fn only_unix_multiplies_the_fallback_interval_for_rescans() {
        assert_eq!(rescan_interval(0.1, true), Duration::from_millis(500));
        assert_eq!(rescan_interval(1.0, true), Duration::from_secs(1));
        assert_eq!(rescan_interval(0.1, false), Duration::from_secs(15));
        assert_eq!(rescan_interval(2.0, false), Duration::from_secs(30));
    }
}
