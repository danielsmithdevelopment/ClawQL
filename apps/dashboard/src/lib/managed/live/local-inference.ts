/**
 * Local-inference onboarding actions for the managed console.
 */
import { Effect } from "effect";

import { isManagedConsole } from "@/lib/console-surface";
import {
  assertRegisterableLocalInferenceUrl,
  isLocalInferenceCertTier,
  normalizeLocalInferenceUrl,
  type LocalInferenceCertTier,
} from "@/lib/managed/local-inference-url";
import {
  HostedExecutionBlockedError,
  isHostedExecutionBlocked,
} from "@/lib/managed/live/hosted-execution-guard";
import {
  HOSTED_HARDWARE_PROBE_COMMAND,
  browserReportedHardware,
  consoleHostLooksLocal,
  probeConsoleHostHardwareEffect,
  type BrowserHardwareReport,
} from "@/lib/managed/live/local-inference-hardware";
import { planLocalInferenceInstall } from "@/lib/managed/live/local-inference-install";
import {
  consumeMeshAuthKeyEffect,
  hostedMeshJoinCommand,
} from "@/lib/managed/live/local-inference-mesh";
import {
  loadLocalInferenceEffect,
  saveLocalInferenceEffect,
  withCompletedStep,
  type LocalInferenceMeshControlPlane,
  type StoredLocalInference,
} from "@/lib/managed/live/local-inference-store";
import {
  localInferenceTelemetryEnabled,
  recordLocalInferenceFunnelEventEffect,
} from "@/lib/managed/live/local-inference-telemetry";
import {
  applyLocalInferenceVerifyReportEffect,
  parseVerifyReport,
} from "@/lib/managed/live/local-inference-verify";

export type LocalInferenceStateView = StoredLocalInference & {
  readonly hostProbeAvailable: boolean;
  readonly telemetryEnabled: boolean;
  readonly hostedConsoleCannotPollTailnet: true;
  readonly hostedExecutionBlocked: boolean;
  readonly hardwareProbeCommand: string | null;
  readonly meshJoinCommand: string | null;
};

function meshControlPlane(value: unknown): LocalInferenceMeshControlPlane {
  if (value === "headscale" || value === "tailscale") return value;
  throw new Error("Mesh and certificate: choose Headscale or hosted Tailscale.");
}

export const getLocalInferenceStateEffect = (input: {
  readonly orgId: string;
  readonly hostHeader?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<LocalInferenceStateView, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const stored = yield* loadLocalInferenceEffect({ orgId: input.orgId, env });
    const hosted = isHostedExecutionBlocked(env);
    return {
      ...stored,
      hostProbeAvailable: !hosted && consoleHostLooksLocal(input.hostHeader),
      telemetryEnabled: localInferenceTelemetryEnabled(env),
      hostedConsoleCannotPollTailnet: true as const,
      hostedExecutionBlocked: hosted,
      hardwareProbeCommand: hosted ? HOSTED_HARDWARE_PROBE_COMMAND : null,
      meshJoinCommand: hosted
        ? hostedMeshJoinCommand({
            controlPlane: stored.meshControlPlane ?? "tailscale",
            loginServer: stored.meshLoginServer,
          })
        : null,
    };
  });

export const detectLocalInferenceHardwareEffect = (input: {
  readonly orgId: string;
  readonly hostHeader?: string | null;
  readonly browserReport?: BrowserHardwareReport | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<StoredLocalInference, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const stored = yield* loadLocalInferenceEffect({ orgId: input.orgId, env });
    const hosted = isHostedExecutionBlocked(env);
    const hostLocal = !hosted && consoleHostLooksLocal(input.hostHeader);
    const detect = hostLocal
      ? yield* probeConsoleHostHardwareEffect(env)
      : input.browserReport
        ? browserReportedHardware(input.browserReport)
        : yield* Effect.fail(
            new Error(
              "Detect machine: this hosted console cannot see visitor hardware. The page must report a browser probe (navigator and optional WebGPU)."
            )
          );
    const next = withCompletedStep({ ...stored, detect }, "detect");
    const saved = yield* saveLocalInferenceEffect({ orgId: input.orgId, next, env });
    yield* recordLocalInferenceFunnelEventEffect({ orgId: input.orgId, step: "detect", env });
    return saved;
  });

export const saveLocalInferenceInstallEffect = (input: {
  readonly orgId: string;
  readonly consoleOrigin: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<StoredLocalInference, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const stored = yield* loadLocalInferenceEffect({ orgId: input.orgId, env });
    if (!stored.detect) {
      return yield* Effect.fail(
        new Error(
          "Show install command: detect the machine first so the command matches this hardware."
        )
      );
    }
    const plan = planLocalInferenceInstall({
      platform: stored.detect.platform,
      memoryBytes: stored.detect.memoryBytes,
      gpuModel: stored.detect.gpuModel,
      consoleOrigin: input.consoleOrigin,
    });
    const next = withCompletedStep(
      {
        ...stored,
        installCommand: plan.command,
        selectedModel: plan.model,
        memoryFloorGb: plan.memoryFloorGb,
      },
      "install"
    );
    const saved = yield* saveLocalInferenceEffect({ orgId: input.orgId, next, env });
    yield* recordLocalInferenceFunnelEventEffect({ orgId: input.orgId, step: "install", env });
    return saved;
  });

