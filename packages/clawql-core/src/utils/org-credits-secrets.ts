/**
 * Encrypt org-credits secret fields with the existing connection-secret AES-GCM
 * scheme. Purchase tokens and Checkout session ids are not stored as plain JSON.
 */

import {
  CONNECTION_SECRETS_ENC_PREFIX,
  decryptConnectionSecret,
  encryptConnectionSecret,
} from "./connection-secrets-crypto.js";

export const ORG_CREDITS_SECRET_FIELDS = [
  "storeOriginalTransactionId",
  "stripeCheckoutSessionId",
] as const;

export type OrgCreditsSecretField = (typeof ORG_CREDITS_SECRET_FIELDS)[number];

function secretAad(
  orgId: string,
  field: OrgCreditsSecretField
): { orgId: string; accountId: string } {
  return { orgId, accountId: `org-credits:${field}` };
}

export function isEncryptedStateSecret(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(CONNECTION_SECRETS_ENC_PREFIX);
}

function encryptField(
  orgId: string,
  field: OrgCreditsSecretField,
  value: unknown,
  env: NodeJS.ProcessEnv
): unknown {
  if (typeof value !== "string" || !value.trim()) return value;
  if (isEncryptedStateSecret(value)) return value;
  return encryptConnectionSecret(value, env, secretAad(orgId, field));
}

function decryptField(
  orgId: string,
  field: OrgCreditsSecretField,
  value: unknown,
  env: NodeJS.ProcessEnv
): unknown {
  if (!isEncryptedStateSecret(value)) return value;
  return decryptConnectionSecret(value, env, secretAad(orgId, field));
}

function mapOrgSecrets(
  orgId: string,
  org: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  mode: "encrypt" | "decrypt"
): Record<string, unknown> {
  const next = { ...org };
  for (const field of ORG_CREDITS_SECRET_FIELDS) {
    if (!(field in next)) continue;
    next[field] =
      mode === "encrypt"
        ? encryptField(orgId, field, next[field], env)
        : decryptField(orgId, field, next[field], env);
  }
  return next;
}

function orgsFromBody(body: Record<string, unknown>): Record<string, Record<string, unknown>> {
  const orgs = body.orgs;
  if (!orgs || typeof orgs !== "object" || Array.isArray(orgs)) return {};
  const out: Record<string, Record<string, unknown>> = {};
  for (const [id, value] of Object.entries(orgs as Record<string, unknown>)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      out[id] = value as Record<string, unknown>;
    }
  }
  return out;
}

export function encryptOrgCreditsBody(
  body: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env
): Record<string, unknown> {
  const orgs = orgsFromBody(body);
  const nextOrgs: Record<string, unknown> = {};
  for (const [id, org] of Object.entries(orgs)) {
    const orgId = typeof org.orgId === "string" && org.orgId.trim() ? org.orgId.trim() : id;
    nextOrgs[id] = mapOrgSecrets(orgId, org, env, "encrypt");
  }
  return { ...body, orgs: nextOrgs };
}

export function decryptOrgCreditsBody(
  body: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env
): Record<string, unknown> {
  const orgs = orgsFromBody(body);
  const nextOrgs: Record<string, unknown> = {};
  for (const [id, org] of Object.entries(orgs)) {
    const orgId = typeof org.orgId === "string" && org.orgId.trim() ? org.orgId.trim() : id;
    nextOrgs[id] = mapOrgSecrets(orgId, org, env, "decrypt");
  }
  return { ...body, orgs: nextOrgs };
}

export function orgCreditsRowPath(home: string, orgId: string): string {
  return `${home.replace(/\/$/, "")}/orgs/${orgId}/Payments/org-credits.json`;
}
