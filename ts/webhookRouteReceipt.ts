import { mkdir, readFile, rename, writeFile } from "fs/promises";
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
