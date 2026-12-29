import { describe, expect, it } from "vitest";
import { fuzzy, pageScore, pageTokens, rank, tokens } from "./suggest.ts";

const agents = [
  {
    agentId: "a1a1a1a1a1a1",
    cli: "claude",
    cwd: "/repo/alpha/tree/billing",
    title: "fix invoice totals",
  },
  { agentId: "b2b2b2b2b2b2", cli: "codex", cwd: "/repo/acme/web", title: "rnn hidden state notes" },
  { agentId: "c3c3c3c3c3c3", cli: "claude", cwd: "/repo/beta", title: "idle" },
];

describe("suggest", () => {
  it("tokenizes page title and url without noise words", () => {
    expect(tokens("The RNN hidden-state")).toEqual(["rnn", "hidden", "state"]);
    expect(pageTokens("Invoices", "https://shop.example/billing/2024#totals")).toEqual([
      "invoices",
      "shop",
      "example",
      "billing",
      "totals",
    ]);
  });

  it("scores whole-word hits above substrings", () => {
    const page = pageTokens("RNN hidden state", "https://chat.example/app/x");
    expect(pageScore(agents[1]!, page)).toBeGreaterThan(pageScore(agents[0]!, page));
    expect(pageScore(agents[2]!, page)).toBe(0);
  });

  it("ranks the agent the page is about first", () => {
    const r = rank(agents, {
      title: "Billing — invoice totals",
      url: "https://shop.example/billing",
    });
    expect(r[0]!.agent.agentId).toBe("a1a1a1a1a1a1");
    expect(r).toHaveLength(3);
  });

  it("a query filters by subsequence and wins over page score", () => {
    expect(fuzzy("cdx", "codex web")).toBeGreaterThan(0);
    expect(fuzzy("zzz", "codex web")).toBe(-1);
    const r = rank(agents, { title: "Billing", url: "https://shop.example/billing" }, "codex");
    expect(r.map((x) => x.agent.agentId)).toEqual(["b2b2b2b2b2b2"]);
  });
});
