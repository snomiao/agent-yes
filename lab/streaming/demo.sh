#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: ./lab/streaming/demo.sh <claude|codex|agy> [options]

Interactive live streaming + exact mid-turn steer demo for agent-yes.
Requires a harness name as the 1st argument (no default).

Harnesses:
  claude    Claude Code (stream-json + partial deltas + interrupt-then-steer)
  codex     OpenAI Codex (codex app-server JSON-RPC + native turn/steer)
  agy       Google Antigravity (agy acp JSON-RPC + 20ms session/cancel steer)

Options:
  --prompt <text>   Override the initial prompt (should ask the model to emit --marker)
  --steer <text>    Override the mid-turn steer message
  --marker <tag>    Assistant output token that triggers mid-turn steer (default: [MID])
  --no-steer        Skip automatic mid-turn steer; run interactive stream only
  --bin <cmd>       CLI binary to launch (default: ay-stream if installed, else ay)
  -h, --help        Show this help message

Examples:
  ./lab/streaming/demo.sh claude
  ./lab/streaming/demo.sh codex
  ./lab/streaming/demo.sh agy
  ./lab/streaming/demo.sh claude --steer "stop and answer 17+25 only"
  ./lab/streaming/demo.sh agy --no-steer
EOF
}

if [[ $# -eq 0 ]]; then
  usage
  exit 0
fi

case "$1" in
  -h|--help|help)
    usage
    exit 0
    ;;
  claude|codex|agy)
    CLI="$1"
    shift
    ;;
  *)
    echo "error: unknown harness '$1' (expected: claude, codex, or agy)" >&2
    echo >&2
    usage >&2
    exit 2
    ;;
esac

if command -v ay-stream >/dev/null 2>&1; then
  AY_BIN="${AY_BIN:-ay-stream}"
else
  AY_BIN="${AY_BIN:-ay}"
fi

MARKER="[MID]"
PROMPT="Write a 4-stanza poem about streams. Put the exact marker [MID] on its own line between stanza 2 and stanza 3."
STEER="answer me in mid turn for 1+2, then continue briefly"
AUTO_STEER="1"
EXTRA_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --prompt)
      PROMPT="$2"
      shift 2
      ;;
    --steer)
      STEER="$2"
      shift 2
      ;;
    --marker)
      MARKER="$2"
      shift 2
      ;;
    --no-steer)
      AUTO_STEER="0"
      shift
      ;;
    --bin)
      AY_BIN="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      EXTRA_ARGS+=("$1")
      shift
      ;;
  esac
done

export AGENT_YES_NO_CWD_WARN="${AGENT_YES_NO_CWD_WARN:-1}"

# Default AGY demo to low reasoning effort so tokens stream quickly unless caller passed --effort/--model.
if [[ "$CLI" == "agy" ]]; then
  has_model_or_effort=0
  for a in "${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}"; do
    case "$a" in
      --effort|--effort=*|--model|--model=*|-m) has_model_or_effort=1 ;;
    esac
  done
  if [[ "$has_model_or_effort" -eq 0 ]]; then
    EXTRA_ARGS=(--effort low "${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}")
  fi
fi

CMD=("$AY_BIN" --stream "$CLI")
if [[ ${#EXTRA_ARGS[@]} -gt 0 ]]; then
  CMD+=("${EXTRA_ARGS[@]}")
fi
CMD+=(-- "$PROMPT")

if [[ "$AUTO_STEER" == "0" ]]; then
  exec "${CMD[@]}"
fi

exec python3 - "$MARKER" "$STEER" "${CMD[@]}" <<'PY'
import fcntl, os, pty, re, select, signal, subprocess, sys, termios, tty

marker = sys.argv[1]
steer = sys.argv[2]
cmd = sys.argv[3:]

stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
is_tty = os.isatty(stdin_fd) and os.isatty(stdout_fd)
master, slave = pty.openpty()

def sync_winsize(*_):
    if is_tty:
        try:
            ws = fcntl.ioctl(stdout_fd, termios.TIOCGWINSZ, b"\x00" * 8)
            fcntl.ioctl(master, termios.TIOCSWINSZ, ws)
        except OSError:
            pass

sync_winsize()
if is_tty:
    signal.signal(signal.SIGWINCH, sync_winsize)

proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)

old_tty = termios.tcgetattr(stdin_fd) if is_tty else None
if is_tty:
    tty.setraw(stdin_fd)

ansi_re = re.compile(rb"\x1b\[[0-9;?]*[A-Za-z]")
captured = bytearray()
steered = False

def assistant_saw_marker(raw_bytes: bytes, tag: str) -> bool:
    """Detect `tag` in streamed assistant output (ignoring prompt echo & TUI chrome)."""
    clean = ansi_re.sub(b"", raw_bytes).decode("utf-8", "ignore")
    if "── turn 1 ──" not in clean:
        return False
    after_turn = clean.split("── turn 1 ──", 1)[1]
    # Filter out user prompt echo lines and TUI status/border/tray redraw lines.
    assistant_lines = []
    for line in after_turn.replace("\r", "\n").splitlines():
        s = line.strip()
        if not s:
            continue
        if (
            s.startswith("you ›")
            or s.startswith("❯")
            or s.startswith("● ")
            or s.startswith("──")
            or s.startswith("· ")
            or s.startswith("◆ session ")
        ):
            continue
        assistant_lines.append(s)
    # Rejoin without newlines too so markers split across deltas/redraws still match.
    joined = "\n".join(assistant_lines)
    return tag in joined

try:
    while True:
        watch = [master] + ([stdin_fd] if is_tty else [])
        r, _, _ = select.select(watch, [], [], 0.1)

        if master in r:
            try:
                data = os.read(master, 4096)
            except OSError:
                break
            if not data:
                break
            os.write(stdout_fd, data)
            if not steered:
                captured.extend(data)
                if assistant_saw_marker(bytes(captured), marker):
                    steered = True
                    os.write(master, (steer + "\r").encode("utf-8"))

        if is_tty and stdin_fd in r:
            user_bytes = os.read(stdin_fd, 1024)
            if not user_bytes:
                break
            os.write(master, user_bytes)

        if proc.poll() is not None:
            break
finally:
    if old_tty is not None:
        termios.tcsetattr(stdin_fd, termios.TCSADRAIN, old_tty)
    try:
        os.close(master)
    except OSError:
        pass
    sys.exit(proc.wait())
PY
