/**
 * Egress firewall for an `ay box` container, generated as a bash script the
 * container's entrypoint runs AS ROOT before dropping to the unprivileged box
 * user (see entrypoint.ts). Pure string generation so the rule order can be
 * unit-tested without a container.
 *
 * Policy: internet yes; the host, LAN, tailnet, other containers, link-local,
 * multicast and all IPv6 no. DNS only to the resolvers in /etc/resolv.conf.
 * Allowed-host exceptions are inserted BEFORE the private-range REJECTs.
 */

/** IPv4 ranges a box may never reach (unless an allowHosts entry punches a hole). */
export const BLOCKED_V4 = [
  "0.0.0.0/8", // "this network" — also OrbStack's host alias range (0.250.250.x)
  "10.0.0.0/8", // RFC1918
  "100.64.0.0/10", // CGNAT — tailnets (Tailscale 100.x)
  "127.0.0.0/8", // loopback that is not on `lo` (defense in depth; lo is allowed first)
  "169.254.0.0/16", // link-local — cloud metadata endpoints
  "172.16.0.0/12", // RFC1918 — docker bridge networks
  "192.0.0.0/24", // IETF protocol assignments
  "192.168.0.0/16", // RFC1918 — Docker Desktop host gateway, home LANs
  "198.18.0.0/15", // benchmarking — OrbStack's machine/VM network
  "224.0.0.0/4", // multicast
  "240.0.0.0/4", // reserved + broadcast
] as const;

export interface AllowRule {
  /** IPv4 address, CIDR, or hostname (resolved inside the box at start). */
  host: string;
  port?: number;
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const HOSTNAME =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

export function isIpv4OrCidr(s: string): boolean {
  const [ip, bits, extra] = s.split("/");
  if (extra !== undefined || !ip || !IPV4.test(ip)) return false;
  if (bits === undefined) return true;
  const n = Number(bits);
  return /^\d{1,2}$/.test(bits) && n >= 0 && n <= 32;
}

/** Parse `host`, `host:port`, `cidr`, `cidr:port`. Throws on anything else (no shell metacharacters survive). */
export function parseAllowHost(spec: string): AllowRule {
  const s = spec.trim();
  const m = /^(.+?)(?::(\d{1,5}))?$/.exec(s);
  if (!m) throw new Error(`allowHosts: bad entry ${JSON.stringify(spec)}`);
  const host = m[1]!;
  const port = m[2] === undefined ? undefined : Number(m[2]);
  if (port !== undefined && (port < 1 || port > 65535))
    throw new Error(`allowHosts: bad port in ${JSON.stringify(spec)}`);
  if (!isIpv4OrCidr(host) && !HOSTNAME.test(host))
    throw new Error(
      `allowHosts: ${JSON.stringify(spec)} is not an IPv4 address, CIDR or hostname (IPv6 egress is always dropped)`,
    );
  return port === undefined ? { host } : { host, port };
}

function acceptLines(rule: AllowRule): string[] {
  const portSel = (proto: string) => (rule.port ? ` -p ${proto} --dport ${rule.port}` : "");
  const lines = (dst: string) =>
    rule.port
      ? [
          `ipt -A OUTPUT -d ${dst}${portSel("tcp")} -j ACCEPT`,
          `ipt -A OUTPUT -d ${dst}${portSel("udp")} -j ACCEPT`,
        ]
      : [`ipt -A OUTPUT -d ${dst} -j ACCEPT`];
  if (isIpv4OrCidr(rule.host)) return lines(rule.host);
  // Hostname: resolve now, inside the box, through the allowed resolver. A
  // name that does not resolve is an error — fail closed, never fail open.
  return [
    `ips=$(getent ahostsv4 ${rule.host} | awk '{print $1}' | sort -u)`,
    `[ -n "$ips" ] || { echo "ay box: allowHosts: cannot resolve ${rule.host}" >&2; exit 1; }`,
    `for ip in $ips; do`,
    ...lines("$ip").map((l) => `  ${l}`),
    `done`,
  ];
}

/**
 * The firewall script body. Runs under `set -euo pipefail`; any failing
 * iptables call aborts the container before the agent starts (fail closed).
 */
export function firewallScript(allow: AllowRule[] = []): string {
  return [
    "# --- ay box egress firewall (generated) ---",
    'ipt() { iptables -w 5 "$@"; }',
    "ipt -P OUTPUT ACCEPT",
    "ipt -F OUTPUT",
    "ipt -A OUTPUT -o lo -j ACCEPT",
    "ipt -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
    "# DNS only to the configured resolvers",
    "for ns in $(awk '/^nameserver/{print $2}' /etc/resolv.conf | grep -v ':' || true); do",
    '  ipt -A OUTPUT -d "$ns" -p udp --dport 53 -j ACCEPT',
    '  ipt -A OUTPUT -d "$ns" -p tcp --dport 53 -j ACCEPT',
    "done",
    "# allowHosts exceptions (before the blocks)",
    ...allow.flatMap(acceptLines),
    "# host, LAN, tailnet, other containers, link-local, multicast",
    ...BLOCKED_V4.map((net) => `ipt -A OUTPUT -d ${net} -j REJECT`),
    "# IPv6: drop all egress except loopback. If ip6tables is unusable but the",
    "# box has a non-loopback IPv6 address, refuse to start.",
    "if ip6tables -w 5 -P OUTPUT DROP 2>/dev/null; then",
    "  ip6tables -w 5 -F OUTPUT",
    "  ip6tables -w 5 -A OUTPUT -o lo -j ACCEPT",
    "elif awk '$6 != \"lo\"' /proc/net/if_inet6 2>/dev/null | grep -q .; then",
    "  echo 'ay box: cannot install the IPv6 firewall' >&2; exit 1",
    "fi",
    "# self-check: the last block must be in place",
    `ipt -C OUTPUT -d ${BLOCKED_V4[BLOCKED_V4.length - 1]} -j REJECT`,
    "# --- end firewall ---",
  ].join("\n");
}
