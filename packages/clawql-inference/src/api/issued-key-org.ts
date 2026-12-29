/**
 * Hosted /v1 takes the org from the presented API key.
 * Request headers other than the key itself are ignored.
 * Hosted mode refuses a key that has no org.
 */
import { Effect } from "effect";
import {
  createIssuedApiKeyStore,
  lookupIssuedApiKeyStorePathEffect,
  parseApiKeySecretEffect,
} from "clawql-auth";
import { extractPresentedApiKey, type AuthHeaderSource } from "../keys/validate.js";

export type IssuedKeyOrg = {
  readonly keyId?: string;
  readonly orgId?: string;
  readonly aiProvider?: string;
  readonly ownerUserId?: string;
};

export const HOSTED_V1_MISSING_ORG_ERROR =
  "This API key has no organization. Hosted /v1 refuses the request.";

function multiTenant(env: NodeJS.ProcessEnv): boolean {
  const raw = env.CLAWQL_MANAGED_MULTI_TENANT?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

export const issuedKeyOrgFromHeadersEffect = (
  headers: AuthHeaderSource,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<IssuedKeyOrg | null, unknown> =>
  Effect.gen(function* () {
    const presented = extractPresentedApiKey(headers);
    if (!presented) return null;
    const secret = yield* parseApiKeySecretEffect(presented);
    if (!secret) return null;
    const explicit =
      env.CLAWQL_AUTH_API_KEY_STORE_PATH?.trim() ?? env.CLAWQL_API_KEYS_PATH?.trim() ?? "";
    const indexed = explicit
      ? explicit
      : ((yield* lookupIssuedApiKeyStorePathEffect(secret.id, env)) ?? "");
    if (!indexed) return null;
    const store = createIssuedApiKeyStore({ path: indexed, env });
    const result = yield* store.validate(presented);
    if (!result.ok) return null;
    const orgId = result.record.orgId?.trim() || undefined;
    const aiProvider = result.record.aiProvider?.trim() || undefined;
    const ownerUserId = result.record.ownerUserId?.trim() || undefined;
    return {
      keyId: result.record.id,
      ...(orgId ? { orgId } : {}),
      ...(aiProvider ? { aiProvider } : {}),
      ...(ownerUserId ? { ownerUserId } : {}),
    };
  });

export async function issuedKeyOrgFromHeaders(
  headers: AuthHeaderSource,
  env: NodeJS.ProcessEnv = process.env
): Promise<IssuedKeyOrg | null> {
  return Effect.runPromise(issuedKeyOrgFromHeadersEffect(headers, env));
}

export function orgIdForHostedV1(input: {
  readonly keyOrgId?: string | null;
  readonly contextOrgId?: string | null;
  readonly env: NodeJS.ProcessEnv;
}): string | undefined {
  const fromKey = input.keyOrgId?.trim();
  if (fromKey) return fromKey;
  if (multiTenant(input.env)) return undefined;
  return (
    input.contextOrgId?.trim() ||
    input.env.CLAWQL_MANAGED_ORG_ID?.trim() ||
    input.env.NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID?.trim() ||
    undefined
  );
}

/** Hosted /v1 must have an org. A missing org is a refusal, not a continue. */
export function hostedV1MissingOrg(orgId: string | undefined, env: NodeJS.ProcessEnv): boolean {
  return multiTenant(env) && !orgId?.trim();
}
