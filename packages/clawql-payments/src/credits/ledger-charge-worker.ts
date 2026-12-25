import { appendCreditEntry } from "./ledger.js";

const tenantId = process.env.CLAWQL_LEDGER_TENANT ?? "";
const deltaCents = Number(process.env.CLAWQL_LEDGER_DELTA ?? "0");
await appendCreditEntry({ tenantId, kind: "debit", deltaCents }, process.env);
