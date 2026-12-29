/**
 * Customer Provisioning Core — one Effect `provisionOrg` for self-serve + enterprise.
 * @see docs/specs/billing/customer-provisioning-core-v0.1.md
 */

import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  createIssuedApiKeyStoreLayer,
  IdentityStoreService,
  IssuedApiKeyStoreService,
  type ApiKeyStoreError,
} from "clawql-auth";
import { bindSupabaseOrgMembershipEffect } from "clawql-supabase";
import { Context, Data, Effect, Layer } from "effect";
import { buildOrgMemberAddedEntry, buildOrgProvisionedEntry } from "../audit/events.js";
import { resolveIssuedApiKeysPath } from "../config/paths.js";
import { isCreditsEnabled } from "../credits/config.js";
import {
  OrgCreditsError,
  OrgCreditsService,
  poolTenantIdForOrg,
  type OrgRecord,
} from "../credits/org.js";
import { CreditsLedgerService, type LedgerError } from "../credits/ledger.js";
import { PaymentError } from "../errors/payment-errors.js";
import { isClawqlPlanId } from "../plans/tiers.js";
import { PaymentAuditService } from "../plugin/payment-audit-service.js";
import { isOrgBillingAdmin } from "../credits/team-invites.js";
import {
  apiKeyScopesForPlan,
  defaultAllowedEmailDomains,
  generateRandomOrgId,
  ownerTenantIdForOrg,
} from "./helpers.js";
import type { ProvisionOrgInput, ProvisionOrgResult } from "./types.js";

export class ProvisionOrgError extends Data.TaggedError("ProvisionOrgError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

export class ProvisionOrgService extends Context.Service<
  ProvisionOrgService,
  {
    readonly provisionOrg: (
      input: ProvisionOrgInput
    ) => Effect.Effect<
      ProvisionOrgResult,
      ProvisionOrgError | PaymentError | ApiKeyStoreError | LedgerError
    >;
  }
>()("clawql/ProvisionOrgService") {}

function parseProvisionInput(input: ProvisionOrgInput): Effect.Effect<
  {
    explicitOrgId?: string;
    ownerEmail: string;
    ownerMemberTenantId: string;
    displayName: string;
  },
  ProvisionOrgError
> {
  return Effect.gen(function* () {
    const displayName = input.orgName.trim();
    if (!displayName) {
      return yield* Effect.fail(new ProvisionOrgError({ reason: "orgName is required" }));
    }
    const ownerEmail = input.ownerEmail.trim().toLowerCase();
    if (!ownerEmail.includes("@")) {
      return yield* Effect.fail(
        new ProvisionOrgError({ reason: "ownerEmail must be a valid email" })
      );
    }
    if (!isClawqlPlanId(input.planId, input.env ?? process.env)) {
      return yield* Effect.fail(
        new ProvisionOrgError({ reason: `Invalid planId: ${input.planId}` })
      );
    }
    const explicitOrgId = input.orgId?.trim().toLowerCase() || undefined;
    const ownerMemberTenantId =
      input.ownerMemberTenantId?.trim() || input.clawqlUserId?.trim() || "";
    return { explicitOrgId, ownerEmail, ownerMemberTenantId, displayName };
  });
}

function orgIdForCheckout(checkoutSessionId: string): string {
  return `org_${createHash("sha256").update(checkoutSessionId).digest("hex").slice(0, 32)}`;
}

function resolveProvisionOrgId(
  parsed: {
    explicitOrgId?: string;
    ownerMemberTenantId: string;
  },
  input: ProvisionOrgInput,
  existing: OrgRecord | undefined
): Effect.Effect<string, ProvisionOrgError> {
  return Effect.gen(function* () {
    const hinted = parsed.explicitOrgId;
    if (existing && hinted) {
      const actor = { userId: parsed.ownerMemberTenantId };
      if (isOrgBillingAdmin(existing, actor)) {
        return hinted;
      }
      if (input.createdVia === "self_serve") {
        return generateRandomOrgId();
      }
      return yield* Effect.fail(
        new ProvisionOrgError({
          reason: `Org ${hinted} exists — billing admin required to attach billing`,
        })
      );
    }
    if (hinted) {
      return hinted;
    }
    const checkoutSessionId = input.stripeCheckoutSessionId?.trim();
    // Copies of one Stripe event that arrive together must not each make a company, so the
    // id comes from the checkout and only one of them can create it.
    return checkoutSessionId ? orgIdForCheckout(checkoutSessionId) : generateRandomOrgId();
  });
}

function mapOrgCreditsError(cause: OrgCreditsError, fallback: string): ProvisionOrgError {
  return new ProvisionOrgError({
    reason: cause.reason || fallback,
    cause,
  });
}

/**
 * Let the buyer into the console: it reads the organization from their Supabase account.
 * A failure fails provisioning, so the caller knows to send the finished checkout again.
 */
function bindBuyerToOrgEffect(
  input: ProvisionOrgInput,
  org: OrgRecord,
  options: { readonly newOrg: boolean },
  env: NodeJS.ProcessEnv
): Effect.Effect<void, ProvisionOrgError> {
  return Effect.gen(function* () {
    const supabaseUserId = input.supabaseSubject?.trim();
    if (!supabaseUserId) return;
    const result = yield* bindSupabaseOrgMembershipEffect(
      {
        supabaseUserId,
        orgId: org.orgId,
        orgName: org.displayName ?? input.orgName,
        role: "Billing admin",
        planLabel: `${input.planId} plan`,
        onlyWhenUnbound: !options.newOrg,
      },
      env
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProvisionOrgError({
            reason: `Organization ${org.orgId} was created, but its owner was not linked to it: ${cause.reason}`,
            cause,
          })
      )
    );
    if (result === "not_configured" || result === "no_such_user") {
      yield* Effect.logError(
        `[provisioning] The owner of ${org.orgId} cannot open the console: ${
          result === "not_configured"
            ? "CLAWQL_SUPABASE_URL and CLAWQL_SUPABASE_SERVICE_ROLE_KEY are not set here"
            : "their Supabase account no longer exists"
        }`
      );
    }
  });
}

