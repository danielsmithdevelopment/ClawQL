import Stripe from "stripe";
import { StripeNotConfiguredError } from "./errors.js";

export function resolveStripeSecretKey(env: NodeJS.ProcessEnv = process.env): string {
  const key = env.STRIPE_SECRET_KEY?.trim();
  if (!key) {
    throw new StripeNotConfiguredError();
  }
  return key;
}

export {
  isStripeConfigured,
  StripeClientService,
  stripeClientLiveLayer,
} from "./stripe-client-service.js";

function stripeClientOptions(env: NodeJS.ProcessEnv): Stripe.StripeConfig | undefined {
  const raw = env.STRIPE_API_BASE?.trim() || env.CLAWQL_STRIPE_API_BASE?.trim();
  if (!raw) return undefined;
  const url = new URL(raw);
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80,
    protocol: url.protocol === "https:" ? "https" : "http",
  };
}

export function createStripeClient(env: NodeJS.ProcessEnv = process.env): Stripe {
  const key = resolveStripeSecretKey(env);
  const options = stripeClientOptions(env);
  return options ? new Stripe(key, options) : new Stripe(key);
}

export function createStripeClientOptional(env: NodeJS.ProcessEnv = process.env): Stripe | null {
  const key = env.STRIPE_SECRET_KEY?.trim();
  if (!key) return null;
  const options = stripeClientOptions(env);
  return options ? new Stripe(key, options) : new Stripe(key);
}
