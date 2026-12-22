/**
 * Codex's boolean flags: a bare word after one is the prompt (or a subcommand
 * argument), never its value. Mirrors CODEX_BOOLEAN_FLAGS in rs/src/cli_control.rs.
 */
export const CODEX_BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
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
]);
