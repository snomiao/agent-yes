//! ay-spawn-hidden — a transparent, window-less process launcher for Windows.
//!
//! ## Why this exists
//!
//! On Windows, a process manager (oxmgr / pm2 / a Task-Scheduler-launched daemon)
//! running in the interactive desktop session spawns each managed program with a
//! freshly-allocated console. For console-subsystem programs (`bash.exe`,
//! `agent-yes.exe`, …) that console is a **visible window that grabs focus** —
//! and crash-looping managed processes flash one window per restart. `oxmgr`
//! exposes no `windowsHide`/`--no-window` flag, so we interpose this launcher.
//!
//! ## How it avoids the flash
//!
//! This binary is compiled for the **Windows GUI subsystem**
//! (`#![windows_subsystem = "windows"]`), so when the manager spawns *it*, the OS
//! allocates **no console at all** — nothing to flash. It then starts the real
//! child with `CREATE_NO_WINDOW` so the child gets no console window either. The
//! child still runs in the interactive session, so any *GUI* windows the agent
//! opens appear normally — only the console window is suppressed.
//!
//! ## Why it's a faithful shim (lifetime correctness)
//!
//! A process manager tracks the launcher's PID for stop/restart/health, so the
//! launcher must live exactly as long as the child — no shorter, no longer:
//!
//!   * It `WaitForSingleObject`s the child and exits with the child's **exact
//!     exit code**, so it never returns early (which would make the manager think
//!     the process died and restart-loop) and never outlives the child (which
//!     would make the manager believe a dead service is still healthy).
//!   * The child is placed in a **Job Object with `KILL_ON_JOB_CLOSE`** before it
//!     runs. The launcher holds the only job handle, so if the manager force-kills
//!     the launcher, the OS tears the job down and **kills the child too** — no
//!     orphans survive a `stop`/`restart`.
//!   * It forwards the manager's inherited **stdio handles** (oxmgr redirects
//!     these to its per-process log files) to the child, so logging is unchanged.
//!
//! The job also carries `JOB_OBJECT_LIMIT_BREAKAWAY_OK`. That changes nothing
//! for the managed child or anything it spawns normally: they stay in the job
//! and die with it. It only lets a process that *asks* for it
//! (`CREATE_BREAKAWAY_FROM_JOB`) leave, which is what agent mode below needs.
//!
//! ## Agent mode (`--detach`)
//!
//! A serve daemon is itself a managed process, and it starts agents that must
//! outlive it — a daemon restart or upgrade must not take the agents with it.
//! On unix the daemon double-forks and `setsid`s each agent. Windows has two
//! separate ways to kill an agent along with its daemon, and agent mode leaves
//! both:
//!
//!   * **The daemon's jobs.** Every process the daemon starts inherits the
//!     daemon's Job Objects, and the launcher that runs the daemon closes its
//!     kill-on-close job when the daemon exits. The agent is created with
//!     `CREATE_BREAKAWAY_FROM_JOB`. Per the nested-job rules, it leaves the
//!     immediate job and then each parent job in turn, and stops at the first
//!     job that does not permit breakaway. If the immediate job does not permit
//!     it (a launcher or manager that predates this flag), the agent stays in
//!     the jobs, as before: the spawn never fails over this. The docs say
//!     `CreateProcess` fails with `ERROR_ACCESS_DENIED` then, which is retried
//!     without the flag. On Windows 11 it was seen to start the agent inside
//!     the job instead, with no error. Either way the launcher
//!     checks whether the agent landed in its own immediate job. If it did, the
//!     pid line reads `<pid> in-job`, so the caller can warn that this agent
//!     will still die with the daemon.
//!   * **The parent-pid tree.** oxmgr stops a process with `taskkill /PID <pid> /T`,
//!     which walks parent pids, not jobs. This launcher therefore does not wait.
//!     It prints the agent's pid on stdout and exits, so the agent's parent pid
//!     names a process that is gone and the tree walk never reaches the agent.
//!     This is the Windows counterpart of the double fork.
//!
//! The agent gets its own window-less console (`CREATE_NO_WINDOW`), so a daemon
//! console closing doesn't signal it. It inherits only its three stdio handles
//! (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`), so a listening socket or pipe the
//! daemon left inheritable can't outlive the daemon inside the agent. stdin and
//! stderr are forwarded; stdout is `NUL`, because stdout carries the pid back
//! to the caller.
//!
//! `--wait-ms=<ms>` keeps the launcher for up to `<ms>` after the start. If the
//! agent exits within that window, the launcher exits with the agent's code, so
//! a caller can still notice a command that failed at once. Otherwise it exits
//! 0 and the agent is on its own.
//!
//! A launcher that predates agent mode treats `--detach` as the program name,
//! fails to start it, and exits 3 without printing a pid. Callers rely on that
//! to fall back to the old invocation.
//!
//! `--batch` says the program is a batch file (npm's and pnpm's `ay.cmd`).
//! cmd.exe runs it and reads the command line by its own rules, where `&`,
//! `|` or `%` in a prompt would be its syntax. The launcher then starts
//! `cmd.exe` from the system directory with the command line Rust's standard
//! library builds for a batch file (see `batch_command_line`), and refuses an
//! argument cmd.exe cannot be handed unchanged (a line break) with exit 2,
//! without starting anything. A launcher that predates `--batch` takes it for
//! the program name and exits 3, as above.
//!
//! Usage:
//!
//!   * `ay-spawn-hidden <program> [args...]`: a managed process (above).
//!   * `ay-spawn-hidden --detach [--wait-ms=<ms>] [--batch] <program> [args...]`: an agent.

