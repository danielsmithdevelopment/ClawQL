import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { Effect } from "effect";

import {
  hashicorpVaultConfigured,
  readHashicorpConnectionSecretsEffect,
  updateHashicorpConnectionSecretsEffect,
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

  it("retries Vault KV v2 CAS conflict (HTTP 400), re-reads, merges, and loses neither secret", async () => {
    let version = 1;
    let secrets: Record<string, string> = { acc_seed: "cipher_seed" };
    let injectedServerAWrite = false;
    let casConflicts = 0;
    const seenCasValues: number[] = [];

    const server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.method === "GET") {
        res.end(
          JSON.stringify({
            data: {
              data: { version: 1, secrets },
              metadata: { version },
            },
          })
        );
        return;
      }
      let raw = "";
      req.on("data", (chunk: Buffer) => {
        raw += chunk.toString("utf8");
      });
      req.on("end", () => {
        const parsed = JSON.parse(raw) as {
          options?: { cas?: number };
          data?: { secrets?: Record<string, string> };
        };
        const cas = parsed.options?.cas;
        if (typeof cas === "number") seenCasValues.push(cas);

        // Simulate Server A winning a write right before Server B's first CAS POST lands.
        if (!injectedServerAWrite) {
          injectedServerAWrite = true;
          version += 1;
          secrets = { ...secrets, acc_from_a: "cipher_from_a" };
        }

        if (cas !== version) {
          casConflicts += 1;
          res.statusCode = 400;
          res.end(
            JSON.stringify({
              errors: ["check-and-set parameter did not match the current version"],
            })
          );
          return;
        }
        version += 1;
        secrets = { ...(parsed.data?.secrets ?? {}) };
        res.end(JSON.stringify({ data: { version } }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("vault mock did not bind");
    close = () =>
      new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));

    const env = {
      VAULT_ADDR: `http://127.0.0.1:${address.port}`,
      VAULT_TOKEN: "cas-test-token",
    };

    const result = await Effect.runPromise(
      updateHashicorpConnectionSecretsEffect(
        "org-cas",
        (current) => ({ ...current, acc_from_b: "cipher_from_b" }),
        env
      )
    );

    expect(casConflicts).toBe(1);
    expect(seenCasValues).toEqual([1, 2]);
    expect(result.version).toBe(3);
    expect(result.file.secrets).toEqual({
      acc_seed: "cipher_seed",
      acc_from_a: "cipher_from_a",
      acc_from_b: "cipher_from_b",
    });
    expect(secrets).toEqual(result.file.secrets);
  });

  it("fails after bounded retries when Vault CAS conflicts persist", async () => {
    const server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.method === "GET") {
        res.end(
          JSON.stringify({
            data: { data: { version: 1, secrets: {} }, metadata: { version: 1 } },
          })
        );
        return;
      }
      res.statusCode = 400;
      res.end(
        JSON.stringify({
          errors: ["check-and-set parameter did not match the current version"],
        })
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("vault mock did not bind");
    close = () =>
      new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));

    await expect(
      Effect.runPromise(
        updateHashicorpConnectionSecretsEffect(
          "org-cas-exhaust",
          (current) => ({ ...current, acc_x: "cipher_x" }),
          { VAULT_ADDR: `http://127.0.0.1:${address.port}`, VAULT_TOKEN: "cas-test-token" },
          { maxAttempts: 3 }
        )
      )
    ).rejects.toThrow(/CAS conflict after 3 attempts/i);
  });
});
