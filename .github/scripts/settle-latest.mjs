// Settles agent-yes's dist-tag latest on the newest stable version npm lists
// (release.yml, job settle-latest). Two stable pipelines can publish at the
// same time, and publish-packed.sh's --guard-latest is a check before an act:
// an older pipeline that passed its check before a newer one published can
// still publish with `--tag latest` after it, taking latest back. This job
// moves it up again. It never moves latest down: the read it decides on can be
// stale, so latest is read again, uncached, directly before the write, and the
// write happens only while latest is still strictly older than the newest
// stable version.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const REGISTRY = "https://registry.npmjs.org";
const stable = (version) => typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version);
function newer(a, b) {
  const aa = a.split(".").map(BigInt),
    bb = b.split(".").map(BigInt);
  for (let i = 0; i < 3; i++) if (aa[i] !== bb[i]) return aa[i] > bb[i];
  return false;
}

/** The newest stable version of a list, or undefined. */
export function newestStable(versions) {
  let best;
  for (const v of versions) if (stable(v) && (!best || newer(v, best))) best = v;
  return best;
}

let reads = 0;

/** agent-yes as the registry has it now: latest and every listed version. */
export async function readPackument({
  fetch: get = (url, options) => globalThis.fetch(url, options),
  requestMs = 30_000,
} = {}) {
  // The query keeps a cached copy from answering, and is new on every read.
  const response = await get(`${REGISTRY}/agent-yes?settle-latest=${Date.now()}-${++reads}`, {
    signal: AbortSignal.timeout(requestMs),
    cache: "no-store",
    headers: { accept: "application/vnd.npm.install-v1+json" },
  });
  if (response.status !== 200) throw new Error(`agent-yes registry read: HTTP ${response.status}`);
  const body = await response.json();
  const latest = body?.["dist-tags"]?.latest;
  if (!stable(latest) || typeof body.versions !== "object" || !body.versions)
    throw new Error("Unexpected agent-yes registry response");
  return { latest, versions: Object.keys(body.versions) };
}

function npm(args) {
  return execFileSync("npm", [...args, `--registry=${REGISTRY}`], {
    encoding: "utf8",
    timeout: 120_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** dist-tags.latest as the registry has it now, read again (uncached). */
export async function readLatest(options) {
  return (await readPackument(options)).latest;
}

export async function settleLatest({
  read = readPackument,
  reread = readLatest,
  run = npm,
  log = console.log,
} = {}) {
  const { latest, versions } = await read();
  // latest itself counts: a read whose version list lags behind its latest
  // never takes latest below it.
  const newest = newestStable([...versions, latest]);
  if (!newer(newest, latest)) {
    log(`latest is agent-yes@${latest}, the newest stable version: nothing to settle`);
    return { moved: false, latest };
  }
  // Directly before the write: latest as it is now. Another settle-latest or a
  // newer publish may have moved it since the read above, and the write must
  // never take it down. (A rollback by hand is protected by HOLD_PROD and the
  // runs in flight being waited for, docs/front-door.md, not by this read.)
  const current = await reread();
  if (!stable(current))
    throw new Error(`Unexpected agent-yes latest on the second read: ${current}`);
  const target = newestStable([newest, current]);
  if (!newer(target, current)) {
    log(
      `latest is now agent-yes@${current}, not older than agent-yes@${newest}: nothing to settle`,
    );
    return { moved: false, latest: current };
  }
  log(`latest is agent-yes@${current}, older than agent-yes@${target}: moving latest up`);
  try {
    run(["dist-tag", "add", `agent-yes@${target}`, "latest"]);
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error).trim();
    throw new Error(
      `npm dist-tag add agent-yes@${target} latest failed:\n${detail}\n` +
        "Moving a dist-tag needs NPM_TOKEN with write access to agent-yes (trusted publishing covers publish only). " +
        `By hand: npm dist-tag add agent-yes@${target} latest`,
    );
  }
  log(`latest is agent-yes@${target}`);
  return { moved: true, latest: target };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await settleLatest();
  } catch (error) {
    const message = String(error?.message ?? error);
    console.error(message);
    console.log(
      `::error title=agent-yes latest is not settled::${message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`,
    );
    process.exitCode = 1;
  }
}
