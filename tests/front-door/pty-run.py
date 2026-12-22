#!/usr/bin/env python3
"""Run a command with a terminal (tests/front-door/e2e.ts).

    python3 pty-run.py <pid-file> <program> [args...]

Starts the program as the session leader of a new pseudo-terminal of 40 rows and
120 columns, writes the child's pid to <pid-file>, copies everything the
terminal shows to this process's stdout, and exits with the child's exit code
(128 + n for a signal). Nothing is typed into the terminal.
"""
import fcntl
import os
import struct
import sys
import termios


def main():
    pid_file, argv = sys.argv[1], sys.argv[2:]
    pid, fd = os.forkpty()
    if pid == 0:
        try:
            # The size is set on the terminal before the program can ask for it.
            fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
            os.execvp(argv[0], argv)
        finally:
            os._exit(127)
    with open(pid_file, "w") as f:
        f.write(str(pid))
    out = sys.stdout.buffer
    while True:
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
        out.write(data)
        out.flush()
    _, status = os.waitpid(pid, 0)
    if os.WIFEXITED(status):
        return os.WEXITSTATUS(status)
    return 128 + os.WTERMSIG(status)


if __name__ == "__main__":
    sys.exit(main())
