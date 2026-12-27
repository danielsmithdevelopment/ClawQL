/**
 * Follow-up to #1945 — Active document conversion job guard for shared originals
 * (`Documents/<sha256>.<ext>`) and scan page pictures (`Documents/pages/<sha256>/`).
 *
 * Kept in its own leaf module (no import from `memory-upload.ts` or `document-jobs.ts`)
 * so both `memory-upload.ts` and `document-jobs.ts` can depend on it without a cycle.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { hasActivePostgresDocumentJobForHash, stateDatabaseUrl } from "clawql-core";
import { Effect } from "effect";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export const DOCUMENT_JOBS_DIR_SEGMENTS = ["Auth", "document-jobs"] as const;

export type HasActiveDocumentJobForHashInput = {
  readonly orgId: string;
  readonly sha256: string;
  readonly excludeJobId?: string;
  /**
   * When paired with `excludeJobId`, only excludes that job if it is still `reading`
   * under this exact `leaseOwner`. If another server took over the lease, the job is
   * NOT excluded so the stale server refuses to delete shared files.
   */
  readonly excludeOnlyIfLeaseOwner?: string;
  readonly env?: NodeJS.ProcessEnv;
};

/**
 * Return `true` when any active (`waiting` or `reading`) document job for `orgId`
 * references `sha256` — in Postgres (`clawql_document_jobs`) when `CLAWQL_STATE_DATABASE_URL`
 * is set, or in file mode (`Auth/document-jobs/*.json`).
 */
export const hasActiveDocumentJobForHashEffect = (
  input: HasActiveDocumentJobForHashInput
): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    const cleanSha = input.sha256.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(cleanSha)) return false;

    const env = input.env ?? process.env;
    const excludeJobId = input.excludeJobId?.trim() || "";
    const excludeLeaseOwner = input.excludeOnlyIfLeaseOwner?.trim() || "";

    if (stateDatabaseUrl(env)) {
      return yield* Effect.tryPromise({
        try: () =>
          hasActivePostgresDocumentJobForHash({
            orgId: input.orgId,
            sha256: cleanSha,
            ...(excludeJobId ? { excludeJobId } : {}),
            ...(excludeLeaseOwner ? { excludeOnlyIfLeaseOwner: excludeLeaseOwner } : {}),
            env,
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }

    const dir = yield* resolveManagedStorePathEffect({
      orgId: input.orgId,
      segments: [...DOCUMENT_JOBS_DIR_SEGMENTS],
      env,
    }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

    return yield* Effect.tryPromise({
      try: async () => {
        let names: string[];
        try {
          names = await readdir(dir);
        } catch {
          return false;
        }
        for (const name of names) {
          if (!name.endsWith(".json")) continue;
          let parsed: Record<string, unknown>;
          try {
            const raw = await readFile(join(dir, name), "utf8");
            const obj = JSON.parse(raw) as unknown;
            if (!obj || typeof obj !== "object") continue;
            parsed = obj as Record<string, unknown>;
          } catch {
            continue;
          }
          const status = typeof parsed.status === "string" ? parsed.status : "";
          if (status !== "waiting" && status !== "reading") continue;
          const jobSha = (
            typeof parsed.sha256 === "string"
              ? parsed.sha256
              : typeof parsed.contentSha256 === "string"
                ? parsed.contentSha256
                : ""
          )
            .trim()
            .toLowerCase();
          if (jobSha !== cleanSha) continue;

          const id = typeof parsed.id === "string" ? parsed.id : "";
          if (excludeJobId && id === excludeJobId) {
            if (!excludeLeaseOwner) continue;
            const currentOwner = typeof parsed.leaseOwner === "string" ? parsed.leaseOwner : "";
            if (status === "reading" && currentOwner === excludeLeaseOwner) {
              continue;
            }
          }
          return true;
        }
        return false;
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });
