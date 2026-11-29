import {
  parseDirectRemoteSpec,
  parseShareUrl,
  readRemotes,
  readRemotesSync,
  writeRemoteAlias,
  type RemoteConfig,
} from "./remotes.ts";
import { hasJoinSecret, isWebrtcSpec, parseWebrtcLink, toWebrtcUrl } from "./webrtcLink.ts";

// A fleet names a remote host by a reference that never carries a credential:
//   - a saved remote alias such as `team-room:host-b`, as written;
//   - a `${NAME}` template that is alias-shaped once its variables are filled
//     in (`${FLEET_REMOTE}`, `team-room:${MEMBER}`), expanded where it is used;
//   - for a link that embeds its own secret (a share link, `token@host:port`,
//     or a room link), the alias of the private remotes.yaml entry that holds
//     the link. An alias that already holds the same credential is reused.
//     A link with variables inside it (`https://${BOX}/#k=…`) counts as an
//     inline link: its literal part could carry the credential.
// The registry and the stdin snapshot store only these references. Only the
// transport (fleetRuntime) turns one back into a link.

export const alias = /^[\w.-]+(?::[\w.-]+)?$/;
const envName = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/;
const envNames = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/g;

export function expandEnv(value: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key: string) => {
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

/** A `${NAME}` host whose literal part can't hold a credential. */
function hostTemplate(value: string) {
  return envName.test(value) && alias.test(value.replace(envNames, "x"));
}

/** A value that is safe to persist as a host: a saved alias or an alias-shaped template. */
export function isRemoteRef(value: string) {
  return alias.test(value) || hostTemplate(value);
}

/** A string as written when it uses `${NAME}`, so the template survives into what is stored. */
export function templateRef(raw: unknown) {
  return typeof raw === "string" && envName.test(raw) ? raw : undefined;
}

/** The host reference to keep from a value as written, when it is a template. */
export function remoteTemplate(raw: unknown) {
  return typeof raw === "string" && hostTemplate(raw) ? raw : undefined;
}

/** What a saved alias holds for a link that carries its own secret. */
export function remoteConfig(spec: string): RemoteConfig {
  // A room's join secret is for hosts. A client needs only the view link, as with `ay connect`.
  if (isWebrtcSpec(spec))
    return { url: (hasJoinSecret(spec) && toWebrtcUrl(spec)) || spec, token: "" };
  const shared = parseShareUrl(spec);
  if (shared) return shared;
  const direct = parseDirectRemoteSpec(spec);
  if (direct && !direct.keyword) return { url: direct.baseUrl, token: direct.token };
  throw new Error("Expected a host alias, share link, or room member");
}

const same = (a: RemoteConfig, b: RemoteConfig) => a.url === b.url && a.token === b.token;
// Generated aliases waiting to be saved, with their links. Parsing never writes:
// an alias is saved only just before a registry or snapshot that names it.
const unsaved = new Map<string, string>();

/** The secret-free reference for a link that carries its own secret. */
export function inlineRef(spec: string): string {
  const config = remoteConfig(spec);
  const saved = readRemotesSync();
  for (const [name, entry] of saved) if (/^[\w.-]+$/.test(name) && same(entry, config)) return name;
  // Never derive the name from the secret, and never reuse a name that holds another credential.
  const base = "fleet-" + hostLabel(spec).replace(/[^\w.-]+/g, "-");
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    const pending = unsaved.get(name);
    if (pending !== undefined && same(remoteConfig(pending), config)) return name;
    if (pending === undefined && !saved.has(name)) {
      unsaved.set(name, spec);
      return name;
    }
  }
}

/** The host spec a reference stands for, for the transport only. */
export function remoteTarget(ref: string): string {
  return unsaved.get(ref) ?? (envName.test(ref) ? expandEnv(ref) : ref);
}

/** A display label that never needs the credential. */
export function remoteLabel(ref: string): string {
  if (alias.test(ref)) return ref;
  try {
    return hostLabel(expandEnv(ref));
  } catch {
    return ref;
  }
}

/** Save the generated aliases among `refs`, then refuse anything that isn't a reference. */
export async function saveRemoteRefs(refs: Iterable<string | undefined>) {
  for (const ref of refs) {
    if (ref === undefined) continue;
    const spec = unsaved.get(ref);
    if (spec !== undefined) {
      const config = remoteConfig(spec);
      const existing = (await readRemotes()).get(ref);
      if (existing && !same(existing, config))
        throw new Error(`Remote alias ${ref} now holds a different credential`);
      if (!existing) await writeRemoteAlias(ref, config);
      unsaved.delete(ref);
    }
    if (!isRemoteRef(ref)) throw new Error("Refusing to store a remote credential in fleet state");
  }
}

type HostFields = {
  defaults?: { host?: unknown };
  hosts?: Record<string, { remote?: unknown } | null>;
  agents?: Record<string, { host?: unknown } | null>;
};

/**
 * Replace every inline secret-bearing host in a fleet document with its
 * reference. Returns whether anything changed. Only host fields can be
 * identified as remote credentials.
 */
export function referenceHosts(doc: HostFields) {
  let changed = false;
  const ref = (value: unknown) => {
    if (typeof value !== "string" || isRemoteRef(value)) return value;
    changed = true;
    return inlineRef(expandEnv(value));
  };
  if (doc.defaults) doc.defaults.host = ref(doc.defaults.host);
  for (const entry of Object.values(doc.hosts ?? {})) if (entry) entry.remote = ref(entry.remote);
  for (const entry of Object.values(doc.agents ?? {})) if (entry) entry.host = ref(entry.host);
  return changed;
}

/** The host fields of a fleet document, for saving their references. */
export function hostRefs(doc: HostFields) {
  return [
    doc.defaults?.host,
    ...Object.values(doc.hosts ?? {}).map((entry) => entry?.remote),
    ...Object.values(doc.agents ?? {}).map((entry) => entry?.host),
  ].filter((value): value is string => typeof value === "string");
}