export function provisionOrgLiveLayer(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<
  ProvisionOrgService,
  never,
  | PaymentAuditService
  | IssuedApiKeyStoreService
  | CreditsLedgerService
  | OrgCreditsService
  | IdentityStoreService
> {
  return Layer.effect(
    ProvisionOrgService,
    Effect.gen(function* () {
      const audit = yield* PaymentAuditService;
      const apiKeys = yield* IssuedApiKeyStoreService;
      const ledger = yield* CreditsLedgerService;
      const orgs = yield* OrgCreditsService;
      const identities = yield* IdentityStoreService;

      const provisionOrg = (input: ProvisionOrgInput) =>
        Effect.gen(function* () {
          const runEnv = input.env ?? env;
          if (!Effect.runSync(isCreditsEnabled(runEnv))) {
            return yield* Effect.fail(
              new ProvisionOrgError({
                reason: "Credits disabled — set CLAWQL_CREDITS_ENABLED=1",
              })
            );
          }

          const parsedBase = yield* parseProvisionInput(input);
          let parsed = parsedBase;
          const explicitOwner =
            input.ownerMemberTenantId?.trim() || input.clawqlUserId?.trim() || "";
          const supabaseSubject = input.supabaseSubject?.trim() || "";
          if (!explicitOwner && supabaseSubject) {
            const owner = yield* identities
              .getOrCreateFromLinkedIdentity({
                provider: "supabase",
                subject: supabaseSubject,
                email: parsedBase.ownerEmail,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProvisionOrgError({
                      reason: "failed to resolve checkout owner identity",
                      cause,
                    })
                )
              );
            parsed = { ...parsedBase, ownerMemberTenantId: owner.userId };
          }

          if (input.stripeCheckoutSessionId?.trim()) {
            const prior = yield* orgs
              .findByCheckoutSessionId(input.stripeCheckoutSessionId.trim())
              .pipe(
                Effect.mapError((cause) =>
                  mapOrgCreditsError(cause, "Failed to look up checkout session")
                )
              );
            if (prior) {
              yield* bindBuyerToOrgEffect(input, prior, { newOrg: false }, runEnv);
              return {
                orgId: prior.orgId,
                poolTenantId: prior.poolTenantId || poolTenantIdForOrg(prior.orgId),
                ownerMemberTenantId: parsed.ownerMemberTenantId,
                planId: input.planId,
                billingMode: input.billingMode,
                createdVia: input.createdVia,
                idempotentReplay: true,
              } satisfies ProvisionOrgResult;
            }
          }

          const hintedExisting = parsed.explicitOrgId
            ? yield* orgs
                .get(parsed.explicitOrgId)
                .pipe(
                  Effect.mapError((cause) => mapOrgCreditsError(cause, "Failed to load org store"))
                )
            : undefined;

          const orgId = yield* resolveProvisionOrgId(parsed, input, hintedExisting);
          const ownerMemberTenantId =
            parsed.ownerMemberTenantId.trim() || ownerTenantIdForOrg(orgId, parsed.ownerEmail);
          parsed = { ...parsed, ownerMemberTenantId };

          const existing =
            hintedExisting && orgId === parsed.explicitOrgId ? hintedExisting : undefined;

          let org: OrgRecord;
          const replayOfCheckout = input.stripeCheckoutSessionId?.trim()
            ? orgs.findByCheckoutSessionId(input.stripeCheckoutSessionId.trim())
            : Effect.succeed(undefined);
          if (existing) {
            org = yield* orgs
              .patchBilling({
                orgId,
                planId: input.planId,
                billingMode: input.billingMode,
                createdVia: input.createdVia,
                stripeCustomerId: input.stripeCustomerId,
                stripeSubscriptionId: input.stripeSubscriptionId,
                stripeCheckoutSessionId: input.stripeCheckoutSessionId,
                seatLimit: input.seatLimit,
              })
              .pipe(
                Effect.mapError((cause) => mapOrgCreditsError(cause, "patchOrgBilling failed"))
              );
          } else {
            const domains = defaultAllowedEmailDomains(
              parsed.ownerEmail,
              input.allowedEmailDomains
            );
            const created = yield* orgs
              .create({
                orgId,
                displayName: parsed.displayName,
                billingAdminTenantId: parsed.ownerMemberTenantId,
                billingAdminEmail: parsed.ownerEmail,
                planId: input.planId,
                seatLimit: input.seatLimit,
                allowedEmailDomains: domains,
                createdVia: input.createdVia,
                billingMode: input.billingMode,
                stripeCustomerId: input.stripeCustomerId,
                stripeSubscriptionId: input.stripeSubscriptionId,
                stripeCheckoutSessionId: input.stripeCheckoutSessionId,
              })
              .pipe(
                Effect.catch((cause) =>
                  // Another copy of the same event may have created it a moment ago.
                  replayOfCheckout.pipe(
                    Effect.flatMap((winner) =>
                      winner ? Effect.succeed({ replayOf: winner }) : Effect.fail(cause)
                    )
                  )
                ),
                Effect.mapError((cause) => mapOrgCreditsError(cause, "createOrg failed"))
              );
            if ("replayOf" in created) {
              return {
                orgId: created.replayOf.orgId,
                poolTenantId:
                  created.replayOf.poolTenantId || poolTenantIdForOrg(created.replayOf.orgId),
                ownerMemberTenantId: parsed.ownerMemberTenantId,
                planId: input.planId,
                billingMode: input.billingMode,
                createdVia: input.createdVia,
                idempotentReplay: true,
              } satisfies ProvisionOrgResult;
            }
            org = created;
          }

          yield* ledger.getAccount(org.poolTenantId);
          yield* ledger.getAccount(parsed.ownerMemberTenantId);

          for (const rawEmail of input.additionalMemberEmails ?? []) {
            const email = rawEmail.trim().toLowerCase();
            if (!email || email === parsed.ownerEmail) continue;
            org = yield* orgs
              .inviteMember({
                orgId: org.orgId,
                actorTenantId: parsed.ownerMemberTenantId,
                email,
                allocationRoleId: "employee",
                orgRole: "member",
              })
              .pipe(
                Effect.mapError((cause) =>
                  mapOrgCreditsError(cause, `inviteOrgMember failed for ${email}`)
                )
              );
            const member = org.members.find((m) => m.email === email);
            if (member) {
              yield* ledger.getAccount(member.memberTenantId);
              yield* audit.appendEntry(
                buildOrgMemberAddedEntry({
                  orgId: org.orgId,
                  memberTenantId: member.memberTenantId,
                  orgRole: member.orgRole,
                  correlationId: input.correlationId,
                })
              );
            }
          }

          let apiKey: string | undefined;
          let apiKeyId: string | undefined;
          const activeKeys = yield* apiKeys.listActive({ orgId: org.orgId });
          const ownerAlreadyHasKey = activeKeys.some(
            (k) => k.subjectId === parsed.ownerMemberTenantId
          );
          const skipApiKey =
            input.skipApiKey === true ||
            (Boolean(existing) && ownerAlreadyHasKey) ||
            (Boolean(existing) &&
              Boolean(input.stripeCheckoutSessionId) &&
              existing?.stripeCheckoutSessionId === input.stripeCheckoutSessionId);
          if (!skipApiKey) {
            const issued = yield* apiKeys.issue({
              subjectId: parsed.ownerMemberTenantId,
              orgId: org.orgId,
              role: "billing_admin",
              scope: apiKeyScopesForPlan(input.planId),
              label: `default:${org.orgId}`,
            });
            apiKey = issued.secret;
            apiKeyId = issued.record.id;
          }

          if (!existing) {
            yield* audit.appendEntry(
              buildOrgProvisionedEntry({
                orgId: org.orgId,
                ownerTenantId: parsed.ownerMemberTenantId,
                planId: input.planId,
                billingMode: input.billingMode,
                createdVia: input.createdVia,
                correlationId: input.correlationId,
              })
            );
            yield* audit.appendEntry(
              buildOrgMemberAddedEntry({
                orgId: org.orgId,
                memberTenantId: parsed.ownerMemberTenantId,
                orgRole: "billing_admin",
                correlationId: input.correlationId,
              })
            );
          }

          const recordedUserId = input.clawqlUserId?.trim() || parsed.ownerMemberTenantId;
          if (recordedUserId.startsWith("usr_")) {
            yield* identities
              .recordOrgId({ userId: recordedUserId, orgId: org.orgId })
              .pipe(Effect.catch(() => Effect.void));
            if (input.stripeCustomerId?.trim()) {
              yield* identities
                .recordStripeCustomerId({
                  userId: recordedUserId,
                  stripeCustomerId: input.stripeCustomerId.trim(),
                })
                .pipe(Effect.catch(() => Effect.void));
            }
          }

          yield* bindBuyerToOrgEffect(input, org, { newOrg: !existing }, runEnv);

          return {
            orgId: org.orgId,
            poolTenantId: org.poolTenantId || poolTenantIdForOrg(org.orgId),
            ownerMemberTenantId: parsed.ownerMemberTenantId,
            apiKey,
            apiKeyId,
            planId: input.planId,
            billingMode: input.billingMode,
            createdVia: input.createdVia,
            idempotentReplay: Boolean(existing) && skipApiKey,
          } satisfies ProvisionOrgResult;
        });

      return ProvisionOrgService.of({ provisionOrg });
    })
  );
}

/** File-backed issued API key store Layer for CPC (default Auth/api-keys.json). */
export function issuedApiKeyStoreLiveLayer(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<IssuedApiKeyStoreService> {
  return createIssuedApiKeyStoreLayer({
    path: resolveIssuedApiKeysPath(env),
    env,
  });
}

/** Test helper: isolated API key store under a temp CLAWQL_HOME. */
export function issuedApiKeyStoreForHomeLayer(home: string): Layer.Layer<IssuedApiKeyStoreService> {
  return createIssuedApiKeyStoreLayer({
    path: join(home, "Auth", "api-keys.json"),
    env: { ...process.env, CLAWQL_HOME: home },
  });
}
