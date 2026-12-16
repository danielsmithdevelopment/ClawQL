import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  hashicorpVaultConfigured,
  readHashicorpConnectionSecrets,
  resetVaultAuthCacheForTests,
  writeHashicorpConnectionSecrets,
} from "./hashicorp-connection-secrets.js";

type Seen = { method?: string; token?: string; path?: string };

async function withVault(
  handler: (req: IncomingMessage, res: ServerResponse, seen: Seen) => void
): Promise<{ addr: string; close: () => Promise<void>; seen: Seen }> {
  const seen: Seen = {};
  const server = createServer((req, res) => handler(req, res, seen));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("vault mock did not bind");
  return {
    addr: `http://127.0.0.1:${address.port}`,
    seen,
    close: () =>
      new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe("hashicorp connection secrets", () => {
  afterEach(() => {
    resetVaultAuthCacheForTests();
  });

  it("reads KV with the token in a header", async () => {
    const vault = await withVault((req, res, seen) => {
      seen.method = req.method;
      seen.token = String(req.headers["x-vault-token"] ?? "");
      seen.path = req.url;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: { data: { secrets: { acc: "cipher" } } } }));
    });
    try {
      const file = await readHashicorpConnectionSecrets("org-a", {
        VAULT_ADDR: vault.addr,
        VAULT_TOKEN: "header-token",
      });
      expect(file.secrets?.acc).toBe("cipher");
      expect(vault.seen.token).toBe("header-token");
      expect(vault.seen.path).toContain("/v1/secret/data/clawql/orgs/org-a/connection-secrets");
    } finally {
      await vault.close();
    }
  });

  it("logs in with Kubernetes auth and does not require a static token", async () => {
    const vault = await withVault((req, res, seen) => {
      seen.method = req.method;
      seen.path = req.url;
      seen.token = String(req.headers["x-vault-token"] ?? "");
      res.setHeader("content-type", "application/json");
      if (req.url?.includes("/auth/kubernetes/login")) {
        res.end(JSON.stringify({ auth: { client_token: "k8s-client", lease_duration: 120 } }));
        return;
      }
      res.end(JSON.stringify({ data: { data: { secrets: {} } } }));
    });
    try {
      const env = {
        VAULT_ADDR: vault.addr,
        VAULT_KUBERNETES_ROLE: "clawql-gateway",
        VAULT_KUBERNETES_JWT: "sa-jwt",
      };
      expect(hashicorpVaultConfigured(env)).toBe(true);
      await writeHashicorpConnectionSecrets("org-a", { version: 1, secrets: {} }, env);
      expect(vault.seen.token).toBe("k8s-client");
    } finally {
      await vault.close();
    }
  });
});
