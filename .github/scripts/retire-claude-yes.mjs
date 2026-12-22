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
function tail(text, lines = 25) {
  return String(text ?? "")
    .split("\n")
    .filter((line) => line.trim() && !line.includes('Unknown user config "always-auth"'))
    .slice(-lines)
    .join("\n");
}
function npm(args, { timeoutMs } = {}) {
  const view = args[0] === "view";
  try {
    return execFileSync(
      "npm",
      [
        ...args,
        `--registry=${REGISTRY}`,
        ...(view ? [`--fetch-timeout=${Math.ceil(timeoutMs)}`, "--fetch-retries=0"] : []),
      ],
      {
        encoding: "utf8",
        timeout: Math.ceil(timeoutMs),
        // npm's own error lines come last; keep them instead of letting them
        // drown in (or be cut off from) progress output.
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 64 * 1024 * 1024,
      },
    );
  } catch (error) {
    const detail = tail(error.stderr) || tail(error.stdout) || String(error.message);
    const reason = error.signal ? ` (killed by ${error.signal})` : "";
    throw Object.assign(new Error(`npm ${args[0]} failed${reason}:\n${detail}`), {
      stdout: error.stdout,
      stderr: error.stderr,
    });
  }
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

/**
 * The first agent-yes version whose build is the claude-yes compatibility
 * release (#672: migration notice, no legacy auto-update loop). Any stable
 * claude-yes at or above it means the one final release has been published.
 */
export const COMPAT_SINCE = "1.321.0";
/** Versions per `npm deprecate` call; every call rewrites the whole packument. */
export const BATCH = 100;
/**
 * Deprecate failures a retry cannot fix. E404 on the deprecate PUT is npm's
 * answer to a token that cannot write claude-yes (the package exists: it was
 * just read), so it is the same missing credential as E401/E403.
 */
const PERMANENT = /\b(E401|E403|E404|ENEEDAUTH|EOTP)\b/;

/** claude-yes as the registry has it: latest, and each version's deprecation. */
export async function readLegacy({
  fetch: get = (url, options) => globalThis.fetch(url, options),
  requestMs = 30_000,
} = {}) {
  const response = await get(`${REGISTRY}/claude-yes?retirement-state=${Date.now()}`, {
    signal: AbortSignal.timeout(requestMs),
    headers: { accept: "application/vnd.npm.install-v1+json" },
  });
  if (response.status !== 200) throw new Error(`claude-yes registry read: HTTP ${response.status}`);
  const body = await response.json();
  const latest = body?.["dist-tags"]?.latest;
  if (!stable(latest) || typeof body.versions !== "object" || !body.versions)
    throw new Error("Unexpected legacy registry response");
  const versions = new Map();
  for (const [version, manifest] of Object.entries(body.versions)) {
    const deprecated = manifest?.deprecated;
    if (deprecated != null && typeof deprecated !== "string")
      throw new Error("Unexpected legacy registry response");
    versions.set(version, deprecated || "");
  }
  return { latest, versions };
}

export async function retireClaudeYes({
  root = process.cwd(),
  run = npm,
  read = readLegacy,
  verifyCanonical = waitForCanonical,
  log = console.log,
  budgetMs = 1_800_000,
  batch = BATCH,
  attempts = 4,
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
  async function pause(ms) {
    const wait = Math.min(ms, left());
    if (wait > 0) await sleep(wait);
  }
  async function state() {
    for (let attempt = 1; ; attempt++) {
      if (left() <= 0)
        throw new Error("Legacy retirement budget exhausted; refusing further writes");
      try {
        return await read();
      } catch (error) {
        if (attempt >= 3 || /Unexpected legacy/.test(String(error?.message))) throw error;
        await pause(2_000 * attempt);
      }
    }
  }
  const compat = (s) => [...s.versions.keys()].filter((v) => stable(v) && !newer(COMPAT_SINCE, v));
  const pending = (s) => [...s.versions].filter(([, d]) => !d).map(([v]) => v);

  let s = await state();
  if (compat(s).length && !pending(s).length) {
    log("Legacy retirement already completed; no further write");
    return;
  }
  // Every legacy write, publication or deprecation, waits for the replacement.
  await verifyCanonical(pkg.version, { budgetMs: Math.max(0, left()) });
  s = await state(); // readiness can take minutes

  // One final compatibility release, ever: not one per agent-yes release.
  if (!compat(s).length) {
    if ([...s.versions.keys()].some((v) => stable(v) && newer(v, pkg.version)))
      throw new Error(
        "A newer claude-yes exists without a compatibility release; refusing to publish",
      );
    if (!s.versions.has(pkg.version)) {
      try {
        writeFileSync(manifest, `${JSON.stringify({ ...pkg, name: "claude-yes" }, null, 2)}\n`);
        command(["publish", "--access", "public"]);
        log(`Published the compatibility release claude-yes@${pkg.version}`);
      } finally {
        writeFileSync(manifest, original);
      }
    }
    // Public metadata can lag a successful publish: deprecate it too, once visible.
    for (;;) {
      s = await state();
      if (s.versions.has(pkg.version)) break;
      await pause(10_000);
    }
  } else log(`Compatibility release present (${compat(s).at(-1)}); not publishing claude-yes`);

  // Deprecate what is not yet deprecated, a batch per call, rereading the
  // registry between calls so a call that failed after writing is not repeated.
  // A batch npm accepted is not sent again while the registry read lags.
  const accepted = new Set();
  const todoOf = (s) => pending(s).filter((v) => !accepted.has(v));
  let failures = 0;
  for (let todo = todoOf(s); todo.length; todo = todoOf(s)) {
    const chunk = todo.slice(0, batch);
    try {
      command(["deprecate", `claude-yes@${chunk.join(" || ")}`, DEPRECATION, "--loglevel=warn"]);
      log(
        `Deprecated ${chunk.length} claude-yes versions (${chunk[0]} .. ${chunk.at(-1)}); ${todo.length - chunk.length} left`,
      );
      for (const v of chunk) accepted.add(v);
      failures = 0;
    } catch (error) {
      if (PERMANENT.test(String(error.message)) || ++failures >= attempts) {
        const hint = PERMANENT.test(String(error.message))
          ? "\nnpm deprecate needs a token with write access to claude-yes (NPM_TOKEN); trusted publishing covers publish only."
          : "";
        throw new Error(`${error.message}${hint}`);
      }
      log(
        `npm deprecate failed (attempt ${failures} of ${attempts}); rereading the registry and retrying`,
      );
      await pause(5_000 * 3 ** (failures - 1));
    }
    s = await state();
  }
  log("Every claude-yes version is deprecated");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await retireClaudeYes();
  } catch (error) {
    const message = String(error?.message ?? error);
    console.error(message);
    // A visible annotation; the step continues so the release itself (Docker) is not held.
    console.log(
      `::warning title=claude-yes retirement failed::${message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`,
    );
    process.exitCode = 1;
  }
}
