// A signed-in browser can relay even when the room host has no TURN key.
// Credentials stay in memory and are never forwarded through signaling.
//
// Hosted TURN is opt-in on the server: until its Worker secrets are set,
// GET /api/turn/status reports `configured: false`, the console keeps the
// sign-in item hidden, and no credential request is ever made. Every failure
// path resolves to [] so anonymous ICE setup is never broken.
const ORIGIN = "https://agent-yes.com";
let cached = null;
let pending = null;
let unconfigured = false; // sticky for the page's lifetime once the server says so

function onConsoleOrigin() {
  return globalThis.location?.origin === ORIGIN;
}

/** @returns {Promise<{configured: boolean, signedIn: boolean}>} never rejects */
export async function hostedTurnStatus() {
  const off = { configured: false, signedIn: false };
  if (!onConsoleOrigin() || unconfigured) return off;
  try {
    const response = await fetch("/api/turn/status", {
      credentials: "same-origin",
      cache: "no-store",
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) return off;
    const result = await response.json();
    if (result?.configured !== true) {
      unconfigured = true;
      return off;
    }
    return { configured: true, signedIn: result.signedIn === true };
  } catch {
    return off;
  }
}

export function hostedIceServers() {
  if (!onConsoleOrigin() || unconfigured) return Promise.resolve([]);
  if (cached && cached.expiresAt > Date.now() + 300000) return Promise.resolve(cached.iceServers);
  if (pending) return pending;
  pending = (async () => {
    try {
      const status = await hostedTurnStatus();
      if (!status.configured || !status.signedIn) return [];
      const response = await fetch("/api/turn/credentials", {
        method: "POST",
        credentials: "same-origin",
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) return [];
      const result = await response.json();
      if (!Array.isArray(result.iceServers) || !Number.isFinite(result.expiresAt)) return [];
      cached = result;
      return result.iceServers;
    } catch {
      return [];
    } finally {
      pending = null;
    }
  })();
  return pending;
}

/**
 * hostedIceServers(), but never waits longer than `ms`: a slow hosted service
 * must not delay connection setup, so late credentials are simply skipped.
 */
export function hostedIceServersWithin(ms) {
  let timer;
  return Promise.race([
    hostedIceServers(),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve([]), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
