/**
 * Org secrets-manager import (Agent Chat P10).
 *
 * Talks Connect-compatible HTTP with a token stored in the org vault.
 * Listing returns titles only. Imported field values are written to
 * `$ORG_HOME/vault/providers.json` and never returned to the UI.
 *
 * Does not read 1Password app data, keychains, or host credential files.
 * Does not fall back to host env when the manager is unreachable.
 */
import { readJsonObjectFile, writeJsonObjectFileAtomic } from "clawql-core";
import { Effect } from "effect";
import { chmod, mkdir, unlink } from "node:fs/promises";
import { join } from "node:path";

import { randomBytes } from "node:crypto";

import { AGENT_CHAT_MODEL_VAULT_BY_ENV } from "@/lib/managed/live/agent-chat-model-secrets";
import { appendManagedAuditChainEntryEffect } from "@/lib/managed/live/audit-chain";
import { clockTime } from "@/lib/managed/live/impersonation";
import { resolveDashboardManagedHomeEffect } from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

export const SECRETS_MANAGER_VAULT_REL_PATH = "vault/secrets-manager.json";
export const ORG_PROVIDERS_VAULT_REL_PATH = "vault/providers.json";

export const AGENT_CHAT_IMPORT_VAULT_PROPERTIES = [
  ...new Set(Object.values(AGENT_CHAT_MODEL_VAULT_BY_ENV)),
] as const;

export type AgentChatImportVaultProperty = (typeof AGENT_CHAT_IMPORT_VAULT_PROPERTIES)[number];

export type SecretsManagerMode = "connect" | "service_account";

export type SecretsManagerStored = {
  readonly version: 1;
  readonly mode: SecretsManagerMode;
  readonly endpoint: string;
  readonly token: string;
  readonly updatedAt: string;
};

export type SecretsManagerStatus = {
  readonly configured: boolean;
  readonly mode: SecretsManagerMode | null;
  readonly endpoint: string | null;
  readonly tokenLastFour: string | null;
  readonly modelProperties: Readonly<Record<string, boolean>>;
};

export type SecretsManagerTitleRow = {
  readonly id: string;
  readonly title: string;
};

export type SecretsManagerFieldRow = {
  readonly id: string;
  readonly label: string;
};

export class SecretsManagerError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "SecretsManagerError";
    this.status = status;
    this.code = code;
  }
}

const CONNECT_TIMEOUT_MS = 5_000;

const IMPORTABLE = new Set<string>(AGENT_CHAT_IMPORT_VAULT_PROPERTIES);

function lastFour(token: string): string {
  const t = token.trim();
  if (!t) return "";
  return t.length <= 4 ? t : t.slice(-4);
}

function isMode(value: unknown): value is SecretsManagerMode {
  return value === "connect" || value === "service_account";
}

export function parseSecretsManagerEndpoint(raw: string): string {
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new SecretsManagerError(
      "Secrets manager endpoint must be an http or https URL",
      400,
      "invalid_endpoint"
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SecretsManagerError(
      "Secrets manager endpoint must be an http or https URL",
      400,
      "invalid_endpoint"
    );
  }
  if (!url.hostname) {
    throw new SecretsManagerError(
      "Secrets manager endpoint must include a host",
      400,
      "invalid_endpoint"
    );
  }
  if (url.username || url.password) {
    throw new SecretsManagerError(
      "Secrets manager endpoint must not include credentials",
      400,
      "invalid_endpoint"
    );
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    host === "metadata.google.internal" ||
    host === "metadata" ||
    /^169\.254\./.test(host) ||
    host.startsWith("fe80:")
  ) {
    throw new SecretsManagerError(
      "Secrets manager endpoint must not be a link-local or metadata address",
      400,
      "invalid_endpoint"
    );
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

async function sealSecretsManagerAudit(input: {
  readonly orgId: string;
  readonly actor: string;
  readonly action: string;
  readonly outcome: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
  await Effect.runPromise(
    appendManagedAuditChainEntryEffect({
      entry: {
        id: `aud_${randomBytes(8).toString("hex")}`,
        orgId: input.orgId,
        time: clockTime(),
        actor: input.actor,
        action: input.action,
        outcome: input.outcome,
        tone: "ok",
      },
      env: input.env,
    })
  );
}

function sanitizeManagerFailure(status: number, code: string): SecretsManagerError {
  if (status === 401 || status === 403) {
    return new SecretsManagerError(
      "Secrets manager refused the stored token",
      502,
      "manager_unauthorized"
    );
  }
  return new SecretsManagerError("Secrets manager is unreachable or returned an error", 502, code);
}

async function orgHome(orgId: string, env: NodeJS.ProcessEnv): Promise<string> {
  return Effect.runPromise(resolveDashboardManagedHomeEffect({ orgId, env }));
}

function configPath(home: string): string {
  return join(home, SECRETS_MANAGER_VAULT_REL_PATH);
}

function providersPath(home: string): string {
  return join(home, ORG_PROVIDERS_VAULT_REL_PATH);
}

async function readStored(path: string): Promise<SecretsManagerStored | null> {
  const parsed = await readJsonObjectFile(path);
  if (!parsed) return null;
  if (parsed.version !== 1 || !isMode(parsed.mode)) {
    throw new SecretsManagerError("Secrets manager config is corrupt", 500, "corrupt_config");
  }
  if (typeof parsed.endpoint !== "string" || typeof parsed.token !== "string") {
    throw new SecretsManagerError("Secrets manager config is corrupt", 500, "corrupt_config");
  }
  if (!parsed.endpoint.trim() || !parsed.token.trim()) {
    throw new SecretsManagerError("Secrets manager config is corrupt", 500, "corrupt_config");
  }
  return {
    version: 1,
    mode: parsed.mode,
    endpoint: parsed.endpoint.trim(),
    token: parsed.token,
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
  };
}

async function readProviders(path: string): Promise<Record<string, string>> {
  const parsed = await readJsonObjectFile(path);
  if (!parsed) return {};
  const data: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === "string" && v.trim()) data[k] = v.trim();
  }
  return data;
}

function modelPropertyFlags(vault: Record<string, string>): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const prop of AGENT_CHAT_IMPORT_VAULT_PROPERTIES) {
    out[prop] = Boolean(vault[prop]?.trim());
  }
  return out;
}

