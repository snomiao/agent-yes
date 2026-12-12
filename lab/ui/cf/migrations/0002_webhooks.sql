CREATE TABLE "webhook_endpoint" (
  "id" text NOT NULL PRIMARY KEY,
  "user_id" text NOT NULL REFERENCES "auth_user" ("id") ON DELETE CASCADE,
  "kind" text NOT NULL CHECK ("kind" IN ('github', 'custom')),
  "name" text NOT NULL,
  "repo" text,
  "filters" text NOT NULL DEFAULT '{}',
  "secret_salt" text NOT NULL,
  "previous_secret_salt" text,
  "previous_secret_valid_until" integer,
  "created_at" integer NOT NULL,
  "updated_at" integer NOT NULL,
  "deleted_at" integer
);

CREATE INDEX "webhook_endpoint_user_idx"
  ON "webhook_endpoint" ("user_id", "deleted_at", "created_at");

CREATE TABLE "webhook_api_token" (
  "id" text NOT NULL PRIMARY KEY,
  "user_id" text NOT NULL REFERENCES "auth_user" ("id") ON DELETE CASCADE,
  "token_hash" text NOT NULL UNIQUE,
  "created_at" integer NOT NULL,
  "last_used_at" integer
);

CREATE INDEX "webhook_api_token_user_idx" ON "webhook_api_token" ("user_id");

CREATE TABLE "webhook_daily_usage" (
  "user_id" text NOT NULL REFERENCES "auth_user" ("id") ON DELETE CASCADE,
  "day" text NOT NULL,
  "events" integer NOT NULL DEFAULT 0,
  PRIMARY KEY ("user_id", "day")
);

CREATE TABLE "webhook_endpoint_daily_usage" (
  "endpoint_id" text NOT NULL REFERENCES "webhook_endpoint" ("id") ON DELETE CASCADE,
  "day" text NOT NULL,
  "events" integer NOT NULL DEFAULT 0,
  PRIMARY KEY ("endpoint_id", "day")
);
