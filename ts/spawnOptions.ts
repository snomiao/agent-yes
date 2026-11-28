/** Vendor argv accepted over the spawn API. Never forward caller-supplied argv. */
export const efforts = ["low", "medium", "high", "xhigh"] as const;
export const spawnOptionNames = ["model", "advisor", "effort"] as const;

export function spawnOptionArgs(
  cli: string,
  options: {
    model?: unknown;
    advisor?: unknown;
    effort?: unknown;
    args?: unknown;
  },
) {
  if (options.args !== undefined) throw new Error("Remote spawn does not accept args");
  const argv: string[] = [];
  for (const key of spawnOptionNames) {
    const value = options[key];
    if (value === undefined) continue;
    if (
      typeof value !== "string" ||
      !value ||
      value.length > 80 ||
      value.startsWith("-") ||
      /[^A-Za-z0-9._:@/-]/.test(value)
    )
      throw new Error(`Invalid ${key} for spawn`);
    if (key === "advisor" && cli !== "claude") throw new Error("advisor requires claude");
    if (key === "effort") {
      if (!efforts.some((e) => e === value)) throw new Error("Invalid effort for spawn");
      if (!["claude", "agy"].includes(cli)) throw new Error("effort requires claude or agy");
    }
    argv.push("--" + key, value);
  }
  return argv;
}
