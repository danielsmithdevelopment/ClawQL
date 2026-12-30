import { createHash, randomBytes } from "node:crypto";
import { Context, Effect, Layer } from "effect";
import {
  readJsonObjectFile,
  readJsonObjectFileShared,
  updateJsonObject,
  writeJsonObjectFileAtomic,
} from "clawql-core";
import { loadKeysConfig, resolveVirtualKeysPath } from "./config.js";
import { parseRateLimit } from "./rate-limit.js";
import type { RateLimitSpec, VirtualKey, VirtualKeyStoreFile } from "./types.js";

export function hashVirtualKeySecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

export function generateVirtualKeyId(): string {
  return `vk_${randomBytes(8).toString("hex")}`;
}

export function generateVirtualKeySecret(): string {
  return `clawql-vk-${randomBytes(24).toString("base64url")}`;
}

function emptyStore(): VirtualKeyStoreFile {
  return { keys: [] };
}

function asError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}

function parseVirtualKeyStore(
  parsed: Readonly<Record<string, unknown>> | null
): VirtualKeyStoreFile {
  if (!parsed) return emptyStore();
  const keys = Array.isArray(parsed.keys) ? ([...parsed.keys] as VirtualKey[]) : [];
  return { keys };
}

export async function loadVirtualKeyStore(
  env: NodeJS.ProcessEnv = process.env
): Promise<VirtualKeyStoreFile> {
  const path = resolveVirtualKeysPath(env);
  const parsed = await readJsonObjectFile(path, env);
  return parseVirtualKeyStore(parsed);
}

/** For checking a key: requests that wait at the same time share one read. Do not change it. */
export async function loadVirtualKeyStoreForCheck(
  env: NodeJS.ProcessEnv = process.env
): Promise<VirtualKeyStoreFile> {
  return parseVirtualKeyStore(await readJsonObjectFileShared(resolveVirtualKeysPath(env), env));
}

/** @deprecated Use {@link loadVirtualKeyStore}. Kept for older tests that still import the name. */
export async function loadVirtualKeyStoreSync(
  env: NodeJS.ProcessEnv = process.env
): Promise<VirtualKeyStoreFile> {
  return loadVirtualKeyStore(env);
}

