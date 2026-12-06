/**
 * memory_edit — in-place string-replace for vault notes under Memory/.
 * Domain API is Effect-primary; thin Promise façade for the MCP host edge.
 */

import { Effect, Exit } from "effect";
import {
  lookupPathMapByPath,
  sha256Hex,
  upsertPathMapEntry,
} from "../crypto/shred.js";
import { parseVaultFrontmatter } from "../okf/frontmatter.js";
import { emitMemoryWormEventEffect, emitMemoryWormEventStrictEffect } from "../okf/worm-events.js";
import {
  readVaultTextFileEffect,
  withVaultWriteLockEffect,
  writeVaultTextFileAtomicEffect,
} from "../vault/utils.js";
import { VaultConfigService } from "../effect/vault-config-service.js";
import { hashWormTextEffect } from "./diff-cap.js";
import {
  assertEditableVaultNoteEffect,
  assertVaultWriteAllowedEffect,
  extractOkfTypeFromMarkdownEffect,
} from "./policy-protected-paths.js";
import { applyExactStringReplaceEffect } from "./string-replace.js";
import { stampIfcLabelsOnMarkdownEffect } from "./ifc-note-labels.js";

const MEMORY_PREFIX = "Memory/";

export type MemoryEditInput = {
  /** Vault-relative Markdown path (must be under Memory/). */
  path: string;
  /** Exact substring to replace (must match once). */
  old_string: string;
  /** Replacement text. */
  new_string: string;
  /**
   * Optional sha256 hex (with or without `sha256:` prefix) of the current note
   * content. When set, concurrent edits fail closed instead of overwriting.
   */
  expected_hash?: string;
  /** Optional IFC / provenance labels for the replacement text (C18). */
  sourceLabels?: readonly string[];
  sessionId?: string;
  correlationId?: string;
};

export type MemoryEditResult = {
  ok: boolean;
  path?: string;
  beforeHash?: string;
  afterHash?: string;
  wormRef?: string;
  error?: string;
  code?: string;
  matchCount?: number;
  ifcLabels?: string[];
  skipped?: boolean;
};

function normalizeHash(raw: string | undefined): string | undefined {
  const t = raw?.trim();
  if (!t) return undefined;
  return t.toLowerCase().startsWith("sha256:") ? t.slice("sha256:".length) : t.toLowerCase();
}

function normalizeEditPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/, "");
}

function isRegulatedTier(env: NodeJS.ProcessEnv): boolean {
  return env.CLAWQL_TIER?.trim().toLowerCase() === "regulated";
}

function wormEnabled(env: NodeJS.ProcessEnv): boolean {
  const raw = env.CLAWQL_WORM_ENABLED?.trim().toLowerCase();
  if (!raw) return true;
  if (raw === "0" || raw === "false" || raw === "off" || raw === "no") return false;
  return true;
}

function contentHashRef(body: string): string {
  return `sha256:${sha256Hex(body)}`;
}

/**
 * Core edit program (requires VaultConfigService).
 */
