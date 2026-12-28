/**
 * Org-scoped local-inference registration under Dashboard/local-inference.json.
 * Never persists a tailnet auth key, prompt, or model completion text.
 */
import { readJsonObjectFile, updateJsonObject, writeJsonObjectFileAtomic } from "clawql-core";
import { Effect } from "effect";

import { isManagedConsole } from "@/lib/console-surface";
import {
  assertRegisterableLocalInferenceUrl,
  isLocalInferenceCertTier,
  normalizeLocalInferenceUrl,
  type LocalInferenceCertTier,
} from "@/lib/managed/local-inference-url";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export type LocalInferenceVerifyStatus = "ok" | "failed";

export type LocalInferenceVerifyReporter = "desktop" | "phone";

export type LocalInferenceLastVerify = {
  readonly status: LocalInferenceVerifyStatus;
  readonly at: string;
  readonly detail: string;
  readonly reporter: LocalInferenceVerifyReporter;
  readonly attestation: true;
};

export type LocalInferencePairingChannel = "qr" | "link";

export type LocalInferencePairingRecord = {
  readonly intentId: string;
  readonly qrJti: string | null;
  readonly linkJti: string | null;
  readonly expiresAt: string;
  readonly usedAt: string | null;
};

export type LocalInferenceDeviceRole = "workstation" | "phone";

export type LocalInferenceDeviceReport = {
  readonly role: LocalInferenceDeviceRole;
  readonly nodeName: string;
  readonly nodeReachable: boolean | null;
  readonly endpointAnswering: boolean | null;
  readonly modelLoaded: boolean | null;
  readonly checkedAt: string;
};

export type LocalInferenceDetectRecord = {
  readonly source: "console-host" | "browser-reported";
  readonly at: string;
  readonly memoryBytes: number | null;
  readonly cpuCount: number | null;
  readonly platform: string | null;
  readonly gpuModel: string | null;
  readonly webgpu: boolean | null;
};

export type LocalInferenceMeshControlPlane = "headscale" | "tailscale";

export type StoredLocalInference = {
  readonly version: 1;
  readonly httpsUrl: string | null;
  readonly nodeName: string | null;
  readonly certTier: LocalInferenceCertTier | null;
  readonly registeredAt: string | null;
  readonly removedAt: string | null;
  readonly lastVerify: LocalInferenceLastVerify | null;
  readonly phoneVerify: LocalInferenceLastVerify | null;
  readonly meshControlPlane: LocalInferenceMeshControlPlane | null;
  readonly meshLoginServer: string | null;
  readonly detect: LocalInferenceDetectRecord | null;
  readonly installCommand: string | null;
  readonly selectedModel: string | null;
  readonly memoryFloorGb: number | null;
  readonly stepsCompleted: readonly string[];
  readonly pairingIssued: readonly LocalInferencePairingRecord[];
  readonly devices: readonly LocalInferenceDeviceReport[];
};

export const EMPTY_LOCAL_INFERENCE: StoredLocalInference = {
  version: 1,
  httpsUrl: null,
  nodeName: null,
  certTier: null,
  registeredAt: null,
  removedAt: null,
  lastVerify: null,
  phoneVerify: null,
  meshControlPlane: null,
  meshLoginServer: null,
  detect: null,
  installCommand: null,
  selectedModel: null,
  memoryFloorGb: null,
  stepsCompleted: [],
  pairingIssued: [],
  devices: [],
};

const AUTH_KEY_FIELD_RE =
  /^(auth[_-]?key|tailnet[_-]?auth[_-]?key|headscale[_-]?auth[_-]?key|tskey)$/i;

export const resolveLocalInferencePathEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Dashboard", "local-inference.json"],
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

function asNullableString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function parseLastVerify(value: unknown, path: string): LocalInferenceLastVerify | null {
  if (value == null) return null;
  if (!value || typeof value !== "object") {
    throw new Error(`corrupt local-inference file (lastVerify): ${path}`);
  }
  const row = value as Record<string, unknown>;
  if (row.status !== "ok" && row.status !== "failed") {
    throw new Error(`corrupt local-inference file (lastVerify.status): ${path}`);
  }
  if (typeof row.at !== "string" || !row.at.trim()) {
    throw new Error(`corrupt local-inference file (lastVerify.at): ${path}`);
  }
  if (typeof row.detail !== "string") {
    throw new Error(`corrupt local-inference file (lastVerify.detail): ${path}`);
  }
  const reporter = row.reporter === "phone" ? "phone" : "desktop";
  return { status: row.status, at: row.at, detail: row.detail, reporter, attestation: true };
}

