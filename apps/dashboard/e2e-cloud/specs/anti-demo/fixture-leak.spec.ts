/**
 * Launch blocker — production empty-org must not render Acme fixture world.
 *
 * Catalog smoke/nightly (~202 IDs) seed Acme / Northwind / 4242, so they cannot
 * catch demo-data leaks. This gate boots NODE_ENV=production with a brand-new
 * empty org (Supabase stub + live empty API mocks) and fails if banned fixture
 * strings appear on any managed console page.
 *
 * W1 owns wiring pages off hardcoded fixtures; this suite is the fail-closed gate.
 */
import { test, expect } from '@playwright/test'

import {
  ANTI_DEMO_DEEP_LINK_ROUTES,
  ANTI_DEMO_ROUTES,
  BANNED_FIXTURE_STRINGS,
  EMPTY_ORG_SESSION,
  SIDEBAR_ROUTES,
  crawlManagedConsoleForFixtureLeaks,
} from '../../helpers/anti-demo'
import { MANAGED_NAV_HIDDEN_UNTIL_READY } from '../../../src/lib/managed/nav'

test('anti-demo: banned fixture markers are derived from fixtures', () => {
  expect(BANNED_FIXTURE_STRINGS.length).toBeGreaterThan(20)
  const blob = BANNED_FIXTURE_STRINGS.map((b) => `${b.id} ${b.note} ${b.pattern.source}`).join('\n')
  expect(blob).toMatch(/sess_7f2a91c4/i)
  expect(blob).toMatch(/ct_4471/i)
  expect(blob).toMatch(/Acme/i)
  expect(blob).toMatch(/Northwind/i)
  expect(EMPTY_ORG_SESSION.orgName).toBe('New Organization')
  // Launch sidebar + nav-hidden deep links + profile
  expect(ANTI_DEMO_ROUTES.length).toBe(
    SIDEBAR_ROUTES.length + ANTI_DEMO_DEEP_LINK_ROUTES.length + 1,
  )
  // Deep links track MANAGED_NAV_HIDDEN_UNTIL_READY (hiding a page auto-adds crawl).
  expect(ANTI_DEMO_DEEP_LINK_ROUTES.map((r) => r.href)).toEqual([
    ...MANAGED_NAV_HIDDEN_UNTIL_READY,
  ])
  expect(ANTI_DEMO_DEEP_LINK_ROUTES.length).toBe(MANAGED_NAV_HIDDEN_UNTIL_READY.length)
  // Memory is launch-nav (read-only vault) — not deep-link-only.
  expect(SIDEBAR_ROUTES.some((r) => r.href === '/memory')).toBe(true)
  expect(MANAGED_NAV_HIDDEN_UNTIL_READY.includes('/memory')).toBe(false)
  // Launch SIDEBAR must stay exclusive of hidden surfaces (#1710 leave-hidden).
  for (const deep of ANTI_DEMO_DEEP_LINK_ROUTES) {
    expect(
      SIDEBAR_ROUTES.some((r) => r.href === deep.href),
      `SIDEBAR must exclude deep link ${deep.href}`,
    ).toBe(false)
  }
})

test('anti-demo: production empty org — no Acme/Northwind/4242/acme.example on any managed page', async ({
  page,
}) => {
  test.setTimeout(600_000)
  // Launch sidebar + deep-link crawl under NODE_ENV=production + empty org.
  await crawlManagedConsoleForFixtureLeaks(page)
})
