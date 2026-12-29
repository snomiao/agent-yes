-- Several named account tokens per user (one per machine), each revoked on its own.
ALTER TABLE "webhook_api_token"
  ADD COLUMN "name" text NOT NULL DEFAULT 'CLI token';

-- A revoked token stays as a tombstone until the live streams it authenticated
-- are closed. A tombstone authenticates nothing except a retry of its own
-- revocation, so a revocation that could not reach every hub stays retryable.
ALTER TABLE "webhook_api_token"
  ADD COLUMN "revoked_at" integer;
