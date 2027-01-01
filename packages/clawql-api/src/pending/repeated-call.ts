/**
 * What happens when an agent sends a call that it has sent before in the same session.
 */

import { blocksSession, type PendingExecutionRecord } from "./pending-execution-types.js";

/** An agent hears how a request ended only this long. Later, the same call is a new request. */
export const REPORT_WITHIN_MS = 24 * 60 * 60 * 1000;

export type RepeatedCall =
  /** Nothing earlier answers it: hold it. */
  | { readonly kind: "new" }
  /** The earlier request still stands. */
  | { readonly kind: "same"; readonly record: PendingExecutionRecord }
  /** The earlier request has ended and the agent has not heard how. Told once. */
  | { readonly kind: "ended"; readonly record: PendingExecutionRecord };

const createdAt = (record: PendingExecutionRecord): number => Date.parse(record.createdAt) || 0;

/** `earlier`: every held call with the same arguments from the same session. */
export function answerRepeatedCall(
  earlier: readonly PendingExecutionRecord[],
  nowMs: number
): RepeatedCall {
  const newest = [...earlier].sort((a, b) => createdAt(b) - createdAt(a));
  // Gateway clocks can differ a little, so a standing request wins over the newest one.
  const standing =
    newest.find(blocksSession) ??
    newest.find((r) => r.status === "pending" && Date.parse(r.expiresAt) > nowMs);
  if (standing) return { kind: "same", record: standing };
  const last = newest[0];
  if (last?.status !== "declined" || last.reportedAt) return { kind: "new" };
  const endedAt = Date.parse(last.completedAt ?? last.createdAt);
  return nowMs - endedAt < REPORT_WITHIN_MS ? { kind: "ended", record: last } : { kind: "new" };
}
