-- Remote MCP relay (issue #728): OAuth 2.1 clients, codes and tokens for
-- https://agent-yes.com/mcp, and device tokens for `ay serve --mcp`.
-- Secrets are stored only as SHA-256 hashes. Every grant hangs off auth_user,
-- so removing an account removes its grants and machines.
create table "mcp_client" ("id" text not null primary key, "name" text not null, "redirectUris" text not null, "createdAt" integer not null, "lastUsedAt" integer);

create table "mcp_code" ("hash" text not null primary key, "clientId" text not null references "mcp_client" ("id") on delete cascade, "userId" text not null references "auth_user" ("id") on delete cascade, "redirectUri" text not null, "challenge" text not null, "scope" text not null, "expiresAt" integer not null);

create table "mcp_token" ("hash" text not null primary key, "kind" text not null, "clientId" text not null references "mcp_client" ("id") on delete cascade, "userId" text not null references "auth_user" ("id") on delete cascade, "scope" text not null, "grantId" text not null, "expiresAt" integer not null);

create table "mcp_device_code" ("hash" text not null primary key, "userCode" text not null unique, "name" text not null, "userId" text references "auth_user" ("id") on delete cascade, "status" text not null, "expiresAt" integer not null, "lastPollAt" integer);

create table "mcp_device" ("id" text not null primary key, "tokenHash" text not null unique, "userId" text not null references "auth_user" ("id") on delete cascade, "name" text not null, "createdAt" integer not null, "lastSeenAt" integer);

-- Fixed-window counters for the unauthenticated writes (registration, login codes).
create table "mcp_rate_limit" ("key" text not null primary key, "count" integer not null, "windowStart" integer not null);

create index "mcp_client_lastUsedAt_idx" on "mcp_client" ("lastUsedAt");

create index "mcp_rate_limit_windowStart_idx" on "mcp_rate_limit" ("windowStart");

create index "mcp_code_expiresAt_idx" on "mcp_code" ("expiresAt");

create index "mcp_token_grantId_idx" on "mcp_token" ("grantId");

create index "mcp_token_clientId_idx" on "mcp_token" ("clientId");

create index "mcp_token_expiresAt_idx" on "mcp_token" ("expiresAt");

create index "mcp_device_code_expiresAt_idx" on "mcp_device_code" ("expiresAt");

create index "mcp_device_userId_idx" on "mcp_device" ("userId");
