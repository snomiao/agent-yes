//! `ay todo`: the tasks that the agents of a repository share. (ts/todoCli.ts,
//! and todoStore, todoRoot, todoIdentity, todoLifecycle, todoBlock, todoDigest
//! and todoAutomation beside it.)
//!
//! Only what works is done here. What does not, such as a task that is not
//! there or a gate that nobody approved, changes nothing and is left to the
//! JavaScript, which says why. Only a claim that came too late is refused here:
//! the JavaScript would see the new owner first, and may take the task from them.

use super::js::{self, Js, JsObj};
use super::*;
use crate::git_look::printed;
use crate::pid_store::{acquire_lock, is_taken, try_lock, RegistryLock};
use std::ops::RangeInclusive;

/// From one state to another, and what somebody else has to approve before.
type Step = (&'static str, &'static str, Option<&'static str>);

/// `LIFECYCLES`: the kinds of tasks. A new one is where the first step begins.
const KINDS: [(&str, &[Step]); 6] = [
    (
        "code",
        &[
            ("doing", "merged", None),
            ("merged", "shipped", None),
            ("shipped", "verifying", None),
            ("verifying", "done", Some("verify-green")),
            ("verifying", "verify-failed", Some("verify-red")),
            ("verify-failed", "doing", None),
        ],
    ),
    (
        "decision",
        &[
            ("deciding", "decided", Some("human-decided")),
            ("decided", "done", None),
        ],
    ),
    (
        "doc",
        &[
            ("drafting", "review", None),
            ("review", "done", Some("human-approved")),
        ],
    ),
    (
        "investigation",
        &[
            ("investigating", "reported", None),
            ("reported", "done", Some("human-acknowledged")),
        ],
    ),
    (
        "human",
        &[
            ("pending", "decided", Some("human-replied")),
            ("decided", "done", None),
        ],
    ),
    (
        "question",
        &[
            ("pending", "answered", Some("answer-received")),
            ("answered", "done", None),
        ],
    ),
];

fn steps(kind: &str) -> Native<&'static [Step]> {
    let known = KINDS.iter().find(|(name, _)| *name == kind);
    known.map(|(_, steps)| *steps).ok_or(OnlyJs)
}

type Names = &'static [&'static str];

/// What a verb takes: options without a value, with one, with every word up to
/// the next option, and how many words.
fn takes(verb: &str) -> Native<(Names, Names, Names, RangeInclusive<usize>)> {
    const MANY: usize = usize::MAX;
    Ok(match verb {
        "new" => (
            &[],
            &[
                "--kind",
                "--description",
                "--tier",
                "--acceptance-criteria",
                "--owner",
            ],
            &["--tag", "--dep"],
            1..=MANY,
        ),
        "ls" => (
            &["--blocked"],
            &["--kind", "--state", "--owner", "--tag"],
            &[],
            0..=0,
        ),
        "claim" => (&["--force"], &["--owner"], &[], 1..=1),
        "approve" => (&[], &["--note", "--link"], &[], 3..=3),
        "block" => (
            &[],
            &[
                "--type",
                "--task",
                "--who",
                "--question",
                "--signal",
                "--agent",
            ],
            &["--options"],
            1..=1,
        ),
        "get" | "unblock" => (&[], &[], &[], 1..=1),
        "transition" => (&[], &[], &[], 2..=2),
        "set-criteria" => (&[], &[], &[], 2..=MANY),
        "dep" => (&[], &[], &[], 3..=3),
        "tree" => (&[], &[], &[], 0..=1),
        "digest" | "reconcile" => (&[], &[], &[], 0..=0),
        _ => return Err(OnlyJs),
    })
}

/// Why there is no answer.
enum No {
    OnlyJs,
    Says(String),
}

impl From<OnlyJs> for No {
    fn from(_: OnlyJs) -> Self {
        No::OnlyJs
    }
}

pub(super) fn todo(args: &[String]) -> Native<i32> {
    let (verb, rest) = args.split_first().ok_or(OnlyJs)?;
    let (flags, texts, lists, words) = takes(verb)?;
    let shape = Shape {
        flags,
        texts: &[texts, &["--root", "--format"]].concat(),
        counts: &[],
    };
    let argv = read_args_and_lists(rest, &shape, lists)?;
    let as_json = match argv.text("--format") {
        None | Some("table") => false,
        Some("json") => true,
        Some(_) => return Err(OnlyJs),
    };
    if !words.contains(&argv.words.len()) {
        return Err(OnlyJs);
    }
    let mut store = Store::open(argv.text("--root"))?;
    let (doc, text) = match answer(verb, &argv, &mut store) {
        Ok(answer) => answer,
        Err(No::OnlyJs) => return Err(OnlyJs),
        Err(No::Says(message)) => return fail("todo", &message),
    };
    // The JavaScript makes it too when it only looks.
    store.make_dir()?;
    let text = if as_json {
        doc.stringify_pretty()
    } else {
        text
    };
    write_stdout(&(text + "\n"));
    Ok(0)
}

