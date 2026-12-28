/**
 * Operator WORM maintenance CLI — dialect repair marker (R1/S1/T1).
 * `clawql worm repair-dialect` is the only supported writer of WORM_HASH_DIALECT_REPAIRED.
 */

import { Effect } from "effect";
import { resolveOperatorPrincipalEffect } from "clawql-api/sources";
import { createConsoleAuditEncryptedEntriesChecker } from "clawql-core";
import {
  bootProcessWormFromEnvEffect,
  getProcessWormService,
  listAssessedMismatchRows,
  findPostFixMismatchRows,
  findDialectFixedIndex,
  type WORMEntry,
} from "clawql-audit";

function inAgentHarness(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CLAWQL_IN_HARNESS?.trim() === "1" || Boolean(env.CLAWQL_HARNESS_ID?.trim());
}

export async function runWormRepairDialect(options: {
  home?: string;
  reason?: string;
  sessionId?: string;
  dryRun?: boolean;
  confirm?: boolean;
}): Promise<number> {
  if (options.home) {
    process.env.CLAWQL_HOME = options.home;
  }

  if (inAgentHarness()) {
    console.error(
      "worm repair-dialect: refused inside a harness/agent shell (S1). Run from an operator terminal without CLAWQL_HARNESS_ID / CLAWQL_IN_HARNESS."
    );
    return 1;
  }

  const svc = await Effect.runPromise(
    bootProcessWormFromEnvEffect(process.env, {
      orgCrypto: {
        env: process.env,
        hasExistingEncryptedEntries: createConsoleAuditEncryptedEntriesChecker(process.env),
      },
    }).pipe(
      Effect.catch((err) => {
        console.error(
          `worm repair-dialect: failed to boot process WORM: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        return Effect.succeed(null);
      })
    )
  );
  const trail = svc ?? getProcessWormService();
  if (!trail) {
    console.error(
      "worm repair-dialect: process WORM is not available (set CLAWQL_WORM_ENABLED=1 and CLAWQL_HOME)"
    );
    return 1;
  }

  let operatorId: string;
  try {
    const principal = await Effect.runPromise(resolveOperatorPrincipalEffect());
    operatorId = principal.id;
  } catch (err) {
    console.error(`worm repair-dialect: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const assess = await Effect.runPromise(trail.verify(undefined, { mode: "assess-broken-era" }));
  const assessed = [...(assess.mismatchedIndices ?? [])].sort((a, b) => a - b);
  const all = await Effect.runPromise(trail.query({}));
  const dialectFixedIndex = findDialectFixedIndex(all);
  const mismatchRows = listAssessedMismatchRows(all, assessed);
  const postFix = findPostFixMismatchRows(all, assessed);

  console.log(
    JSON.stringify(
      {
        assessValid: assess.valid,
        dialectFixedIndex,
        operator: operatorId,
        assessedMismatchedIndices: assessed,
        mismatches: mismatchRows,
        postFixMismatches: postFix,
        repairSegmentAt: assess.repairSegmentAt ?? null,
        dryRun: Boolean(options.dryRun),
        confirm: Boolean(options.confirm),
      },
      null,
      2
    )
  );

  if (mismatchRows.length > 0) {
    console.log("worm repair-dialect: assessed mismatches (chainIndex / type / writtenAt):");
    for (const row of mismatchRows) {
      console.log(`  ${row.chainIndex}\t${row.type}\t${row.writtenAt}`);
    }
  } else {
    console.log("worm repair-dialect: no hash mismatches (marker would record an empty list)");
  }

  if (dialectFixedIndex === null) {
    console.error(
      "worm repair-dialect: refused — chain has no WORM_DIALECT_FIXED record. Boot the fixed encoder once so the server can write it, then re-run."
    );
    return 1;
  }

  if (postFix.length > 0) {
    console.error(
      `worm repair-dialect: refused — ${postFix.length} mismatch(es) at/after WORM_DIALECT_FIXED (index ${dialectFixedIndex}) (possible post-fix tampering). Investigate; do not write a repair marker.`
    );
    return 1;
  }

  if (options.dryRun) {
    console.log("worm repair-dialect: dry-run — no marker written");
    return 0;
  }

  if (!options.confirm) {
    console.error(
      "worm repair-dialect: re-run with --confirm to write the marker (after reviewing the mismatch list above)"
    );
    return 1;
  }

  try {
    const marker: WORMEntry = await Effect.runPromise(
      trail.appendRepairMarker({
        operator: operatorId,
        reason: options.reason,
        sessionId: options.sessionId,
      })
    );
    console.log(
      JSON.stringify(
        {
          written: true,
          chainIndex: marker.chainIndex,
          id: marker.id,
          type: marker.type,
          assessedMismatchedIndices: marker.metadata?.assessedMismatchedIndices,
          repairedBy: marker.metadata?.repairedBy,
        },
        null,
        2
      )
    );
    return 0;
  } catch (err) {
    console.error(`worm repair-dialect: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
