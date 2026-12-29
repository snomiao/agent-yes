use anyhow::{bail, ensure, Context, Result};
use std::{
    ffi::{c_char, c_int, CStr, OsString},
    path::PathBuf,
    process::Command,
};

#[cfg(target_os = "macos")]
mod watch;

const HELP: &str = "Usage: ay lane <command> -f <fleet.yaml>
  plan [--owners <inventory.json>] | status [--role <roles>] [--json]
  wake <role|path|owner/repo|repo> [message|-] [--id <request>] [--resume] [--dry-run]
  stop <role> | release <role>
  run --role <roles> -f <fleet.yaml>   watch selected roles in the foreground (macOS)
Stop the watcher to detach. Workers keep running.
Standalone development: ay-lane --ay /absolute/path/to/ay <command> ...";

fn dispatch(mut args: Vec<OsString>, host: Option<PathBuf>) -> Result<i32> {
    if args.is_empty() || matches!(args[0].to_str(), Some("--help" | "-h" | "help")) {
        println!("{HELP}");
        return Ok(0);
    }
    let ay = match host {
        Some(path) => path,
        None => {
            ensure!(args.len() >= 3 && args[0] == "--ay", "{HELP}");
            let bin = PathBuf::from(&args[1]);
            ensure!(bin.is_absolute(), "use an absolute --ay path");
            args.drain(..2);
            bin
        }
    };
    match args[0].to_str() {
        Some("run") => {
            #[cfg(target_os = "macos")]
            {
                watch::run(&ay, &args[1..])?;
                Ok(0)
            }
            #[cfg(not(target_os = "macos"))]
            bail!("ay lane run requires macOS kqueue")
        }
        Some("plan" | "status" | "wake" | "stop" | "release") => {
            let status = Command::new(ay)
                .args(["fleet", "lane"])
                .args(args)
                .status()
                .context("could not run ay fleet lane")?;
            Ok(status.code().unwrap_or(1))
        }
        _ => bail!("{HELP}"),
    }
}

pub fn main_args(args: Vec<OsString>, host: Option<PathBuf>) -> i32 {
    match dispatch(args, host) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("ay lane: {e:#}");
            1
        }
    }
}

/// Entry for the isolated ay mod worker. argv[0] is the registered name.
///
/// # Safety
/// The host supplies argc non-null, NUL-terminated arguments for the call.
#[no_mangle]
pub unsafe extern "C" fn ay_mod_main_v1(argc: c_int, argv: *const *const c_char) -> c_int {
    std::panic::catch_unwind(|| {
        if argc < 1 || argv.is_null() {
            return 1;
        }
        let mut args = Vec::new();
        for &arg in unsafe { std::slice::from_raw_parts(argv, argc as usize) }
            .iter()
            .skip(1)
        {
            if arg.is_null() {
                return 1;
            }
            let value = unsafe { CStr::from_ptr(arg) };
            #[cfg(unix)]
            {
                use std::os::unix::ffi::OsStringExt;
                args.push(OsString::from_vec(value.to_bytes().to_vec()));
            }
            #[cfg(not(unix))]
            args.push(OsString::from(value.to_string_lossy().into_owned()));
        }
        match std::env::current_exe() {
            Ok(host) => main_args(args, Some(host)),
            Err(_) => 1,
        }
    })
    .unwrap_or(1)
}
