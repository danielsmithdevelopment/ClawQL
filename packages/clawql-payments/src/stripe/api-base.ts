/**
 * Optional Stripe API origin for a local mock.
 * Refused for live secret keys and when NODE_ENV is production.
 */

let loggedOverride = false;

export class StripeApiBaseRefusedError extends Error {
  readonly code = "stripe_api_base_refused";

  constructor(reason: string) {
    super(reason);
    this.name = "StripeApiBaseRefusedError";
  }
}

export function resetStripeApiBaseLogForTests(): void {
  loggedOverride = false;
}

function overrideOrigin(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.STRIPE_API_BASE?.trim() || env.CLAWQL_STRIPE_API_BASE?.trim();
  return raw || undefined;
}

/**
 * Returns the mock origin when the override is allowed.
 * Throws when a live key or production process would send the secret key off Stripe.
 */
export function resolveStripeApiBase(env: NodeJS.ProcessEnv, secretKey: string): URL | undefined {
  const raw = overrideOrigin(env);
  if (!raw) return undefined;
  const liveKey = secretKey.trim().startsWith("sk_live_");
  const production = (env.NODE_ENV ?? "").trim() === "production";
  if (liveKey || production) {
    const reason = liveKey
      ? "STRIPE_API_BASE is refused for live Stripe secret keys"
      : "STRIPE_API_BASE is refused when NODE_ENV=production";
    console.error(`[stripe] ${reason}`);
    throw new StripeApiBaseRefusedError(reason);
  }
  const url = new URL(raw);
  if (!loggedOverride) {
    loggedOverride = true;
    console.error(
      `[stripe] STRIPE_API_BASE override is active; secret-key requests go to ${url.origin}`
    );
  }
  return url;
}