export function executeMemoryEditEffect(
  input: MemoryEditInput,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<MemoryEditResult, Error, VaultConfigService> {
  return Effect.gen(function* () {
    const cfg = yield* VaultConfigService;
    const vault = cfg.getObsidianVaultPath();
    if (!vault) {
      return {
        ok: false,
        error: "CLAWQL_OBSIDIAN_VAULT_PATH is not set or not writable",
        code: "vault_missing",
      };
    }

    const rel = normalizeEditPath(input.path);
    if (!rel.startsWith(MEMORY_PREFIX) || rel.includes("..")) {
      return {
        ok: false,
        error: "memory_edit path must be under Memory/ and must not contain ..",
        code: "path_invalid",
      };
    }
    if (!/\.(md|cqk)$/i.test(rel)) {
      return {
        ok: false,
        error: "memory_edit path must end in .md or .cqk",
        code: "path_invalid",
      };
    }

    const pathCheck = yield* assertEditableVaultNoteEffect({ path: rel });
    if (pathCheck.protected) {
      return {
        ok: false,
        error: pathCheck.detail ?? "Refusing edit of policy-feeding vault note (C19)",
        code: "policy_path_refused",
      };
    }

    if (isRegulatedTier(env) && !wormEnabled(env)) {
      return {
        ok: false,
        error: "Regulated tier requires WORM for memory_edit diffs; WORM is disabled",
        code: "worm_required",
      };
    }

    return yield* withVaultWriteLockEffect(vault, () =>
      Effect.gen(function* () {
        const existing = yield* readVaultTextFileEffect(vault, rel).pipe(
          Effect.catch(() => Effect.succeed(null as string | null))
        );
        if (existing == null) {
          return {
            ok: false,
            path: rel,
            error: `Note not found: ${rel}`,
            code: "not_found",
          } satisfies MemoryEditResult;
        }

        const fm = parseVaultFrontmatter(existing);
        const typeCheck = yield* assertEditableVaultNoteEffect({
          path: rel,
          okfType: typeof fm.type === "string" ? fm.type : undefined,
        });
        if (typeCheck.protected) {
          return {
            ok: false,
            path: rel,
            error: typeCheck.detail ?? "Refusing edit of policy-feeding vault note (C19)",
            code: "policy_path_refused",
          } satisfies MemoryEditResult;
        }

        const beforeHash = contentHashRef(existing);
        const expected = normalizeHash(input.expected_hash);
        if (expected && expected !== beforeHash.slice("sha256:".length)) {
          return {
            ok: false,
            path: rel,
            beforeHash,
            error: "expected_hash does not match current note content (concurrent edit?)",
            code: "expected_hash_mismatch",
          } satisfies MemoryEditResult;
        }

        const replaced = yield* applyExactStringReplaceEffect(
          existing,
          input.old_string,
          input.new_string
        );
        if (!replaced.ok) {
          return {
            ok: false,
            path: rel,
            beforeHash,
            error: replaced.error,
            code: replaced.code,
            matchCount: replaced.matchCount,
          } satisfies MemoryEditResult;
        }

        const labels = input.sourceLabels?.map((l) => l.trim()).filter(Boolean) ?? [];
        let nextBody = replaced.next;
        if (labels.length > 0) {
          nextBody = yield* stampIfcLabelsOnMarkdownEffect(nextBody, labels);
        }

        if (nextBody === existing) {
          return {
            ok: true,
            path: rel,
            beforeHash,
            afterHash: beforeHash,
            skipped: true,
          } satisfies MemoryEditResult;
        }

        // BB2: refuse if the *result* would become a policy note (e.g. type → panguard_rule).
        const nextType = yield* extractOkfTypeFromMarkdownEffect(nextBody);
        const postCheck = yield* assertVaultWriteAllowedEffect({
          path: rel,
          content: nextBody,
        });
        if (postCheck.protected) {
          return {
            ok: false,
            path: rel,
            beforeHash,
            error:
              postCheck.detail ??
              `Refusing edit that would produce policy-feeding note (OKF type ${nextType ?? "unknown"})`,
            code: "policy_path_refused",
          } satisfies MemoryEditResult;
        }

        const afterHash = contentHashRef(nextBody);
        const when = new Date().toISOString();
        // Never seal plaintext diffs — length + hash only (erasure model).
        const oldDigest = yield* hashWormTextEffect(input.old_string);
        const newDigest = yield* hashWormTextEffect(input.new_string);

        // Opaque path id for WORM (same map erase uses); never seal readable path.
        const mapped = yield* Effect.tryPromise({
          try: () => lookupPathMapByPath(vault, rel),
          catch: (e) => (e instanceof Error ? e : new Error(String(e))),
        });
        let pathId = mapped?.pathId;
        if (!pathId) {
          const created = yield* Effect.tryPromise({
            try: () => upsertPathMapEntry(vault, { path: rel }),
            catch: (e) => (e instanceof Error ? e : new Error(String(e))),
          });
          pathId = created.pathId;
        }

        const wormDetail = {
          format: "string_replace" as const,
          beforeHash,
          afterHash,
          oldText: oldDigest,
          newText: newDigest,
          ifcLabels: labels.length ? labels : undefined,
        };

        // Write first, then record WORM. On regulated WORM failure, roll back.
        // Shared writeVaultTextFileAtomicEffect also enforces C19 (BB1).
        yield* writeVaultTextFileAtomicEffect(vault, rel, nextBody);

        const wormEvent = {
          kind: "MEMORY_EDITED" as const,
          at: when,
          pathId,
          correlationId: input.correlationId ?? input.sessionId,
          wormRef: afterHash,
          detail: wormDetail,
        };

        if (isRegulatedTier(env)) {
          const strictExit = yield* Effect.exit(emitMemoryWormEventStrictEffect(wormEvent));
          if (Exit.isFailure(strictExit)) {
            yield* writeVaultTextFileAtomicEffect(vault, rel, existing);
            return {
              ok: false,
              path: rel,
              beforeHash,
              error:
                "Regulated tier requires a WORM diff record; recording failed — edit rolled back",
              code: "worm_required",
            } satisfies MemoryEditResult;
          }
        } else {
          yield* emitMemoryWormEventEffect(wormEvent);
        }

        try {
          const { upsertOntologyFromVaultNote } = yield* Effect.promise(
            () => import("../ontology/ontology-sync.js")
          );
          yield* Effect.tryPromise({
            try: () => upsertOntologyFromVaultNote(vault, rel, nextBody),
            catch: (e) => (e instanceof Error ? e : new Error(String(e))),
          }).pipe(Effect.ignore);
        } catch {
          /* ontology best-effort */
        }

        return {
          ok: true,
          path: rel,
          beforeHash,
          afterHash,
          wormRef: afterHash,
          ifcLabels: labels.length ? labels : undefined,
        } satisfies MemoryEditResult;
      })
    );
  });
}

/** Promise façade for MCP / scripts. */
export async function runMemoryEdit(
  input: MemoryEditInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<MemoryEditResult> {
  const { runMemoryEffect } = await import("../effect/memory-effect-runtime.js");
  return runMemoryEffect(executeMemoryEditEffect(input, env));
}
