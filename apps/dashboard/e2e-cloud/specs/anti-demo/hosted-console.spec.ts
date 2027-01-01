/**
 * Launch rows that describe what a person sees, on the production build in hosted mode
 * with real people, sessions and routes. Runs in the same job as the anti-demo crawl.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'

import { startHostedConsole, type HostedConsole } from '../../helpers/hosted-console'

const PASSWORD = 'Correct-horse-2026'
const ORG = 'org_screens'
const ANA = 'ana@screens.test'
const MAX = 'max@screens.test'

let site: HostedConsole
let maxUserId: string

test.describe.configure({ mode: 'serial' })
test.setTimeout(120_000)

test.beforeAll(async () => {
  site = await startHostedConsole(Number(process.env.CLAWQL_HOSTED_CONSOLE_PORT ?? '3062'))
  await site.addCompany({
    orgId: ORG,
    name: 'Screens Company',
    email: ANA,
    password: PASSWORD,
    fullName: 'Ana Admin',
  })
  maxUserId = await joinCompany(MAX, 'Max Member')
})

test.afterAll(async () => {
  await site?.stop()
})

async function api(userId: string, pathname: string, body?: unknown): Promise<Response> {
  return fetch(`${site.origin}${pathname}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${site.auth.signIn(userId).accessToken}`,
      'content-type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

/** Invite and accept, as the two people would. */
async function joinCompany(email: string, fullName: string): Promise<string> {
  const ana = [...site.auth.users()].find((u) => u.email === ANA)!
  const invited = await api(ana.id, '/api/managed/team', {
    email,
    role: 'member',
    acceptCanApprove: true,
    acceptSecurityKeys: true,
    acceptAuditRecorded: true,
  })
  expect(invited.status, await invited.clone().text()).toBe(200)
  const { acceptUrl } = (await invited.json()) as { acceptUrl: string }
  const person = site.auth.addUser({ email, password: PASSWORD, user_metadata: { full_name: fullName } })
  const url = new URL(acceptUrl)
  const accepted = await api(person.id, '/api/managed/team/accept', {
    token: url.searchParams.get('token'),
    inviteId: url.searchParams.get('invite_id'),
  })
  expect(accepted.status, await accepted.clone().text()).toBe(200)
  return person.id
}

async function signIn(page: Page, email: string, destination: string): Promise<void> {
  await page.goto(`${site.origin}${destination}`)
  await expect(page.getByTestId('login-page')).toBeVisible()
  await page.getByTestId('login-email').fill(email)
  await page.getByTestId('login-password').fill(PASSWORD)
  await page.getByTestId('login-submit').click()
  await page.waitForURL(`${site.origin}${destination}`, { timeout: 20_000 })
}

async function open(browser: Browser, email: string, destination: string, userAgent?: string): Promise<Page> {
  // A pretend user agent does not reach requests made by a service worker.
  const context = await browser.newContext(userAgent ? { userAgent, serviceWorkers: 'block' } : {})
  const page = await context.newPage()
  await signIn(page, email, destination)
  return page
}

/** What a browser does when the access token runs out. */
async function expireAccess(context: BrowserContext): Promise<void> {
  await context.clearCookies({ name: /access-token/ })
}

const signInPage = (next: string) => `${site.origin}/login?next=${encodeURIComponent(next)}`

/** Chain copy stamps `verifiedAt` when that page loads, so two reads can fall in different seconds. */
const CHAIN_VERIFIED =
  /^Integrity verified · (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) UTC · (\d[\d,]* (?:entry|entries))$/

function chainStatusLine(text: string): string {
  const line = text
    .split('\n')
    .map((part) => part.trim())
    .find(
      (part) =>
        part.startsWith('Integrity verified ·') || part.startsWith('Chain verification failed'),
    )
  expect(line, `chain status in: ${text}`).toBeTruthy()
  return line!
}

