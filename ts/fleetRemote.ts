import { parseDirectRemoteSpec, parseShareUrl } from "./remotes.ts";
import { isWebrtcSpec, parseWebrtcLink, toWebrtcUrl } from "./webrtcLink.ts";

// A fleet's remote credentials stay where the user put them: in the fleet
// file, the environment, or the saved remotes. The registry records a role's
// host as written (a `hosts:` key, a saved alias, or a `${NAME}` template) and
// the fleet file it came from, and finds the destination by re-reading that
// file. A stdin start is saved as written, so it may not carry a credential.

export const alias = /^[\w.-]+(?::[\w.-]+)?$/;
const envNames = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export function expandEnv(value: string): string {
  return value.replace(envNames, (_, key: string) => {
    if (process.env[key] === undefined) throw new Error(`Missing environment variable ${key}`);
    return process.env[key]!;
  });
}

export function hostLabel(spec: string): string {
  if (alias.test(spec)) return spec;
  const room = parseWebrtcLink(spec);
  if (room) return `room:${room.room}`;
  const shared = parseShareUrl(spec);
  if (shared) return new URL(shared.url).host;
  const direct = parseDirectRemoteSpec(spec);
  if (direct && !direct.keyword) return new URL(direct.baseUrl).host;
  throw new Error("Expected a host alias, share link, or room member");
}

/**
 * A host as written that can't hold a credential: a `hosts:` key or saved
 * alias, possibly built from `${NAME}` references (`${FLEET_REMOTE}`,
 * `team-room:${MEMBER}`). A link with its own secret is not one, even when
 * part of it comes from a variable.
 */
export function isHostRef(value: string) {
  return alias.test(value.replace(envNames, "x"));
}

// Stands in for a `${NAME}` while checking for credentials, so a secret that
// comes from the environment isn't mistaken for one written literally.
const fromEnv = "AYFLEETENV";
// A link in text that can carry a credential: an http(s) or room URL, or a
// standalone token@host:port (not the user@host:port inside another URL, such
// as an ssh:// workspace source).
const linkInText =
  /(?:https?|webrtc):\/\/[^\s"'`<>]+|(?<![^\s"'`<>(])[^\s"'`<>@/:]+@[^\s"'`<>@/:]+:\d+(?::[\w.-]+)?/gi;

/**
 * The credentials a link carries: its token, or a room's view and join secrets.
 * In running text, an https URL whose fragment merely contains a colon parses
 * as a positional room link too; count it only when its token looks like one.
 */
function secretsOf(link: string, inText: boolean): string[] {
  if (isWebrtcSpec(link)) {
    const internal = toWebrtcUrl(link, { join: true }) ?? "";
    const parts = /^webrtc:\/\/[^:]*:([^@]*)@/.exec(internal)?.[1]?.split(":") ?? [];
    // An https room link always has a fragment.
    const positional = /^https?:/i.test(link) && !/^\??[A-Za-z_]+=/.test(link.split("#")[1]!);
    const looksSecret = parts.some((part) => /^[ej]\d+\./.test(part) || part.length >= 16);
    return inText && positional && !looksSecret ? [] : parts;
  }
  const token = parseShareUrl(link)?.token ?? parseDirectRemoteSpec(link)?.token;
  return token ? [token] : [];
}

/** The credentials written literally in `text`: in a recognised link, and not from a `${NAME}`. */
export function literalSecrets(text: string): string[] {
  const probe = text.replace(envNames, fromEnv);
  const found = (probe.match(linkInText) ?? []).flatMap((link) => secretsOf(link, true));
  // A whole value can be a bare host spec such as token@host:port.
  if (!/\s/.test(probe)) found.push(...secretsOf(probe, false));
  return [
    ...new Set(
      found
        // A masked credential (`***`) is no longer one.
        .filter((secret) => secret && !secret.includes(fromEnv) && !/^\*+$/.test(secret)),
    ),
  ];
}

/** Every string in a parsed YAML document. */
export function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (!value || typeof value !== "object") return [];
  return Object.values(value).flatMap(strings);
}

/** `value` with every string's occurrences of `secrets` masked. Keys are left as they are. */
export function maskSecrets<T>(value: T, secrets: string[], mask = "***"): T {
  if (typeof value === "string")
    return secrets
      .filter(Boolean)
      .reduce((text, secret) => text.split(secret).join(mask), value as string) as T;
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => maskSecrets(v, secrets, mask)) as T;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, maskSecrets(v, secrets, mask)]),
  ) as T;
}
