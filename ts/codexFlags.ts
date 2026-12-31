/**
 * Codex's boolean flags: a bare word after one is the prompt (or a subcommand
 * argument), never its value. Mirrors CODEX_BOOLEAN_FLAGS in rs/src/cli_control.rs.
 */
export const CODEX_BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  "--cloud",
  "--json",
  "--experimental-json",
  "--full-auto",
  "--oss",
  "--skip-git-repo-check",
  "--search",
  "--yolo",
  "--dangerously-bypass-approvals-and-sandbox",
  "--ephemeral",
  "--last",
  "--all",
  "--no-alt-screen",
  "--no-daemon",
  // `codex exec review`: review the working tree's uncommitted changes.
  "--uncommitted",
]);

/**
 * Index of the `exec` / `resume` subcommand in Codex's own args, past any global options in
 * front of it (`["--model", "m", "exec", "--json"]` → 2), or undefined when the first bare
 * word is not one of them (or `--` comes first). A flag takes the next bare word as its value
 * unless it is `--flag=value` or a Codex boolean. Mirrors `codex_subcommand_index` in
 * rs/src/main.rs.
 */
export function codexSubcommandIndex(args: readonly string[]): number | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") return undefined;
    if (!arg.startsWith("-") || arg === "-")
      return arg === "exec" || arg === "resume" ? i : undefined;
    if (arg.includes("=") || CODEX_BOOLEAN_FLAGS.has(arg)) continue;
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("-")) i++;
  }
  return undefined;
}

// Mirrors codex_local_tui in rs/src/main.rs. A single bare subcommand
// can also arrive as the parsed prompt.
const excluded = new Set([
  "exec",
  "e",
  "app-server",
  "exec-server",
  "remote-control",
  "login",
  "logout",
  "help",
  "review",
  "mcp",
  "plugin",
  "app",
  "completion",
  "update",
  "doctor",
  "sandbox",
  "debug",
  "queue",
  "archive",
  "delete",
  "unarchive",
  "migrate-rollouts",
  "migrate-nfs-db",
  "features",
  "apply",
  "agents",
  "--remote",
  "--remote-auth-token-env",
  "--cloud",
  "--no-daemon",
  "--help",
  "-h",
  "--version",
  "-V",
]);
export function localCodexTui(args: readonly string[], prompt?: string): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (excluded.has(arg.split("=", 1)[0]!)) return false;
  }
  return !prompt || !excluded.has(prompt);
}
