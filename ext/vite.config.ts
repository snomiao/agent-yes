import { defineConfig } from "vite";
import monkey from "vite-plugin-monkey";

// The hub origin is baked in at build time (`ay ext build` passes it); the
// console's settings can override it at runtime.
const origin = (process.env.AY_EXT_ORIGIN || "http://127.0.0.1:5262").replace(/\/$/, "");
const host = new URL(origin).hostname;
// Managers update an installed script only when @version grows, so every build
// gets a fresh one (0.2.<UTC yyyymmddHHMM>) unless pinned.
const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 12);
const version = process.env.AY_EXT_VERSION || `0.2.${stamp}`;

export default defineConfig({
  define: { __AY_EXT_ORIGIN__: JSON.stringify(origin) },
  build: { outDir: "dist", emptyOutDir: false, minify: false },
  plugins: [
    monkey({
      entry: "src/main.ts",
      userscript: {
        name: "ay ext — agent console",
        namespace: "https://github.com/snomiao/agent-yes",
        version,
        description:
          "Select content on any page and send it to an agent-yes agent; optionally let it eval in the tab.",
        match: ["*://*/*"],
        noframes: true,
        "run-at": "document-idle",
        // ScriptCat: dev and prod share one storage — one pairing, and prod can
        // see the dev build is active without probing the page.
        $extra: { storageName: "agent-yes-ext" },
        connect: [host, "127.0.0.1", "localhost"],
        updateURL: `${origin}/agent-yes/ext/agent-yes.user.js`,
        downloadURL: `${origin}/agent-yes/ext/agent-yes.user.js`,
      },
      build: { fileName: "agent-yes.user.js", autoGrant: true },
    }),
  ],
});