/// What a verb answers, as JSON and as text.
fn answer(verb: &str, argv: &Args, store: &mut Store) -> Result<(Js, String), No> {
    let word = |at: usize| argv.words[at].as_str();
    let given = |name: &str| argv.text(name).filter(|value| !value.is_empty());
    let needed = |name: &str| given(name).ok_or(OnlyJs);
    let (task, said) = match verb {
        "ls" => {
            if let Some(kind) = given("--kind") {
                steps(kind)?;
            }
            let owner = argv.text("--owner").map(owner_of).transpose()?.flatten();
            let agents = Agents::read()?;
            let is = |task: &JsObj, key: &str, option: &str| {
                given(option).is_none_or(|wanted| text(task, key) == wanted)
            };
            let same = |a: &str, b: &str| a.to_lowercase() == b.to_lowercase();
            let is_blocked = |task: &JsObj| {
                text(task, "state") != "done"
                    && (block(task).is_some() || !texts(task, "blockedBy").is_empty())
            };
            store.tasks.retain(|task| {
                is(task, "kind", "--kind")
                    && is(task, "state", "--state")
                    && owner
                        .as_ref()
                        .is_none_or(|it| same(text(task, "owner"), it))
                    && given("--tag")
                        .is_none_or(|tag| texts(task, "tags").iter().any(|it| same(it, tag)))
                    && (!argv.has("--blocked") || is_blocked(task))
            });
            return Ok((listed(&store.tasks, &agents), table(&store.tasks, &agents)));
        }
        "get" => {
            let task = store.get(word(0))?;
            let text = described(task, &Agents::read()?);
            return Ok((Js::Obj(task.clone()), text));
        }
        "tree" => return Ok(tree(&store.tasks, argv.words.first())?),
        "digest" => return Ok(digest(&store.tasks)?),
        "reconcile" => return Ok(reconcile(store)?),
        "new" => {
            let task = store.add(argv)?;
            let said = format!("created {}", text(&task, "_id"));
            (task, said)
        }
        "claim" => {
            let owner = text(store.get(word(0))?, "owner").to_string();
            let next = owner_of(argv.text("--owner").unwrap_or("me"))?.ok_or(OnlyJs)?;
            let is_at_it = matches!(Agents::read()?.state(&owner), "active" | "idle");
            if is_at_it && owner != next && !argv.has("--force") || js::trim(&next).is_empty() {
                return Err(No::OnlyJs);
            }
            let mut faster = None;
            let claimed = store.update(word(0), |_, task, _| {
                let now = text(task, "owner");
                if now != owner {
                    faster = Some(now.to_string());
                    return Err(OnlyJs);
                }
                Ok(JsObj::new().with("owner", js::trim(&next)))
            });
            if let Some(now) = faster {
                let [now, owner] = [&now, &owner].map(|it| match it.as_str() {
                    "" => "(none)",
                    name => name,
                });
                return Err(No::Says(format!(
                    "task {}: owner changed to {now} while claiming (expected {owner}) — \
                     re-read it and try again",
                    word(0)
                )));
            }
            (claimed?, format!("claimed {} → {next}", word(0)))
        }
        "transition" => {
            let task = store.update(word(0), |_, task, now| {
                let state = text(task, "state");
                let is_it = |(from, to, _): &&Step| *from == state && *to == word(1);
                let step = steps(text(task, "kind"))?.iter().find(is_it);
                let (_, _, gate) = step.ok_or(OnlyJs)?;
                let mut change = JsObj::new().with("state", word(1)).with("updatedAt", now);
                if let Some(gate) = gate {
                    let mut gates = texts(task, "satisfiedGates");
                    if !gates.contains(gate) {
                        return Err(OnlyJs);
                    }
                    gates.retain(|one| one != gate);
                    change.set("satisfiedGates", gates);
                }
                Ok(change)
            })?;
            (task, format!("transitioned {} -> {}", word(0), word(1)))
        }
        "approve" => {
            let (gate, by) = (word(1), word(2));
            let task = store.update(word(0), |_, task, now| {
                let state = text(task, "state");
                let is_it = |(from, _, needs): &Step| *from == state && *needs == Some(gate);
                let is_own = js::trim(text(task, "owner")).to_lowercase() == by.to_lowercase();
                if is_own || !steps(text(task, "kind"))?.iter().any(is_it) {
                    return Err(OnlyJs);
                }
                let mut evidence = JsObj::new();
                for (key, option) in [("note", "--note"), ("link", "--link")] {
                    if let Some(value) = argv.text(option) {
                        evidence.set(key, value);
                    }
                }
                evidence = evidence
                    .with("gate", gate)
                    .with("passedAt", now)
                    .with("validator", by);
                let criteria = text(task, "acceptanceCriteria");
                if !criteria.is_empty() {
                    evidence.set("acceptanceCriteriaAtApproval", criteria);
                }
                let mut gates: Vec<&str> = Vec::new();
                for one in texts(task, "satisfiedGates").into_iter().chain([gate]) {
                    if !gates.contains(&one) {
                        gates.push(one);
                    }
                }
                let evidence = objects(task, "verifyEvidence")
                    .chain([&evidence])
                    .cloned()
                    .collect::<Vec<_>>();
                Ok(JsObj::new()
                    .with("satisfiedGates", gates)
                    .with("verifyEvidence", evidence))
            })?;
            let said = format!("approved \"{gate}\" on {} (validator: {by})", word(0));
            (task, said)
        }
        "set-criteria" => {
            let criteria = argv.words[1..].join(" ");
            let task = store.update(word(0), |_, _, _| {
                Ok(JsObj::new().with("acceptanceCriteria", js::trim(&criteria)))
            })?;
            (task, format!("set acceptance criteria on {}", word(0)))
        }
        "block" => {
            let of = needed("--type")?;
            let mut block = JsObj::new().with("type", of);
            match of {
                "blocked-by-task" => block.set("taskId", needed("--task")?),
                "blocked-by-human" => {
                    block.set("who", needed("--who")?);
                    if let Some(question) = argv.text("--question") {
                        block.set("question", question);
                    }
                    if let Some(options) = argv.lists.get("--options") {
                        block.set("options", options.clone());
                    }
                }
                "blocked-by-external" => block.set("signal", needed("--signal")?),
                "waiting-on-agent" => block.set("agentId", needed("--agent")?),
                _ => return Err(No::OnlyJs),
            }
            let said = format!("blocked {}: {}", word(0), describe(&block));
            (store.set_block(word(0), block)?, said)
        }
        "unblock" => {
            let task = store.set_block(word(0), Js::Null)?;
            (task, format!("unblocked {}", word(0)))
        }
        "dep" => {
            let (id, other) = (word(1), word(2));
            let adds = match word(0) {
                "add" => true,
                "rm" => false,
                _ => return Err(No::OnlyJs),
            };
            let task = store.update(id, |store, task, _| {
                let mut deps = texts(task, "blockedBy");
                deps.retain(|dep| *dep != other || adds);
                if adds {
                    store.get(other)?;
                    if store.depends_on(other, id, &mut HashSet::new()) {
                        return Err(OnlyJs);
                    }
                    deps.push(other);
                    deps.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
                    deps.dedup();
                }
                Ok(JsObj::new().with("blockedBy", deps))
            })?;
            let did = if adds { "added" } else { "removed" };
            (task, format!("{did} dep {other} on {id}"))
        }
        _ => return Err(No::OnlyJs),
    };
    let text = format!("{said}\n{}", described(&task, &Agents::default()));
    Ok((Js::Obj(task), text))
}

