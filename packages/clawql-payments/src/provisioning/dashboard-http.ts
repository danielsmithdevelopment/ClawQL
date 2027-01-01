/**
 * CPC self-serve dashboard HTTP — `/credits/org*`.
 * Auth: same gate as credits HATEOAS (mounted under `/credits`).
 */

import type { Express, Request, Response } from "express";
import { Effect } from "effect";
import {
  IssuedApiKeyStoreService,
  issueApiKeyWithProofEffect,
  issuerAuthorizedEffect,
} from "clawql-auth";
import { name, OrgId, PrincipalId } from "clawql-gdp";
import { listPaymentAuditEntries } from "../audit/worm.js";
import { findOrgsForTenant, getOrg } from "../credits/org.js";
import { getOrgUnifiedSpendSummary } from "../credits/org-spend.js";
import { TopologyService } from "../dashboard/topology-service.js";
import { runPaymentsEffect } from "../runtime/payments-effect-runtime.js";
import { createCustomerPortalSession } from "../stripe/portal.js";
import { apiKeyScopesForPlan } from "./helpers.js";
import {
  renderCpcDashboardErrorHtml,
  renderCpcDashboardHtml,
  type CpcDashboardModel,
} from "./dashboard-html.js";
import type { ClawqlPlanId } from "../plans/tiers.js";
import { claimForm, forgetOldFormsEveryHour } from "./one-time-form.js";

const runHtmlSync = <A>(program: Effect.Effect<A>): A => Effect.runSync(program);

function q(req: Request, name: string): string {
  const v = req.query[name] ?? req.body?.[name];
  return typeof v === "string" ? v.trim() : "";
}

function mcpUiTraceBase(env: NodeJS.ProcessEnv): string {
  const override = env.CLAWQL_MCP_UI_TRACE_BASE?.trim();
  if (override) return override.replace(/\/$/, "");
  return "/mcp-ui/trace";
}

async function resolveOrgId(
  req: Request,
  env: NodeJS.ProcessEnv
): Promise<{
  orgId: string;
  actorTenantId: string;
} | null> {
  const actor =
    q(req, "actorTenantId") ||
    q(req, "tenant") ||
    q(req, "tenantId") ||
    (typeof req.body?.actorTenantId === "string" ? req.body.actorTenantId.trim() : "") ||
    "default";
  let orgId = q(req, "orgId") || (typeof req.body?.orgId === "string" ? req.body.orgId.trim() : "");
  if (!orgId) {
    const orgs = await findOrgsForTenant(actor, env);
    orgId = orgs[0]?.orgId ?? "";
  }
  if (!orgId) return null;
  return { orgId, actorTenantId: actor };
}

async function buildDashboardModel(
  orgId: string,
  actorTenantId: string,
  env: NodeJS.ProcessEnv,
  flash?: { secret?: string; message?: string }
): Promise<CpcDashboardModel> {
  const org = await getOrg(orgId, env);
  if (!org) throw new Error(`Unknown org: ${orgId}`);

  const spend = await getOrgUnifiedSpendSummary(
    {
      orgId,
      actorTenantId: org.billingAdminTenantIds.includes(actorTenantId) ? actorTenantId : undefined,
      includeWormSpend: true,
      wormLimit: 500,
    },
    env
  );

  const keys = await runPaymentsEffect(
    Effect.gen(function* () {
      const store = yield* IssuedApiKeyStoreService;
      return yield* store.listActive({ orgId });
    }),
    env
  );

  const traceBase = mcpUiTraceBase(env);
  const topology = await runPaymentsEffect(
    Effect.gen(function* () {
      const topo = yield* TopologyService;
      return yield* topo.aggregate({
        orgId,
        mcpUiTraceBase: traceBase,
      });
    }),
    env
  );

  const wormEntries = await listPaymentAuditEntries(40, env);
  const orgWorm = wormEntries.filter(
    (e) =>
      e.payload.org_id === orgId ||
      e.payload.tenant_id === org.poolTenantId ||
      org.members.some((m) => m.memberTenantId === e.payload.tenant_id)
  );

  const topup = new URLSearchParams({ tenant: actorTenantId }).toString();
  return {
    org,
    actorTenantId,
    spend,
    keys,
    topology,
    wormEntries: orgWorm.length ? orgWorm : wormEntries.slice(0, 12),
    flashSecret: flash?.secret,
    flashMessage: flash?.message,
    portalAvailable: Boolean(org.stripeCustomerId?.trim()),
    mcpUiTraceBase: traceBase,
    creditsTopupHref: `/credits/topup?${topup}`,
    returnPath: `/credits/org?orgId=${encodeURIComponent(orgId)}&tenant=${encodeURIComponent(actorTenantId)}`,
  };
}

function sendError(res: Response, status: number, title: string, message: string): void {
  res
    .status(status)
    .type("html")
    .send(runHtmlSync(renderCpcDashboardErrorHtml({ title, message })));
}

/**
 * Mount CPC dashboard under `/credits/org` (caller should already apply credits auth).
 */
