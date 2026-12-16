import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { Effect } from "effect";

import {
  hashicorpVaultConfigured,
  readHashicorpConnectionSecretsEffect,
} from "./hashicorp-connection-secrets";

describe("console HashiCorp connection secrets", () => {
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    if (close) await close();
    close = undefined;
  });

  it("treats Kubernetes auth as configured without a static token", () => {
    expect(
      hashicorpVaultConfigured({
        VAULT_ADDR: "http://127.0.0.1:8200",
        VAULT_KUBERNETES_ROLE: "clawql-gateway",
        VAULT_KUBERNETES_JWT: "sa-jwt",
      })
    ).toBe(true);
  });

  it("reads Vault with a Kubernetes client token in the header", async () => {
    let seen = "";
    const server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url?.includes("/auth/kubernetes/login")) {
        res.end(JSON.stringify({ auth: { client_token: "console-k8s", lease_duration: 120 } }));
        return;
      }
      seen = String(req.headers["x-vault-token"] ?? "");
      res.end(JSON.stringify({ data: { data: { secrets: { acc: "cipher" } } } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("vault mock did not bind");
    close = () =>
      new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));

    const file = await Effect.runPromise(
      readHashicorpConnectionSecretsEffect("org-a", {
        VAULT_ADDR: `http://127.0.0.1:${address.port}`,
        VAULT_KUBERNETES_ROLE: "clawql-gateway",
        VAULT_KUBERNETES_JWT: "sa-jwt",
      })
    );
    expect(file.secrets.acc).toBe("cipher");
    expect(seen).toBe("console-k8s");
  });
});