function chainStatusParts(text: string): { status: string; entries: string } {
  const line = chainStatusLine(text)
  const match = line.match(CHAIN_VERIFIED)
  expect(match, `verified chain status: ${line}`).not.toBeNull()
  const verifiedAtMs = Date.parse(`${match![1]!.replace(' ', 'T')}Z`)
  expect(Number.isFinite(verifiedAtMs), `chain timestamp: ${match![1]}`).toBe(true)
  const ageMs = Date.now() - verifiedAtMs
  expect(ageMs, `chain timestamp is recent: ${line}`).toBeGreaterThanOrEqual(-5_000)
  expect(ageMs, `chain timestamp is recent: ${line}`).toBeLessThan(120_000)
  return { status: 'Integrity verified', entries: match![2]! }
}

test('AUTH-07: a signed-out visit goes to sign-in and then to the page that was asked for', async ({
  browser,
}) => {
  for (const destination of ['/documents?view=mine', '/usage', '/audit']) {
    const context = await browser.newContext()
    const page = await context.newPage()
    await page.goto(`${site.origin}${destination}`)
    expect(page.url()).toBe(signInPage(destination))
    await signIn(page, ANA, destination)
    await expect(page.getByTestId('managed-nav-home')).toBeVisible()
    await context.close()
  }
})

test('AUTH-10: after signing out, the back button shows sign-in', async ({ browser }) => {
  const page = await open(browser, ANA, '/team')
  await expect(page.getByText(MAX).first()).toBeVisible()
  for (const destination of ['documents', 'usage']) {
    await page.getByTestId(`managed-nav-${destination}`).click()
    await page.waitForURL(`**/${destination}`)
  }
  await page.getByTestId('sign-out').click()
  await expect(page.getByTestId('login-page')).toBeVisible()
  for (const destination of ['/documents', '/team']) {
    await page.goBack()
    await page.waitForURL(signInPage(destination), { timeout: 20_000 })
    await expect(page.getByTestId('login-page')).toBeVisible()
    await expect(page.getByText(MAX)).toHaveCount(0)
  }
  await page.context().close()
})

test('AUTH-12: an expired access token goes unnoticed; a session that is over leads to sign-in', async ({
  browser,
}) => {
  const page = await open(browser, ANA, '/settings')
  const { auth } = site
  await expect(page.getByTestId('settings-org-name')).toBeVisible()

  await expireAccess(page.context())
  await page.getByTestId('managed-nav-documents').click()
  await expect(page.getByTestId('documents-upload-files-btn')).toBeVisible()
  await expireAccess(page.context())
  await page.getByTestId('managed-nav-team').click()
  await expect(page.getByText(MAX).first()).toBeVisible()
  await expireAccess(page.context())
  await page.reload()
  await expect(page.getByText(MAX).first()).toBeVisible()
  await expect(page.getByText(/could not load|server error/i)).toHaveCount(0)

  // Ended from another device while this page is open.
  const elsewhere = await open(browser, ANA, '/profile')
  await elsewhere.getByTestId('profile-sign-out-everywhere-else').click()
  await expect.poll(() => auth.liveSessions(site.userId(ANA))).toBe(1)
  await page.goto(`${site.origin}/documents`)
  await expect(page.getByTestId('login-page')).toBeVisible()
  expect(page.url()).toBe(signInPage('/documents'))
  await elsewhere.reload()
  await expect(elsewhere.getByTestId('profile-sessions')).toBeVisible()
  await page.context().close()
  await elsewhere.context().close()
})

test('AUTH-13: Profile lists both devices with a name and when they were last seen', async ({ browser }) => {
  const phone = await open(
    browser,
    MAX,
    '/profile',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
  )
  const mac = await open(
    browser,
    MAX,
    '/profile',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/147.0 Safari/537.36',
  )
  const rows = mac.getByTestId('profile-session')
  await expect(rows).toHaveCount(2)
  await expect(rows.filter({ hasText: 'Mac, browser' })).toContainText(/Last seen .*This device/)
  await expect(rows.filter({ hasText: 'iPhone / iPad' })).toContainText(/Last seen .*Other device/)
  await phone.context().close()
  await mac.context().close()
})

