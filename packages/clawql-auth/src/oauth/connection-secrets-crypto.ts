/**
 * AES-256-GCM at-rest encryption for console connection account secrets.
 * Key material comes from env / secret store — never from the repo or org home.
 *
 * Env (either):
 * - `CLAWQL_CONNECTION_SECRETS_KEY` — production: 64 hex chars (32 bytes) or
 *   base64 that decodes to exactly 32 bytes. Dev/test may use a passphrase
 *   (SHA-256) when `NODE_ENV` / `CLAWQL_ENV` are not production.
 * - `CLAWQL_SECRET_CONNECTION_SECRETS_KEY` — Vault-style secret-store alias
 * - `CLAWQL_CONNECTION_SECRETS_KEY_ID` — optional key id (default `default`)
 *
 * Ciphertext format: `clawql-conn-v1:<kid>:<iv>.<ct+tag>` (base64url).
 * AES-GCM AAD binds `orgId|accountId` so ciphertext cannot be moved across orgs.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { Data, Effect } from "effect";

export const CONNECTION_SECRETS_ENC_PREFIX = "clawql-conn-v1:";

export const DEFAULT_CONNECTION_SECRETS_KEY_ID = "default";

export class ConnectionSecretsKeyError extends Data.TaggedError("ConnectionSecretsKeyError")<{
  readonly reason: string;
}> {}

export class ConnectionSecretsCryptoError extends Data.TaggedError("ConnectionSecretsCryptoError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

/** Binding for AES-GCM AAD — ciphertext is org+account scoped. */
export type ConnectionSecretAad = {
  readonly orgId: string;
  readonly accountId: string;
};

/** Read configured key material (raw string), or null when unset. */
export function readConfiguredConnectionSecretsKeyRaw(
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const direct = env.CLAWQL_CONNECTION_SECRETS_KEY?.trim();
  if (direct) return direct;
  const viaSecret = env.CLAWQL_SECRET_CONNECTION_SECRETS_KEY?.trim();
  if (viaSecret) return viaSecret;
  return null;
}

export function readConnectionSecretsKeyId(env: NodeJS.ProcessEnv = process.env): string {
  const kid = env.CLAWQL_CONNECTION_SECRETS_KEY_ID?.trim();
  if (kid && /^[A-Za-z0-9._-]{1,64}$/.test(kid)) return kid;
  return DEFAULT_CONNECTION_SECRETS_KEY_ID;
}

/** Canonical AAD string for AES-GCM (`orgId|accountId`). */
export function connectionSecretAadBytes(aad: ConnectionSecretAad): Buffer {
  const orgId = aad.orgId.trim();
  const accountId = aad.accountId.trim();
  if (!orgId || !accountId) {
    throw new ConnectionSecretsCryptoError({ reason: "aad_required" });
  }
  if (orgId.includes("|") || accountId.includes("|")) {
    throw new ConnectionSecretsCryptoError({ reason: "aad_invalid" });
  }
  return Buffer.from(`${orgId}|${accountId}`, "utf8");
}

function isProductionLike(env: NodeJS.ProcessEnv): boolean {
  const node = (env.NODE_ENV ?? "").trim().toLowerCase();
  const claw = (env.CLAWQL_ENV ?? "").trim().toLowerCase();
  if (node === "production" || claw === "production" || claw === "prod") return true;
  const strict = (env.CLAWQL_CONNECTION_SECRETS_KEY_STRICT ?? "").trim().toLowerCase();
  return strict === "1" || strict === "true" || strict === "yes" || strict === "on";
}

function tryDecodeStrictKeyBytes(raw: string): Buffer | null {
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, "hex");
  // Accept only base64 / base64url alphabet so passphrases are not silently accepted.
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(raw)) return null;
  for (const encoding of ["base64", "base64url"] as const) {
    try {
      const decoded = Buffer.from(raw, encoding);
      if (decoded.length === 32) return decoded;
    } catch {
      /* try next encoding */
    }
  }
  return null;
}

function materializeKey(raw: string, env: NodeJS.ProcessEnv): Buffer {
  const strict = tryDecodeStrictKeyBytes(raw);
  if (strict) return strict;

  if (isProductionLike(env)) {
    throw new Error(
      "CLAWQL_CONNECTION_SECRETS_KEY must be 64 hex characters or base64 encoding exactly 32 bytes in production (passphrase hashing is not allowed)"
    );
  }
  // Dev/test escape only — documented; never used when NODE_ENV/CLAWQL_ENV is production.
  return createHash("sha256").update(raw, "utf8").digest();
}

/**
 * Resolve AES-256 key. Fail closed in production when unset.
 * In non-production, derive an ephemeral in-process key so local tests can run
 * without operators pasting a key (never persisted beside org data).
 */
let ephemeralDevKey: Buffer | null = null;

export function resolveConnectionSecretsKeyMaterial(env: NodeJS.ProcessEnv = process.env): Buffer {
  const configured = readConfiguredConnectionSecretsKeyRaw(env);
  if (configured) return materializeKey(configured, env);
  if (isProductionLike(env)) {
    throw new Error(
      "CLAWQL_CONNECTION_SECRETS_KEY (or CLAWQL_SECRET_CONNECTION_SECRETS_KEY) is required in production"
    );
  }
  if (!ephemeralDevKey) ephemeralDevKey = randomBytes(32);
  return ephemeralDevKey;
}

