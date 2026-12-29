-- Sign-in only needs the Google identity, and the Worker now refuses to store
-- provider tokens (see databaseHooks in auth.ts). Clear the tokens that earlier
-- deploys stored. One-way data change: nothing reads these columns, and the
-- cleared access tokens would have expired within an hour anyway.
UPDATE "auth_account"
SET "accessToken" = NULL,
    "refreshToken" = NULL,
    "idToken" = NULL,
    "accessTokenExpiresAt" = NULL,
    "refreshTokenExpiresAt" = NULL
WHERE "accessToken" IS NOT NULL
   OR "refreshToken" IS NOT NULL
   OR "idToken" IS NOT NULL
   OR "accessTokenExpiresAt" IS NOT NULL
   OR "refreshTokenExpiresAt" IS NOT NULL;
