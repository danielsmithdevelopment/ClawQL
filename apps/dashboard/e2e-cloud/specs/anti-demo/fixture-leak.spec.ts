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
  ANTI_DEMO_ROUTES,
  BANNED_FIXTURE_STRINGS,
  EMPTY_ORG_SESSION,
  SIDEBAR_ROUTES,
  crawlManagedConsoleForFixtureLeaks,
} from '../../helpers/anti-demo'

test('anti-demo: banned fixture markers are derived from fixtures', () => {
  expect(BANNED_FIXTURE_STRINGS.length).toBeGreaterThan(20)
  const blob = BANNED_FIXTURE_STRINGS.map((b) => `${b.id} ${b.note} ${b.pattern.source}`).join('\n')
  expect(blob).toMatch(/sess_7f2a91c4/i)
  expect(blob).toMatch(/ct_4471/i)
  expect(blob).toMatch(/Acme/i)
  expect(blob).toMatch(/Northwind/i)
  expect(EMPTY_ORG_SESSION.orgName).toBe('New Organization')
  // UX-01 sidebar + profile
  expect(ANTI_DEMO_ROUTES.length).toBe(SIDEBAR_ROUTES.length + 1)
})

test('anti-demo: production empty org — no Acme/Northwind/4242/acme.example on any managed page', async ({
  page,
}) => {
  test.setTimeout(600_000)
  // Full UX-01-shaped crawl under NODE_ENV=production + empty org.
  // Fails while pages still hardcode Acme/Northwind fixtures (W1 owns wiring).
  await crawlManagedConsoleForFixtureLeaks(page)
})
