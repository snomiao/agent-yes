//! `ay ls` on a machine that knows others: its own agents, and what each of the
//! others said last. Nobody waits for them. Those whose answer is old are asked
//! in the background, for the next `ay ls`. (`runAllRemotesLs` in
//! `ts/subcommands.ts`, `ts/remoteCache.ts` and `ts/remoteHealth.ts`.)

use super::js::{self, Js, JsObj};
use super::*;

pub(super) struct Asked<'a> {
    pub keyword: Option<&'a str>,
    pub cwd_scope: Option<&'a str>,
    pub all: bool,
    pub active: bool,
    pub idle_over_ms: Option<i64>,
    pub json: bool,
}

/// Which remotes did not answer, in agent-yes's directory.
const HEALTH: &str = "remote-health.json";

/// An answer younger than this is not asked for again (`REMOTE_CACHE_FRESH_MS`).
const FRESH_MS: f64 = 30_000.0;

/// A saved remote and its last answer.
#[derive(Debug, Default)]
struct Remote {
    alias: String,
    fetched_at: Option<f64>,
    records: Vec<JsObj>,
    failing: Option<Failing>,
    /// It is being asked again.
    refreshing: bool,
}

/// It has not answered since.
#[derive(Debug, Clone)]
struct Failing {
    message: String,
    since: f64,
    last_tried_at: f64,
}

/// `readRemotes`: their names, in the file's order. What is not one line of
/// plain YAML for both languages has been handed back before (`stay_local`).
pub(super) fn saved() -> Native<Vec<String>> {
    let Ok(raw) = fs::read_to_string(global_dir().join("remotes.yaml")) else {
        return Ok(Vec::new());
    };
    let doc: serde_yaml::Value = serde_yaml::from_str(&raw).map_err(|_| OnlyJs)?;
    let remotes = match doc.get("remotes") {
        Some(serde_yaml::Value::Mapping(remotes)) => remotes,
        Some(serde_yaml::Value::Null) | None => return Ok(Vec::new()),
        Some(_) => return Err(OnlyJs),
    };
    let mut aliases = Vec::new();
    for (alias, remote) in remotes {
        let has = |key: &str| remote.get(key).is_some_and(|v| v.is_string());
        if has("url") && has("token") {
            let alias = alias.as_str().ok_or(OnlyJs)?;
            // JavaScript lists such names first.
            if alias.parse::<u32>().is_ok() {
                return Err(OnlyJs);
            }
            aliases.push(alias.to_string());
        }
    }
    Ok(aliases)
}

/// `encodeURIComponent(alias)`
fn encoded(alias: &str) -> String {
    let plain = |b: u8| b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b);
    let byte = |b: u8| match plain(b) {
        true => char::from(b).to_string(),
        false => format!("%{b:02X}"),
    };
    alias.bytes().map(byte).collect()
}

/// `readRemoteSnapshot`
fn last_answer(alias: &str) -> Native<Remote> {
    let mut remote = Remote {
        alias: alias.to_string(),
        ..Remote::default()
    };
    let file = format!("{}.cache.json", encoded(alias));
    let Some(doc) = json_file(&global_dir().join("remotes").join(file))? else {
        return Ok(remote);
    };
    let Some(Js::Arr(records)) = doc
        .get("records")
        .filter(|_| finite(&doc, "version") == Some(1.0))
    else {
        return Ok(remote);
    };
    let object = |record: &Js| record.as_obj().cloned().ok_or(OnlyJs);
    remote.records = records.iter().map(object).collect::<Native<_>>()?;
    remote.fetched_at = finite(&doc, "fetchedAt");
    let error = doc.get("error").and_then(Js::as_obj);
    remote.failing = error.and_then(|error| {
        let since = error.get("since")?.as_f64()?;
        Some(Failing {
            message: error.get("message")?.as_str()?.to_string(),
            since,
            last_tried_at: finite(error, "lastTriedAt")
                .filter(|at| *at != 0.0)
                .unwrap_or(since),
        })
    });
    Ok(remote)
}

impl Remote {
    /// `isStale`
    fn is_stale(&self, now: f64) -> bool {
        let age = self.fetched_at.map(|at| now - at);
        !age.is_some_and(|age| (0.0..FRESH_MS).contains(&age))
    }

