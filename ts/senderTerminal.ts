import { closeSync, constants, openSync } from "node:fs";
import { isatty } from "node:tty";

/**
 * Whether somebody can be typing behind this process.
 *
 * `ay send` delivers a person's own text plain, and the receiving agent acts on
 * it as its user's word. When no agent is identified as the sender, this is what
 * tells such a person from a command nobody types:
 *
 * - `ssh box 'ay send …'`: the sender is on another machine, so neither
 *   AGENT_YES_PID nor the process tree here can name it;
 * - a script, a hook, a scheduler;
 * - an agent that starts its commands detached, in a sandbox that strips the env
 *   and hides the process tree.
 *
 * None of those has a terminal. A person has one even when the text is piped in
 * or the output is captured, because the shell they type in still controls the
 * process: hence the controlling terminal, not only the three streams.
 *
 * It is no proof of a person: `ssh -t`, or an agent that gives its command a
 * terminal of its own, has one too.
 *
 * Windows has no /dev/tty, and some terminals there (mintty) give a native
 * program pipes. Only a command that came over ssh is known to have none.
 */
export function hasTerminal({
  platform = process.platform as string,
  env = process.env as Record<string, string | undefined>,
  isTerminal = isatty as (fd: number) => boolean,
  // Never waiting: a Mac would, for a shell that has outlived its terminal's window.
  open = (path: string): number => openSync(path, constants.O_RDONLY | constants.O_NONBLOCK),
} = {}): boolean {
  if ([0, 1, 2].some((fd) => isTerminal(fd))) return true;
  if (platform === "win32") return !env.SSH_CONNECTION;
  let fd: number;
  try {
    fd = open("/dev/tty");
  } catch {
    return false; // ENXIO without a controlling terminal, ENOENT without the device.
  }
  closeSync(fd);
  return true;
}