export const resolveConnectionSecretsKeyMaterialEffect = (
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<Buffer, ConnectionSecretsKeyError> =>
  Effect.try({
    try: () => resolveConnectionSecretsKeyMaterial(env),
    catch: (e) =>
      e instanceof ConnectionSecretsKeyError
        ? e
        : new ConnectionSecretsKeyError({
            reason: e instanceof Error ? e.message : String(e),
          }),
  });

/** Encrypt UTF-8 plaintext → `clawql-conn-v1:<kid>:<iv>.<ct+tag>` (base64url). */
export function encryptConnectionSecret(
  plaintext: string,
  env: NodeJS.ProcessEnv = process.env,
  aad: ConnectionSecretAad
): string {
  const key = resolveConnectionSecretsKeyMaterial(env);
  const kid = readConnectionSecretsKeyId(env);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(connectionSecretAadBytes(aad));
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${CONNECTION_SECRETS_ENC_PREFIX}${kid}:${iv.toString("base64url")}.${Buffer.concat([enc, tag]).toString("base64url")}`;
}

export const encryptConnectionSecretEffect = (
  plaintext: string,
  env: NodeJS.ProcessEnv = process.env,
  aad: ConnectionSecretAad
): Effect.Effect<string, ConnectionSecretsKeyError | ConnectionSecretsCryptoError> =>
  Effect.try({
    try: () => encryptConnectionSecret(plaintext, env, aad),
    catch: (e) => {
      if (e instanceof ConnectionSecretsKeyError) return e;
      if (e instanceof ConnectionSecretsCryptoError) return e;
      return new ConnectionSecretsCryptoError({
        reason: "encrypt_failed",
        cause: e,
      });
    },
  });

function parseStoredCipher(stored: string): {
  readonly kid: string;
  readonly iv: Buffer;
  readonly data: Buffer;
  readonly tag: Buffer;
} {
  if (!stored.startsWith(CONNECTION_SECRETS_ENC_PREFIX)) {
    throw new ConnectionSecretsCryptoError({ reason: "missing_prefix" });
  }
  const rest = stored.slice(CONNECTION_SECRETS_ENC_PREFIX.length);
  // Expected: <kid>:<iv>.<ct+tag>
  const colon = rest.indexOf(":");
  const dot = rest.indexOf(".");
  if (colon < 0 || dot < 0 || colon > dot) {
    throw new ConnectionSecretsCryptoError({ reason: "invalid_ciphertext" });
  }
  const kid = rest.slice(0, colon);
  if (!kid || !/^[A-Za-z0-9._-]{1,64}$/.test(kid)) {
    throw new ConnectionSecretsCryptoError({ reason: "invalid_kid" });
  }
  const iv = Buffer.from(rest.slice(colon + 1, dot), "base64url");
  const raw = Buffer.from(rest.slice(dot + 1), "base64url");
  if (iv.length !== 12 || raw.length < 16) {
    throw new ConnectionSecretsCryptoError({ reason: "ciphertext_too_short" });
  }
  const tag = raw.subarray(raw.length - 16);
  const data = raw.subarray(0, raw.length - 16);
  return { kid, iv, data, tag };
}

/** Decrypt stored blob. Rejects non-prefixed / truncated ciphertext; AAD must match. */
export function decryptConnectionSecret(
  stored: string,
  env: NodeJS.ProcessEnv = process.env,
  aad: ConnectionSecretAad
): string {
  const parsed = parseStoredCipher(stored);
  const key = resolveConnectionSecretsKeyMaterial(env);
  const decipher = createDecipheriv("aes-256-gcm", key, parsed.iv);
  decipher.setAAD(connectionSecretAadBytes(aad));
  decipher.setAuthTag(parsed.tag);
  try {
    return Buffer.concat([decipher.update(parsed.data), decipher.final()]).toString("utf8");
  } catch (cause) {
    throw new ConnectionSecretsCryptoError({
      reason: "decrypt_failed",
      cause,
    });
  }
}

export const decryptConnectionSecretEffect = (
  stored: string,
  env: NodeJS.ProcessEnv = process.env,
  aad: ConnectionSecretAad
): Effect.Effect<string, ConnectionSecretsKeyError | ConnectionSecretsCryptoError> =>
  Effect.try({
    try: () => decryptConnectionSecret(stored, env, aad),
    catch: (e) => {
      if (e instanceof ConnectionSecretsKeyError) return e;
      if (e instanceof ConnectionSecretsCryptoError) return e;
      return new ConnectionSecretsCryptoError({
        reason: "decrypt_failed",
        cause: e,
      });
    },
  });

/** Last 4 characters for console display (never the full secret). */
export function connectionSecretLastFour(secret: string): string {
  const t = secret.trim();
  if (!t) return "";
  if (t.length <= 4) return t;
  return t.slice(-4);
}

/** Reset ephemeral dev key (tests only). */
export function resetConnectionSecretsEphemeralKeyForTests(): void {
  ephemeralDevKey = null;
}
