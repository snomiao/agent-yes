// Requests as the user's own shell would send them.
//
// bun takes a proxy from the .env files of the current directory too, and that
// proxy then reads the tokens in the user's requests; and it lets such a file
// switch the certificate check off. Most versions read both once, at start, so
// that taking the variables away later does not help. Every request and every
// WebSocket goes through here instead (ts/ownSources.spec.ts). (A file's
// NO_PROXY counts: it only sends a request straight to its server.)

import { exportIt, ownValue } from "./ownEnv.ts";

const PROXY = /^(https?|all)_proxy$/i;
const NO_CHECK = "NODE_TLS_REJECT_UNAUTHORIZED";
/** From 1.4.3 on `proxy: false` means none. An older bun takes the variables' then; node never does. */
const knowsNone = () => typeof Bun === "undefined" || Bun.semver.order(Bun.version, "1.4.3") >= 0;

/** The proxy and certificate settings that a project's file set. */
const theirs = () =>
  Object.keys(process.env).filter(
    (name) => (PROXY.test(name) || name === NO_CHECK) && ownValue(name) === undefined,
  );

/** The user's own proxy for `url`, if any. */
function ownProxy({ protocol, hostname }: URL): string | undefined {
  const own = (name: string) => ownValue(name) || ownValue(name.toUpperCase());
  const without = (own("no_proxy") || "").split(",").map((host) => host.trim().replace(/^\./, ""));
  const direct = without.some(
    (host) => host === "*" || (host && `.${hostname}`.endsWith(`.${host}`)),
  );
  return direct ? undefined : own(`${protocol.slice(0, -1)}_proxy`);
}

/** Whether bun asks `target` through a project's proxy, whatever it is told. */
const goesThrough = (target: URL) =>
  target.protocol === "https:" && !ownProxy(target) && !knowsNone();

/** What bun has to be told for a request to `url`. (node takes nothing from a .env file.) */
function options(url: string | URL): object {
  const foreign = theirs();
  if (typeof Bun === "undefined" || !foreign.length) return {};
  const tls = { rejectUnauthorized: true };
  const strict = foreign.includes(NO_CHECK) ? { tls } : {};
  if (!foreign.some((name) => PROXY.test(name))) return strict;
  const target = new URL(url);
  // Theirs then learns the host's name and no more: the certificate is checked,
  // also where the user has switched that off.
  if (goesThrough(target)) return { tls };
  // Without TLS a server will do as its own proxy, for an older bun.
  return { proxy: ownProxy(target) || (knowsNone() ? false : target.origin), ...strict };
}

export async function ownFetch(url: string | URL, init?: RequestInit): Promise<Response> {
  const more = options(url);
  try {
    return await fetch(
      url,
      Object.keys(more).length ? ({ ...init, ...more } as RequestInit) : init,
    );
  } catch (error) {
    const names = theirs().filter((name) => name !== NO_CHECK);
    if (names.length)
      try {
        (error as Error).message += goesThrough(new URL(url))
          ? ` (${names.join(", ")} of a .env file here is used by bun before 1.4.3)`
          : ` (${names.join(", ")} of a .env file here is not used: ${exportIt(names)})`;
      } catch {
        /* not every error's text can be changed */
      }
    throw error;
  }
}

/** A WebSocket follows no proxy variable, but it goes without the check. */
export function ownSocket(url: string, protocols?: string[]): WebSocket {
  if (typeof Bun === "undefined" || !theirs().includes(NO_CHECK))
    return new WebSocket(url, protocols);
  return new WebSocket(url, { protocols, tls: { rejectUnauthorized: true } } as never);
}
