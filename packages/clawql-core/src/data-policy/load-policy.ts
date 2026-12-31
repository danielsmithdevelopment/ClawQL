/**
 * Load `Dashboard/data-policy.json` for an org. Missing, broken, or unreadable
 * files fail closed to local-only.
 */
import { join } from "node:path";
import { Effect, Exit } from "effect";

import { resolveContainedOrgHomeEffect } from "../org/sanitize-org-id.js";
import { readJsonObjectFile } from "../utils/atomic-json-file.js";
import {
  LOCAL_ONLY_DOCUMENT_POLICY,
  parseDocumentDataPolicy,
  type DocumentDataPolicy,
} from "./index.js";

const truthy = (raw: string | undefined): boolean => {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
};

function isMultiTenant(env: NodeJS.ProcessEnv): boolean {
  if (truthy(env.CLAWQL_MANAGED_MULTI_TENANT)) return true;
  const org = env.CLAWQL_MANAGED_ORG_ID?.trim() || env.NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID?.trim();
  return Boolean(org);
}

export const resolveDocumentDataPolicyPathEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string | null> =>
  Effect.sync(() => {
    const env = input.env ?? process.env;
    const home = env.CLAWQL_HOME?.trim();
    if (!home) return null;
    if (!isMultiTenant(env)) {
      return join(home, "Dashboard", "data-policy.json");
    }
    const orgId = input.orgId?.trim();
    if (!orgId) return null;
    const exit = Effect.runSyncExit(resolveContainedOrgHomeEffect({ home, orgId }));
    if (Exit.isFailure(exit)) return null;
    return join(exit.value, "Dashboard", "data-policy.json");
  });

export const loadDocumentDataPolicyEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<DocumentDataPolicy> =>
  Effect.gen(function* () {
    const path = yield* resolveDocumentDataPolicyPathEffect(input);
    if (!path) return LOCAL_ONLY_DOCUMENT_POLICY;
    const parsed = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(path, input.env),
      catch: () => null,
    }).pipe(Effect.catch(() => Effect.succeed(null)));
    if (!parsed) return LOCAL_ONLY_DOCUMENT_POLICY;
    return parseDocumentDataPolicy(parsed) ?? LOCAL_ONLY_DOCUMENT_POLICY;
  });
