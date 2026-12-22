import { nodeToMd } from "./selection";
import { trustedScript } from "./tt";

export type RunResult = { ok: boolean; value?: unknown; error?: string; logs: string[] };

const MAX = 100_000;

/** JSON-safe copy of an eval result: DOM nodes → outerHTML, cycles cut, size capped. */
export function toJsonSafe(v: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (v === undefined) return null;
  if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean")
    return v;
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "function") return `[function ${(v as Function).name || "anonymous"}]`;
  if (typeof v === "symbol") return v.toString();
  if (v instanceof Error)
    return { error: v.message, stack: v.stack?.split("\n").slice(0, 5).join("\n") };
  if (typeof Node !== "undefined" && v instanceof Node) {
    const h = v instanceof Element ? v.outerHTML : (v.textContent ?? "");
    return h.length > 4000 ? `${h.slice(0, 4000)}… (${h.length} chars)` : h;
  }
  if (typeof v !== "object") return String(v);
  if (seen.has(v as object)) return "[circular]";
  seen.add(v as object);
  if (depth > 6) return "[depth]";
  if (
    Array.isArray(v) ||
    (typeof NodeList !== "undefined" && v instanceof NodeList) ||
    (typeof HTMLCollection !== "undefined" && v instanceof HTMLCollection)
  )
    return Array.from(v as ArrayLike<unknown>)
      .slice(0, 500)
      .map((x) => toJsonSafe(x, depth + 1, seen));
  if (v instanceof Map)
    return Object.fromEntries(
      [...v].slice(0, 500).map(([k, x]) => [String(k), toJsonSafe(x, depth + 1, seen)]),
    );
  if (v instanceof Set) return [...v].slice(0, 500).map((x) => toJsonSafe(x, depth + 1, seen));
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v as object).slice(0, 500))
    out[k] = toJsonSafe((v as any)[k], depth + 1, seen);
  return out;
}

function fmt(a: unknown) {
  return typeof a === "string" ? a : JSON.stringify(toJsonSafe(a));
}

type Compiled = (...x: unknown[]) => Promise<unknown>;

/**
 * Compile `code` as an expression if it is one, else as an async function body.
 * Through eval, not the AsyncFunction constructor: on Trusted Types pages Chrome
 * accepts a TrustedScript in eval but still refuses one in the constructor.
 */
function compile(code: string, names: string[]): Compiled {
  const fn = (body: string) =>
    (0, eval)(trustedScript(`(async function (${names.join(", ")}) {\n${body}\n})`)) as Compiled;
  try {
    return fn(`return (${code}\n);`);
  } catch {
    return fn(code);
  }
}

export async function runJob(code: string, timeoutMs: number): Promise<RunResult> {
  const logs: string[] = [];
  const helpers = {
    $: (s: string, r: ParentNode = document) => r.querySelector(s),
    $$: (s: string, r: ParentNode = document) => Array.from(r.querySelectorAll(s)),
    sleep: (ms: number) => new Promise((res) => setTimeout(res, ms)),
    waitFor: async (s: string, ms = 10_000) => {
      const t0 = Date.now();
      for (;;) {
        const el = document.querySelector(s);
        if (el) return el;
        if (Date.now() - t0 > ms) throw new Error(`waitFor(${s}) timed out`);
        await new Promise((res) => setTimeout(res, 100));
      }
    },
    md: (el: Node | string) => nodeToMd(typeof el === "string" ? document.querySelector(el)! : el),
    log: (...a: unknown[]) => void logs.push(a.map(fmt).join(" ")),
  };
  const names = Object.keys(helpers);
  try {
    const fn = compile(code, names);
    const value = await Promise.race([
      fn(...Object.values(helpers)),
      new Promise((_, rej) =>
        setTimeout(() => rej(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs),
      ),
    ]);
    let safe = toJsonSafe(value);
    const s = JSON.stringify(safe) ?? "null";
    if (s.length > MAX) safe = `${s.slice(0, MAX)}… (truncated, ${s.length} chars)`;
    return { ok: true, value: safe, logs };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? `${e.name}: ${e.message}` : String(e), logs };
  }
}
