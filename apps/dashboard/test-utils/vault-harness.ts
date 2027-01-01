/**
 * Prepares a real HashiCorp Vault for a test: Kubernetes login, the shipped
 * console and gateway policies, and an audit device the test can read.
 *
 * Product code reaches Vault through a small proxy, so a test can take Vault
 * down or seal it for one org without stopping the server, and can compare what
 * was asked with what Vault's audit log says.
 *
 * Needs `CLAWQL_TEST_VAULT_ADDR` and `CLAWQL_TEST_VAULT_TOKEN` (a root token).
 */
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { closeServer, listen, readRequestBody } from "./gateway-harness";

const policyDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "manifests",
  "vault",
  "policies"
);

export function testVaultConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.CLAWQL_TEST_VAULT_ADDR?.trim() && env.CLAWQL_TEST_VAULT_TOKEN?.trim());
}

export type VaultRequest = {
  readonly method: string;
  readonly path: string;
  readonly status: number;
};

export type VaultAuditEntry = {
  readonly type: "request" | "response";
  readonly operation: string;
  readonly path: string;
  readonly policies: readonly string[];
  readonly remoteError?: string;
};

export type TestVault = {
  /** Address product code should use. */
  readonly proxyAddr: string;
  readonly authMount: string;
  /** Vault mode product code sees: `up`, `sealed` (Vault's own 503), or `down` (no answer). */
  mode: "up" | "sealed" | "down";
  readonly requests: VaultRequest[];
  readonly audit: () => readonly VaultAuditEntry[];
  /** ServiceAccount JWT that Vault accepts for one of the two roles. */
  readonly serviceAccountJwt: (account: "clawql-console" | "clawql-gateway") => string;
  /** Call Vault as root, for assertions only. */
  readonly root: (
    method: string,
    path: string,
    body?: unknown
  ) => Promise<{ readonly status: number; readonly body: Record<string, never> }>;
  /** A token holding only the given shipped policy. */
  readonly tokenFor: (role: "clawql-console" | "clawql-gateway") => Promise<string>;
  readonly close: () => Promise<void>;
};

const NAMESPACE = "clawql-test";

function unsignedServiceAccountJwt(account: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  // Vault leaves the signature to the Kubernetes TokenReview API, which the test answers.
  return [
    part({ alg: "RS256", typ: "JWT" }),
    part({
      iss: "kubernetes/serviceaccount",
      sub: `system:serviceaccount:${NAMESPACE}:${account}`,
      "kubernetes.io/serviceaccount/namespace": NAMESPACE,
      "kubernetes.io/serviceaccount/service-account.name": account,
      "kubernetes.io/serviceaccount/service-account.uid": `uid-${account}`,
    }),
    Buffer.from("test-signature").toString("base64url"),
  ].join(".");
}

async function startTokenReviewApi() {
  const server = createServer((req, res) => {
    void (async () => {
      const review = JSON.parse(await readRequestBody(req)) as { spec: { token: string } };
      const claims = JSON.parse(
        Buffer.from(review.spec.token.split(".")[1]!, "base64url").toString("utf8")
      ) as { sub: string };
      const account = claims.sub.split(":").at(-1)!;
      res.setHeader("content-type", "application/json");
      res.statusCode = 201;
      res.end(
        JSON.stringify({
          apiVersion: "authentication.k8s.io/v1",
          kind: "TokenReview",
          status: {
            authenticated: true,
            user: { username: claims.sub, uid: `uid-${account}`, groups: [] },
          },
        })
      );
    })();
  });
  return { addr: await listen(server), close: () => closeServer(server) };
}