// GUI subsystem on Windows → no console is ever allocated for this process.
#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
fn main() {
    std::process::exit(windows_impl::run());
}

/// The command line that starts the batch file `script` with `args` through
/// cmd.exe, as Rust's standard library builds it (`make_bat_command_line` in
/// library/std/src/sys/args/windows.rs, the fix for CVE-2024-24576): the
/// whole command in one pair of quotes after `/c`; the script quoted; each
/// argument quoted unless it is made only of letters, digits and
/// `#$*+-./:?@\_` (and is not empty and does not end in `\`); in a quoted
/// argument `"` doubled and the backslashes before it doubled; and each `%`
/// written as `%%cd:~,%`, so that cmd.exe expands no `%variable%` in it.
/// Err for what cmd.exe cannot be handed unchanged: a line break or a NUL in
/// an argument; a `"`, `^` or `%` in the script's name, or a name ending in `\`.
#[cfg_attr(not(windows), allow(dead_code))]
fn batch_command_line(script: &str, args: &[String]) -> Result<String, String> {
    if script.contains(['"', '^', '%']) || script.ends_with('\\') {
        return Err(format!(
            "cannot run the batch file {script}: its name has a quote, a caret or a percent sign, or ends in a backslash"
        ));
    }
    let mut cmd = String::from("cmd.exe /e:ON /v:OFF /d /c \"\"");
    cmd.push_str(script);
    cmd.push('"');
    for arg in args {
        if arg.contains(['\r', '\n', '\0']) {
            return Err(format!(
                "cannot hand the batch file {script} an argument with a line break: cmd.exe would cut it there"
            ));
        }
        cmd.push(' ');
        const UNQUOTED: &str = r"#$*+-./:?@\_";
        let quote = arg.is_empty()
            || arg.ends_with('\\')
            || arg.chars().any(|c| {
                (c.is_ascii() && !(c.is_ascii_alphanumeric() || UNQUOTED.contains(c)))
                    || c.is_control()
            });
        if quote {
            cmd.push('"');
        }
        let mut backslashes = 0usize;
        for c in arg.chars() {
            if c == '\\' {
                backslashes += 1;
            } else {
                if c == '"' {
                    cmd.extend(std::iter::repeat_n('\\', backslashes));
                    cmd.push('"');
                } else if c == '%' {
                    cmd.push_str("%%cd:~,");
                }
                backslashes = 0;
            }
            cmd.push(c);
        }
        if quote {
            cmd.extend(std::iter::repeat_n('\\', backslashes));
            cmd.push('"');
        }
    }
    cmd.push('"');
    Ok(cmd)
}

#[cfg(test)]
mod batch_tests {
    use super::batch_command_line;

    fn line(args: &[&str]) -> Result<String, String> {
        let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
        batch_command_line(r"C:\npm\ay.cmd", &args)
    }