export function attachCpcDashboardRoutes(
  app: Express,
  options: { env?: NodeJS.ProcessEnv } = {}
): void {
  const env = options.env ?? process.env;
  forgetOldFormsEveryHour(env);

  app.get("/credits/org", async (req: Request, res: Response) => {
    try {
      const resolved = await resolveOrgId(req, env);
      if (!resolved) {
        res
          .status(400)
          .type("html")
          .send(
            runHtmlSync(
              renderCpcDashboardErrorHtml({
                title: "Org required",
                message:
                  "Pass ?orgId=…&tenant=… (billing admin or member tenant). Provision an org first via CLI or Checkout.",
              })
            )
          );
        return;
      }
      const model = await buildDashboardModel(resolved.orgId, resolved.actorTenantId, env);
      res.type("html").send(runHtmlSync(renderCpcDashboardHtml(model)));
    } catch (e) {
      res
        .status(500)
        .type("html")
        .send(
          runHtmlSync(
            renderCpcDashboardErrorHtml({
              title: "Dashboard error",
              message: e instanceof Error ? e.message : String(e),
            })
          )
        );
    }
  });

  app.post("/credits/org/portal", async (req: Request, res: Response) => {
    try {
      const orgId = String(req.body?.orgId ?? "").trim();
      const actorTenantId = String(req.body?.actorTenantId ?? "").trim() || "default";
      const org = await getOrg(orgId, env);
      if (!org?.stripeCustomerId) {
        res.status(400).type("text/plain").send("Org has no stripeCustomerId");
        return;
      }
      if (!org.billingAdminTenantIds.includes(actorTenantId)) {
        res.status(403).type("text/plain").send("Actor is not a billing admin");
        return;
      }
      const returnUrl =
        env.CLAWQL_CPC_DASHBOARD_RETURN_URL?.trim() ||
        `${req.protocol}://${req.get("host")}/credits/org?orgId=${encodeURIComponent(orgId)}&tenant=${encodeURIComponent(actorTenantId)}#billing`;
      const session = await createCustomerPortalSession({
        customerId: org.stripeCustomerId,
        returnUrl,
        env,
      });
      res.redirect(303, session.url);
    } catch (e) {
      res
        .status(500)
        .type("text/plain")
        .send(e instanceof Error ? e.message : String(e));
    }
  });

  const issueOrRotate = async (
    req: Request,
    res: Response,
    opts: { revokeKeyId?: string }
  ): Promise<void> => {
    const orgId = String(req.body?.orgId ?? "").trim();
    const actorTenantId = String(req.body?.actorTenantId ?? "").trim() || "default";
    const org = await getOrg(orgId, env);
    if (!org) {
      res.status(404).type("text/plain").send("Unknown org");
      return;
    }
    if (!org.billingAdminTenantIds.includes(actorTenantId)) {
      res.status(403).type("text/plain").send("Actor is not a billing admin");
      return;
    }
    const formId = String(req.body?.formId ?? "").trim();
    // A program that calls this without the page has no form ID.
    const form = formId ? await claimForm(formId, env) : "claimed";
    if (form !== "claimed") {
      sendError(
        res,
        409,
        form === "used" ? "This form was already used" : "This page is too old",
        form === "used"
          ? "No other key was made. The new key was shown once, on the page after the form. If you did not save it, open the dashboard and rotate it."
          : "No key was made. Open the dashboard again and repeat the step there."
      );
      return;
    }
    const planId = (org.planId ?? "team") as ClawqlPlanId;
    const result = await runPaymentsEffect(
      Effect.gen(function* () {
        const store = yield* IssuedApiKeyStoreService;
        if (opts.revokeKeyId) {
          const replaced = yield* store.findById(opts.revokeKeyId);
          if (replaced?.orgId !== orgId || replaced.revokedAt) return null;
          yield* store.revoke(opts.revokeKeyId);
        }
        const issueInput = {
          subjectId: actorTenantId,
          orgId,
          role: "billing_admin" as const,
          scope: apiKeyScopesForPlan(planId),
          label: opts.revokeKeyId ? `rotated:${opts.revokeKeyId}` : `dashboard:${orgId}`,
        };
        return yield* name(PrincipalId(actorTenantId), OrgId(orgId), (issuer, namedOrg) =>
          Effect.gen(function* () {
            const proof = yield* issuerAuthorizedEffect(issuer, namedOrg, {
              issuerPrincipalId: actorTenantId,
              orgId,
              billingAdminTenantIds: org.billingAdminTenantIds,
            });
            if (!proof) {
              return yield* Effect.fail(
                new Error("IssuerAuthorized proof failed (billing admin gate)")
              );
            }
            return yield* issueApiKeyWithProofEffect(store, issuer, namedOrg, proof, issueInput);
          })
        );
      }),
      env
    );
    if (!result) {
      res.status(404).type("text/plain").send("Unknown key");
      return;
    }
    // The key is only in this reply. An address ends up in browser history and in proxy logs.
    const message = opts.revokeKeyId ? "Key rotated — new secret below" : "New API key issued";
    const page = await buildDashboardModel(orgId, actorTenantId, env, {
      message,
      secret: result.secret,
    }).then(
      (model) => runHtmlSync(renderCpcDashboardHtml(model)),
      // The key exists now and cannot be read again, so show it even without the dashboard.
      () =>
        runHtmlSync(
          renderCpcDashboardErrorHtml({
            title: message,
            message: `Copy this API key now. It is shown once: ${result.secret}`,
          })
        )
    );
    res.setHeader("Cache-Control", "no-store");
    res.type("html").send(page);
  };

  const answer = (req: Request, res: Response, opts: { revokeKeyId?: string }): void => {
    void issueOrRotate(req, res, opts).catch((cause: unknown) => {
      sendError(
        res,
        500,
        "Dashboard error",
        cause instanceof Error ? cause.message : String(cause)
      );
    });
  };

  app.post("/credits/org/keys/issue", (req, res) => {
    answer(req, res, {});
  });

  app.post("/credits/org/keys/rotate", (req, res) => {
    const keyId = String(req.body?.keyId ?? "").trim();
    if (!keyId) {
      res.status(400).type("text/plain").send("keyId required");
      return;
    }
    answer(req, res, { revokeKeyId: keyId });
  });
}
