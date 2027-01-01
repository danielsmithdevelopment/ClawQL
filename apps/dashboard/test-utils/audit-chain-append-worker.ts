/** Appends to one company's audit file as the console or as the gateway, by turns of worker. */
import { Effect } from "effect";

import { runAppendWorker } from "../../../scripts/testing/audit-append/worker.mjs";
import { appendPolicyDenyAudit } from "../../../src/mcp/policy-deny-audit";
import { appendManagedAuditChainEntryEffect } from "@/lib/managed/live/audit-chain";

const orgId = process.env.AUDIT_TEST_ORG!;
const isGateway = Number(process.env.AUDIT_WORKER_LABEL!.slice(1)) % 2 === 1;

await runAppendWorker((id) =>
  isGateway
    ? appendPolicyDenyAudit({ orgId, toolName: "search", reason: id })
    : Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          entry: {
            id,
            orgId,
            time: "12:00:00",
            actor: "dana@example.com",
            action: "audit.append",
            outcome: id,
            tone: "ok",
          },
        })
      )
);