    /// Splits the arguments of a command line as the C runtime does (the rules
    /// of CommandLineToArgvW, with `""` inside quotes taken as a `"`), which is
    /// how node and bun read what npm's `ay.cmd` hands on with `%*`.
    fn msvcrt_split(line: &str) -> Vec<String> {
        let chars: Vec<char> = line.chars().collect();
        let (mut out, mut cur, mut in_arg, mut quoted, mut i) =
            (Vec::new(), String::new(), false, false, 0);
        while i < chars.len() {
            let c = chars[i];
            if c == '\\' {
                let start = i;
                while i < chars.len() && chars[i] == '\\' {
                    i += 1;
                }
                let n = i - start;
                if i < chars.len() && chars[i] == '"' {
                    cur.extend(std::iter::repeat_n('\\', n / 2));
                    if n % 2 == 1 {
                        cur.push('"');
                        i += 1;
                    }
                } else {
                    cur.extend(std::iter::repeat_n('\\', n));
                }
                in_arg = true;
                continue;
            }
            if c == '"' {
                if quoted && chars.get(i + 1) == Some(&'"') {
                    cur.push('"');
                    i += 2;
                    continue;
                }
                quoted = !quoted;
                in_arg = true;
            } else if (c == ' ' || c == '\t') && !quoted {
                if in_arg {
                    out.push(std::mem::take(&mut cur));
                    in_arg = false;
                }
            } else {
                cur.push(c);
                in_arg = true;
            }
            i += 1;
        }
        if in_arg {
            out.push(cur);
        }
        out
    }

    /// What `%*` holds in the batch file: the line after the script's name,
    /// once cmd.exe has expanded `%cd:~,%` to nothing.
    fn forwarded(line: &str) -> String {
        let rest = line
            .strip_prefix("cmd.exe /e:ON /v:OFF /d /c \"\"C:\\npm\\ay.cmd\"")
            .unwrap();
        let rest = rest.strip_suffix('"').unwrap();
        rest.replace("%cd:~,%", "").trim_start().to_string()
    }

