import { Effect } from "effect";

import { readManagedDataSource } from "@/lib/managed/data-source";
import { isSharedMultiTenantWithoutDeployOrg } from "@/lib/managed/deploy-scoped";
import { AUDIT_ENTRIES, AUDIT_INCIDENT } from "@/lib/managed/fixtures-ops";
import {
  fixtureAuditChainUnverified,
  hydrateRawAuditRecordsEffect,
  loadRawManagedAuditChainRecordsEffect,
  verifyManagedAuditChainEffect,
  type ManagedAuditChainRawRecord,
  type ManagedAuditChainStatus,
} from "@/lib/managed/live/audit-chain";
import {
  loadAuditDisplayResolutionContextEffect,
  resolveAuditEntryForDisplay,
} from "@/lib/managed/live/audit-document-resolve";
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
  /** Full date and time. Absent only for a row that has not reached the durable log yet. */
  readonly writtenAt?: string;
  readonly actor: string;
  readonly action: string;
  readonly outcome: string;
  readonly tone: "ok" | "warn" | "danger" | "neutral";
  readonly documentTitle?: string;
  readonly privateRedacted?: boolean;
  readonly decryptionFailed?: boolean;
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

/** All other entries, and the newest `max` tool calls. */
function limitToolEntries(
  records: readonly ManagedAuditChainRawRecord[],
  max: number
): readonly ManagedAuditChainRawRecord[] {
  let left = max;
  return records
    .toReversed()
    .filter((record) => !record.action.startsWith("tool.") || (left -= 1) >= 0)
    .reverse();
}

/**
 * List audit for one org. Runtime (impersonation / passkey) entries are
 * partitioned by orgId. Live responses always include a **fresh** hash-chain
 * verification (`chain.verifiedAt`) — never a static green label.
 *
 * Resolves opaque `noteId` references to current document titles or
 * `"Deleted document"` when erased, and omits details about other users'
 * private items (T43) when `requesterUserId` is supplied.
 */
export const listManagedAuditEffect = (input: {
  readonly orgId: string;
  readonly requesterUserId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  /** Leave out older tool calls above this number. Without it, all are listed. */
  readonly maxToolEntries?: number;
}): Effect.Effect<{
  readonly entries: readonly ManagedAuditEntry[];
  readonly incident: ManagedAuditIncident | null;
  readonly chain: ManagedAuditChainStatus;
  readonly source: "live" | "fixture";
  /** Older tool calls that are in the log but not in `entries`. */
  readonly olderToolEntries: number;
}> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.orgId.trim();
    const resolutionCtx = yield* loadAuditDisplayResolutionContextEffect({ orgId, env });

    const runtime = yield* listSupportAuditRuntimeEffect(orgId, env);
    const runtimeRows: ManagedAuditEntry[] = runtime.map((e) =>
      resolveAuditEntryForDisplay(
        {
          id: e.id,
          time: e.time,
          actor: e.actor,
          action: e.action,
          outcome: e.outcome,
          tone: e.tone,
          noteId: e.noteId,
          privateOwnerUserId: e.privateOwnerUserId,
          privateItem: e.privateItem,
          details: e.details,
        },
        resolutionCtx,
        input.requesterUserId
      )
    );

    // Loaded once: the check needs the whole chain, the list only a part of it.
    const chainRecords = yield* loadRawManagedAuditChainRecordsEffect({ orgId, env }).pipe(
      Effect.orElseSucceed(() => undefined)
    );
    const listed = limitToolEntries(chainRecords ?? [], input.maxToolEntries ?? Infinity);
    const olderToolEntries = (chainRecords?.length ?? 0) - listed.length;
    const durable: ManagedAuditEntry[] = (yield* hydrateRawAuditRecordsEffect({
      orgId,
      env,
      rawRecords: listed,
    }))
      .toReversed()
      .map((e) => ({
        ...resolveAuditEntryForDisplay(e, resolutionCtx, input.requesterUserId),
        writtenAt: e.writtenAt,
      }));

    // Prefer durable (hash-chained) rows; prepend any in-memory runtime ids not yet on disk.
    const durableIds = new Set(durable.map((e) => e.id));
    const merged = [...runtimeRows.filter((e) => !durableIds.has(e.id)), ...durable];

    const refuseFixture =
      isSharedMultiTenantWithoutDeployOrg(env) || readManagedDataSource(env) === "live";

    if (refuseFixture) {
      const chain = yield* verifyManagedAuditChainEffect({
        orgId,
        env,
        loadedRecords: chainRecords,
      });
      return {
        entries: merged,
        incident: null,
        chain,
        source: "live" as const,
        olderToolEntries,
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
        olderToolEntries: 0,
      };
    }

    if (merged.length > 0) {
      const chain = yield* verifyManagedAuditChainEffect({
        orgId,
        env,
        loadedRecords: chainRecords,
      });
      return {
        entries: merged,
        incident: null,
        chain,
        source: "live" as const,
        olderToolEntries,
      };
    }

    return {
      entries: [...AUDIT_ENTRIES],
      incident: fixtureIncident(),
      chain: fixtureAuditChainUnverified(),
      source: "fixture" as const,
        olderToolEntries: 0,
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