// ---------------------------------------------------------------------------
// Tasks and agents
// ---------------------------------------------------------------------------

/// A text of a record, which is empty when it has none.
fn text<'a>(doc: &'a JsObj, key: &str) -> &'a str {
    doc.get(key).and_then(Js::as_str).unwrap_or_default()
}

fn items<'a>(doc: &'a JsObj, key: &str) -> &'a [Js] {
    match doc.get(key) {
        Some(Js::Arr(items)) => items,
        _ => &[],
    }
}

fn texts<'a>(doc: &'a JsObj, key: &str) -> Vec<&'a str> {
    items(doc, key).iter().filter_map(Js::as_str).collect()
}

fn objects<'a>(doc: &'a JsObj, key: &str) -> impl Iterator<Item = &'a JsObj> {
    items(doc, key).iter().filter_map(Js::as_obj)
}

fn block(task: &JsObj) -> Option<&JsObj> {
    task.get("block").and_then(Js::as_obj)
}

/// Whether a task is as this version writes it. In one of another version, or
/// from an editor, there can be anything.
fn is_known(task: &JsObj) -> bool {
    let is_text = |doc: &JsObj, key: &str| doc.get(key).is_some_and(|it| it.as_str().is_some());
    let is_text_or_none = |doc: &JsObj, key: &str| doc.get(key).is_none() || is_text(doc, key);
    let is_list = |key: &str, of: &dyn Fn(&Js) -> bool| match task.get(key) {
        Some(Js::Arr(items)) => items.iter().all(of),
        _ => false,
    };
    let is_evidence = |it: &Js| {
        it.as_obj().is_some_and(|it| {
            is_text(it, "gate")
                && is_text(it, "validator")
                && is_text_or_none(it, "link")
                && is_text_or_none(it, "acceptanceCriteriaAtApproval")
        })
    };
    let is_block = |block: &JsObj| match text(block, "type") {
        "blocked-by-task" => is_text(block, "taskId"),
        "blocked-by-human" => {
            is_text(block, "who")
                && is_text_or_none(block, "question")
                && is_text_or_none(block, "actionLink")
        }
        "blocked-by-external" => is_text(block, "signal"),
        "waiting-on-agent" => is_text(block, "agentId"),
        "waiting-on-answer" => is_text(block, "agentId") && is_text_or_none(block, "question"),
        _ => false,
    };
    let needed = [
        "_id",
        "kind",
        "state",
        "summary",
        "description",
        "createdAt",
        "updatedAt",
    ];
    needed.iter().all(|key| is_text(task, key))
        && ["targetTier", "acceptanceCriteria", "owner"]
            .iter()
            .all(|key| is_text_or_none(task, key))
        && ["blockedBy", "tags", "satisfiedGates"]
            .iter()
            .all(|key| is_list(key, &|it| it.as_str().is_some()))
        && is_list("verifyEvidence", &is_evidence)
        && match task.get("block") {
            None | Some(Js::Null) => true,
            Some(block) => block.as_obj().is_some_and(is_block),
        }
        && matches!(task.get("blockRev"), None | Some(Js::Num(_)))
}

/// `resolveSelf`: the id of the agent that this runs in.
fn self_id() -> Native<Option<String>> {
    let pid = match std::env::var("AGENT_YES_PID") {
        Err(std::env::VarError::NotPresent) => return Ok(None),
        Ok(pid) if pid.is_empty() => return Ok(None),
        Ok(pid) if is_count(&pid) => pid.parse::<f64>().map_err(|_| OnlyJs)?,
        _ => return Err(OnlyJs),
    };
    let all = Agents::read()?.0;
    let has = |key: &str| all.iter().find(|it| finite(it, key) == Some(pid));
    let id = has("wrapper_pid")
        .or_else(|| has("pid"))
        .map(|it| text(it, "agent_id"));
    Ok(id.filter(|id| !id.is_empty()).map(str::to_string))
}

/// `resolveOwnerArg`
fn owner_of(given: &str) -> Native<Option<String>> {
    match given {
        "" | "none" => Ok(None),
        "me" => self_id()?.map(Some).ok_or(OnlyJs),
        _ => Ok(Some(given.to_string())),
    }
}

/// The registry, with the agents that have ended.
#[derive(Default)]
struct Agents(Vec<JsObj>);

impl Agents {
    fn read() -> Native<Self> {
        let all = read_global_registry()?;
        let is_odd = |agent: &JsObj| {
            ["agent_id", "status"]
                .iter()
                .any(|key| !matches!(agent.get(key), None | Some(Js::Null | Js::Str(_))))
        };
        if all.iter().any(is_odd) {
            return Err(OnlyJs);
        }
        Ok(Agents(all))
    }

