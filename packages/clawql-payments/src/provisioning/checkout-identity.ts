/**
 * Self-serve Checkout identity: verify Supabase JWT on the server and bind
 * an internal ClawQL user. Never trusts a client-supplied supabaseUserId.
 */

import { IdentityStoreService, identityStoreLiveLayer, type ClawqlUserRecord } from "clawql-auth";
import { Effect, Layer } from "effect";
import {
  supabasePluginEnabled,
  SupabaseAuthService,
  SupabaseAuthServiceLive,
  type SupabaseSessionClaims,
} from "clawql-supabase";

export type CheckoutSessionIdentity = {
  readonly claims: SupabaseSessionClaims;
  readonly user: ClawqlUserRecord;
};

/** Tagged errors keep their text in `reason` and have an empty `message`. Callers read `message`. */
const identityError = (cause: unknown): Error => {
  const reason =
    cause && typeof cause === "object" && "reason" in cause ? String(cause.reason).trim() : "";
  if (reason) return new Error(reason, { cause });
  return cause instanceof Error && cause.message
    ? cause
    : new Error("session verification failed", { cause });
};

export const supabaseSelfServeCheckoutEnabledEffect = (
  env: NodeJS.ProcessEnv
): Effect.Effect<boolean> => Effect.sync(() => supabasePluginEnabled(env));

export const resolveCheckoutSessionIdentityEffect = (
  accessToken: string,
  env: NodeJS.ProcessEnv,
  ownerEmail?: string
): Effect.Effect<CheckoutSessionIdentity, Error, SupabaseAuthService | IdentityStoreService> =>
  Effect.gen(function* () {
    const auth = yield* SupabaseAuthService;
    const identities = yield* IdentityStoreService;
    const claims = yield* auth.verifyAccessToken(accessToken, env, { privileged: true });
    const user = yield* identities.getOrCreateFromLinkedIdentity({
      provider: "supabase",
      subject: claims.sub,
      email: claims.email ?? ownerEmail,
    });
    return { claims, user };
  }).pipe(
    Effect.mapError(identityError)
  );

export const resolveExistingSessionIdentityEffect = (
  accessToken: string,
  env: NodeJS.ProcessEnv
): Effect.Effect<CheckoutSessionIdentity, Error, SupabaseAuthService | IdentityStoreService> =>
  Effect.gen(function* () {
    const auth = yield* SupabaseAuthService;
    const identities = yield* IdentityStoreService;
    const claims = yield* auth.verifyAccessToken(accessToken, env, { privileged: true });
    const existing = yield* identities.getByLinkedIdentity("supabase", claims.sub);
    const user =
      existing ??
      (yield* identities.getOrCreateFromLinkedIdentity({
        provider: "supabase",
        subject: claims.sub,
        email: claims.email,
      }));
    yield* auth.assertRecentAuthentication(claims, { env });
    return { claims, user };
  }).pipe(
    Effect.mapError(identityError)
  );

export const checkoutIdentityLayer = (
  env: NodeJS.ProcessEnv
): Layer.Layer<SupabaseAuthService | IdentityStoreService> =>
  Layer.merge(SupabaseAuthServiceLive, identityStoreLiveLayer(env));
