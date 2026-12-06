// Stable release retirement is serialized by release.yml (cancel-in-progress: false).
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const REGISTRY = "https://registry.npmjs.org";
export const DEPRECATION =
  "Use agent-yes instead: uninstall claude-yes, install agent-yes with the same package manager, then run ay claude. Other legacy *-yes commands migrate to ay <harness>.";
const stable = (version) => typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version);
function newer(a, b) {
  const aa = a.split(".").map(BigInt),
    bb = b.split(".").map(BigInt);
  for (let i = 0; i < 3; i++) if (aa[i] !== bb[i]) return aa[i] > bb[i];
  return false;
}
function npm(args, { timeoutMs } = {}) {
  const view = args[0] === "view";
  return execFileSync(
    "npm",
    [
      ...args,
      `--registry=${REGISTRY}`,
      ...(view ? [`--fetch-timeout=${Math.ceil(timeoutMs)}`, "--fetch-retries=0"] : []),
    ],
    { encoding: "utf8", timeout: Math.ceil(timeoutMs) },
  );
}

/** Require the exact replacement to be resolvable and to serve a tarball byte. */
export async function waitForCanonical(
  version,
  {
    budgetMs = 1_800_000,
    requestMs = 10_000,
    pollMs = 10_000,
    fetch: get = (url, options) => globalThis.fetch(url, options),
    now = () => performance.now(),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {},
) {
  const deadline = now() + budgetMs;
  const left = () => deadline - now();
  async function request(url, json) {
    if (left() <= 0) return null;
    try {
      const response = await get(url, {
        signal: AbortSignal.timeout(Math.ceil(Math.min(requestMs, left()))),
        headers: json
          ? { accept: "application/vnd.npm.install-v1+json, application/json" }
          : { range: "bytes=0-0" },
      });
      if (json) return { status: response.status, body: await response.json() };
      const reader = response.body?.getReader();
      let bytes = 0;
      try {
        while (reader && !bytes) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes = chunk.value?.byteLength ?? 0;
        }
      } finally {
        try {
          await reader?.cancel();
        } catch {}
      }
      return { status: response.status, bytes };
    } catch {
      return null;
    }
  }
  while (left() > 0) {
    const document = await request(
      `${REGISTRY}/agent-yes/${encodeURIComponent(version)}?retirement-check=${Date.now()}`,
      true,
    );
    if (left() <= 0) break;
    if (
      document?.status === 200 &&
      document.body?.version === version &&
      typeof document.body?.dist?.tarball === "string"
    ) {
      const index = await request(`${REGISTRY}/agent-yes`, true);
      if (left() <= 0) break;
      if (index?.status === 200 && Object.hasOwn(index.body?.versions ?? {}, version)) {
        const tarball = await request(document.body.dist.tarball, false);
        if (left() <= 0) break;
        if ((tarball?.status === 200 || tarball?.status === 206) && tarball.bytes > 0) return;
      }
    }
    const pause = Math.min(pollMs, left());
    if (pause > 0) await sleep(pause);
  }
  throw new Error(`agent-yes@${version} is not confirmed available; refusing legacy retirement`);
}

export async function retireClaudeYes({
  root = process.cwd(),
  run = npm,
  verifyCanonical = waitForCanonical,
  log = console.log,
  budgetMs = 1_800_000,
  now = () => performance.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const manifest = path.join(root, "package.json");
  const original = readFileSync(manifest, "utf8");
  const pkg = JSON.parse(original);
  if (pkg.name !== "agent-yes" || !stable(pkg.version))
    throw new Error("Retirement requires a stable agent-yes release checkout");
  const deadline = now() + budgetMs;
  const left = () => deadline - now();
  function command(args) {
    if (left() <= 0) throw new Error("Legacy retirement budget exhausted; refusing further writes");
    return run(args, { timeoutMs: Math.min(left(), args[0] === "view" ? 10_000 : left()) });
  }
  function latest() {
    const value = JSON.parse(command(["view", "claude-yes@latest", "--json"]));
    if (
      !stable(value?.version) ||
      (value.deprecated != null && typeof value.deprecated !== "string")
    )
      throw new Error("Unexpected legacy registry response");
    return value;
  }
  function done(value) {
    if (value.deprecated || newer(value.version, pkg.version)) {
      log("Legacy retirement already completed or superseded; no further write");
      return true;
    }
    return false;
  }
  if (done(latest())) return;
  await verifyCanonical(pkg.version, { budgetMs: Math.max(0, left()) });
  if (done(latest())) return; // readiness can take minutes
  let published;
  try {
    published = JSON.parse(command(["view", `claude-yes@${pkg.version}`, "version", "--json"]));
    if (published !== pkg.version) throw new Error("Unexpected legacy version response");
  } catch (error) {
    let code;
    try {
      code = JSON.parse(String(error.stdout)).error?.code;
    } catch {}
    if (code !== "E404") throw error;
  }
  if (done(latest())) return; // defensive recheck, including retry/interleaving controls
  if (!published) {
    try {
      writeFileSync(manifest, `${JSON.stringify({ ...pkg, name: "claude-yes" }, null, 2)}\n`);
      log(command(["publish", "--access", "public"]));
    } finally {
      writeFileSync(manifest, original);
    }
  }
  // Public metadata can lag a successful publish. Wait within the same total
  // budget; never mistake that lag for permission to retire a different latest.
  for (;;) {
    const after = latest();
    if (done(after)) return;
    if (after.version === pkg.version) break;
    const pause = Math.min(10_000, left());
    if (pause > 0) await sleep(pause);
  }
  log(command(["deprecate", "claude-yes@*", DEPRECATION]));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await retireClaudeYes();
