/**
 * Which audit entries become rows of the accounting export.
 *
 * One payout writes several entries. It gets one expense row, dated when it was sent. The date must
 * not depend on entries that arrive later, or the same payout could be booked in two periods.
 */
import type { PaymentEventKind, PaymentWormEntry } from "../audit/events.js";
import { resolveEntryAccounting } from "./classify.js";
import type { PaymentAccounting } from "./types.js";

export type BookedEntry = {
  readonly entry: PaymentWormEntry;
  readonly accounting: PaymentAccounting;
};

/** The first of these that exists is the row of the payout. */
const PAYOUT_KINDS: readonly PaymentEventKind[] = [
  "COMPENSATION_CASHOUT_COMPLETED",
  "PAYOUT_PAID",
  "PAYOUT_INITIATED",
];

/** These have an amount, but no money moved. */
const NOTHING_MOVED: ReadonlySet<PaymentEventKind> = new Set<PaymentEventKind>([
  "COMPENSATION_DEPOSIT_STAGED",
  "COMPENSATION_DEPOSIT_FAILED",
  "COMPENSATION_CASHOUT_STAGED",
  "COMPENSATION_CASHOUT_FAILED",
]);

const byTime = (a: PaymentWormEntry, b: PaymentWormEntry) => a.ts.localeCompare(b.ts);

export function bookEntries(entries: readonly PaymentWormEntry[]): BookedEntry[] {
  const booked: BookedEntry[] = [];
  const payouts = new Map<string, PaymentWormEntry[]>();
  for (const entry of entries) {
    const id = entry.payload.resource;
    const isPayout = PAYOUT_KINDS.includes(entry.action) || entry.action === "PAYOUT_FAILED";
    if (isPayout && id) payouts.set(id, [...(payouts.get(id) ?? []), entry]);
    else if (!NOTHING_MOVED.has(entry.action)) {
      booked.push({ entry, accounting: resolveEntryAccounting(entry) });
    }
  }
  for (const [id, group] of payouts) booked.push(...bookPayout(id, group.sort(byTime)));
  return booked;
}

function bookPayout(id: string, group: readonly PaymentWormEntry[]): BookedEntry[] {
  if (/^(po_dry_|0xdry)/.test(id)) return [];
  const sent = group.filter((entry) => PAYOUT_KINDS.includes(entry.action));
  const best = PAYOUT_KINDS.map((kind) => sent.find((entry) => entry.action === kind)).find(
    Boolean
  );
  if (!best) return [];
  const party = sent.map((entry) => resolveEntryAccounting(entry).counterpartyId).find(Boolean);
  // Stripe moves a balance to its owner's own bank account. The payout was the transfer before it.
  if (id.startsWith("po_") && !party) return [];

  const accounting = { ...resolveEntryAccounting(best), counterpartyId: party };
  const first = sent[0]!;
  const rows: BookedEntry[] = [
    { entry: { ...best, ts: first.ts, correlationId: first.correlationId }, accounting },
  ];

  const full = best.payload.amount_usd ?? 0;
  let back = 0;
  for (const entry of group.filter((one) => one.action === "PAYOUT_FAILED")) {
    const known = entry.payload.amount_reversed_usd;
    // Stripe gives the total so far, so only what is new counts.
    const more = Math.round((Math.min(known ?? full, full) - back) * 100) / 100;
    if (more <= 0) continue;
    back += more;
    rows.push({
      entry: {
        ...entry,
        summary: `Payout ${id} reversed $${more.toFixed(2)}${
          known === undefined ? " (the full amount is assumed, check it in Stripe)" : ""
        }`,
        payload: { ...entry.payload, amount_usd: more },
      },
      accounting: { ...accounting, direction: "inflow" },
    });
  }
  return rows;
}