    #[test]
    fn a_batch_file_gets_its_arguments_quoted_for_cmd() {
        assert_eq!(
            line(&[]).unwrap(),
            r#"cmd.exe /e:ON /v:OFF /d /c ""C:\npm\ay.cmd"""#
        );
        assert_eq!(
            line(&["--yes", "claude", "--", "a & b | c"]).unwrap(),
            r#"cmd.exe /e:ON /v:OFF /d /c ""C:\npm\ay.cmd" --yes claude -- "a & b | c"""#
        );
        assert_eq!(
            line(&["%PATH%"]).unwrap(),
            r#"cmd.exe /e:ON /v:OFF /d /c ""C:\npm\ay.cmd" "%%cd:~,%PATH%%cd:~,%"""#
        );
        assert_eq!(
            line(&[r#"say "hi""#]).unwrap(),
            r#"cmd.exe /e:ON /v:OFF /d /c ""C:\npm\ay.cmd" "say ""hi"""""#
        );
        assert_eq!(
            line(&[""]).unwrap(),
            r#"cmd.exe /e:ON /v:OFF /d /c ""C:\npm\ay.cmd" """"#
        );
    }

    #[test]
    fn what_the_batch_file_hands_on_is_read_back_unchanged() {
        let args = [
            "--yes",
            "claude",
            "--",
            r#"fix "this" & that | more > out < in ^ (x) %PATH% !x! ; , = C:\dir\ trail\"#,
            "",
            "plain",
            r"C:\path\",
            "naïve ünïcode",
        ];
        let got = msvcrt_split(&forwarded(&line(&args).unwrap()));
        assert_eq!(got, args);
    }

    #[test]
    fn a_line_break_is_refused() {
        assert!(line(&["one\ntwo"]).is_err());
        assert!(line(&["one\rtwo"]).is_err());
        assert!(batch_command_line(r#"C:\a"b.cmd"#, &[]).is_err());
        assert!(batch_command_line("C:\\npm\\", &[]).is_err());
        assert!(batch_command_line(r"C:\100%\ay.cmd", &[]).is_err());
    }
}

#[cfg(not(windows))]
fn main() {
    // This launcher only has a purpose on Windows. Elsewhere, behave as a
    // transparent exec-style passthrough would be ideal, but to keep the binary
    // dependency-free on Unix we simply refuse rather than silently differ.
    eprintln!("ay-spawn-hidden is a Windows-only launcher");
    std::process::exit(1);
}

#[cfg(windows)]
mod windows_impl {
    use std::io::Write;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::AsRawHandle;
    use std::ptr;

    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, SetHandleInformation, BOOL, ERROR_ACCESS_DENIED,
        ERROR_MORE_DATA, HANDLE, HANDLE_FLAG_INHERIT, WAIT_FAILED, WAIT_OBJECT_0,
    };
    use windows_sys::Win32::System::Console::{
        GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob, JobObjectBasicProcessIdList,
        JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
        JOBOBJECT_BASIC_PROCESS_ID_LIST, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, DeleteProcThreadAttributeList, GetCurrentProcess, GetExitCodeProcess,
        InitializeProcThreadAttributeList, ResumeThread, UpdateProcThreadAttribute,
        WaitForSingleObject, CREATE_BREAKAWAY_FROM_JOB, CREATE_NO_WINDOW, CREATE_SUSPENDED,
        EXTENDED_STARTUPINFO_PRESENT, INFINITE, LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION,
        PROC_THREAD_ATTRIBUTE_HANDLE_LIST, STARTF_USESTDHANDLES, STARTUPINFOEXW, STARTUPINFOW,
    };

    /// Build a UTF-16, NUL-terminated buffer for the Win32 `*W` APIs.
    fn to_wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    /// Quote one argument per the `CommandLineToArgvW` rules so the child parses
    /// argv exactly as we intend. `force` always wraps in quotes (used for the
    /// program token, which may be a bare name searched on PATH or a path with
    /// spaces). Mirrors Microsoft's "everyone quotes command line arguments the
    /// wrong way" canonical algorithm.
    fn argv_quote(arg: &str, force: bool) -> String {
        let needs = force
            || arg.is_empty()
            || arg
                .chars()
                .any(|c| c == ' ' || c == '\t' || c == '\n' || c == '\u{b}' || c == '"');
        if !needs {
            return arg.to_string();
        }
        let mut out = String::with_capacity(arg.len() + 2);
        out.push('"');
        let chars: Vec<char> = arg.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            let mut backslashes = 0;
            while i < chars.len() && chars[i] == '\\' {
                backslashes += 1;
                i += 1;
            }
            if i == chars.len() {
                // Escape trailing backslashes so they don't escape the closing quote.
                for _ in 0..backslashes * 2 {
                    out.push('\\');
                }
            } else if chars[i] == '"' {
                // Escape all backslashes and the embedded quote.
                for _ in 0..backslashes * 2 + 1 {
                    out.push('\\');
                }
                out.push('"');
                i += 1;
            } else {
                for _ in 0..backslashes {
                    out.push('\\');
                }
                out.push(chars[i]);
                i += 1;
            }
        }
        out.push('"');
        out
    }

    /// `true` if a std handle is something we can meaningfully hand to the child.
    fn handle_usable(h: HANDLE) -> bool {
        // GetStdHandle returns 0 (no handle) or INVALID_HANDLE_VALUE (-1) when the
        // stream isn't set up. windows-sys models HANDLE as a pointer.
        !h.is_null() && h as isize != -1
    }

    /// How the launcher was asked to run its program.
    #[derive(Debug, PartialEq)]
    enum Mode {
        /// A process manager's service: mirror its lifetime (the default).
        Managed,
        /// An agent: leave the caller's jobs and process tree. `wait_ms` is the
        /// optional window in which an early exit code is still reported.
        /// `batch`: the program is a batch file, started through cmd.exe.
        Detach { wait_ms: u32, batch: bool },
    }

    /// Split `args` (without argv[0]) into the mode and the program's argv.
    ///
    /// Launcher flags are only recognised in front of the program, and only in
    /// agent mode. A managed command line always starts with the program, so
    /// nothing a process manager passes changes meaning.
    fn parse_args(args: &[String]) -> Result<(Mode, &[String]), String> {
        let mut rest = args;
        let mut mode = Mode::Managed;
        if rest.first().map(String::as_str) == Some("--detach") {
            rest = &rest[1..];
            let mut wait_ms = 0;
            if let Some(v) = rest.first().and_then(|a| a.strip_prefix("--wait-ms=")) {
                wait_ms = v
                    .parse()
                    .map_err(|_| format!("invalid --wait-ms value: {v}"))?;
                rest = &rest[1..];
            }
            let batch = rest.first().map(String::as_str) == Some("--batch");
            if batch {
                rest = &rest[1..];
            }
            mode = Mode::Detach { wait_ms, batch };
        }
        if rest.is_empty() {
            return Err(
                "usage: ay-spawn-hidden [--detach [--wait-ms=<ms>] [--batch]] <program> [args...]"
                    .into(),
            );
        }
        Ok((mode, rest))
    }

    /// Normalize the program token's slashes (CreateProcessW dislikes '/'),
    /// then build a properly-quoted command line. lpApplicationName stays NULL
    /// so a bare program name (e.g. `bash`) is still resolved via PATH.
    fn command_line(argv: &[String]) -> String {
        let program = argv[0].replace('/', "\\");
        let mut cmdline = argv_quote(&program, true);
        for a in &argv[1..] {
            cmdline.push(' ');
            cmdline.push_str(&argv_quote(a, false));
        }
        cmdline
    }

    pub fn run() -> i32 {
        let args: Vec<String> = std::env::args().skip(1).collect();
        let (mode, argv) = match parse_args(&args) {
            Ok(v) => v,
            Err(msg) => {
                eprintln!("{msg}");
                return 2;
            }
        };
        match mode {
            Mode::Managed => run_managed(&command_line(argv)),
            Mode::Detach {
                wait_ms,
                batch: false,
            } => run_detached(None, &command_line(argv), wait_ms),
            Mode::Detach {
                wait_ms,
                batch: true,
            } => {
                let program = argv[0].replace('/', "\\");
                let cmdline = match super::batch_command_line(&program, &argv[1..]) {
                    Ok(line) => line,
                    Err(msg) => {
                        eprintln!("{msg}");
                        return 2;
                    }
                };
                let Some(cmd_exe) = system_cmd_exe() else {
                    eprintln!("cannot find cmd.exe in the system directory");
                    return 3;
                };
                run_detached(Some(&cmd_exe), &cmdline, wait_ms)
            }
        }
    }

    /// Closes a Win32 handle when dropped, so early returns don't leak it.
    struct OwnedHandle(HANDLE);
    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CloseHandle(self.0) };
            }
        }
    }

    fn run_managed(cmdline: &str) -> i32 {
        let mut cmdline_w = to_wide(cmdline);

        unsafe {
            // 1) Job object with kill-on-close: tearing down the launcher (even via
            //    TerminateProcess from the manager) takes the child with it.
            //    BREAKAWAY_OK lets only a process created with
            //    CREATE_BREAKAWAY_FROM_JOB (an agent, see `run_detached`) leave;
            //    everything else the child starts stays in the job.
            let job = CreateJobObjectW(ptr::null(), ptr::null());
            if job.is_null() {
                eprintln!("CreateJobObjectW failed: {}", GetLastError());
                return 3;
            }
            // Closed on every return; declared first so it drops last (after
            // the process handles), and only once the child has exited on
            // the success path. Closing it earlier would kill a live child.
            let job = OwnedHandle(job);
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags =
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
            if SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) == 0
            {
                eprintln!("SetInformationJobObject failed: {}", GetLastError());
                return 3;
            }

            // 2) Forward the manager's stdio (oxmgr points these at its log files).
            let h_in = GetStdHandle(STD_INPUT_HANDLE);
            let h_out = GetStdHandle(STD_OUTPUT_HANDLE);
            let h_err = GetStdHandle(STD_ERROR_HANDLE);

            let mut si: STARTUPINFOW = std::mem::zeroed();
            si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
            // Only claim USESTDHANDLES when at least one output stream is real,
            // otherwise an all-invalid set would break the child's stdio.
            let inherit = handle_usable(h_out) || handle_usable(h_err) || handle_usable(h_in);
            if inherit {
                si.dwFlags |= STARTF_USESTDHANDLES;
                si.hStdInput = h_in;
                si.hStdOutput = h_out;
                si.hStdError = h_err;
            }

            // 3) Create the child SUSPENDED + windowless, so we can place it in the
            //    job before it can run or spawn anything that escapes the job.
            let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
            let ok = CreateProcessW(
                ptr::null(),
                cmdline_w.as_mut_ptr(),
                ptr::null(),
                ptr::null(),
                /* bInheritHandles */ if inherit { 1 } else { 0 },
                CREATE_NO_WINDOW | CREATE_SUSPENDED,
                ptr::null(),
                ptr::null(),
                &si,
                &mut pi,
            );
            if ok == 0 {
                eprintln!("CreateProcessW failed ({}): {}", GetLastError(), cmdline);
                return 3;
            }
            let process = OwnedHandle(pi.hProcess);
            let thread = OwnedHandle(pi.hThread);

            if AssignProcessToJobObject(job.0, process.0) == 0 {
                // Don't leak a running-but-unmanaged child: kill it and fail.
                let err = GetLastError();
                windows_sys::Win32::System::Threading::TerminateProcess(process.0, 1);
                eprintln!("AssignProcessToJobObject failed: {}", err);
                return 3;
            }

            // 4) Let it run, then mirror its lifetime exactly.
            ResumeThread(thread.0);
            drop(thread);

            if WaitForSingleObject(process.0, INFINITE) == WAIT_FAILED {
                eprintln!("WaitForSingleObject failed: {}", GetLastError());
                return 3;
            }

            let mut code: u32 = 0;
            let got = GetExitCodeProcess(process.0, &mut code);
            // The child has exited, so closing the job now is safe.
            drop(process);
            drop(job);

            if got == 0 {
                eprintln!("GetExitCodeProcess failed: {}", GetLastError());
                return 3;
            }
            code as i32
        }
    }

    /// `h` made inheritable, or `fallback` when `h` isn't a usable handle.
    fn inheritable_or(h: HANDLE, fallback: HANDLE) -> HANDLE {
        if handle_usable(h)
            && unsafe { SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } != 0
        {
            h
        } else {
            fallback
        }
    }

    /// The process ids a `JOBOBJECT_BASIC_PROCESS_ID_LIST` stored in `buf`
    /// claims, clamped to the slots the buffer actually holds.
    fn job_id_slice(buf: &[usize], in_list: u32) -> &[usize] {
        let offset = std::mem::offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList);
        let slots =
            (std::mem::size_of_val(buf)).saturating_sub(offset) / std::mem::size_of::<usize>();
        let count = (in_list as usize).min(slots);
        if count == 0 {
            // `buf` may be shorter than `offset`; offsetting its pointer past
            // the end would be UB even for an empty slice.
            return &[];
        }
        // SAFETY: `offset` is a multiple of usize's alignment (the field is a
        // usize array) and `count` slots after it lie inside `buf`.
        unsafe {
            std::slice::from_raw_parts(buf.as_ptr().cast::<u8>().add(offset).cast::<usize>(), count)
        }
    }

    /// Whether `pid` is in this process's immediate Job Object, which means
    /// the breakaway didn't happen. A breakaway that got only partway up a
    /// nested chain can't be seen from here.
    fn in_own_job(pid: u32) -> bool {
        unsafe {
            let mut in_any: BOOL = 0;
            if IsProcessInJob(GetCurrentProcess(), ptr::null_mut(), &mut in_any) == 0 || in_any == 0
            {
                return false;
            }
            let mut cap = 256usize;
            loop {
                // The list header (two u32s) fills the first usize on 64-bit
                // and the first two on 32-bit; one spare slot covers either.
                let mut buf = vec![0usize; cap + 2];
                let ok = QueryInformationJobObject(
                    ptr::null_mut(),
                    JobObjectBasicProcessIdList,
                    buf.as_mut_ptr() as *mut _,
                    (buf.len() * std::mem::size_of::<usize>()) as u32,
                    ptr::null_mut(),
                );
                if ok == 0 {
                    // Only a too-small buffer is worth a retry; the header is
                    // not meaningful after any other failure.
                    if GetLastError() == ERROR_MORE_DATA && cap < 1 << 16 {
                        cap *= 4;
                        continue;
                    }
                    return false;
                }
                // Read the header through raw pointers and size the id slice
                // from the buffer we own, not from the struct's `[usize; 1]`.
                let head = buf.as_ptr().cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>();
                let assigned = ptr::addr_of!((*head).NumberOfAssignedProcesses).read_unaligned();
                let in_list = ptr::addr_of!((*head).NumberOfProcessIdsInList).read_unaligned();
                if in_list < assigned {
                    if cap >= 1 << 16 {
                        return false;
                    }
                    cap *= 4;
                    continue;
                }
                let ids = job_id_slice(&buf, in_list);
                return ids.contains(&(pid as usize));
            }
        }
    }

    /// Start an agent outside the caller's jobs and process tree. See the
    /// module docs ("Agent mode") for why each step is there.
    /// `<system directory>\\cmd.exe`, the one Rust's standard library starts a
    /// batch file with: not one named by ComSpec or found on PATH.
    fn system_cmd_exe() -> Option<String> {
        use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
        let mut buffer = [0u16; 1024];
        let n = unsafe { GetSystemDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
        (n > 0 && n < buffer.len())
            .then(|| format!("{}\\cmd.exe", String::from_utf16_lossy(&buffer[..n])))
    }

    /// `application`: the program to start, when the command line's first
    /// word does not name it (cmd.exe for a batch file); else NULL, so a bare
    /// program name is resolved via PATH.
    fn run_detached(application: Option<&str>, cmdline: &str, wait_ms: u32) -> i32 {
        let application_w = application.map(to_wide);
        // stdout carries the pid back, so the agent's stdout is NUL. stdin and
        // stderr are forwarded when the caller set them up, else NUL too.
        let nul = match std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open("NUL")
        {
            Ok(f) => f,
            Err(e) => {
                eprintln!("cannot open NUL: {e}");
                return 3;
            }
        };
        let h_nul = nul.as_raw_handle() as HANDLE;

        unsafe {
            if SetHandleInformation(h_nul, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) == 0 {
                eprintln!("SetHandleInformation(NUL) failed: {}", GetLastError());
                return 3;
            }
            let h_in = inheritable_or(GetStdHandle(STD_INPUT_HANDLE), h_nul);
            let h_err = inheritable_or(GetStdHandle(STD_ERROR_HANDLE), h_nul);

            // Inherit exactly these handles. The list must not repeat a handle.
            let mut handles: Vec<HANDLE> = Vec::with_capacity(3);
            for h in [h_in, h_nul, h_err] {
                if !handles.contains(&h) {
                    handles.push(h);
                }
            }
            let mut size = 0usize;
            InitializeProcThreadAttributeList(ptr::null_mut(), 1, 0, &mut size);
            let mut attr_buf = vec![0u8; size];
            let attrs = attr_buf.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST;
            if InitializeProcThreadAttributeList(attrs, 1, 0, &mut size) == 0 {
                eprintln!(
                    "InitializeProcThreadAttributeList failed: {}",
                    GetLastError()
                );
                return 3;
            }
            if UpdateProcThreadAttribute(
                attrs,
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                handles.as_ptr() as *const _,
                handles.len() * std::mem::size_of::<HANDLE>(),
                ptr::null_mut(),
                ptr::null(),
            ) == 0
            {
                eprintln!("UpdateProcThreadAttribute failed: {}", GetLastError());
                DeleteProcThreadAttributeList(attrs);
                return 3;
            }

            let mut si: STARTUPINFOEXW = std::mem::zeroed();
            si.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
            si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            si.StartupInfo.hStdInput = h_in;
            si.StartupInfo.hStdOutput = h_nul;
            si.StartupInfo.hStdError = h_err;
            si.lpAttributeList = attrs;

            let base = CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT;
            let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
            let spawn = |flags, pi: &mut PROCESS_INFORMATION| {
                // CreateProcessW may write to the command-line buffer, so each
                // attempt gets a fresh copy.
                let mut cmdline_w = to_wide(cmdline);
                CreateProcessW(
                    application_w.as_ref().map_or(ptr::null(), |a| a.as_ptr()),
                    cmdline_w.as_mut_ptr(),
                    ptr::null(),
                    ptr::null(),
                    /* bInheritHandles: only the list above */ 1,
                    flags,
                    ptr::null(),
                    ptr::null(),
                    &si.StartupInfo,
                    pi,
                )
            };
            let mut ok = spawn(base | CREATE_BREAKAWAY_FROM_JOB, &mut pi);
            let mut in_job = false;
            if ok == 0 && GetLastError() == ERROR_ACCESS_DENIED {
                // The immediate job forbids breakaway (a launcher or manager
                // that predates BREAKAWAY_OK). Start the agent inside it, as
                // before, rather than failing the spawn.
                ok = spawn(base, &mut pi);
                in_job = true;
            }
            let err = GetLastError();
            DeleteProcThreadAttributeList(attrs);
            if ok == 0 {
                eprintln!("CreateProcessW failed ({err}): {cmdline}");
                return 3;
            }
            CloseHandle(pi.hThread);
            let in_job = in_job || in_own_job(pi.dwProcessId);

            // Report the agent's pid. Write errors are ignored: the caller may
            // not read it, and the agent is already running either way.
            let mut out = std::io::stdout();
            let _ = writeln!(
                out,
                "{}{}",
                pi.dwProcessId,
                if in_job { " in-job" } else { "" }
            );
            let _ = out.flush();

            let mut code = 0u32;
            if wait_ms > 0 && WaitForSingleObject(pi.hProcess, wait_ms) == WAIT_OBJECT_0 {
                GetExitCodeProcess(pi.hProcess, &mut code);
            }
            CloseHandle(pi.hProcess);
            code as i32
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn strings(v: &[&str]) -> Vec<String> {
            v.iter().map(|s| s.to_string()).collect()
        }

        #[test]
        fn a_job_id_list_is_read_only_within_its_buffer() {
            let offset = std::mem::offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList)
                / std::mem::size_of::<usize>();
            let mut buf = vec![0usize; offset + 3];
            buf[offset..].copy_from_slice(&[1111, 2222, 3333]);
            assert_eq!(job_id_slice(&buf, 2), &[1111, 2222]);
            // A count larger than the buffer is clamped, never read past it.
            assert_eq!(job_id_slice(&buf, u32::MAX), &[1111, 2222, 3333]);
            assert!(job_id_slice(&buf[..offset], 5).is_empty());
            assert!(job_id_slice(&[], 5).is_empty());
        }

        #[test]
        fn a_managed_command_line_keeps_its_meaning() {
            let args = strings(&["C:\\bin\\ay.exe", "serve", "--detach"]);
            let (mode, argv) = parse_args(&args).unwrap();
            assert_eq!(mode, Mode::Managed);
            assert_eq!(argv, &args[..]);
        }

        #[test]
        fn detach_flags_come_before_the_program() {
            let args = strings(&["--detach", "--wait-ms=5000", "ay.exe", "--wait-ms=1"]);
            let (mode, argv) = parse_args(&args).unwrap();
            assert_eq!(
                mode,
                Mode::Detach {
                    wait_ms: 5000,
                    batch: false
                }
            );
            assert_eq!(argv, &args[2..]);

            let args = strings(&["--detach", "ay.exe"]);
            assert_eq!(
                parse_args(&args).unwrap().0,
                Mode::Detach {
                    wait_ms: 0,
                    batch: false
                }
            );

            let args = strings(&[
                "--detach",
                "--wait-ms=10",
                "--batch",
                "C:\\npm\\ay.cmd",
                "--batch",
            ]);
            let (mode, argv) = parse_args(&args).unwrap();
            assert_eq!(
                mode,
                Mode::Detach {
                    wait_ms: 10,
                    batch: true
                }
            );
            assert_eq!(argv, &args[3..]);
            assert!(parse_args(&strings(&["--detach", "--batch"])).is_err());
        }

        #[test]
        fn detach_without_a_program_is_a_usage_error() {
            assert!(parse_args(&strings(&["--detach"])).is_err());
            assert!(parse_args(&strings(&["--detach", "--wait-ms=x", "ay.exe"])).is_err());
            assert!(parse_args(&[]).is_err());
        }
    }
}
