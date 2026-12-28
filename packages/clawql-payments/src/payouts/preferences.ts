import { Context, Data, Effect, Layer } from "effect";
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { resolvePayoutPreferencesPath } from "../config/paths.js";

export type PayoutMethod = "bank" | "usdc";

export type CreatorPayoutPreference = {
  readonly creatorId: string;
  readonly method: PayoutMethod;
  readonly connectAccountId?: string;
  readonly usdcWallet?: string;
  readonly email?: string;
  readonly updatedAt: string;
};

type PrefFile = {
  creators: Record<string, CreatorPayoutPreference>;
};

function parsePrefFile(parsed: Record<string, unknown> | null, path: string): PrefFile {
  if (!parsed) return { creators: {} };
  if (!parsed.creators || typeof parsed.creators !== "object" || Array.isArray(parsed.creators)) {
    throw new Error(`corrupt payout preferences (expected creators object): ${path}`);
  }
  return { creators: { ...(parsed.creators as PrefFile["creators"]) } };
}

async function loadFile(env: NodeJS.ProcessEnv): Promise<PrefFile> {
  const path = resolvePayoutPreferencesPath(env);
  return parsePrefFile(await readJsonObjectFile(path, env), path);
}

/** @deprecated Prefer PayoutPreferencesService.get — Promise façade retained for legacy callers. */
async function getCreatorPayoutPreferenceImpl(
  creatorId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<CreatorPayoutPreference | undefined> {
  const file = await loadFile(env);
  return file.creators[creatorId.trim()];
}

export function getCreatorPayoutPreferenceEffect(
  creatorId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<CreatorPayoutPreference | undefined, Error> {
  return Effect.tryPromise({
    try: () => getCreatorPayoutPreferenceImpl(creatorId, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link getCreatorPayoutPreferenceEffect} for Effect callers. */
export async function getCreatorPayoutPreference(
  creatorId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<CreatorPayoutPreference | undefined> {
  return Effect.runPromise(getCreatorPayoutPreferenceEffect(creatorId, env));
}

/** @deprecated Prefer PayoutPreferencesService.set — Promise façade retained for legacy callers. */
async function setCreatorPayoutPreferenceImpl(
  input: {
    creatorId: string;
    method: PayoutMethod;
    connectAccountId?: string;
    usdcWallet?: string;
    email?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<CreatorPayoutPreference> {
  const pref: CreatorPayoutPreference = {
    creatorId: input.creatorId.trim(),
    method: input.method,
    connectAccountId: input.connectAccountId?.trim() || undefined,
    usdcWallet: input.usdcWallet?.trim() || undefined,
    email: input.email?.trim() || undefined,
    updatedAt: new Date().toISOString(),
  };
  const path = resolvePayoutPreferencesPath(env);
  await updateJsonObject(
    path,
    (current) => {
      const file = parsePrefFile(current, path);
      file.creators[pref.creatorId] = pref;
      return file as unknown as Record<string, unknown>;
    },
    env
  );
  return pref;
}

export function setCreatorPayoutPreferenceEffect(
  input: {
    creatorId: string;
    method: PayoutMethod;
    connectAccountId?: string;
    usdcWallet?: string;
    email?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<CreatorPayoutPreference, Error> {
  return Effect.tryPromise({
    try: () => setCreatorPayoutPreferenceImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link setCreatorPayoutPreferenceEffect} for Effect callers. */
export async function setCreatorPayoutPreference(
  input: {
    creatorId: string;
    method: PayoutMethod;
    connectAccountId?: string;
    usdcWallet?: string;
    email?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<CreatorPayoutPreference> {
  return Effect.runPromise(setCreatorPayoutPreferenceEffect(input, env));
}

export class PayoutPreferencesError extends Data.TaggedError("PayoutPreferencesError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

type SetCreatorPayoutPreferenceInput = Parameters<typeof setCreatorPayoutPreference>[0];

/** Effect surface over creator payout preferences (bank / USDC destination + connect account). */
export class PayoutPreferencesService extends Context.Service<
  PayoutPreferencesService,
  {
    readonly get: (
      creatorId: string
    ) => Effect.Effect<CreatorPayoutPreference | undefined, PayoutPreferencesError>;
    readonly set: (
      input: SetCreatorPayoutPreferenceInput
    ) => Effect.Effect<CreatorPayoutPreference, PayoutPreferencesError>;
  }
>()("clawql/PayoutPreferencesService") {}

export function payoutPreferencesLiveLayer(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<PayoutPreferencesService> {
  const run = <A>(reason: string, task: () => Promise<A>) =>
    Effect.tryPromise({
      try: task,
      catch: (cause) =>
        cause instanceof PayoutPreferencesError
          ? cause
          : new PayoutPreferencesError({
              reason: cause instanceof Error ? cause.message : reason,
              cause,
            }),
    });

  return Layer.succeed(
    PayoutPreferencesService,
    PayoutPreferencesService.of({
      get: (creatorId) =>
        run("Failed to load payout preference", () => getCreatorPayoutPreference(creatorId, env)),
      set: (input) =>
        run("Failed to write payout preference", () => setCreatorPayoutPreference(input, env)),
    })
  );
}
