//! `ay`, the npm package's native command.
//!
//! `ay` (and `ayrs`) are the Rust build. In an npm install the command starts
//! as a small JavaScript launcher, `<package>/dist/bin/ay` (ts/nativeLauncher.cjs).
//! When this version's platform package (`agent-yes-<platform>`) is installed,
//! its first run rewires the command to this binary:
//!
//! - Linux and macOS: `<package>/dist/bin/ay` becomes a hard link to the
//!   platform package's `bin/agent-yes-native`.
//! - Windows: the binary is copied to
//!   `<cache>/agent-yes/bin/<version>/commands-<hash>/ay.exe`, with a
//!   `package-root` file beside it naming the package, and the package
//!   manager's shim (bun's `.bunx`, npm's `.cmd`/`.ps1`/sh) starts that copy.
//!
//! This binary has not ported what the TypeScript CLI does for a command: the
//! management subcommands, and everything ts/cli.ts does before it hands an
//! agent run to the runner (auto-update, the spawn gate, `--detach`, forking a
//! nested agent, `--stream`, the tray, …). So, run as the command, it answers
//! what it has at exact parity itself and hands every other invocation back to
//! the package's JavaScript, `<package>/dist/agent-yes.js`, exactly as the
//! command ran before it was rewired. The JavaScript then starts the runner
//! (this same binary, from the platform package) for an agent run as always.
//!
//! Answered here today: `--version` / `-v` (ts/cli.ts's fast path).
//!
//! Started any other way (the runner the JavaScript starts, a cargo install, a
//! dev build, a download), this binary is not the command and this module
//! does nothing.

use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// The npm package's name, as its package.json says.
const PACKAGE_NAME: &str = "agent-yes";

/// Beside a Windows command copy: the root of the package it belongs to
/// (written by ts/nativeLauncher.cjs, `ROOT_MARKER`).
const ROOT_MARKER: &str = "package-root";

/// Set to `1` to hand everything back, `--version` included.
const NO_NATIVE_ENV: &str = "AGENT_YES_NO_NATIVE_FRONT";

/// Set to `1` to have the command say on stderr whether it answered or handed
/// back (the npm install smoke test in rust-build.yml checks this).
const TRACE_ENV: &str = "AGENT_YES_NATIVE_TRACE";

/// When this process is the npm package's command, runs it and returns the
/// exit code. Returns `None` otherwise, and the runner proceeds.
pub fn maybe_run() -> Option<i32> {
    let exe = env::current_exe().ok()?;
    let (root, command) = package_command(&exe)?;
    let args: Vec<OsString> = env::args_os().skip(1).collect();
    Some(run(&root, &command, &args))
}

fn flag(name: &str) -> bool {
    env::var_os(name).as_deref() == Some(std::ffi::OsStr::new("1"))
}

fn run(root: &Path, command: &str, args: &[OsString]) -> i32 {
    if !flag(NO_NATIVE_ENV) && is_version_request(args) {
        if let Some(line) = version_line(root) {
            if flag(TRACE_ENV) {
                eprintln!("agent-yes-native: answered");
            }
            println!("{line}");
            return 0;
        }
    }
    let entry = js_entry(root, command);
    if flag(TRACE_ENV) {
        eprintln!("agent-yes-native: handing back to {}", entry.display());
    }
    hand_back(root, &entry, args)
}

/// `(package root, command name)` when `exe` is the npm package's command,
/// either
///
/// - `<dir>/<command>[.exe]` with a `package-root` file in `<dir>` (the
///   Windows copy), or
/// - `<root>/dist/bin/<command>[.exe]` (the Linux/macOS hard link; links are
///   resolved first, as a global install's command is a symbolic link into
///   the package),
///
/// where `<root>/package.json` is this package's.
///
/// The platform package (`agent-yes-<platform>/bin/agent-yes-native`) is also
/// named `agent-yes` in its package.json, but its binaries do not sit under
/// `dist/bin`, so the runner the JavaScript starts never matches.
fn package_command(exe: &Path) -> Option<(PathBuf, String)> {
    let command = exe.file_stem()?.to_string_lossy().to_string();
    if let Some(root) = exe
        .parent()
        .and_then(|dir| std::fs::read_to_string(dir.join(ROOT_MARKER)).ok())
    {
        let root = PathBuf::from(root.trim());
        return is_this_package(&root).then_some((root, command));
    }
    let exe = std::fs::canonicalize(exe).unwrap_or_else(|_| exe.to_path_buf());
    let bin = exe.parent()?;
    if bin.file_name()? != "bin" {
        return None;
    }
    let dist = bin.parent()?;
    if dist.file_name()? != "dist" {
        return None;
    }
    let root = dist.parent()?;
    let command = exe.file_stem()?.to_string_lossy().to_string();
    is_this_package(root).then(|| (root.to_path_buf(), command))
}