    fn get(&self, id: &str) -> Option<&JsObj> {
        let is_it = |agent: &&JsObj| !id.is_empty() && text(agent, "agent_id") == id;
        self.0.iter().find(is_it)
    }

    /// `ownerLiveness`: "unknown" for somebody who is no agent.
    fn state(&self, id: &str) -> &str {
        match self.get(id).map_or("", |agent| text(agent, "status")) {
            "" => "unknown",
            state => state,
        }
    }
}

// ---------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------

/// `resolveTodoRoot`: the worktrees of a repository share one list.
fn root(given: Option<&str>) -> Native<PathBuf> {
    const PINNED: &str = "AGENT_YES_TODO_ROOT";
    let here = std::env::current_dir().map_err(|_| OnlyJs)?;
    let pinned = match std::env::var(PINNED) {
        // bun reads a `.env` where it starts, and this program does not.
        Err(std::env::VarError::NotPresent) if given.is_none() => {
            let files = fs::read_dir(&here).into_iter().flatten().flatten();
            let mut env_files =
                files.filter(|it| it.file_name().as_encoded_bytes().starts_with(b".env"));
            let names_it =
                |text: Vec<u8>| text.windows(PINNED.len()).any(|w| w == PINNED.as_bytes());
            if env_files.any(|it| fs::read(it.path()).is_ok_and(names_it)) {
                return Err(OnlyJs);
            }
            String::new()
        }
        pinned => pinned.unwrap_or_default(),
    };
    if let Some(root) = given.or(Some(&pinned)
        .filter(|it| !it.is_empty())
        .map(|it| it.as_str()))
    {
        let is_named = !root.is_empty();
        return is_named
            .then(|| lexical_resolve(&here, Path::new(root)))
            .ok_or(OnlyJs);
    }
    let common = printed(
        own_env(&mut Command::new("git"))
            .args(["rev-parse", "--git-common-dir"])
            .current_dir(&here),
        Some(Duration::from_secs(2)),
    );
    let common = common.as_deref().map(js::trim).filter(|it| !it.is_empty());
    Ok(match common {
        Some(dir) => {
            let dir = lexical_resolve(&here, Path::new(dir));
            dir.parent().unwrap_or(&dir).to_path_buf()
        }
        None => here,
    })
}

/// `TodoStore`: a line for each change, of which the later ones count.
struct Store {
    file: PathBuf,
    tasks: Vec<JsObj>,
}

impl Store {
    fn open(given: Option<&str>) -> Native<Self> {
        let mut store = Store {
            file: root(given)?.join(".agent-yes").join("todos.jsonl"),
            tasks: Vec::new(),
        };
        store.load()?;
        Ok(store)
    }

    fn make_dir(&self) -> Native<()> {
        let dir = self.file.parent().ok_or(OnlyJs)?;
        fs::create_dir_all(dir).map_err(|_| OnlyJs)
    }

    fn beside(&self, suffix: &str) -> PathBuf {
        let mut name = self.file.clone().into_os_string();
        name.push(suffix);
        name.into()
    }

    fn load(&mut self) -> Native<()> {
        let raw = match fs::read(&self.file) {
            Ok(raw) => raw,
            // The other file is what a writer left that was stopped halfway.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && !self.beside("~").exists() => {
                Vec::new()
            }
            Err(_) => return Err(OnlyJs),
        };
        self.tasks = json_documents(&raw)?.collect();
        self.tasks.iter().all(is_known).then_some(()).ok_or(OnlyJs)
    }

    fn get(&self, id: &str) -> Native<&JsObj> {
        let is_it = |task: &&JsObj| text(task, "_id") == id;
        self.tasks.iter().find(is_it).ok_or(OnlyJs)
    }

    /// `withStoreLock`: one writer at a time, in whichever language.
    fn alone(&self) -> Native<(RegistryLock, Undisturbed)> {
        let lock = self.beside(".writelock");
        for _ in 0..200 {
            let undisturbed = Undisturbed::now();
            match try_lock(&lock) {
                Ok(lock) => return Ok((lock, undisturbed)),
                Err(e) if is_taken(&e) => drop(undisturbed),
                Err(_) => break,
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        Err(OnlyJs)
    }

    /// Goes by what the file has when nobody else writes. `change` gives the
    /// lines to add.
    fn write(&mut self, change: impl FnOnce(&Self, &str) -> Native<Vec<JsObj>>) -> Native<()> {
        self.make_dir()?;
        let _alone = self.alone()?;
        self.load()?;
        let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let lines = change(self, &now)?;
        let _file = acquire_lock(&self.file).ok_or(OnlyJs)?;
        append(&self.file, &lines).map_err(|_| OnlyJs)?;
        for line in lines {
            let is_it = |task: &&mut JsObj| text(task, "_id") == text(&line, "_id");
            match self.tasks.iter_mut().find(is_it) {
                Some(task) => task.spread(line),
                None => self.tasks.push(line),
            }
        }
        Ok(())
    }

    /// `rawUpdate`: one task, which is given back as it is then.
    fn update(
        &mut self,
        id: &str,
        change: impl FnOnce(&Self, &JsObj, &str) -> Native<JsObj>,
    ) -> Native<JsObj> {
        self.write(|store, now| {
            let mut line = JsObj::new().with("_id", id);
            line.spread(change(store, store.get(id)?, now)?);
            Ok(vec![line.with("updatedAt", now)])
        })?;
        self.get(id).cloned()
    }

    fn set_block(&mut self, id: &str, block: impl Into<Js>) -> Native<JsObj> {
        self.update(id, |_, task, _| Ok(blocked_by(task, block)))
    }

    /// `create`
    fn add(&mut self, argv: &Args) -> Native<JsObj> {
        let list = |name: &str| argv.lists.get(name).cloned().unwrap_or_default();
        let owner = argv.text("--owner").map_or_else(self_id, owner_of)?;
        let kind = argv.text("--kind").ok_or(OnlyJs)?;
        let (state, ..) = steps(kind)?[0];
        self.write(|store, now| {
            for dep in list("--dep") {
                store.get(&dep)?;
            }
            let mut last = 0.0_f64;
            for task in &store.tasks {
                last = last.max(number_of(text(task, "_id"))?);
            }
            let mut task = JsObj::new()
                .with("_id", format!("T{}", js::number(last + 1.0)))
                .with("kind", kind)
                .with("state", state)
                .with("summary", argv.words.join(" "))
                .with(
                    "description",
                    argv.text("--description").unwrap_or_default(),
                )
                .with("blockedBy", list("--dep"))
                .with("tags", list("--tag"))
                .with("satisfiedGates", Js::Arr(Vec::new()))
                .with("verifyEvidence", Js::Arr(Vec::new()))
                .with("createdAt", now)
                .with("updatedAt", now);
            let criteria = argv.text("--acceptance-criteria").unwrap_or_default();
            for (key, value) in [
                ("targetTier", argv.text("--tier").unwrap_or_default()),
                ("acceptanceCriteria", js::trim(criteria)),
                ("owner", owner.as_deref().unwrap_or_default()),
            ] {
                if !value.is_empty() {
                    task.set(key, value);
                }
            }
            Ok(vec![task])
        })?;
        self.tasks.last().cloned().ok_or(OnlyJs)
    }

    /// `dependsOn`
    fn depends_on<'a>(&'a self, from: &'a str, other: &str, seen: &mut HashSet<&'a str>) -> bool {
        from == other
            || seen.insert(from)
                && self.get(from).is_ok_and(|task| {
                    let mut deps = texts(task, "blockedBy").into_iter();
                    deps.any(|dep| self.depends_on(dep, other, seen))
                })
    }
}

