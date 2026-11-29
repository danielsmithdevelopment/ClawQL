/**
 * Operator WORM maintenance CLI — dialect repair marker (R1).
 * `clawql worm repair-dialect` is the only supported writer of WORM_HASH_DIALECT_REPAIRED.
 */

import { Effect } from "effect";
import { bootProcessWormFromEnvEffect, getProcessWormService, type WORMEntry } from "clawql-audit";

export async function runWormRepairDialect(options: {
  home?: string;
  reason?: string;
  sessionId?: string;
  dryRun?: boolean;
}): Promise<number> {
  if (options.home) {
    process.env.CLAWQL_HOME = options.home;
  }

  const svc = await Effect.runPromise(
    bootProcessWormFromEnvEffect().pipe(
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

  const assess = await Effect.runPromise(trail.verify(undefined, { mode: "assess-broken-era" }));
  const assessed = [...(assess.mismatchedIndices ?? [])].sort((a, b) => a - b);
  console.log(
    JSON.stringify(
      {
        assessValid: assess.valid,
        assessedMismatchedIndices: assessed,
        repairSegmentAt: assess.repairSegmentAt ?? null,
        dryRun: Boolean(options.dryRun),
      },
      null,
      2
    )
  );

  if (options.dryRun) {
    console.log("worm repair-dialect: dry-run — no marker written");
    return 0;
  }

  try {
    const marker: WORMEntry = await Effect.runPromise(
      trail.appendRepairMarker({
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
