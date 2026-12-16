import Stripe from "stripe";
import { Context, Effect, Layer } from "effect";
import { StripeApiError, StripeNotConfigured } from "./stripe-errors.js";

function resolveStripeSecretKey(env: NodeJS.ProcessEnv): string | undefined {
  return env.STRIPE_SECRET_KEY?.trim() || undefined;
}

/** Optional Stripe API origin for a local mock. Unset keeps the SDK default host. */
function createStripeSdk(key: string, env: NodeJS.ProcessEnv): Stripe {
  const raw = env.STRIPE_API_BASE?.trim() || env.CLAWQL_STRIPE_API_BASE?.trim();
  if (!raw) return new Stripe(key);
  const url = new URL(raw);
  return new Stripe(key, {
    host: url.hostname,
    port: url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80,
    protocol: url.protocol === "https:" ? "https" : "http",
  });
}

/** Effect service for Stripe SDK client lifecycle. */
export class StripeClientService extends Context.Service<
  StripeClientService,
  {
    readonly isConfigured: () => boolean;
    readonly getClient: () => Effect.Effect<Stripe, StripeNotConfigured>;
    readonly getClientOptional: () => Stripe | null;
  }
>()("clawql/StripeClientService") {}

export function isStripeConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(resolveStripeSecretKey(env));
}

export function stripeClientLiveLayer(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<StripeClientService> {
  let cached: Stripe | null = null;

  return Layer.succeed(
    StripeClientService,
    StripeClientService.of({
      isConfigured: () => isStripeConfigured(env),
      getClient: () => {
        const key = resolveStripeSecretKey(env);
        if (!key) {
          return Effect.fail(
            new StripeNotConfigured({
              reason: "Stripe is not configured — set STRIPE_SECRET_KEY",
            })
          );
        }
        if (!cached) {
          cached = createStripeSdk(key, env);
        }
        return Effect.succeed(cached);
      },
      getClientOptional: () => {
        const key = resolveStripeSecretKey(env);
        if (!key) return null;
        if (!cached) cached = createStripeSdk(key, env);
        return cached;
      },
    })
  );
}

export function stripeTryPromise<A>(
  reason: string,
  fn: () => Promise<A>
): Effect.Effect<A, StripeApiError> {
  return Effect.tryPromise({
    try: fn,
    catch: (cause) => new StripeApiError({ reason, cause }),
  });
}
