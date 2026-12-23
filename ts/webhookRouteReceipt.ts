import { mkdir, readdir, readFile, rename, unlink, writeFile } from "fs/promises";
import path from "path";
import { agentYesHome } from "./agentYesHome.ts";

export interface WebhookRouteReceiptRef {
  routeId: string;
  batchId: string;
}

interface WebhookRouteReceipt extends WebhookRouteReceiptRef {
  deliveredAt: number;
}

const SAFE_PART = /^[A-Za-z0-9_-]{1,128}$/u;

/** Parse the private receipt handle passed from a route to `ay send`. */
export function parseWebhookRouteReceipt(value: string): WebhookRouteReceiptRef {
  const [routeId, batchId, extra] = value.split(":");
  if (
    !routeId ||
    !batchId ||
    extra !== undefined ||
    !SAFE_PART.test(routeId) ||
    !SAFE_PART.test(batchId)
  ) {
    throw new Error("ay send: invalid internal webhook route receipt");
  }
  return { routeId, batchId };
}

function receiptPath(ref: WebhookRouteReceiptRef): string {
  return path.join(agentYesHome(), "webhooks", ref.routeId, "receipts", `${ref.batchId}.json`);
}

/** Persist proof that the pointer left ay's parked queue and reached the target CLI. */
export async function writeWebhookRouteReceipt(ref: WebhookRouteReceiptRef): Promise<void> {
  const file = receiptPath(ref);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const value: WebhookRouteReceipt = { ...ref, deliveredAt: Date.now() };
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
  await rename(tmp, file);
}

export async function readWebhookRouteReceipt(
  ref: WebhookRouteReceiptRef,
): Promise<WebhookRouteReceipt | null> {
  const raw = await readFile(receiptPath(ref), "utf8").catch(() => null);
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as Partial<WebhookRouteReceipt>;
    return value.routeId === ref.routeId &&
      value.batchId === ref.batchId &&
      typeof value.deliveredAt === "number"
      ? (value as WebhookRouteReceipt)
      : null;
  } catch {
    return null;
  }
}

/** Remove a committed receipt; a missing file is fine. */
export async function removeWebhookRouteReceipt(ref: WebhookRouteReceiptRef): Promise<void> {
  await unlink(receiptPath(ref)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

/** Delete receipt files (and stray temp files) whose batch is not `keepBatchId`. */
export async function sweepWebhookRouteReceipts(
  routeId: string,
  keepBatchId?: string,
): Promise<number> {
  const dir = path.dirname(receiptPath({ routeId, batchId: "x" }));
  const names = await readdir(dir).catch(() => [] as string[]);
  let removed = 0;
  for (const name of names) {
    // Keep the active batch's receipt and its in-progress temp files (<id>.json.<pid>.tmp).
    if (keepBatchId && (name === `${keepBatchId}.json` || name.startsWith(`${keepBatchId}.json.`)))
      continue;
    await unlink(path.join(dir, name)).then(
      () => removed++,
      () => undefined,
    );
  }
  return removed;
}

/**
 * May a delivery with this submission outcome advance the durable webhook cursor?
 * Only an outcome the target accepted (submitted, or queued inside the CLI) or one that
 * cannot be checked by design (`unchecked`). `not-submitted` and `unconfirmed` (no
 * evidence either way) must stay unreceipted so the batch is retried.
 */
export function receiptsDelivery(submission: string): boolean {
  return submission === "submitted" || submission === "queued" || submission === "unchecked";
}
