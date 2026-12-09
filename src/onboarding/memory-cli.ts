/**
 * `clawql memory` — thin wrapper over clawql-memory OKF vault ops.
 */

import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { Effect } from "effect";
import {
  memoryDbSyncEnabled,
  rebuildMemoryDbForVaultScanRootEffect,
} from "clawql-memory/db/memory-db";
import { updateProviderIndexPageEffect } from "clawql-memory/vault/provider-index";
import { withVaultWriteLockEffect } from "clawql-memory/vault/utils";
import {
  lintVaultOkf,
  migrateVaultToOkfV02,
  queryVaultOkf,
  type VaultOpsOptions,
} from "clawql-memory/okf";

export type MemoryCliOptions = {
  vault?: string;
  scanRoot?: string;
  dryRun?: boolean;
  json?: boolean;
  checkStale?: boolean;
  requireWormRef?: boolean;
  openPrs?: boolean;
  filter?: string;
  okfVersion?: string;
};

function toOps(opts: MemoryCliOptions): VaultOpsOptions {
  return {
    vault: opts.vault?.trim() ? resolve(opts.vault.trim()) : undefined,
    scanRoot: opts.scanRoot,
    dryRun: opts.dryRun,
    json: opts.json,
    checkStale: opts.checkStale !== false,
    requireWormRef: opts.requireWormRef,
    openPrs: opts.openPrs,
    filter: opts.filter,
    okfVersion: opts.okfVersion ?? "0.2",
  };
}

export async function runMemoryLint(opts: MemoryCliOptions): Promise<number> {
  const result = await lintVaultOkf(toOps(opts));
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `memory lint: ${result.scanned} file(s), ${result.issues.length} issue(s), ${result.stalePaths.length} stale`
    );
    for (const issue of result.issues) {
      console.log(
        `${issue.severity.toUpperCase()} ${issue.path ?? "?"}: [${issue.code}] ${issue.message}`
      );
    }
    if (result.openPrBodies?.length) {
      console.log(`\n--open-prs: ${result.openPrBodies.length} suggested review PR(s)`);
      for (const pr of result.openPrBodies) {
        console.log(`---\n# ${pr.title}\n${pr.body}\n`);
      }
    }
    console.log(result.ok ? "OK" : "FAILED");
  }
  return result.ok ? 0 : 1;
}

export async function runMemoryMigrate(opts: MemoryCliOptions): Promise<number> {
  const result = await migrateVaultToOkfV02(toOps(opts));
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `memory migrate okf ${opts.okfVersion ?? "0.2"}: scanned ${result.scanned}, migrated ${result.migrated}, unchanged ${result.unchanged}, skippedPolicy ${result.skippedPolicy}, skippedConcurrent ${result.skippedConcurrent}, skippedEncrypted ${result.skippedEncrypted}${result.dryRun ? " (dry-run)" : ""}`
    );
  }
  return 0;
}

export async function runMemoryQuery(opts: MemoryCliOptions): Promise<number> {
  if (!opts.filter?.trim()) {
    console.error(
      "Usage: clawql memory query --filter 'verified.by != human AND type == decision'"
    );
    return 1;
  }
  const result = await queryVaultOkf(toOps(opts));
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`memory query: ${result.count} match(es)`);
    for (const row of result.rows) {
      console.log(
        `${row.path}\ttype=${row.type ?? ""}\tstatus=${row.status ?? ""}\tverified.by=${row.verifiedBy ?? ""}`
      );
    }
  }
  return 0;
}

export type MemoryRebuildReport = {
  ok: true;
  vault: string;
  catalog: "rebuilt" | "skipped";
  memoryDb: "rebuilt" | "skipped";
  /** Notes listed under the scan root but unreadable during rebuild (omitted from memory.db). */
  skippedNotes?: number;
};

/** `--vault` wins; otherwise `CLAWQL_OBSIDIAN_VAULT_PATH`. */
export function resolveMemoryVaultRoot(opts: MemoryCliOptions): string {
  const fromOpts = opts.vault?.trim();
  if (fromOpts) return resolve(fromOpts);
  const env = process.env.CLAWQL_OBSIDIAN_VAULT_PATH?.trim();
  if (env) return resolve(env);
  throw new Error("Vault path required: pass --vault DIR or set CLAWQL_OBSIDIAN_VAULT_PATH");
}

function memoryRebuildError(cause: unknown): Error {
  if (cause && typeof cause === "object" && "reason" in cause) {
    const reason = (cause as { reason?: unknown }).reason;
    if (typeof reason === "string" && reason.trim()) return new Error(reason);
  }
  if (cause instanceof Error) return cause;
  return new Error(String(cause));
}

type RebuildEnvSnapshot = {
  vault: string | undefined;
  scan: string | undefined;
  scanOverridden: boolean;
};

