//! Prototype of a native agent-yes terminal pane. See README.md.

mod app;
mod bench;
mod boxdraw;
mod font;
mod gpu;
mod keys;
mod net;
mod screen;

use std::{path::PathBuf, process::ExitCode, time::Instant};

const USAGE: &str = "\
agent-yes-console: native terminal pane for an agent-yes agent (prototype)

  agent-yes-console                  list the daemon's agents
  agent-yes-console <pid|keyword>    open one

  --url URL          daemon address (default http://127.0.0.1:7432)
  --token TOKEN      serve token (default: $AGENT_YES_TOKEN, then, for a daemon
                     on this machine, the token file in ~/.agent-yes)
  --watch            view only: never type, never affect the agent's size
  --font NAME        font family
  --font-size N      in points (default 13)
  --present MODE     auto, vsync, mailbox or immediate

  --bench [FILE]     measure drawing in a window; FILE is a JSON array of frames
  --bench-echo N     type N characters into the agent and time each until drawn
  --shot OUT.png     draw --vt FILE without a window, at --cols and --rows
";

pub type Error = Box<dyn std::error::Error + Send + Sync>;

#[derive(Default)]
pub struct Options {
    pub agent: Option<String>,
    pub url: String,
    pub token: Option<String>,
    pub watch: bool,
    pub font: Option<String>,
    pub font_size: f32,
    pub present: Option<wgpu::PresentMode>,
    pub bench: bool,
    pub frames: Option<PathBuf>,
    pub bench_echo: usize,
    pub shot: Option<PathBuf>,
    pub vt: Option<PathBuf>,
    pub cols: u16,
    pub rows: u16,
}

fn parse(args: impl Iterator<Item = String>) -> Result<Options, Error> {
    let mut o = Options {
        url: "http://127.0.0.1:7432".into(),
        font_size: 13.0,
        cols: 160,
        rows: 50,
        ..Default::default()
    };
    let mut args = args.peekable();
    while let Some(arg) = args.next() {
        if arg == "--bench" {
            o.bench = true;
            o.frames = args.next_if(|a| !a.starts_with('-')).map(Into::into);
            continue;
        }
        if arg == "--watch" {
            o.watch = true;
            continue;
        }
        if !arg.starts_with('-') {
            if o.agent.replace(arg).is_some() {
                return Err("only one agent can be opened".into());
            }
            continue;
        }
        let value = args
            .next()
            .ok_or_else(|| format!("unknown option or missing value: {arg}"))?;
        match arg.as_str() {
            "--url" => o.url = value,
            "--token" => o.token = Some(value),
            "--font" => o.font = Some(value),
            "--font-size" => o.font_size = value.parse::<f32>()?.clamp(6.0, 72.0),
            "--present" => {
                o.present = match value.as_str() {
                    "auto" => None,
                    "vsync" => Some(wgpu::PresentMode::Fifo),
                    "mailbox" => Some(wgpu::PresentMode::Mailbox),
                    "immediate" => Some(wgpu::PresentMode::Immediate),
                    _ => return Err(format!("unknown present mode: {value}").into()),
                }
            }
            "--bench-echo" => o.bench_echo = value.parse()?,
            "--shot" => o.shot = Some(value.into()),
            "--vt" => o.vt = Some(value.into()),
            "--cols" => o.cols = value.parse::<u16>()?.max(1),
            "--rows" => o.rows = value.parse::<u16>()?.max(1),
            _ => return Err(format!("unknown option: {arg}").into()),
        }
    }
    if o.watch && o.bench_echo > 0 {
        return Err("--bench-echo types, so it cannot be used with --watch".into());
    }
    Ok(o)
}

/// Whether `url` can only reach this machine, so its token file applies.
/// Accepts exact forms only: anything unusual (`user@`, odd ports) is not local.
fn is_local(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("http://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    ["127.0.0.1", "localhost", "[::1]"].iter().any(|host| {
        authority.strip_prefix(host).is_some_and(|port| {
            port.is_empty()
                || port
                    .strip_prefix(':')
                    .is_some_and(|p| p.parse::<u16>().is_ok())
        })
    })
}

fn token(o: &Options) -> Result<String, Error> {
    if let Some(t) = o
        .token
        .clone()
        .or_else(|| std::env::var("AGENT_YES_TOKEN").ok())
    {
        return Ok(t);
    }
    if !is_local(&o.url) {
        return Err("give --token for a daemon that is not on this machine".into());
    }
    let home = std::env::var_os("AGENT_YES_HOME")
        .map(PathBuf::from)
        .or_else(|| Some(std::env::home_dir()?.join(".agent-yes")))
        .ok_or("no home directory")?;
    let path = home.join(".serve-token");
    let token = std::fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(token.trim().to_owned())
}

fn run(o: Options, started: Instant) -> Result<(), Error> {
    if let Some(out) = &o.shot {
        return bench::shot(&o, out);
    }
    if o.bench {
        return app::run(o, None, started);
    }
    let client = net::Client::new(&o.url, &token(&o)?);
    let Some(agent) = &o.agent else {
        let agents = client.agents().map_err(|e| format!("{}: {e}", o.url))?;
        for a in &agents {
            let field = |k: &str| a[k].as_str().unwrap_or("").to_owned();
            println!(
                "{:>8}  {:<8} {:<8} {}",
                a["pid"],
                field("cli"),
                field("status"),
                field("title")
            );
        }
        if agents.is_empty() {
            println!("no agents");
        }
        return Ok(());
    };
    let (pid, size) = client
        .size(agent)
        .map_err(|e| format!("cannot open {agent:?}: {e}"))?;
    app::run(o, Some((client, pid, size)), started)
}

fn main() -> ExitCode {
    let started = Instant::now();
    if std::env::args().any(|a| a == "--help" || a == "-h") {
        print!("{USAGE}");
        return ExitCode::SUCCESS;
    }
    match parse(std::env::args().skip(1)).and_then(|o| run(o, started)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("agent-yes-console: {e}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_token_file_is_only_used_for_this_machine() {
        for url in [
            "http://127.0.0.1:7432",
            "http://localhost",
            "http://[::1]:80/x",
        ] {
            assert!(is_local(url), "{url}");
        }
        for url in [
            "http://127.0.0.1.example.com:7432",
            "http://localhost@example.com",
            "http://127.0.0.1:80@example.com",
            "http://example.com/127.0.0.1",
            "http://127.0.0.1:80\\@example.com",
            "https://localhost",
            "http://[::1].example.com",
        ] {
            assert!(!is_local(url), "{url}");
        }
    }

    #[test]
    fn bench_takes_an_optional_file() {
        let p = |s: &str| parse(s.split(' ').map(str::to_owned)).unwrap();
        assert!(p("--bench f.json").frames.is_some());
        let o = p("--bench --font-size 20");
        assert!(o.bench && o.frames.is_none() && o.font_size == 20.0);
    }
}
