import { Effect } from "effect";

import { readManagedDataSource } from "@/lib/managed/data-source";
import { isSharedMultiTenantWithoutDeployOrg } from "@/lib/managed/deploy-scoped";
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

function fixtureIncident(): ManagedAuditIncident {
  return {
    entryId: AUDIT_INCIDENT.entryId,
    incidentId: AUDIT_INCIDENT.incidentId,
    foundAt: AUDIT_INCIDENT.foundAt,
    summary: AUDIT_INCIDENT.summary,
    explanation: AUDIT_INCIDENT.explanation,
    paymentNote: AUDIT_INCIDENT.paymentNote,
  };
}

/**
 * List audit for one org. Runtime (impersonation / passkey) entries are
 * partitioned by orgId.
 *
 * Shared multi-tenant and explicit live data source never fall back to the
 * Acme fixture rows / sample incident — return that org's runtime list only
 * (possibly empty). Fixture fallback stays for single-tenant demo deploys.
 */
export const listManagedAuditEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{
  readonly entries: readonly ManagedAuditEntry[];
  readonly incident: ManagedAuditIncident | null;
  readonly source: "live" | "fixture";
}> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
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

    const refuseFixture =
      isSharedMultiTenantWithoutDeployOrg(env) || readManagedDataSource(env) === "live";

    if (refuseFixture) {
      return {
        entries: runtimeRows,
        incident: null,
        source: "live" as const,
      };
    }

    if (runtimeRows.length > 0) {
      return {
        entries: runtimeRows,
        incident: null,
        source: "live" as const,
      };
    }

    return {
      entries: [...AUDIT_ENTRIES],
      incident: fixtureIncident(),
      source: "fixture" as const,
    };
  });
