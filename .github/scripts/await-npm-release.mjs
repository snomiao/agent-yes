// Waits until the npm registry serves a published version: listed, and its
// tarball answered. docker-release.yml runs it before the image build, which
// installs that version from npm (docker/Dockerfile.release).
//
//   await-npm-release.mjs <package> <version>
//
// Why wait. npm scans a version when it is published and lists it only
// afterwards: "typically around five minutes", "up to 15 minutes or more"
// (GitHub changelog 2026-07-28, "npm publish-time malware scanning and
// dual-use metadata"). release.yml dispatches the image build right after
// `npm publish`, and for the 39 releases from 1.304.0 to 1.320.1 npm's publish
// time was 4 to 11 minutes after that dispatch.
//
// Why the tarball too. Listed is not served: for onenote-cli 0.2.1
// (2026-12-05) a build listed at 12:09:36Z still answered 404 for its tarball
// at 12:13:08Z, and `bun add` fails on that. So three things are asked, in
// this order, each only once the one before holds:
//
//   1. the version's own document (small; asked with a fresh query each time,
//      so that no cache answers for the registry);
//   2. the package's document as an install asks for it (what `bun add` and
//      `npm install` resolve the version from);
//   3. one byte of the tarball: read, not only announced. Headers that
//      promise a byte and never send it are a download that would stall.
//
// The time this may take is a budget, and the budget holds:
//
//   - the time left is looked at before every request, never only after one
//     that failed;
//   - a request gets the time that is left and no more, 15 seconds at most, so
//     one that hangs ends with the budget and cannot outlast it;
//   - an answer that comes after the deadline does not count, a good one
//     included;
//   - the pause between rounds is cut to what is left.
//
// Environment (all optional; the defaults are what the workflow uses):
//   AWAIT_NPM_SECONDS           the budget, 1800
//   AWAIT_NPM_POLL_SECONDS      pause between rounds, 10
//   AWAIT_NPM_REQUEST_SECONDS   most one request may take, 15
//   AWAIT_NPM_REGISTRY          https://registry.npmjs.org
//
// Exit code 0: served. 1: the time is up; what was missing is said. 2: the
// arguments or the environment cannot be read.

import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULTS = {
  budgetMs: 1_800_000,
  pollMs: 10_000,
  requestMs: 15_000,
  registry: "https://registry.npmjs.org",
};

/**
 * One request with a time limit. Resolves to { status, body, bytes }, or to
 * null when no answer came in time or at all. The limit covers the body as
 * well as the headers.
 *
 * - `json`: `body` is the parsed JSON, or undefined when the answer has none.
 * - `firstByte`: the body is read until its first byte has come, and `bytes`
 *   says how many came with it: 0 for an answer that ended without any. An
 *   answer whose headers came but whose first byte did not come in time, or
 *   that was cut off before it, is no answer. What follows the first chunk is
 *   not waited for.
 *
 * @param {string} url
 * @param {{ timeoutMs: number, headers?: Record<string, string>, json?: boolean, firstByte?: boolean }} options
 * @returns {Promise<{ status: number, body?: any, bytes?: number } | null>}
 */
export async function boundedRequest(url, { timeoutMs, headers, json = false, firstByte = false }) {
  if (!(timeoutMs > 0)) return null;
  try {
    const answer = await fetch(url, { headers, signal: AbortSignal.timeout(Math.ceil(timeoutMs)) });
    if (firstByte) {
      // Out of time, or cut off, before a byte came: the read rejects, and the
      // catch at the end makes that no answer.
      const reader = answer.body?.getReader();
      let bytes = 0;
      while (reader && bytes === 0) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value?.byteLength ?? 0;
      }
      try {
        await reader?.cancel();
      } catch {}
      return { status: answer.status, bytes };
    }
    if (!json) {
      try {
        await answer.body?.cancel();
      } catch {}
      return { status: answer.status };
    }
    let body;
    try {
      body = await answer.json();
    } catch (err) {
      // Out of time while the body came in: no answer. Not JSON: an answer without one.
      if (err?.name === "TimeoutError" || err?.name === "AbortError") return null;
    }
    return { status: answer.status, body };
  } catch {
    return null;
  }
}

const packagePath = (name) => name.replace("/", "%2F");

/**
 * Resolves to { ok, waitedMs, stage, listedMs, servedMs }. `stage` says how
 * far it got: "not listed", "not in the package index", "tarball not served",
 * or "served". `log` gets a line whenever the stage changes.
 *
 * @param {{
 *   name: string,
 *   version: string,
 *   registry?: string,
 *   budgetMs?: number,
 *   pollMs?: number,
 *   requestMs?: number,
 *   token?: string,
 *   log?: (line: string) => void,
 *   request?: typeof boundedRequest,
 *   now?: () => number,
 *   sleep?: (ms: number) => Promise<unknown>,
 * }} options
 * @returns {Promise<{ ok: boolean, waitedMs: number, stage: string, listedMs: number | null, servedMs: number | null }>}
 */
