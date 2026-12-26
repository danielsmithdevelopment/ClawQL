import { Effect } from "effect";

import { readManagedDataSource } from "@/lib/managed/data-source";
import { isSharedMultiTenantWithoutDeployOrg } from "@/lib/managed/deploy-scoped";
import { AUDIT_ENTRIES, AUDIT_INCIDENT } from "@/lib/managed/fixtures-ops";
import {
  fixtureAuditChainUnverified,
  loadManagedAuditChainRecordsEffect,
  verifyManagedAuditChainEffect,
  type ManagedAuditChainStatus,
} from "@/lib/managed/live/audit-chain";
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

export type { ManagedAuditChainStatus };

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

function chainRecordsToEntries(
  records: readonly {
    readonly id: string;
    readonly time: string;
    readonly actor: string;
    readonly action: string;
    readonly outcome: string;
    readonly tone: "ok" | "warn" | "danger" | "neutral";
  }[]
): ManagedAuditEntry[] {
  // Newest first for the console feed.
  return [...records].reverse().map((e) => ({
    id: e.id,
    time: e.time,
    actor: e.actor,
    action: e.action,
    outcome: e.outcome,
    tone: e.tone,
  }));
}

/**
 * List audit for one org. Runtime (impersonation / passkey) entries are
 * partitioned by orgId. Live responses always include a **fresh** hash-chain
 * verification (`chain.verifiedAt`) — never a static green label.
 *
 * Shared multi-tenant and explicit live data source never fall back to the
 * Acme fixture rows / sample incident — return that org's trail only
 * (possibly empty). Fixture fallback stays for single-tenant demo deploys.
 */
export const listManagedAuditEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{
  readonly entries: readonly ManagedAuditEntry[];
  readonly incident: ManagedAuditIncident | null;
  readonly chain: ManagedAuditChainStatus;
  readonly source: "live" | "fixture";
}> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.orgId.trim();
    const runtime = yield* listSupportAuditRuntimeEffect(orgId, env);
    const runtimeRows: ManagedAuditEntry[] = runtime.map((e) => ({
      id: e.id,
      time: e.time,
      actor: e.actor,
      action: e.action,
      outcome: e.outcome,
      tone: e.tone,
    }));

    const durable = yield* loadManagedAuditChainRecordsEffect({ orgId, env }).pipe(
      Effect.map((records) => chainRecordsToEntries(records)),
      Effect.catch(() => Effect.succeed([] as ManagedAuditEntry[]))
    );

    // Prefer durable (hash-chained) rows; prepend any in-memory runtime ids not yet on disk.
    const durableIds = new Set(durable.map((e) => e.id));
    const merged = [...runtimeRows.filter((e) => !durableIds.has(e.id)), ...durable];

    const refuseFixture =
      isSharedMultiTenantWithoutDeployOrg(env) || readManagedDataSource(env) === "live";

    if (refuseFixture) {
      const chain = yield* verifyManagedAuditChainEffect({ orgId, env });
      return {
        entries: merged,
        incident: null,
        chain,
        source: "live" as const,
      };
    }

    // Explicit fixture (single-tenant demo): never claim "live" from leftover durable
    // chain files under a shared CLAWQL_HOME — keep Acme rows + unverified chain.
    if (readManagedDataSource(env) === "fixture") {
      return {
        entries: [...AUDIT_ENTRIES],
        incident: fixtureIncident(),
        chain: fixtureAuditChainUnverified(),
        source: "fixture" as const,
      };
    }

    if (merged.length > 0) {
      const chain = yield* verifyManagedAuditChainEffect({ orgId, env });
      return {
        entries: merged,
        incident: null,
        chain,
        source: "live" as const,
      };
    }

    return {
      entries: [...AUDIT_ENTRIES],
      incident: fixtureIncident(),
      chain: fixtureAuditChainUnverified(),
      source: "fixture" as const,
    };
  });

/**
 * Explicit "Verify chain now" — runs a real hash-chain check and stamps
 * `verifiedAt`. Fixture demos stay unverified (never a green live claim).
 */
export const verifyManagedAuditNowEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Override clock for tests. */
  readonly now?: () => Date;
}): Effect.Effect<{
  readonly chain: ManagedAuditChainStatus;
  readonly source: "live" | "fixture";
}> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (readManagedDataSource(env) === "fixture") {
      return {
        chain: fixtureAuditChainUnverified(),
        source: "fixture" as const,
      };
    }
    const chain = yield* verifyManagedAuditChainEffect({
      orgId: input.orgId,
      env,
      now: input.now,
    });
    return { chain, source: "live" as const };
  });
