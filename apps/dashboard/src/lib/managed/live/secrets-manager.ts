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
import {
  extractEmbeddedIpv4,
  isPrivateOrLoopbackIp,
  readJsonObjectFile,
  updateJsonObject,
  writeJsonObjectFileAtomic,
} from "clawql-core";
import { Effect } from "effect";
import { randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { chmod, mkdir, unlink } from "node:fs/promises";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { join } from "node:path";
import { checkServerIdentity } from "node:tls";
import { Agent, fetch as undiciFetch } from "undici";

import { AGENT_CHAT_MODEL_VAULT_BY_ENV } from "@/lib/managed/live/agent-chat-model-secrets";
import {
  appendManagedAuditChainEntryEffect,
  type AuditActionName,
} from "@/lib/managed/live/audit-chain";
import { isSharedMultiTenantWithoutDeployOrg } from "@/lib/managed/deploy-scoped";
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
  if (isBlockedSecretsManagerHostname(host) || isBlockedSecretsManagerAddress(host)) {
    throw blockedEndpointError();
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

const LINK_LOCAL_V4 = new BlockList();
LINK_LOCAL_V4.addSubnet("169.254.0.0", 16, "ipv4");
const LINK_LOCAL_V6 = new BlockList();
LINK_LOCAL_V6.addSubnet("fe80::", 10, "ipv6");
const METADATA_V6 = new BlockList();
METADATA_V6.addAddress("fd00:ec2::254", "ipv6");

function blockedEndpointError(): SecretsManagerError {
  return new SecretsManagerError(
    "Secrets manager endpoint must not be a link-local or metadata address",
    400,
    "invalid_endpoint"
  );
}

function isBlockedSecretsManagerHostname(host: string): boolean {
  return host === "metadata.google.internal" || host === "metadata" || host === "metadata.google";
}

/** Link-local and cloud metadata addresses. Private and loopback Connect hosts stay allowed. */
export function isBlockedSecretsManagerAddress(raw: string): boolean {
  const address =
    raw
      .replace(/^\[|\]$/g, "")
      .split("%")[0]
      ?.toLowerCase() ?? "";
  if (!address) return true;
  const embedded = extractEmbeddedIpv4(address);
  const mapped = embedded === "malformed" ? null : (embedded ?? ipv4FromMapped(address));
  const candidate = mapped ?? address;
  const family = isIP(candidate);
  if (family === 4) {
    if (LINK_LOCAL_V4.check(candidate, "ipv4")) return true;
    // Alibaba metadata is outside link-local.
    return candidate === "100.100.100.200";
  }
  if (family === 6) {
    return LINK_LOCAL_V6.check(candidate, "ipv6") || METADATA_V6.check(candidate, "ipv6");
  }
  return false;
}

function ipv4FromMapped(address: string): string | null {
  if (!address.startsWith("::ffff:")) return null;
  const tail = address.slice("::ffff:".length);
  if (isIP(tail) === 4) return tail;
  const parts = tail.split(":");
  if (parts.length !== 2) return null;
  const hi = Number.parseInt(parts[0] ?? "", 16);
  const lo = Number.parseInt(parts[1] ?? "", 16);
  if (!Number.isFinite(hi) || !Number.isFinite(lo)) return null;
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export type SecretsManagerLookup = (
  hostname: string
) => Promise<readonly { readonly address: string; readonly family: number }[]>;

async function defaultSecretsManagerLookup(
  hostname: string
): Promise<readonly { readonly address: string; readonly family: number }[]> {
  return dnsLookup(hostname, { all: true, verbatim: true });
}

export type SecretsManagerResolvedTarget = {
  readonly hostname: string;
  readonly addresses: readonly { readonly address: string; readonly family: 4 | 6 }[];
};

/** Resolve the endpoint host and refuse when any address is link-local or metadata. */
export async function resolveSecretsManagerTarget(
  endpoint: string,
  lookupImpl: SecretsManagerLookup = defaultSecretsManagerLookup
): Promise<SecretsManagerResolvedTarget> {
  const parsed = parseSecretsManagerEndpoint(endpoint);
  const url = new URL(parsed);
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const literal = isIP(hostname);
  let rows: readonly { readonly address: string; readonly family: number }[];
  if (literal === 4 || literal === 6) {
    rows = [{ address: hostname, family: literal }];
  } else {
    try {
      rows = await lookupImpl(hostname);
    } catch {
      throw new SecretsManagerError(
        "Secrets manager endpoint did not resolve",
        400,
        "invalid_endpoint"
      );
    }
  }
  if (rows.length === 0) {
    throw new SecretsManagerError(
      "Secrets manager endpoint did not resolve",
      400,
      "invalid_endpoint"
    );
  }
  const addresses: { address: string; family: 4 | 6 }[] = [];
  for (const row of rows) {
    if (isBlockedSecretsManagerAddress(row.address)) throw blockedEndpointError();
    // A company's own deployment often has its Connect server on the same network. On a
    // console shared by many companies, that network is ours and not the customer's.
    if (isSharedMultiTenantWithoutDeployOrg(process.env) && isPrivateOrLoopbackIp(row.address)) {
      throw new SecretsManagerError(
        "Secrets manager endpoint must be a public address",
        400,
        "invalid_endpoint"
      );
    }
    const family = isIP(row.address.replace(/^\[|\]$/g, ""));
    if (family !== 4 && family !== 6) throw blockedEndpointError();
    addresses.push({ address: row.address, family });
  }
  return { hostname, addresses };
}

function pinnedLookup(addresses: SecretsManagerResolvedTarget["addresses"]): LookupFunction {
  return (_hostname, options, callback) => {
    const all = typeof options === "object" && options !== null && options.all === true;
    if (all) {
      callback(
        null,
        addresses.map((row) => ({ address: row.address, family: row.family }))
      );
      return;
    }
    const first = addresses[0]!;
    callback(null, first.address, first.family);
  };
}

function hostHeader(url: URL): string {
  return url.host;
}

async function sealSecretsManagerAudit(input: {
  readonly orgId: string;
  readonly actor: string;
  readonly action: AuditActionName;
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

type FetchImpl = (input: string, init: RequestInit & { dispatcher?: Agent }) => Promise<Response>;

async function assertRedirectTargetAllowed(
  location: string | null,
  requestUrl: URL,
  lookupImpl: SecretsManagerLookup
): Promise<void> {
  if (!location?.trim()) return;
  let next: URL;
  try {
    next = new URL(location, requestUrl);
  } catch {
    throw new SecretsManagerError(
      "Secrets manager redirect target is not allowed",
      502,
      "manager_redirect_blocked"
    );
  }
  try {
    parseSecretsManagerEndpoint(next.href);
    await resolveSecretsManagerTarget(next.origin, lookupImpl);
  } catch {
    throw new SecretsManagerError(
      "Secrets manager redirect target is not allowed",
      502,
      "manager_redirect_blocked"
    );
  }
}

async function managerFetch(input: {
  readonly endpoint: string;
  readonly token: string;
  readonly path: string;
  readonly fetchImpl?: FetchImpl;
  readonly lookup?: SecretsManagerLookup;
}): Promise<unknown> {
  const lookupImpl = input.lookup ?? defaultSecretsManagerLookup;
  const endpoint = parseSecretsManagerEndpoint(input.endpoint);
  const requestUrl = new URL(`${endpoint}${input.path}`);
  const resolved = await resolveSecretsManagerTarget(endpoint, lookupImpl);
  // Connect through a lookup that can only return the addresses checked above.
  // The request URL keeps the original hostname so Host and TLS SNI stay intact.
  const dispatcher = new Agent({
    connect: {
      lookup: pinnedLookup(resolved.addresses),
      servername: isIP(resolved.hostname) ? undefined : resolved.hostname,
      checkServerIdentity: (_host, cert) => checkServerIdentity(resolved.hostname, cert),
    },
  });
  const fetchImpl: FetchImpl =
    input.fetchImpl ??
    ((url, init) => undiciFetch(url, init as never) as unknown as Promise<Response>);
  try {
    let res: Response;
    try {
      res = await fetchImpl(requestUrl.toString(), {
        method: "GET",
        headers: {
          Authorization: `Bearer ${input.token}`,
          Accept: "application/json",
          Host: hostHeader(requestUrl),
        },
        redirect: "manual",
        signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS),
        dispatcher,
      });
    } catch (cause) {
      if (cause instanceof SecretsManagerError) throw cause;
      throw new SecretsManagerError("Secrets manager is unreachable", 502, "manager_unreachable");
    }
    if (res.status >= 300 && res.status < 400) {
      await assertRedirectTargetAllowed(res.headers.get("location"), requestUrl, lookupImpl);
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
  } finally {
    await dispatcher.close().catch(() => undefined);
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
  readonly lookup?: SecretsManagerLookup;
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
        lookup: input.lookup,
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
      await writeJsonObjectFileAtomic(configPath(home), stored, { mode: 0o600, env });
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
  readonly lookup?: SecretsManagerLookup;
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
        lookup: input.lookup,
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
  readonly lookup?: SecretsManagerLookup;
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
        lookup: input.lookup,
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
  readonly lookup?: SecretsManagerLookup;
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
        lookup: input.lookup,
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
  readonly lookup?: SecretsManagerLookup;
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
        lookup: input.lookup,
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
      await mkdir(join(home, "vault"), { recursive: true });
      await sealSecretsManagerAudit({
        orgId: input.session.orgId,
        actor: input.session.displayName || input.session.email,
        action: "secrets_manager.import",
        outcome: `Imported ${vaultProperty} into org vault`,
        env,
      });
      await updateJsonObject(
        path,
        (current) => ({ ...(current ?? {}), [vaultProperty]: value.trim() }),
        env
      );
      await chmod(path, 0o600);
      return { imported: true as const, vaultProperty, configured: true as const };
    },
    catch: (cause) =>
      cause instanceof SecretsManagerError
        ? cause
        : new SecretsManagerError("Secrets manager import failed", 502, "manager_unreachable"),
  });
