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