    /// `cacheAgeLabel`
    fn label(&self, now: f64) -> Native<String> {
        let mut label = match self.fetched_at {
            Some(at) => format!("cached {} ago", humanize_age(now - at)),
            None => "no cache yet".to_string(),
        };
        if let Some(failing) = &self.failing {
            let at = Local.timestamp_millis_opt(failing.since as i64).single();
            let at = at.ok_or(OnlyJs)?.format("%H:%M");
            label.push_str(&format!(", unreachable since {at}"));
        } else if self.refreshing {
            label.push_str(", refreshing…");
        }
        Ok(label)
    }

    /// `jsonRemote`, and what `runAllRemotesLs` adds.
    fn to_json(&self, records: Vec<JsObj>, now: f64) -> JsObj {
        let error = self.failing.as_ref().map(|failing| {
            JsObj::new()
                .with("message", failing.message.as_str())
                .with("since", failing.since)
                .with("lastTriedAt", failing.last_tried_at)
        });
        JsObj::new()
            .with("fetchedAt", self.fetched_at)
            .with("stale", self.is_stale(now))
            .with("ageMs", self.fetched_at.map(|at| now - at))
            .with("error", error)
            .with("records", records)
            .with("live", false)
            .with("refreshing", self.refreshing)
            .with("failure", Js::Null)
    }
}

/// `shouldSkipRemote`: it failed a moment ago. Each failure in a row doubles how
/// long it is left alone, from one minute to 32.
fn is_left_alone(health: Option<&JsObj>, now: f64) -> bool {
    let number = |key| health.and_then(|health| finite(health, key));
    let (Some(streak), Some(failed_at)) = (number("streak"), number("lastFailedAt")) else {
        return false;
    };
    let pause = 60_000.0 * (streak - 1.0).min(5.0).exp2();
    streak > 0.0 && (0.0..pause).contains(&(now - failed_at))
}

/// `readRemoteHealth` and `pruneRemoteHealth`: what is right about each remote
/// that is still there.
fn read_health(aliases: &[String]) -> Native<JsObj> {
    let mut kept = JsObj::new();
    let doc = json_file(&global_dir().join(HEALTH))?.unwrap_or_default();
    for alias in doc
        .keys()
        .filter(|alias| aliases.iter().any(|a| a == alias))
    {
        let health = doc.get(alias).and_then(Js::as_obj);
        let number = |key| health.and_then(|health| finite(health, key));
        if let (Some(streak), Some(at)) = (number("streak"), number("lastFailedAt")) {
            let health = JsObj::new().with("streak", streak).with("lastFailedAt", at);
            kept.set(alias, health);
        }
    }
    Ok(kept)
}

/// Takes the rest out of the file, as it is now: whoever asks a remote in the
/// background writes it too. Nobody reads half a file, and nobody misses one that
/// cannot be written.
fn prune_health(aliases: &[String]) -> Native<()> {
    let dir = global_dir();
    let text = Js::Obj(read_health(aliases)?).stringify_pretty();
    if fs::read(dir.join(HEALTH)).is_ok_and(|was| was == text.as_bytes()) {
        return Ok(());
    }
    let new = dir.join(format!("{HEALTH}.{}.tmp", std::process::id()));
    let _ = fs::create_dir_all(&dir);
    let written = fs::write(&new, text);
    if written
        .and_then(|()| fs::rename(&new, dir.join(HEALTH)))
        .is_err()
    {
        let _ = fs::remove_file(&new);
    }
    Ok(())
}

/// Another `ay` is asking it right now, and more would only wait for that one.
/// (`cmdLsRefresh`)
fn is_being_asked(alias: &str) -> bool {
    let lock = format!("{}.refresh.lock", encoded(alias));
    let owner = fs::read_to_string(global_dir().join("remotes").join(lock));
    let owner = owner.ok().and_then(|pid| pid.trim().parse::<u32>().ok());
    owner.is_some_and(|pid| pid > 0 && is_process_alive(pid))
}

