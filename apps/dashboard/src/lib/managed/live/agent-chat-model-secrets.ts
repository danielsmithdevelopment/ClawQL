/**
 * ADR 0022 — resolve Agent Chat coding-agent model credentials from the org
 * provider vault (and Connections materialization), falling back to host env.
 *
 * Never logs secret values. Remote runners get opaque refs only.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { Effect } from "effect";

import { vaultProviderDataToEnv } from "@/lib/provider-vault-catalog";
import { materializeOrgConnectionVaultDataEffect } from "@/lib/managed/live/connection-accounts";
import {
  isManagedMultiTenantModeEffect,
  resolveDashboardManagedHomeEffect,
} from "@/lib/managed/org-home";

/** Allowlisted coding-agent model env keys (mirrors ACP child allowlist). */
export const AGENT_CHAT_MODEL_ENV_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "CLAUDE_API_KEY",
  "CURSOR_API_KEY",
  "CODEX_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "XAI_API_KEY",
] as const;

export type AgentChatModelEnvKey = (typeof AGENT_CHAT_MODEL_ENV_KEYS)[number];

/** Canonical vault property names (PROVIDER_VAULT_KEY_CATALOG / ADR 0022). */
export const AGENT_CHAT_MODEL_VAULT_BY_ENV: Readonly<Record<AgentChatModelEnvKey, string>> = {
  OPENAI_API_KEY: "openaiApiKey",
  ANTHROPIC_API_KEY: "anthropicApiKey",
  CLAUDE_API_KEY: "claudeApiKey",
  CURSOR_API_KEY: "cursorApiKey",
  CODEX_API_KEY: "codexApiKey",
  GEMINI_API_KEY: "geminiApiKey",
  GOOGLE_API_KEY: "googleApiKey",
  XAI_API_KEY: "xaiApiKey",
};

export type AgentChatCredentialSource = "org_vault" | "host_env" | "none";

export type AgentChatModelSecretBinding = {
  readonly envKey: AgentChatModelEnvKey;
  readonly vaultProperty: string;
  /** Present only for local_fallback injection — never serialize to logs/UI. */
  readonly value: string | null;
  readonly source: AgentChatCredentialSource;
  /** Opaque ref for remote runners (never the secret value). */
  readonly ref: string | null;
};

export type AgentChatModelSecretsResolution = {
  readonly bindings: readonly AgentChatModelSecretBinding[];
  /** Env extras for ACP local_fallback (values only; no source metadata). */
  readonly localFallbackEnv: Record<string, string>;
  /** Opaque refs for session.start on a remote runner. */
  readonly modelSecretRefs: readonly { readonly envKey: string; readonly ref: string }[];
  /** Aggregate source for UI honesty across relevant keys. */
  readonly credentialSource: AgentChatCredentialSource;
  /** Org (or deploy) requires vault; host_env was ignored for relevant keys. */
  readonly requireOrgVault: boolean;
  /** True when a relevant key had host_env only and was refused. */
  readonly refusedHostEnv: boolean;
};

/** Env keys that matter for a given Agent Chat provider id. Unknown and hatch ids have none. */
export function modelEnvKeysForProvider(providerId: string): readonly AgentChatModelEnvKey[] {
  switch (providerId) {
    case "claude":
      return ["ANTHROPIC_API_KEY", "CLAUDE_API_KEY"];
    case "codex":
      return ["CODEX_API_KEY", "OPENAI_API_KEY"];
    case "gemini":
      return ["GEMINI_API_KEY", "GOOGLE_API_KEY"];
    case "grok":
      return ["XAI_API_KEY"];
    case "cursor":
      return ["CURSOR_API_KEY"];
    case "pi":
    case "opencode":
      return ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
    case "antigravity":
      return ["GOOGLE_API_KEY", "GEMINI_API_KEY"];
    case "anthropic":
      return ["ANTHROPIC_API_KEY", "CLAUDE_API_KEY"];
    case "openai":
      return ["OPENAI_API_KEY"];
    case "google":
      return ["GOOGLE_API_KEY", "GEMINI_API_KEY"];
    case "xai":
      return ["XAI_API_KEY"];
    default:
      return [];
  }
}

/**
 * Claude Code signs in with its own account. The org-vault setting cannot
 * replace that login, so the surface must say the gate does not cover it.
 */
export function isSelfAuthenticatingAgent(providerId: string): boolean {
  return providerId === "claude";
}

