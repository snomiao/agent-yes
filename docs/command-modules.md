# Trusted local commands

`ay mod` adds a command to the generic manager for one user. It needs a
matching Rust runner on macOS or dynamically linked Linux. The static Linux
musl releases and Windows cannot run these libraries. A JS-only installation
needs a compatible local runner. This command never downloads one.

**Only register code and dependencies you trust.** A module runs with your
user permissions in your working directory. It can read your files and
environment and start processes. Its initializers can execute before the host
can even check the entry point. Process isolation keeps native code out of
the server. It provides no security sandbox.

## Local profile modules

The Rust runner bundles four modules. The `profile` dispatcher checks the selected vendor dependency on every named local launch. Disable and restore modules with `ay mod rm NAME` and `ay mod add NAME`. Run `ay mod ls` to see enabled modules.

| Module | Responsibility |
| --- | --- |
| `profile` | Dispatch local named launches and login commands |
| `profile-claude` | Claude Code configuration directory and local history links |
| `profile-agy` | Antigravity home, local server selection and history links |
| `profile-codex` | Codex login selection and shared thread migration |

Run `ay mod run profile --help` for [login and resume examples](../README.md#local-login-profiles). A disabled dependency stops that launch before the CLI starts. Each new invocation reads its module state from the local catalog. Running agents retain their original environment. These built-ins ship with the runner and do not load third-party replacement libraries.

## Bundled Codex Cloud

The native runner includes `codex-cloud`. Its first-word shortcut is available
even in an empty catalog. Use `ay codex-cloud --help` or
`ay mod run codex-cloud --help`. A manager flag before the name, such as
`ay --profile=work codex-cloud`, goes to the regular terminal launcher.

`ay mod rm codex-cloud` removes any local override and records the opt-out
in `modules/codex-cloud.disabled` under the ay home. It leaves running
terminals and login profiles alone. To restore the bundled command run
`ay mod add codex-cloud` without a file. This works offline.

On platforms that support native libraries, `ay mod add codex-cloud FILE`
registers a trusted build in place of the bundled implementation. A local
build takes priority across upgrades until removed. Use the normal update
and rollback commands for these snapshots. See
[the module checks](../modules/codex-cloud/README.md).

## Experimental WebLM reader

Run `ay mod add weblm` once for each user who wants the reader. Installing or
upgrading the CLI never registers it automatically. The command copies the browser
program packaged with this release to your module catalog. It needs no file
argument, download, compiler or browser connection. Other modules still
require an explicit trusted local library file.

To read an existing [Claude Code Cloud](https://code.claude.com/docs/en/claude-code-on-the-web)
session, install a trusted local `rech` separately and select a signed-in
Chrome profile with local management access. Use the exact `session_` or
`cse_` ID from the session's address.

```sh
ay mod add weblm
ay mod ls
export RECHROME_PROFILE="Profile 1"
ay weblm claude ls --json
ay weblm claude tail session_Example --json
```

The two read commands produce results like these synthetic examples.

```json
{"ok":true,"sessions":[{"id":"session_Example","title":"Example","status":"idle"}]}
{"ok":true,"id":"session_Example","status":"idle","text":"Ready."}
```

The reader uses background tabs and limits results to rendered sessions
and visible assistant text. A `working` reply can be partial. The other
states are `idle`, `needs_input` and `unknown`. The latter covers missing or
conflicting signals. The reader never answers a request, creates a cloud
session, or starts audio. It fails on ambiguous tabs, changed session IDs
or an unrecognized page. Read failures return exit 2 and a JSON error
such as `{"ok":false,"error":"no_reply"}`. Site layout changes can affect
the reader. Keep the output and browser logs private.

Check for `(experimental Claude reader)` beside `weblm` in `ay mod ls`.
The reader runs only in the command worker. Update the installed browser
program explicitly with `ay mod update weblm`, revert to the previous snapshot
with `ay mod rollback weblm`, or unregister it with `ay mod rm weblm`.
An explicit `ay mod add weblm FILE` still registers a trusted native library.
On a machine with both old and new runners, use the same or a newer version
to manage the experimental registration.

## Try a native command

Save this example as `hello.rs`.

```rust
use std::ffi::{c_char, c_int, CStr};

/// # Safety
/// The host lends argc valid C string pointers for the duration of this call.
#[no_mangle]
pub unsafe extern "C" fn ay_mod_main_v1(argc: c_int, argv: *const *const c_char) -> c_int {
    std::panic::catch_unwind(|| {
        let args = unsafe { std::slice::from_raw_parts(argv, argc as usize) };
        for arg in args {
            println!("{}", unsafe { CStr::from_ptr(*arg) }.to_string_lossy());
        }
        0
    }).unwrap_or(1)
}
```

Build for the same OS and architecture as the host. Use `libhello.so` on
Linux in place of `libhello.dylib`.

```sh
rustc --edition 2021 --crate-type cdylib hello.rs
ay mod add hello ./libhello.dylib
ay mod ls
ay hello --version -- "two words"
ay mod run hello --version -- "two words"
```

Both invocations print four lines beginning with `hello`. The command owns
every remaining argument. Put its name first. A flag before the name stays
with the manager. `cy` and other agent-bound aliases still interpret ordinary
words as prompt text.

After rebuilding the library, use `ay mod update hello ./libhello.dylib`.
`ay mod rollback hello` swaps the current and previous copies. `ay mod rm hello`
removes the registration. Adding a duplicate or updating an unknown name
fails. If invocation reports a missing symbol, wrong architecture or missing
dependency, roll back or update with a compatible build.

## Resolution and storage

- Names match `[a-z][a-z0-9-]{0,47}`. Built-ins, manager commands, agent
  names and bound aliases take precedence. A newly configured agent can
  shadow an existing registration. Removal remains available.
- JSON and YAML configuration can reserve agent names. Where legacy
  `config.ts` files make a static decision impossible, shortcuts stay with
  the original dispatcher. Use `ay mod run NAME` to address a module explicitly.
- The catalog lives under `~/.agent-yes/modules` or the user's absolute
  `$AGENT_YES_HOME/modules`. The store and its parent must be user-owned
  directories with no group or other write access. A repository, its
  `.env` file and the command search path cannot register modules.
- Add and update copy the supplied library or the packaged reader.
  Writers take a lock and
  replace a per-name record by atomic rename. Each invocation opens an
  absolute snapshot path once. A running call finishes with its original
  code. Listing and changes never open a library for execution.
  Superseded snapshots remain on disk so readers can finish opening them.
  Only the current and previous versions are selectable.

## ABI v1

Export the following unmangled C entry point.

```c
int ay_mod_main_v1(int argc, const char *const *argv);
```

`argc` includes the registered name in `argv[0]`. The remaining pointers
address NUL-terminated arguments. `argv[argc]` is null. The host owns this
memory for the call. Native Unix arguments preserve bytes and the JS entry
forwards the strings it received. Use inherited stdin, stdout and stderr.
Return a process exit code from 0 to 255. Flush output and finish any work
using the library before returning. Never unwind across the C boundary.

The native CLI replaces itself with a fresh worker via Unix `exec`. Bun uses
the package's existing exec helper when available. Other JS invocations wait
for a child with inherited stdio. No long-running server loads the module.
The worker accepts only registered names and repeats the ownership and
reservation checks.

To call a manager command, use `std::process::Command::new(std::env::current_exe()?)`
with separate arguments such as `["fleet", "--help"]`. Keep the worker's
environment. The npm command resolves its package, and the JS entry passes
the package's launcher in `AGENT_YES_JS_CLI` unless the user already set it.
When Node starts a module, callbacks use that same Node executable to run
the package entry. They need neither Bun nor a second runtime lookup on PATH.
An explicit `AGENT_YES_JS_CLI` is invoked directly as an executable.
When starting a standalone development binary, set
`AGENT_YES_JS_CLI="$PWD/dist/agent-yes.js"` to keep callbacks on the same
build. Otherwise the standalone runner looks for `ay` on the command path.

The argument convention follows [Cargo's forwarding rules](https://doc.rust-lang.org/cargo/reference/external-tools.html#custom-subcommands).
Built-ins retain priority as in [kubectl](https://kubernetes.io/docs/tasks/extend-kubectl/kubectl-plugins/).
Both tools find executables on the search path. Native loading here requires
an explicit registration because [loading a library executes initialization code](https://docs.rs/libloading/latest/libloading/struct.Library.html#safety).

## Verify from a checkout

The integration test compiles a synthetic library. It exercises the native
runner, an npm command layout and the JS entry with temporary homes.

```sh
bun run build
cargo build --manifest-path rs/Cargo.toml
AY_TEST_MOD_JS="$PWD/dist/agent-yes.js" cargo test --manifest-path rs/Cargo.toml --test command_mod
```

The Node test suite also runs `ts/tests/command-mod-node.spec.ts` when
both entries are built on macOS or Linux. It checks callbacks with Bun
absent, with an empty search directory and with a custom launcher.

With Node 22 and a cached Playwright Chromium, run the WebLM CLI checks
offline. The checks install the module into a disposable user home and
intercept browser requests with synthetic pages.

```sh
node rs/tests/weblm/check.mjs
node rs/tests/weblm/check.mjs dist/agent-yes.js
```
