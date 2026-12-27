/**
 * Hosted-console funnel events for local-inference onboarding.
 * Records step names encrypted with the org's per-company audit key (T35-5) —
 * never prompts, auth keys, or model outputs.
 * Self-hosted and telemetry-disabled deployments emit nothing.
 */
import { randomBytes } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import {
  AUDIT_CRYPTO_VERSION,
  encryptAuditDetails,
  getOrCreateOrgAuditKeyEffect,
} from "clawql-core";
import { Effect } from "effect";

import { isManagedConsole } from "@/lib/console-surface";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export const LOCAL_INFERENCE_FUNNEL_STEPS = [
  "detect",
  "install",
  "mesh",
  "register",
  "verify",
  "pair",
  "phone-verify",
  "pwa",
] as const;

export type LocalInferenceFunnelStep = (typeof LOCAL_INFERENCE_FUNNEL_STEPS)[number];

function envTruthyOff(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "0" || v === "false" || v === "off" || v === "no";
}

function envTruthyOn(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

export function localInferenceTelemetryEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isManagedConsole(env)) return false;
  if (envTruthyOn(env.CLAWQL_TELEMETRY_DISABLED) || envTruthyOn(env.CLAWQL_NO_TELEMETRY)) {
    return false;
  }
  if (envTruthyOff(env.CLAWQL_TELEMETRY)) return false;
  return true;
}

export const recordLocalInferenceFunnelEventEffect = (input: {
  readonly orgId: string;
  readonly step: LocalInferenceFunnelStep;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (!localInferenceTelemetryEnabled(env)) return false;
    const path = yield* resolveManagedStorePathEffect({
      orgId: input.orgId,
      segments: ["Dashboard", "local-inference-funnel.jsonl"],
      env,
    }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));
    const key = yield* getOrCreateOrgAuditKeyEffect(input.orgId, env).pipe(
      Effect.mapError((cause) => new Error(cause.reason, { cause }))
    );
    const entryId = `lif_${randomBytes(8).toString("hex")}`;
    const timestamp = new Date().toISOString();
    const encryptedDetails = encryptAuditDetails(
      { step: input.step },
      key,
      { entryId, orgId: input.orgId, action: "local_inference.step" }
    );
    const line = `${JSON.stringify({
      entryId,
      orgId: input.orgId,
      event: "local_inference.step",
      action: "local_inference.step",
      timestamp,
      at: timestamp,
      cryptoVersion: AUDIT_CRYPTO_VERSION,
      encryptedDetails,
    })}\n`;
    yield* Effect.tryPromise({
      try: async () => {
        await mkdir(dirname(path), { recursive: true });
        await appendFile(path, line, { encoding: "utf8", mode: 0o600 });
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return true;
  });
