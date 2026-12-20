/**
 * Pass a picker model into an ACP session using the protocol the agent offered.
 *
 * Current agents advertise a `model` config option and accept
 * `session/set_config_option`. Older agents may still expose `models` and
 * `session/set_model`. This helper does not invent a model switch when the
 * agent offered neither path.
 */
import { Effect } from "effect";

import { AgentClientProtocol } from "./client.js";
import type { AcpNewSessionResult } from "./types.js";

export const ACP_AGENT_DEFAULT_MODEL = "Agent default";

export type AcpModelApplyMethod = "session/set_config_option" | "session/set_model";

export type AcpModelApplyResult = {
  readonly requestedModelId: string | null;
  readonly applied: boolean;
  readonly method: AcpModelApplyMethod | null;
  readonly reportedModel: string | null;
  readonly configOptions: unknown;
  readonly note: string | null;
};

export function requestedAcpModelId(modelId: string | null | undefined): string | null {
  const trimmed = modelId?.trim() ?? "";
  if (!trimmed || trimmed === ACP_AGENT_DEFAULT_MODEL) return null;
  return trimmed;
}

export function modelConfigOptionId(configOptions: unknown): string | null {
  if (!Array.isArray(configOptions)) return null;
  for (const option of configOptions) {
    if (!option || typeof option !== "object") continue;
    const row = option as { id?: unknown; category?: unknown };
    if (row.category === "model" || row.id === "model") {
      return typeof row.id === "string" && row.id.trim() ? row.id.trim() : "model";
    }
  }
  return null;
}

export function modelFromAcpConfig(configOptions: unknown): string | null {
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

export function modelFromLegacyModels(models: unknown): string | null {
  if (!models || typeof models !== "object") return null;
  const current = (models as { currentModelId?: unknown }).currentModelId;
  return typeof current === "string" && current.trim() ? current.trim() : null;
}

export function sessionOffersLegacyModels(models: unknown): boolean {
  if (!models || typeof models !== "object") return false;
  const row = models as { currentModelId?: unknown; availableModels?: unknown };
  return typeof row.currentModelId === "string" || Array.isArray(row.availableModels);
}

export function reportedAcpModel(session: AcpNewSessionResult): string | null {
  return modelFromAcpConfig(session.configOptions) ?? modelFromLegacyModels(session.models);
}

export function acpModelHonestyNote(input: {
  readonly requestedModelId: string;
  readonly reportedModel: string | null;
  readonly reason: string;
}): string {
  const ran = input.reportedModel
    ? ` The turn ran with ${input.reportedModel}.`
    : " The agent kept its own model.";
  return `This agent did not accept the selected model ${input.requestedModelId}. ${input.reason}${ran} The picker did not change the model this agent ran.`;
}

function configOptionsFromUnknown(value: unknown): unknown {
  if (!value || typeof value !== "object") return undefined;
  return (value as { configOptions?: unknown }).configOptions;
}

function modelsFromUnknown(value: unknown): unknown {
  if (!value || typeof value !== "object") return undefined;
  return (value as { models?: unknown }).models;
}

function applyFailureReason(error: unknown): string {
  if (error && typeof error === "object") {
    const row = error as { reason?: unknown; message?: unknown; _tag?: unknown };
    if (typeof row.reason === "string" && row.reason.trim()) return row.reason.trim();
    if (row._tag === "TimeoutError" || row._tag === "TimeoutException") {
      return "The agent did not answer the model change.";
    }
    if (typeof row.message === "string" && /timed out/i.test(row.message)) {
      return "The agent did not answer the model change.";
    }
  }
  return "The agent rejected the model.";
}

export const applyAcpSessionModelEffect = (input: {
  readonly sessionId: string;
  readonly session: AcpNewSessionResult;
  readonly requestedModelId: string | null | undefined;
}): Effect.Effect<AcpModelApplyResult, never, AgentClientProtocol> =>
  Effect.gen(function* () {
    const requested = requestedAcpModelId(input.requestedModelId);
    const initialReported = reportedAcpModel(input.session);
    if (!requested) {
      return {
        requestedModelId: null,
        applied: true,
        method: null,
        reportedModel: initialReported,
        configOptions: input.session.configOptions,
        note: null,
      };
    }

    if (initialReported === requested) {
      return {
        requestedModelId: requested,
        applied: true,
        method: null,
        reportedModel: initialReported,
        configOptions: input.session.configOptions,
        note: null,
      };
    }

    const acp = yield* AgentClientProtocol;
    const configId = modelConfigOptionId(input.session.configOptions);
    if (configId) {
      const outcome = yield* acp
        .setConfigOption({
          sessionId: input.sessionId,
          configId,
          value: requested,
        })
        .pipe(
          Effect.timeout("8 seconds"),
          Effect.map((value) => ({ ok: true as const, value })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, error }))
        );
      if (!outcome.ok) {
        return {
          requestedModelId: requested,
          applied: false,
          method: "session/set_config_option",
          reportedModel: initialReported,
          configOptions: input.session.configOptions,
          note: acpModelHonestyNote({
            requestedModelId: requested,
            reportedModel: initialReported,
            reason: applyFailureReason(outcome.error),
          }),
        };
      }
      const configOptions = configOptionsFromUnknown(outcome.value) ?? input.session.configOptions;
      const reported = modelFromAcpConfig(configOptions) ?? requested;
      if (reported !== requested) {
        return {
          requestedModelId: requested,
          applied: false,
          method: "session/set_config_option",
          reportedModel: reported,
          configOptions,
          note: acpModelHonestyNote({
            requestedModelId: requested,
            reportedModel: reported,
            reason: "The agent kept a different model.",
          }),
        };
      }
      return {
        requestedModelId: requested,
        applied: true,
        method: "session/set_config_option",
        reportedModel: reported,
        configOptions,
        note: null,
      };
    }

    if (sessionOffersLegacyModels(input.session.models)) {
      const outcome = yield* acp
        .setModel({
          sessionId: input.sessionId,
          modelId: requested,
        })
        .pipe(
          Effect.timeout("8 seconds"),
          Effect.map((value) => ({ ok: true as const, value })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, error }))
        );
      if (!outcome.ok) {
        return {
          requestedModelId: requested,
          applied: false,
          method: "session/set_model",
          reportedModel: initialReported,
          configOptions: input.session.configOptions,
          note: acpModelHonestyNote({
            requestedModelId: requested,
            reportedModel: initialReported,
            reason: applyFailureReason(outcome.error),
          }),
        };
      }
      const reported =
        modelFromLegacyModels(modelsFromUnknown(outcome.value)) ??
        modelFromLegacyModels(input.session.models) ??
        requested;
      if (reported !== requested) {
        return {
          requestedModelId: requested,
          applied: false,
          method: "session/set_model",
          reportedModel: reported,
          configOptions: input.session.configOptions,
          note: acpModelHonestyNote({
            requestedModelId: requested,
            reportedModel: reported,
            reason: "The agent kept a different model.",
          }),
        };
      }
      return {
        requestedModelId: requested,
        applied: true,
        method: "session/set_model",
        reportedModel: reported,
        configOptions: input.session.configOptions,
        note: null,
      };
    }

    return {
      requestedModelId: requested,
      applied: false,
      method: null,
      reportedModel: initialReported,
      configOptions: input.session.configOptions,
      note: acpModelHonestyNote({
        requestedModelId: requested,
        reportedModel: initialReported,
        reason: "This agent did not offer a model selector.",
      }),
    };
  });
