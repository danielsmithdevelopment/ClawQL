import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  hashicorpVaultConfigured,
  readHashicorpConnectionSecrets,
  resetVaultAuthCacheForTests,
  updateHashicorpConnectionSecrets,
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

  it("retries Vault KV v2 CAS conflict (HTTP 400), re-reads, merges, and preserves both secrets", async () => {
    let version = 1;
    let secrets: Record<string, string> = { acc_seed: "cipher_seed" };
    let injectedConflict = false;
    let conflicts = 0;
    const seenCas: number[] = [];

    const vault = await withVault((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.method === "GET") {
        res.end(
          JSON.stringify({
            data: { data: { version: 1, secrets }, metadata: { version } },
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
        if (typeof cas === "number") seenCas.push(cas);

        if (!injectedConflict) {
          injectedConflict = true;
          version += 1;
          secrets = { ...secrets, acc_from_a: "cipher_from_a" };
        }
        if (cas !== version) {
          conflicts += 1;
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

    try {
      const result = await updateHashicorpConnectionSecrets(
        "org-cas",
        (current) => ({ ...current, acc_from_b: "cipher_from_b" }),
        { VAULT_ADDR: vault.addr, VAULT_TOKEN: "header-token" }
      );
      expect(conflicts).toBe(1);
      expect(seenCas).toEqual([1, 2]);
      expect(result.version).toBe(3);
      expect(result.file.secrets).toEqual({
        acc_seed: "cipher_seed",
        acc_from_a: "cipher_from_a",
        acc_from_b: "cipher_from_b",
      });
    } finally {
      await vault.close();
    }
  });
});
