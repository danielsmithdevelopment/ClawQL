/**
 * HashiCorp Vault KV v2 store for org connection-secret ciphertext.
 * Cluster deploys set VAULT_KUBERNETES_ROLE and log in with the pod ServiceAccount JWT.
 * Local runs may set VAULT_TOKEN when no Kubernetes role is configured.
 */
import { readFileSync } from "node:fs";
import { Effect } from "effect";

export type ConnectionSecretsFile = {
  readonly version: 1;
  readonly secrets: Record<string, string>;
};

const DEFAULT_K8S_TOKEN_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/token";

type CachedVaultToken = {
  readonly token: string;
  readonly expiresAtMs: number;
};

let cachedKubernetesToken: CachedVaultToken | undefined;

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
  if (!env.VAULT_ADDR?.trim()) return false;
  if (env.VAULT_KUBERNETES_ROLE?.trim() && kubernetesJwt(env)) return true;
  return Boolean(env.VAULT_TOKEN?.trim());
}

async function resolveVaultToken(env: NodeJS.ProcessEnv): Promise<string> {
  const role = env.VAULT_KUBERNETES_ROLE?.trim();
  if (role) {
    const now = Date.now();
    if (cachedKubernetesToken && cachedKubernetesToken.expiresAtMs > now + 30_000) {
      return cachedKubernetesToken.token;
    }
    const jwt = kubernetesJwt(env);
    if (!jwt) throw new Error("Vault Kubernetes auth token is missing");
    const mount = env.VAULT_KUBERNETES_AUTH_MOUNT?.trim() || "kubernetes";
    const res = await fetch(`${vaultBase(env)}/v1/auth/${encodeURIComponent(mount)}/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role, jwt }),
    });
    if (!res.ok) throw new Error(`Vault Kubernetes login failed HTTP ${res.status}`);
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
  const token = env.VAULT_TOKEN?.trim();
  if (!token) throw new Error("Vault token is not configured");
  return token;
}

export function orgIdFromHome(home: string): string {
  const parts = home.replace(/\\/g, "/").split("/").filter(Boolean);
  const idx = parts.lastIndexOf("orgs");
  if (idx >= 0 && parts[idx + 1]) return parts[idx + 1]!;
  return "local";
}

function vaultBase(env: NodeJS.ProcessEnv): string {
  return env.VAULT_ADDR!.trim().replace(/\/$/, "");
}

function secretPath(orgId: string): string {
  return `secret/data/clawql/orgs/${encodeURIComponent(orgId)}/connection-secrets`;
}

function metadataPath(orgId: string): string {
  return `secret/metadata/clawql/orgs/${encodeURIComponent(orgId)}/connection-secrets`;
}

async function vaultFetch(
  env: NodeJS.ProcessEnv,
  path: string,
  init?: RequestInit
): Promise<Response> {
  const token = await resolveVaultToken(env);
  return fetch(`${vaultBase(env)}/v1/${path}`, {
    ...init,
    headers: {
      "X-Vault-Token": token,
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
}

export const readHashicorpConnectionSecretsEffect = (
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<ConnectionSecretsFile, Error> =>
  Effect.tryPromise({
    try: async () => {
      const res = await vaultFetch(env, secretPath(orgId));
      if (res.status === 404) return { version: 1 as const, secrets: {} };
      if (!res.ok) {
        throw new Error(`Vault read failed HTTP ${res.status}`);
      }
      const body = (await res.json()) as {
        data?: { data?: { secrets?: Record<string, string>; version?: number } };
      };
      const secrets = body.data?.data?.secrets ?? {};
      return { version: 1 as const, secrets };
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export const writeHashicorpConnectionSecretsEffect = (
  orgId: string,
  file: ConnectionSecretsFile,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<{ readonly version: number }, Error> =>
  Effect.tryPromise({
    try: async () => {
      const res = await vaultFetch(env, secretPath(orgId), {
        method: "POST",
        body: JSON.stringify({ data: { version: 1, secrets: file.secrets } }),
      });
      if (!res.ok) {
        throw new Error(`Vault write failed HTTP ${res.status}`);
      }
      const body = (await res.json()) as { data?: { version?: number } };
      return { version: body.data?.version ?? 0 };
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export const destroyHashicorpConnectionSecretsEffect = (
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, Error> =>
  Effect.tryPromise({
    try: async () => {
      const res = await vaultFetch(env, metadataPath(orgId), { method: "DELETE" });
      if (!res.ok && res.status !== 404) {
        throw new Error(`Vault destroy failed HTTP ${res.status}`);
      }
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