test('AUTH-17: a person without an organization is told so on every page', async ({ browser }) => {
  site.auth.addUser({ email: 'nobody@screens.test', password: PASSWORD, user_metadata: { full_name: 'No Body' } })
  const page = await open(browser, 'nobody@screens.test', '/usage')
  const crashes: string[] = []
  page.on('pageerror', (err) => crashes.push(err.message))
  for (const destination of ['/', '/agent-chat', '/documents', '/team', '/usage', '/settings', '/profile', '/audit']) {
    const res = await page.goto(`${site.origin}${destination}`)
    expect(res?.status(), destination).toBe(200)
    await expect(page.getByTestId('no-organization'), destination).toContainText('nobody@screens.test')
    await expect(page.getByTestId('no-organization')).toContainText('Ask an admin of your organization')
  }
  expect(crashes).toEqual([])
  await page.getByTestId('no-organization-sign-out').click()
  await expect(page.getByTestId('login-page')).toBeVisible()
  await page.context().close()
})

test('TEAM-07: a member cannot use the invite button', async ({ browser }) => {
  const max = await open(browser, MAX, '/team')
  const button = max.getByTestId('team-invite-people')
  await expect(button).toBeDisabled()
  await expect(max.getByTestId('team-invite-form')).toHaveCount(0)
  await max.context().close()
})

async function uploadDocument(page: Page, name: string, text: string): Promise<void> {
  await page.goto(`${site.origin}/documents`)
  await page
    .locator('input[type=file]')
    .first()
    .setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(text) })
  await expect(page.locator('tr', { hasText: name })).toContainText('Ready', { timeout: 30_000 })
}

test('VIS-02: "Everyone in the company" is the choice shown before an upload, and a colleague finds it', async ({
  browser,
}) => {
  const ana = await open(browser, ANA, '/documents')
  await expect(ana.getByText('Who can see new uploads:')).toBeVisible()
  await expect(ana.getByLabel('Everyone in the company')).toBeChecked()
  await expect(ana.getByLabel('Only me')).not.toBeChecked()
  await uploadDocument(ana, 'company-handbook.txt', 'The company handbook for everyone at Screens.')
  await expect(ana.locator('tr', { hasText: 'company-handbook.txt' })).toContainText('Everyone in the company')

  const max = await open(browser, MAX, '/documents')
  await expect(max.locator('tr', { hasText: 'company-handbook.txt' })).toBeVisible()
  await ana.context().close()
  await max.context().close()
})

test('VIS-06: an admin sees that a private item exists, its size and its owner, and nothing else', async ({
  browser,
}) => {
  const max = await open(browser, MAX, '/documents')
  await max.getByLabel('Only me').check()
  await max
    .locator('input[type=file]')
    .first()
    .setInputFiles({ name: 'salary-talk.txt', mimeType: 'text/plain', buffer: Buffer.from('My salary talk notes for the review.') })
  await expect(max.locator('tr', { hasText: 'salary-talk.txt' })).toContainText('Ready', { timeout: 30_000 })

  const ana = await open(browser, ANA, '/memory')
  const inventory = ana.getByTestId('memory-admin-private')
  await expect(inventory).toContainText('Private items (1)')
  await expect(inventory).toContainText(MAX)
  await expect(inventory).toContainText(/\d+ bytes/)
  await expect(ana.locator('body')).not.toContainText(/salary/i)
  await ana.goto(`${site.origin}/documents`)
  await expect(ana.locator('tr', { hasText: 'company-handbook.txt' })).toBeVisible()
  await expect(ana.locator('body')).not.toContainText(/salary/i)
  await ana.context().close()
  await max.context().close()
})

