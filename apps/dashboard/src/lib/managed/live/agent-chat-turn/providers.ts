/**
 * Agent Chat provider listing and prompt/reply helpers.
 */
import { readableErrorText } from "clawql-core";
import { Effect } from "effect";

import { threadTitleFromPrompt } from "@/lib/managed/agent-chat-thread-title";
import { listAgentChatRegisteredAcpAgentsEffect } from "@/lib/managed/live/agent-chat-acp-hatch";
import {
  listOfficialCodingAgentsEffect,
  type AgentLaunch,
} from "@/lib/managed/live/agent-chat-inventory";
import { readProviderModels } from "@/lib/managed/live/agent-chat-models";
import {
  probeLocalModelProviderEffect,
  resolvedLocalModelBaseUrl,
  type AgentChatProvider,
} from "@/lib/managed/live/agent-chat-local";
import {
  credentialSourceReason,
  isSelfAuthenticatingAgent,
  orgVaultGateBlocks,
  requireOrgVaultFromEnv,
  resolveAgentChatModelSecretsEffect,
} from "@/lib/managed/live/agent-chat-model-secrets";
import { piChatModels } from "@/lib/managed/live/agent-chat-pi";
import {
  HOSTED_CODING_AGENT_UNAVAILABLE_REASON,
  isHostedExecutionBlocked,
} from "@/lib/managed/live/hosted-execution-guard";
import { officialCodingAgentCatalog } from "@/lib/managed/live/agent-chat-inventory";
import { loadStoredSettingsEffect } from "@/lib/managed/live/settings-save";
import { listCloudModelProvidersEffect } from "@/lib/managed/live/agent-chat-cloud-model";

export const PROMPT_LIMIT = 8_000;

export function agentErrorMessage(error: unknown): string {
  return readableErrorText(error, "The coding agent stopped without an error message.");
}

export function envKeyPresent(env: NodeJS.ProcessEnv, names: readonly string[]): boolean {
  return names.some((name) => Boolean(env[name]?.trim()));
}

export function apiKeyAuthMethod(
  methods: readonly { readonly id?: string }[],
  env: NodeJS.ProcessEnv
): string | null {
  const ids = new Set(methods.map((method) => method.id).filter((id): id is string => Boolean(id)));
  if (ids.has("api-key") && envKeyPresent(env, ["CODEX_API_KEY", "OPENAI_API_KEY"])) {
    return "api-key";
  }
  if (ids.has("gemini-api-key") && envKeyPresent(env, ["GEMINI_API_KEY", "GOOGLE_API_KEY"])) {
    return "gemini-api-key";
  }
  if (ids.has("cursor_login")) return "cursor_login";
  return null;
}

export function modelFromConfig(configOptions: unknown): string | null {
  if (!Array.isArray(configOptions)) return null;
  for (const option of configOptions) {
    if (!option || typeof option !== "object") continue;
    const row = option as { id?: unknown; category?: unknown; currentValue?: unknown };
    if (row.id === "model" || row.category === "model") {
      return typeof row.currentValue === "string" && row.currentValue.trim()
        ? row.currentValue.trim()
        : null;
    }
  }
  return null;
}

export function visibleAgentReply(text: string, providerId: string): string {
  const trimmed = text.trim();
  if (providerId !== "pi") return trimmed;
  return trimmed.replace(/^pi v\d+(?:\.\d+)*\s*\n---\s*\n?/, "").trim();
}

export function titleFromPrompt(prompt: string): string {
  return threadTitleFromPrompt(prompt);
}

export const loadRequireOrgVaultEffect = (input: {
  readonly orgId: string;
  readonly env: NodeJS.ProcessEnv;
}): Effect.Effect<boolean, never> =>
  Effect.gen(function* () {
    if (requireOrgVaultFromEnv(input.env)) return true;
    const stored = yield* loadStoredSettingsEffect({
      orgId: input.orgId,
      env: input.env,
    }).pipe(Effect.catch(() => Effect.succeed(null)));
    return stored?.agentChatRequireOrgVaultCredentials === true;
  });

export type LaunchableCodingAgent = {
  readonly id: string;
  readonly label: string;
  readonly launch: AgentLaunch | null;
  readonly registered: boolean;
};

export const listLaunchableCodingAgentsEffect = (
  env: NodeJS.ProcessEnv,
  orgId?: string | null
): Effect.Effect<readonly LaunchableCodingAgent[], Error> =>
  Effect.gen(function* () {
    const official = yield* listOfficialCodingAgentsEffect(env);
    const registered = orgId ? yield* listAgentChatRegisteredAcpAgentsEffect({ orgId, env }) : [];
    return [
      ...official.map((agent) => ({
        id: agent.id,
        label: agent.label,
        launch: agent.launch,
        registered: false,
      })),
      ...registered.map((agent) => ({
        id: agent.id,
        label: agent.name,
        launch: agent.launch,
        registered: true,
      })),
    ];
  });

