/**
 * Internal HTTP surface for Customer Provisioning Core.
 * Mount with {@link attachProvisioningRoutes} so Cloudflare gateway (or ops)
 * can POST into the same `provisionOrg` Effect used by CLI / Stripe webhook.
 *
 * Auth: `Authorization: Bearer <CLAWQL_CPC_PROVISION_TOKEN>`.
 * If the token env is unset, routes respond 503 (disabled).
 *
 * Self-serve Checkout Session creation is separate: `POST {base}/checkout/session`
 * is public (no CPC bearer) when `CLAWQL_SELF_SERVE_CHECKOUT=1`; otherwise 503.
 */

import { timingSafeEqual } from "node:crypto";
import type { Express, Request, Response, NextFunction } from "express";
import { Effect } from "effect";
import {
  assertEmailNotDisposableEffect,
  canonicalAbuseEmailKey,
  consumeAbuseWindowEffect,
  EmailAbuseError,
} from "clawql-auth";
import { name, UserId } from "clawql-gdp";
import { runPaymentsEffect } from "../runtime/payments-effect-runtime.js";
import { isClawqlPlanId } from "../plans/tiers.js";
import { customerMayChoosePlan } from "../plans/stripe-prices.js";
import { provisionOrgInputFromCheckoutSession } from "./checkout-handoff.js";
import {
  checkoutIdentityLayer,
  resolveCheckoutSessionIdentityEffect,
  resolveExistingSessionIdentityEffect,
  supabaseSelfServeCheckoutEnabledEffect,
} from "./checkout-identity.js";
import {
  listBillingAdminCheckoutOrgsWithStripeCustomer,
  orgHasActiveStripeSubscription,
  resolveSignedInCheckoutOrg,
} from "./checkout-repayment-org.js";
import { StripeBillingService } from "../stripe/stripe-billing-service.js";
import {
  AccountDeletionIncompleteError,
  AccountDeletionService,
} from "./account-deletion-service.js";
import { ProvisionOrgService } from "./provision-org-service.js";
import { ReportUsageService } from "./report-usage.js";
import {
  StoreIapVerifyError,
  StoreIapVerifyService,
  type StoreIapVerifyInput,
} from "./store-iap-verify.js";
import type { StoreIapPlatform } from "./store-iap-catalog.js";
import type { ProvisionOrgInput, ReportUsageToStripeInput } from "./types.js";
import type { OrgBillingMode, OrgCreatedVia } from "../credits/org.js";
import { verifiedCheckoutSessionUserEffect } from "../proofs/verified-checkout-session-user.js";
import {
  createCheckoutSessionWithVerifiedUserEffect,
  createStripeCheckoutSession,
  type CheckoutBillingMode,
  type CheckoutSessionPlan,
} from "../stripe/checkout-session.js";
import { StripeNotConfiguredError } from "../stripe/errors.js";

export type AttachProvisioningRoutesOptions = {
  /** Mount prefix (default `/payments`). */
  basePath?: string;
  env?: NodeJS.ProcessEnv;
};

function bearerToken(req: Request): string | undefined {
  const h = req.headers.authorization;
  if (!h) return undefined;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m?.[1]?.trim();
}

