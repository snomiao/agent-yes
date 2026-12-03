//! `ay-spawn-hidden --detach`: an agent started by a serve daemon must outlive
//! that daemon on Windows.
//!
//! The daemon runs under the launcher's managed mode, which holds a
//! kill-on-close Job Object, and oxmgr stops it with `taskkill /T`, which walks
//! the parent-pid tree. These tests cover both kills, plus the nested-job rule
//! and the fallback when a job forbids breakaway.
//!
//! The job tests assign a process to a job for good, so they run in a child
//! copy of this test binary (see `in_child`), never in the shared runner.
#![cfg(windows)]

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{CloseHandle, BOOL, HANDLE, STILL_ACTIVE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
    JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
};
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, GetExitCodeProcess, OpenProcess, TerminateProcess,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
};

const LAUNCHER: &str = env!("CARGO_BIN_EXE_ay-spawn-hidden");

/// A long-running stand-in for an agent.
fn agent_argv() -> Vec<String> {
    let ping = format!(
        "{}\\System32\\PING.EXE",
        std::env::var("SystemRoot").unwrap()
    );
    vec![ping, "-n".into(), "60".into(), "127.0.0.1".into()]
}

/// Kills the agent on drop, so a failed assertion doesn't leave it running.
struct Agent(u32);
impl Drop for Agent {
    fn drop(&mut self) {
        unsafe {
            let h = OpenProcess(PROCESS_TERMINATE, 0, self.0);
            if !h.is_null() {
                TerminateProcess(h, 1);
                CloseHandle(h);
            }
        }
    }
}

fn alive(pid: u32) -> bool {
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return false;
        }
        let mut code = 0u32;
        let ok = GetExitCodeProcess(h, &mut code);
        CloseHandle(h);
        ok != 0 && code == STILL_ACTIVE as u32
    }
}

/// `(pid, exe name)` of each process whose parent is `pid`.
fn children_of(pid: u32) -> Vec<(u32, String)> {
    let mut out = Vec::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap as isize == -1 {
            return out;
        }
        let mut e: PROCESSENTRY32W = std::mem::zeroed();
        e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = Process32FirstW(snap, &mut e);
        while ok != 0 {
            if e.th32ParentProcessID == pid {
                let len = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(0);
                let name = String::from_utf16_lossy(&e.szExeFile[..len]);
                out.push((e.th32ProcessID, name));
            }
            ok = Process32NextW(snap, &mut e);
        }
        CloseHandle(snap);
    }
    out
}

fn parent_pid(pid: u32) -> Option<u32> {
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap as isize == -1 {
            return None;
        }
        let mut e: PROCESSENTRY32W = std::mem::zeroed();
        e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut found = None;
        let mut ok = Process32FirstW(snap, &mut e);
        while ok != 0 {
            if e.th32ProcessID == pid {
                found = Some(e.th32ParentProcessID);
                break;
            }
            ok = Process32NextW(snap, &mut e);
        }
        CloseHandle(snap);
        found
    }
}

fn in_job(pid: u32, job: HANDLE) -> bool {
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        assert!(!h.is_null(), "cannot open pid {pid}");
        let mut r: BOOL = 0;
        assert!(IsProcessInJob(h, job, &mut r) != 0);
        CloseHandle(h);
        r != 0
    }
}

/// A kill-on-close job, with or without BREAKAWAY_OK (a launcher from before
/// agent mode had none), holding the current process.
fn join_new_job(breakaway_ok: bool) -> HANDLE {
    join_job_with(
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            | if breakaway_ok {
                JOB_OBJECT_LIMIT_BREAKAWAY_OK
            } else {
                0
            },
    )
}

/// A new job with `flags`, holding the current process.
fn join_job_with(flags: u32) -> HANDLE {
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        assert!(!job.is_null());
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = flags;
        assert!(
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) != 0
        );
        assert!(AssignProcessToJobObject(job, GetCurrentProcess()) != 0);
        job
    }
}

/// The launcher's report, the first stdout line of `child`: the pid, and
/// whether it says `in-job` (the job refused breakaway). Read on a helper
/// thread with a deadline; on timeout the reader is abandoned, never joined.
fn read_report(child: &mut Child) -> (u32, bool) {
    let out = child.stdout.take().expect("stdout is piped");
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let _ = BufReader::new(out).read_line(&mut line);
        let _ = tx.send(line);
    });
    let line = rx
        .recv_timeout(Duration::from_secs(30))
        .expect("the launcher printed no pid within 30s");
    let mut words = line.split_whitespace();
    let pid = words
        .next()
        .and_then(|w| w.parse().ok())
        .unwrap_or_else(|| panic!("not a pid: {line:?}"));
    let in_job = match words.next() {
        None => false,
        Some("in-job") => true,
        Some(w) => panic!("unexpected report {w:?} in {line:?}"),
    };
    (pid, in_job)
}

