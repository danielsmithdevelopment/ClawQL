/**
 * Production empty-org anti-demo gate helpers.
 * Walks the same managed console surface as UX-01 (SIDEBAR_ROUTES + tabs + profile)
 * and fails if Acme / Northwind / 4242 / acme.example (etc.) render.
 */
import { expect, type Page } from '@playwright/test'

import {
  assertNoBannedFixtureLeaks,
  BANNED_FIXTURE_STRINGS,
  EMPTY_ORG_SESSION,
  findBannedFixtureLeaks,
  formatBannedFixtureLeaks,
} from '../../src/lib/managed/anti-demo-fixture-strings'
import {
  clickAllTabs,
  expectNoPageError,
  hrefUrlPattern,
  PAGE_TABS,
  SIDEBAR_ROUTES,
} from './console'
// Anti-demo listens on :3042; catalog harness defaults to :3040.
const antiDemoBase = () => process.env.CLAWQL_CLOUD_E2E_BASE_URL ?? 'http://127.0.0.1:3042'

/** Probe a no-auth health route (production `/` redirects to login without a cookie). */
async function waitForAntiDemoServer(timeoutMs = 120_000): Promise<void> {
  const start = Date.now()
  let lastErr: unknown
  const url = `${antiDemoBase()}/api/k8s/health`
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url)
      if (res.ok || res.status === 304) return
      lastErr = new Error(`health ${res.status}`)
    } catch (err) {
      lastErr = err
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error(`anti-demo server not reachable at ${url} within ${timeoutMs}ms`)
}

export {
  assertNoBannedFixtureLeaks,
  BANNED_FIXTURE_STRINGS,
  EMPTY_ORG_SESSION,
  findBannedFixtureLeaks,
  formatBannedFixtureLeaks,
  PAGE_TABS,
  SIDEBAR_ROUTES,
}

export const ANTI_DEMO_ACCESS_TOKEN = 'anti-demo-empty-org-token'

/** Paths crawled for fixture leaks (sidebar + profile). */
export const ANTI_DEMO_ROUTES = [
  ...SIDEBAR_ROUTES,
  { href: '/profile', testId: 'managed-nav-profile', crumb: 'Profile' },
] as const

/**
 * Install empty JSON responses for managed / org APIs so the empty-org world
 * does not fall through to Acme fixtures when pages fetch. Hardcoded client
 * fixture imports still surface in the DOM — that is what this gate catches.
 */
export async function installEmptyOrgApiMocks(page: Page): Promise<void> {
  const emptyList = JSON.stringify({ items: [], entries: [], review: [], people: [], keys: [], connections: [], skills: [], sessions: [], subscriptions: [] })
  const emptyUsage = JSON.stringify({
    usage: {
      monthSpent: 0,
      monthBudget: 0,
      forecast: 0,
      forecastNote: 'No usage data yet.',
      todaySpent: 0,
      todayNote: 'Daily spend series will appear when usage metering is connected.',
      planRenews: '—',
      teamRows: [],
      daily: [],
      meta: {
        orgId: EMPTY_ORG_SESSION.orgId,
        totalCreditsCents: 0,
        poolSpendableCents: 0,
        memberCount: 0,
        generatedAt: new Date(0).toISOString(),
      },
    },
    source: 'live',
  })

  await page.route('**/*', async (route) => {
    const url = route.request().url()
    const method = route.request().method()
    if (method !== 'GET' && method !== 'HEAD') {
      return route.continue()
    }
    // Never stub Next document navigations / RSC / assets.
    if (
      url.includes('/_next/') ||
      url.includes('favicon') ||
      route.request().resourceType() === 'document' ||
      route.request().resourceType() === 'stylesheet' ||
      route.request().resourceType() === 'script' ||
      route.request().resourceType() === 'image' ||
      route.request().resourceType() === 'font'
    ) {
      return route.continue()
    }
    if (/\/api\/managed\//.test(url) || /\/api\/e2e\//.test(url)) {
      if (/usage|billing/.test(url)) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: emptyUsage })
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: emptyList })
    }
    if (/\/(audit|org|session|billing|usage)(\?|$)/.test(new URL(url).pathname)) {
      if (/usage|billing/.test(url)) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: emptyUsage })
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          entries: [],
          chain: { ok: true, entries: 0 },
          orgId: EMPTY_ORG_SESSION.orgId,
          orgName: EMPTY_ORG_SESSION.orgName,
          people: [],
        }),
      })
    }
    return route.continue()
  })
}

/** Cookie + wait so layout resolves EMPTY_ORG via the anti-demo Supabase stub. */
export async function openEmptyOrgConsole(page: Page): Promise<void> {
  await waitForAntiDemoServer()
  const base = antiDemoBase()
  const host = new URL(base).hostname
  await page.context().addCookies([
    {
      name: 'clawql-supabase-access-token',
      value: ANTI_DEMO_ACCESS_TOKEN,
      domain: host,
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
    },
    {
      name: 'sb-access-token',
      value: ANTI_DEMO_ACCESS_TOKEN,
      domain: host,
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ])
  await installEmptyOrgApiMocks(page)
  await page.goto('/')
  await expect(page.getByTestId('managed-nav-home')).toBeVisible({ timeout: 60_000 })
  // Empty org chrome — must not be Acme Robotics.
  await expect(page.getByText(EMPTY_ORG_SESSION.orgName).first()).toBeVisible({ timeout: 30_000 })
}

/** Visible text + a light HTML pass (catches aria / hidden fixture copy). */
export async function collectPageProbeText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const body = document.body
    const visible = body?.innerText ?? ''
    const html = body?.innerHTML ?? ''
    return `${visible}\n${html}`
  })
}

export async function assertPageHasNoFixtureLeaks(page: Page, context: string): Promise<void> {
  await expectNoPageError(page)
  const text = await collectPageProbeText(page)
  const hits = findBannedFixtureLeaks(text)
  expect(hits, formatBannedFixtureLeaks(hits, context)).toEqual([])
}

/** UX-01-shaped crawl: every sidebar route, every tab, profile. */
export async function crawlManagedConsoleForFixtureLeaks(page: Page): Promise<void> {
  await openEmptyOrgConsole(page)

  for (const route of ANTI_DEMO_ROUTES) {
    let loaded = false
    for (let attempt = 0; attempt < 5 && !loaded; attempt++) {
      try {
        await waitForAntiDemoServer(30_000)
        await page.goto(route.href, { waitUntil: 'domcontentloaded' })
        loaded = true
      } catch (err) {
        if (attempt === 4) throw err
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)))
      }
    }
    await expect(page).toHaveURL(hrefUrlPattern(route.href))
    await assertPageHasNoFixtureLeaks(page, route.href)
    await clickAllTabs(page, route.href)
    // Re-check after tab clicks (tabs may mount fixture-backed panels).
    await assertPageHasNoFixtureLeaks(page, `${route.href} (after tabs)`)
  }
}
