import { runAppendWorker } from "../../../scripts/testing/audit-append/worker.mjs";
import { buildStripeInvoicePaidEntry } from "../src/audit/events.js";
import { createPaymentAuditStore } from "../src/audit/factory.js";

const store = createPaymentAuditStore();

await runAppendWorker((id) =>
  store.append(buildStripeInvoicePaidEntry({ tenantId: id, amountUsd: 1 }))
);