/// As long as this is there, a signal that ends the program waits: a lock that is
/// left behind stops all writers for ten seconds.
struct Undisturbed {
    #[cfg(unix)]
    before: libc::sigset_t,
}

impl Undisturbed {
    fn now() -> Self {
        // SAFETY: both sets are of this function, and an empty one is all zeros.
        #[cfg(unix)]
        unsafe {
            let mut ends: libc::sigset_t = std::mem::zeroed();
            let mut before = std::mem::zeroed();
            for signal in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP] {
                libc::sigaddset(&mut ends, signal);
            }
            libc::pthread_sigmask(libc::SIG_BLOCK, &ends, &mut before);
            Undisturbed { before }
        }
        #[cfg(not(unix))]
        Undisturbed {}
    }
}

impl Drop for Undisturbed {
    fn drop(&mut self) {
        // SAFETY: what `now` got.
        #[cfg(unix)]
        unsafe {
            libc::pthread_sigmask(libc::SIG_SETMASK, &self.before, std::ptr::null_mut());
        }
    }
}

/// `Number(id.replace(/^T/, "")) || 0`
fn number_of(id: &str) -> Native<f64> {
    let number = id.strip_prefix('T').unwrap_or(id);
    if is_count(number) {
        return number.parse().map_err(|_| OnlyJs);
    }
    // Anything else that could be a number begins with one of these.
    let odd = |c: char| c.is_ascii_digit() || c.is_whitespace() || "+-.I\u{feff}".contains(c);
    if number.starts_with(odd) {
        return Err(OnlyJs);
    }
    Ok(0.0)
}

/// What `setBlock` changes. The number tells two equal ones apart.
fn blocked_by(task: &JsObj, block: impl Into<Js>) -> JsObj {
    let before = finite(task, "blockRev").unwrap_or(0.0);
    JsObj::new()
        .with("block", block)
        .with("blockRev", before + 1.0)
}

/// Adds lines, or nothing.
fn append(file: &Path, lines: &[JsObj]) -> std::io::Result<()> {
    let mut file = OpenOptions::new()
        .create(true)
        .read(true)
        .append(true)
        .open(file)?;
    let size = file.metadata()?.len();
    let mut last = [b'\n'];
    if size > 0 {
        file.seek(SeekFrom::End(-1))?;
        file.read_exact(&mut last)?;
    }
    // A writer that was stopped halfway left its line without an end.
    let mut text = String::from(if last == *b"\n" { "" } else { "\n" });
    for line in lines {
        text += &(Js::Obj(line.clone()).stringify() + "\n");
    }
    file.write_all(text.as_bytes())
        .inspect_err(|_| drop(file.set_len(size)))
}

// ---------------------------------------------------------------------------
// What is printed
// ---------------------------------------------------------------------------

/// `describeBlock`
fn describe(block: &JsObj) -> String {
    let part = |before: &str, key: &str, after: &str| match text(block, key) {
        "" => String::new(),
        value => format!("{before}{value}{after}"),
    };
    let whom = text(block, "agentId");
    match text(block, "type") {
        "blocked-by-task" => format!("blocked by task {}", text(block, "taskId")),
        "blocked-by-human" => {
            let link = part(" (action: ", "actionLink", ")");
            let who = text(block, "who");
            format!("waiting on {who}{}{link}", part(": ", "question", ""))
        }
        "blocked-by-external" => format!("waiting on external signal: {}", text(block, "signal")),
        "waiting-on-agent" => format!("waiting on agent {whom}"),
        _ => format!(
            "waiting for an answer from {whom}{}",
            part(": ", "question", "")
        ),
    }
}

