/**
 * Re-export the shared AES-256-GCM connection-secret helpers from clawql-core.
 * Key material, ciphertext format, and AAD stay the same as the original module.
 */
export {
  CONNECTION_SECRETS_ENC_PREFIX,
  DEFAULT_CONNECTION_SECRETS_KEY_ID,
  ConnectionSecretsKeyError,
  ConnectionSecretsCryptoError,
  connectionSecretAadBytes,
  connectionSecretLastFour,
  decryptConnectionSecret,
  decryptConnectionSecretEffect,
  encryptConnectionSecret,
  encryptConnectionSecretEffect,
  readConfiguredConnectionSecretsKeyRaw,
  readConnectionSecretsKeyId,
  resetConnectionSecretsEphemeralKeyForTests,
  resolveConnectionSecretsKeyMaterial,
  resolveConnectionSecretsKeyMaterialEffect,
  type ConnectionSecretAad,
} from "clawql-core";
