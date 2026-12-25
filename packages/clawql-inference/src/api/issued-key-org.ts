/**
 * Hosted /v1 takes the org from the presented API key.
 * Request headers other than the key itself are ignored.
 */
import { Effect } from "effect";
import {
  createIssuedApiKeyStore,
  lookupIssuedApiKeyStorePathEffect,
  parseApiKeySecretEffect,
} from "clawql-auth";
import { extractPresentedApiKey, type AuthHeaderSource } from "../keys/validate.js";

export type IssuedKeyOrg = {
  readonly orgId: string;
  readonly aiProvider?: string;
};

function multiTenant(env: NodeJS.ProcessEnv): boolean {
  const raw = env.CLAWQL_MANAGED_MULTI_TENANT?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

export async function issuedKeyOrgFromHeaders(
  headers: AuthHeaderSource,
  env: NodeJS.ProcessEnv = process.env
): Promise<IssuedKeyOrg | null> {
  const presented = extractPresentedApiKey(headers);
  if (!presented) return null;
  const secret = await Effect.runPromise(parseApiKeySecretEffect(presented));
  if (!secret) return null;
  const explicit =
    env.CLAWQL_AUTH_API_KEY_STORE_PATH?.trim() ?? env.CLAWQL_API_KEYS_PATH?.trim() ?? "";
  const storePath =
    explicit || (await Effect.runPromise(lookupIssuedApiKeyStorePathEffect(secret.id, env))) || "";
  if (!storePath) return null;
  const store = createIssuedApiKeyStore({ path: storePath });
  const result = await Effect.runPromise(store.validate(presented));
  if (!result.ok) return null;
  const orgId = result.record.orgId?.trim();
  if (!orgId) return null;
  const aiProvider = result.record.aiProvider?.trim();
  return aiProvider ? { orgId, aiProvider } : { orgId };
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
