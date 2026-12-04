ALTER TABLE "webhook_api_token"
  ADD COLUMN "name" text NOT NULL DEFAULT 'CLI token';