function timingSafeTokenEqual(presented: string, expected: string): boolean {
  try {
    const a = Buffer.from(presented);
    const b = Buffer.from(expected);
    if (a.length !== b.length || a.length === 0) return false;
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function requireProvisionToken(
  env: NodeJS.ProcessEnv
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    const expected = env.CLAWQL_CPC_PROVISION_TOKEN?.trim();
    if (!expected) {
      res.status(503).json({
        error: "CPC provision HTTP disabled — set CLAWQL_CPC_PROVISION_TOKEN",
      });
      return;
    }
    const presented = bearerToken(req);
    // Audit 6.08: timing-safe compare.
    if (!presented || !timingSafeTokenEqual(presented, expected)) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    next();
  };
}

function isBillingMode(v: unknown): v is OrgBillingMode {
  return (
    v === "stripe_checkout" ||
    v === "stripe_invoice" ||
    v === "hybrid" ||
    v === "credits_only" ||
    v === "store_iap" ||
    v === "dual"
  );
}

function isCreatedVia(v: unknown): v is OrgCreatedVia {
  return v === "self_serve" || v === "enterprise_sales";
}

function isSelfServeCheckoutEnabled(env: NodeJS.ProcessEnv): boolean {
  const v = env.CLAWQL_SELF_SERVE_CHECKOUT?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function parsePositiveLimit(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Derive client IP only from the operator-configured `CLAWQL_CLIENT_IP_SOURCE`
 * (same contract as managed console rate-limit: never trust spoofed headers by default).
 */
function trustedClientIpFromExpressReq(req: Request, env: NodeJS.ProcessEnv): string | null {
  const source = env.CLAWQL_CLIENT_IP_SOURCE?.trim().toLowerCase() ?? "none";
  if (!source || source === "none") return null;
  if (source === "cloudflare") {
    const cf = req.header("cf-connecting-ip")?.trim();
    return cf ? cf.slice(0, 128) : null;
  }
  if (source === "vercel") {
    const v = req.header("x-vercel-forwarded-for")?.split(",")[0]?.trim();
    return v ? v.slice(0, 128) : null;
  }
  if (source === "real-ip") {
    const r = req.header("x-real-ip")?.trim();
    return r ? r.slice(0, 128) : null;
  }
  const xffMatch = /^xff:(\d+)$/.exec(source);
  if (xffMatch) {
    const trustedCount = Number.parseInt(xffMatch[1]!, 10);
    const xff = req.header("x-forwarded-for");
    if (!xff || !Number.isFinite(trustedCount) || trustedCount < 1) return null;
    const hops = xff
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean);
    if (hops.length < trustedCount) return null;
    return hops[hops.length - trustedCount]!.slice(0, 128);
  }
  return null;
}

function enforceCheckoutSignupAbuseGuard(
  req: Request,
  ownerEmail: string,
  env: NodeJS.ProcessEnv
): Effect.Effect<void, EmailAbuseError> {
  return Effect.gen(function* () {
    yield* assertEmailNotDisposableEffect(ownerEmail, env);
    const windowMs = parsePositiveLimit(env.CLAWQL_SIGNUP_RATE_LIMIT_WINDOW_MS, 60 * 60_000);
    const ip = trustedClientIpFromExpressReq(req, env);
    if (ip) {
      const ipLimit = parsePositiveLimit(env.CLAWQL_SIGNUP_MAX_PER_IP_PER_HOUR, 15);
      yield* consumeAbuseWindowEffect({
        scope: "signup",
        key: `ip:${ip}`,
        limit: ipLimit,
        windowMs,
        env,
      });
    }
    const baseEmail = canonicalAbuseEmailKey(ownerEmail);
    if (baseEmail) {
      const emailLimit = parsePositiveLimit(env.CLAWQL_SIGNUP_MAX_PER_EMAIL_PER_HOUR, 5);
      yield* consumeAbuseWindowEffect({
        scope: "signup",
        key: `email:${baseEmail}`,
        limit: emailLimit,
        windowMs,
        env,
      });
    }
  });
}

function parseCheckoutSessionBody(
  body: unknown,
  env: NodeJS.ProcessEnv = process.env
):
  | {
      plan: CheckoutSessionPlan;
      orgName: string;
      ownerEmail: string;
      successUrl: string;
      cancelUrl: string;
      billingReturnUrl: string;
      billingMode?: CheckoutBillingMode;
      existingOrgId?: string;
      newCompany?: boolean;
    }
  | { error: string } {
  if (!body || typeof body !== "object") return { error: "JSON body required" };
  const b = body as Record<string, unknown>;
  const plan = typeof b.plan === "string" ? b.plan.trim() : "";
  if (!plan || !isClawqlPlanId(plan, env) || !customerMayChoosePlan(plan, env)) {
    return { error: "plan must be a customer-checkout plan from the price file" };
  }
  const orgName = typeof b.orgName === "string" ? b.orgName.trim() : "";
  const ownerEmail = typeof b.ownerEmail === "string" ? b.ownerEmail.trim().toLowerCase() : "";
  const successUrl = typeof b.successUrl === "string" ? b.successUrl.trim() : "";
  const cancelUrl = typeof b.cancelUrl === "string" ? b.cancelUrl.trim() : "";
  const billingReturnUrl =
    typeof b.billingReturnUrl === "string" && b.billingReturnUrl.trim()
      ? b.billingReturnUrl.trim()
      : cancelUrl;
  if (!orgName) return { error: "orgName is required" };
  if (!ownerEmail) return { error: "ownerEmail is required" };
  if (!successUrl) return { error: "successUrl is required" };
  if (!cancelUrl) return { error: "cancelUrl is required" };
  let billingMode: CheckoutBillingMode | undefined;
  if (b.billingMode !== undefined) {
    if (b.billingMode !== "stripe_checkout" && b.billingMode !== "hybrid") {
      return { error: "billingMode must be stripe_checkout|hybrid" };
    }
    billingMode = b.billingMode;
  }
  const existingOrgId =
    typeof b.existingOrgId === "string" && b.existingOrgId.trim()
      ? b.existingOrgId.trim().toLowerCase()
      : undefined;
  const newCompany = b.newCompany === true;
  if (newCompany && existingOrgId) {
    return {
      error: 'Choose either an existing organization or "new company", not both.',
    };
  }
  // Intentionally ignore any client-supplied supabaseUserId / clawqlUserId.
  return {
    plan,
    orgName,
    ownerEmail,
    successUrl,
    cancelUrl,
    billingReturnUrl,
    billingMode,
    existingOrgId,
    newCompany: newCompany || undefined,
  };
}

function parseProvisionBody(body: unknown): ProvisionOrgInput | { error: string } {
  if (!body || typeof body !== "object") return { error: "JSON body required" };
  const b = body as Record<string, unknown>;
  const orgName = typeof b.orgName === "string" ? b.orgName : "";
  const ownerEmail = typeof b.ownerEmail === "string" ? b.ownerEmail : "";
  const planId = typeof b.planId === "string" ? b.planId : "";
  if (!orgName.trim()) return { error: "orgName is required" };
  if (!ownerEmail.trim()) return { error: "ownerEmail is required" };
  if (!isClawqlPlanId(planId)) return { error: "planId must be a plan in the price file" };
  if (!isCreatedVia(b.createdVia)) {
    return { error: "createdVia must be self_serve|enterprise_sales" };
  }
  if (!isBillingMode(b.billingMode)) {
    return {
      error:
        "billingMode must be stripe_checkout|stripe_invoice|hybrid|credits_only|store_iap|dual",
    };
  }
  const additional =
    Array.isArray(b.additionalMemberEmails) &&
    b.additionalMemberEmails.every((e) => typeof e === "string")
      ? (b.additionalMemberEmails as string[])
      : undefined;
  const domains =
    Array.isArray(b.allowedEmailDomains) &&
    b.allowedEmailDomains.every((e) => typeof e === "string")
      ? (b.allowedEmailDomains as string[])
      : undefined;

  return {
    orgName,
    ownerEmail,
    planId,
    createdVia: b.createdVia,
    billingMode: b.billingMode,
    orgId: typeof b.orgId === "string" ? b.orgId : undefined,
    ownerMemberTenantId:
      typeof b.ownerMemberTenantId === "string" ? b.ownerMemberTenantId : undefined,
    stripeCustomerId: typeof b.stripeCustomerId === "string" ? b.stripeCustomerId : undefined,
    stripeSubscriptionId:
      typeof b.stripeSubscriptionId === "string" ? b.stripeSubscriptionId : undefined,
    additionalMemberEmails: additional,
    allowedEmailDomains: domains,
    seatLimit: typeof b.seatLimit === "number" ? b.seatLimit : undefined,
    correlationId: typeof b.correlationId === "string" ? b.correlationId : undefined,
    skipApiKey: b.skipApiKey === true,
  };
}

/**
 * Attach CPC provision + usage-report routes.
 * Does not install a global JSON body parser — caller should `express.json()`.
 */
export function attachProvisioningRoutes(
  app: Express,
  options: AttachProvisioningRoutesOptions = {}
): void {
  const env = options.env ?? process.env;
  const base = (options.basePath ?? "/payments").replace(/\/$/, "") || "/payments";
  const auth = requireProvisionToken(env);

  // Public self-serve Checkout (no CPC bearer). Gated by CLAWQL_SELF_SERVE_CHECKOUT=1.
  const checkoutCors = (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    next();
  };
  app.options(`${base}/checkout/session`, checkoutCors, (_req, res) => {
    res.status(204).end();
  });
  app.options(`${base}/checkout/options`, checkoutCors, (_req, res) => {
    res.status(204).end();
  });
  app.get(`${base}/checkout/options`, checkoutCors, (req, res) => {
    void (async () => {
      if (!isSelfServeCheckoutEnabled(env)) {
        res.status(503).json({
          error: "Self-serve Checkout disabled — set CLAWQL_SELF_SERVE_CHECKOUT=1",
        });
        return;
      }
      const supabaseOn = Effect.runSync(supabaseSelfServeCheckoutEnabledEffect(env));
      if (!supabaseOn) {
        res.status(503).json({
          error: "Signed-in checkout org choice requires Supabase sign-in.",
        });
        return;
      }
      const token = bearerToken(req);
      if (!token) {
        res.status(401).json({
          error: "Authorization Bearer token required (Supabase access token)",
        });
        return;
      }
      try {
        const identity = await Effect.runPromise(
          resolveCheckoutSessionIdentityEffect(token, env, "").pipe(
            Effect.provide(checkoutIdentityLayer(env))
          )
        );
        const orgs = await listBillingAdminCheckoutOrgsWithStripeCustomer(
          identity.user.userId,
          env
        );
        res.status(200).json({
          orgs,
          newCompanyLabel: "new company",
          message:
            orgs.length > 0
              ? "Choose an Ontologiql organization or start a new company."
              : "No existing Stripe customer — checkout will start a new company.",
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.status(500).json({ error: message });
      }
    })();
  });
  app.post(`${base}/checkout/session`, checkoutCors, (req, res) => {
    void (async () => {
      if (!isSelfServeCheckoutEnabled(env)) {
        res.status(503).json({
          error: "Self-serve Checkout disabled — set CLAWQL_SELF_SERVE_CHECKOUT=1",
        });
        return;
      }
      const parsed = parseCheckoutSessionBody(req.body, env);
      if ("error" in parsed) {
        res.status(400).json({ error: parsed.error });
        return;
      }
      const abuseFailure = await Effect.runPromise(
        enforceCheckoutSignupAbuseGuard(req, parsed.ownerEmail, env).pipe(
          Effect.match({
            onFailure: (e) => e,
            onSuccess: () => null,
          })
        )
      );
      if (abuseFailure) {
        if (abuseFailure.code === "signup_rate_limited") {
          if (abuseFailure.retryAfterSec) {
            res.setHeader("Retry-After", String(abuseFailure.retryAfterSec));
          }
          res.status(429).json({
            error: abuseFailure.reason,
            code: "rate_limited",
            retryAfterSec: abuseFailure.retryAfterSec,
          });
          return;
        }
        res.status(400).json({ error: abuseFailure.reason, code: abuseFailure.code });
        return;
      }
      try {
        // Never trust client-supplied supabaseUserId — bind only via verified JWT + gdp-ts proof.
        // parseCheckoutSessionBody already drops those client fields.
        const checkout = parsed;
        const supabaseOn = Effect.runSync(supabaseSelfServeCheckoutEnabledEffect(env));
        let session;
        if (supabaseOn) {
          const token = bearerToken(req);
          if (!token) {
            res.status(401).json({
              error: "Authorization Bearer token required (Supabase access token)",
            });
            return;
          }
          const identity = await Effect.runPromise(
            resolveCheckoutSessionIdentityEffect(token, env, parsed.ownerEmail).pipe(
              Effect.provide(checkoutIdentityLayer(env))
            )
          );
          const resolved = await resolveSignedInCheckoutOrg({
            userId: identity.user.userId,
            existingOrgId: parsed.existingOrgId,
            newCompany: parsed.newCompany,
            env,
          });
          if (resolved.kind === "needs_choice") {
            res.status(409).json({
              needsOrgChoice: true,
              orgs: resolved.orgs,
              newCompanyLabel: "new company",
              message: "Choose an Ontologiql organization or start a new company.",
            });
            return;
          }
          if (resolved.kind === "invalid") {
            res.status(400).json({ error: resolved.message });
            return;
          }
          if (resolved.kind === "existing" && orgHasActiveStripeSubscription(resolved.org)) {
            const customerId = resolved.org.stripeCustomerId?.trim();
            if (!customerId) {
              res.status(400).json({ error: "That organization has no Stripe customer." });
              return;
            }
            session = await runPaymentsEffect(
              Effect.gen(function* () {
                const billing = yield* StripeBillingService;
                const portal = yield* billing.createPortalSession({
                  customerId,
                  returnUrl: checkout.billingReturnUrl,
                  env,
                });
                return {
                  kind: "billing_portal" as const,
                  url: portal.url,
                };
              }),
              env
            );
          } else {
            const existingOrgId = resolved.kind === "existing" ? resolved.org.orgId : undefined;
            session = await runPaymentsEffect(
              Effect.gen(function* () {
                return yield* name(UserId(identity.claims.sub), (namedUser) =>
                  Effect.gen(function* () {
                    const proof = yield* verifiedCheckoutSessionUserEffect(namedUser, {
                      sub: identity.claims.sub,
                    });
                    if (!proof) {
                      return yield* Effect.fail(
                        new Error("VerifiedCheckoutSessionUser proof failed")
                      );
                    }
                    return yield* createCheckoutSessionWithVerifiedUserEffect(namedUser, proof, {
                      ...checkout,
                      clawqlUserId: identity.user.userId,
                      existingOrgId,
                      env,
                    });
                  })
                );
              }),
              env
            );
          }
        } else {
          session = await createStripeCheckoutSession({ ...checkout, env });
        }
        res.status(201).json(session);
      } catch (err) {
        if (err instanceof StripeNotConfiguredError) {
          res.status(503).json({ error: err.message });
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        // Effect FiberFailure often embeds StripeNotConfigured in the name/message.
        if (/StripeNotConfigured/i.test(message) || /StripeNotConfigured/i.test(String(err))) {
          res.status(503).json({ error: message });
          return;
        }
        res.status(500).json({ error: message });
      }
    })();
  });

  app.post(`${base}/provision-org`, auth, (req, res) => {
    void (async () => {
      const parsed = parseProvisionBody(req.body);
      if ("error" in parsed) {
        res.status(400).json({ error: parsed.error });
        return;
      }
      try {
        const result = await runPaymentsEffect(
          Effect.gen(function* () {
            const svc = yield* ProvisionOrgService;
            return yield* svc.provisionOrg({ ...parsed, env });
          }),
          env
        );
        res.status(201).json(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.status(500).json({ error: message });
      }
    })();
  });

  app.post(`${base}/provision-org-from-checkout`, auth, (req, res) => {
    void (async () => {
      const body = req.body;
      const session =
        body && typeof body === "object" && "session" in body
          ? (body as { session: unknown }).session
          : body;
      if (!session || typeof session !== "object") {
        res.status(400).json({ error: "Checkout Session object required" });
        return;
      }
      const handoff = provisionOrgInputFromCheckoutSession(
        session as Parameters<typeof provisionOrgInputFromCheckoutSession>[0],
        {
          correlationId:
            typeof (body as { correlationId?: string })?.correlationId === "string"
              ? (body as { correlationId: string }).correlationId
              : undefined,
          env,
        }
      );
      if (!handoff.ok) {
        res.status(422).json({ error: handoff.reason, provisioned: false });
        return;
      }
      try {
        const result = await runPaymentsEffect(
          Effect.gen(function* () {
            const svc = yield* ProvisionOrgService;
            return yield* svc.provisionOrg({ ...handoff.input, env });
          }),
          env
        );
        res.status(201).json(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.status(500).json({ error: message });
      }
    })();
  });

  app.options(`${base}/account/delete`, checkoutCors, (_req, res) => {
    res.status(204).end();
  });
  app.options(`${base}/account/delete/resume`, checkoutCors, (_req, res) => {
    res.status(204).end();
  });
  app.post(`${base}/account/delete`, checkoutCors, (req, res) => {
    void (async () => {
      const supabaseOn = Effect.runSync(supabaseSelfServeCheckoutEnabledEffect(env));
      if (!supabaseOn) {
        res.status(503).json({ error: "Account deletion requires Supabase Auth" });
        return;
      }
      const token = bearerToken(req);
      if (!token) {
        res.status(401).json({
          error: "Authorization Bearer token required (Supabase access token)",
        });
        return;
      }
      try {
        const identity = await Effect.runPromise(
          resolveExistingSessionIdentityEffect(token, env).pipe(
            Effect.provide(checkoutIdentityLayer(env))
          )
        );
        const result = await runPaymentsEffect(
          Effect.gen(function* () {
            const svc = yield* AccountDeletionService;
            return yield* svc.deleteAccount({
              clawqlUserId: identity.user.userId,
              env,
            });
          }),
          env
        );
        res.status(200).json({ ok: true, ...result });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (/reauthentication required/i.test(message)) {
          res.status(403).json({ error: message, reauthenticationRequired: true });
          return;
        }
        if (err instanceof AccountDeletionIncompleteError) {
          res.status(500).json({
            ok: false,
            resumable: true,
            error: err.reason,
            jobId: err.job.jobId,
            status: err.job.status,
            steps: err.job.steps,
          });
          return;
        }
        if (/unknown ClawQL user|anonymous-role|JWT/i.test(message)) {
          res.status(401).json({ error: message });
          return;
        }
        res.status(500).json({ error: message });
      }
    })();
  });
  app.post(`${base}/account/delete/resume`, checkoutCors, (req, res) => {
    void (async () => {
      const body = (req.body ?? {}) as { jobId?: unknown };
      const jobId = typeof body.jobId === "string" ? body.jobId.trim() : "";
      if (!jobId) {
        res.status(400).json({ error: "jobId is required" });
        return;
      }
      try {
        const result = await runPaymentsEffect(
          Effect.gen(function* () {
            const svc = yield* AccountDeletionService;
            return yield* svc.resumeDeletion(jobId);
          }),
          env
        );
        res.status(200).json({ ok: true, ...result });
      } catch (err) {
        if (err instanceof AccountDeletionIncompleteError) {
          res.status(500).json({
            ok: false,
            resumable: true,
            error: err.reason,
            jobId: err.job.jobId,
            status: err.job.status,
            steps: err.job.steps,
          });
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        if (/unknown deletion job|invalid deletion job/i.test(message)) {
          res.status(404).json({ error: message });
          return;
        }
        res.status(500).json({ error: message });
      }
    })();
  });

  app.post(`${base}/report-usage`, auth, (req, res) => {
    void (async () => {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const orgId = typeof b.orgId === "string" ? b.orgId.trim() : "";
      if (!orgId) {
        res.status(400).json({ error: "orgId is required" });
        return;
      }
      const input: ReportUsageToStripeInput = {
        orgId,
        month: typeof b.month === "string" ? b.month : undefined,
        overageUnits: typeof b.overageUnits === "number" ? b.overageUnits : undefined,
        correlationId: typeof b.correlationId === "string" ? b.correlationId : undefined,
        env,
      };
      try {
        const result = await runPaymentsEffect(
          Effect.gen(function* () {
            const svc = yield* ReportUsageService;
            return yield* svc.reportUsageToStripe(input);
          }),
          env
        );
        res.status(200).json(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.status(500).json({ error: message });
      }
    })();
  });

  // Store IAP verify + entitlements (PhoneApprove). Fixture tokens when
  // CLAWQL_STORE_IAP_FIXTURE=1 or purchaseToken starts with fixture_iap_.
  app.post(`${base}/store/verify`, auth, (req, res) => {
    void (async () => {
      const parsed = parseStoreVerifyBody(req.body);
      if ("error" in parsed) {
        res.status(400).json({ error: parsed.error });
        return;
      }
      try {
        const result = await runPaymentsEffect(
          Effect.gen(function* () {
            const svc = yield* StoreIapVerifyService;
            return yield* svc.verify({ ...parsed, env });
          }),
          env
        );
        res.status(200).json(result);
      } catch (err) {
        if (err instanceof StoreIapVerifyError) {
          const status =
            err.code === "not_configured"
              ? 503
              : err.code === "org_missing"
                ? 404
                : err.code === "unknown_product" ||
                    err.code === "invalid_body" ||
                    err.code === "invalid_token"
                  ? 400
                  : 500;
          res.status(status).json({ error: err.reason, code: err.code });
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        if (/store_iap_not_configured|StoreIapVerifyError/i.test(message)) {
          res.status(503).json({ error: message });
          return;
        }
        res.status(500).json({ error: message });
      }
    })();
  });

  app.get(`${base}/billing/entitlements`, auth, (req, res) => {
    void (async () => {
      const orgId = typeof req.query.orgId === "string" ? req.query.orgId.trim() : "";
      if (!orgId) {
        res.status(400).json({ error: "orgId query param is required" });
        return;
      }
      try {
        const entitlements = await runPaymentsEffect(
          Effect.gen(function* () {
            const svc = yield* StoreIapVerifyService;
            return yield* svc.entitlements(orgId);
          }),
          env
        );
        if (!entitlements) {
          res.status(404).json({ error: "org not found" });
          return;
        }
        res.status(200).json({ entitlements });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.status(500).json({ error: message });
      }
    })();
  });
}

function isStorePlatform(v: unknown): v is StoreIapPlatform {
  return v === "app_store" || v === "play" || v === "fixture";
}

function parseStoreVerifyBody(body: unknown): StoreIapVerifyInput | { error: string } {
  if (!body || typeof body !== "object") return { error: "JSON body required" };
  const b = body as Record<string, unknown>;
  if (!isStorePlatform(b.store)) {
    return { error: "store must be app_store|play|fixture" };
  }
  const productId = typeof b.productId === "string" ? b.productId.trim() : "";
  const purchaseToken = typeof b.purchaseToken === "string" ? b.purchaseToken.trim() : "";
  if (!productId) return { error: "productId is required" };
  if (!purchaseToken) return { error: "purchaseToken is required" };
  return {
    store: b.store,
    productId,
    purchaseToken,
    orgId: typeof b.orgId === "string" ? b.orgId : undefined,
    orgName: typeof b.orgName === "string" ? b.orgName : undefined,
    ownerEmail: typeof b.ownerEmail === "string" ? b.ownerEmail : undefined,
    correlationId: typeof b.correlationId === "string" ? b.correlationId : undefined,
  };
}