/// This machine's agents, as the daemon of another describes its own.
fn local_rows(asked: &Asked) -> Native<Vec<JsObj>> {
    let opts = ListOpts {
        all: asked.all,
        active: asked.active,
        cwd_scope: asked.cwd_scope.map(str::to_string),
        ..ListOpts::default()
    };
    let agents = list_records(asked.keyword, &opts)?;
    let unreachable = find_unreachable(&agents)?;
    let live = agents.iter().map(|r| derive_live_state(r, &unreachable));
    let live = live.collect::<Native<Vec<_>>>()?;
    let running = agents
        .iter()
        .zip(&live)
        .filter(|(_, live)| live.state != "stopped");
    let git = git_status(running.map(|(r, _)| r.workdir.clone()).collect());
    let mut rows = Vec::with_capacity(agents.len());
    for (r, mut live) in agents.iter().zip(live) {
        let row = r.listed().with("status", live.state);
        let mut row = row
            .with("question", live.question.clone())
            .with("last_active_at", derive_last_active_at(&r.record));
        if live.state == "stopped" {
            let none: Vec<Js> = Vec::new();
            rows.push(
                row.with("tasks", Js::Null)
                    .with("badges", none)
                    .with("git", Js::Null),
            );
            continue;
        }
        if r.is_stream() {
            live.screen = read_screen(r);
        }
        let tasks = task_counts(r)
            .map(|(done, total)| JsObj::new().with("done", done).with("total", total));
        row.set("tasks", tasks);
        row.set("badges", badges(r, &live));
        row.set(
            "git",
            git.get(&r.workdir).map(|git| {
                JsObj::new()
                    .with("branch", git.branch.clone())
                    .with("dirty", git.dirty)
                    .with("changed", git.changed)
                    .with("pins", git.pins)
                    .with("subDirty", git.sub_dirty)
                    .with("ahead", git.ahead)
                    .with("behind", git.behind)
            }),
        );
        rows.push(row);
    }
    Ok(rows)
}

/// `rowLastActiveAt`
fn last_active_at(row: &JsObj) -> Option<f64> {
    let times = ["last_active_at", "last_stdin_at", "started_at"];
    times
        .iter()
        .filter_map(|key| finite(row, key))
        .reduce(f64::max)
}

/// One machine's part of `applyFleetIdle`. `now` is when its rows were true, if
/// they do not say so themselves by that machine's clock.
fn with_idle_time(rows: Vec<JsObj>, now: f64, idle_over_ms: Option<i64>) -> Native<Vec<JsObj>> {
    let mut out = Vec::with_capacity(rows.len());
    for mut row in rows {
        let now = finite(&row, "observed_at")
            .filter(|at| *at > 0.0)
            .unwrap_or(now);
        let at = last_active_at(&row);
        // Both languages write a time alike up to the year 9999.
        let is_odd = |t: f64| !(0.0..2.5e14).contains(&t);
        if now.fract() != 0.0 || is_odd(now) || at.is_some_and(is_odd) {
            return Err(OnlyJs);
        }
        let (last_active, idle_for_s) = idle_fields(at, now as i64);
        row.set("last_active", last_active);
        row.set("idle_for_s", idle_for_s);
        let is_stopped = matches!(
            row.get("status").and_then(Js::as_str),
            Some("stopped" | "exited")
        );
        let long_enough = |min: i64| !is_stopped && at.is_some_and(|at| now - at >= min as f64);
        if idle_over_ms.is_none_or(long_enough) {
            out.push(row);
        }
    }
    Ok(out)
}

/// A value of a row that JavaScript would put into a text.
fn text(value: Option<&Js>) -> Native<String> {
    match value {
        Some(Js::Str(text)) => Ok(text.clone()),
        Some(Js::Num(n)) if n.is_finite() => Ok(js::number(*n)),
        _ => Err(OnlyJs),
    }
}

/// A count or a pid, where one that is not there is as good as 0.
fn whole(value: Option<&Js>) -> Native<u32> {
    match value {
        None | Some(Js::Null) => Ok(0),
        Some(Js::Num(n)) if *n <= 0.0 => Ok(0),
        Some(Js::Num(n)) if n.fract() == 0.0 && *n <= f64::from(u32::MAX) => Ok(*n as u32),
        Some(_) => Err(OnlyJs),
    }
}

