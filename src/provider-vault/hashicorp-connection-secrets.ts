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
    lower.includes("check-and-set") || lower.includes("cas") || lower.includes("version mismatch")
  );
}

function parseMetadataVersion(value: unknown): number {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }
  return 0;
}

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

/**
 * Boot check for hosts that keep customer credentials in Vault. Throws when Vault
 * is unreachable, sealed, or refuses this pod's login.
 */
export async function assertVaultReady(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const addr = vaultAddr(env);
  if (!addr) throw new Error("VAULT_ADDR is not set");
  // A standby answers through the active node, so it is healthy for our purposes.
  const res = await fetch(`${addr}/v1/sys/health?standbyok=true&perfstandbyok=true`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(
      res.status === 503
        ? "Vault is sealed"
        : res.status === 501
          ? "Vault is not initialized"
          : `Vault health check returned HTTP ${res.status}`
    );
  }
  await resolveVaultToken(env);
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

export async function readHashicorpConnectionSecretsWithVersion(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<ConnectionSecretsWithVersion> {
  const res = await vaultFetch(env, secretPath(orgId));
  if (res.status === 404) {
    return { file: { version: 1, secrets: {} }, metadataVersion: 0 };
  }
  if (!res.ok) {
    throw new Error(`Vault read failed HTTP ${res.status}`);
  }
  const body = (await res.json()) as {
    data?: {
      data?: { secrets?: Record<string, string> };
      metadata?: { version?: number };
    };
  };
  return {
    file: { version: 1, secrets: body.data?.data?.secrets ?? {} },
    metadataVersion: parseMetadataVersion(body.data?.metadata?.version),
  };
}

export async function readHashicorpConnectionSecrets(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<ConnectionSecretsFile> {
  const result = await readHashicorpConnectionSecretsWithVersion(orgId, env);
  return result.file;
}

export async function writeHashicorpConnectionSecrets(
  orgId: string,
  file: ConnectionSecretsFile,
  env: NodeJS.ProcessEnv = process.env,
  options?: WriteHashicorpConnectionSecretsOptions
): Promise<number> {
  const payload: {
    options?: { cas: number };
    data: { version: 1; secrets: Record<string, string> };
  } = {
    data: { version: 1, secrets: file.secrets ?? {} },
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
      detail
        ? `Vault write failed HTTP ${res.status}: ${detail}`
        : `Vault write failed HTTP ${res.status}`
    );
  }
  const body = (await res.json()) as { data?: { version?: number } };
  return body.data?.version ?? 0;
}

/**
 * Atomic read-merge-write using Vault KV v2 check-and-set (`options.cas`).
 * Re-reads the latest secret bundle and retries on CAS conflict (HTTP 400/409)
 * so concurrent writes from multiple replicas never overwrite each other.
 * Returning `null` from `change` skips the Vault write as a no-op.
 */
export async function updateHashicorpConnectionSecrets(
  orgId: string,
  change: (current: Record<string, string>) => Record<string, string> | null,
  env: NodeJS.ProcessEnv = process.env,
  options?: UpdateHashicorpConnectionSecretsOptions
): Promise<{
  readonly version: number;
  readonly file: ConnectionSecretsFile;
  readonly written: boolean;
}> {
  const maxAttempts = Math.max(1, options?.maxAttempts ?? DEFAULT_VAULT_CAS_MAX_ATTEMPTS);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) {
      const delayMs = Math.min(attempt * 10, 100) + Math.floor(Math.random() * 10);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    const current = await readHashicorpConnectionSecretsWithVersion(orgId, env);
    const nextSecrets = change({ ...(current.file.secrets ?? {}) });
    if (nextSecrets === null) {
      return {
        version: current.metadataVersion,
        file: current.file,
        written: false,
      };
    }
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
        file: { version: 1, secrets: nextSecrets },
        written: true,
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
      detail
        ? `Vault write failed HTTP ${res.status}: ${detail}`
        : `Vault write failed HTTP ${res.status}`
    );
  }
  throw new Error(`Vault write CAS conflict after ${maxAttempts} attempts`);
}