export const consumeLocalInferenceMeshEffect = (input: {
  readonly orgId: string;
  readonly authKey: string;
  readonly controlPlane: unknown;
  readonly certTier: unknown;
  readonly loginServer?: string | null;
  readonly hostHeader?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ stored: StoredLocalInference; meshDetail: string }, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const controlPlane = meshControlPlane(input.controlPlane);
    if (!isLocalInferenceCertTier(input.certTier)) {
      return yield* Effect.fail(
        new Error("Mesh and certificate: choose own-domain, internal-acme, or airgap.")
      );
    }
    const certTier: LocalInferenceCertTier = input.certTier;
    const hosted = isHostedExecutionBlocked(env);
    if (hosted && input.authKey.trim()) {
      return yield* Effect.fail(
        new HostedExecutionBlockedError({ operation: "local-inference-mesh" })
      );
    }
    const join = hosted
      ? {
          consumed: false,
          joinedOnConsoleHost: false,
          detail: `Mesh and certificate: run this on your own computer. Ontologiql's servers never join the mesh. ${hostedMeshJoinCommand({ controlPlane, loginServer: input.loginServer })}`,
        }
      : yield* consumeMeshAuthKeyEffect({
          authKey: input.authKey,
          controlPlane,
          loginServer: input.loginServer,
          consoleHostIsLocal: consoleHostLooksLocal(input.hostHeader),
          env,
        });
    const stored = yield* loadLocalInferenceEffect({ orgId: input.orgId, env });
    const next = withCompletedStep(
      {
        ...stored,
        meshControlPlane: controlPlane,
        meshLoginServer: controlPlane === "headscale" ? input.loginServer?.trim() || null : null,
        certTier,
      },
      "mesh"
    );
    const saved = yield* saveLocalInferenceEffect({ orgId: input.orgId, next, env });
    yield* recordLocalInferenceFunnelEventEffect({ orgId: input.orgId, step: "mesh", env });
    return { stored: saved, meshDetail: join.detail };
  });

export const registerLocalInferenceEndpointEffect = (input: {
  readonly orgId: string;
  readonly httpsUrl: string;
  readonly nodeName?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<StoredLocalInference, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const url = assertRegisterableLocalInferenceUrl(input.httpsUrl);
    const stored = yield* loadLocalInferenceEffect({ orgId: input.orgId, env });
    const host = url.hostname;
    const next = withCompletedStep(
      {
        ...stored,
        httpsUrl: normalizeLocalInferenceUrl(url.toString()),
        nodeName: input.nodeName?.trim() || host,
        registeredAt: new Date().toISOString(),
        removedAt: null,
        lastVerify:
          stored.httpsUrl === normalizeLocalInferenceUrl(url.toString()) ? stored.lastVerify : null,
        phoneVerify:
          stored.httpsUrl === normalizeLocalInferenceUrl(url.toString())
            ? stored.phoneVerify
            : null,
        pairingIssued:
          stored.httpsUrl === normalizeLocalInferenceUrl(url.toString())
            ? stored.pairingIssued
            : [],
      },
      "register"
    );
    const saved = yield* saveLocalInferenceEffect({ orgId: input.orgId, next, env });
    yield* recordLocalInferenceFunnelEventEffect({ orgId: input.orgId, step: "register", env });
    return saved;
  });

export const removeLocalInferenceEndpointEffect = (input: {
  readonly orgId: string;
  readonly actor: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<StoredLocalInference, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.orgId.trim();
    if (!orgId) {
      return yield* Effect.fail(new Error("Remove endpoint: organization is required."));
    }
    const stored = yield* loadLocalInferenceEffect({ orgId, env });
    if (!stored.httpsUrl) {
      return yield* Effect.fail(
        new Error("Remove endpoint: no registered local inference endpoint.")
      );
    }
    const next: StoredLocalInference = {
      ...stored,
      httpsUrl: null,
      pairingIssued: [],
      removedAt: isManagedConsole(env) ? new Date().toISOString() : null,
    };
    const saved = yield* saveLocalInferenceEffect({ orgId, next, env });
    const { appendManagedAuditRuntimeEffect } = yield* Effect.promise(
      () => import("@/lib/managed/live/impersonation")
    );
    yield* appendManagedAuditRuntimeEffect(
      {
        orgId,
        actor: input.actor,
        action: "local_inference.remove",
        outcome: "Removed the local inference endpoint",
        tone: "ok",
      },
      env
    );
    return saved;
  });

export const markLocalInferencePwaEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<StoredLocalInference, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const stored = yield* loadLocalInferenceEffect({ orgId: input.orgId, env });
    if (!stored.httpsUrl) {
      return yield* Effect.fail(
        new Error("PWA: register the node HTTPS endpoint first so the phone needs no second setup.")
      );
    }
    if (stored.phoneVerify?.status !== "ok") {
      return yield* Effect.fail(
        new Error(
          "PWA: the phone must report a successful completion first. The desktop check is provisional."
        )
      );
    }
    const next = withCompletedStep(stored, "pwa");
    const saved = yield* saveLocalInferenceEffect({ orgId: input.orgId, next, env });
    yield* recordLocalInferenceFunnelEventEffect({ orgId: input.orgId, step: "pwa", env });
    return saved;
  });

export { applyLocalInferenceVerifyReportEffect, parseVerifyReport };
