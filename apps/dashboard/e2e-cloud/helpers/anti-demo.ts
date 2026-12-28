/**
 * Production empty-org anti-demo gate helpers.
 * Crawls launch sidebar routes + nav-hidden deep links + profile (with tabs)
 * and fails if Acme / Northwind / 4242 / acme.example (etc.) render.
 */
import { expect, type Page } from "@playwright/test";

import {
  assertNoBannedFixtureLeaks,
  BANNED_FIXTURE_STRINGS,
  EMPTY_ORG_SESSION,
  findBannedFixtureLeaks,
  formatBannedFixtureLeaks,
} from "../../src/lib/managed/anti-demo-fixture-strings";
import {
  MANAGED_LAUNCH_INCLUDED_SURFACES,
  MANAGED_NAV_HIDDEN_UNTIL_READY,
  type ManagedNavHref,
} from "../../src/lib/managed/nav";
import {
  clickAllTabs,
  expectNoPageError,
  hrefUrlPattern,
  PAGE_TABS,
  SIDEBAR_ROUTES,
} from "./console";
// Anti-demo listens on :3042; catalog harness defaults to :3040.
const antiDemoBase = () => process.env.CLAWQL_CLOUD_E2E_BASE_URL ?? "http://127.0.0.1:3042";

/** Probe a no-auth health route (production `/` redirects to login without a cookie). */
async function waitForAntiDemoServer(timeoutMs = 120_000): Promise<void> {
  const start = Date.now();
  let lastErr: unknown;
  const url = `${antiDemoBase()}/api/k8s/health`;
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok || res.status === 304) return;
      lastErr = new Error(`health ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error(`anti-demo server not reachable at ${url} within ${timeoutMs}ms`);
}

export {
  assertNoBannedFixtureLeaks,
  BANNED_FIXTURE_STRINGS,
  EMPTY_ORG_SESSION,
  findBannedFixtureLeaks,
  formatBannedFixtureLeaks,
  PAGE_TABS,
  SIDEBAR_ROUTES,
};

export const ANTI_DEMO_ACCESS_TOKEN = "anti-demo-empty-org-token";

/** Build crawl metadata for a nav-hidden href (testId + crumb from path). */
function antiDemoDeepLinkRoute(href: ManagedNavHref): {
  href: ManagedNavHref;
  testId: string;
  crumb: string;
} {
  const slug = href.replace(/^\//, "");
  const crumb = slug.length === 0 ? "Home" : slug.charAt(0).toUpperCase() + slug.slice(1);
  return { href, testId: `managed-nav-${slug || "home"}`, crumb };
}

/**
 * Nav-hidden surfaces still reachable by URL — derived from
 * `MANAGED_NAV_HIDDEN_UNTIL_READY` so hiding a page later auto-adds crawl coverage.
 * Not in launch `SIDEBAR_ROUTES`. Memory is launch-nav (read-only) — not on the hidden list.
 */
export const ANTI_DEMO_DEEP_LINK_ROUTES = MANAGED_NAV_HIDDEN_UNTIL_READY.map(antiDemoDeepLinkRoute);

/** Paths crawled for fixture leaks (launch sidebar + deep links + profile). */
export const ANTI_DEMO_ROUTES = [
  ...SIDEBAR_ROUTES,
  ...ANTI_DEMO_DEEP_LINK_ROUTES,
  { href: "/profile", testId: "managed-nav-profile", crumb: "Profile" },
] as const;

/**
 * Install empty JSON responses for managed / org APIs so the empty-org world
 * does not fall through to Acme fixtures when pages fetch. Hardcoded client
 * fixture imports still surface in the DOM — that is what this gate catches.
 *
 * Bodies match live empty shapes (not a single catch-all bag) so clients that
 * `.map` typed fields do not crash after hydration.
 */
export async function installEmptyOrgApiMocks(page: Page): Promise<void> {
  const source = "live" as const;
  const emptyUsage = {
    usage: {
      monthSpent: 0,
      monthBudget: 0,
      forecast: 0,
      forecastNote: "No usage data yet.",
      todaySpent: 0,
      todayNote: "Daily spend series will appear when usage metering is connected.",
      planRenews: "—",
      teamRows: [],
      daily: [],
      plan: {
        planId: "",
        planName: "—",
        renews: "No billing cycle yet",
        members: "No seats yet",
        modelUsage: "Usage appears after metering is connected",
        included: MANAGED_LAUNCH_INCLUDED_SURFACES,
        auditRetention: "1 year included",
        creditBalance: "$0.00",
        creditNote: "Prepaid credits appear after your first top-up or plan provision.",
        autoTopUp: false,
        invoices: [],
      },
      payment: {
        card: "No payment method on file",
        invoiceEmail: "",
        taxId: "Not added",
        monthlyBudget: 0,
        forecast: 0,
        forecastNote: "Forecasts appear once usage metering is connected.",
        alerts: "Not configured",
        at100: "alert",
        teamBudgets: [],
        stripeCustomerId: null,
        billingMode: null,
      },
      meta: {
        orgId: EMPTY_ORG_SESSION.orgId,
        totalCreditsCents: 0,
        poolSpendableCents: 0,
        memberCount: 0,
        generatedAt: new Date(0).toISOString(),
      },
    },
    source,
  };
  // Paths only — never use fixture GATEWAY_BASE (acme.cloud…).
  const emptyGateway = {
    base: "https://cloud.ontologiql.com",
    endpoints: [
      { path: "/v1", description: "OpenAI-compatible inference" },
      { path: "/mcp", description: "Every connected tool for MCP clients (Claude, Cursor, …)" },
      { path: "/memory", description: "Ingest, search, and erase team memory" },
      { path: "/decision", description: "Fast, calibrated decisions (System One compatible)" },
      { path: "/events", description: "Subscribe by webhook or stream live events" },
    ],
    routes: [],
    sites: [],
    mcpClients: [],
    source,
  };
  const byPath: Record<string, unknown> = {
    "/api/managed/usage": emptyUsage,
    "/api/managed/billing": emptyUsage,
    "/api/managed/review": { items: [], policies: [], source },
    "/api/managed/audit": {
      entries: [],
      incident: null,
      chain: {
        status: "verified",
        verifiedAt: "2026-01-01T00:00:00.000Z",
        entries: 0,
        latestRoot: "0000…0000",
      },
      source,
    },
    "/api/managed/gateway": emptyGateway,
    "/api/managed/sessions": { sessions: [], source },
    "/api/managed/skills": {
      proposed: [],
      active: [],
      retired: [],
      proving: [],
      all: [],
      source,
    },
    "/api/managed/memory": { results: [], uploads: [], erasedSubjects: [], source },
    "/api/managed/team": { people: [], groups: [], roles: [], approvers: [], source },
    "/api/managed/connections": { connections: [], source },
    "/api/managed/keys": { keys: [], source },
    "/api/managed/automations": {
      automations: [],
      watched: [],
      webhooks: [],
      schedules: [],
      source,
    },
    "/api/managed/settings": {
      org: {
        name: EMPTY_ORG_SESSION.orgName,
        consoleAddress: "cloud.ontologiql.com",
        dataRegion: "—",
        timeZone: "—",
        securityContact: "",
      },
      retention: [],
      webhookHosts: [],
      egressDomains: [],
      source,
    },
    "/api/managed/support/impersonation": { active: null, source },
  };
  const fallback = { items: [], entries: [], source };

  await page.route("**/*", async (route) => {
    const url = route.request().url();
    const method = route.request().method();
    if (method !== "GET" && method !== "HEAD") {
      return route.continue();
    }
    // Never stub Next document navigations / RSC / assets.
    if (
      url.includes("/_next/") ||
      url.includes("favicon") ||
      route.request().resourceType() === "document" ||
      route.request().resourceType() === "stylesheet" ||
      route.request().resourceType() === "script" ||
      route.request().resourceType() === "image" ||
      route.request().resourceType() === "font"
    ) {
      return route.continue();
    }
    if (/\/api\/managed\//.test(url) || /\/api\/e2e\//.test(url)) {
      const pathname = new URL(url).pathname.replace(/\/$/, "") || "/";
      const body = byPath[pathname] ?? fallback;
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(body),
      });
    }
    if (/\/(audit|org|session|billing|usage)(\?|$)/.test(new URL(url).pathname)) {
      if (/usage|billing/.test(url)) {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(emptyUsage),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          entries: [],
          chain: { ok: true, entries: 0 },
          orgId: EMPTY_ORG_SESSION.orgId,
          orgName: EMPTY_ORG_SESSION.orgName,
          people: [],
        }),
      });
    }
    return route.continue();
  });
}

/** Cookie + wait so layout resolves EMPTY_ORG via the anti-demo Supabase stub. */
export async function openEmptyOrgConsole(page: Page): Promise<void> {
  await waitForAntiDemoServer();
  const base = antiDemoBase();
  const host = new URL(base).hostname;
  await page.context().addCookies([
    {
      name: "clawql-supabase-access-token",
      value: ANTI_DEMO_ACCESS_TOKEN,
      domain: host,
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
    {
      name: "sb-access-token",
      value: ANTI_DEMO_ACCESS_TOKEN,
      domain: host,
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  await installEmptyOrgApiMocks(page);
  await page.goto("/");
  await expect(page.getByTestId("managed-nav-home")).toBeVisible({ timeout: 60_000 });
  // Empty org chrome — must not be Acme Robotics.
  await expect(page.getByText(EMPTY_ORG_SESSION.orgName).first()).toBeVisible({ timeout: 30_000 });
}

/** Visible text + a light HTML pass (catches aria / hidden fixture copy). */
export async function collectPageProbeText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const body = document.body;
    const visible = body?.innerText ?? "";
    const html = body?.innerHTML ?? "";
    return `${visible}\n${html}`;
  });
}

export async function assertPageHasNoFixtureLeaks(page: Page, context: string): Promise<void> {
  await expectNoPageError(page);
  const text = await collectPageProbeText(page);
  const hits = findBannedFixtureLeaks(text);
  expect(hits, formatBannedFixtureLeaks(hits, context)).toEqual([]);
}

/** Crawl launch sidebar + nav-hidden deep links + tabs + profile for fixture leaks. */
export async function crawlManagedConsoleForFixtureLeaks(page: Page): Promise<void> {
  await openEmptyOrgConsole(page);

  for (const route of ANTI_DEMO_ROUTES) {
    let loaded = false;
    for (let attempt = 0; attempt < 5 && !loaded; attempt++) {
      try {
        await waitForAntiDemoServer(30_000);
        await page.goto(route.href, { waitUntil: "domcontentloaded" });
        loaded = true;
      } catch (err) {
        if (attempt === 4) throw err;
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
    }
    await expect(page).toHaveURL(hrefUrlPattern(route.href));
    await assertPageHasNoFixtureLeaks(page, route.href);
    await clickAllTabs(page, route.href);
    // Re-check after tab clicks (tabs may mount fixture-backed panels).
    await assertPageHasNoFixtureLeaks(page, `${route.href} (after tabs)`);
  }
}
