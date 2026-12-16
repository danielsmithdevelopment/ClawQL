/**
 * Async HashiCorp Vault KV access for org connection secrets.
 * Token is sent in a header. Cluster processes use Kubernetes auth.
 * Fail closed: a sealed or unreachable Vault returns no secrets.
 */
import { readFileSync } from "node:fs";

export type ConnectionSecretsFile = {
  readonly version?: number;
  readonly secrets?: Record<string, string>;
};

type CachedVaultToken = {
  readonly token: string;
  readonly expiresAtMs: number;
};

let cachedKubernetesToken: CachedVaultToken | undefined;
let loggedAuthMode = false;

const DEFAULT_K8S_TOKEN_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/token";

function vaultAddr(env: NodeJS.ProcessEnv): string | undefined {
  return env.VAULT_ADDR?.trim().replace(/\/$/, "") || undefined;
}

function kubernetesRole(env: NodeJS.ProcessEnv): string | undefined {
  return env.VAULT_KUBERNETES_ROLE?.trim() || undefined;
}

function kubernetesJwt(env: NodeJS.ProcessEnv): string | undefined {
  const inline = env.VAULT_KUBERNETES_JWT?.trim();
  if (inline) return inline;
  const path = env.VAULT_KUBERNETES_TOKEN_PATH?.trim() || DEFAULT_K8S_TOKEN_PATH;
  try {
    const jwt = readFileSync(path, "utf8").trim();
    return jwt || undefined;
  } catch {
    return undefined;
  }
}

export function hashicorpVaultConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!vaultAddr(env)) return false;
  if (kubernetesRole(env) && kubernetesJwt(env)) return true;
  return Boolean(env.VAULT_TOKEN?.trim());
}

export function resetVaultAuthCacheForTests(): void {
  cachedKubernetesToken = undefined;
  loggedAuthMode = false;
}

async function vaultFetch(
  env: NodeJS.ProcessEnv,
  path: string,
  init: RequestInit & { readonly token?: string } = {}
): Promise<Response> {
  const addr = vaultAddr(env);
  if (!addr) throw new Error("VAULT_ADDR is not set");
  const token = init.token ?? (await resolveVaultToken(env));
  const headers = new Headers(init.headers);
  headers.set("X-Vault-Token", token);
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  const { token: _token, ...rest } = init;
  return fetch(`${addr}/v1/${path}`, {
    ...rest,
    headers,
    signal: init.signal ?? AbortSignal.timeout(5000),
  });
}

async function loginKubernetes(env: NodeJS.ProcessEnv): Promise<string> {
  const role = kubernetesRole(env);
  const jwt = kubernetesJwt(env);
  if (!role || !jwt) {
    throw new Error("Vault Kubernetes auth is not configured");
  }
  const now = Date.now();
  if (cachedKubernetesToken && cachedKubernetesToken.expiresAtMs > now + 30_000) {
    return cachedKubernetesToken.token;
  }
  const mount = env.VAULT_KUBERNETES_AUTH_MOUNT?.trim() || "kubernetes";
  const addr = vaultAddr(env);
  if (!addr) throw new Error("VAULT_ADDR is not set");
  const res = await fetch(`${addr}/v1/auth/${encodeURIComponent(mount)}/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ role, jwt }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(`Vault Kubernetes login failed HTTP ${res.status}`);
  }
  const body = (await res.json()) as {
    auth?: { client_token?: string; lease_duration?: number };
  };
  const token = body.auth?.client_token?.trim();
  if (!token) throw new Error("Vault Kubernetes login returned no client token");
  const leaseSec = typeof body.auth?.lease_duration === "number" ? body.auth.lease_duration : 600;
  cachedKubernetesToken = {
    token,
    expiresAtMs: now + Math.max(60, leaseSec) * 1000,
  };
  return token;
}

async function resolveVaultToken(env: NodeJS.ProcessEnv): Promise<string> {
  if (kubernetesRole(env)) {
    if (!loggedAuthMode) {
      loggedAuthMode = true;
      console.error("[clawql-mcp] Vault auth mode: kubernetes");
    }
    return loginKubernetes(env);
  }
  const token = env.VAULT_TOKEN?.trim();
  if (!token) throw new Error("Vault token is not configured");
  if (!loggedAuthMode) {
    loggedAuthMode = true;
    console.error("[clawql-mcp] Vault auth mode: static token");
  }
  return token;
}

function secretPath(orgId: string): string {
  return `secret/data/clawql/orgs/${encodeURIComponent(orgId)}/connection-secrets`;
}

export async function readHashicorpConnectionSecrets(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<ConnectionSecretsFile> {
  const res = await vaultFetch(env, secretPath(orgId));
  if (res.status === 404) return { version: 1, secrets: {} };
  if (!res.ok) {
    throw new Error(`Vault read failed HTTP ${res.status}`);
  }
  const body = (await res.json()) as {
    data?: { data?: { secrets?: Record<string, string> } };
  };
  return { version: 1, secrets: body.data?.data?.secrets ?? {} };
}

export async function writeHashicorpConnectionSecrets(
  orgId: string,
  file: ConnectionSecretsFile,
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  const res = await vaultFetch(env, secretPath(orgId), {
    method: "POST",
    body: JSON.stringify({ data: { version: 1, secrets: file.secrets ?? {} } }),
  });
  if (!res.ok) {
    throw new Error(`Vault write failed HTTP ${res.status}`);
  }
  const body = (await res.json()) as { data?: { version?: number } };
  return body.data?.version ?? 0;
}