/// `cwdLabel`
fn directory(row: &JsObj) -> Native<String> {
    let source = row.get("workdir_source").filter(|v| v.truthy());
    let workdir = row.get("workdir").filter(|v| v.truthy());
    if let (Some(workdir), Some(source)) = (workdir, source) {
        if source.as_str() != Some("spawn") {
            return Ok(format!(
                "↪ {}",
                shorten_path(workdir.as_str().ok_or(OnlyJs)?)
            ));
        }
    }
    let cwd = row.get("cwd").and_then(Js::as_str);
    cwd.map(shorten_path).ok_or(OnlyJs)
}

/// What stands before the prompt: [`decorations`], from a row's own fields.
fn decorated(row: &JsObj) -> Native<String> {
    let object = |key: &str| match row.get(key).filter(|v| v.truthy()) {
        Some(value) => value.as_obj().map(Some).ok_or(OnlyJs),
        None => Ok(None),
    };
    let tasks = match object("tasks")? {
        Some(tasks) => {
            let count = |key| match tasks.get(key) {
                Some(Js::Num(n)) if *n >= 0.0 => whole(tasks.get(key)).map(|n| n as usize),
                _ => Err(OnlyJs),
            };
            Some((count("done")?, count("total")?))
        }
        None => None,
    };
    let badges: &[Js] = match row.get("badges").filter(|v| v.truthy()) {
        Some(Js::Arr(badges)) => badges,
        Some(_) => return Err(OnlyJs),
        None => &[],
    };
    let badges = badges.iter().map(|id| id.as_str().map(str::to_string));
    let badges = badges.collect::<Option<Vec<String>>>().ok_or(OnlyJs)?;
    let git = match object("git")? {
        Some(git) => Some(GitInfo {
            branch: match git.get("branch").filter(|v| v.truthy()) {
                Some(branch) => Some(branch.as_str().ok_or(OnlyJs)?.to_string()),
                None => None,
            },
            dirty: None,
            changed: Some(whole(git.get("changed"))?),
            pins: Some(whole(git.get("pins"))?),
            sub_dirty: Some(whole(git.get("subDirty"))?),
            ahead: Some(whole(git.get("ahead"))?),
            behind: Some(whole(git.get("behind"))?),
        }),
        None => None,
    };
    // `"$1".replace("$1", captured)` reads more into a `$` than its text.
    if badges
        .iter()
        .any(|id| id.contains('$') || badge_label(id).is_empty())
    {
        return Err(OnlyJs);
    }
    Ok(decorations(tasks, &badges, git.as_ref()))
}

const HEADER: [&str; 6] = ["HOST", "PID", "CLI", "STATUS", "IDLE", "CWD"];

/// The table of all machines' agents. `None`: there is none in it.
fn table(machines: &[(&str, &[JsObj], bool)]) -> Native<Option<String>> {
    struct Row<'a> {
        cells: [String; 6],
        before: String,
        prompt: Option<&'a str>,
    }
    let mut rows = Vec::new();
    for (host, agents, is_cached) in machines {
        let links = agents.iter().map(|row| {
            let pid = |key| match row.get(key) {
                Some(Js::Num(_)) => whole(row.get(key)).map(Some),
                _ => Ok(None),
            };
            Ok(Link {
                wrapper: pid("wrapper_pid")?,
                parent: pid("parent_pid")?,
            })
        });
        for branch in draw_forest(&links.collect::<Native<Vec<_>>>()?) {
            let row = &agents[branch.index];
            let member = row.get("member").and_then(Js::as_str);
            let star = if *is_cached { "*" } else { "" };
            let idle = row.get("idle_for_s").and_then(Js::as_f64);
            let prompt = match row.get("prompt").filter(|v| v.truthy()) {
                Some(prompt) => Some(prompt.as_str().ok_or(OnlyJs)?),
                None => None,
            };
            rows.push(Row {
                cells: [
                    member.map_or_else(|| host.to_string(), |member| format!("{host}/{member}")),
                    text(row.get("pid"))?,
                    text(row.get("cli"))?,
                    format!("{}{star}", text(row.get("status"))?),
                    idle.map_or_else(|| "-".to_string(), |s| humanize_age(s * 1000.0)),
                    directory(row)?,
                ],
                before: format!("{}{}", branch.prefix, decorated(row)?),
                prompt,
            });
        }
    }
    if rows.is_empty() {
        return Ok(None);
    }
    let widths: [usize; 6] =
        std::array::from_fn(|c| widest(HEADER[c].len(), rows.iter().map(|r| r.cells[c].as_str())));
    let fixed = widths.iter().sum::<usize>() + 6 * 2 + 1;
    let for_prompts = terminal_width()?.saturating_sub(fixed).max(20);
    let line = |cells: [&str; 6], label: &str| {
        let cells: Vec<String> = cells
            .iter()
            .zip(widths)
            .map(|(cell, width)| pad_end(cell, width))
            .collect();
        format!("{}  {label}\n", cells.join("  "))
    };
    let mut out = line(HEADER, "PROMPT");
    for row in &rows {
        let room = for_prompts.saturating_sub(js::len(&row.before)).max(8);
        let prompt = row
            .prompt
            .map(|p| format!("→ {p}").encode_utf16().collect::<Vec<u16>>());
        let prompt = prompt.map(|p| truncate(&p, room)).unwrap_or_default();
        let cells = std::array::from_fn(|c| row.cells[c].as_str());
        out.push_str(&line(cells, &format!("{}{prompt}", row.before)));
    }
    Ok(Some(out))
}