export const listAgentChatProvidersEffect = (
  env: NodeJS.ProcessEnv = process.env,
  orgId?: string | null,
  actorUserId?: string | null
): Effect.Effect<readonly AgentChatProvider[], Error> =>
  Effect.gen(function* () {
    const local = yield* probeLocalModelProviderEffect(env, orgId);
    const cloud = yield* listCloudModelProvidersEffect(env, orgId);
    // Keep the local row so the existing browser path still works. Stage 1 UI
    // hides it unless a local model is actually available.
    const localRows = [local];
    if (isHostedExecutionBlocked(env)) {
      const { listRunnersEffect, isRunnerOnline } = yield* Effect.promise(
        () => import("@/lib/managed/live/runners")
      );
      const runners = orgId
        ? yield* listRunnersEffect({ orgId, env }).pipe(Effect.orElseSucceed(() => []))
        : [];
      const mine = actorUserId ? runners.filter((row) => row.ownerUserId === actorUserId) : [];
      const online = mine.filter((row) => isRunnerOnline(row, new Date()));
      const registered = orgId ? yield* listAgentChatRegisteredAcpAgentsEffect({ orgId, env }) : [];
      const catalog = [
        ...officialCodingAgentCatalog().map((agent) => ({
          id: agent.id,
          label: agent.label,
          models: ["Agent default"] as readonly string[],
        })),
        ...registered.map((agent) => ({
          id: agent.id,
          label: agent.name,
          models: ["Agent default"] as readonly string[],
        })),
      ];
      const coding: AgentChatProvider[] = catalog.map((agent) => {
        const reported = online
          .flatMap((row) => row.capabilities?.agents ?? [])
          .find((row) => row.id === agent.id && row.available);
        const anyReported = mine
          .flatMap((row) => row.capabilities?.agents ?? [])
          .find((row) => row.id === agent.id);
        const available = Boolean(reported);
        let reason: string | null = HOSTED_CODING_AGENT_UNAVAILABLE_REASON;
        if (available) reason = null;
        else if (mine.length > 0 && online.length === 0) {
          reason = "Your computer is offline. This will not run until it is back.";
        } else if (anyReported && !anyReported.available) {
          reason =
            anyReported.reason?.trim() || `${agent.label} is not installed on your computer.`;
        } else if (mine.length > 0) {
          reason = `${agent.label} is not installed on your computer.`;
        }
        return {
          id: agent.id,
          label: agent.label,
          kind: "coding-agent" as const,
          available,
          models: agent.models,
          reason,
          credentialSource: "none" as const,
          baseUrl: resolvedLocalModelBaseUrl(env),
        };
      });
      return [...cloud, ...localRows, ...coding];
    }
    const agents = yield* listLaunchableCodingAgentsEffect(env, orgId);
    const requireOrgVault = orgId
      ? yield* loadRequireOrgVaultEffect({ orgId, env })
      : requireOrgVaultFromEnv(env);
    const coding: AgentChatProvider[] = [];
    for (const agent of agents) {
      const ready = agent.launch !== null;
      let models: readonly string[] = ready ? ["Agent default"] : [];
      if (agent.id === "pi" && ready) {
        models = yield* Effect.promise(() => piChatModels({ env, local }));
      } else if (ready && orgId) {
        const remembered = yield* Effect.promise(() => readProviderModels(orgId, agent.id, env));
        if (remembered.length > 0) {
          models = ["Agent default", ...remembered.filter((model) => model !== "Agent default")];
        }
      }
      const secrets = orgId
        ? yield* resolveAgentChatModelSecretsEffect({
            orgId,
            env,
            providerId: agent.id,
            requireOrgVault,
          })
        : null;
      const credentialSource = secrets?.credentialSource ?? "none";
      const credentialReason = ready
        ? credentialSourceReason(credentialSource, {
            requireOrgVault: secrets?.requireOrgVault,
            refusedHostEnv: secrets?.refusedHostEnv,
            selfAuthenticating: isSelfAuthenticatingAgent(agent.id),
          })
        : null;
      const installReason = ready ? null : `${agent.label} is not installed on this server.`;
      // Default-deny: with the org setting on, a key-based provider needs a vault
      // binding. Missing keys and uncatalogued agents stay unavailable.
      const vaultBlocked = Boolean(
        secrets &&
        orgVaultGateBlocks({
          requireOrgVault: secrets.requireOrgVault,
          providerId: agent.id,
          credentialSource,
        })
      );
      coding.push({
        id: agent.id,
        label: agent.label,
        kind: "coding-agent",
        available: ready && !vaultBlocked,
        // Official missing CLIs keep Agent default so a send can journal the
        // install reason (ADR 0020). A registered agent is selectable only
        // when its command is on PATH.
        models: ready ? models : agent.registered ? [] : ["Agent default"],
        reason: installReason ?? credentialReason,
        credentialSource: ready && !vaultBlocked ? credentialSource : "none",
        // Loopback local endpoint may back this ACP agent (OPENAI_BASE_URL extras).
        baseUrl: resolvedLocalModelBaseUrl(env),
      });
    }
    return [...cloud, ...localRows, ...coding];
  });
