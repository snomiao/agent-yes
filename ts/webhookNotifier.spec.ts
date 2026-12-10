import { afterEach, expect, test, vi } from "vitest";
import { logger } from "./logger.ts";
import { notifyWebhook } from "./webhookNotifier.ts";

vi.mock("./installEnv.ts", () => ({
  getInstallEnv: async () => "https://example.invalid/hook?message=%s",
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("reports a rejected HTTP status without logging the webhook URL", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
  const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});

  await notifyWebhook("EXIT", "example", "/repo/alpha");

  expect(fetch).toHaveBeenCalledWith(expect.any(String), { signal: expect.any(AbortSignal) });
  expect(warn).toHaveBeenCalledWith("[webhook] Failed to notify EXIT: HTTP 503");
  expect(debug).not.toHaveBeenCalled();
});