/// `blockedOnAgent`
fn waits_for(task: &JsObj) -> &str {
    block(task).map_or("", |block| text(block, "agentId"))
}

/// `renderRecord`
fn described(task: &JsObj, agents: &Agents) -> String {
    let mut lines = vec![format!(
        "{} [{}] {}",
        text(task, "_id"),
        text(task, "state"),
        text(task, "summary")
    )];
    let mut kind = format!("kind:    {}", text(task, "kind"));
    if !text(task, "targetTier").is_empty() {
        kind += &format!("  tier:{}", text(task, "targetTier"));
    }
    lines.push(kind);
    for (name, key) in [
        ("owner:   ", "owner"),
        ("acceptanceCriteria: ", "acceptanceCriteria"),
    ] {
        if !text(task, key).is_empty() {
            lines.push(format!("{name}{}", text(task, key)));
        }
    }
    if let Some(block) = block(task) {
        let agent = waits_for(task);
        let state = match agents.state(agent) {
            "unknown" => String::new(),
            state => format!(" [{agent} is {state}]"),
        };
        lines.push(format!("block:   {}{state}", describe(block)));
    }
    for (name, key) in [
        ("blockedBy: ", "blockedBy"),
        ("tags:    ", "tags"),
        ("satisfiedGates: ", "satisfiedGates"),
    ] {
        let all = texts(task, key);
        if !all.is_empty() {
            lines.push(format!("{name}{}", all.join(", ")));
        }
    }
    let evidence = objects(task, "verifyEvidence").map(|it| {
        let part = |before: &str, key: &str, after: &str| match text(it, key) {
            "" => String::new(),
            value => format!("{before}{value}{after}"),
        };
        format!(
            "{} by {}{}{}",
            text(it, "gate"),
            text(it, "validator"),
            part(" (", "link", ")"),
            part(" [criteria: ", "acceptanceCriteriaAtApproval", "]")
        )
    });
    let evidence: Vec<String> = evidence.collect();
    if !evidence.is_empty() {
        lines.push(format!("evidence: {}", evidence.join("; ")));
    }
    lines.push(format!("created: {}", text(task, "createdAt")));
    lines.push(format!("updated: {}", text(task, "updatedAt")));
    if !text(task, "description").is_empty() {
        lines.push(String::new());
        lines.push(text(task, "description").to_string());
    }
    lines.join("\n")
}

/// `ay todo ls --format json`
fn listed(tasks: &[JsObj], agents: &Agents) -> Js {
    let row = |task: &JsObj| {
        let mut row = task.clone();
        row.set("ownerLiveness", agents.state(text(task, "owner")));
        if !waits_for(task).is_empty() {
            row.set("waitingOnLiveness", agents.state(waits_for(task)));
        }
        row
    };
    tasks.iter().map(row).collect::<Vec<_>>().into()
}

/// `renderList`
fn table(tasks: &[JsObj], agents: &Agents) -> String {
    if tasks.is_empty() {
        return "(no tasks match)".to_string();
    }
    let named = |id: &str| match agents.state(id) {
        "unknown" => id.to_string(),
        state => format!("{id}({state})"),
    };
    let head = ["ID", "STATE", "KIND", "OWNER", "WAITING-ON", "SUMMARY"].map(str::to_string);
    let mut rows = vec![head];
    rows.extend(tasks.iter().map(|task| {
        [
            text(task, "_id").to_string(),
            text(task, "state").to_string(),
            text(task, "kind").to_string(),
            named(text(task, "owner")),
            named(waits_for(task)),
            text(task, "summary").to_string(),
        ]
    }));
    let somebody_waits = tasks.iter().any(|task| !waits_for(task).is_empty());
    let columns = (0..6).filter(|column| *column != 4 || somebody_waits);
    let widest = |column: usize| rows.iter().map(|row| js::len(&row[column])).max();
    let widths: Vec<_> = columns.map(|it| (it, widest(it).unwrap_or(0))).collect();
    let line = |row: &[String; 6]| {
        let cell = |(column, width): &(usize, usize)| {
            let cell = &row[*column];
            format!("{cell}{}", " ".repeat(width - js::len(cell)))
        };
        let cells: Vec<String> = widths.iter().map(cell).collect();
        js::trim_end(&cells.join("  ")).to_string()
    };
    rows.iter().map(line).collect::<Vec<_>>().join("\n")
}

/// Tasks by their ids.
fn by_id(tasks: &[JsObj]) -> HashMap<&str, &JsObj> {
    let with_id = |task| (text(task, "_id"), task);
    tasks.iter().map(with_id).collect()
}

