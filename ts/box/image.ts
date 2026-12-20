/**
 * The box image: built locally FROM the configured base image (default: the
 * published agent-yes image), adding only what box needs — iptables, setpriv,
 * git (fork hand-back), and any enabled CLI the base lacks. Tagged by a hash of (base image id,
 * generated Dockerfile), so a newer base or a CLI change yields a new tag and
 * an unchanged setup reuses the cached one.
 */
import { createHash } from "node:crypto";
import { BOX_LABEL, type ContainerBackend } from "./backend.ts";
import type { BoxCliSpec } from "./clis.ts";

export const BOX_IMAGE_REPO = "agent-yes-box";
/** Bump to force a rebuild when the generated Dockerfile's meaning changes. */
export const BOX_IMAGE_REVISION = "2";

export function boxDockerfile(base: string, clis: BoxCliSpec[], baseUser: string | null): string {
  const install = [...clis].sort((a, b) => a.name.localeCompare(b.name));
  const user = baseUser ?? "aybox";
  return [
    `FROM ${base}`,
    "USER root",
    "RUN set -e; \\",
    "  if command -v apt-get >/dev/null 2>&1; then \\",
    "    apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends iptables util-linux passwd ca-certificates curl git \\",
    "    && rm -rf /var/lib/apt/lists/*; \\",
    "  elif command -v apk >/dev/null 2>&1; then \\",
    "    apk add --no-cache iptables ip6tables setpriv shadow bash curl ca-certificates git; \\",
    "  else echo 'ay box: base image needs apt-get or apk' >&2; exit 1; fi; \\",
    "  command -v iptables && command -v setpriv && command -v bash && command -v git",
    // The base runs as root: add an unprivileged user for the agent.
    ...(baseUser
      ? []
      : [
          "RUN id aybox >/dev/null 2>&1 || useradd -m -s /bin/bash aybox 2>/dev/null || adduser -D -s /bin/bash aybox",
        ]),
    ...install.map((c) => `RUN ${c.install}`),
    // The agent runs as this user (the entrypoint drops to it); the image itself starts as root.
    `ENV AY_BOX_USER=${user}`,
    `LABEL ${BOX_LABEL}=image ${BOX_LABEL}.revision=${BOX_IMAGE_REVISION}`,
  ].join("\n");
}

export function boxImageTag(baseImageId: string, dockerfile: string): string {
  const h = createHash("sha256")
    .update(`${BOX_IMAGE_REVISION}\n${baseImageId}\n${dockerfile}`)
    .digest("hex");
  return `${BOX_IMAGE_REPO}:${h.slice(0, 16)}`;
}

/** The box user: the base image's configured USER when it is a named non-root user. */
export function boxUserFromImageUser(user: string | undefined): string | null {
  const u = (user ?? "").split(":")[0]!.trim();
  if (!u || u === "root" || u === "0" || /^\d+$/.test(u)) return null;
  return u;
}

/**
 * Make sure the box image exists; build it if not. `pull` controls fetching the
 * base when it is missing locally. Returns the tag and the base's USER.
 */
export async function ensureBoxImage(
  backend: ContainerBackend,
  base: string,
  clis: BoxCliSpec[],
  log: (m: string) => void,
): Promise<{ tag: string; built: boolean }> {
  let baseId = await backend.imageId(base);
  if (!baseId) {
    log(`ay box: pulling base image ${base} (first run only)…`);
    await backend.pullImage(base);
    baseId = await backend.imageId(base);
    if (!baseId) throw new Error(`base image ${base} is not available after pull`);
  }
  const dockerfile = boxDockerfile(base, clis, boxUserFromImageUser(await backend.imageUser(base)));
  const tag = boxImageTag(baseId, dockerfile);
  if (await backend.imageId(tag)) return { tag, built: false };
  log(`ay box: building ${tag} from ${base}…`);
  await backend.buildImage(tag, dockerfile, { [`${BOX_LABEL}.base`]: base });
  return { tag, built: true };
}
