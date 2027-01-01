//! A private per-wrapper control channel. Only selectors cross this socket.
use crate::config::CliConfig;
use anyhow::{ensure, Context, Result};
use std::{fs, path::PathBuf, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::mpsc,
};

#[cfg(windows)]
use tokio::net::windows::named_pipe::{NamedPipeServer as Channel, ServerOptions};
#[cfg(unix)]
use tokio::net::{UnixListener, UnixStream as Channel};

#[cfg(windows)]
fn path(pid: u32) -> Result<PathBuf> {
    let home = agent_yes::own_env::home();
    ensure!(home.parent().is_some(), "Missing local profile directory");
    let dir = home.join(".agent-yes").join("switch");
    fs::create_dir_all(&dir)?;
    Ok(dir.join(format!("{pid}.pipe")))
}

#[cfg(windows)]
fn pipe_name(id: uuid::Uuid) -> String {
    format!(r"\\.\pipe\ay-switch-{id}")
}

#[cfg(unix)]
fn path(pid: u32) -> Result<PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt};
    let uid = unsafe { libc::geteuid() };
    let dir = PathBuf::from(format!("/tmp/ay-profile-{uid}"));
    if let Err(e) = fs::DirBuilder::new().mode(0o700).create(&dir) {
        ensure!(
            e.kind() == std::io::ErrorKind::AlreadyExists,
            "Cannot create private profile directory"
        );
    }
    let info = dir.symlink_metadata()?;
    ensure!(
        info.is_dir() && info.uid() == uid && info.mode() & 0o077 == 0,
        "Unsafe profile socket directory"
    );
    Ok(dir.join(format!("{pid}.sock")))
}

pub fn client(args: &[String]) -> Result<()> {
    const HELP:&str="ay profile codex switch PID --profile=QUERY\nUse the wrapper PID from ay ls. Further turns use the selected profile and may include prior context.\nNormally restarts only Codex. For hot switching, enable ay mod add profile-hot before launch.";
    let (pid, q) = match args {
        [flag] if matches!(flag.as_str(), "-h" | "--help") => {
            println!("{HELP}");
            return Ok(());
        }
        [pid, opt] if opt.starts_with("--profile=") => (pid, &opt[10..]),
        [pid, opt, q] if opt == "--profile" => (pid, q.as_str()),
        _ => anyhow::bail!(HELP),
    };
    let pid = pid.parse::<u32>().context(HELP)?;
    ensure!(
        pid > 0 && !q.trim().is_empty() && q.len() <= 512 && !q.contains(char::is_control),
        HELP
    );
    use std::io::{Read, Write};
    #[cfg(windows)]
    let mut socket = {
        let id = fs::read_to_string(path(pid)?)
            .context("No switch endpoint. Check ay ls and start a new direct Codex session")?;
        fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(pipe_name(id.parse()?))?
    };
    #[cfg(unix)]
    let mut socket=std::os::unix::net::UnixStream::connect(path(pid)?)
        .context("No switch endpoint. Check ay ls. Older wrappers require closing Codex and using ay --profile=QUERY codex resume THREAD_ID")?;
    #[cfg(unix)]
    socket.set_read_timeout(Some(Duration::from_secs(60)))?;
    socket.write_all(q.as_bytes())?;
    #[cfg(windows)]
    socket.write_all(b"\n")?;
    #[cfg(unix)]
    socket.shutdown(std::net::Shutdown::Write)?;
    let mut reply = String::new();
    #[cfg(unix)]
    socket.take(2048).read_to_string(&mut reply)?;
    #[cfg(windows)]
    {
        use std::io::BufRead;
        std::io::BufReader::new((&mut socket).take(2048)).read_line(&mut reply)?;
        socket.write_all(b".")?;
        reply.truncate(reply.trim_end().len());
    }
    ensure!(
        !reply.is_empty(),
        "Switch interrupted. Check the target terminal before retrying"
    );
    ensure!(reply.starts_with("OK "), "{reply}");
    println!("{reply}");
    Ok(())
}

pub struct Request {
    pub socket: Channel,
    pub alias: String,
    pub home: PathBuf,
}
impl Request {
    pub async fn reply(mut self, msg: &str) {
        answer(&mut self.socket, msg).await;
    }
}

async fn answer(socket: &mut Channel, msg: &str) {
    let _ = socket.write_all(msg.as_bytes()).await;
    #[cfg(windows)]
    {
        // Keep the instance open until the client receives the response.
        let _ = socket.write_all(b"\n").await;
        let _ = tokio::time::timeout(Duration::from_secs(2), socket.read_u8()).await;
    }
}

pub struct Control {
    pub rx: mpsc::Receiver<Request>,
    task: tokio::task::JoinHandle<()>,
    file: PathBuf,
}
impl Drop for Control {
    fn drop(&mut self) {
        self.task.abort();
        let _ = fs::remove_file(&self.file);
    }
}

pub fn listen(config: CliConfig, original: PathBuf) -> Result<Control> {
    let file = path(std::process::id())?;
    if file.exists() {
        fs::remove_file(&file)?;
    }
    #[cfg(unix)]
    let listener = UnixListener::bind(&file)?;
    #[cfg(windows)]
    let (mut listener, name) = {
        let id = uuid::Uuid::new_v4();
        let name = pipe_name(id);
        let first = ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .create(&name)?;
        fs::write(&file, id.to_string())?;
        (first, name)
    };
    let (tx, rx) = mpsc::channel(1);
    let task = tokio::spawn(async move {
        loop {
            #[cfg(unix)]
            let Ok((mut socket, _)) = listener.accept().await
            else {
                break;
            };
            #[cfg(windows)]
            let mut socket = {
                if listener.connect().await.is_err() {
                    break;
                }
                let Ok(next) = ServerOptions::new()
                    .reject_remote_clients(true)
                    .create(&name)
                else {
                    break;
                };
                std::mem::replace(&mut listener, next)
            };
            let mut config = config.clone();
            let check = async {
                let mut q = String::new();
                #[cfg(unix)]
                (&mut socket).take(513).read_to_string(&mut q).await?;
                #[cfg(windows)]
                {
                    use tokio::io::AsyncBufReadExt;
                    tokio::io::BufReader::new((&mut socket).take(513))
                        .read_line(&mut q)
                        .await?;
                    ensure!(q.pop() == Some('\n'), "Invalid selector");
                }
                ensure!(
                    q.len() <= 512 && !q.trim().is_empty() && !q.contains(char::is_control),
                    "Invalid selector"
                );
                let mut alias = Some(q);
                crate::profile::configure("codex", &mut alias, &mut config, &[]).await?;
                let home = PathBuf::from(&config.env["CODEX_HOME"]);
                ensure!(
                    original.join("sessions").canonicalize()?
                        == home.join("sessions").canonicalize()?,
                    "Profiles must share the same session directory"
                );
                Ok::<_, anyhow::Error>((alias.unwrap(), home))
            };
            match tokio::time::timeout(Duration::from_secs(15), check).await {
                Ok(Ok((alias, home))) => {
                    if let Err(e) = tx.try_send(Request {
                        socket,
                        alias,
                        home,
                    }) {
                        e.into_inner().reply("Another switch is pending").await;
                    }
                }
                Ok(Err(e)) => {
                    answer(&mut socket, &e.to_string()).await;
                }
                Err(_) => {
                    answer(&mut socket, "Profile check timed out").await;
                }
            }
        }
    });
    Ok(Control { rx, task, file })
}

pub async fn next(control: &mut Option<Control>) -> Option<Request> {
    match control {
        Some(c) => c.rx.recv().await,
        None => std::future::pending().await,
    }
}
