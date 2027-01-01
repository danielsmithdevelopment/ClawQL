/** What an operator sees when the record of a tool call could not be saved. */

import { recordAuditRecordUnsavedMetric } from "../observability/launch-metrics.js";

const MESSAGE_EVERY_MS = 1_000;
/** How long after a failure the health answer says "degraded". */
const DEGRADED_MS = 10 * 60_000;

export type ToolCallAuditHealth = {
  readonly status: "ok" | "degraded";
  /** Records that were not saved since this process started. */
  readonly unsaved: number;
  readonly lastFailure: {
    readonly at: string;
    readonly store: "worm" | "chain";
    readonly reason: string;
  } | null;
};

let unsaved = 0;
let lastFailure: ToolCallAuditHealth["lastFailure"] = null;
let lastFailureMs = Number.NEGATIVE_INFINITY;
let printedMs = Number.NEGATIVE_INFINITY;
let notPrinted = 0;

function errorText(error: Error): string {
  const cause = error.cause instanceof Error ? error.cause.message : "";
  return (cause && !error.message.includes(cause) ? `${error.message}: ${cause}` : error.message)
    .replace(/\s+/g, " ")
    .slice(0, 300);
}

export function reportUnsavedToolCall(store: "worm" | "chain", error: Error): void {
  unsaved += 1;
  lastFailureMs = Date.now();
  lastFailure = { at: new Date().toISOString(), store, reason: errorText(error) };
  recordAuditRecordUnsavedMetric("gateway");
  if (lastFailureMs - printedMs < MESSAGE_EVERY_MS) {
    notPrinted += 1;
    return;
  }
  const others = notPrinted > 0 ? ` (and ${notPrinted} before it)` : "";
  console.error(
    `[clawql-audit] a tool call record was not saved in the ${store === "worm" ? "WORM trail" : "company audit log"}${others}: ${lastFailure.reason}`
  );
  printedMs = lastFailureMs;
  notPrinted = 0;
}

export function toolCallAuditHealth(): ToolCallAuditHealth {
  return {
    status: Date.now() - lastFailureMs < DEGRADED_MS ? "degraded" : "ok",
    unsaved,
    lastFailure,
  };
}

export function resetToolCallAuditHealthForTests(): void {
  unsaved = 0;
  lastFailure = null;
  lastFailureMs = Number.NEGATIVE_INFINITY;
  printedMs = Number.NEGATIVE_INFINITY;
  notPrinted = 0;
}
