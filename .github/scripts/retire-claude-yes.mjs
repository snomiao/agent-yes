// Publish one final compatibility release, then retire the legacy package.
// Called only after a stable agent-yes release; never on the beta channel.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const REGISTRY = "--registry=https://registry.npmjs.org";
export const DEPRECATION =
  "Use agent-yes instead: uninstall claude-yes, install agent-yes with the same package manager, then run ay claude. Other legacy *-yes commands migrate to ay <harness>.";

export function retireClaudeYes({
  root = process.cwd(),
  run = (args) => execFileSync("npm", [...args, REGISTRY], { encoding: "utf8" }),
  log = console.log,
} = {}) {
  const manifest = path.join(root, "package.json");
  const original = readFileSync(manifest, "utf8");
  const pkg = JSON.parse(original);
  if (pkg.name !== "agent-yes" || !/^\d+\.\d+\.\d+$/.test(pkg.version))
    throw new Error("Retirement requires a stable agent-yes release checkout");

  const response = run(["view", "claude-yes@latest", "deprecated", "--json"]).trim();
  const deprecated = response ? JSON.parse(response) : null;
  if (deprecated !== null && typeof deprecated !== "string")
    throw new Error("Unexpected legacy deprecation response");
  if (deprecated) {
    log("claude-yes is already deprecated; no further legacy release");
    return;
  }

  // A retry after publishing but before deprecation must not republish a version.
  let published;
  try {
    published = JSON.parse(run(["view", `claude-yes@${pkg.version}`, "version", "--json"]));
    if (published !== pkg.version) throw new Error("Unexpected legacy version response");
  } catch (error) {
    let code;
    try {
      code = JSON.parse(String(error.stdout)).error?.code;
    } catch {}
    if (code !== "E404") throw error;
  }
  if (!published) {
    try {
      writeFileSync(manifest, `${JSON.stringify({ ...pkg, name: "claude-yes" }, null, 2)}\n`);
      log(run(["publish", "--access", "public"]));
    } finally {
      writeFileSync(manifest, original);
    }
  }
  // Includes older versions and beta installs: npm retains their contents,
  // but shows the migration notice on installation.
  log(run(["deprecate", "claude-yes@*", DEPRECATION]));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) retireClaudeYes();
