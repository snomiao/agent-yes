import { describe, expect, it } from "vitest";
import { landingHtml } from "./landing.ts";

describe("landingHtml", () => {
  const base = { pageBase: "/agent-yes/ext", version: "0.2.1", origin: "https://hub.example" };

  it("offers the dev build on a hub's own page", () => {
    const html = landingHtml(base);
    expect(html).toContain('href="/agent-yes/ext/dev.user.js"');
    expect(html).not.toContain('data-step="hub"');
  });

  it("the hosted page has no dev build and tells you to start a local hub", () => {
    const html = landingHtml({
      ...base,
      pageBase: "/ext",
      origin: "https://site.example",
      hosted: true,
    });
    expect(html).toContain('href="/ext/agent-yes.user.js"');
    expect(html).not.toContain("dev.user.js");
    expect(html).toContain('data-step="hub"');
    expect(html).toContain("ay ext up");
    expect(html).toContain('href="/w/"');
    expect(html).toContain("#url=https://site.example/ext/agent-yes.user.js");
  });
});