/// Matches a cached remote row against `--cwd <dir>` (same `cwd` / `workdir`
/// prefix rule `list_records` applies locally).
fn matches_cwd_scope(row: &JsObj, scope: &str) -> bool {
    let cwd_ok = row
        .get("cwd")
        .and_then(Js::as_str)
        .is_some_and(|cwd| is_within(cwd, scope));
    let workdir_ok = row
        .get("workdir")
        .and_then(Js::as_str)
        .filter(|wd| !wd.is_empty())
        .is_some_and(|wd| is_within(wd, scope));
    cwd_ok || workdir_ok
}

pub(super) fn list(aliases: &[String], asked: &Asked) -> Native<i32> {
    let start = IN_BACKGROUND.get().ok_or(OnlyJs)?;
    let now = now_ms() as f64;
    let health = read_health(aliases)?;
    let mut remotes = Vec::new();
    for alias in aliases {
        let mut remote = last_answer(alias)?;
        let failed = health.get(alias).and_then(Js::as_obj);
        remote.refreshing = remote.is_stale(now) && !is_left_alone(failed, now);
        remotes.push(remote);
    }

    let local = with_idle_time(local_rows(asked)?, now, asked.idle_over_ms)?;
    // An old answer says nothing about who has been idle since.
    let skipped = asked.idle_over_ms.is_some() && !remotes.is_empty();
    let mut theirs = Vec::new();
    for remote in &mut remotes {
        let at = remote.fetched_at.unwrap_or(now);
        let rows = std::mem::take(&mut remote.records);
        let rows = match asked.cwd_scope {
            Some(scope) => rows
                .into_iter()
                .filter(|row| matches_cwd_scope(row, scope))
                .collect(),
            None => rows,
        };
        theirs.push(match skipped {
            true => Vec::new(),
            false => with_idle_time(rows, at, None)?,
        });
    }
    let mut out = String::new();
    let mut said = String::new();
    if asked.json {
        if local
            .iter()
            .any(|row| row.get("sender_token_hash").is_some())
        {
            return Err(OnlyJs); // see `list` in cli_read.rs
        }
        let mut all = JsObj::new();
        for (remote, rows) in remotes.iter().zip(theirs) {
            all.set(&remote.alias, remote.to_json(rows, now));
        }
        let all = JsObj::new().with("local", local).with("remotes", all);
        out = format!("{}\n", Js::Obj(all).stringify_pretty());
    } else {
        let width = widest(0, aliases.iter().map(String::as_str));
        for remote in &remotes {
            let alias = pad_end(&remote.alias, width);
            out.push_str(&format!("{alias}  {}\n", remote.label(now)?));
        }
        if !remotes.is_empty() {
            out.push('\n');
        }
        let mut machines = vec![("local", local.as_slice(), false)];
        let others = remotes.iter().zip(&theirs);
        machines
            .extend(others.map(|(remote, rows)| (remote.alias.as_str(), rows.as_slice(), true)));
        match table(&machines)? {
            Some(table) => out.push_str(&table),
            None => said.push_str(&match asked.idle_over_ms {
                Some(ms) => format!(
                    "no running agents idle for {} or more\n",
                    humanize_age(ms as f64)
                ),
                None => "no running agents\n".to_string(),
            }),
        }
        if theirs.iter().any(|rows| !rows.is_empty()) {
            said.push_str("* = from cache (STATUS and IDLE are as of the cached snapshot)\n");
        }
    }
    if skipped {
        said.push_str(&format!(
            "skipped unconfirmed cached remote(s) for --idle-over: {} (use --waitFor=all to refresh)\n",
            aliases.join(", ")
        ));
    }
    if !asked.json && !remotes.is_empty() {
        said.push_str(
            "ay ls --waitFor=all   # block until fresh data from every local+remote machine\n",
        );
    }

    prune_health(aliases)?;
    let mut refresh = vec!["ls-refresh".to_string()];
    refresh.extend(
        remotes
            .iter()
            .filter(|r| r.refreshing && !is_being_asked(&r.alias))
            .map(|r| r.alias.clone()),
    );
    if refresh.len() > 1 {
        refresh.extend(asked.all.then(|| "--all".to_string()));
        refresh.extend(asked.active.then(|| "--active".to_string()));
        refresh.extend(
            asked
                .keyword
                .into_iter()
                .flat_map(|k| ["--keyword".to_string(), k.to_string()]),
        );
        if !start(&refresh, None) {
            return Err(OnlyJs);
        }
    }
    write_stdout(&out);
    write_stderr(&said);
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failing_remote_is_left_alone_for_longer_each_time() {
        let health = |streak: f64, failed_at: f64| {
            JsObj::new()
                .with("streak", streak)
                .with("lastFailedAt", failed_at)
        };
        let minute = 60_000.0;
        for (streak, minutes) in [
            (1.0, 1.0),
            (2.0, 2.0),
            (5.0, 16.0),
            (6.0, 32.0),
            (90.0, 32.0),
        ] {
            let health = health(streak, 1000.0);
            let until = 1000.0 + minutes * minute;
            assert!(is_left_alone(Some(&health), 1000.0), "{streak}");
            assert!(is_left_alone(Some(&health), until - 1.0), "{streak}");
            assert!(!is_left_alone(Some(&health), until), "{streak}");
            // The clock was set back: better ask once too often.
            assert!(!is_left_alone(Some(&health), 999.0), "{streak}");
        }
        assert!(!is_left_alone(Some(&health(0.0, 1000.0)), 1000.0));
        assert!(!is_left_alone(None, 1000.0));
    }

    #[test]
    fn an_answer_is_old_after_half_a_minute() {
        let remote = |fetched_at| Remote {
            fetched_at,
            ..Remote::default()
        };
        assert!(remote(None).is_stale(50_000.0));
        assert!(remote(Some(20_000.0)).is_stale(50_000.0));
        assert!(!remote(Some(20_001.0)).is_stale(50_000.0));
        assert!(remote(Some(50_001.0)).is_stale(50_000.0));
    }

    #[test]
    fn a_name_is_encoded_as_javascript_does() {
        assert_eq!(encoded("a.b-c_d!~*'()"), "a.b-c_d!~*'()");
        assert_eq!(encoded("me@far:1/é"), "me%40far%3A1%2F%C3%A9");
    }

    #[test]
    fn matches_cwd_scope_checks_cwd_and_workdir() {
        let row = |cwd: &str, workdir: Option<&str>| {
            let mut obj = JsObj::new().with("cwd", cwd);
            if let Some(wd) = workdir {
                obj.set("workdir", wd);
            }
            obj
        };
        assert!(matches_cwd_scope(&row("/repo/alpha", None), "/repo/alpha"));
        assert!(matches_cwd_scope(
            &row("/repo/alpha/sub", None),
            "/repo/alpha"
        ));
        assert!(!matches_cwd_scope(
            &row("/repo/alpha2", None),
            "/repo/alpha"
        ));
        assert!(matches_cwd_scope(
            &row("/repo/beta", Some("/repo/alpha/work")),
            "/repo/alpha"
        ));
        let here = std::env::current_dir().unwrap();
        let here = here.to_string_lossy();
        assert!(!matches_cwd_scope(&row("/other/beta", Some("")), &here));
        assert!(!matches_cwd_scope(&JsObj::new(), "/repo/alpha"));
    }
}
