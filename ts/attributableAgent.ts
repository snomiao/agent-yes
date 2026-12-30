/**
 * Whether a registry row can stand for the AGENT that sent a message or spawned
 * a child.
 *
 * Attribution (`<ay-msg from=… reply=…>`, `<ay-init-msg>`, the parent link) tells
 * the receiving model "an agent wrote this, answer it with `ay send`". That is
 * only true when the row names a real agent. Two kinds of row do not:
 *
 * - `cli: "unknown"`: a row recovered from a `<cwd>/.agent-yes/<pid>.raw.log`
 *   whose owner pid is alive but unregistered. The log path proves a pid, never
 *   what runs there now, and nothing about who is typing. A launch from an
 *   ordinary terminal that had such a pid above it was attributed to it, so a
 *   human's prompt reached the agent as a message from "unknown" with a reply
 *   route, and the agent answered with `ay send` instead of in its session.
 * - a shell lane (`ay bash` …): whoever types `ay send` there is a person, and
 *   a reply route to a shell is refused by `ay send` anyway.
 *
 * Such a sender is treated like a human terminal: its text is delivered plain,
 * as user input. Mirrored by `pid_store::is_attributable_agent_cli` in Rust.
 */

/** CLIs that are interactive shells, never AI agents. */
export const SHELL_CLIS: ReadonlySet<string> = new Set([
  "bash",
  "sh",
  "zsh",
  "fish",
  "cmd",
  "powershell",
  "pwsh",
]);

/** The `cli` a recovered (unidentified) registry row carries. */
export const UNKNOWN_CLI = "unknown";

export function isAttributableAgentCli(cli: string | null | undefined): boolean {
  const name = (cli ?? "").trim();
  return name !== "" && name !== UNKNOWN_CLI && !SHELL_CLIS.has(name);
}

export function isAttributableAgent(rec: { cli?: string | null } | null | undefined): boolean {
  return Boolean(rec) && isAttributableAgentCli(rec!.cli);
}
