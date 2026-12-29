import { describe, expect, it } from "vitest";
import { GUIDE_CSP, guideHtml } from "./guide.ts";

describe("guideHtml", () => {
  const html = guideHtml({ base: "/agent-yes-ext", origin: "https://hub.example", port: 5262 });

  it("links the console and the ext under the base", () => {
    expect(html).toContain('href="/agent-yes-ext/w/"');
    expect(html).toContain('href="/agent-yes-ext/ext/"');
    expect(html).toContain("hub.example/agent-yes-ext/ext/");
    expect(html).toContain("ay ext hub :5262");
  });

  it("escapes what it is given", () => {
    const h = guideHtml({ base: '/"><x', origin: "https://a.example", port: 1 });
    expect(h).not.toContain('"><x/w/');
    expect(h).toContain("&quot;&gt;&lt;x");
  });

  it("is served with a CSP that loads nothing from elsewhere", () => {
    expect(GUIDE_CSP).toContain("default-src 'none'");
    expect(GUIDE_CSP).toContain("connect-src 'self'");
  });
});