fn is_this_package(root: &Path) -> bool {
    package_json(root)
        .and_then(|pkg| pkg.get("name")?.as_str().map(|n| n == PACKAGE_NAME))
        .unwrap_or(false)
}

fn package_json(root: &Path) -> Option<serde_json::Value> {
    let text = std::fs::read_to_string(root.join("package.json")).ok()?;
    serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()
}

/// ts/cli.ts's ultra-fast path: `-v` first, or `--version` anywhere.
fn is_version_request(args: &[OsString]) -> bool {
    args.first().is_some_and(|a| a == "-v") || args.iter().any(|a| a == "--version")
}

/// What `versionString()` in ts/versionChecker.ts prints for this package:
/// `agent-yes v<version> (<install method>)`. None when the package.json has
/// no version, which the JavaScript then reports in its own way.
fn version_line(root: &Path) -> Option<String> {
    let version = package_json(root)?.get("version")?.as_str()?.to_string();
    let method = install_method(&root.join("dist"), |name| env::var(name).ok());
    Some(format!("agent-yes v{version} ({method})"))
}

/// Mirrors `detectInstallMethod()` in ts/versionChecker.ts, which looks at the
/// directory of the bundled module (`<root>/dist`).
fn install_method(dist: &Path, var: impl Fn(&str) -> Option<String>) -> &'static str {
    let norm = dist.to_string_lossy().replace('\\', "/");
    let has_git = |dir: &Path| dir.join(".git").exists();
    let Some(entry) = dist.parent() else {
        return "unknown";
    };
    if !norm.contains("node_modules") {
        return if has_git(entry) { "git" } else { "source" };
    }
    if let Ok(meta) = std::fs::symlink_metadata(entry) {
        if meta.file_type().is_symlink() {
            let resolved = std::fs::read_link(entry)
                .map(|target| entry.parent().unwrap_or(entry).join(target))
                .unwrap_or_else(|_| entry.to_path_buf());
            return if has_git(&resolved) { "git" } else { "bun" };
        }
    }
    let agent = var("npm_config_user_agent").unwrap_or_default();
    if norm.contains("/.bun/") {
        "bun"
    } else if norm.contains("/.npm/") {
        "npx"
    } else if agent.starts_with("bun") || var("npm_execpath").is_some_and(|p| p.contains("bun")) {
        "bun"
    } else {
        "npm"
    }
}

/// The JavaScript the command ran before it was rewired: `ay` ran
/// `dist/agent-yes.js`; a command of another name (a hand-made link) runs
/// `dist/<command>.js` when there is one. Its name is what tells the
/// JavaScript which agent the command means (ts/invokedCli.ts).
fn js_entry(root: &Path, command: &str) -> PathBuf {
    let dist = root.join("dist");
    let own = dist.join(format!("{command}.js"));
    if command != "ay" && own.is_file() {
        own
    } else {
        dist.join("agent-yes.js")
    }
}

/// The runtime for the JavaScript: bun, which its `#!/usr/bin/env bun` line
/// names, else node, which runs the built files too. First on `path` (PATH);
/// then the one the package was installed with, for a PATH without it (a
/// service's): bun's `<BUN_INSTALL>/bin` for
/// `<BUN_INSTALL>/install/global/node_modules/agent-yes`, npm's `<prefix>/bin`
/// for `<prefix>/lib/node_modules/agent-yes`, and on Windows npm's `<prefix>`
/// for `<prefix>/node_modules/agent-yes`.
fn js_runtime(root: &Path, path: Option<OsString>) -> Option<PathBuf> {
    let names = ["bun", "node"].map(|n| format!("{n}{}", env::consts::EXE_SUFFIX));
    let on_path = path.and_then(|path| {
        names.iter().find_map(|file| {
            env::split_paths(&path)
                .map(|dir| dir.join(file))
                .find(|p| p.is_file())
        })
    });
    on_path.or_else(|| {
        let installed: Vec<PathBuf> = [3, 4]
            .into_iter()
            .filter_map(|up| root.ancestors().nth(up).map(|d| d.join("bin")))
            .chain(root.ancestors().nth(2).map(Path::to_path_buf))
            .collect();
        names
            .iter()
            .flat_map(|file| installed.iter().map(move |dir| dir.join(file)))
            .find(|p| p.is_file())
    })
}

