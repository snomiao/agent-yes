import type { AgentCliConfig } from "./index.ts";

// The table of agent CLIs, from agent-yes.config.ts (with the user's config
// files mixed in). It lives apart from ./index.ts on purpose: index.ts loads
// the PTY module (./pty.ts), and bun-pty opens its native library
// (rust_pty.dll on Windows) the moment it is imported. A process that only
// needs the names of the CLIs (`ay claude` before it hands the agent to the
// Rust runner, `ay serve`, the subcommands) must not hold that file: Windows
// does not let npm delete a loaded DLL, so an update while such a process
// runs left node_modules\.agent-yes-<hash> behind (EPERM in npm's cleanup).
// Nothing here may import ./index.ts or ./pty.ts at run time;
// ts/clisConfig.spec.ts pins that.
export const config = await import("../agent-yes.config.ts").then((mod) => mod.default || mod);
export const CLIS_CONFIG = config.clis as Record<
  keyof Awaited<typeof config>["clis"],
  AgentCliConfig
>;
