import {
  MASK,
  maskRemoteUrl,
  parseDirectRemoteSpec,
  parseShareUrl,
  readRemotesSync,
  updateRemotes,
  type RemoteConfig,
} from "./remotes.ts";
import { agentYesHome } from "./agentYesHome.ts";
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
const plainName = /^[\w.-]+$/;
const baseName = (spec: string) => "fleet-" + hostLabel(spec).replace(/[^\w.-]+/g, "-");
// Per remote store (one AGENT_YES_HOME), since alias names belong to a store:
// `unsaved` holds generated aliases waiting to be saved, with their links
// (parsing never writes; an alias is saved only just before a registry or
// snapshot that names it), and `saved` the alias each one was finally saved under.
const books = new Map<string, { unsaved: Map<string, string>; saved: Map<string, string> }>();
function book() {
  const home = agentYesHome();
  if (!books.has(home)) books.set(home, { unsaved: new Map(), saved: new Map() });
  return books.get(home)!;
}

/** The secret-free reference for a link that carries its own secret. */
export function inlineRef(spec: string): string {
  const { unsaved, saved } = book();
  const config = remoteConfig(spec);
  const store = readRemotesSync();
  for (const [name, entry] of store) if (plainName.test(name) && same(entry, config)) return name;
  // Never derive the name from the secret, and never reuse a name that holds another credential.
  for (let n = 1; ; n++) {
    const name = n === 1 ? baseName(spec) : `${baseName(spec)}-${n}`;
    const pending = unsaved.get(name);
    if (pending !== undefined && same(remoteConfig(pending), config)) return name;
    // A name already saved under another alias stays bound to that credential.
    if (pending === undefined && !store.has(name) && !saved.has(name)) {
      unsaved.set(name, spec);
      return name;
    }
  }
}

/** The reference to store for `ref`, once its alias is saved. */
export function savedRef(ref: string) {
  const { saved } = book();
  return saved.get(ref) ?? ref;
}

/** The host spec a reference stands for, for the transport only. */
export function remoteTarget(ref: string): string {
  const { unsaved, saved } = book();
  return unsaved.get(ref) ?? saved.get(ref) ?? (envName.test(ref) ? expandEnv(ref) : ref);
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

/**
 * Save the generated aliases among `refs`, then refuse anything that isn't a
 * reference. The choice is re-checked under the store's lock: an alias that
 * now holds the same credential is reused, and a name another credential took
 * meanwhile is replaced by the next free one (see savedRef).
 */
export async function saveRemoteRefs(refs: Iterable<string | undefined>) {
  const { unsaved, saved } = book();
  const all = [...refs].filter((ref): ref is string => ref !== undefined);
  const pending = [...new Set(all)].filter((ref) => unsaved.has(ref));
  if (pending.length)
    await updateRemotes((store) => {
      for (const ref of pending) {
        const spec = unsaved.get(ref)!;
        const config = remoteConfig(spec);
        let name = [...store].find(([n, entry]) => plainName.test(n) && same(entry, config))?.[0];
        for (let n = 1; !name; n++) {
          const candidate = n === 1 ? ref : `${baseName(spec)}-${n}`;
          const free = candidate === ref || (!unsaved.has(candidate) && !saved.has(candidate));
          if (!store.has(candidate) && free) name = candidate;
        }
        store.set(name, config);
        saved.set(ref, name);
        unsaved.delete(ref);
      }
    });
  for (const ref of all)
    if (!isRemoteRef(savedRef(ref)))
      throw new Error("Refusing to store a remote credential in fleet state");
}

type HostFields = {
  defaults?: { host?: unknown };
  hosts?: Record<string, { remote?: unknown } | null>;
  agents?: Record<string, { host?: unknown } | null>;
};

/** The string host fields of a fleet document. */
export function hostValues(doc: HostFields) {
  return [
    doc.defaults?.host,
    ...Object.values(doc.hosts ?? {}).map((entry) => entry?.remote),
    ...Object.values(doc.agents ?? {}).map((entry) => entry?.host),
  ].filter((value): value is string => typeof value === "string");
}

/** Replace every inline secret-bearing host in a fleet document with its reference. */
function referenceHosts(doc: HostFields) {
  const ref = (value: unknown) =>
    typeof value !== "string" || isRemoteRef(value) ? value : savedRef(inlineRef(expandEnv(value)));
  if (doc.defaults) doc.defaults.host = ref(doc.defaults.host);
  for (const entry of Object.values(doc.hosts ?? {})) if (entry) entry.remote = ref(entry.remote);
  for (const entry of Object.values(doc.agents ?? {})) if (entry) entry.host = ref(entry.host);
}

/** The credentials a link carries, to remove wherever text repeats them. */
function linkSecrets(link: string): string[] {
  if (isWebrtcSpec(link)) {
    const internal = toWebrtcUrl(link, { join: true }) ?? link;
    return /^webrtc:\/\/[^:]*:([^@]*)@/.exec(internal)?.[1]?.split(":") ?? [];
  }
  const token = parseShareUrl(link)?.token ?? parseDirectRemoteSpec(link)?.token;
  return token ? [token] : [];
}

// A link in free text that can carry a credential: an http(s) or room URL, or
// a standalone token@host:port (not the user@host:port inside another URL,
// such as an ssh:// workspace source). A URL never ends in the sentence's own
// punctuation.
const linkInText =
  /(?:https?|webrtc):\/\/[^\s"'`<>]*[^\s"'`<>.,;:!?)\]}]|(?<![^\s"'`<>(])[^\s"'`<>@/:]+@[\w.-]+:\d+(?![\w/])/gi;

/**
 * A copy of a fleet document that is safe to store, with pending aliases:
 * every inline host is replaced by its reference, every recognised link in
 * any other string has its credential masked, and every credential of
 * `links` that a string still repeats is masked.
 */
export function secretFreeDraft<T extends object>(input: T, links: Iterable<string>): T {
  const doc = structuredClone(input);
  referenceHosts(doc as HostFields);
  const secrets = [...links].flatMap(linkSecrets).filter((secret) => secret.length >= 8);
  const scrub = (value: unknown): unknown => {
    if (typeof value === "string") {
      let text = value.replace(linkInText, (link) =>
        /^(?:https?|webrtc):/i.test(link)
          ? maskRemoteUrl(link)
          : `${MASK}${link.slice(link.indexOf("@"))}`,
      );
      for (const secret of secrets) text = text.split(secret).join(MASK);
      return text;
    }
    if (!value || typeof value !== "object") return value;
    for (const [key, child] of Object.entries(value))
      (value as Record<string, unknown>)[key] = scrub(child);
    return value;
  };
  return scrub(doc) as T;
}

/** secretFreeDraft with its aliases saved first, so the result names only saved references. */
export async function secretFreeDocument<T extends object>(input: T, links: Iterable<string>) {
  const known = [...links];
  await saveRemoteRefs(hostValues(secretFreeDraft(input, known) as HostFields));
  return secretFreeDraft(input, known);
}

/**
 * `value` with each string written back as its `${NAME}` template from `raw`
 * (the same path in the document as written) when it still equals the
 * template's expansion.
 */
export function restoreTemplates(value: unknown, raw: unknown): unknown {
  if (typeof value === "string") {
    const template = templateRef(raw);
    return template !== undefined && expandEnv(template) === value ? template : value;
  }
  if (!value || typeof value !== "object") return value;
  const at = (key: string | number) => (raw as Record<string | number, unknown> | null)?.[key];
  return Array.isArray(value)
    ? value.map((v, i) => restoreTemplates(v, at(i)))
    : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, restoreTemplates(v, at(k))]));
}
