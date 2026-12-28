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

export type ConnectionSecretsWithVersion = {
  readonly file: ConnectionSecretsFile;
  readonly metadataVersion: number;
};

export type WriteHashicorpConnectionSecretsOptions = {
  /** Vault KV v2 check-and-set version (`0` requires the secret not to exist yet). */
  readonly cas?: number;
};

export type UpdateHashicorpConnectionSecretsOptions = {
  readonly maxAttempts?: number;
};

const DEFAULT_VAULT_CAS_MAX_ATTEMPTS = 16;

function isVaultCasConflict(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 409) return false;
  const lower = bodyText.toLowerCase();
  return (
    lower.includes("check-and-set") ||
    lower.includes("cas") ||
    lower.includes("version mismatch")
  );
}

function parseMetadataVersion(value: unknown): number {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }
  return 0;
}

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

async function readHashicorpConnectionSecretsWithVersionRaw(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<ConnectionSecretsWithVersion> {
  const res = await vaultFetch(env, secretPath(orgId));
  if (res.status === 404) {
    return { file: { version: 1 as const, secrets: {} }, metadataVersion: 0 };
  }
  if (!res.ok) {
    throw new Error(`Vault read failed HTTP ${res.status}`);
  }
  const body = (await res.json()) as {
    data?: {
      data?: { secrets?: Record<string, string>; version?: number };
      metadata?: { version?: number };
    };
  };
  const secrets = body.data?.data?.secrets ?? {};
  const metadataVersion = parseMetadataVersion(body.data?.metadata?.version);
  return { file: { version: 1 as const, secrets }, metadataVersion };
}

export const readHashicorpConnectionSecretsWithVersionEffect = (
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<ConnectionSecretsWithVersion, Error> =>
  Effect.tryPromise({
    try: () => readHashicorpConnectionSecretsWithVersionRaw(orgId, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export const readHashicorpConnectionSecretsEffect = (
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<ConnectionSecretsFile, Error> =>
  readHashicorpConnectionSecretsWithVersionEffect(orgId, env).pipe(
    Effect.map((result) => result.file)
  );

export const writeHashicorpConnectionSecretsEffect = (
  orgId: string,
  file: ConnectionSecretsFile,
  env: NodeJS.ProcessEnv = process.env,
  options?: WriteHashicorpConnectionSecretsOptions
): Effect.Effect<{ readonly version: number }, Error> =>
  Effect.tryPromise({
    try: async () => {
      const payload: {
        options?: { cas: number };
        data: { version: 1; secrets: Record<string, string> };
      } = {
        data: { version: 1, secrets: file.secrets },
      };
      if (options?.cas !== undefined) {
        payload.options = { cas: options.cas };
      }
      const res = await vaultFetch(env, secretPath(orgId), {
        method: "POST",
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(
          detail ? `Vault write failed HTTP ${res.status}: ${detail}` : `Vault write failed HTTP ${res.status}`
        );
      }
      const body = (await res.json()) as { data?: { version?: number } };
      return { version: body.data?.version ?? 0 };
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

/**
 * Atomic read-merge-write using Vault KV v2 check-and-set (`options.cas`).
 * Re-reads the latest secret bundle and retries on CAS conflict (HTTP 400/409)
 * so concurrent writes from multiple replicas never overwrite each other.
 */
export const updateHashicorpConnectionSecretsEffect = (
  orgId: string,
  change: (current: Record<string, string>) => Record<string, string>,
  env: NodeJS.ProcessEnv = process.env,
  options?: UpdateHashicorpConnectionSecretsOptions
): Effect.Effect<{ readonly version: number; readonly file: ConnectionSecretsFile }, Error> =>
  Effect.tryPromise({
    try: async () => {
      const maxAttempts = Math.max(1, options?.maxAttempts ?? DEFAULT_VAULT_CAS_MAX_ATTEMPTS);
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (attempt > 0) {
          const delayMs = Math.min(attempt * 10, 100) + Math.floor(Math.random() * 10);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        const current = await readHashicorpConnectionSecretsWithVersionRaw(orgId, env);
        const nextSecrets = change({ ...current.file.secrets });
        const res = await vaultFetch(env, secretPath(orgId), {
          method: "POST",
          body: JSON.stringify({
            options: { cas: current.metadataVersion },
            data: { version: 1, secrets: nextSecrets },
          }),
        });
        if (res.ok) {
          const body = (await res.json()) as { data?: { version?: number } };
          return {
            version: body.data?.version ?? current.metadataVersion + 1,
            file: { version: 1 as const, secrets: nextSecrets },
          };
        }
        const detail = await res.text().catch(() => "");
        if (isVaultCasConflict(res.status, detail) && attempt + 1 < maxAttempts) {
          continue;
        }
        if (isVaultCasConflict(res.status, detail)) {
          throw new Error(
            `Vault write CAS conflict after ${maxAttempts} attempts (HTTP ${res.status}): ${detail}`
          );
        }
        throw new Error(
          detail ? `Vault write failed HTTP ${res.status}: ${detail}` : `Vault write failed HTTP ${res.status}`
        );
      }
      throw new Error(`Vault write CAS conflict after ${maxAttempts} attempts`);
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
