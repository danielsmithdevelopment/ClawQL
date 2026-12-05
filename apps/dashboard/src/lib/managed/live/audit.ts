import { Effect } from "effect";

import { AUDIT_ENTRIES, AUDIT_INCIDENT } from "@/lib/managed/fixtures-ops";
import { listSupportAuditRuntimeEffect } from "@/lib/managed/live/impersonation";

export type ManagedAuditIncident = {
  readonly entryId: string;
  readonly incidentId: string;
  readonly foundAt: string;
  readonly summary: string;
  readonly explanation: string;
  readonly paymentNote: string;
};

export type ManagedAuditEntry = {
  readonly id: string;
  readonly time: string;
  readonly actor: string;
  readonly action: string;
  readonly outcome: string;
  readonly tone: "ok" | "warn" | "danger" | "neutral";
};

/**
 * List audit for one org. Runtime (impersonation / passkey) entries are
 * partitioned by orgId; fixture rows are only included when not in shared
 * multi-tenant mode without a deploy org (those routes refuse at the HTTP layer).
 */
export const listManagedAuditEffect = (input: {
  readonly orgId: string;
}): Effect.Effect<{
  readonly entries: readonly ManagedAuditEntry[];
  readonly incident: ManagedAuditIncident;
  readonly source: "live" | "fixture";
}> =>
  Effect.gen(function* () {
    const orgId = input.orgId.trim();
    const runtime = yield* listSupportAuditRuntimeEffect(orgId);
    const runtimeRows: ManagedAuditEntry[] = runtime.map((e) => ({
      id: e.id,
      time: e.time,
      actor: e.actor,
      action: e.action,
      outcome: e.outcome,
      tone: e.tone,
    }));
    // Fixture demo incident is deploy-scoped — omit from live org-partitioned lists.
    if (runtimeRows.length > 0) {
      return {
        entries: runtimeRows,
        incident: {
          entryId: AUDIT_INCIDENT.entryId,
          incidentId: AUDIT_INCIDENT.incidentId,
          foundAt: AUDIT_INCIDENT.foundAt,
          summary: AUDIT_INCIDENT.summary,
          explanation: AUDIT_INCIDENT.explanation,
          paymentNote: AUDIT_INCIDENT.paymentNote,
        },
        source: "live" as const,
      };
    }
    return {
      entries: [...AUDIT_ENTRIES],
      incident: {
        entryId: AUDIT_INCIDENT.entryId,
        incidentId: AUDIT_INCIDENT.incidentId,
        foundAt: AUDIT_INCIDENT.foundAt,
        summary: AUDIT_INCIDENT.summary,
        explanation: AUDIT_INCIDENT.explanation,
        paymentNote: AUDIT_INCIDENT.paymentNote,
      },
      source: "fixture" as const,
    };
  });
