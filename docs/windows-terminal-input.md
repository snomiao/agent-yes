# Windows nested PTYs: input and window size

The Windows wrapper reads VT bytes and forwards them to an inner ConPTY.
ConPTY's startup `CSI ? 9001 h` is a negotiation with its immediate terminal,
not application output to blindly forward through another Windows console.

Forwarding that request enables win32-input-mode in the outer console. A
browser arrow (`ESC [ A`) then becomes three literal-character input records
in the inner console, instead of a Windows Up key. Mouse reports and bracketed
paste fail for the same reason. Keeping mode 9001 local restores the original
native events without rewriting or discarding user input.

## Window size

ConPTY also announces its own window size, `CSI 8 ; rows ; cols t`. It does so
when the program inside resizes the console, and after some resizes by its
host. A Windows console that receives the sequence resizes **itself**, so a
relayed announcement hands the agent's size to the console we print to:

- `ay attach` narrows the agent by one column for a moment to force a redraw.
  The announcement shrank the attaching console to that width, attach read the
  shrunken size back as the viewer's, and the agent never got its last column
  back.
- An agent run directly in a terminal kept a narrower viewer's size after that
  viewer had left, because its own console had shrunk with it.

The terminal on the outside (xterm.js, for one) ignores the sequence and keeps
its size. ConPTY relies on auto-wrap between full-width rows, so from then on
every such row wraps at the wrong column and the screen looks scrambled.

An agent that resizes its own console keeps that size until the terminal is
resized: nothing outside is told about it.

## Ownership

- Rust: `conpty_mode_filter.rs` runs at the PTY reader boundary, before logs,
  virtual-terminal rendering, live output, and replay consumers.
- TypeScript: `conptyModeFilter.ts` runs before the PTY output fan-out, with
  independent state for each child lifetime.
- Both filters handle fragmented requests and combined private-mode lists.
  Only mode 9001 and the window-size announcement are consumed; other
  application protocols stay intact.
- `ay attach` runs the live log through the TypeScript filter again on Windows:
  a log written by an older wrapper still has the announcements in it.
- Rust captures the original console mode **before** entering raw mode and
  restores it on exit. Previously the saved value already had line input,
  echo, and processed input disabled.
- The browser host owns reconnect replay. Webcode/WTx suppresses query replies
  until replay has finished parsing. It does not need to disable mouse input
  or reset Bash modes to compensate for this wrapper bug.

## Check the installed behavior

After `bun run build:rs`, `bun run build`, and `bun link`, on Windows:

```powershell
bun test tests/windows-conpty.bun.spec.ts
bun test tests/windows-conpty-size.bun.spec.ts
```

The second one measures the outer console before and after the agent's ConPTY
announces another size: under both wrappers, and under `ay attach` with a log
that still has the announcements in it.

The first one runs the installed Rust binary and built TypeScript fallback against a
native `ReadConsoleInputW` recorder in isolated PTYs. It compares their real
input records with direct-PTY input and checks the outer console mode before
and after exit. Coverage includes normal/application arrows, Home/End,
Insert/Delete, Page Up/Down, F1–F12, Shift/Ctrl/Alt combinations, Tab/Enter,
Backspace/Ctrl+Backspace, Ctrl+C after readiness, Unicode and emoji,
bracketed multiline paste, focus, and mouse clicks/movement/drag/wheel.

To verify the negative control, point the same test at a pre-fix executable:

```powershell
$env:AGENT_YES_TEST_BINARY = 'C:/path/to/pre-fix/agent-yes.exe'
bun test tests/windows-conpty.bun.spec.ts --test-name-pattern Rust
Remove-Item Env:AGENT_YES_TEST_BINARY
```

The pre-fix executable fails; it returns literal escape characters and/or
leaves the outer console's input mode changed. No model/API calls are made.
The first test skips without Windows or the Rust binary. The second needs
`dist/`, and skips only its Rust case without the binary.

Stream-boundary unit checks:

```powershell
bunx vitest run ts/conptyModeFilter.spec.ts ts/attachOutput.spec.ts --coverage.enabled=false
cargo test --manifest-path rs/Cargo.toml --bin agent-yes conpty_mode_filter
```

Existing wrapper processes keep the executable and console state with which
they started. Rebuilding installs the fix for the next launch; restarting the
browser alone does not replace a running wrapper. A terminal that an earlier
attach already narrowed keeps that size until its window is resized once or it
is reopened.
