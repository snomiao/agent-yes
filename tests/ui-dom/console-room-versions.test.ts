/**
 * Deterministic DOM test of host versions in the REAL console (lab/ui/index.html):
 * a share room with two members on different agent-yes versions.
 *
 * The share-room transport (./rtc.js) is replaced by a stub, so no WebRTC, no
 * signaling, no network. Its roster carries each member's version the way the
 * signaling Worker passes it on (lab/ui/cf/roomRouting.ts), and each member
 * answers /api/version, /api/whoami and /api/ls for itself.
 */
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { startServer } from "./server.ts";

const TERMINAL_STUB =
  "window.Terminal=class{constructor(){this.cols=80;this.rows=24;this.element=null;}" +
  "loadAddon(){}open(el){this.element=el;}focus(){}onTitleChange(){}onResize(){}onScroll(){}" +
  "onData(f){window.__onData=f;}onBinary(){}write(){}resize(c,r){this.cols=c;this.rows=r;}" +
  "hasSelection(){return false;}getSelection(){return '';}getSelectionPosition(){return null;}" +
  "clearSelection(){}dispose(){}};";
const FITADDON_STUB = "window.FitAddon={FitAddon:class{activate(){}dispose(){}fit(){}}};";

const ROOM = "fleet";

const RTC_STUB = `
const T0 = 1700000000000;
const MEMBERS = {
  "h-aaaa": { host: "alice@boxA", version: "1.330.0", pid: 5151 },
  "h-bbbb": { host: "bob@boxB", version: "1.320.0", pid: 5252 },
};
const ROSTER = [
  { peer: "h-aaaa", name: "boxA", ver: "1.330.0" },
  { peer: "h-bbbb", name: "boxB", ver: "1.320.0" },
];
export class RTCClient {
  constructor(host, room, token, opts = {}) {
    Object.assign(this, { host, room, token, member: opts.member || null, roster: null,
      onroster: () => {}, onstate: () => {}, fastInput: false });
  }
  async connect() {
    this.roster = ROSTER.map((h) => ({ ...h }));
    this.member = this.member || this.roster[0].peer;
  }
  async req(method, path) {
    const m = MEMBERS[this.member];
    const json = (v) => ({ status: 200, text: JSON.stringify(v) });
    if (path.startsWith("/api/version")) return json({ version: m.version });
    if (path.startsWith("/api/whoami")) return json({ host: m.host });
    if (path.startsWith("/api/ls"))
      return json([{ pid: m.pid, cli: "claude", cwd: "/srv/" + this.member, title: m.host,
        prompt: "", status: "active", started_at: T0 }]);
    return json({});
  }
  subscribe() { return () => {}; }
  sendInput() { return Promise.resolve(); }
  close() {}
}
export async function sendRtcInput() {}
`;

async function openConsole(
  browser: Browser,
  url: string,
  pageVersion = "",
): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.route(/cdn\.jsdelivr\.net|\/vendor\/[\w-]+\.min\.js/, (route) => {
    const body = route.request().url().includes("addon-fit") ? FITADDON_STUB : TERMINAL_STUB;
    route.fulfill({ status: 200, contentType: "application/javascript", body });
  });
  await ctx.route(/\/rtc\.js$/, (route) =>
    route.fulfill({ status: 200, contentType: "application/javascript", body: RTC_STUB }),
  );
  if (pageVersion)
    // What build-assets.sh does at deploy: stamp the release into the page.
    await ctx.route(`${url}/`, async (route) => {
      const res = await route.fetch();
      const body = (await res.text()).replaceAll("__AY_VERSION__", pageVersion);
      await route.fulfill({ response: res, body });
    });
  const page = await ctx.newPage();
  await page.addInitScript(
    ({ room }) => {
      Object.defineProperty(navigator, "platform", { get: () => "Linux x86_64" });
      localStorage.setItem(
        "ay.rooms",
        JSON.stringify({
          [room]: { token: "e1." + "ab".repeat(32), host: "sig.example.test", ts: Date.now() },
        }),
      );
    },
    { room: ROOM },
  );
  await page.goto(`${url}/`);
  await page.waitForFunction(
    () => document.querySelectorAll(".ghead .gver").length >= 2,
    undefined,
    {
      timeout: 15_000,
    },
  );
  return { ctx, page };
}

/** Each member's header: its label, version tag, whether it is marked, and the tooltip. */
const versionTags = (page: Page) =>
  page.$$eval(".ghead.g-peer", (heads) =>
    heads
      .map((h) => {
        const tag = h.querySelector(".gver");
        return tag
          ? {
              label: h.querySelector(".glabel")?.textContent ?? "",
              text: tag.textContent,
              old: tag.classList.contains("old"),
              tip: tag.getAttribute("title") ?? "",
            }
          : null;
      })
      .filter(Boolean),
  );

describe("share-room host versions", () => {
  let browser: Browser;
  let url: string;
  let close: () => void;

  beforeAll(async () => {
    ({ url, close } = await startServer());
    browser = await chromium.launch({ headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    close?.();
  });

  it("shows each member's version, and marks the one older than the newest in the room", async () => {
    const { ctx, page } = await openConsole(browser, url);
    try {
      const tags = await versionTags(page);
      expect(tags).toHaveLength(2);
      const a = tags.find((t) => t!.label.includes("alice@boxA"))!;
      const b = tags.find((t) => t!.label.includes("bob@boxB"))!;
      expect(a).toMatchObject({ text: "v1.330.0", old: false });
      expect(b).toMatchObject({ text: "v1.320.0", old: true });
      expect(b.tip).toContain("older than the newest host in this room (1.330.0)");

      // The rooms panel sums the room up: its version range, marked.
      await page.click("#conn");
      const chip = page.locator(".rooms .ritem .ver");
      await expect.poll(() => chip.textContent()).toBe("v1.320.0–1.330.0");
      expect(await chip.getAttribute("class")).toContain("old");
    } finally {
      await ctx.close();
    }
  });

  it("marks every member older than the release the page was built from", async () => {
    const { ctx, page } = await openConsole(browser, url, "1.331.0");
    try {
      expect(await page.evaluate(() => (window as any).AY_VERSION)).toBe("1.331.0");
      const tags = await versionTags(page);
      expect(tags.map((t) => [t!.text, t!.old])).toEqual(
        expect.arrayContaining([
          ["v1.330.0", true],
          ["v1.320.0", true],
        ]),
      );
      expect(tags.every((t) => t!.tip.includes("this console's build (1.331.0)"))).toBe(true);
    } finally {
      await ctx.close();
    }
  });
});
