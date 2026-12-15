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
  it("round-trips with a hex key", () => {
    const env = {
      CLAWQL_CONNECTION_SECRETS_KEY: "a".repeat(64),
      NODE_ENV: "test",
    };
    const cipher = encryptConnectionSecret("ghp_secret_token_xyz9", env);
    expect(cipher.startsWith(CONNECTION_SECRETS_ENC_PREFIX)).toBe(true);
    expect(decryptConnectionSecret(cipher, env)).toBe("ghp_secret_token_xyz9");
  });

  it("fails closed in production without a key", () => {
    resetConnectionSecretsEphemeralKeyForTests();
    expect(() =>
      resolveConnectionSecretsKeyMaterial({
        NODE_ENV: "production",
      }),
    ).toThrow(/CLAWQL_CONNECTION_SECRETS_KEY/);
  });

  it("exposes only last four for display", () => {
    expect(connectionSecretLastFour("abcd")).toBe("abcd");
    expect(connectionSecretLastFour("ghp_xxxxxxxxxxxxWXYZ")).toBe("WXYZ");
  });
});
