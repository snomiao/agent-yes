/**
 * The console's terminal renderer, with the REAL vendored xterm (the rest of
 * the suite stubs it): WebGL by default, DOM when WebGL cannot do the job.
 */
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startServer } from "./server.ts";

// Every cell its own colour, repainted 120 times, one chunk per frame: no glyph is ever reused.
let n = 0;
const cell = () => {
  n += 7919;
  return `\x1b[38;2;${n % 256};${(n >> 8) % 256};${(n >> 16) % 256}m${String.fromCharCode(97 + (n % 26))}`;
};
const GRADIENT = [
  ...Array.from(
    { length: 120 },
    () =>
      "\x1b[H" +
      Array.from({ length: 20 }, () => Array.from({ length: 78 }, cell).join("")).join("\r\n"),
  ),
  "\x1b[0m\r\nafter gradient\r\n",
];

describe("terminal renderer", () => {
  let browser: Browser;
  beforeAll(async () => {
    // CI has no GPU; allow the software WebGL implementation.
    browser = await chromium.launch({ headless: true, args: ["--enable-unsafe-swiftshader"] });
  });
  afterAll(() => browser?.close());

  // The DOM renderer keeps the screen as text in .xterm-rows; WebGL has none.
  const domText = (page: Page) =>
    page.evaluate(() => document.querySelector(".xterm-rows")?.textContent ?? "(webgl)");
  const canvases = (page: Page) => page.locator(".xterm-screen canvas").count();

  // A WebGL canvas can exist and still show nothing, so look at what is painted:
  // how many distinct colours the terminal area has on screen (blank = 1).
  async function paintedColours(page: Page) {
    const png = (await page.locator(".xterm-screen").screenshot()).toString("base64");
    return page.evaluate(async (data) => {
      const img = new Image();
      img.src = `data:image/png;base64,${data}`;
      await img.decode();
      const canvas = Object.assign(document.createElement("canvas"), {
        width: img.width,
        height: img.height,
      });
      const g = canvas.getContext("2d")!;
      g.drawImage(img, 0, 0);
      const px = new Uint32Array(g.getImageData(0, 0, img.width, img.height).data.buffer);
      return new Set(px).size;
    }, png);
  }

  async function withConsole(
    opts: { tail?: string[]; init?: () => void },
    run: (page: Page, errors: string[]) => Promise<void>,
  ) {
    const server = await startServer(undefined, { tail: opts.tail });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      if (opts.init) await page.addInitScript(opts.init);
      await page.goto(server.url);
      await page.click(".list .row");
      await page.waitForSelector(".xterm-screen");
      await run(page, errors);
    } finally {
      await ctx.close();
      server.close();
    }
  }

  it("draws with WebGL", () =>
    withConsole({}, async (page, errors) => {
      await expect.poll(() => canvases(page)).toBeGreaterThan(0);
      // Antialiased text has many shades; a lone cursor block has two or three.
      await expect.poll(() => paintedColours(page)).toBeGreaterThan(10);
      expect(await domText(page)).toBe("(webgl)");
      expect(errors).toEqual([]);
    }));

  it("switches to DOM, keeping the screen, when colours thrash the glyph atlas", () =>
    withConsole({ tail: GRADIENT }, async (page, errors) => {
      await expect.poll(() => domText(page), { timeout: 45_000 }).toContain("after gradient");
      expect(errors).toEqual([]);
    }));

  it("stays on WebGL for a screenful of changing Japanese text", () => {
    // 1,200 distinct glyphs over 8 colours: a large but finite set.
    let k = 0;
    const kanji = () => {
      k = (k * 31 + 17) % 1200;
      return `\x1b[3${k % 8}m${String.fromCharCode(0x4e00 + k)}`;
    };
    const screen = () =>
      "\x1b[H" +
      Array.from({ length: 20 }, () => Array.from({ length: 39 }, kanji).join("")).join("\r\n");
    return withConsole({ tail: Array.from({ length: 60 }, screen) }, async (page) => {
      await expect.poll(() => canvases(page)).toBeGreaterThan(0);
      await page.waitForTimeout(4000);
      expect(await domText(page)).toBe("(webgl)");
    });
  });

  it("uses DOM when WebGL2 is unavailable", () =>
    withConsole(
      {
        init: () => {
          const get = HTMLCanvasElement.prototype.getContext;
          HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...a: any[]) {
            return a[0] === "webgl2" ? null : (get as any).apply(this, a);
          } as typeof get;
        },
      },
      async (page, errors) => {
        await expect.poll(() => domText(page)).toContain("agent output");
        expect(errors).toEqual([]);
      },
    ));

  it('honours localStorage["ay.renderer"] = "dom"', () =>
    withConsole({ init: () => localStorage.setItem("ay.renderer", "dom") }, async (page) => {
      await expect.poll(() => domText(page)).toContain("agent output");
      expect(await canvases(page)).toBe(0);
    }));
});
