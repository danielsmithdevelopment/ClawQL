import { join } from "node:path";
import { Context, Effect, Layer, Data } from "effect";
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { resolvePaymentsDir } from "../config/paths.js";
import type { TaxFormKind, TaxProfile } from "./types.js";

export function resolveTaxProfilesPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolvePaymentsDir(env), "tax-profiles.json");
}

type TaxProfileFile = {
  parties: Record<string, TaxProfile>;
};

function parseTaxProfilesFile(
  parsed: Record<string, unknown> | null,
  path: string
): TaxProfileFile {
  if (!parsed) return { parties: {} };
  if (!parsed.parties || typeof parsed.parties !== "object" || Array.isArray(parsed.parties)) {
    throw new Error(`corrupt tax profiles store (expected parties object): ${path}`);
  }
  return { parties: { ...(parsed.parties as TaxProfileFile["parties"]) } };
}

async function loadFile(env: NodeJS.ProcessEnv): Promise<TaxProfileFile> {
  const path = resolveTaxProfilesPath(env);
  return parseTaxProfilesFile(await readJsonObjectFile(path, env), path);
}

export function isTaxProfileEnforceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.CLAWQL_TAX_PROFILE_ENFORCE?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

export function isTaxFormKind(value: string): value is TaxFormKind {
  return value === "1099nec" || value === "none" || value === "unknown";
}

async function getTaxProfileImpl(
  partyId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<TaxProfile | undefined> {
  const file = await loadFile(env);
  return file.parties[partyId.trim()];
}

export function getTaxProfileEffect(
  partyId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<TaxProfile | undefined, Error> {
  return Effect.tryPromise({
    try: () => getTaxProfileImpl(partyId, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link getTaxProfileEffect} for Effect callers. */
export async function getTaxProfile(
  partyId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<TaxProfile | undefined> {
  return Effect.runPromise(getTaxProfileEffect(partyId, env));
}

async function setTaxProfileImpl(
  input: {
    partyId: string;
    taxForm: TaxFormKind;
    collected?: boolean;
    taxProfileRef?: string;
    note?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<TaxProfile> {
  const partyId = input.partyId.trim();
  if (!partyId) throw new Error("partyId required");
  const ssnLike = /\b\d{3}-\d{2}-\d{4}\b/;
  if (ssnLike.test(input.note ?? "") || ssnLike.test(input.taxProfileRef ?? "")) {
    throw new Error(
      "Refuse possible raw tax ID in tax profile — store only opaque refs (vault / Stripe / KYC vendor)"
    );
  }
  const profile: TaxProfile = {
    partyId,
    taxForm: input.taxForm,
    collected: Boolean(input.collected),
    taxProfileRef: input.taxProfileRef?.trim() || undefined,
    note: input.note?.trim() || undefined,
    updatedAt: new Date().toISOString(),
  };
  const path = resolveTaxProfilesPath(env);
  await updateJsonObject(
    path,
    (current) => {
      const file = parseTaxProfilesFile(current, path);
      file.parties[partyId] = profile;
      return file as unknown as Record<string, unknown>;
    },
    env
  );
  return profile;
}

export function setTaxProfileEffect(
  input: {
    partyId: string;
    taxForm: TaxFormKind;
    collected?: boolean;
    taxProfileRef?: string;
    note?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<TaxProfile, Error> {
  return Effect.tryPromise({
    try: () => setTaxProfileImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link setTaxProfileEffect} for Effect callers. */
export async function setTaxProfile(
  input: {
    partyId: string;
    taxForm: TaxFormKind;
    collected?: boolean;
    taxProfileRef?: string;
    note?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<TaxProfile> {
  return Effect.runPromise(setTaxProfileEffect(input, env));
}

async function listTaxProfilesImpl(env: NodeJS.ProcessEnv = process.env): Promise<TaxProfile[]> {
  const file = await loadFile(env);
  return Object.values(file.parties).sort((a, b) => a.partyId.localeCompare(b.partyId));
}

export function listTaxProfilesEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<TaxProfile[], Error> {
  return Effect.tryPromise({
    try: () => listTaxProfilesImpl(env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link listTaxProfilesEffect} for Effect callers. */
export async function listTaxProfiles(env: NodeJS.ProcessEnv = process.env): Promise<TaxProfile[]> {
  return Effect.runPromise(listTaxProfilesEffect(env));
}

export class TaxProfileError extends Data.TaggedError("TaxProfileError")<{
  readonly reason: string;
  readonly partyId?: string;
}> {}

/**
 * Port: payout / cash-out may require a collected tax profile when enforce is on.
 * Implementations must never return SSN/ITIN — only opaque readiness.
 */
export class TaxProfileService extends Context.Service<
  TaxProfileService,
  {
    readonly get: (partyId: string) => Effect.Effect<TaxProfile | undefined, TaxProfileError>;
    readonly requireForPayout: (
      partyId: string
    ) => Effect.Effect<TaxProfile | undefined, TaxProfileError>;
  }
>()("clawql/TaxProfileService") {}

export function taxProfileLiveLayer(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<TaxProfileService> {
  return Layer.succeed(TaxProfileService, {
    get: (partyId) =>
      Effect.tryPromise({
        try: () => getTaxProfile(partyId, env),
        catch: (cause) =>
          new TaxProfileError({
            reason: cause instanceof Error ? cause.message : "tax profile load failed",
            partyId,
          }),
      }),
    requireForPayout: (partyId) =>
      Effect.gen(function* () {
        if (!isTaxProfileEnforceEnabled(env)) {
          return undefined;
        }
        const id = partyId.trim();
        if (!id) {
          return yield* Effect.fail(
            new TaxProfileError({
              reason: "partyId required when CLAWQL_TAX_PROFILE_ENFORCE is on",
            })
          );
        }
        const profile = yield* Effect.tryPromise({
          try: () => getTaxProfile(id, env),
          catch: (cause) =>
            new TaxProfileError({
              reason: cause instanceof Error ? cause.message : "tax profile load failed",
              partyId: id,
            }),
        });
        if (!profile) {
          return yield* Effect.fail(
            new TaxProfileError({
              reason: `Tax profile missing for ${id} — run: clawql payments tax-profile set --party-id ${id} --tax-form 1099nec --collected`,
              partyId: id,
            })
          );
        }
        if (profile.taxForm === "none") {
          return profile;
        }
        if (!profile.collected) {
          return yield* Effect.fail(
            new TaxProfileError({
              reason: `Tax profile for ${id} is not marked collected (W-9/W-8) — refuse payout`,
              partyId: id,
            })
          );
        }
        return profile;
      }),
  });
}