function parsePairingIssued(value: unknown, path: string): LocalInferencePairingRecord[] {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    throw new Error(`corrupt local-inference file (pairingIssued): ${path}`);
  }
  return value.map((row, index) => {
    if (!row || typeof row !== "object") {
      throw new Error(`corrupt local-inference file (pairingIssued[${index}]): ${path}`);
    }
    const rec = row as Record<string, unknown>;
    if (typeof rec.expiresAt !== "string" || !rec.expiresAt.trim()) {
      throw new Error(`corrupt local-inference file (pairingIssued.expiresAt): ${path}`);
    }
    const usedAt = typeof rec.usedAt === "string" && rec.usedAt.trim() ? rec.usedAt.trim() : null;
    if (typeof rec.intentId === "string" && rec.intentId.trim()) {
      const qrJti = typeof rec.qrJti === "string" && rec.qrJti.trim() ? rec.qrJti.trim() : null;
      const linkJti =
        typeof rec.linkJti === "string" && rec.linkJti.trim() ? rec.linkJti.trim() : null;
      if (!qrJti && !linkJti) {
        throw new Error(`corrupt local-inference file (pairingIssued.jti): ${path}`);
      }
      return {
        intentId: rec.intentId.trim(),
        qrJti,
        linkJti,
        expiresAt: rec.expiresAt.trim(),
        usedAt,
      };
    }
    if (typeof rec.jti !== "string" || !rec.jti.trim()) {
      throw new Error(`corrupt local-inference file (pairingIssued.jti): ${path}`);
    }
    const legacyJti = rec.jti.trim();
    return {
      intentId: legacyJti,
      qrJti: rec.channel === "link" ? null : legacyJti,
      linkJti: rec.channel === "link" ? legacyJti : null,
      expiresAt: rec.expiresAt.trim(),
      usedAt,
    };
  });
}

function parseDevices(value: unknown, path: string): LocalInferenceDeviceReport[] {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    throw new Error(`corrupt local-inference file (devices): ${path}`);
  }
  return value.map((row, index) => {
    if (!row || typeof row !== "object") {
      throw new Error(`corrupt local-inference file (devices[${index}]): ${path}`);
    }
    const rec = row as Record<string, unknown>;
    if (rec.role !== "workstation" && rec.role !== "phone") {
      throw new Error(`corrupt local-inference file (devices.role): ${path}`);
    }
    if (typeof rec.nodeName !== "string" || !rec.nodeName.trim()) {
      throw new Error(`corrupt local-inference file (devices.nodeName): ${path}`);
    }
    if (typeof rec.checkedAt !== "string" || !rec.checkedAt.trim()) {
      throw new Error(`corrupt local-inference file (devices.checkedAt): ${path}`);
    }
    const tri = (field: unknown): boolean | null =>
      field === true ? true : field === false ? false : null;
    return {
      role: rec.role,
      nodeName: rec.nodeName.trim(),
      nodeReachable: tri(rec.nodeReachable),
      endpointAnswering: tri(rec.endpointAnswering),
      modelLoaded: tri(rec.modelLoaded),
      checkedAt: rec.checkedAt.trim(),
    };
  });
}

function parseDetect(value: unknown, path: string): LocalInferenceDetectRecord | null {
  if (value == null) return null;
  if (!value || typeof value !== "object") {
    throw new Error(`corrupt local-inference file (detect): ${path}`);
  }
  const row = value as Record<string, unknown>;
  if (row.source !== "console-host" && row.source !== "browser-reported") {
    throw new Error(`corrupt local-inference file (detect.source): ${path}`);
  }
  if (typeof row.at !== "string" || !row.at.trim()) {
    throw new Error(`corrupt local-inference file (detect.at): ${path}`);
  }
  return {
    source: row.source,
    at: row.at,
    memoryBytes: typeof row.memoryBytes === "number" ? row.memoryBytes : null,
    cpuCount: typeof row.cpuCount === "number" ? row.cpuCount : null,
    platform: asNullableString(row.platform),
    gpuModel: asNullableString(row.gpuModel),
    webgpu: typeof row.webgpu === "boolean" ? row.webgpu : null,
  };
}

