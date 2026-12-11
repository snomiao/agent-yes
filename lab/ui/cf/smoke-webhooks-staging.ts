const rawOrigin = process.argv[2];
if (!rawOrigin) throw new Error("usage: bun smoke-webhooks-staging.ts <staging-origin>");
const origin = new URL(rawOrigin).origin;
const endpointId = "wh_staging_smoke0001";

const page = await fetch(`${origin}/webhooks/`, { redirect: "follow" });
const html = await page.text();
if (!page.ok || !html.includes("Experimental"))
  throw new Error(
    `webhook UI smoke failed: HTTP ${page.status}, badge=${html.includes("Experimental")}`,
  );

const unsigned = await fetch(`${origin}/api/webhook/${endpointId}/custom`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: '{"action":"smoke"}',
});
if (unsigned.status !== 401 && unsigned.status !== 404)
  throw new Error(`unsigned delivery smoke returned HTTP ${unsigned.status}, expected 401 or 404`);

const streamUrl = `${origin.replace(/^http/u, "ws")}/api/webhook/${endpointId}/github/stream`;
const closeCode = await new Promise<number>((resolve, reject) => {
  const socket = new WebSocket(streamUrl);
  const timer = setTimeout(() => {
    socket.close();
    reject(new Error("unauthenticated stream smoke timed out"));
  }, 15_000);
  socket.addEventListener("open", () =>
    socket.send(JSON.stringify({ auth: "ayt_invalid_staging_smoke", since: 0, all: true })),
  );
  socket.addEventListener("close", (event) => {
    clearTimeout(timer);
    resolve(event.code);
  });
  socket.addEventListener("error", () => {
    // A rejected upgrade is surfaced through the close code below.
  });
});
if (closeCode !== 4001)
  throw new Error(`unauthenticated stream closed with ${closeCode}, expected 4001`);

console.log(`webhook staging smoke passed: ${origin}`);
