import { describe, expect, it } from "vitest";
import { receiptsDelivery } from "./webhookRouteReceipt.ts";

describe("receiptsDelivery", () => {
  it("only an accepted or uncheckable delivery may advance the durable webhook cursor", () => {
    for (const ok of ["submitted", "queued", "unchecked"]) expect(receiptsDelivery(ok)).toBe(true);
    // No evidence either way (unconfirmed) or not submitted: the batch must be retried.
    for (const no of ["unconfirmed", "not-submitted", "", "anything-else"])
      expect(receiptsDelivery(no)).toBe(false);
  });
});
