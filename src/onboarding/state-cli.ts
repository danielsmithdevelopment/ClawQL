/**
 * `clawql state migrate --from-files` — copy JSON object stores into Postgres.
 * Customer-facing name after the CLI alias lands: `ontologiql state migrate`.
 */

import { migrateJsonStateFromFiles } from "clawql-core";

export type StateCliOptions = {
  readonly fromFiles?: boolean;
  readonly dryRun?: boolean;
  readonly home?: string;
  readonly json?: boolean;
};

export async function runStateMigrate(options: StateCliOptions): Promise<number> {
  if (!options.fromFiles) {
    console.error("Usage: ontologiql state migrate --from-files [--dry-run] [--home DIR] [--json]");
    return 1;
  }
  try {
    const result = await migrateJsonStateFromFiles({
      home: options.home,
      dryRun: options.dryRun,
    });
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const mode = result.dryRun ? "dry-run" : "migrate";
      console.log(`state ${mode}: ${result.stores.length} store(s)`);
      for (const store of result.stores) {
        if (store.skipped) {
          console.log(`  skip ${store.path} (${store.skipped})`);
          continue;
        }
        const org = store.orgId ?? "(none)";
        const note = store.alreadyMigrated ? " (already in Postgres, not changed)" : "";
        console.log(`  ${store.path} org=${org} count=${store.count} hash=${store.hash}${note}`);
      }
      for (const path of result.repaired) {
        console.log(`  ${result.dryRun ? "would unlock" : "unlocked"} ${path}`);
      }
    }
    return 0;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    console.error(`[clawql] state migrate failed: ${message}`);
    return 1;
  }
}
