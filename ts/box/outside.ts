/**
 * bun runs what a bunfig.toml of the directory it is started in names, before
 * anything else. A boxed agent can write one into its clone, so whatever starts
 * bun on the host for a boxed run starts it in the root directory. The process
 * goes to where it belongs once it runs.
 */
/** Where that is. */
export const BOX_CWD = "AY_BOX_CWD";
/** The run (ts/box/fork.ts), set in every process that belongs to one. */
export const RUN_ENV = "AY_BOX_RUN";

/** Goes there, if this process was started so. A .env file can say it too: after dropTheirs. */
export async function enterBoxCwd(): Promise<void> {
  const dir = process.env[BOX_CWD];
  delete process.env[BOX_CWD];
  if (!dir || !process.env[RUN_ENV]) return;
  const { enterRun, readRecord } = await import("./fork.ts");
  const run = readRecord(process.env[RUN_ENV]);
  if (run) enterRun(run, dir);
  else process.chdir(dir);
}

/**
 * How an `ay` that belongs to `cwd` (this process's own without one) is started:
 * from outside, if this, or what has the environment `env`, is a boxed run.
 */
export function outside(
  cwd?: string,
  env: Record<string, string | undefined> = process.env,
): { cwd?: string; env: Record<string, string> } {
  if (!env[RUN_ENV]) return { cwd, env: {} };
  return { cwd: "/", env: { [BOX_CWD]: cwd ?? process.cwd() } };
}
