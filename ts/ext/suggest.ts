// Rank agents for the [+] menu: which agent is this page probably about?
// The page's title and URL are matched against each agent's identity (cli, id,
// working directory) and title. A typed query filters fuzzily on top.

export type Candidate = { agentId: string; cli: string; cwd: string; title: string };

const STOP = new Set(
  "the and for with from that this you your are was were www com org net html htm php app web page index http https google".split(
    " ",
  ),
);

/** Lowercased words of 3+ letters/digits (CJK runs kept whole), minus noise. */
export function tokens(s: string): string[] {
  const out = new Set<string>();
  for (const w of s.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (w.length < 3 && !/\p{Script=Han}/u.test(w)) continue;
    if (/^\d+$/.test(w) || /^[0-9a-f]{12,}$/.test(w) || STOP.has(w)) continue;
    out.add(w);
  }
  return [...out];
}

export function pageTokens(title: string, url: string): string[] {
  let u = url;
  try {
    const p = new URL(url);
    u = `${p.hostname} ${decodeURIComponent(p.pathname)} ${decodeURIComponent(p.hash)}`;
  } catch {}
  return tokens(`${title} ${u}`);
}

function agentText(a: Candidate): string {
  return `${a.cli} ${a.agentId} ${a.cwd.split(/[\\/]/).slice(-4).join(" ")} ${a.title}`.toLowerCase();
}

/** How well an agent matches the page: whole-word hits count double. */
export function pageScore(a: Candidate, page: string[]): number {
  const text = agentText(a);
  const words = new Set(tokens(text));
  let s = 0;
  for (const t of page) {
    if (words.has(t)) s += 2;
    else if (t.length >= 4 && text.includes(t)) s += 1;
  }
  return s;
}

/** Subsequence match of `q` in `text`; tighter matches score higher, -1 for none. */
export function fuzzy(q: string, text: string): number {
  if (!q) return 0;
  const t = text.toLowerCase();
  let i = 0;
  let gaps = 0;
  let last = -1;
  for (const ch of q.toLowerCase()) {
    if (ch === " ") continue;
    const j = t.indexOf(ch, last + 1);
    if (j < 0) return -1;
    if (last >= 0) gaps += j - last - 1;
    last = j;
    i++;
  }
  return t.includes(q.toLowerCase()) ? 1000 - gaps : 500 - gaps;
}

/** Candidates for the page, best first; a query drops the non-matching ones. */
export function rank<A extends Candidate>(
  agents: A[],
  page: { title: string; url: string },
  query = "",
): { agent: A; score: number }[] {
  const pt = pageTokens(page.title, page.url);
  const q = query.trim();
  return agents
    .map((agent) => {
      const f = q ? fuzzy(q, agentText(agent)) : 0;
      return { agent, score: pageScore(agent, pt), f };
    })
    .filter((r) => r.f >= 0)
    .sort((a, b) => b.f - a.f || b.score - a.score || a.agent.cli.localeCompare(b.agent.cli))
    .map(({ agent, score }) => ({ agent, score }));
}
