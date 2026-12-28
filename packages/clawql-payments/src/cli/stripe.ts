import { readFile } from "node:fs/promises";
import type Stripe from "stripe";
import {
  setupStripe,
  createStripeCustomer,
  createStripeSubscription,
  createStripeInvoice,
  verifyAndProcessStripeWebhook,
  verifyStripeWebhookSignature,
  isStripeConfigured,
  reportMeteredUsage,
  listFailedStripeWebhookEvents,
  retryFailedStripeWebhookEventEffect,
  dismissFailedStripeWebhookEventEffect,
} from "../stripe/index.js";
import { appendPaymentWormEntry, buildStripeMeterReportedEntry } from "../audit/index.js";
import { loadPaymentsConfig, mergePaymentsConfig } from "../config/store.js";
import { StripeNotConfiguredError, StripeWebhookVerificationError } from "../stripe/errors.js";
import { Effect } from "effect";

export type PaymentsStripeSetupOptions = {
  accountId?: string;
  publishableKey?: string;
  webhookSecret?: string;
  json?: boolean;
  env?: NodeJS.ProcessEnv;
};

async function runPaymentsStripeSetupImpl(
  options: PaymentsStripeSetupOptions = {}
): Promise<number> {
  const env = options.env ?? process.env;
  const result = await setupStripe(
    {
      accountId: options.accountId,
      publishableKey: options.publishableKey,
      webhookSecret: options.webhookSecret,
    },
    env
  );

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }

  console.log(
    `Stripe ${result.configured ? "configured" : "partially configured"} → ${result.path}`
  );
  if (result.accountId) console.log(`Account: ${result.accountId}`);
  console.log(
    `API key: ${result.apiKeyConfigured ? "STRIPE_SECRET_KEY set" : "set STRIPE_SECRET_KEY for live API calls"}`
  );
  return 0;
}

export function runPaymentsStripeSetupEffect(
  options: PaymentsStripeSetupOptions = {}
): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runPaymentsStripeSetupImpl(options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsStripeSetupEffect} for Effect callers. */
export async function runPaymentsStripeSetup(
  options: PaymentsStripeSetupOptions = {}
): Promise<number> {
  return Effect.runPromise(runPaymentsStripeSetupEffect(options));
}

export type PaymentsStripeCustomerCreateOptions = {
  email?: string;
  name?: string;
  json?: boolean;
  env?: NodeJS.ProcessEnv;
};

async function runPaymentsStripeCustomerCreateImpl(
  options: PaymentsStripeCustomerCreateOptions = {}
): Promise<number> {
  if (!options.email?.trim()) {
    console.error(
      "Usage: clawql payments stripe customer create --email user@acme.com [--name NAME]"
    );
    return 1;
  }

  const env = options.env ?? process.env;
  if (!isStripeConfigured(env)) {
    console.error("STRIPE_SECRET_KEY is required for live Stripe API calls");
    return 1;
  }

  try {
    const customer = await createStripeCustomer({
      email: options.email,
      name: options.name,
      env,
    });

    await mergePaymentsConfig({ stripe: { customerId: customer.id } }, env);

    if (options.json) {
      console.log(JSON.stringify(customer, null, 2));
      return 0;
    }

    console.log(
      `Created Stripe customer ${customer.id} (${customer.email}) → saved to payments.json`
    );
    return 0;
  } catch (error) {
    if (error instanceof StripeNotConfiguredError) {
      console.error(error.message);
      return 1;
    }
    throw error;
  }
}

export function runPaymentsStripeCustomerCreateEffect(
  options: PaymentsStripeCustomerCreateOptions = {}
): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runPaymentsStripeCustomerCreateImpl(options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsStripeCustomerCreateEffect} for Effect callers. */
export async function runPaymentsStripeCustomerCreate(
  options: PaymentsStripeCustomerCreateOptions = {}
): Promise<number> {
  return Effect.runPromise(runPaymentsStripeCustomerCreateEffect(options));
}

export type PaymentsStripeSubscriptionCreateOptions = {
  customer?: string;
  plan?: string;
  json?: boolean;
  env?: NodeJS.ProcessEnv;
};