export function saveVirtualKeyStoreEffect(
  store: VirtualKeyStoreFile,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<string, Error> {
  return Effect.tryPromise({
    try: async () => {
      const path = resolveVirtualKeysPath(env);
      await writeJsonObjectFileAtomic(path, store, { env });
      return path;
    },
    catch: asError,
  });
}

/** Promise façade. */
export async function saveVirtualKeyStore(
  store: VirtualKeyStoreFile,
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  return Effect.runPromise(saveVirtualKeyStoreEffect(store, env));
}

export function findKeyBySecret(
  store: VirtualKeyStoreFile,
  secret: string
): VirtualKey | undefined {
  const hash = hashVirtualKeySecret(secret);
  return store.keys.find((k) => k.secretHash === hash && !k.revokedAt);
}

export function isRevokedSecret(store: VirtualKeyStoreFile, secret: string): boolean {
  const hash = hashVirtualKeySecret(secret);
  return store.keys.some((k) => k.secretHash === hash && Boolean(k.revokedAt));
}

export function findKeyById(store: VirtualKeyStoreFile, id: string): VirtualKey | undefined {
  return store.keys.find((k) => k.id === id);
}

export type CreateVirtualKeyInput = {
  team: string;
  label?: string;
  budgetUsd?: number;
  rateLimit?: string;
  memoryEnrichment?: boolean;
  memoryScope?: string;
};

export type CreateVirtualKeyResult = {
  key: VirtualKey;
  secret: string;
  path: string;
};

export function createVirtualKeyEffect(
  input: CreateVirtualKeyInput,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<CreateVirtualKeyResult, Error> {
  return Effect.tryPromise({
    try: async () => {
      const path = resolveVirtualKeysPath(env);
      const secret = generateVirtualKeySecret();
      const rateLimit = parseRateLimit(input.rateLimit);
      const key: VirtualKey = {
        id: generateVirtualKeyId(),
        team: input.team.trim(),
        label: input.label?.trim() || undefined,
        secretHash: hashVirtualKeySecret(secret),
        budgetUsd: input.budgetUsd,
        spentUsd: 0,
        rateLimit,
        memoryEnrichment: input.memoryEnrichment === true ? true : undefined,
        memoryScope: input.memoryScope?.trim() || undefined,
        createdAt: new Date().toISOString(),
      };
      await updateJsonObject(
        path,
        (current) => {
          const store = parseVirtualKeyStore(current);
          store.keys.push(key);
          return store as unknown as Record<string, unknown>;
        },
        env
      );
      return { key, secret, path };
    },
    catch: asError,
  });
}

/** Promise façade. */
export async function createVirtualKey(
  input: CreateVirtualKeyInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<CreateVirtualKeyResult> {
  return Effect.runPromise(createVirtualKeyEffect(input, env));
}

export function revokeVirtualKeyEffect(
  id: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<{ key: VirtualKey; path: string } | null, Error> {
  return Effect.tryPromise({
    try: async () => {
      const path = resolveVirtualKeysPath(env);
      let revoked: VirtualKey | null = null;
      await updateJsonObject(
        path,
        (current) => {
          revoked = null;
          const store = parseVirtualKeyStore(current);
          const key = findKeyById(store, id);
          if (!key) return store as unknown as Record<string, unknown>;
          const updated: VirtualKey = { ...key, revokedAt: new Date().toISOString() };
          revoked = updated;
          return {
            keys: store.keys.map((row) => (row.id === id ? updated : row)),
          } as unknown as Record<string, unknown>;
        },
        env
      );
      return revoked ? { key: revoked, path } : null;
    },
    catch: asError,
  });
}

/** Promise façade. */
export async function revokeVirtualKey(
  id: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ key: VirtualKey; path: string } | null> {
  return Effect.runPromise(revokeVirtualKeyEffect(id, env));
}

export function recordKeySpendEffect(
  keyId: string,
  amountUsd: number,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, Error> {
  return Effect.tryPromise({
    try: async () => {
      if (amountUsd <= 0) return;
      const path = resolveVirtualKeysPath(env);
      await updateJsonObject(
        path,
        (current) => {
          const store = parseVirtualKeyStore(current);
          const key = findKeyById(store, keyId);
          if (!key) return store as unknown as Record<string, unknown>;
          return {
            keys: store.keys.map((row) =>
              row.id === keyId ? { ...row, spentUsd: row.spentUsd + amountUsd } : row
            ),
          } as unknown as Record<string, unknown>;
        },
        env
      );
    },
    catch: asError,
  });
}

/** Promise façade. */
export async function recordKeySpend(
  keyId: string,
  amountUsd: number,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  return Effect.runPromise(recordKeySpendEffect(keyId, amountUsd, env));
}

export async function listVirtualKeys(env: NodeJS.ProcessEnv = process.env): Promise<VirtualKey[]> {
  return (await loadVirtualKeyStore(env)).keys;
}

export async function keysEnforcementActive(
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  const config = loadKeysConfig(env);
  if (config.enabled) return true;
  const store = await loadVirtualKeyStore(env);
  return store.keys.some((k) => !k.revokedAt);
}

export function redactVirtualKey(key: VirtualKey): Omit<VirtualKey, "secretHash"> & {
  secretHash: undefined;
  rateLimit?: RateLimitSpec;
} {
  const { secretHash: _secretHash, ...rest } = key;
  return { ...rest, secretHash: undefined };
}

/** Effect service for virtual-key persistence. */
export class VirtualKeyStoreService extends Context.Service<
  VirtualKeyStoreService,
  {
    readonly save: (
      store: VirtualKeyStoreFile,
      env?: NodeJS.ProcessEnv
    ) => Effect.Effect<string, Error>;
    readonly create: (
      input: CreateVirtualKeyInput,
      env?: NodeJS.ProcessEnv
    ) => Effect.Effect<CreateVirtualKeyResult, Error>;
    readonly revoke: (
      id: string,
      env?: NodeJS.ProcessEnv
    ) => Effect.Effect<{ key: VirtualKey; path: string } | null, Error>;
    readonly recordSpend: (
      keyId: string,
      amountUsd: number,
      env?: NodeJS.ProcessEnv
    ) => Effect.Effect<void, Error>;
  }
>()("clawql/VirtualKeyStoreService") {}

export function virtualKeyStoreLiveLayer(): Layer.Layer<VirtualKeyStoreService> {
  return Layer.succeed(
    VirtualKeyStoreService,
    VirtualKeyStoreService.of({
      save: saveVirtualKeyStoreEffect,
      create: createVirtualKeyEffect,
      revoke: revokeVirtualKeyEffect,
      recordSpend: recordKeySpendEffect,
    })
  );
}