function parseStored(path: string, parsed: Record<string, unknown>): StoredLocalInference {
  if (parsed.version !== 1) {
    throw new Error(`corrupt local-inference file (unsupported version): ${path}`);
  }
  for (const key of Object.keys(parsed)) {
    if (AUTH_KEY_FIELD_RE.test(key)) {
      throw new Error(`corrupt local-inference file (auth key field): ${path}`);
    }
  }
  const certTierRaw = parsed.certTier;
  const certTier =
    certTierRaw == null
      ? null
      : isLocalInferenceCertTier(certTierRaw)
        ? certTierRaw
        : (() => {
            throw new Error(`corrupt local-inference file (certTier): ${path}`);
          })();
  const meshRaw = parsed.meshControlPlane;
  const meshControlPlane =
    meshRaw == null
      ? null
      : meshRaw === "headscale" || meshRaw === "tailscale"
        ? meshRaw
        : (() => {
            throw new Error(`corrupt local-inference file (meshControlPlane): ${path}`);
          })();
  const steps = Array.isArray(parsed.stepsCompleted)
    ? parsed.stepsCompleted.filter((step): step is string => typeof step === "string")
    : [];
  return {
    version: 1,
    httpsUrl: asNullableString(parsed.httpsUrl),
    nodeName: asNullableString(parsed.nodeName),
    certTier,
    registeredAt: asNullableString(parsed.registeredAt),
    removedAt: asNullableString(parsed.removedAt),
    lastVerify: parseLastVerify(parsed.lastVerify, path),
    phoneVerify: parseLastVerify(parsed.phoneVerify, path),
    meshControlPlane,
    meshLoginServer: asNullableString(parsed.meshLoginServer),
    detect: parseDetect(parsed.detect, path),
    installCommand: asNullableString(parsed.installCommand),
    selectedModel: asNullableString(parsed.selectedModel),
    memoryFloorGb:
      typeof parsed.memoryFloorGb === "number" && Number.isFinite(parsed.memoryFloorGb)
        ? parsed.memoryFloorGb
        : null,
    stepsCompleted: steps,
    pairingIssued: parsePairingIssued(parsed.pairingIssued, path),
    devices: parseDevices(parsed.devices, path),
  };
}

async function readStored(
  path: string,
  env?: NodeJS.ProcessEnv
): Promise<StoredLocalInference | null> {
  const parsed = await readJsonObjectFile(path, env);
  if (!parsed) return null;
  return parseStored(path, parsed);
}

function stripSecrets(record: StoredLocalInference): Record<string, unknown> {
  const payload: Record<string, unknown> = { ...record };
  for (const key of Object.keys(payload)) {
    if (AUTH_KEY_FIELD_RE.test(key)) {
      throw new Error("local-inference store refused an auth key field");
    }
  }
  return payload;
}

export const loadLocalInferenceEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<StoredLocalInference, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* resolveLocalInferencePathEffect(input);
    const stored = yield* Effect.tryPromise({
      try: () => readStored(path, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return stored ?? EMPTY_LOCAL_INFERENCE;
  });

export const saveLocalInferenceEffect = (input: {
  readonly orgId: string;
  readonly next: StoredLocalInference;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<StoredLocalInference, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* resolveLocalInferencePathEffect(input);
    const next: StoredLocalInference = { ...input.next, version: 1 };
    const payload = stripSecrets(next);
    yield* Effect.tryPromise({
      try: () => writeJsonObjectFileAtomic(path, payload, { mode: 0o600, env }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return next;
  });

export const updateLocalInferenceEffect = (input: {
  readonly orgId: string;
  readonly change: (current: StoredLocalInference) => StoredLocalInference;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<StoredLocalInference, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* resolveLocalInferencePathEffect(input);
    return yield* Effect.tryPromise({
      try: async () => {
        let saved!: StoredLocalInference;
        await updateJsonObject(
          path,
          (parsed) => {
            const current = parsed ? parseStored(path, parsed) : EMPTY_LOCAL_INFERENCE;
            saved = { ...input.change(current), version: 1 };
            return stripSecrets(saved);
          },
          env
        );
        return saved;
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

export function withCompletedStep(
  stored: StoredLocalInference,
  step: string
): StoredLocalInference {
  if (stored.stepsCompleted.includes(step)) return stored;
  return { ...stored, stepsCompleted: [...stored.stepsCompleted, step] };
}

export function registeredLocalInferenceUrl(stored: StoredLocalInference): string | null {
  if (!stored.httpsUrl) return null;
  try {
    assertRegisterableLocalInferenceUrl(stored.httpsUrl);
    return normalizeLocalInferenceUrl(stored.httpsUrl);
  } catch {
    return null;
  }
}

/** Customer-facing copy for a local turn after an admin removes the endpoint. */
export const LOCAL_INFERENCE_ENDPOINT_REMOVED_MESSAGE = "The local inference endpoint was removed.";

export function localInferenceEndpointWasRemoved(
  stored: StoredLocalInference,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!isManagedConsole(env)) return false;
  return Boolean(stored.removedAt?.trim()) && !registeredLocalInferenceUrl(stored);
}