async function runPaymentsStripeSubscriptionCreateImpl(
  options: PaymentsStripeSubscriptionCreateOptions = {}
): Promise<number> {
  if (!options.customer?.trim()) {
    console.error(
      "Usage: clawql payments stripe subscription create --customer cus_xxx --plan pro|team"
    );
    return 1;
  }
  if (options.plan !== "pro" && options.plan !== "team") {
    console.error("Plan must be pro or team");
    return 1;
  }

  const env = options.env ?? process.env;
  if (!isStripeConfigured(env)) {
    console.error("STRIPE_SECRET_KEY is required for live Stripe API calls");
    return 1;
  }

  try {
    const sub = await createStripeSubscription({
      customerId: options.customer,
      plan: options.plan,
      env,
    });

    if (options.json) {
      console.log(JSON.stringify(sub, null, 2));
      return 0;
    }

    console.log(
      `Created subscription ${sub.id} for ${sub.customerId} on ${sub.plan} (${sub.status})`
    );
    return 0;
  } catch (error) {
    if (error instanceof StripeNotConfiguredError) {
      console.error(error.message);
      return 1;
    }
    throw error;
  }
}

export function runPaymentsStripeSubscriptionCreateEffect(
  options: PaymentsStripeSubscriptionCreateOptions = {}
): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runPaymentsStripeSubscriptionCreateImpl(options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsStripeSubscriptionCreateEffect} for Effect callers. */
export async function runPaymentsStripeSubscriptionCreate(
  options: PaymentsStripeSubscriptionCreateOptions = {}
): Promise<number> {
  return Effect.runPromise(runPaymentsStripeSubscriptionCreateEffect(options));
}

export type PaymentsStripeInvoiceCreateOptions = {
  customer?: string;
  amount?: number;
  description?: string;
  json?: boolean;
  env?: NodeJS.ProcessEnv;
};

async function runPaymentsStripeInvoiceCreateImpl(
  options: PaymentsStripeInvoiceCreateOptions = {}
): Promise<number> {
  if (!options.customer?.trim() || options.amount === undefined) {
    console.error("Usage: clawql payments stripe invoice create --customer cus_xxx --amount 500");
    return 1;
  }

  const env = options.env ?? process.env;
  if (!isStripeConfigured(env)) {
    console.error("STRIPE_SECRET_KEY is required for live Stripe API calls");
    return 1;
  }

  try {
    const invoice = await createStripeInvoice({
      customerId: options.customer,
      amountCents: Math.round(options.amount * 100),
      description: options.description,
      env,
    });

    if (options.json) {
      console.log(JSON.stringify(invoice, null, 2));
      return 0;
    }

    console.log(
      `Created invoice ${invoice.id} for ${invoice.customerId}: $${options.amount.toFixed(2)} (${invoice.status})`
    );
    if (invoice.hostedInvoiceUrl) {
      console.log(`Hosted invoice: ${invoice.hostedInvoiceUrl}`);
    }
    console.log("Payment audit events are recorded when invoice.paid webhooks arrive.");
    return 0;
  } catch (error) {
    if (error instanceof StripeNotConfiguredError) {
      console.error(error.message);
      return 1;
    }
    throw error;
  }
}

export function runPaymentsStripeInvoiceCreateEffect(
  options: PaymentsStripeInvoiceCreateOptions = {}
): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runPaymentsStripeInvoiceCreateImpl(options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsStripeInvoiceCreateEffect} for Effect callers. */
export async function runPaymentsStripeInvoiceCreate(
  options: PaymentsStripeInvoiceCreateOptions = {}
): Promise<number> {
  return Effect.runPromise(runPaymentsStripeInvoiceCreateEffect(options));
}

export type PaymentsStripeWebhookVerifyOptions = {
  payloadPath?: string;
  signature?: string;
  webhookSecret?: string;
  process?: boolean;
  tenantId?: string;
  correlationId?: string;
  json?: boolean;
  env?: NodeJS.ProcessEnv;
};

