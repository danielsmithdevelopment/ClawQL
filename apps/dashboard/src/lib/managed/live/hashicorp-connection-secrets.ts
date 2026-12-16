/**
 * HashiCorp Vault KV v2 store for org connection-secret ciphertext.
 * When VAULT_ADDR and VAULT_TOKEN are set, ciphertext lives only in Vault.
 */
import { Effect } from "effect";

export type ConnectionSecretsFile = {
  readonly version: 1;
  readonly secrets: Record<string, string>;
};

export function hashicorpVaultConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.VAULT_ADDR?.trim() && env.VAULT_TOKEN?.trim());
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
  return fetch(`${vaultBase(env)}/v1/${path}`, {
    ...init,
    headers: {
      "X-Vault-Token": env.VAULT_TOKEN!.trim(),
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