/// Runs `entry` with `args` and returns its exit code.
///
/// Unix: this process becomes the runtime (exec), so signals and the terminal
/// are its own. Windows has no exec: the runtime runs as a child with this
/// process's stdio, and this process returns its exit code. Ctrl+C goes to
/// every process of the console, the child included, and the child decides
/// what it means (an agent run passes it to the agent), so this process
/// ignores it instead of dying and leaving the child without its parent.
fn hand_back(root: &Path, entry: &Path, args: &[OsString]) -> i32 {
    let Some(runtime) = js_runtime(root, env::var_os("PATH")) else {
        eprintln!(
            "agent-yes: neither bun nor node was found on PATH, and this command needs one \
             to run {}.",
            entry.display()
        );
        return 127;
    };
    let mut command = std::process::Command::new(&runtime);
    command.arg(entry).args(args);

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let err = command.exec();
        eprintln!("agent-yes: cannot start {}: {err}", runtime.display());
        127
    }
    #[cfg(not(unix))]
    {
        #[cfg(windows)]
        ignore_console_interrupts();
        wait_for(&mut command, &runtime)
    }
}

/// Runs `command` with this process's stdio and returns its exit code (1 when
/// it has none, 127 when it cannot start).
#[cfg_attr(unix, allow(dead_code))]
fn wait_for(command: &mut std::process::Command, runtime: &Path) -> i32 {
    match command.status() {
        Ok(status) => status.code().unwrap_or(1),
        Err(err) => {
            eprintln!("agent-yes: cannot start {}: {err}", runtime.display());
            127
        }
    }
}

/// Whether this process leaves a console event to the child: Ctrl+C and
/// Ctrl+Break. Closing the console, logoff and shutdown end it as usual.
#[cfg_attr(not(windows), allow(dead_code))]
fn leaves_to_child(ctrl_type: u32) -> bool {
    // CTRL_C_EVENT, CTRL_BREAK_EVENT
    matches!(ctrl_type, 0 | 1)
}

