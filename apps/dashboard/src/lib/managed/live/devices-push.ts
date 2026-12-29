import { createHash } from "node:crypto";

import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { Effect } from "effect";

import { readManagedDataSource } from "@/lib/managed/data-source";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export type ManagedPushDevice = {
  readonly id: string;
  readonly token: string;
  readonly platform: "ios" | "android" | "web";
  readonly label: string;
  readonly userId?: string;
  readonly registeredAtMs: number;
  readonly fixture: boolean;
};

/** What an API may return about a device. Never carries the push token or any part of it. */
export type PublicPushDevice = Omit<ManagedPushDevice, "token">;

function pushDeviceId(platform: ManagedPushDevice["platform"], token: string): string {
  return `push_${platform}_${createHash("sha256").update(token, "utf8").digest("hex").slice(0, 16)}`;
}

/**
 * Fields are copied by name so a new stored field is not returned by accident.
 * The id is recomputed because rows saved earlier used the end of the token as their id.
 */
export function toPublicPushDevice(device: ManagedPushDevice): PublicPushDevice {
  return {
    id: pushDeviceId(device.platform, device.token),
    platform: device.platform,
    label: device.label,
    userId: device.userId,
    registeredAtMs: device.registeredAtMs,
    fixture: device.fixture,
  };
}

const resolveDevicesPathEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Auth", "push-devices.json"],
    overrideEnvKey: "CLAWQL_PUSH_DEVICES_PATH",
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

function parseDevices(parsed: Record<string, unknown> | null): ManagedPushDevice[] {
  if (!parsed) return [];
  const raw = parsed as { devices?: ManagedPushDevice[] };
  return Array.isArray(raw.devices) ? [...raw.devices] : [];
}

const readDevicesFileEffect = (
  path: string,
  env: NodeJS.ProcessEnv,
): Effect.Effect<ManagedPushDevice[], Error> =>
  Effect.tryPromise({
    try: async () => parseDevices(await readJsonObjectFile(path, env)),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

/** Server-side only: rows include the raw push token. API routes return {@link toPublicPushDevice}. */
export const listManagedPushDevicesEffect = (
  input: {
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Effect.Effect<
  {
    readonly devices: ManagedPushDevice[];
    readonly source: "live" | "fixture";
  },
  Error
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (readManagedDataSource(env) === "fixture") {
      return { devices: [] as ManagedPushDevice[], source: "fixture" as const };
    }
    const path = yield* resolveDevicesPathEffect({ orgId: input.orgId, env });
    const devices = yield* readDevicesFileEffect(path, env);
    return { devices, source: "live" as const };
  });

export const registerManagedPushDeviceEffect = (input: {
  readonly token: string;
  readonly platform: "ios" | "android" | "web";
  readonly label?: string;
  readonly userId?: string;
  readonly fixture?: boolean;
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  { readonly device: ManagedPushDevice; readonly source: "live" },
  Error
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (readManagedDataSource(env) === "fixture") {
      return yield* Effect.fail(new Error("Push register disabled while CLAWQL_MANAGED_DATA_SOURCE=fixture"));
    }
    const token = input.token.trim();
    if (!token) return yield* Effect.fail(new Error("token required"));
    const path = yield* resolveDevicesPathEffect({ orgId: input.orgId, env });
    const device: ManagedPushDevice = {
      id: pushDeviceId(input.platform, token),
      token,
      platform: input.platform,
      label: input.label?.trim() || "Phone",
      userId: input.userId?.trim() || undefined,
      registeredAtMs: Date.now(),
      fixture: Boolean(input.fixture),
    };
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (parsed) => {
            const existing = parseDevices(parsed);
            const next = [device, ...existing.filter((d) => d.token !== token)];
            return { version: 1, devices: next };
          },
          env,
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return { device, source: "live" as const };
  });

export const clearManagedPushDevicesEffect = (input?: {
  readonly userId?: string;
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ readonly cleared: number; readonly source: "live" }, Error> =>
  Effect.gen(function* () {
    const env = input?.env ?? process.env;
    if (readManagedDataSource(env) === "fixture") {
      return yield* Effect.fail(new Error("Push clear disabled while CLAWQL_MANAGED_DATA_SOURCE=fixture"));
    }
    const path = yield* resolveDevicesPathEffect({ orgId: input?.orgId, env });
    const userId = input?.userId?.trim();
    const cleared = yield* Effect.tryPromise({
      try: async () => {
        let count = 0;
        await updateJsonObject(
          path,
          (parsed) => {
            const existing = parseDevices(parsed);
            const kept = userId ? existing.filter((d) => d.userId !== userId) : [];
            count = existing.length - kept.length;
            return { version: 1, devices: kept };
          },
          env,
        );
        return count;
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return { cleared, source: "live" as const };
  });
