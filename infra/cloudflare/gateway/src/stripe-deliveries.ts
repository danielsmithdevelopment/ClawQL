/**
 * One D1 row per Stripe event, or per checkout, so a delivery that failed can be retried
 * and one that worked is never applied twice. Rows with status `failed` are the operator's
 * list of payments that still need attention.
 */
import { ensureSchema } from "./tenants.js";

/** Longer than one delivery can run. After this, a claim left by a dead Worker can be taken over. */
export const DELIVERY_LEASE_MS = 60_000;

export type Delivery = { key: string; eventId: string; eventType: string };

export type DeliveryClaim =
  { state: "claimed"; attempt: number } | { state: "already_done" } | { state: "in_progress" };

export async function claimDelivery(
  db: D1Database,
  delivery: Delivery,
  now = Date.now()
): Promise<DeliveryClaim> {
  await ensureSchema(db);
  const claimed = await db
    .prepare(
      `INSERT INTO stripe_deliveries
         (delivery_key, event_id, event_type, status, attempts, lease_until, updated_at)
       VALUES (?, ?, ?, 'processing', 1, ?, ?)
       ON CONFLICT(delivery_key) DO UPDATE SET
         event_id = excluded.event_id,
         status = 'processing',
         attempts = stripe_deliveries.attempts + 1,
         lease_until = excluded.lease_until,
         updated_at = excluded.updated_at
       WHERE stripe_deliveries.status <> 'done' AND stripe_deliveries.lease_until <= ?
       RETURNING attempts`
    )
    .bind(
      delivery.key,
      delivery.eventId,
      delivery.eventType,
      now + DELIVERY_LEASE_MS,
      new Date(now).toISOString(),
      now
    )
    .first<{ attempts: number }>();
  if (claimed) return { state: "claimed", attempt: claimed.attempts };

  const row = await db
    .prepare("SELECT status FROM stripe_deliveries WHERE delivery_key = ?")
    .bind(delivery.key)
    .first<{ status: string }>();
  return { state: row?.status === "done" ? "already_done" : "in_progress" };
}

export type DeliveryOutcome =
  | { status: "done" }
  /** `mayStillRun`: Node never answered, so keep retries out until the lease ends. */
  | { status: "failed"; reason: string; mayStillRun: boolean };

/** Only the attempt that holds the claim may settle it. */
export async function settleDelivery(
  db: D1Database,
  key: string,
  attempt: number,
  outcome: DeliveryOutcome
): Promise<void> {
  const failed = outcome.status === "failed";
  await db
    .prepare(
      `UPDATE stripe_deliveries SET
         status = ?,
         last_error = ?,
         lease_until = CASE WHEN ? THEN lease_until ELSE 0 END,
         updated_at = ?
       WHERE delivery_key = ? AND attempts = ? AND status = 'processing'`
    )
    .bind(
      outcome.status,
      failed ? outcome.reason : null,
      failed && outcome.mayStillRun ? 1 : 0,
      new Date().toISOString(),
      key,
      attempt
    )
    .run();
}
