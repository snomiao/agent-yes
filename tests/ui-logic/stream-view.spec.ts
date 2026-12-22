import { describe, expect, it } from "vitest";
import { formatRichText } from "../../lab/ui/stream-view.js";

describe("stream-view formatRichText", () => {
  it("escapes HTML and renders inline and fenced code safely", () => {
    const html = formatRichText(
      'Use `ay --stream` <script>alert(1)</script>\n```sh\necho "ok"\n```',
    );
    expect(html).toContain("<code>ay --stream</code>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).toContain("<pre><code>echo &quot;ok&quot;\n</code></pre>");
  });
});