/**
 * When the org requires vault credentials, a key-based provider is available
 * only if a vault binding resolved for it. Missing keys fail closed. Self-
 * authenticating agents stay outside this gate.
 */
export function orgVaultGateBlocks(input: {
  readonly requireOrgVault: boolean;
  readonly providerId: string;
  readonly credentialSource: AgentChatCredentialSource;
}): boolean {
  if (!input.requireOrgVault) return false;
  if (isSelfAuthenticatingAgent(input.providerId)) return false;
  return input.credentialSource !== "org_vault";
}

export function credentialSourceReason(
  source: AgentChatCredentialSource,
  options: {
    readonly requireOrgVault?: boolean;
    readonly refusedHostEnv?: boolean;
    readonly selfAuthenticating?: boolean;
  } = {}
): string | null {
  if (source === "org_vault") return "Credentials: org vault";
  if (source === "host_env") return "Credentials: using host credentials";
  if (options.requireOrgVault && options.selfAuthenticating) {
    return "This agent signs in with its own login. The org vault setting does not cover that login.";
  }
  if (options.requireOrgVault && options.refusedHostEnv) {
    return "Credentials: org vault required (host credentials disabled)";
  }
  if (options.requireOrgVault && source === "none") {
    return "Credentials: org vault required — add keys in Provider secrets / Connections";
  }
  return null;
}

/**
 * Deploy-level force-on (self-hosted / e2e). Org setting ORs with this.
 * Hosted mode always requires the org vault, whatever the org setting says.
 */
export function requireOrgVaultFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  if (Effect.runSync(isManagedMultiTenantModeEffect(env))) return true;
  return env.CLAWQL_AGENT_CHAT_REQUIRE_ORG_VAULT?.trim() === "1";
}

function vaultPropertyForEnvKey(envKey: string): string {
  if (envKey in AGENT_CHAT_MODEL_VAULT_BY_ENV) {
    return AGENT_CHAT_MODEL_VAULT_BY_ENV[envKey as AgentChatModelEnvKey];
  }
  return envKey;
}

async function readOrgProvidersVaultData(orgHome: string): Promise<Record<string, string>> {
  const path = join(orgHome, "vault", "providers.json");
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const data: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim()) data[k] = v.trim();
    }
    return data;
  } catch (e: unknown) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return {};
    throw e;
  }
}

function pickModelEnv(envMap: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of AGENT_CHAT_MODEL_ENV_KEYS) {
    const value = envMap[key]?.trim();
    if (value) out[key] = value;
  }
  return out;
}

/** Map org vault properties → model env keys (catalog + ADR 0022 hard map). */
function modelEnvFromVaultData(vaultData: Record<string, string>): Record<string, string> {
  const fromCatalog = pickModelEnv(vaultProviderDataToEnv(vaultData));
  const out: Record<string, string> = { ...fromCatalog };
  for (const [envKey, vaultProperty] of Object.entries(AGENT_CHAT_MODEL_VAULT_BY_ENV) as [
    AgentChatModelEnvKey,
    string,
  ][]) {
    if (out[envKey]) continue;
    const value = vaultData[vaultProperty]?.trim();
    if (value) out[envKey] = value;
  }
  return out;
}

function aggregateSource(
  bindings: readonly AgentChatModelSecretBinding[],
  relevantKeys: readonly string[]
): AgentChatCredentialSource {
  const relevant = bindings.filter((b) => relevantKeys.includes(b.envKey));
  if (relevant.some((b) => b.source === "org_vault")) return "org_vault";
  if (relevant.some((b) => b.source === "host_env")) return "host_env";
  return "none";
}

