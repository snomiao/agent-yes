import type { D1Database } from "@better-auth/core";

export type WebhookEndpointRow = {
  id: string;
  user_id: string;
  kind: "github" | "custom";
  name: string;
  repo: string | null;
  filters: string;
  secret_salt: string;
  previous_secret_salt: string | null;
  previous_secret_valid_until: number | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
};

export async function dbRows<T>(db: D1Database, query: string, ...values: unknown[]): Promise<T[]> {
  const result = await db
    .prepare(query)
    .bind(...values)
    .all();
  return (result.results ?? []) as T[];
}

export async function dbFirst<T>(
  db: D1Database,
  query: string,
  ...values: unknown[]
): Promise<T | null> {
  return (await dbRows<T>(db, query, ...values))[0] ?? null;
}

export async function activeEndpoint(
  db: D1Database,
  id: string,
): Promise<WebhookEndpointRow | null> {
  return dbFirst<WebhookEndpointRow>(
    db,
    `SELECT id, user_id, kind, name, repo, filters, secret_salt,
            previous_secret_salt, previous_secret_valid_until,
            created_at, updated_at, deleted_at
       FROM webhook_endpoint
      WHERE id = ? AND deleted_at IS NULL`,
    id,
  );
}
