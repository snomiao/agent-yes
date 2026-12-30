import { spawn } from "node:child_process";
import path from "node:path";
import yargs from "yargs";
import { collectUsage, ingestUsage, PROVIDERS, type UsageProvider } from "./usageStore.ts";
import {
  DEFAULT_PACE,
  publishUsagePace,
  readPacePolicy,
  setPacePolicy,
  usageProvider,
  waitForUsagePace,
} from "./usagePace.ts";
import { outside } from "./box/outside.ts";
import { selfEnv } from "./ownEnv.ts";

export function startUsageMonitor(cwd: string, cli: string, parent = process.pid): void {
  if (!usageProvider(cli)) return;
  // Prefer native Rust `agent-yes usage watch` when available; fall back to JS
  // only when invoked explicitly with pacing enabled.
  void (async () => {
    let bin: string | undefined;
    try {
      const { getRustBinary } = await import("./rustBinary.ts");
      bin = await getRustBinary();
    } catch {}
    const watchArgs = ["usage", "watch", "--parent", String(parent), "--cwd", cwd, "--quiet"];
    const [cmd, args] = bin
      ? [bin, watchArgs]
      : process.argv[1]
        ? [process.execPath, [path.resolve(process.argv[1]), ...watchArgs]]
        : [null, []];
    if (!cmd) return;
    const start = outside(cwd);
    const child = spawn(cmd, args, {
      cwd: start.cwd,
      env: { ...selfEnv(), ...start.env },
      stdio: "ignore",
      detached: true,
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
  })();
}
export async function prepareUsage(cwd: string, cli: string): Promise<void> {
  if (!usageProvider(cli)) return;
  const policy = await readPacePolicy(cwd).catch(() => DEFAULT_PACE);
  if (policy.mode === "off") return;
  startUsageMonitor(cwd, cli);
  await collectUsage(cwd);
  await publishUsagePace(cwd);
  await waitForUsagePace(cwd, cli);
}
export async function cmdUsage(args: string[]): Promise<number> {
  const parsed = await yargs(args)
    .exitProcess(false)
    .strictOptions()
    .help()
    .version(false)
    .usage(
      "Usage: ay usage [show|watch|ingest <provider>|pace <adaptive|manual|off>|wait <provider>] [options]\nPassive workspace usage cache and admission pacing; never changes in-flight generation.",
    )
    .option("cwd", { type: "string", default: process.cwd() })
    .option("json", { type: "boolean", default: false })
    .option("quiet", { type: "boolean", default: false, hidden: true })
    .option("parent", { type: "number", hidden: true })
    .option("min-interval-ms", { type: "number" })
    .option("stale-ms", { type: "number" })
    .parseAsync();
  if (parsed.help) return 0;
  const cwd = path.resolve(parsed.cwd),
    verb = String(parsed._[0] ?? "show");
  const provider = String(parsed._[1] ?? "") as UsageProvider;
  if (verb === "pace") {
    if (!parsed._[1]) {
      console.log(JSON.stringify(await readPacePolicy(cwd), null, 2));
      return 0;
    }
    const current = await readPacePolicy(cwd);
    await setPacePolicy(cwd, {
      mode: provider as any,
      minIntervalMs: parsed.minIntervalMs ?? current.minIntervalMs,
      staleMs: parsed.staleMs ?? current.staleMs,
    });
    await publishUsagePace(cwd);
    console.log(JSON.stringify(await readPacePolicy(cwd), null, 2));
    return 0;
  }
  if (verb === "ingest" || verb === "wait") {
    if (!PROVIDERS.includes(provider)) throw new Error("Provider must be claude, codex, or gemini");
    if (verb === "wait") {
      const policy = await readPacePolicy(cwd);
      if (policy.mode === "off") return 0;
      await collectUsage(cwd);
      await publishUsagePace(cwd);
      await waitForUsagePace(cwd, provider);
      return 0;
    }
    let input = "";
    for await (const chunk of process.stdin) {
      input += chunk.toString();
      if (input.length > 1_048_576) throw new Error("Usage input exceeds 1 MiB");
    }
    const result = await ingestUsage(cwd, provider, JSON.parse(input));
    await publishUsagePace(cwd);
    if (!parsed.quiet) console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  if (!["show", "watch"].includes(verb)) throw new Error(`Unknown usage action: ${verb}`);
  if (parsed.parent !== undefined && (!Number.isSafeInteger(parsed.parent) || parsed.parent <= 0))
    throw new Error("Invalid monitor parent PID");
  const alive = () => {
    if (!parsed.parent) return true;
    try {
      process.kill(parsed.parent, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  for (;;) {
    const snapshots = await collectUsage(cwd);
    await publishUsagePace(cwd);
    if (!parsed.quiet) {
      if (parsed.json) console.log(JSON.stringify(snapshots, null, 2));
      else if (!snapshots.length) console.log("No usage observations for this workspace yet.");
      else {
        const policy = await readPacePolicy(cwd);
        for (const s of snapshots)
          console.log(
            `${s.provider} ${s.sessionId}: tokens=${s.tokens?.total ?? "unknown"}${s.partial ? " (partial)" : ""}; quota=${s.quotas.length ? s.quotas.map((q) => `${q.name} ${q.usedPercent.toFixed(1)}% used${Date.now() - q.observedAt > policy.staleMs ? " (stale)" : ""}`).join(", ") : "unknown"}; observed=${new Date(s.observedAt).toISOString()}`,
          );
      }
    }
    if (verb !== "watch" || !alive()) return 0;
    for (let i = 0; i < 30; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      if (!alive()) {
        await collectUsage(cwd);
        return 0;
      }
    }
  }
}