/// `renderTree` and `buildTreeJSON`: below a task is what it waits for.
fn tree(tasks: &[JsObj], id: Option<&String>) -> Native<(Js, String)> {
    let all = by_id(tasks);
    let deps = |task: &JsObj| {
        let known = |id: &&str| all.get(id).copied();
        texts(task, "blockedBy")
            .iter()
            .filter_map(known)
            .collect::<Vec<_>>()
    };
    let roots: Vec<&JsObj> = match id {
        Some(id) => vec![*all.get(id.as_str()).ok_or(OnlyJs)?],
        None => {
            let waited_for: HashSet<&str> =
                tasks.iter().flat_map(|it| texts(it, "blockedBy")).collect();
            let is_root = |task: &&JsObj| {
                !waited_for.contains(text(task, "_id")) && !texts(task, "blockedBy").is_empty()
            };
            tasks.iter().filter(is_root).collect()
        }
    };

    fn draw<'a>(
        task: &'a JsObj,
        deps: &impl Fn(&JsObj) -> Vec<&'a JsObj>,
        (before, below): (String, String),
        seen: &mut HashSet<&'a str>,
        lines: &mut Vec<String>,
    ) {
        let owner = match text(task, "owner") {
            "" => String::new(),
            owner => format!("  owner:{owner}"),
        };
        let (id, state) = (text(task, "_id"), text(task, "state"));
        let summary = text(task, "summary");
        lines.push(format!("{before}{id} [{state}] {summary}{owner}"));
        if !seen.insert(id) {
            return;
        }
        let deps_of = deps(task);
        for (at, dep) in deps_of.iter().enumerate() {
            let (branch, line) = match at + 1 == deps_of.len() {
                true => ("└─ ", "   "),
                false => ("├─ ", "│  "),
            };
            let places = (format!("{below}{branch}"), format!("{below}{line}"));
            draw(dep, deps, places, seen, lines);
        }
    }
    let mut lines = Vec::new();
    for root in &roots {
        let places = Default::default();
        draw(root, &deps, places, &mut HashSet::new(), &mut lines);
    }
    if roots.is_empty() {
        lines.push("(no dependency links)".to_string());
    }

    fn node<'a>(
        task: &'a JsObj,
        deps: &impl Fn(&JsObj) -> Vec<&'a JsObj>,
        above: &mut Vec<&'a str>,
    ) -> JsObj {
        let id = text(task, "_id");
        let mut out = JsObj::new()
            .with("id", id)
            .with("state", text(task, "state"))
            .with("summary", text(task, "summary"));
        if !text(task, "owner").is_empty() {
            out.set("owner", text(task, "owner"));
        }
        let mut children = Vec::new();
        if !above.contains(&id) {
            above.push(id);
            children.extend(deps(task).iter().map(|dep| node(dep, deps, above)));
            above.pop();
        }
        out.with("children", children)
    }
    let nodes = roots.iter().map(|root| node(root, &deps, &mut Vec::new()));
    Ok((nodes.collect::<Vec<_>>().into(), lines.join("\n")))
}

/// `declaredTaskDeps`
fn waits_for_tasks(task: &JsObj) -> Vec<&str> {
    let mut deps = texts(task, "blockedBy");
    if let Some(block) = block(task).filter(|it| text(it, "type") == "blocked-by-task") {
        deps.push(text(block, "taskId"));
    }
    deps
}

/// `unblockedTasks`: what they waited for is done.
fn unblocked(tasks: &[JsObj]) -> Vec<&JsObj> {
    let all = by_id(tasks);
    let is_done = |id: &&str| all.get(id).is_some_and(|it| text(it, "state") == "done");
    let is_free = |task: &&JsObj| {
        let deps = waits_for_tasks(task);
        text(task, "state") != "done" && !deps.is_empty() && deps.iter().all(is_done)
    };
    tasks.iter().filter(is_free).collect()
}

/// By what bun's `localeCompare` orders these characters (node's does the same,
/// but for a few languages): letters first by themselves, and then small before
/// capital ones.
fn locale_order(name: &str) -> Native<(Vec<usize>, Vec<bool>)> {
    const ORDER: &str = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789abcdefghijklmnopqrstuvwxyz";
    let place = |c: char| ORDER.find(c.to_ascii_lowercase()).ok_or(OnlyJs);
    let places = name.chars().map(place).collect::<Native<_>>()?;
    Ok((
        places,
        name.chars().map(|c| c.is_ascii_uppercase()).collect(),
    ))
}

/// `renderDigest`
fn digest(tasks: &[JsObj]) -> Native<(Js, String)> {
    let all = by_id(tasks);
    let free = unblocked(tasks);
    let is_free = |task: &JsObj| free.iter().any(|it| text(it, "_id") == text(task, "_id"));
    let mut streams: Vec<(&str, Vec<&JsObj>)> = Vec::new();
    for task in tasks {
        let mut tags = texts(task, "tags");
        if tags.is_empty() {
            tags.push("(untagged)");
        }
        for tag in tags {
            match streams.iter_mut().find(|(name, _)| *name == tag) {
                Some((_, tasks)) => tasks.push(task),
                None => streams.push((tag, vec![task])),
            }
        }
    }
    for (name, _) in &streams {
        locale_order(name)?;
    }
    streams.sort_by_cached_key(|(name, _)| locale_order(name).ok());

    let mut lines = Vec::new();
    for (stream, tasks) in streams {
        let mut states: Vec<&str> = tasks.iter().map(|task| text(task, "state")).collect();
        states.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        states.dedup();
        let of = |state: &str| {
            let is_it = |task: &&&JsObj| text(task, "state") == state;
            tasks.iter().filter(is_it).copied().collect::<Vec<_>>()
        };
        let counts: Vec<String> = states
            .iter()
            .map(|state| format!("{state}:{}", of(state).len()))
            .collect();
        lines.push(format!("## {stream}  ({})", counts.join(" ")));
        for task in states.iter().flat_map(|state| of(state)) {
            let mut open = waits_for_tasks(task);
            open.retain(|id| all.get(id).is_none_or(|it| text(it, "state") != "done"));
            let mut more = Vec::new();
            if !text(task, "owner").is_empty() {
                more.push(format!("owner:{}", text(task, "owner")));
            }
            if let Some(block) = block(task) {
                more.push(format!("block:{}", text(block, "type")));
            }
            if !open.is_empty() {
                more.push(format!("blockedBy:{}", open.join(",")));
            }
            if is_free(task) {
                more.push("UNBLOCKED".to_string());
            }
            let more = match more.is_empty() {
                true => String::new(),
                false => format!("  [{}]", more.join(" ")),
            };
            let (id, state) = (text(task, "_id"), text(task, "state"));
            lines.push(format!("  [{state}] {id} {}{more}", text(task, "summary")));
        }
        lines.push(String::new());
    }
    if !free.is_empty() {
        lines.push("## unblocked (all blockers reached done — resume these)".to_string());
    }
    for task in &free {
        let owner = match text(task, "owner") {
            "" => String::new(),
            owner => format!("  (owner:{owner})"),
        };
        let (id, summary) = (text(task, "_id"), text(task, "summary"));
        lines.push(format!("  {id} {summary}{owner}"));
    }
    if tasks.is_empty() {
        lines.push("(no tasks)".to_string());
    }
    let free: Vec<&str> = free.iter().map(|task| text(task, "_id")).collect();
    let doc = JsObj::new()
        .with("tasks", tasks.to_vec())
        .with("unblocked", free);
    Ok((doc.into(), js::trim_end(&lines.join("\n")).to_string()))
}

