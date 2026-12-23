import { spawnSync } from "node:child_process";
import { defineConfig } from "vite";
import monkey from "vite-plugin-monkey";

// The tailnet name `ay ext build` would use, so a plain `vite build` bakes the
// same origin instead of loopback (which then opens 127.0.0.1 tabs from https pages).
function tailnetOrigin(): string | null {
  const r = spawnSync("tailscale", ["status", "--json"], { encoding: "utf8", timeout: 3000 });
  if (r.status !== 0) return null;
  try {
    const name = (JSON.parse(r.stdout).Self?.DNSName ?? "").replace(/\.$/, "");
    return name ? `https://${name}` : null;
  } catch {
    return null;
  }
}

// The hub origin is baked in at build time (`ay ext build` passes it); the
// console's settings can override it at runtime.
const origin = (process.env.AY_EXT_ORIGIN || tailnetOrigin() || "http://127.0.0.1:5262").replace(
  /\/$/,
  "",
);
const host = new URL(origin).hostname;
// Mount base on that origin; a branch deployment uses its own (/agent-yes-ext)
// and installs as a separate script with separate storage.
const base = `/${(process.env.AY_EXT_BASE || "/agent-yes").replace(/^\/+|\/+$/g, "")}`;
const branch = base === "/agent-yes" ? "" : base.slice(1);
// Where the script itself is installed and updated from, and the console page
// the ext keeps open. Both default to the hub; the agent-yes.com build serves
// them from the site while the hub stays on the user's machine.
const page = (process.env.AY_EXT_PAGE || `${origin}${base}/ext`).replace(/\/+$/, "");
const relay = process.env.AY_EXT_RELAY || `${origin}${base}/w/`;
// Managers update an installed script only when @version grows, so every build
// gets a fresh one (0.2.<UTC yyyymmddHHMM>) unless pinned.
const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 12);
const version = process.env.AY_EXT_VERSION || `0.2.${stamp}`;

export default defineConfig({
  define: {
    __AY_EXT_ORIGIN__: JSON.stringify(origin),
    __AY_EXT_BASE__: JSON.stringify(base),
    __AY_EXT_PAGE__: JSON.stringify(page),
    __AY_EXT_RELAY__: JSON.stringify(relay),
  },
  build: { outDir: process.env.AY_EXT_OUT || "dist", emptyOutDir: false, minify: false },
  plugins: [
    {
      // turndown probes DOMParser with a string at import. On Trusted Types pages
      // (require-trusted-types-for 'script') that is a blocked, reported sink; we
      // only ever hand it DOM nodes, so skip the probe.
      name: "turndown-no-probe",
      transform(code, id) {
        if (!/[\\/]turndown[\\/]/.test(id)) return;
        return code.replace("new Parser().parseFromString('', 'text/html')", "true");
      },
    },
    monkey({
      entry: "src/main.ts",
      userscript: {
        name: `ay ext — agent console${branch ? ` [${branch}]` : ""}`,
        namespace: `https://github.com/snomiao/agent-yes${branch ? `#${branch}` : ""}`,
        version,
        description:
          "Select content on any page and send it to an agent-yes agent; optionally let it eval in the tab.",
        match: ["*://*/*"],
        noframes: true,
        "run-at": "document-idle",
        // ScriptCat: dev and prod share one storage — one pairing, and prod can
        // see the dev build is active without probing the page.
        $extra: { storageName: branch ? `agent-yes-ext:${branch}` : "agent-yes-ext" },
        connect: [...new Set([host, new URL(page).hostname, "127.0.0.1", "localhost", "*"])],
        updateURL: `${page}/agent-yes.user.js`,
        downloadURL: `${page}/agent-yes.user.js`,
      },
      build: { fileName: "agent-yes.user.js", autoGrant: true },
    }),
  ],
});
