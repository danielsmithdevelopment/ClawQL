import { afterEach, beforeEach, describe, expect, it } from "vitest";
import express from "express";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { resetDefaultAuditRingBufferForTests } from "clawql-core";
import { resetPaymentAuditStoreForTests } from "../audit/worm.js";
import { CreditsLedgerService } from "../credits/ledger.js";
import { resetOrgCreditsForTests } from "../credits/org.js";
import {
  resetPaymentsEffectRuntimeForTests,
  runPaymentsEffect,
} from "../runtime/payments-effect-runtime.js";
import { IssuedApiKeyStoreService } from "clawql-auth";
import { newFormId } from "./one-time-form.js";
import { ProvisionOrgService } from "./provision-org-service.js";
import { attachCpcDashboardRoutes } from "./dashboard-http.js";
import { renderCpcDashboardHtml } from "./dashboard-html.js";
import type { CpcDashboardModel } from "./dashboard-html.js";
import { aggregateTopologyFromRegistries } from "../dashboard/topology-service.js";

async function withApp(
  env: NodeJS.ProcessEnv,
  run: (base: string) => Promise<void>
): Promise<void> {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
  attachCpcDashboardRoutes(app, { env });
  const server = await new Promise<import("node:http").Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no listen address");
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    await run(base);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

describe("CPC dashboard", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-cpc-dash-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    process.env.CLAWQL_MANAGED_HOSTING = "1";
    process.env.CLAWQL_PAYMENTS_AUDIT_STORE = "memory";
    process.env.CLAWQL_CREDITS_HATEOAS_PUBLIC = "1";
    resetDefaultAuditRingBufferForTests();
    resetPaymentsEffectRuntimeForTests();
    await resetPaymentAuditStoreForTests(process.env);
    await resetOrgCreditsForTests(process.env);
    await runPaymentsEffect(
      Effect.gen(function* () {
        const ledger = yield* CreditsLedgerService;
        yield* ledger.reset();
      })
    );
  });

  afterEach(async () => {
    resetPaymentsEffectRuntimeForTests();
    delete process.env.CLAWQL_HOME;
    delete process.env.CLAWQL_CREDITS_ENABLED;
    delete process.env.CLAWQL_MANAGED_HOSTING;
    delete process.env.CLAWQL_PAYMENTS_AUDIT_STORE;
    delete process.env.CLAWQL_CREDITS_HATEOAS_PUBLIC;
    await rm(home, { recursive: true, force: true });
  });

  it("renders full-scope section anchors including topology", () => {
    const model: CpcDashboardModel = {
      org: {
        orgId: "acme",
        displayName: "Acme",
        poolTenantId: "org:acme:pool",
        billingAdminTenantIds: ["acme:owner"],
        rolePolicies: [],
        members: [
          {
            memberTenantId: "acme:owner",
            allocationRoleId: "staff",
            orgRole: "billing_admin",
            status: "active",
            joinedAt: new Date().toISOString(),
          },
        ],
        periodEndPolicy: "expire_to_pool",
        planId: "internal",
        billingMode: "hybrid",
        createdVia: "self_serve",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      actorTenantId: "acme:owner",
      spend: {
        orgId: "acme",
        poolTenantId: "org:acme:pool",
        poolBalanceCents: 0,
        poolSpendableCents: 0,
        memberBalanceCents: 0,
        totalCreditsCents: 0,
        members: [],
        generatedAt: new Date().toISOString(),
      },
      keys: [],
      topology: { empty: true, gateways: [], sources: [] },
      wormEntries: [],
      portalAvailable: false,
      mcpUiTraceBase: "/mcp-ui/trace",
      creditsTopupHref: "/credits/topup?tenant=acme:owner",
      returnPath: "/credits/org?orgId=acme",
    };
    const html = Effect.runSync(renderCpcDashboardHtml(model));
    expect(html).not.toMatch(/googleapis|gstatic/);
    expect(html).toContain('id="billing"');
    expect(html).toContain('id="keys"');
    expect(html).toContain('id="usage"');
    expect(html).toContain('id="topology"');
    expect(html).toContain('id="traces"');
    expect(html).not.toContain('id="agents"');
    expect(html).toContain("Connect your first gateway");
    expect(html).toContain("gateway registry");
    expect(html).toContain("agent-instance registry");
    expect(html).not.toContain("compensation agents");
    expect(html).not.toContain("compensation-accounts");
    expect(html).toContain("trace-embed");
    expect(html).toContain("/mcp-ui/trace/compare");
    expect(html).toContain("getOrgUnifiedSpendSummary");
    expect(html).toContain("Ontologi<span>ql</span>");
    expect(html).not.toContain("coming soon");
  });

  it("renders topology tree with status dots and trace links", () => {
    const model: CpcDashboardModel = {
      org: {
        orgId: "acme",
        displayName: "Acme",
        poolTenantId: "org:acme:pool",
        billingAdminTenantIds: ["acme:owner"],
        rolePolicies: [],
        members: [],
        periodEndPolicy: "expire_to_pool",
        planId: "internal",
        billingMode: "hybrid",
        createdVia: "self_serve",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      actorTenantId: "acme:owner",
      spend: {
        orgId: "acme",
        poolTenantId: "org:acme:pool",
        poolBalanceCents: 0,
        poolSpendableCents: 0,
        memberBalanceCents: 0,
        totalCreditsCents: 0,
        members: [],
        generatedAt: new Date().toISOString(),
      },
      keys: [],
      topology: {
        empty: false,
        sources: ["gateway-registry", "agent-instance-registry"],
        gateways: [
          {
            gatewayId: "gw1",
            kind: "regional",
            meshIdentity: "us-east-1",
            lastSeen: new Date().toISOString(),
            status: "healthy",
            children: [
              {
                agentId: "hermes-042",
                kind: "persistent",
                agentType: "hermes",
                parentGatewayId: "gw1",
                lastActive: new Date().toISOString(),
                traceLink: "/mcp-ui/trace/agent/hermes-042",
                status: "healthy",
              },
              {
                agentId: "cline-017",
                kind: "persistent",
                agentType: "cline",
                parentGatewayId: "gw1",
                lastActive: new Date().toISOString(),
                traceLink: "/mcp-ui/trace/agent/cline-017",
                status: "healthy",
              },
            ],
          },
        ],
      },
      wormEntries: [],
      portalAvailable: false,
      mcpUiTraceBase: "/mcp-ui/trace",
      creditsTopupHref: "/credits/topup?tenant=acme:owner",
      returnPath: "/credits/org?orgId=acme",
    };
    const html = Effect.runSync(renderCpcDashboardHtml(model));
    expect(html).toContain("dot-healthy");
    expect(html).toContain("Hermes hermes-042");
    expect(html).toContain("/mcp-ui/trace/compare"); // default Traces embed still demo compare
    expect(html).toContain("/mcp-ui/trace/agent/hermes-042");
    expect(html).toContain("/mcp-ui/trace/agent/cline-017");
    expect(html).not.toContain("compare?focus=hermes-042");
    expect(html).toContain(">trace</a>");
    expect(html).not.toContain(">demo</a>");
    expect(html).toContain("<details>");
  });

  it("serves dashboard after provision", async () => {
    const provisioned = await runPaymentsEffect(
      Effect.gen(function* () {
        const svc = yield* ProvisionOrgService;
        return yield* svc.provisionOrg({
          orgName: "Dash Co",
          orgId: "dashco",
          ownerEmail: "owner@dash.co",
          planId: "internal",
          createdVia: "enterprise_sales",
          billingMode: "stripe_invoice",
        });
      })
    );

    await withApp(process.env, async (base) => {
      const res = await fetch(
        `${base}/credits/org?orgId=dashco&tenant=${encodeURIComponent(provisioned.ownerMemberTenantId)}`
      );
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("Plan / billing");
      expect(html).toContain("API keys");
      expect(html).toContain("dashco");
      expect(html).toContain("internal");
      // §5 empty state against real (empty) registries — not ledger/heuristic stand-in
      expect(html).toContain("Connect your first gateway");
      expect(html).toContain("gateway registry");
      expect(html).not.toContain("compensation agents");
      expect(html).not.toContain("coming soon");
    });
  });

  it("shows a new API key once, in the reply, and never in an address", async () => {
    const { ownerMemberTenantId: owner } = await runPaymentsEffect(
      Effect.gen(function* () {
        const service = yield* ProvisionOrgService;
        return yield* service.provisionOrg({
          orgName: "Key Co",
          orgId: "keyco",
          ownerEmail: "owner@key.co",
          planId: "internal",
          createdVia: "enterprise_sales",
          billingMode: "stripe_invoice",
        });
      })
    );
    const activeKeys = () =>
      runPaymentsEffect(
        Effect.gen(function* () {
          const store = yield* IssuedApiKeyStoreService;
          return yield* store.listActive({ orgId: "keyco" });
        })
      );

    await withApp(process.env, async (base) => {
      const dashboard = `${base}/credits/org?orgId=keyco&tenant=${encodeURIComponent(owner)}`;
      const formId = async (action: string) => {
        const html = await (await fetch(dashboard)).text();
        const form = html.split(`action="/credits/org/keys/${action}"`)[1]!;
        return /name="formId" value="([^"]+)"/.exec(form)![1]!;
      };
      const send = async (action: string, fields: Record<string, string>) => {
        const res = await fetch(`${base}/credits/org/keys/${action}`, {
          method: "POST",
          redirect: "manual",
          body: new URLSearchParams({ orgId: "keyco", actorTenantId: owner, ...fields }),
        });
        const html = await res.text();
        return { res, html, secret: /<code>(cqk_[^<]+)<\/code>/.exec(html)?.[1] };
      };
      const before = (await activeKeys()).length;

      const form = await formId("issue");
      const all = await Promise.all([1, 2, 3, 4].map(() => send("issue", { formId: form })));
      const shown = all.filter(({ secret }) => secret);
      expect(shown).toHaveLength(1);
      expect(shown[0]!.res.status).toBe(200);
      expect(shown[0]!.res.headers.get("location")).toBeNull();
      expect(shown[0]!.res.headers.get("cache-control")).toBe("no-store");
      const refresh = await send("issue", { formId: form });
      expect(refresh.res.status).toBe(409);
      expect(refresh.html).toContain("already used");
      expect(await activeKeys()).toHaveLength(before + 1);

      const old = await send("issue", { formId: newFormId(Date.now() - 25 * 60 * 60 * 1000) });
      expect([old.res.status, old.secret]).toEqual([409, undefined]);

      const keyId = (await activeKeys())[0]!.id;
      const rotate = await formId("rotate");
      expect((await send("rotate", { keyId, formId: rotate })).secret).toBeDefined();
      expect((await send("rotate", { keyId, formId: rotate })).res.status).toBe(409);
      // A program without the page can still use these, but not rotate a key twice.
      expect((await send("rotate", { keyId })).res.status).toBe(404);
      expect(await activeKeys()).toHaveLength(before + 1);
      expect((await send("issue", {})).secret).toBeDefined();

      const forged = await (await fetch(`${dashboard}&key=cqk_forged&flash=Use+this+key`)).text();
      expect(forged).not.toContain("cqk_forged");
      expect(forged).not.toContain("Use this key");
    });
  });

  it("empty-state HTML matches aggregateTopologyFromRegistries for a new org", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-dash-empty-topo-"));
    try {
      const tree = await Effect.runPromise(
        aggregateTopologyFromRegistries(
          { orgId: "brand-new", mcpUiTraceBase: "/mcp-ui/trace" },
          { CLAWQL_HOME: home }
        )
      );
      expect(tree.empty).toBe(true);
      expect(tree.sources).toEqual([]);
      const html = Effect.runSync(
        renderCpcDashboardHtml({
          org: {
            orgId: "brand-new",
            displayName: "Brand New",
            poolTenantId: "org:brand-new:pool",
            billingAdminTenantIds: ["brand-new:owner"],
            rolePolicies: [],
            members: [],
            periodEndPolicy: "expire_to_pool",
            planId: "internal",
            billingMode: "credits_only",
            createdVia: "self_serve",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
          actorTenantId: "brand-new:owner",
          spend: {
            orgId: "brand-new",
            poolTenantId: "org:brand-new:pool",
            poolBalanceCents: 0,
            poolSpendableCents: 0,
            memberBalanceCents: 0,
            totalCreditsCents: 0,
            members: [],
            generatedAt: new Date().toISOString(),
          },
          keys: [],
          topology: tree,
          wormEntries: [],
          portalAvailable: false,
          mcpUiTraceBase: "/mcp-ui/trace",
          creditsTopupHref: "/credits/topup?tenant=brand-new:owner",
          returnPath: "/credits/org?orgId=brand-new",
        })
      );
      expect(html).toContain("Connect your first gateway");
      expect(html).toContain('class="empty-topo"');
      expect(html).not.toContain("compensation");
      expect(html).not.toContain("coming soon");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