export async function awaitRelease({
  name,
  version,
  registry = DEFAULTS.registry,
  budgetMs = DEFAULTS.budgetMs,
  pollMs = DEFAULTS.pollMs,
  requestMs = DEFAULTS.requestMs,
  token = "",
  log = () => {},
  request = boundedRequest,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const base = String(registry).replace(/\/+$/, "");
  const started = now();
  const deadline = started + budgetMs;
  const left = () => deadline - now();
  // The time one request may take: what is left, and never more than requestMs.
  const share = () => Math.min(requestMs, left());
  const waited = () => now() - started;

  let tarball = null; // known once the version's document lists it
  let indexed = false; // the package's document has the version
  let listedMs = null;
  let stage = "not listed";
  let said = null;
  let round = 0;

  while (left() > 0) {
    round++;
    if (!tarball) {
      const url = `${base}/${packagePath(name)}/${encodeURIComponent(version)}?release-check=${encodeURIComponent(`${token}${started}-${round}`)}`;
      const answer = await request(url, { timeoutMs: share(), json: true });
      if (left() <= 0) break; // too late, whatever it said
      if (
        answer?.status === 200 &&
        answer.body?.version === version &&
        typeof answer.body?.dist?.tarball === "string"
      ) {
        tarball = answer.body.dist.tarball;
        listedMs = waited();
      }
    }
    if (tarball && !indexed) {
      stage = "not in the package index";
      const answer = await request(`${base}/${packagePath(name)}`, {
        timeoutMs: share(),
        json: true,
        headers: { accept: "application/vnd.npm.install-v1+json, application/json;q=0.8" },
      });
      if (left() <= 0) break;
      if (
        answer?.status === 200 &&
        answer.body?.versions &&
        Object.hasOwn(answer.body.versions, version)
      )
        indexed = true;
    }
    if (tarball && indexed) {
      stage = "tarball not served";
      const answer = await request(tarball, {
        timeoutMs: share(),
        headers: { range: "bytes=0-0" },
        firstByte: true,
      });
      if (left() <= 0) break;
      // 206 for the byte asked for, or 200 from a registry that knows no
      // ranges and sends the file: either way a byte has to have come.
      if (answer && (answer.status === 200 || answer.status === 206) && (answer.bytes ?? 0) > 0) {
        return { ok: true, waitedMs: waited(), stage: "served", listedMs, servedMs: waited() };
      }
    }
    if (stage !== said) {
      log(`${name}@${version}: ${stage} after ${Math.round(waited() / 1000)}s`);
      said = stage;
    }
    const pause = Math.min(pollMs, left());
    if (pause > 0) await sleep(pause);
  }
  return { ok: false, waitedMs: waited(), stage, listedMs, servedMs: null };
}

function seconds(text, fallbackMs, what) {
  if (text === undefined || text === "") return fallbackMs;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0)
    throw new Error(`${what} takes a number of seconds, not "${text}"`);
  return value * 1000;
}

// End with `code` once the event loop drains, not with an immediate
// process.exit(): on Windows that can abort node (libuv's
// `!(handle->flags & UV_HANDLE_CLOSING)` assertion in src/win/async.c) while
// fetch's sockets are still closing. The unref'd timer forces the exit only if
// something still holds the loop open a few seconds later.
function finish(code) {
  process.exitCode = code;
  setTimeout(() => process.exit(code), 3_000).unref();
}

async function main() {
  const [name, version, ...rest] = process.argv.slice(2);
  let options;
  try {
    if (!name || !version || rest.length)
      throw new Error("usage: await-npm-release.mjs <package> <version>");
    options = {
      name,
      version,
      registry: process.env.AWAIT_NPM_REGISTRY || DEFAULTS.registry,
      budgetMs: seconds(process.env.AWAIT_NPM_SECONDS, DEFAULTS.budgetMs, "AWAIT_NPM_SECONDS"),
      pollMs: seconds(
        process.env.AWAIT_NPM_POLL_SECONDS,
        DEFAULTS.pollMs,
        "AWAIT_NPM_POLL_SECONDS",
      ),
      requestMs: seconds(
        process.env.AWAIT_NPM_REQUEST_SECONDS,
        DEFAULTS.requestMs,
        "AWAIT_NPM_REQUEST_SECONDS",
      ),
      token: `${process.env.GITHUB_RUN_ID || ""}-${process.env.GITHUB_RUN_ATTEMPT || ""}-`,
    };
  } catch (err) {
    console.error(`await-npm-release: ${err.message}`);
    process.exit(2);
  }
  const result = await awaitRelease({ ...options, log: (line) => console.log(line) });
  const total = Math.round(result.waitedMs / 1000);
  if (result.ok) {
    console.log(
      `${name}@${version} is on npm after ${total}s (listed after ${Math.round(result.listedMs / 1000)}s)`,
    );
    return finish(0);
  }
  console.error(
    `${name}@${version} is not on npm after ${Math.round(options.budgetMs / 1000)}s: ${result.stage}`,
  );
  finish(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main();
