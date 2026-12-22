# Codex Session Restoration

## Restart the active thread

At an empty Codex prompt under `ay`, type `/restart` and press Enter.
The wrapper buffers a possible command until Enter or the first mismatch.
It only recognizes a complete line on the local terminal. Bracketed paste,
piped stdin and messages delivered through the FIFO bypass restart detection.
A terminal that omits paste markers can send the same bytes as typed input.

Before sending `/quit`, ay saves a private JSON Lines record under
`$AGENT_YES_HOME/restart/codex/` (by default `~/.agent-yes/restart/codex/`).
Each row contains only the UTC time in milliseconds, wrapper PID, state and
thread UUID when available. The initial `requested` row is synced before
quitting. If the record cannot be created, Codex stays running.

The wrapper takes the UUID from Codex's final continuation instruction and
runs `codex resume <UUID>` in the same directory with the original profile
and Codex home. It skips the directory cache, session picker, `--last` and
original startup task. The record tracks `resuming` and `ready` when the
prompt appears. A quit that takes longer than 15 seconds cancels the request.

If Codex omits the UUID, the home directory changes or resume fails, ay stops
and prints recovery instructions. Use the original account, `CODEX_HOME` and
working directory. Run `codex resume <UUID>` with the ID in the failure message.
If no ID was available, look up the thread by time and project in that account's
history. The wrapper never searches another account.

Run the isolated terminal test on macOS or Linux after building the Rust CLI.

```sh
python3 tests/codex_restart_pty.py "$PWD/rs/target/debug/agent-yes"
```

For a built TypeScript fallback, run the same test with Bun.

```sh
python3 tests/codex_restart_pty.py "$(command -v bun)" "$PWD/dist/cli.js" --no-rust
```

## Directory-based restoration

This feature enables per-directory session tracking for Codex, allowing you to restore the last session used in each working directory instead of just the globally most recent one.

## How it works

1. **Session Capture**: When running codex, claude-yes automatically captures session IDs from the output and stores them mapped to the current working directory.

2. **Storage**: Session IDs are stored in `~/.config/agent-yes/codex-sessions.json` with the format:

   ```json
   {
     "/path/to/project1": {
       "sessionId": "0199e659-0e5f-7843-8876-5a65c64e77c0",
       "lastUsed": "2025-10-27T12:34:56.789Z"
     },
     "/path/to/project2": {
       "sessionId": "0199e660-0e5f-7843-8876-5a65c64e77c1",
       "lastUsed": "2025-10-27T11:20:30.123Z"
     }
   }
   ```

3. **Restoration**: When using `--continue` flag or when codex crashes and robust recovery is enabled, claude-yes will:
   - Look up the stored session ID for the current directory
   - Use `codex resume [session-id]` instead of `codex resume --last`
   - Fall back to `--last` if no stored session exists

## Usage

### Manual continuation

```bash
# Start codex and work on something
codex-yes "help me with my code"

# Later, continue the same session in the same directory
codex-yes --continue "let's add more features"
```

### Automatic crash recovery

When robust mode is enabled (default), if codex crashes, it will automatically resume the correct session for the current directory:

```bash
# This will automatically use the right session if codex crashes
codex-yes --robust "complex task that might crash"
```

### Different directories, different sessions

```bash
cd /project1
codex-yes "work on project 1"  # Creates session A

cd /project2
codex-yes "work on project 2"  # Creates session B

cd /project1
codex-yes --continue "continue project 1"  # Resumes session A

cd /project2
codex-yes --continue "continue project 2"  # Resumes session B
```

## Benefits

- **Context Preservation**: Each project maintains its own conversation context
- **No Manual Session Management**: No need to remember or copy session IDs
- **Automatic Recovery**: Crash recovery uses the right session for each directory
- **Backwards Compatible**: Falls back to global `--last` when no stored session exists