/// `reconcileTodos`, and what the command makes of it. Nobody else writes
/// between the look and the change here, so that nothing has to be skipped.
fn reconcile(store: &mut Store) -> Native<(Js, String)> {
    let agents = Agents::read()?;
    let mut found = Found::among(&store.tasks, &agents, "");
    if !found.lines.is_empty() {
        store.write(|store, now| {
            found = Found::among(&store.tasks, &agents, now);
            Ok(std::mem::take(&mut found.lines))
        })?;
    }
    let text = match found.said.is_empty() {
        true => "(nothing to reconcile)".to_string(),
        false => found.said.join("\n"),
    };
    let doc = JsObj::new()
        .with("actions", found.actions)
        .with("applied", found.said);
    Ok((doc.into(), text))
}

#[derive(Default)]
struct Found {
    actions: Vec<JsObj>,
    said: Vec<String>,
    lines: Vec<JsObj>,
}

impl Found {
    fn among(tasks: &[JsObj], agents: &Agents, now: &str) -> Self {
        let mut found = Found::default();
        let mut orphans = HashSet::new();
        for task in tasks {
            let (id, state) = (text(task, "_id"), text(task, "state"));
            let owner = text(task, "owner");
            if state == "done" || state == "orphaned" {
                continue;
            }
            let action = |of: &str| JsObj::new().with("type", of).with("taskId", id);
            let mut change = |change: JsObj| {
                let mut line = JsObj::new().with("_id", id);
                line.spread(change);
                found.lines.push(line.with("updatedAt", now));
            };
            if agents.state(owner) == "exited" {
                let idle = agents.0.iter().filter(|it| text(it, "status") == "idle");
                let ids = idle.map(|it| text(it, "agent_id"));
                let others: Vec<&str> = ids
                    .filter(|it| !it.is_empty() && *it != owner)
                    .take(3)
                    .collect();
                change(
                    JsObj::new()
                        .with("orphanedFrom", state)
                        .with("reassignCandidates", others.clone())
                        .with("state", "orphaned"),
                );
                let names = match others.is_empty() {
                    true => "(none idle)".to_string(),
                    false => others.join(", "),
                };
                found.said.push(format!(
                    "orphaned {id} (was {state}) — reassign candidates: {names}"
                ));
                found.actions.push(
                    action("orphan")
                        .with("from", state)
                        .with("expectedOwner", owner)
                        .with("candidates", others),
                );
                orphans.insert(id);
                continue;
            }
            let agent = waits_for(task);
            let has_ended_well = || {
                let code = agents.get(agent).and_then(|it| finite(it, "exit_code"));
                code == Some(0.0)
            };
            match (
                block(task).map_or("", |it| text(it, "type")),
                agents.state(agent),
            ) {
                ("waiting-on-answer", "exited") => {
                    let mut gone = action("answerer-gone").with("agentId", agent);
                    let mut said = format!("{id}: {agent} exited without answering");
                    if !owner.is_empty() {
                        gone.set("owner", owner);
                        said += &format!(" (asked by {owner})");
                    }
                    found.actions.push(gone);
                    found.said.push(said);
                }
                ("waiting-on-agent", ended)
                    if ended == "idle" || ended == "exited" && has_ended_well() =>
                {
                    change(blocked_by(task, Js::Null));
                    found.said.push(format!(
                        "cleared waiting-on-agent block on {id} (agent {agent})"
                    ));
                    let clear = action("clear-waiting-on-agent");
                    found.actions.push(clear.with("expectedAgentId", agent));
                }
                _ => {}
            }
        }
        for task in unblocked(tasks) {
            let (id, owner) = (text(task, "_id"), text(task, "owner"));
            if !owner.is_empty() && !orphans.contains(id) {
                let tell = JsObj::new().with("type", "notify-unblocked");
                found
                    .actions
                    .push(tell.with("taskId", id).with("owner", owner));
                found
                    .said
                    .push(format!("{id} is now unblocked (owner: {owner})"));
            }
        }
        found
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tags_are_in_the_order_of_every_locale() {
        // As `bun -e` sorts them with localeCompare.
        let sorted = [
            "-x",
            "(untagged)",
            "#x",
            "a b",
            "a_b",
            "a-b",
            "a.b",
            "a/b",
            "a1",
            "ab",
            "aB",
            "Ab",
            "x",
        ];
        let mut tags = sorted;
        tags.sort_unstable();
        assert_ne!(tags, sorted);
        tags.sort_by_cached_key(|tag| locale_order(tag).unwrap());
        assert_eq!(tags, sorted);
        assert!(locale_order("é").is_err());
    }

    #[test]
    fn the_next_number_follows_the_largest() {
        for (id, number) in [("T7", 7.0), ("12", 12.0), ("TODO", 0.0), ("", 0.0)] {
            assert_eq!(number_of(id), Ok(number), "{id}");
        }
        for id in ["T1.5", "T1e3", "T0x10", "T-1", "T Infinity"] {
            assert!(number_of(id).is_err(), "{id}");
        }
    }
}