async function runPaymentsStripeWebhookVerifyImpl(
  options: PaymentsStripeWebhookVerifyOptions = {}
): Promise<number> {
  const env = options.env ?? process.env;
  const config = await loadPaymentsConfig(env);
  const secret = options.webhookSecret ?? config.stripe.webhookSecret;
  if (!secret?.trim()) {
    console.error(
      "Webhook secret required — run clawql payments stripe setup --webhook-secret whsec_... or pass --webhook-secret"
    );
    return 1;
  }
  if (!options.payloadPath?.trim()) {
    console.error(
      "Usage: clawql payments stripe webhook verify --payload /path/to/body.json --signature t=...,v1=..."
    );
    return 1;
  }
  if (!options.signature?.trim()) {
    console.error("Stripe-Signature header value is required (--signature)");
    return 1;
  }

  const payload = await readFile(options.payloadPath, "utf8");

  try {
    if (options.process) {
      const result = await verifyAndProcessStripeWebhook({
        payload,
        signature: options.signature,
        secret,
        tenantId: options.tenantId,
        correlationId: options.correlationId,
        env,
      });
      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
        return 0;
      }
      console.log(
        `Verified and processed ${result.eventType} (${result.eventId}) handled=${result.handled}`
      );
      return 0;
    }

    const verified = verifyStripeWebhookSignature(payload, options.signature, secret);
    if (!verified.ok) {
      console.error(`Webhook verification failed: ${verified.reason}`);
      return 1;
    }

    if (options.json) {
      console.log(
        JSON.stringify({ ok: true, type: verified.event.type, id: verified.event.id }, null, 2)
      );
      return 0;
    }

    console.log(`Verified webhook ${verified.event.type} (${verified.event.id})`);
    return 0;
  } catch (error) {
    if (error instanceof StripeWebhookVerificationError) {
      console.error(`Webhook verification failed: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

export function runPaymentsStripeWebhookVerifyEffect(
  options: PaymentsStripeWebhookVerifyOptions = {}
): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runPaymentsStripeWebhookVerifyImpl(options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsStripeWebhookVerifyEffect} for Effect callers. */
export async function runPaymentsStripeWebhookVerify(
  options: PaymentsStripeWebhookVerifyOptions = {}
): Promise<number> {
  return Effect.runPromise(runPaymentsStripeWebhookVerifyEffect(options));
}

async function runPaymentsStripeWebhookListenImpl(): Promise<number> {
  console.log(`Forward Stripe webhooks with the Stripe CLI, then verify/process locally:

  stripe listen --forward-to http://127.0.0.1:8080/webhooks/stripe
  clawql payments stripe webhook verify --payload ./event.json --signature "$STRIPE_SIGNATURE" --process

Store the webhook signing secret via:
  clawql payments stripe setup --webhook-secret whsec_...`);
  return 0;
}

export function runPaymentsStripeWebhookListenEffect(): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runPaymentsStripeWebhookListenImpl(),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsStripeWebhookListenEffect} for Effect callers. */
export async function runPaymentsStripeWebhookListen(): Promise<number> {
  return Effect.runPromise(runPaymentsStripeWebhookListenEffect());
}

export type PaymentsStripeMeterReportOptions = {
  value?: number;
  customer?: string;
  eventName?: string;
  identifier?: string;
  tenantId?: string;
  correlationId?: string;
  json?: boolean;
  env?: NodeJS.ProcessEnv;
};

async function runPaymentsStripeMeterReportImpl(
  options: PaymentsStripeMeterReportOptions = {}
): Promise<number> {
  const env = options.env ?? process.env;
  if (!isStripeConfigured(env)) {
    console.error("STRIPE_SECRET_KEY is required for live Stripe API calls");
    return 1;
  }

  const config = await loadPaymentsConfig(env);
  const customerId =
    options.customer?.trim() || config.stripe.customerId?.trim() || env.STRIPE_CUSTOMER_ID?.trim();
  const eventName =
    options.eventName?.trim() ||
    config.stripe.meterEventName?.trim() ||
    env.STRIPE_METER_EVENT_NAME?.trim();

  if (!customerId || !eventName) {
    console.error(
      "Usage: clawql payments stripe meter report --value 1 --customer cus_xxx --event-name clawql_inference_calls"
    );
    return 1;
  }

  const value = options.value ?? 1;
  const tenantId = options.tenantId?.trim() || config.tenantId?.trim() || "default";

  const result = await reportMeteredUsage({
    eventName,
    stripeCustomerId: customerId,
    value,
    identifier: options.identifier,
    env,
  });

  await appendPaymentWormEntry(
    buildStripeMeterReportedEntry({
      tenantId,
      value,
      eventName,
      stripeCustomerId: customerId,
      correlationId: options.correlationId,
    })
  );

  if (options.json) {
    console.log(JSON.stringify({ tenantId, ...result, eventName, customerId }, null, 2));
    return 0;
  }

  console.log(
    `Reported Stripe meter ${eventName} +${value} for ${customerId} (id=${result.id}, tenant=${tenantId})`
  );
  return 0;
}

export function runPaymentsStripeMeterReportEffect(
  options: PaymentsStripeMeterReportOptions = {}
): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runPaymentsStripeMeterReportImpl(options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsStripeMeterReportEffect} for Effect callers. */
export async function runPaymentsStripeMeterReport(
  options: PaymentsStripeMeterReportOptions = {}
): Promise<number> {
  return Effect.runPromise(runPaymentsStripeMeterReportEffect(options));
}

export type PaymentsStripeCatalogEnsureOptions = {
  dryRun?: boolean;
  includeTopUps?: boolean;
  includeMeter?: boolean;
  json?: boolean;
  env?: NodeJS.ProcessEnv;
};

async function runPaymentsStripeCatalogEnsureImpl(
  options: PaymentsStripeCatalogEnsureOptions = {}
): Promise<number> {
  const env = options.env ?? process.env;
  const dryRun = options.dryRun === true;
  if (!dryRun && !isStripeConfigured(env)) {
    console.error(
      "STRIPE_SECRET_KEY is required for live catalog ensure (or pass --dry-run to preview)"
    );
    return 1;
  }

  const { ensureStripeCatalog } = await import("../stripe/stripe-catalog-service.js");
  const result = await ensureStripeCatalog(
    {
      dryRun,
      includeTopUps: options.includeTopUps,
      includeMeter: options.includeMeter,
    },
    env
  );

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }

  console.log(
    dryRun
      ? "Stripe catalog dry-run (no API calls) — planned CPC Products / Prices / Meter:"
      : "Stripe catalog ensure complete:"
  );
  for (const p of result.plans) {
    console.log(
      `  plan ${p.planId}: ${p.status}${p.priceId ? ` price=${p.priceId}` : ""}${p.productId ? ` product=${p.productId}` : ""} → ${p.envVar}`
    );
  }
  for (const t of result.topUps) {
    console.log(
      `  top-up ${t.label}: ${t.status}${t.priceId ? ` price=${t.priceId}` : ""} → ${t.envVar}`
    );
  }
  console.log(
    `  meter ${result.meter.eventName}: ${result.meter.status}${result.meter.meterId ? ` meter=${result.meter.meterId}` : ""}${result.meter.meteredPriceId ? ` price=${result.meter.meteredPriceId}` : ""}`
  );
  if (result.envExports.length) {
    console.log("\nEnv exports:");
    for (const line of result.envExports) console.log(`  ${line}`);
  }
  return 0;
}

export function runPaymentsStripeCatalogEnsureEffect(
  options: PaymentsStripeCatalogEnsureOptions = {}
): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runPaymentsStripeCatalogEnsureImpl(options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsStripeCatalogEnsureEffect} for Effect callers. */
export async function runPaymentsStripeCatalogEnsure(
  options: PaymentsStripeCatalogEnsureOptions = {}
): Promise<number> {
  return Effect.runPromise(runPaymentsStripeCatalogEnsureEffect(options));
}

export type PaymentsStripeCatalogValidateOptions = {
  json?: boolean;
  env?: NodeJS.ProcessEnv;
};

async function runPaymentsStripeCatalogValidateImpl(
  options: PaymentsStripeCatalogValidateOptions = {}
): Promise<number> {
  const env = options.env ?? process.env;
  const { validateStripeCatalogEnv } = await import("../stripe/stripe-catalog-service.js");
  const result = validateStripeCatalogEnv(env);
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }
  console.log(
    result.ok ? "Stripe catalog env: OK (subscription rail)" : "Stripe catalog env: INCOMPLETE"
  );
  for (const c of result.checks) {
    console.log(`  ${c.ok ? "✓" : "✗"} ${c.name}: ${c.detail}`);
  }
  if (!result.ok) {
    console.log(
      "\nFix: set STRIPE_SECRET_KEY then run:\n  clawql payments stripe catalog ensure\nOr preview with --dry-run first."
    );
  }
  return result.ok ? 0 : 1;
}

export function runPaymentsStripeCatalogValidateEffect(
  options: PaymentsStripeCatalogValidateOptions = {}
): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runPaymentsStripeCatalogValidateImpl(options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsStripeCatalogValidateEffect} for Effect callers. */
export async function runPaymentsStripeCatalogValidate(
  options: PaymentsStripeCatalogValidateOptions = {}
): Promise<number> {
  return Effect.runPromise(runPaymentsStripeCatalogValidateEffect(options));
}

export type PaymentsStripeCheckoutCreateOptions = {
  plan?: string;
  orgName?: string;
  email?: string;
  successUrl?: string;
  cancelUrl?: string;
  billingMode?: string;
  json?: boolean;
  env?: NodeJS.ProcessEnv;
};

async function runPaymentsStripeCheckoutCreateImpl(
  options: PaymentsStripeCheckoutCreateOptions = {}
): Promise<number> {
  if (options.plan !== "pro" && options.plan !== "team") {
    console.error(
      "Usage: clawql payments stripe checkout create --plan pro|team --org-name NAME --email user@acme.com --success-url URL --cancel-url URL"
    );
    return 1;
  }
  if (!options.orgName?.trim() || !options.email?.trim()) {
    console.error(
      "Usage: clawql payments stripe checkout create --plan pro|team --org-name NAME --email user@acme.com --success-url URL --cancel-url URL"
    );
    return 1;
  }
  if (!options.successUrl?.trim() || !options.cancelUrl?.trim()) {
    console.error("--success-url and --cancel-url are required");
    return 1;
  }
  const billingMode =
    options.billingMode === "hybrid" || options.billingMode === "stripe_checkout"
      ? options.billingMode
      : options.billingMode
        ? null
        : "stripe_checkout";
  if (billingMode === null) {
    console.error("--billing-mode must be stripe_checkout or hybrid");
    return 1;
  }

  const env = options.env ?? process.env;
  if (!isStripeConfigured(env)) {
    console.error("STRIPE_SECRET_KEY is required for live Stripe API calls");
    return 1;
  }

  try {
    const { createStripeCheckoutSession } = await import("../stripe/checkout-session.js");
    const session = await createStripeCheckoutSession({
      plan: options.plan,
      orgName: options.orgName,
      ownerEmail: options.email,
      successUrl: options.successUrl,
      cancelUrl: options.cancelUrl,
      billingMode,
      env,
    });

    if (options.json) {
      console.log(JSON.stringify(session, null, 2));
      return 0;
    }

    console.log(`Created Checkout Session ${session.id} (${session.plan} · ${session.priceId})`);
    console.log(session.url);
    return 0;
  } catch (error) {
    if (error instanceof StripeNotConfiguredError) {
      console.error(error.message);
      return 1;
    }
    throw error;
  }
}

export function runPaymentsStripeCheckoutCreateEffect(
  options: PaymentsStripeCheckoutCreateOptions = {}
): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runPaymentsStripeCheckoutCreateImpl(options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsStripeCheckoutCreateEffect} for Effect callers. */
export async function runPaymentsStripeCheckoutCreate(
  options: PaymentsStripeCheckoutCreateOptions = {}
): Promise<number> {
  return Effect.runPromise(runPaymentsStripeCheckoutCreateEffect(options));
}

export type PaymentsStripeWebhookListOptions = {
  json?: boolean;
  env?: NodeJS.ProcessEnv;
};

export function runPaymentsStripeWebhookListEffect(
  options: PaymentsStripeWebhookListOptions = {}
): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: async () => {
      const env = options.env ?? process.env;
      const failedEventIds = await listFailedStripeWebhookEvents(env);
      if (options.json) {
        console.log(JSON.stringify({ count: failedEventIds.length, failedEventIds }, null, 2));
        return 0;
      }
      if (failedEventIds.length === 0) {
        console.log("No failed Stripe webhook events in backlog.");
        return 0;
      }
      console.log(`Failed Stripe webhook events (${failedEventIds.length}):`);
      for (const id of failedEventIds) {
        console.log(`  - ${id}`);
      }
      return 0;
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsStripeWebhookListEffect} for Effect callers. */
export async function runPaymentsStripeWebhookList(
  options: PaymentsStripeWebhookListOptions = {}
): Promise<number> {
  return Effect.runPromise(runPaymentsStripeWebhookListEffect(options));
}

export type PaymentsStripeWebhookRetryOptions = {
  eventId?: string;
  payloadPath?: string;
  operator?: string;
  tenantId?: string;
  json?: boolean;
  env?: NodeJS.ProcessEnv;
};

export function runPaymentsStripeWebhookRetryEffect(
  options: PaymentsStripeWebhookRetryOptions = {}
): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: async () => {
      const env = options.env ?? process.env;
      const eventId = options.eventId?.trim() ?? "";
      if (!eventId) {
        console.error(
          "Usage: ontologiql payments stripe webhook retry <eventId> [--payload FILE] [--principal operator:name] [--tenant-id ID]"
        );
        return 1;
      }
      const operator = options.operator?.trim() || process.env.USER?.trim() || "operator:cli";
      let event: Stripe.Event | undefined;
      if (options.payloadPath?.trim()) {
        const raw = await readFile(options.payloadPath.trim(), "utf8");
        event = JSON.parse(raw) as Stripe.Event;
      }
      const result = await Effect.runPromise(
        retryFailedStripeWebhookEventEffect({
          eventId,
          operator,
          event,
          tenantId: options.tenantId,
          env,
        })
      );
      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
        return 0;
      }
      console.log(
        `Retried Stripe webhook ${result.eventId} (${result.eventType}) handled=${result.handled} remainingBacklog=${result.remainingBacklog} audited=${result.auditWritten}`
      );
      return 0;
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsStripeWebhookRetryEffect} for Effect callers. */
export async function runPaymentsStripeWebhookRetry(
  options: PaymentsStripeWebhookRetryOptions = {}
): Promise<number> {
  return Effect.runPromise(runPaymentsStripeWebhookRetryEffect(options));
}

export type PaymentsStripeWebhookDismissOptions = {
  eventId?: string;
  reason?: string;
  operator?: string;
  tenantId?: string;
  json?: boolean;
  env?: NodeJS.ProcessEnv;
};

export function runPaymentsStripeWebhookDismissEffect(
  options: PaymentsStripeWebhookDismissOptions = {}
): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: async () => {
      const env = options.env ?? process.env;
      const eventId = options.eventId?.trim() ?? "";
      const reason = options.reason?.trim() ?? "";
      if (!eventId || !reason) {
        console.error(
          'Usage: ontologiql payments stripe webhook dismiss <eventId> --reason "..." [--principal operator:name] [--tenant-id ID]'
        );
        return 1;
      }
      const operator = options.operator?.trim() || process.env.USER?.trim() || "operator:cli";
      const result = await Effect.runPromise(
        dismissFailedStripeWebhookEventEffect({
          eventId,
          operator,
          reason,
          tenantId: options.tenantId,
          env,
        })
      );
      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
        return result.dismissed ? 0 : 1;
      }
      if (!result.dismissed) {
        console.error(`Stripe webhook ${result.eventId} was not in failedEventIds backlog.`);
        return 1;
      }
      console.log(
        `Dismissed Stripe webhook ${result.eventId} remainingBacklog=${result.remainingBacklog} audited=${result.auditWritten}`
      );
      return 0;
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsStripeWebhookDismissEffect} for Effect callers. */
export async function runPaymentsStripeWebhookDismiss(
  options: PaymentsStripeWebhookDismissOptions = {}
): Promise<number> {
  return Effect.runPromise(runPaymentsStripeWebhookDismissEffect(options));
}