/**
 * `memory.db` sync is gated on `CLAWQL_OBSIDIAN_VAULT_PATH` (`memoryDbSyncEnabled`),
 * and the catalog scan root is `CLAWQL_MEMORY_RECALL_SCAN_ROOT`. Pin both for the
 * command so `--vault` / `--scan-root` reach the rebuild APIs, then restore.
 */
function withRebuildEnv<A, E, R>(
  vault: string,
  scanRoot: string | undefined,
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync((): RebuildEnvSnapshot => {
      const snap: RebuildEnvSnapshot = {
        vault: process.env.CLAWQL_OBSIDIAN_VAULT_PATH,
        scan: process.env.CLAWQL_MEMORY_RECALL_SCAN_ROOT,
        scanOverridden: scanRoot !== undefined,
      };
      process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vault;
      if (scanRoot !== undefined) process.env.CLAWQL_MEMORY_RECALL_SCAN_ROOT = scanRoot;
      return snap;
    }),
    () => effect,
    (snap) =>
      Effect.sync(() => {
        if (snap.vault === undefined) delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
        else process.env.CLAWQL_OBSIDIAN_VAULT_PATH = snap.vault;
        if (!snap.scanOverridden) return;
        if (snap.scan === undefined) delete process.env.CLAWQL_MEMORY_RECALL_SCAN_ROOT;
        else process.env.CLAWQL_MEMORY_RECALL_SCAN_ROOT = snap.scan;
      })
  );
}

/**
 * Full catalog + `memory.db` rebuild.
 * Builds a fresh `memory.db` (temp → full sync → atomic rename) under the vault
 * lock, then `updateProviderIndexPage` with no mutations re-reads every note title.
 */
export function rebuildMemoryCatalogAndDbEffect(
  opts: MemoryCliOptions
): Effect.Effect<MemoryRebuildReport, Error> {
  return Effect.gen(function* () {
    const vault = yield* Effect.try({
      try: () => resolveMemoryVaultRoot(opts),
      catch: (cause) => memoryRebuildError(cause),
    });
    yield* Effect.tryPromise({
      try: async () => {
        const info = await stat(vault);
        if (!info.isDirectory()) {
          throw new Error(`Vault path is not a directory: ${vault}`);
        }
      },
      catch: (cause) => {
        const err = memoryRebuildError(cause);
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return new Error(`Vault directory not found: ${vault}`);
        }
        return err;
      },
    });

    return yield* withRebuildEnv(
      vault,
      opts.scanRoot,
      Effect.gen(function* () {
        const memoryDb: MemoryRebuildReport["memoryDb"] = memoryDbSyncEnabled()
          ? "rebuilt"
          : "skipped";
        const catalog: MemoryRebuildReport["catalog"] =
          process.env.CLAWQL_MEMORY_INDEX_PAGE?.trim() === "0" ? "skipped" : "rebuilt";
        let skippedNotes = 0;
        // Fresh DB + catalog under one vault lock (DD7; lock is not reentrant).
        yield* withVaultWriteLockEffect(vault, () =>
          Effect.gen(function* () {
            if (memoryDb === "rebuilt") {
              const rebuilt = yield* rebuildMemoryDbForVaultScanRootEffect(vault).pipe(
                Effect.mapError((err) => memoryRebuildError(err))
              );
              skippedNotes = rebuilt.skipped;
            }
            // No lexicalUpserts / lexicalDeletes — cold title re-read (S2 full rebuild).
            yield* updateProviderIndexPageEffect(vault);
          })
        ).pipe(Effect.mapError((err) => memoryRebuildError(err)));
        const report: MemoryRebuildReport = {
          ok: true,
          vault,
          catalog,
          memoryDb,
          ...(skippedNotes > 0 ? { skippedNotes } : {}),
        };
        return report;
      })
    );
  });
}

/** Promise façade for the `clawql` CLI host boundary. */
export async function runMemoryRebuild(opts: MemoryCliOptions): Promise<number> {
  return Effect.runPromise(
    rebuildMemoryCatalogAndDbEffect(opts).pipe(
      Effect.match({
        onFailure: (err) => {
          console.error(err.message);
          return 1;
        },
        onSuccess: (report) => {
          if (opts.json) {
            console.log(JSON.stringify(report, null, 2));
          } else {
            const catalogNote = report.catalog === "skipped" ? " (CLAWQL_MEMORY_INDEX_PAGE=0)" : "";
            const dbNote = report.memoryDb === "skipped" ? " (CLAWQL_MEMORY_DB=0)" : "";
            const skippedNote =
              report.skippedNotes && report.skippedNotes > 0
                ? ` skipped=${report.skippedNotes}`
                : "";
            console.log(
              `memory rebuild: catalog=${report.catalog}${catalogNote} memory.db=${report.memoryDb}${dbNote}${skippedNote}`
            );
            console.log(`vault: ${report.vault}`);
          }
          return 0;
        },
      })
    )
  );
}
