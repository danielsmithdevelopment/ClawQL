/**
 * Apply a browser-reported verify result. The hosted server does not fetch
 * the private tailnet name. Advance only on a real completion.
 */
import { Effect } from "effect";

import {
  diagnoseLocalInferenceVerify,
  successfulCompletionReport,
  type LocalInferenceDiagnosis,
} from "@/lib/managed/live/local-inference-diagnostics";
import {
  loadLocalInferenceEffect,
  registeredLocalInferenceUrl,
  updateLocalInferenceEffect,
  withCompletedStep,
  type StoredLocalInference,
} from "@/lib/managed/live/local-inference-store";
import { recordLocalInferenceFunnelEventEffect } from "@/lib/managed/live/local-inference-telemetry";

export type LocalInferenceVerifyReport = {
  readonly healthOk: boolean;
  readonly healthStatus: number | null;
  readonly completionOk: boolean;
  readonly completionChars: number;
  readonly completionTimedOut: boolean;
  readonly browserError: string | null;
  readonly mixedContent: boolean;
  readonly corsBlocked: boolean;
  readonly endpointIsHttp: boolean;
  readonly pageIsHttps: boolean;
  readonly reporter: "desktop" | "phone";
  readonly tlsOrDnsFailed: boolean;
};

export type LocalInferenceVerifyOutcome = {
  readonly advanced: boolean;
  readonly stored: StoredLocalInference;
  readonly diagnosis: LocalInferenceDiagnosis | null;
};

function asBool(value: unknown): boolean {
  return value === true;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function parseVerifyReport(body: Record<string, unknown>): LocalInferenceVerifyReport {
  return {
    healthOk: asBool(body.healthOk),
    healthStatus: asNullableNumber(body.healthStatus),
    completionOk: asBool(body.completionOk),
    completionChars:
      typeof body.completionChars === "number" && Number.isFinite(body.completionChars)
        ? Math.max(0, Math.floor(body.completionChars))
        : 0,
    completionTimedOut: asBool(body.completionTimedOut),
    browserError: typeof body.browserError === "string" ? body.browserError.slice(0, 300) : null,
    mixedContent: asBool(body.mixedContent),
    corsBlocked: asBool(body.corsBlocked),
    endpointIsHttp: asBool(body.endpointIsHttp),
    pageIsHttps: asBool(body.pageIsHttps),
    reporter: body.reporter === "phone" ? "phone" : "desktop",
    tlsOrDnsFailed: asBool(body.tlsOrDnsFailed),
  };
}

export const applyLocalInferenceVerifyReportEffect = (input: {
  readonly orgId: string;
  readonly report: LocalInferenceVerifyReport;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<LocalInferenceVerifyOutcome, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const stored = yield* loadLocalInferenceEffect({ orgId: input.orgId, env });
    const registeredUrl = registeredLocalInferenceUrl(stored);
    if (!registeredUrl) {
      return yield* Effect.fail(
        new Error("Register endpoint: paste the node's HTTPS name before Verify."),
      );
    }

    const advanced = successfulCompletionReport(input.report);
    const diagnosis = advanced
      ? null
      : diagnoseLocalInferenceVerify({
          registeredUrl,
          certTier: stored.certTier,
          healthOk: input.report.healthOk,
          healthStatus: input.report.healthStatus,
          completionOk: input.report.completionOk,
          completionChars: input.report.completionChars,
          completionTimedOut: input.report.completionTimedOut,
          browserError: input.report.browserError,
          mixedContent: input.report.mixedContent,
          corsBlocked: input.report.corsBlocked,
          endpointIsHttp: input.report.endpointIsHttp,
          pageIsHttps: input.report.pageIsHttps,
          memoryBytes: stored.detect?.memoryBytes ?? null,
          memoryFloorGb: stored.memoryFloorGb,
          previouslyWorked:
            stored.lastVerify?.status === "ok" || stored.phoneVerify?.status === "ok",
          platform: stored.detect?.platform ?? null,
          tlsOrDnsFailed: input.report.tlsOrDnsFailed,
        });

    const at = new Date().toISOString();
    const reporter = input.report.reporter;
    const verifyRecord = {
      status: advanced ? ("ok" as const) : ("failed" as const),
      at,
      reporter,
      attestation: true as const,
      detail: advanced
        ? reporter === "phone"
          ? "Phone reported a successful health check and a tiny completion. This is a device attestation, not a cloud measurement. The hosted console did not poll the node."
          : "Desktop browser reported a successful health check and a tiny completion. This desktop result is provisional. The phone check is the meaningful green state. The hosted console did not poll the node."
        : (diagnosis?.detail ??
          "Verify: the browser report did not include a successful completion."),
    };
    const saved = yield* updateLocalInferenceEffect({
      orgId: input.orgId,
      env,
      change: (current) => {
        const base: StoredLocalInference = {
          ...current,
          lastVerify: reporter === "desktop" ? verifyRecord : current.lastVerify,
          phoneVerify: reporter === "phone" ? verifyRecord : current.phoneVerify,
        };
        return advanced
          ? withCompletedStep(base, reporter === "phone" ? "phone-verify" : "verify")
          : base;
      },
    });
    if (advanced) {
      yield* recordLocalInferenceFunnelEventEffect({
        orgId: input.orgId,
        step: reporter === "phone" ? "phone-verify" : "verify",
        env,
      });
    }
    return { advanced, stored: saved, diagnosis };
  });