async function startAuditSink() {
  const entries: VaultAuditEntry[] = [];
  const sockets = new Set<Socket>();
  const server = createTcpServer((socket) => {
    sockets.add(socket);
    let pending = "";
    socket.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const raw = JSON.parse(line) as {
          type: "request" | "response";
          error?: string;
          auth?: { policies?: string[] };
          request?: { operation?: string; path?: string };
        };
        entries.push({
          type: raw.type,
          operation: raw.request?.operation ?? "",
          path: raw.request?.path ?? "",
          policies: raw.auth?.policies ?? [],
          remoteError: raw.error,
        });
      }
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    address: `127.0.0.1:${(server.address() as AddressInfo).port}`,
    entries,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export async function startTestVault(): Promise<TestVault> {
  const addr = process.env.CLAWQL_TEST_VAULT_ADDR!.trim().replace(/\/$/, "");
  const rootToken = process.env.CLAWQL_TEST_VAULT_TOKEN!.trim();
  const id = randomBytes(4).toString("hex");
  const authMount = `kubernetes-${id}`;
  const auditDevice = `test-${id}`;

  const root: TestVault["root"] = async (method, path, body) => {
    const res = await fetch(`${addr}/v1/${path}`, {
      method,
      headers: { "X-Vault-Token": rootToken, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : {} };
  };
  const rootOk = async (method: string, path: string, body?: unknown) => {
    const res = await root(method, path, body);
    if (res.status >= 300) {
      throw new Error(`Vault ${method} ${path} returned ${res.status}: ${JSON.stringify(res.body)}`);
    }
    return res;
  };

  const tokenReview = await startTokenReviewApi();
  const auditSink = await startAuditSink();

  await rootOk("POST", `sys/auth/${authMount}`, { type: "kubernetes" });
  await rootOk("POST", `auth/${authMount}/config`, {
    kubernetes_host: tokenReview.addr,
    disable_local_ca_jwt: true,
    disable_iss_validation: true,
    token_reviewer_jwt: unsignedServiceAccountJwt("reviewer"),
  });
  for (const role of ["clawql-console", "clawql-gateway"] as const) {
    const policy = await readFile(join(policyDir, `${role}.hcl`), "utf8");
    await rootOk("PUT", `sys/policies/acl/${role}-${id}`, { policy });
    await rootOk("POST", `auth/${authMount}/role/${role}`, {
      bound_service_account_names: [role],
      bound_service_account_namespaces: [NAMESPACE],
      token_policies: [`${role}-${id}`],
      token_ttl: "10m",
    });
  }
  await rootOk("PUT", `sys/audit/${auditDevice}`, {
    type: "socket",
    options: { address: auditSink.address, socket_type: "tcp" },
  });

  const requests: VaultRequest[] = [];
  const proxy = createServer((req, res) => {
    void (async () => {
      const body = await readRequestBody(req);
      const path = (req.url ?? "").replace(/^\/v1\//, "").split("?")[0]!;
      const method = req.method ?? "GET";
      if (vault.mode === "down") {
        req.socket.destroy();
        return;
      }
      if (vault.mode === "sealed") {
        requests.push({ method, path, status: 503 });
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ errors: ["Vault is sealed"] }));
        return;
      }
      const upstream = await fetch(`${addr}${req.url}`, {
        method,
        headers: {
          "content-type": "application/json",
          ...(req.headers["x-vault-token"]
            ? { "X-Vault-Token": String(req.headers["x-vault-token"]) }
            : {}),
        },
        body: body || undefined,
      });
      requests.push({ method, path, status: upstream.status });
      const text = await upstream.text();
      res.writeHead(upstream.status, { "content-type": "application/json" });
      res.end(upstream.status === 204 ? undefined : text);
    })();
  });
  const proxyAddr = await listen(proxy);

  const vault: TestVault = {
    proxyAddr,
    authMount,
    mode: "up",
    requests,
    audit: () => auditSink.entries,
    serviceAccountJwt: unsignedServiceAccountJwt,
    root,
    tokenFor: async (role) => {
      const minted = (await rootOk("POST", "auth/token/create", {
        policies: [`${role}-${id}`],
        no_default_policy: true,
        ttl: "10m",
      })) as unknown as { body: { auth: { client_token: string } } };
      return minted.body.auth.client_token;
    },
    close: async () => {
      // Vault refuses every request while its only audit device is unreachable.
      await root("DELETE", `sys/audit/${auditDevice}`);
      await root("DELETE", `sys/auth/${authMount}`);
      for (const role of ["clawql-console", "clawql-gateway"]) {
        await root("DELETE", `sys/policies/acl/${role}-${id}`);
      }
      await Promise.all([closeServer(proxy), tokenReview.close(), auditSink.close()]);
    },
  };
  return vault;
}