fn read_pid(child: &mut Child) -> u32 {
    read_report(child).0
}

/// Wait until the agent's parent (the agent-mode launcher) is gone.
fn wait_parent_gone(pid: u32) {
    let t0 = Instant::now();
    while let Some(ppid) = parent_pid(pid) {
        if !alive(ppid) || t0.elapsed() > Duration::from_secs(10) {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let ppid = parent_pid(pid).expect("agent is running");
    assert!(!alive(ppid), "agent's parent {ppid} is still running");
}

fn wait_exit(child: &mut Child) -> std::process::ExitStatus {
    let t0 = Instant::now();
    loop {
        if let Some(s) = child.try_wait().unwrap() {
            return s;
        }
        assert!(
            t0.elapsed() < Duration::from_secs(30),
            "process did not exit"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Run `name` in a fresh copy of this test binary with `AY_DETACH_TEST_CHILD`
/// set, and fail if it fails. Returns true inside that copy.
fn in_child(name: &str) -> bool {
    if std::env::var_os("AY_DETACH_TEST_CHILD").is_some() {
        return true;
    }
    let out = Command::new(std::env::current_exe().unwrap())
        .args([name, "--exact", "--nocapture", "--test-threads=1"])
        .env("AY_DETACH_TEST_CHILD", "1")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{name} failed in its child process:\n{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    false
}

/// The daemon exits by itself (a crash, an upgrade, the TS server's periodic
/// restart): the managed launcher that ran it exits too and closes its
/// kill-on-close job.
#[test]
fn a_detached_agent_outlives_the_daemons_job() {
    // managed launcher (as oxmgr runs it) -> launcher in agent mode -> agent
    let mut managed = Command::new(LAUNCHER)
        .arg(LAUNCHER)
        .arg("--detach")
        .args(agent_argv())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let agent = Agent(read_pid(&mut managed));
    assert!(wait_exit(&mut managed).success());
    std::thread::sleep(Duration::from_millis(500));
    assert!(
        alive(agent.0),
        "the agent died with the managed launcher's job"
    );
}

/// oxmgr stops the daemon with `taskkill /PID <launcher> /T /F`.
#[test]
fn a_detached_agent_survives_a_tree_kill_of_the_daemon() {
    let dir = tempfile::tempdir().unwrap();
    let daemon = dir.path().join("daemon.cmd");
    let quoted: Vec<String> = agent_argv().iter().map(|a| format!("\"{a}\"")).collect();
    let ping = &quoted[0];
    std::fs::write(
        &daemon,
        format!(
            "@echo off\r\n\"{LAUNCHER}\" --detach {}\r\n{ping} -n 60 127.0.0.1 > nul\r\n",
            quoted.join(" ")
        ),
    )
    .unwrap();
    let mut managed = Command::new(LAUNCHER)
        .args(["cmd.exe", "/d", "/c"])
        .arg(&daemon)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let agent = Agent(read_pid(&mut managed));
    wait_parent_gone(agent.0);
    let st = Command::new("taskkill")
        .args(["/PID", &managed.id().to_string(), "/T", "/F"])
        .output()
        .unwrap();
    assert!(st.status.success(), "taskkill failed: {st:?}");
    assert!(!wait_exit(&mut managed).success());
    std::thread::sleep(Duration::from_millis(500));
    assert!(alive(agent.0), "taskkill /T reached the agent");
}

/// Nested jobs: the agent leaves the immediate job and each parent job that
/// permits breakaway, and stays in the first one that doesn't.
#[test]
fn breakaway_stops_at_the_first_job_that_forbids_it() {
    if !in_child("breakaway_stops_at_the_first_job_that_forbids_it") {
        return;
    }
    let outer = join_new_job(false); // e.g. an outer launcher from before agent mode
    let inner = join_new_job(true);
    let mut l = Command::new(LAUNCHER)
        .arg("--detach")
        .args(agent_argv())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let (pid, in_job_report) = read_report(&mut l);
    let agent = Agent(pid);
    // The immediate job permitted breakaway, so CreateProcess succeeded.
    assert!(!in_job_report);
    assert!(wait_exit(&mut l).success());
    assert!(!in_job(agent.0, inner), "the agent stayed in the inner job");
    assert!(
        in_job(agent.0, outer),
        "the agent left a job that forbids breakaway"
    );
}

/// A job that forbids breakaway (a managed launcher from before agent mode)
/// makes CREATE_BREAKAWAY_FROM_JOB fail. The launcher must still start the
/// agent, inside the job, as before, and say so (`<pid> in-job`).
#[test]
fn a_job_that_forbids_breakaway_still_gets_its_agent() {
    if !in_child("a_job_that_forbids_breakaway_still_gets_its_agent") {
        return;
    }
    let job = join_new_job(false);
    let mut l = Command::new(LAUNCHER)
        .arg("--detach")
        .args(agent_argv())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let (pid, in_job_report) = read_report(&mut l);
    let agent = Agent(pid);
    assert!(
        in_job_report,
        "the launcher did not report the in-job fallback"
    );
    assert!(wait_exit(&mut l).success());
    assert!(alive(agent.0));
    assert!(in_job(agent.0, job));
}

/// `--wait-ms`: an agent that exits within the window reports its exit code;
/// one that keeps running is left alone and the launcher exits 0.
#[test]
fn wait_ms_reports_an_early_exit_code() {
    let mut l = Command::new(LAUNCHER)
        .args([
            "--detach",
            "--wait-ms=20000",
            "cmd.exe",
            "/d",
            "/c",
            "exit 7",
        ])
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    read_pid(&mut l);
    assert_eq!(wait_exit(&mut l).code(), Some(7));

    let t0 = Instant::now();
    let mut l = Command::new(LAUNCHER)
        .args(["--detach", "--wait-ms=300"])
        .args(agent_argv())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let agent = Agent(read_pid(&mut l));
    assert_eq!(wait_exit(&mut l).code(), Some(0));
    assert!(t0.elapsed() < Duration::from_secs(20));
    assert!(alive(agent.0));
}

/// A managed launcher still mirrors its child's exit code.
#[test]
fn managed_mode_mirrors_the_exit_code() {
    let st = Command::new(LAUNCHER)
        .args(["cmd.exe", "/d", "/c", "exit 5"])
        .status()
        .unwrap();
    assert_eq!(st.code(), Some(5));
}

/// Managed mode's job now has BREAKAWAY_OK. A plain child of a process in a
/// silent-breakaway job (what Bun/Node's libuv puts its non-detached children
/// in, e.g. ayrs under `ay serve`) must still stay in the managed job: silent
/// breakaway doesn't climb through a job that only has BREAKAWAY_OK.
#[test]
fn plain_children_of_a_libuv_style_job_stay_in_the_managed_job() {
    if !in_child("plain_children_of_a_libuv_style_job_stay_in_the_managed_job") {
        return;
    }
    let managed = join_new_job(true);
    let _libuv = join_job_with(
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            | JOB_OBJECT_LIMIT_BREAKAWAY_OK
            | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK
            | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION,
    );
    let argv = agent_argv();
    let child = Command::new(&argv[0])
        .args(&argv[1..])
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let agent = Agent(child.id());
    assert!(
        in_job(agent.0, managed),
        "a plain child escaped the managed launcher's job"
    );
}

/// Managed mode still kills what the child starts normally: once the manager
/// kills the launcher (no `/T`), the job closes and takes a plain grandchild.
#[test]
fn managed_mode_still_kills_plain_children_when_stopped() {
    let argv = agent_argv();
    let mut managed = Command::new(LAUNCHER)
        .args(["cmd.exe", "/d", "/c"])
        .args(&argv)
        .spawn()
        .unwrap();
    // launcher -> cmd -> ping
    let t0 = Instant::now();
    let ping = loop {
        let found = children_of(managed.id())
            .into_iter()
            .flat_map(|(cmd, _)| children_of(cmd))
            .find(|(p, name)| name.eq_ignore_ascii_case("PING.EXE") && alive(*p))
            .map(|(p, _)| p);
        if let Some(p) = found {
            break p;
        }
        assert!(t0.elapsed() < Duration::from_secs(10), "ping did not start");
        std::thread::sleep(Duration::from_millis(50));
    };
    let _guard = Agent(ping);
    managed.kill().unwrap();
    wait_exit(&mut managed);
    let t0 = Instant::now();
    while alive(ping) {
        assert!(
            t0.elapsed() < Duration::from_secs(10),
            "the plain grandchild outlived the managed launcher"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}
