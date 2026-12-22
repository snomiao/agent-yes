// Trusted Types. Pages such as gemini.google.com send
// `require-trusted-types-for 'script'`, and the manager runs userscripts under
// the page's enforcement: a plain string into innerHTML, eval or Function throws.
// Every such sink goes through this one policy. A page that also limits policy
// names (a `trusted-types` directive without "ay-ext") refuses it, and the sinks
// throw as they would without it.

type Policy = { createHTML(s: string): unknown; createScript(s: string): unknown };

let policy: Policy | null | undefined;

function get(): Policy | null {
  if (policy !== undefined) return policy;
  try {
    policy =
      (globalThis as any).trustedTypes?.createPolicy?.("ay-ext", {
        createHTML: (s: string) => s,
        createScript: (s: string) => s,
      }) ?? null;
  } catch {
    policy = null;
  }
  return policy ?? null;
}

/** For innerHTML. Typed as string so it assigns without casts. */
export const trustedHTML = (s: string): string => (get()?.createHTML(s) ?? s) as string;
/** For eval / Function source. */
export const trustedScript = (s: string): string => (get()?.createScript(s) ?? s) as string;