test('HOME-02 and HOME-03: Home shows the same items, spend, audit and chain status as their pages', async ({
  browser,
}) => {
  mkdirSync(path.join(site.home, 'Inference'), { recursive: true })
  const timestamp = new Date().toISOString()
  writeFileSync(
    path.join(site.home, 'Inference', 'calls.jsonl'),
    [
      {
        orgId: ORG,
        timestamp,
        modelId: 'gpt-4o',
        usage: { inputTokens: 1_000_000, outputTokens: 1_234_000 },
      },
      {
        orgId: 'org_other',
        timestamp,
        modelId: 'gpt-4o',
        usage: { inputTokens: 0, outputTokens: 9_000_000 },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n'),
  )
  site.parkChanges(ORG, ['updateInvoice', 'deleteCustomer'])
  const page = await open(browser, ANA, '/usage')
  const text = (id: string) => page.getByTestId(id).innerText()

  await expect(page.getByTestId('usage-month-spent')).toHaveText('$14.84')
  const usage = { spent: await text('usage-month-spent'), forecast: await text('usage-forecast') }

  await page.goto(`${site.origin}/review`)
  const review = page.locator('[data-testid^="review-item-"]')
  await expect(review).toHaveCount(2)
  const waiting = await review.evaluateAll((nodes) =>
    nodes.map((n) => n.getAttribute('data-testid')!.replace('review-item-', '')).sort(),
  )

  const audit = (await (
    await api(site.userId(ANA), '/api/managed/audit')
  ).json()) as { entries: { actor: string; action: string; outcome: string }[] }
  expect(audit.entries.length).toBeGreaterThan(0)
  await page.goto(`${site.origin}/audit`)
  for (const entry of audit.entries.slice(0, 8)) {
    await expect(page.getByText(entry.outcome, { exact: false }).first()).toBeVisible()
  }
  const chain = chainStatusParts(
    await page
      .locator('[data-testid="audit-live-status"], [data-testid="audit-verified"]')
      .first()
      .innerText(),
  )

  await page.goto(`${site.origin}/`)
  await expect(page.getByTestId('home-month-spent')).toHaveText(usage.spent)
  await expect(page.getByTestId('home-forecast')).toHaveText(usage.forecast)
  const needsYou = await page
    .locator('[data-testid^="home-needs-you-"]')
    .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-testid')!.replace('home-needs-you-', '')).sort())
  expect(needsYou).toEqual(waiting)
  await expect(page.getByText('2 pending')).toBeVisible()
  const activity = page.getByRole('list').filter({ hasText: audit.entries[0]!.action }).getByRole('listitem')
  await expect(activity).toHaveText(
    audit.entries.slice(0, 8).map((e) => `${e.action}${e.actor} · ${e.outcome}`),
  )
  const homeChain = chainStatusParts(await text('home-audit-chain-status'))
  expect(homeChain.status).toBe(chain.status)
  expect(homeChain.entries).toBe(chain.entries)
  await page.context().close()
})

test('TEAM-14: removing a person asks what happens to their private items first', async ({ browser }) => {
  const max = await open(browser, MAX, '/documents')
  const ana = await open(browser, ANA, '/team')
  const row = ana.locator('tr', { hasText: MAX })
  await row.getByRole('button', { name: 'Manage' }).click()
  await row.getByRole('button', { name: 'Remove', exact: true }).click()
  const choice = row.getByLabel('What should happen to their private items?')
  await expect(choice).toHaveValue('')
  const confirm = row.getByRole('button', { name: 'Remove from organization' })
  await expect(confirm).toBeDisabled()
  await expect(choice.locator('option')).toHaveText(['Choose…', `Give them to ${ANA}`, 'Delete them'])
  await choice.selectOption({ label: `Give them to ${ANA}` })
  await confirm.click()
  await expect(ana.getByTestId('team-invite-notice')).toContainText(`Removed ${MAX}`)
  await expect(ana.locator('tr', { hasText: MAX })).toHaveCount(0)

  await ana.goto(`${site.origin}/documents`)
  await expect(ana.locator('tr', { hasText: 'salary-talk.txt' })).toContainText('Only me')
  await max.goto(`${site.origin}/documents`)
  await expect(max.getByTestId('no-organization')).toBeVisible()
  expect((await api(maxUserId, '/api/managed/documents')).status).toBe(403)
  await ana.context().close()
  await max.context().close()
})
