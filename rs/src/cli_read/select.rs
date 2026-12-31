//! `ay select`: picks an option of the menu an agent waits in, with the arrow keys and
//! Enter. (`cmdSelect` in ts/subcommands.ts.)

use super::*;
use crate::cli_control::{
    control_code_from_name, enforce_send_guards, probe_stdin_reachable, record_key_event,
    with_ipc_lock, write_keys_paced, StdinReachability, KEY_PACE_MS,
};

const HELP: &str = "\
Usage: ay select <keyword> <N> [options]

Pick option N of the selection menu a needs_input agent is parked on.
Re-parses the live menu (the same ❯-cursor detection `ay ls` uses), computes
how far the cursor must move, and sends that many Down/Up keys + Enter — so
it's robust to a pre-highlighted default (never assumes the cursor starts at 1)
and doesn't rely on numeric hotkeys (arrow-driven menus ignore them).

Examples:
  ay select 1234 2           # choose option 2
  ay select 1234 2 --wait    # …and block until the menu clears

Options:
      --pace     ms between keystrokes  [default: 40]
      --wait     Block until the agent leaves needs_input (or --timeout)
      --timeout  Seconds to wait with --wait  [default: 10]
      --all      Include exited agents
      --latest   Use most recent match
      --cwd      Restrict to agents under this dir
      --force    Skip the recency/self-send guard (also: AGENT_YES_FORCE_SEND=1)
  -h, --help     Show help
";

const SHAPE: Shape = Shape {
    flags: &["-h", "--help", "--wait", "--all", "--latest", "--force"],
    texts: &["--cwd"],
    counts: &["--pace", "--timeout"],
};

pub(super) fn select(args: &[String]) -> Native<i32> {
    let argv = read_args(args, &SHAPE)?;
    if wants_help(args) {
        write_stdout(HELP);
        return Ok(0);
    }
    // There, an agent reads from a named pipe, which only the JavaScript writes to.
    if cfg!(windows) {
        return Err(OnlyJs);
    }
    // It also says what is wrong with a number, or that there is none.
    let number = argv.words.get(1).and_then(|n| n.parse().ok());
    let n: u16 = number.filter(|n| *n > 0).ok_or(OnlyJs)?;
    let keyword = argv.words[0].as_str();
    stay_local(Some(keyword), &configured_remote_aliases())?;
    let opts = ListOpts {
        all: argv.has("--all"),
        active: false,
        latest: argv.has("--latest"),
        cwd_scope: argv.cwd_scope(),
    };
    let agent = match find_agent("select", Some(keyword), &opts)? {
        Ok(agent) => agent,
        Err(code) => return Ok(code),
    };
    let record = &agent.record;
    let (pid, cli) = (record.pid, &record.cli);
    let Some(fifo) = &record.fifo_file else {
        return fail("select", &format!("pid {pid}: no fifo_file recorded — this agent didn't register a stdin FIFO (an older agent, or one not started with --stdpush). Restarting it (ay restart {pid}) re-registers one."));
    };
    if agent.log_file().is_none() {
        return fail(
            "select",
            &format!("pid {pid}: no log_file recorded — can't read the menu to select from."),
        );
    }
    // Why nobody reads it, the JavaScript says.
    if probe_stdin_reachable(pid, Some(fifo)) != StdinReachability::Ok {
        return Err(OnlyJs);
    }
    let wait = argv.has("--wait");
    if wait {
        // What only the JavaScript can tell, it has to be asked before a key is sent.
        status_snapshot(&agent)?;
    }

    let force = argv.has("--force") || std::env::var("AGENT_YES_FORCE_SEND").as_deref() == Ok("1");
    let sender = match enforce_send_guards(record, force)? {
        Ok(sender) => sender,
        Err(why) => return fail("select", &why),
    };
    let screen = read_screen(&agent).unwrap_or_default();
    let Some(menu) = screen::patterns(cli).and_then(|cli| screen::menu(&screen, &cli)) else {
        return fail("select", &format!("pid {pid} ({cli}) is not parked on a selection menu (not needs_input).\n  Check with:  ay status {pid}"));
    };
    if !menu.options.contains(&n) {
        let options: Vec<String> = menu.options.iter().map(u16::to_string).collect();
        return fail(
            "select",
            &format!(
                "option {n} is out of range — this menu offers {}.",
                options.join(", ")
            ),
        );
    }

    let steps = usize::from(n.abs_diff(menu.cursor));
    let way = if n > menu.cursor { "down" } else { "up" };
    let keys = std::iter::repeat_n(way, steps).chain(["enter"]);
    let keys: Vec<String> = keys.flat_map(control_code_from_name).collect();
    let pace = argv.count("--pace").map_or(KEY_PACE_MS, |ms| ms as u64);
    let sent = with_ipc_lock(
        pid,
        || write_keys_paced(fifo, &keys, pace),
        |why| {
            write_stderr(&format!(
                "warning: ay key/select writing pid {pid} without the input lock ({why})\n"
            ))
        },
    );
    if let Err(why) = sent {
        return fail("select", &why);
    }
    let moved = match steps {
        0 => "cursor already there".to_string(),
        _ => format!("{steps}× {way}"),
    };
    write_stdout(&format!(
        "pid {pid} ({cli}): selected option {n} ({moved} + enter)\n"
    ));
    record_key_event(&sender, record, "select", &format!("option {n}"));
    if !wait {
        return Ok(0);
    }

    let seconds = argv.count("--timeout").unwrap_or(10);
    let end = Instant::now() + Duration::from_secs(seconds.max(1) as u64);
    while Instant::now() < end {
        std::thread::sleep(Duration::from_millis(250));
        let state = status_snapshot(&agent);
        let state = state
            .as_ref()
            .map(|now| now.get("state").and_then(Js::as_str));
        if state.is_ok_and(|state| state != Some("needs_input")) {
            write_stdout("  menu cleared — selection accepted.\n");
            return Ok(0);
        }
    }
    write_stdout(&format!(
        "  still needs_input after {seconds}s — re-check with 'ay status {pid}'.\n"
    ));
    Ok(1)
}