function resolveBindings(input: {
  readonly orgId: string;
  readonly orgVaultEnv: Record<string, string>;
  readonly hostEnv: Record<string, string>;
  readonly requireOrgVault: boolean;
  readonly providerId?: string | null;
}): AgentChatModelSecretsResolution {
  const orgId = input.orgId.trim() || "org";
  const orgVaultEnv = pickModelEnv(input.orgVaultEnv);
  const hostModelEnv = pickModelEnv(input.hostEnv);
  const bindings: AgentChatModelSecretBinding[] = [];
  const localFallbackEnv: Record<string, string> = {};
  const modelSecretRefs: { envKey: string; ref: string }[] = [];
  const relevantKeys = input.providerId
    ? modelEnvKeysForProvider(input.providerId)
    : AGENT_CHAT_MODEL_ENV_KEYS;
  const relevantSet = new Set<string>(relevantKeys);
  let refusedHostEnv = false;

  for (const envKey of AGENT_CHAT_MODEL_ENV_KEYS) {
    const vaultProperty = vaultPropertyForEnvKey(envKey);
    const orgValue = orgVaultEnv[envKey] ?? null;
    const hostValue = hostModelEnv[envKey] ?? null;
    let source: AgentChatCredentialSource = "none";
    let value: string | null = null;
    let ref: string | null = null;
    if (orgValue) {
      source = "org_vault";
      value = orgValue;
      ref = `clawql:org-vault:${encodeURIComponent(orgId)}:${vaultProperty}`;
    } else if (hostValue) {
      if (input.requireOrgVault) {
        // Fail closed: never inject or advertise host credentials for this org.
        if (relevantSet.has(envKey)) refusedHostEnv = true;
        source = "none";
      } else {
        source = "host_env";
        value = hostValue;
        ref = `clawql:host-env:${envKey}`;
      }
    }
    bindings.push({ envKey, vaultProperty, value, source, ref });
    if (value) localFallbackEnv[envKey] = value;
    if (ref) modelSecretRefs.push({ envKey, ref });
  }

  return {
    bindings,
    localFallbackEnv,
    modelSecretRefs,
    credentialSource: aggregateSource(bindings, relevantKeys),
    requireOrgVault: input.requireOrgVault,
    refusedHostEnv,
  };
}

/**
 * Resolve model credentials for Agent Chat.
 * Org vault wins over host env. Secret values stay off refs / reasons / logs.
 * When `requireOrgVault` (org setting or CLAWQL_AGENT_CHAT_REQUIRE_ORG_VAULT=1),
 * host_env is refused — never injected, never sent as a runner ref. A key-based
 * provider with no vault binding is unavailable. Self-authenticating agents
 * stay outside that gate.
 */
export const resolveAgentChatModelSecretsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  /** When set, aggregate `credentialSource` for this provider's keys only. */
  readonly providerId?: string | null;
  /** Org setting: refuse host_env fallback. ORs with deploy env force-on. */
  readonly requireOrgVault?: boolean;
}): Effect.Effect<AgentChatModelSecretsResolution, never> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.orgId.trim();
    const requireOrgVault = Boolean(input.requireOrgVault) || requireOrgVaultFromEnv(env);

    let orgVaultEnv: Record<string, string> = {};
    if (orgId) {
      const orgHome = yield* resolveDashboardManagedHomeEffect({ orgId, env }).pipe(
        Effect.catch(() => Effect.succeed(null as string | null))
      );
      if (orgHome) {
        const fileVault = yield* Effect.tryPromise({
          try: () => readOrgProvidersVaultData(orgHome),
          catch: () => ({}) as Record<string, string>,
        }).pipe(Effect.catch(() => Effect.succeed({} as Record<string, string>)));

        const connections = yield* materializeOrgConnectionVaultDataEffect({
          orgHome,
          orgId,
          env,
        });

        // Connections override providers.json for the same vault property.
        const mergedVault = { ...fileVault, ...connections.vault };
        orgVaultEnv = modelEnvFromVaultData(mergedVault);
      }
    }

    const hostRaw: Record<string, string> = {};
    for (const key of AGENT_CHAT_MODEL_ENV_KEYS) {
      const value = env[key]?.trim();
      if (value) hostRaw[key] = value;
    }

    return resolveBindings({
      orgId,
      orgVaultEnv,
      hostEnv: hostRaw,
      requireOrgVault,
      providerId: input.providerId,
    });
  });

/** Pure precedence helper for unit tests (no filesystem). */
export function resolveModelSecretPrecedence(input: {
  readonly orgVaultEnv: Record<string, string>;
  readonly hostEnv: Record<string, string>;
  readonly orgId?: string;
  readonly providerId?: string | null;
  readonly requireOrgVault?: boolean;
}): AgentChatModelSecretsResolution {
  return resolveBindings({
    orgId: input.orgId?.trim() || "org",
    orgVaultEnv: input.orgVaultEnv,
    hostEnv: input.hostEnv,
    requireOrgVault: Boolean(input.requireOrgVault),
    providerId: input.providerId,
  });
}
