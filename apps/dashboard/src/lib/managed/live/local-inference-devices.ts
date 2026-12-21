/**
 * Devices reports come from a joined browser or phone. The hosted console
 * does not query Headscale. Presence, endpoint answering, and model loaded
 * stay separate. Last-seen timestamps are not a workforce list.
 */
import { Effect } from "effect";

import {
  loadLocalInferenceEffect,
  saveLocalInferenceEffect,
  type LocalInferenceDeviceReport,
  type LocalInferenceDeviceRole,
  type StoredLocalInference,
} from "@/lib/managed/live/local-inference-store";

function asRole(value: unknown): LocalInferenceDeviceRole {
  if (value === "phone" || value === "workstation") return value;
  throw new Error("Devices: report role must be workstation or phone.");
}

function asTri(value: unknown): boolean | null {
  if (value === true) return true;
  if (value === false) return false;
  return null;
}

export function parseDeviceReport(body: Record<string, unknown>): LocalInferenceDeviceReport {
  const nodeName = typeof body.nodeName === "string" ? body.nodeName.trim() : "";
  if (!nodeName) {
    throw new Error("Devices: node name is required.");
  }
  return {
    role: asRole(body.role),
    nodeName,
    nodeReachable: asTri(body.nodeReachable),
    endpointAnswering: asTri(body.endpointAnswering),
    modelLoaded: asTri(body.modelLoaded),
    checkedAt: new Date().toISOString(),
  };
}

export const reportLocalInferenceDeviceEffect = (input: {
  readonly orgId: string;
  readonly report: LocalInferenceDeviceReport;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<StoredLocalInference, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const stored = yield* loadLocalInferenceEffect({ orgId: input.orgId, env });
    const devices = [
      ...stored.devices.filter((row) => row.role !== input.report.role),
      input.report,
    ];
    const next: StoredLocalInference = { ...stored, devices };
    return yield* saveLocalInferenceEffect({ orgId: input.orgId, next, env });
  });
