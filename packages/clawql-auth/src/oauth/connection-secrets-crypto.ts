/**
 * AES-256-GCM at-rest encryption for console connection account secrets.
 * Key material comes from env / secret store — never from the repo or org home.
 *
 * Env (either):
 * - `CLAWQL_CONNECTION_SECRETS_KEY` — 64 hex chars (32 bytes) or arbitrary passphrase (SHA-256)
 * - `CLAWQL_SECRET_CONNECTION_SECRETS_KEY` — Vault-style secret-store alias
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { Data, Effect } from "effect";

export const CONNECTION_SECRETS_ENC_PREFIX = "clawql-conn-v1:";

export class ConnectionSecretsKeyError extends Data.TaggedError("ConnectionSecretsKeyError")<{
  readonly reason: string;
}> {}

export class ConnectionSecretsCryptoError extends Data.TaggedError("ConnectionSecretsCryptoError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

/** Read configured key material (raw string), or null when unset. */
export function readConfiguredConnectionSecretsKeyRaw(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const direct = env.CLAWQL_CONNECTION_SECRETS_KEY?.trim();
  if (direct) return direct;
  const viaSecret = env.CLAWQL_SECRET_CONNECTION_SECRETS_KEY?.trim();
  if (viaSecret) return viaSecret;
  return null;
}

function materializeKey(raw: string): Buffer {
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, "hex");
  return createHash("sha256").update(raw, "utf8").digest();
}

function isProductionLike(env: NodeJS.ProcessEnv): boolean {
  const node = (env.NODE_ENV ?? "").trim().toLowerCase();
  const claw = (env.CLAWQL_ENV ?? "").trim().toLowerCase();
  if (node === "production" || claw === "production" || claw === "prod") return true;
  const strict = (env.CLAWQL_CONNECTION_SECRETS_KEY_STRICT ?? "").trim().toLowerCase();
  return strict === "1" || strict === "true" || strict === "yes" || strict === "on";
}

/**
 * Resolve AES-256 key. Fail closed in production when unset.
 * In non-production, derive an ephemeral in-process key so local tests can run
 * without operators pasting a key (never persisted beside org data).
 */
let ephemeralDevKey: Buffer | null = null;

export function resolveConnectionSecretsKeyMaterial(
  env: NodeJS.ProcessEnv = process.env,
): Buffer {
  const configured = readConfiguredConnectionSecretsKeyRaw(env);
  if (configured) return materializeKey(configured);
  if (isProductionLike(env)) {
    throw new Error(
      "CLAWQL_CONNECTION_SECRETS_KEY (or CLAWQL_SECRET_CONNECTION_SECRETS_KEY) is required in production",
    );
  }
  if (!ephemeralDevKey) ephemeralDevKey = randomBytes(32);
  return ephemeralDevKey;
}

export const resolveConnectionSecretsKeyMaterialEffect = (
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<Buffer, ConnectionSecretsKeyError> =>
  Effect.try({
    try: () => resolveConnectionSecretsKeyMaterial(env),
    catch: (e) =>
      new ConnectionSecretsKeyError({
        reason: e instanceof Error ? e.message : String(e),
      }),
  });

/** Encrypt UTF-8 plaintext → `clawql-conn-v1:<iv>.<ct+tag>` (base64url). */
export function encryptConnectionSecret(
  plaintext: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const key = resolveConnectionSecretsKeyMaterial(env);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${CONNECTION_SECRETS_ENC_PREFIX}${iv.toString("base64url")}.${Buffer.concat([enc, tag]).toString("base64url")}`;
}

export const encryptConnectionSecretEffect = (
  plaintext: string,
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<string, ConnectionSecretsKeyError | ConnectionSecretsCryptoError> =>
  Effect.try({
    try: () => encryptConnectionSecret(plaintext, env),
    catch: (e) => {
      if (e instanceof ConnectionSecretsKeyError) return e;
      return new ConnectionSecretsCryptoError({
        reason: "encrypt_failed",
        cause: e,
      });
    },
  });

/** Decrypt stored blob. Rejects non-prefixed / truncated ciphertext. */
export function decryptConnectionSecret(
  stored: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!stored.startsWith(CONNECTION_SECRETS_ENC_PREFIX)) {
    throw new ConnectionSecretsCryptoError({ reason: "missing_prefix" });
  }
  const rest = stored.slice(CONNECTION_SECRETS_ENC_PREFIX.length);
  const dot = rest.indexOf(".");
  if (dot < 0) throw new ConnectionSecretsCryptoError({ reason: "invalid_ciphertext" });
  const iv = Buffer.from(rest.slice(0, dot), "base64url");
  const raw = Buffer.from(rest.slice(dot + 1), "base64url");
  if (raw.length < 16) throw new ConnectionSecretsCryptoError({ reason: "ciphertext_too_short" });
  const tag = raw.subarray(raw.length - 16);
  const data = raw.subarray(0, raw.length - 16);
  const key = resolveConnectionSecretsKeyMaterial(env);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

export const decryptConnectionSecretEffect = (
  stored: string,
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<string, ConnectionSecretsKeyError | ConnectionSecretsCryptoError> =>
  Effect.try({
    try: () => decryptConnectionSecret(stored, env),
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
