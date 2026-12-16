/**
 * Sync HashiCorp Vault KV reads for the gateway execute path.
 * Fail closed: a sealed or unreachable Vault returns no secrets.
 */
import { execFileSync } from "node:child_process";

export type ConnectionSecretsFile = {
  readonly version?: number;
  readonly secrets?: Record<string, string>;
};

export function hashicorpVaultConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.VAULT_ADDR?.trim() && env.VAULT_TOKEN?.trim());
}

function vaultCurl(
  env: NodeJS.ProcessEnv,
  method: string,
  path: string,
  body?: string
): {
  status: number;
  text: string;
} {
  const addr = env.VAULT_ADDR!.trim().replace(/\/$/, "");
  const args = [
    "-sS",
    "-o",
    "-",
    "-w",
    "\n%{http_code}",
    "-X",
    method,
    "-H",
    `X-Vault-Token: ${env.VAULT_TOKEN!.trim()}`,
    "-H",
    "content-type: application/json",
  ];
  if (body) args.push("--data", body);
  args.push(`${addr}/v1/${path}`);
  const out = execFileSync("curl", args, { encoding: "utf8", timeout: 5000 });
  const nl = out.lastIndexOf("\n");
  const status = Number(out.slice(nl + 1).trim());
  return { status: Number.isFinite(status) ? status : 0, text: out.slice(0, nl) };
}

export function readHashicorpConnectionSecretsSync(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): ConnectionSecretsFile {
  const path = `secret/data/clawql/orgs/${encodeURIComponent(orgId)}/connection-secrets`;
  const res = vaultCurl(env, "GET", path);
  if (res.status === 404) return { version: 1, secrets: {} };
  if (res.status !== 200) {
    throw new Error(`Vault read failed HTTP ${res.status}`);
  }
  const body = JSON.parse(res.text) as {
    data?: { data?: { secrets?: Record<string, string> } };
  };
  return { version: 1, secrets: body.data?.data?.secrets ?? {} };
}

export function writeHashicorpConnectionSecretsSync(
  orgId: string,
  file: ConnectionSecretsFile,
  env: NodeJS.ProcessEnv = process.env
): number {
  const path = `secret/data/clawql/orgs/${encodeURIComponent(orgId)}/connection-secrets`;
  const res = vaultCurl(
    env,
    "POST",
    path,
    JSON.stringify({ data: { version: 1, secrets: file.secrets ?? {} } })
  );
  if (res.status !== 200) {
    throw new Error(`Vault write failed HTTP ${res.status}`);
  }
  const body = JSON.parse(res.text) as { data?: { version?: number } };
  return body.data?.version ?? 0;
}

export function readHashicorpSecretVersionSync(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): number {
  const path = `secret/data/clawql/orgs/${encodeURIComponent(orgId)}/connection-secrets`;
  const res = vaultCurl(env, "GET", path);
  if (res.status !== 200) return 0;
  const body = JSON.parse(res.text) as { data?: { metadata?: { version?: number } } };
  return body.data?.metadata?.version ?? 0;
}
