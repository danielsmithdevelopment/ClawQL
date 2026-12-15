import { describe, expect, it } from "vitest";

import {
  CONNECTION_SECRETS_ENC_PREFIX,
  connectionSecretLastFour,
  decryptConnectionSecret,
  encryptConnectionSecret,
  resetConnectionSecretsEphemeralKeyForTests,
  resolveConnectionSecretsKeyMaterial,
} from "./connection-secrets-crypto.js";

describe("connection-secrets-crypto", () => {
  it("round-trips with a hex key and kid prefix", () => {
    const env = {
      CLAWQL_CONNECTION_SECRETS_KEY: "a".repeat(64),
      CLAWQL_CONNECTION_SECRETS_KEY_ID: "k1",
      NODE_ENV: "test",
    };
    const aad = { orgId: "org_a", accountId: "acc_1" };
    const cipher = encryptConnectionSecret("ghp_secret_token_xyz9", env, aad);
    expect(cipher.startsWith(`${CONNECTION_SECRETS_ENC_PREFIX}k1:`)).toBe(true);
    expect(decryptConnectionSecret(cipher, env, aad)).toBe("ghp_secret_token_xyz9");
  });

  it("rejects ciphertext when AAD org/account does not match", () => {
    const env = {
      CLAWQL_CONNECTION_SECRETS_KEY: "b".repeat(64),
      NODE_ENV: "test",
    };
    const cipher = encryptConnectionSecret("secret", env, {
      orgId: "org_a",
      accountId: "acc_1",
    });
    expect(() =>
      decryptConnectionSecret(cipher, env, { orgId: "org_b", accountId: "acc_1" })
    ).toThrow();
    expect(() =>
      decryptConnectionSecret(cipher, env, { orgId: "org_a", accountId: "acc_other" })
    ).toThrow();
  });

  it("accepts base64 32-byte keys in production", () => {
    const key = Buffer.alloc(32, 7).toString("base64");
    const env = {
      CLAWQL_CONNECTION_SECRETS_KEY: key,
      NODE_ENV: "production",
    };
    const aad = { orgId: "org_p", accountId: "acc_p" };
    const cipher = encryptConnectionSecret("tok", env, aad);
    expect(decryptConnectionSecret(cipher, env, aad)).toBe("tok");
  });

  it("rejects passphrase keys in production", () => {
    resetConnectionSecretsEphemeralKeyForTests();
    expect(() =>
      resolveConnectionSecretsKeyMaterial({
        CLAWQL_CONNECTION_SECRETS_KEY: "not-a-raw-key",
        NODE_ENV: "production",
      })
    ).toThrow(/64 hex|base64|production/);
  });

  it("fails closed in production without a key", () => {
    resetConnectionSecretsEphemeralKeyForTests();
    expect(() =>
      resolveConnectionSecretsKeyMaterial({
        NODE_ENV: "production",
      })
    ).toThrow(/CLAWQL_CONNECTION_SECRETS_KEY/);
  });

  it("exposes only last four for display", () => {
    expect(connectionSecretLastFour("abcd")).toBe("abcd");
    expect(connectionSecretLastFour("ghp_xxxxxxxxxxxxWXYZ")).toBe("WXYZ");
  });
});
