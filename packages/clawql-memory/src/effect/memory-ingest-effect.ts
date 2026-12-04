import { Effect } from "effect";
import {
  prepareMemoryIngestEffectiveInput,
  writeMemoryIngestPage,
  type MemoryIngestInput,
  type MemoryIngestResult,
} from "../ingest/ingest.js";
import { MemoryError } from "./memory-errors.js";
import { memoryFromPromise } from "./memory-effect-utils.js";
import { MemoryDbService } from "./memory-db-service.js";
import {
  memoryIngestPostSyncExtrasEffect,
  vaultProviderIndexEffect,
} from "./memory-vault-post-sync-effect.js";
import { VaultConfigService } from "./vault-config-service.js";
import { embeddingRebuildReport } from "../embedding/embedding.js";

const VAULT_NOT_CONFIGURED =
  "Obsidian vault is not configured. Set CLAWQL_OBSIDIAN_VAULT_PATH to a writable directory.";

export type MemoryIngestServices = VaultConfigService | MemoryDbService;

function wantEmbeddingsRebuild(effective: MemoryIngestInput): boolean {
  return (
    effective.rebuild?.embeddings !== false &&
    (effective.rebuild?.embeddings === true || process.env.CLAWQL_MEMORY_DB?.trim() !== "0")
  );
}

/**
 * Vault write + post-sync / rebuild as Effect.gen.
 * fs / Presidio stay behind {@link memoryFromPromise}; db sync via {@link MemoryDbService}.
 */
export function executeMemoryIngestCoreEffect(
  vault: string,
  input: MemoryIngestInput
): Effect.Effect<MemoryIngestResult, MemoryError, MemoryDbService> {
  return Effect.gen(function* () {
    const prepared = yield* memoryFromPromise(() => prepareMemoryIngestEffectiveInput(input));
    if (!prepared.ok) {
      return { ok: false, error: prepared.error };
    }

    const { title, effective, fileProvenance } = prepared;
    const result = yield* memoryFromPromise(() =>
      writeMemoryIngestPage(vault, title, effective, fileProvenance)
    );

    if (!result.ok || result.skipped) {
      return result;
    }

    yield* memoryFromPromise(async () => {
      const { appendOkfMemoryLog } = await import("../okf/log.js");
      const { resolveOkfType } = await import("../okf/frontmatter.js");
      await appendOkfMemoryLog(vault, {
        timestamp: new Date().toISOString(),
        title,
        path: result.path ?? `Memory/${title}`,
        type: resolveOkfType(effective.type),
        correlationId: effective.correlationId ?? effective.sessionId,
      });
    }).pipe(
      Effect.catch((err) =>
        Effect.sync(() => {
          console.error(`[clawql-mcp] OKF log.md append failed: ${err.reason}`);
        })
      )
    );

    const rebuild: NonNullable<MemoryIngestResult["rebuild"]> = {};
    let extras: Partial<MemoryIngestResult> = {};

    // Written plaintext once — drives S2(a) catalog upserts, S2(b) memory.db sync,
    // and lexical warm-cache mutation (avoids O(vault) decrypt on each).
    const lexicalUpserts = yield* memoryFromPromise(async () => {
      const upserts: { path: string; text: string }[] = [];
      const rel = result.path;
      if (!rel) return upserts;
      const { readVaultTextFile } = await import("../vault/utils.js");
      try {
        upserts.push({ path: rel, text: await readVaultTextFile(vault, rel) });
      } catch {
        /* skip note body */
      }
      try {
        const logRel = "Memory/log.md";
        upserts.push({ path: logRel, text: await readVaultTextFile(vault, logRel) });
      } catch {
        /* log optional */
      }
      return upserts;
    }).pipe(Effect.catch(() => Effect.succeed([] as { path: string; text: string }[])));

    const writtenDocs = lexicalUpserts.map((u) => ({
      path: u.path,
      text: u.text,
      mtimeMs: Date.now(),
    }));

    if (wantEmbeddingsRebuild(effective)) {
      extras = yield* memoryIngestPostSyncExtrasEffect(
        vault,
        writtenDocs.length > 0 ? writtenDocs : undefined
      );
      rebuild.embeddings = embeddingRebuildReport();
    } else if (effective.rebuild?.embeddings === false) {
      rebuild.embeddings = {
        synced: false,
        skipped: "rebuild.embeddings=false; memory.db / embedding sync skipped",
      };
    }

    yield* vaultProviderIndexEffect(vault, {
      lexicalUpserts: lexicalUpserts.length > 0 ? lexicalUpserts : undefined,
    });

    yield* memoryFromPromise(async () => {
      const { runAfterIngestVaultSync } = await import("../sync/vault-sync-hooks.js");
      await runAfterIngestVaultSync();
    });

    let git: MemoryIngestResult["git"];
    if (result.ok && !result.skipped) {
      git = yield* memoryFromPromise(async () => {
        const { commitVaultAfterIngest } = await import("../vault/git-backend.js");
        return commitVaultAfterIngest({
          vault,
          path: result.path,
          title,
          correlationId: effective.correlationId ?? effective.sessionId,
        });
      });
    }

    return {
      ...result,
      ...extras,
      rebuild: Object.keys(rebuild).length > 0 ? rebuild : undefined,
      git,
    };
  });
}

/** Ingest pipeline as Effect.gen — vault path via {@link VaultConfigService}. */
export function executeMemoryIngestEffect(
  input: MemoryIngestInput
): Effect.Effect<MemoryIngestResult, MemoryError, MemoryIngestServices> {
  return Effect.gen(function* () {
    const vaultConfig = yield* VaultConfigService;
    const vault = vaultConfig.getObsidianVaultPath();
    if (!vault) {
      return { ok: false, error: VAULT_NOT_CONFIGURED };
    }
    return yield* executeMemoryIngestCoreEffect(vault, input);
  });
}