/// Windows: keep this process alive through Ctrl+C / Ctrl+Break while the
/// child handles them. A handler routine, not `SetConsoleCtrlHandler(NULL,
/// TRUE)`: the latter is inherited, and the child would ignore Ctrl+C too.
#[cfg(windows)]
fn ignore_console_interrupts() {
    use windows_sys::Win32::Foundation::BOOL;
    use windows_sys::Win32::System::Console::SetConsoleCtrlHandler;
    unsafe extern "system" fn handler(ctrl_type: u32) -> BOOL {
        BOOL::from(leaves_to_child(ctrl_type))
    }
    // SAFETY: registers a plain function that only inspects its argument.
    unsafe {
        SetConsoleCtrlHandler(Some(handler), 1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn package(dir: &Path, name: &str, version: &str) -> PathBuf {
        fs::create_dir_all(dir.join("dist/bin")).unwrap();
        fs::write(
            dir.join("package.json"),
            format!(r#"{{"name":"{name}","version":"{version}"}}"#),
        )
        .unwrap();
        dir.to_path_buf()
    }

    #[test]
    fn a_command_of_the_package_is_recognised() {
        let tmp = tempfile::tempdir().unwrap();
        let root = package(
            &tmp.path().join("node_modules/agent-yes"),
            "agent-yes",
            "1.2.3",
        );
        let exe = root.join("dist/bin/ay");
        fs::write(&exe, "").unwrap();
        let (found, command) = package_command(&exe).unwrap();
        assert_eq!(found, fs::canonicalize(&root).unwrap());
        assert_eq!(command, "ay");
    }

    #[cfg(unix)]
    #[test]
    fn a_command_reached_through_a_symlink_is_recognised() {
        let tmp = tempfile::tempdir().unwrap();
        let root = package(
            &tmp.path().join("lib/node_modules/agent-yes"),
            "agent-yes",
            "1.2.3",
        );
        fs::write(root.join("dist/bin/cy"), "").unwrap();
        fs::create_dir_all(tmp.path().join("bin")).unwrap();
        let link = tmp.path().join("bin/cy");
        std::os::unix::fs::symlink(root.join("dist/bin/cy"), &link).unwrap();
        let (_, command) = package_command(&link).unwrap();
        assert_eq!(command, "cy");
    }

    #[test]
    fn the_runner_in_the_platform_package_is_not_a_command() {
        let tmp = tempfile::tempdir().unwrap();
        // The platform package is named agent-yes too, and keeps its binaries in bin/.
        let dir = tmp.path().join("node_modules/agent-yes-linux-x64");
        fs::create_dir_all(dir.join("bin")).unwrap();
        fs::write(
            dir.join("package.json"),
            r#"{"name":"agent-yes","version":"1.2.3-linux-x64"}"#,
        )
        .unwrap();
        let exe = dir.join("bin/agent-yes-native");
        fs::write(&exe, "").unwrap();
        assert!(package_command(&exe).is_none());
    }

    #[test]
    fn dev_builds_and_other_packages_are_not_commands() {
        let tmp = tempfile::tempdir().unwrap();
        let other = package(&tmp.path().join("other"), "not-agent-yes", "1.0.0");
        fs::write(other.join("dist/bin/ay"), "").unwrap();
        assert!(package_command(&other.join("dist/bin/ay")).is_none());

        let target = tmp.path().join("rs/target/release");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("agent-yes"), "").unwrap();
        assert!(package_command(&target.join("agent-yes")).is_none());
    }

    #[test]
    fn version_requests_match_the_typescript_fast_path() {
        let v = |args: &[&str]| {
            is_version_request(&args.iter().map(OsString::from).collect::<Vec<_>>())
        };
        assert!(v(&["-v"]));
        assert!(v(&["--version"]));
        assert!(v(&["claude", "--version"]));
        assert!(!v(&["claude", "-v"]));
        assert!(!v(&[]));
        assert!(!v(&["ls"]));
    }

    #[test]
    fn the_version_line_reads_the_package_version() {
        let tmp = tempfile::tempdir().unwrap();
        let root = package(
            &tmp.path().join("lib/node_modules/agent-yes"),
            "agent-yes",
            "9.8.7",
        );
        let line = version_line(&root).unwrap();
        // The method depends on the environment's npm_* variables; the rest does not.
        assert!(line.starts_with("agent-yes v9.8.7 ("), "{line}");
    }

    #[test]
    fn install_method_mirrors_the_typescript() {
        let none = |_: &str| None;
        let tmp = tempfile::tempdir().unwrap();
        let bun = tmp
            .path()
            .join(".bun/install/global/node_modules/agent-yes/dist");
        let npm = tmp.path().join("usr/lib/node_modules/agent-yes/dist");
        let npx = tmp.path().join(".npm/_npx/abc/node_modules/agent-yes/dist");
        for d in [&bun, &npm, &npx] {
            fs::create_dir_all(d).unwrap();
        }
        assert_eq!(install_method(&bun, none), "bun");
        assert_eq!(install_method(&npm, none), "npm");
        assert_eq!(install_method(&npx, none), "npx");
        let bun_agent =
            |name: &str| (name == "npm_config_user_agent").then(|| "bun/1.3".to_string());
        assert_eq!(install_method(&npm, bun_agent), "bun");

        let checkout = tmp.path().join("checkout");
        fs::create_dir_all(checkout.join("dist")).unwrap();
        assert_eq!(install_method(&checkout.join("dist"), none), "source");
        fs::create_dir_all(checkout.join(".git")).unwrap();
        assert_eq!(install_method(&checkout.join("dist"), none), "git");
    }

    #[test]
    fn each_command_hands_back_to_the_file_it_ran_before() {
        let tmp = tempfile::tempdir().unwrap();
        let root = package(tmp.path(), "agent-yes", "1.0.0");
        for f in ["agent-yes.js", "cy.js", "codex-yes.js"] {
            fs::write(root.join("dist").join(f), "").unwrap();
        }
        let dist = root.join("dist");
        assert_eq!(js_entry(&root, "ay"), dist.join("agent-yes.js"));
        assert_eq!(js_entry(&root, "agent-yes"), dist.join("agent-yes.js"));
        assert_eq!(js_entry(&root, "cy"), dist.join("cy.js"));
        assert_eq!(js_entry(&root, "codex-yes"), dist.join("codex-yes.js"));
        // A command without a file of its own runs the manager entry.
        assert_eq!(js_entry(&root, "qwen-yes"), dist.join("agent-yes.js"));
    }

    #[test]
    fn a_runtime_is_found_on_path_then_beside_a_global_install() {
        let tmp = tempfile::tempdir().unwrap();
        let exe = |dir: &Path, name: &str| {
            fs::create_dir_all(dir).unwrap();
            let file = dir.join(format!("{name}{}", env::consts::EXE_SUFFIX));
            fs::write(&file, "").unwrap();
            file
        };
        // bun: <BUN_INSTALL>/install/global/node_modules/agent-yes, <BUN_INSTALL>/bin/bun
        let bun_root = tmp
            .path()
            .join(".bun/install/global/node_modules/agent-yes");
        fs::create_dir_all(&bun_root).unwrap();
        let bun = exe(&tmp.path().join(".bun/bin"), "bun");
        assert_eq!(js_runtime(&bun_root, None), Some(bun));
        // npm: <prefix>/lib/node_modules/agent-yes, <prefix>/bin/node
        let npm_root = tmp.path().join("prefix/lib/node_modules/agent-yes");
        fs::create_dir_all(&npm_root).unwrap();
        let node = exe(&tmp.path().join("prefix/bin"), "node");
        assert_eq!(js_runtime(&npm_root, None), Some(node));
        // PATH comes first.
        let on_path = exe(&tmp.path().join("path-dir"), "node");
        let path = env::join_paths([tmp.path().join("path-dir")]).unwrap();
        assert_eq!(js_runtime(&bun_root, Some(path.clone())), Some(on_path));
        // bun before node, on PATH too.
        let bun_on_path = exe(&tmp.path().join("path-dir"), "bun");
        assert_eq!(js_runtime(&bun_root, Some(path)), Some(bun_on_path));
        assert_eq!(js_runtime(&tmp.path().join("a/b/c/d/e"), None), None);
    }

    #[test]
    fn a_windows_command_copy_names_its_package() {
        let tmp = tempfile::tempdir().unwrap();
        let root = package(
            &tmp.path().join("npm/node_modules/agent-yes"),
            "agent-yes",
            "1.2.3",
        );
        // <cache>/agent-yes/bin/<version>/commands-<hash>/ay.exe, as ts/nativeLauncher.cjs writes it.
        let copies = tmp
            .path()
            .join("cache/agent-yes/bin/1.2.3/commands-0123456789ab");
        fs::create_dir_all(&copies).unwrap();
        let exe = copies.join("ay.exe");
        fs::write(&exe, "").unwrap();
        fs::write(copies.join(ROOT_MARKER), root.to_string_lossy().as_bytes()).unwrap();
        assert_eq!(
            package_command(&exe),
            Some((root.clone(), "ay".to_string()))
        );

        // A marker naming anything but this package is not the command.
        let other = package(&tmp.path().join("other"), "not-agent-yes", "1.0.0");
        fs::write(copies.join(ROOT_MARKER), other.to_string_lossy().as_bytes()).unwrap();
        assert!(package_command(&exe).is_none());
        fs::write(
            copies.join(ROOT_MARKER),
            tmp.path().join("gone").to_string_lossy().as_bytes(),
        )
        .unwrap();
        assert!(package_command(&exe).is_none());
    }

    #[test]
    fn the_exit_code_of_a_waited_for_child_is_kept() {
        let mut command = if cfg!(windows) {
            let mut c = std::process::Command::new("cmd");
            c.args(["/C", "exit 7"]);
            c
        } else {
            let mut c = std::process::Command::new("sh");
            c.args(["-c", "exit 7"]);
            c
        };
        assert_eq!(wait_for(&mut command, Path::new("sh")), 7);
        let mut missing = std::process::Command::new("/nonexistent/agent-yes-runtime");
        assert_eq!(wait_for(&mut missing, Path::new("x")), 127);
    }

    #[test]
    fn ctrl_c_and_ctrl_break_are_left_to_the_child() {
        assert!(leaves_to_child(0)); // CTRL_C_EVENT
        assert!(leaves_to_child(1)); // CTRL_BREAK_EVENT
        assert!(!leaves_to_child(2)); // CTRL_CLOSE_EVENT
        assert!(!leaves_to_child(5)); // CTRL_LOGOFF_EVENT
        assert!(!leaves_to_child(6)); // CTRL_SHUTDOWN_EVENT
    }

    #[cfg(windows)]
    #[test]
    fn the_console_handler_registers() {
        // Registering twice is fine; it must not fail or panic.
        ignore_console_interrupts();
        ignore_console_interrupts();
    }
}
