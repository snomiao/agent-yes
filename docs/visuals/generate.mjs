// Scripted artwork only: never launches an agent or reads the local fleet.
// Requires the repo's Playwright dev dependency, Chromium, and ffmpeg on PATH.
import { chromium } from "playwright";
import { mkdir, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const scratch = `${root}tmp/readme-demo`;
await mkdir(scratch, { recursive: true });
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({
  viewport: { width: 1000, height: 560 },
  deviceScaleFactor: 1,
});
const green = "#a3e635",
  muted = "#8c9aaf",
  white = "#e6edf7";
const esc = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const text = (x, y, s, color = white, size = 22) =>
  `<text x="${x}" y="${y}" fill="${color}" font-size="${size}" xml:space="preserve">${esc(s)}</text>`;
const chrome = `<rect width="1000" height="560" rx="20" fill="#0c1220"/><rect x="1" y="1" width="998" height="558" rx="19" fill="none" stroke="#283449"/><circle cx="30" cy="28" r="6" fill="#fc6a65"/><circle cx="52" cy="28" r="6" fill="#f5bf4f"/><circle cx="74" cy="28" r="6" fill="#65c859"/>${text(112, 35, "agent-yes", muted, 16)}${text(744, 35, "SCRIPTED DEMO · 10s", muted, 15)}<path d="M1 53H999" stroke="#283449"/>`;
const stages = [
  [2, 1.3],
  [3, 2.0],
  [4, 1.3],
  [5, 1.4],
  [7, 0.7],
  [8, 3.3],
];
const contents = [
  text(30, 90, "TERMINAL 1 / launch an agent", muted, 15),
  text(30, 132, "$ ay cl", green),
  text(30, 132, "$ ay claude", green),
  text(30, 180, "Do you trust the files in this folder?") +
    text(30, 215, "  /repo/demo", muted) +
    text(30, 253, "❯ Yes, I trust this folder", white),
  text(30, 290, "↳ agent-yes sends Enter automatically", green, 19),
  text(30, 329, "Claude is ready for your next prompt.", muted, 19),
  `<path d="M30 359H970" stroke="#283449"/>${text(30, 390, "TERMINAL 2 / see what is running", muted, 15)}${text(30, 433, "$ ay", green)}`,
  text(30, 433, "$ ay ls", green),
  text(30, 476, "PID   CLI     STATUS  CWD         PROMPT", muted, 20) +
    text(30, 511, "1111  claude  idle    /repo/demo", white, 20),
];
function body(stage) {
  return (
    contents
      .filter((_, i) => i <= stage && !(i === 1 && stage >= 2) && !(i === 6 && stage >= 7))
      .join("") +
    (stage >= 7
      ? `<path d="M30 359H970" stroke="#283449"/>${text(30, 390, "TERMINAL 2 / see what is running", muted, 15)}`
      : "")
  );
}
function svg(stage) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="560" viewBox="0 0 1000 560"><g font-family="'DejaVu Sans Mono', 'Menlo', monospace">${chrome}${body(stage)}</g></svg>`;
}
let concat = "";
for (let i = 0; i < stages.length; i++) {
  const [stage, duration] = stages[i];
  await page.setContent(`<body style="margin:0">${svg(stage)}</body>`);
  await page.screenshot({ path: `${scratch}/frame-${i}.png` });
  concat += `file 'frame-${i}.png'\nduration ${duration}\n`;
}
concat += `file 'frame-${stages.length - 1}.png'\n`;
await writeFile(`${scratch}/frames.txt`, concat);
const gif = spawnSync(
  "ffmpeg",
  [
    "-y",
    "-v",
    "error",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    `${scratch}/frames.txt`,
    "-vf",
    "fps=10,split[a][b];[a]palettegen=stats_mode=full[p];[b][p]paletteuse=dither=none",
    "-loop",
    "0",
    "-t",
    "10",
    `${root}docs/readme-demo.gif`,
  ],
  { encoding: "utf8" },
);
if (gif.status !== 0) throw new Error(gif.stderr || "ffmpeg failed");

// Exact repository description, wrapped to fit the social card.
const tagline = [
  "Run AI coding agents (Claude, Codex, Gemini …)",
  "unattended — auto-answer prompts, auto-retry on",
  "rate limits, and list/tail/steer every agent",
  "locally or from agent-yes.com",
];
const social = `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="640" viewBox="0 0 1280 640"><defs><linearGradient id="bg" x2="1" y2="1"><stop stop-color="#101d31"/><stop offset="1" stop-color="#070d17"/></linearGradient></defs><rect width="1280" height="640" fill="url(#bg)"/><path d="M0 589H1280M1090 0V640" stroke="#1e3045"/><g font-family="Arial, sans-serif">${text(76, 96, "AI AGENTS. KEEP GOING.", green, 19)}${text(76, 232, "agent-yes", white, 116)}${tagline.map((line, i) => text(82, 316 + i * 44, line, "#aebed2", 29)).join("")}<rect x="82" y="531" width="176" height="46" rx="10" fill="#a3e635"/>${text(101, 562, "$ ay claude", "#101b08", 21)}${text(297, 562, "$ ay ls", "#a3e635", 21)}<path d="M1140 250l35 35-35 35M1120 350h70" fill="none" stroke="#a3e635" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/></g></svg>`;
await page.setViewportSize({ width: 1280, height: 640 });
await page.setContent(`<body style="margin:0">${social}</body>`);
await page.screenshot({ path: `${root}docs/social-preview.png` });
await browser.close();
console.log("Generated docs/readme-demo.gif (10s) and docs/social-preview.png (1280×640).");