type FetchImpl = typeof fetch;

async function managerFetch(input: {
  readonly endpoint: string;
  readonly token: string;
  readonly path: string;
  readonly fetchImpl?: FetchImpl;
}): Promise<unknown> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const url = `${input.endpoint}${input.path}`;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${input.token}`,
        Accept: "application/json",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS),
    });
  } catch {
    throw new SecretsManagerError("Secrets manager is unreachable", 502, "manager_unreachable");
  }
  if (res.status >= 300 && res.status < 400) {
    throw new SecretsManagerError(
      "Secrets manager redirected the request",
      502,
      "manager_redirect"
    );
  }
  if (!res.ok) {
    throw sanitizeManagerFailure(res.status, `manager_http_${res.status}`);
  }
  try {
    return (await res.json()) as unknown;
  } catch {
    throw new SecretsManagerError(
      "Secrets manager returned an unreadable response",
      502,
      "manager_parse_failed"
    );
  }
}

function asObjectArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new SecretsManagerError(
      "Secrets manager returned an unexpected list",
      502,
      "manager_parse_failed"
    );
  }
  return value.filter((row): row is Record<string, unknown> => {
    return Boolean(row) && typeof row === "object" && !Array.isArray(row);
  });
}

function titleRowsFromVaults(payload: unknown): SecretsManagerTitleRow[] {
  return asObjectArray(payload)
    .map((row) => {
      const id = typeof row.id === "string" ? row.id.trim() : "";
      const title =
        (typeof row.name === "string" && row.name.trim()) ||
        (typeof row.title === "string" && row.title.trim()) ||
        "";
      return { id, title };
    })
    .filter((row) => row.id && row.title)
    .sort((a, b) => a.title.localeCompare(b.title));
}

function titleRowsFromItems(payload: unknown): SecretsManagerTitleRow[] {
  return asObjectArray(payload)
    .map((row) => {
      const id = typeof row.id === "string" ? row.id.trim() : "";
      const title = typeof row.title === "string" ? row.title.trim() : "";
      return { id, title };
    })
    .filter((row) => row.id && row.title)
    .sort((a, b) => a.title.localeCompare(b.title));
}

function fieldRowsFromItem(payload: unknown): {
  readonly fields: SecretsManagerFieldRow[];
  readonly values: ReadonlyMap<string, string>;
} {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new SecretsManagerError(
      "Secrets manager returned an unexpected item",
      502,
      "manager_parse_failed"
    );
  }
  const fieldsRaw = (payload as { fields?: unknown }).fields;
  const rows = Array.isArray(fieldsRaw) ? fieldsRaw : [];
  const fields: SecretsManagerFieldRow[] = [];
  const values = new Map<string, string>();
  for (const raw of rows) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const label =
      (typeof rec.label === "string" && rec.label.trim()) ||
      (typeof rec.purpose === "string" && rec.purpose.trim()) ||
      id;
    const value = typeof rec.value === "string" ? rec.value : "";
    if (!id || !label) continue;
    fields.push({ id, label });
    if (value.trim()) {
      values.set(id, value);
      values.set(`label:${label.toLowerCase()}`, value);
    }
  }
  return { fields, values };
}

async function requireConfigured(
  orgId: string,
  env: NodeJS.ProcessEnv
): Promise<{ home: string; stored: SecretsManagerStored }> {
  const home = await orgHome(orgId, env);
  const stored = await readStored(configPath(home));
  if (!stored) {
    throw new SecretsManagerError(
      "Secrets manager is not configured for this org",
      400,
      "not_configured"
    );
  }
  return { home, stored };
}

export const getSecretsManagerStatusEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<SecretsManagerStatus, SecretsManagerError> =>
  Effect.tryPromise({
    try: async () => {
      const env = input.env ?? process.env;
      const home = await orgHome(input.orgId, env);
      const stored = await readStored(configPath(home));
      const vault = await readProviders(providersPath(home));
      return {
        configured: Boolean(stored),
        mode: stored?.mode ?? null,
        endpoint: stored?.endpoint ?? null,
        tokenLastFour: stored ? lastFour(stored.token) : null,
        modelProperties: modelPropertyFlags(vault),
      };
    },
    catch: (cause) =>
      cause instanceof SecretsManagerError
        ? cause
        : new SecretsManagerError(
            cause instanceof Error ? cause.message : String(cause),
            500,
            "status_failed"
          ),
  });

export const configureSecretsManagerEffect = (input: {
  readonly session: ManagedSession;
  readonly mode: string;
  readonly endpoint: string;
  readonly token: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: FetchImpl;
}): Effect.Effect<SecretsManagerStatus, SecretsManagerError> =>
  Effect.tryPromise({
    try: async () => {
      const env = input.env ?? process.env;
      if (!isMode(input.mode)) {
        throw new SecretsManagerError(
          "mode must be connect or service_account",
          400,
          "invalid_mode"
        );
      }
      const endpoint = parseSecretsManagerEndpoint(input.endpoint);
      const token = input.token.trim();
      if (!token) {
        throw new SecretsManagerError("token required", 400, "token_required");
      }
      // Probe before persist. Unreachable manager is a failed configure, not a save.
      await managerFetch({
        endpoint,
        token,
        path: "/v1/vaults",
        fetchImpl: input.fetchImpl,
      });
      const home = await orgHome(input.session.orgId, env);
      await mkdir(join(home, "vault"), { recursive: true });
      const stored: SecretsManagerStored = {
        version: 1,
        mode: input.mode,
        endpoint,
        token,
        updatedAt: new Date().toISOString(),
      };
      await sealSecretsManagerAudit({
        orgId: input.session.orgId,
        actor: input.session.displayName || input.session.email,
        action: "secrets_manager.configure",
        outcome: `Configured ${input.mode} secrets manager`,
        env,
      });
      await writeJsonObjectFileAtomic(configPath(home), stored, { mode: 0o600 });
      await chmod(configPath(home), 0o600);
      return Effect.runPromise(getSecretsManagerStatusEffect({ orgId: input.session.orgId, env }));
    },
    catch: (cause) =>
      cause instanceof SecretsManagerError
        ? cause
        : new SecretsManagerError("Secrets manager configure failed", 502, "configure_failed"),
  });

export const disconnectSecretsManagerEffect = (input: {
  readonly session: ManagedSession;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<SecretsManagerStatus, SecretsManagerError> =>
  Effect.tryPromise({
    try: async () => {
      const env = input.env ?? process.env;
      const home = await orgHome(input.session.orgId, env);
      await sealSecretsManagerAudit({
        orgId: input.session.orgId,
        actor: input.session.displayName || input.session.email,
        action: "secrets_manager.disconnect",
        outcome: "Disconnected secrets manager",
        env,
      });
      try {
        await unlink(configPath(home));
      } catch (cause) {
        const code = (cause as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT") throw cause;
      }
      return Effect.runPromise(getSecretsManagerStatusEffect({ orgId: input.session.orgId, env }));
    },
    catch: (cause) =>
      cause instanceof SecretsManagerError
        ? cause
        : new SecretsManagerError("Secrets manager disconnect failed", 500, "disconnect_failed"),
  });

export const listSecretsManagerVaultsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: FetchImpl;
}): Effect.Effect<readonly SecretsManagerTitleRow[], SecretsManagerError> =>
  Effect.tryPromise({
    try: async () => {
      const env = input.env ?? process.env;
      const { stored } = await requireConfigured(input.orgId, env);
      const payload = await managerFetch({
        endpoint: stored.endpoint,
        token: stored.token,
        path: "/v1/vaults",
        fetchImpl: input.fetchImpl,
      });
      return titleRowsFromVaults(payload);
    },
    catch: (cause) =>
      cause instanceof SecretsManagerError
        ? cause
        : new SecretsManagerError("Secrets manager list failed", 502, "manager_unreachable"),
  });

export const listSecretsManagerItemsEffect = (input: {
  readonly orgId: string;
  readonly vaultId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: FetchImpl;
}): Effect.Effect<readonly SecretsManagerTitleRow[], SecretsManagerError> =>
  Effect.tryPromise({
    try: async () => {
      const env = input.env ?? process.env;
      const vaultId = input.vaultId.trim();
      if (!vaultId) {
        throw new SecretsManagerError("vaultId required", 400, "vault_id_required");
      }
      const { stored } = await requireConfigured(input.orgId, env);
      const payload = await managerFetch({
        endpoint: stored.endpoint,
        token: stored.token,
        path: `/v1/vaults/${encodeURIComponent(vaultId)}/items`,
        fetchImpl: input.fetchImpl,
      });
      return titleRowsFromItems(payload);
    },
    catch: (cause) =>
      cause instanceof SecretsManagerError
        ? cause
        : new SecretsManagerError("Secrets manager list failed", 502, "manager_unreachable"),
  });

export const listSecretsManagerFieldsEffect = (input: {
  readonly orgId: string;
  readonly vaultId: string;
  readonly itemId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: FetchImpl;
}): Effect.Effect<readonly SecretsManagerFieldRow[], SecretsManagerError> =>
  Effect.tryPromise({
    try: async () => {
      const env = input.env ?? process.env;
      const vaultId = input.vaultId.trim();
      const itemId = input.itemId.trim();
      if (!vaultId || !itemId) {
        throw new SecretsManagerError("vaultId and itemId required", 400, "item_required");
      }
      const { stored } = await requireConfigured(input.orgId, env);
      const payload = await managerFetch({
        endpoint: stored.endpoint,
        token: stored.token,
        path: `/v1/vaults/${encodeURIComponent(vaultId)}/items/${encodeURIComponent(itemId)}`,
        fetchImpl: input.fetchImpl,
      });
      return fieldRowsFromItem(payload).fields;
    },
    catch: (cause) =>
      cause instanceof SecretsManagerError
        ? cause
        : new SecretsManagerError("Secrets manager list failed", 502, "manager_unreachable"),
  });

export const importSecretsManagerFieldEffect = (input: {
  readonly session: ManagedSession;
  readonly vaultId: string;
  readonly itemId: string;
  readonly fieldId?: string;
  readonly fieldLabel?: string;
  readonly vaultProperty: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: FetchImpl;
}): Effect.Effect<
  { readonly imported: true; readonly vaultProperty: string; readonly configured: true },
  SecretsManagerError
> =>
  Effect.tryPromise({
    try: async () => {
      const env = input.env ?? process.env;
      const vaultProperty = input.vaultProperty.trim();
      if (!IMPORTABLE.has(vaultProperty)) {
        throw new SecretsManagerError(
          "vaultProperty must be an Agent Chat model credential property",
          400,
          "invalid_vault_property"
        );
      }
      const vaultId = input.vaultId.trim();
      const itemId = input.itemId.trim();
      if (!vaultId || !itemId) {
        throw new SecretsManagerError("vaultId and itemId required", 400, "item_required");
      }
      const { home, stored } = await requireConfigured(input.session.orgId, env);
      const payload = await managerFetch({
        endpoint: stored.endpoint,
        token: stored.token,
        path: `/v1/vaults/${encodeURIComponent(vaultId)}/items/${encodeURIComponent(itemId)}`,
        fetchImpl: input.fetchImpl,
      });
      const { values } = fieldRowsFromItem(payload);
      const fieldId = input.fieldId?.trim() ?? "";
      const fieldLabel = input.fieldLabel?.trim() ?? "";
      const value =
        (fieldId && values.get(fieldId)) ||
        (fieldLabel && values.get(`label:${fieldLabel.toLowerCase()}`)) ||
        "";
      if (!value.trim()) {
        throw new SecretsManagerError("Selected field has no importable value", 400, "field_empty");
      }
      const path = providersPath(home);
      const current = await readProviders(path);
      const next = { ...current, [vaultProperty]: value.trim() };
      await mkdir(join(home, "vault"), { recursive: true });
      await sealSecretsManagerAudit({
        orgId: input.session.orgId,
        actor: input.session.displayName || input.session.email,
        action: "secrets_manager.import",
        outcome: `Imported ${vaultProperty} into org vault`,
        env,
      });
      await writeJsonObjectFileAtomic(path, next, { mode: 0o600 });
      await chmod(path, 0o600);
      return { imported: true as const, vaultProperty, configured: true as const };
    },
    catch: (cause) =>
      cause instanceof SecretsManagerError
        ? cause
        : new SecretsManagerError("Secrets manager import failed", 502, "manager_unreachable"),
  });
