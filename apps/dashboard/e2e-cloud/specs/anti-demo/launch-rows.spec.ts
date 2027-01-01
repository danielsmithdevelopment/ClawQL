/**
 * Launch rows of the behavioral test plan that a person checks on screen, for a brand-new
 * org on a production build in hosted mode: empty, failing, phone-width and keyboard-only
 * pages, saved settings, keys, hostile names, headers and closed test routes.
 */
import { readdirSync } from 'node:fs'
import path from 'node:path'

import { expect, test, type BrowserContext, type Page } from '@playwright/test'

import {
  MANAGED_NAV_HIDDEN_UNTIL_READY,
  MANAGED_PRIMARY_NAV,
  MANAGED_SECONDARY_NAV,
} from '../../../src/lib/managed/nav'
import { ANTI_DEMO_ACCESS_TOKEN } from '../../helpers/anti-demo'

const GATEWAY = 'https://gateway.neworg.test'
const API = /\/api\/managed\//
const RAW_ERROR = 'relation "clawql_state" does not exist at pg.js:42'

/** Every page in the menu. `next` is what a new org can do there, `empty` what it says it has. */
const PAGES: readonly {
  readonly path: string
  readonly next: string
  readonly empty?: RegExp
}[] = [
  { path: '/', next: 'Add model key', empty: /Nothing waiting on you|0 of \d complete/ },
  { path: '/agent-chat', next: 'Add a model key', empty: /No threads yet|No agent available/ },
  { path: '/sessions', next: 'Start a chat', empty: /No sessions yet/ },
  { path: '/review', next: 'See approval policies', empty: /Nothing waiting/ },
  { path: '/documents', next: 'Upload files', empty: /No documents uploaded yet|\b0 documents/ },
  { path: '/memory', next: 'Upload', empty: /No vault notes/ },
  { path: '/connections', next: 'Add connection', empty: /No connections yet/ },
  { path: '/audit', next: 'Verify chain now', empty: /No audit entries|Integrity verified/ },
  { path: '/team', next: 'Invite people', empty: /No people|active 0/ },
  { path: '/usage', next: 'Agent Chat', empty: /No spend recorded|No daily spend/ },
  { path: '/devices', next: 'Local inference', empty: /No device has reported yet/ },
  { path: '/settings', next: 'Save changes' },
  { path: '/profile', next: 'Add a key', empty: /No passkeys yet/ },
]

async function signIn(context: BrowserContext, baseURL: string | undefined) {
  await context.addCookies([
    {
      name: 'clawql-supabase-access-token',
      value: ANTI_DEMO_ACCESS_TOKEN,
      domain: new URL(baseURL!).hostname,
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ])
}

async function open(page: Page, href: string) {
  const res = await page.goto(href, { waitUntil: 'networkidle' })
  expect(res?.status(), href).toBeLessThan(400)
}

const main = (page: Page) => page.locator('main').first()

/** A link or button with this name that can be used. */
const nextStep = (page: Page, name: string) =>
  main(page)
    .getByRole('button', { name, exact: true })
    .or(main(page).getByRole('link', { name, exact: true }))
    .first()

test.describe('launch rows on a production build', () => {
  test.use({ serviceWorkers: 'block' })
  test.beforeEach(async ({ context, baseURL }) => signIn(context, baseURL))

  test('every page tells a new org what to do next (UX-01)', async ({ page }) => {
    expect(PAGES.map((p) => p.path).sort()).toEqual(
      [...MANAGED_PRIMARY_NAV, ...MANAGED_SECONDARY_NAV]
        .map((item) => item.href as string)
        .concat('/profile')
        .sort()
    )
    for (const { path: href, next, empty } of PAGES) {
      await open(page, href)
      if (empty && href !== '/team') await expect(main(page), href).toContainText(empty)
      await expect(nextStep(page, next), `${href}: ${next}`).toBeVisible()
      await expect(nextStep(page, next), `${href}: ${next}`).toBeEnabled()
    }
  })

  for (const failure of ['answers 500', 'does not answer'] as const) {
    test(`when the API ${failure}, every page says so, offers a retry and recovers (UX-02, OPS-14)`, async ({
      page,
    }) => {
      test.setTimeout(240_000)
      for (const { path: href, next, empty } of PAGES) {
        await page.route(API, (route) =>
          failure === 'answers 500'
            ? route.fulfill({
                status: 500,
                contentType: 'application/json',
                body: JSON.stringify({ error: RAW_ERROR }),
              })
            : route.abort()
        )
        await open(page, href)
        const alert = main(page).getByRole('alert').filter({ hasText: /could not|couldn.t/i }).first()
        await expect(alert, href).toBeVisible()
        const text = await main(page).innerText()
        expect(text, href).not.toMatch(/clawql_state|pg\.js|Failed to fetch|\[object|undefined/)
        if (empty) expect(text, `${href} claims an empty org`).not.toMatch(empty)

        await page.unroute(API)
        await main(page).getByRole('button', { name: 'Try again' }).first().click()
        await expect(alert, `${href} after retry`).toBeHidden()
        await expect(nextStep(page, next), `${href} after retry`).toBeVisible()
        if (empty && href !== '/team') await expect(main(page), href).toContainText(empty)
        // A key goes to the address on screen, so a guess is never shown for one that did not load.
        if (href === '/') {
          expect(text).not.toMatch(/https:\/\//)
          await expect(main(page)).toContainText(GATEWAY)
        }
        if (href === '/connections') {
          await page.getByTestId('connections-tab-keys').click()
          await page.getByRole('button', { name: 'Create a key' }).first().click()
          const dialog = page.getByRole('dialog')
          await dialog.getByLabel('Name', { exact: true }).fill('after a retry')
          await dialog.getByRole('button', { name: 'Create key' }).click()
          await expect(dialog).toContainText(`OPENAI_BASE_URL=${GATEWAY}/v1`)
          await dialog.getByRole('checkbox', { name: /saved this key/ }).check()
          await dialog.getByRole('button', { name: 'Done' }).click()
          page.once('dialog', (confirm) => void confirm.accept())
          await page.getByRole('button', { name: 'Revoke after a retry' }).click()
          await expect(page.getByTestId('keys-empty')).toBeVisible()
        }
      }
    })
  }

  test('on a phone the menu opens as one column and nothing is cut off (UX-03)', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 380, height: 844 })
    for (const { path: href } of PAGES) {
      await open(page, href)
      const width = await page.evaluate(() => document.documentElement.scrollWidth)
      expect(width, `${href} is wider than the screen`).toBeLessThanOrEqual(381)
    }
    await open(page, '/')
    const link = (name: string) => page.getByRole('link', { name, exact: true })
    await expect(link('Sessions')).toBeHidden()
    await page.getByRole('button', { name: 'Open menu' }).click()
    const hrefs = [...MANAGED_PRIMARY_NAV, ...MANAGED_SECONDARY_NAV].map((item) => item.href)
    const rows = await page.evaluate(
      (all) =>
        all.map((href) => {
          const links = [...document.querySelectorAll(`nav a[href="${href}"]`)]
          const box = links.map((a) => a.getBoundingClientRect()).find((b) => b.width > 0)!
          return { href, left: box.left, right: box.right, top: box.top, bottom: box.bottom }
        }),
      hrefs
    )
    for (const [index, row] of rows.entries()) {
      expect(row.left, row.href).toBeGreaterThanOrEqual(0)
      expect(row.right, row.href).toBeLessThanOrEqual(380)
      if (index === 0) continue
      expect(row.left, row.href).toBe(rows[index - 1]!.left)
      expect(row.top, row.href).toBeGreaterThanOrEqual(rows[index - 1]!.bottom)
    }
    await page.locator('nav a[href="/audit"]:visible').first().click()
    await expect(page).toHaveURL(/\/audit$/)
  })

  test('the keyboard alone reaches every control, and focus can be seen (UX-04)', async ({
    page,
  }) => {
    test.setTimeout(300_000)
    for (const { path: href } of PAGES) {
      await open(page, href)
      const controls = await page.evaluate(() => {
        document.head.insertAdjacentHTML(
          'beforeend',
          '<style>*{transition:none!important;animation:none!important;caret-color:transparent!important}</style>'
        )
        /** The outline and shadows that can be seen, so "none" equals a shadow of no size. */
        const ring = (el: Element) => {
          const own = getComputedStyle(el)
          const outline =
            own.outlineStyle === 'none' || own.outlineWidth === '0px'
              ? ''
              : `${own.outlineWidth} ${own.outlineColor}`
          const shadows = own.boxShadow
            .split(/,(?![^(]*\))/)
            .filter((shadow) => shadow !== 'none' && !/0px 0px 0px 0px/.test(shadow))
          return [outline, ...shadows].join('|')
        }
        // A text box inside a group shows focus on the group.
        const look = (el: Element) =>
          [el, el.closest('[data-slot="input-group"]')].map((e) => (e ? ring(e) : '')).join('/')
        Object.assign(window, { __look: look })
        const usable = (el: Element) => {
          const box = el.getBoundingClientRect()
          return (
            box.width > 0 &&
            box.height > 0 &&
            getComputedStyle(el).visibility === 'visible' &&
            !el.closest('[inert],[aria-hidden="true"],fieldset:disabled') &&
            !(el as HTMLButtonElement).disabled
          )
        }
        const selector = 'a[href],button,input,select,textarea,summary,[tabindex]'
        const radios = new Set<string>()
        const found: { name: string; look: string }[] = []
        for (const el of document.querySelectorAll<HTMLElement>(selector)) {
          if (!usable(el) || el.tabIndex < 0) continue
          // One Tab stop per radio group; the arrow keys move inside it.
          if (el instanceof HTMLInputElement && el.type === 'radio') {
            if (radios.has(el.name)) continue
            const checked = document.querySelector(`input[type=radio][name="${el.name}"]:checked`)
            if (checked && checked !== el) continue
            radios.add(el.name)
          }
          el.dataset.kb = String(found.length)
          const name = el.getAttribute('aria-label') || el.innerText || el.id || el.outerHTML
          found.push({ name: `${el.tagName} ${name.trim().slice(0, 60)}`, look: look(el) })
        }
        const pointerOnly = [...document.querySelectorAll<HTMLElement>('main *, nav *')]
          .filter((el) => usable(el) && getComputedStyle(el).cursor === 'pointer')
          .filter((el) => !el.closest(`${selector},label`))
          .map((el) => el.outerHTML.slice(0, 120))
        ;(document.activeElement as HTMLElement | null)?.blur()
        return { found, pointerOnly }
      })
      expect(controls.pointerOnly, `${href}: only a mouse can use these`).toEqual([])
      expect(controls.found.length, href).toBeGreaterThan(10)

      const reached = new Set<number>()
      const unseen: string[] = []
      for (let press = 0; press < controls.found.length + 25; press += 1) {
        await page.keyboard.press('Tab')
        const focus = await page.evaluate(() => {
          const el = document.activeElement as HTMLElement | null
          if (!el?.dataset.kb) return null
          const { __look: look } = window as unknown as { __look: (el: Element) => string }
          return { index: Number(el.dataset.kb), look: look(el) }
        })
        if (!focus || reached.has(focus.index)) continue
        reached.add(focus.index)
        const control = controls.found[focus.index]!
        if (focus.look === control.look) unseen.push(control.name)
      }
      const missed = controls.found.filter((_, index) => !reached.has(index)).map((c) => c.name)
      expect(missed, `${href}: Tab does not reach`).toEqual([])
      expect(unseen, `${href}: focus cannot be seen on`).toEqual([])
    }
  })

  test('settings, budget and document policy are the same after a reload (UX-07)', async ({
    page,
  }) => {
    await open(page, '/settings')
    const name = page.getByTestId('settings-org-name')
    const zone = page.getByTestId('settings-org-timezone')
    const contact = page.getByTestId('settings-org-security-contact')
    await name.fill('New Organization East')
    await zone.fill('America/New_York')
    await contact.fill('security@neworg.test')
    await page.getByTestId('settings-save').click()
    await expect(page.getByTestId('settings-save-ok')).toBeVisible()
    await page.reload({ waitUntil: 'networkidle' })
    await expect(name).toHaveValue('New Organization East')
    await expect(zone).toHaveValue('America/New_York')
    await expect(contact).toHaveValue('security@neworg.test')

    await open(page, '/usage')
    await page.getByTestId('usage-tab-payment').click()
    await page.getByTestId('usage-month-budget').fill('750')
    await page.getByTestId('usage-save-limits').click()
    await expect(page.getByTestId('usage-save-limits-ok')).toBeVisible()
    await page.reload({ waitUntil: 'networkidle' })
    await expect(main(page)).toContainText('0% of the $750 budget')
    await page.getByTestId('usage-tab-payment').click()
    await expect(page.getByTestId('usage-month-budget')).toHaveValue('750')
    await open(page, '/')
    await expect(page.getByTestId('home-spend-forecast')).toContainText('$750')

    await open(page, '/settings')
    await page.getByTestId('settings-nav-privacy').click()
    const cloud = page.getByTestId('document-data-policy-cloud')
    await expect(cloud).not.toBeChecked()
    await cloud.check()
    const providers = page.getByTestId('document-data-policy-providers').getByRole('checkbox')
    await providers.nth(0).check()
    await page.getByTestId('document-data-policy-save').click()
    await expect(page.getByTestId('document-data-policy-saved')).toBeVisible()
    const chosen = await providers.evaluateAll((all) =>
      all.map((box) => (box as HTMLInputElement).checked)
    )
    await page.reload({ waitUntil: 'networkidle' })
    await page.getByTestId('settings-nav-privacy').click()
    await expect(cloud).toBeChecked()
    expect(
      await providers.evaluateAll((all) => all.map((box) => (box as HTMLInputElement).checked))
    ).toEqual(chosen)
  })

  test('settings that are still loading cannot be edited, so no choice is lost', async ({ page }) => {
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    await page.route(/\/api\/managed\/(settings|data-policy)$/, async (route) => {
      await held
      await route.continue()
    })
    await page.goto('/settings', { waitUntil: 'load' })
    const name = page.getByTestId('settings-org-name')
    const local = page.getByTestId('document-data-policy-local')
    await expect(name).toBeDisabled()
    await page.getByTestId('settings-nav-privacy').click()
    await expect(local).toBeDisabled()
    await expect(page.getByTestId('document-data-policy')).toContainText('Loading')
    release()
    await expect(local).toBeEnabled()
    await page.getByTestId('settings-nav-general').click()
    await expect(name).toBeEnabled()
    await expect(name).not.toHaveValue('')
  })

  test('the gateway address copies, a key is shown once, and its hostile name stays text (GW-01, GW-02, SEC-04)', async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    const clipboard = () => page.evaluate(() => navigator.clipboard.readText())
    await open(page, '/')
    await expect(main(page).getByText(GATEWAY, { exact: true })).toBeVisible()
    await main(page).getByRole('button', { name: /copy/i }).first().click()
    expect(await clipboard()).toBe(GATEWAY)

    const hostile = `<script>window.__ran=1</script><img src=x onerror="window.__ran=1"> O'Neil "ops" 🚀`
    await open(page, '/connections')
    await page.getByTestId('connections-tab-keys').click()
    await page.getByRole('button', { name: 'Create a key' }).first().click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Name', { exact: true }).fill(hostile)
    await dialog.getByRole('button', { name: 'Create key' }).click()
    const secret = await dialog.getByTestId('created-key-secret').inputValue()
    expect(secret).toMatch(/^cqk_[0-9a-f]+_\S{20,}$/)
    await expect(dialog).toContainText(`Key created: ${hostile}`)
    await expect(dialog).toContainText(`OPENAI_BASE_URL=${GATEWAY}/v1`)
    await dialog.getByRole('button', { name: 'Copy' }).click()
    expect(await clipboard()).toBe(secret)
    await dialog.getByRole('checkbox', { name: /saved this key/ }).check()
    await dialog.getByRole('button', { name: 'Done' }).click()

    await page.reload({ waitUntil: 'networkidle' })
    await page.getByTestId('connections-tab-keys').click()
    const row = page.getByTestId('keys-table').getByRole('row').filter({ hasText: hostile })
    const prefix = /^cqk_[0-9a-f]+/.exec(secret)![0]
    await expect(row).toContainText(prefix)
    expect(await page.content()).not.toContain(secret.slice(prefix.length + 1))
    const listed = await (await page.request.get('/api/managed/keys')).text()
    expect(listed).toContain(prefix)
    expect(listed).not.toContain(secret.slice(prefix.length + 1))

    page.once('dialog', (confirm) => void confirm.accept())
    await row.getByRole('button', { name: /^Revoke/ }).click()
    await expect(row).toBeHidden()
    await page.reload({ waitUntil: 'networkidle' })
    await page.getByTestId('connections-tab-keys').click()
    await expect(page.getByTestId('keys-empty')).toBeVisible()
    expect(await page.evaluate(() => (window as { __ran?: number }).__ran)).toBeUndefined()
  })

  test('hostile organization, person and note names show as text on every page (SEC-04)', async ({
    page,
  }) => {
    test.setTimeout(120_000)
    const hostile = `<img src=x onerror="window.__ran=1"><script>window.__ran=1</script> O'Neil "ops" 🚀`
    await open(page, '/settings')
    await page.getByTestId('settings-org-name').fill(hostile)
    await page.getByTestId('settings-save').click()
    await expect(page.getByTestId('settings-save-ok')).toBeVisible()

    await open(page, '/team')
    await page.getByTestId('team-invite-people').first().click()
    await page.getByTestId('team-invite-email').fill('hostile@neworg.test')
    await page.getByLabel('Name (optional)').fill(hostile)
    await page.getByTestId('team-invite-submit').click()
    await expect(main(page)).toContainText(hostile)

    await open(page, '/memory')
    await page.locator('main input[type=file]').first().setInputFiles({
      name: `<img src=x onerror='window.__ran=1'> notes 🚀.md`,
      mimeType: 'text/markdown',
      buffer: Buffer.from(`# ${hostile}\n\n${hostile}\n`),
    })

    await expect(main(page)).toContainText(hostile, { timeout: 60_000 })

    for (const { path: href } of PAGES) {
      await open(page, href)
      expect(
        await page.evaluate(() => ({
          ran: (window as { __ran?: number }).__ran,
          images: document.querySelectorAll('img[src="x"]').length,
        })),
        href
      ).toEqual({ ran: undefined, images: 0 })
    }
    await open(page, '/team')
    await expect(main(page)).toContainText(hostile)
  })

  test('the hidden pages are not in the menu and say they are not available (GW-14)', async ({
    page,
  }) => {
    for (const href of MANAGED_NAV_HIDDEN_UNTIL_READY) {
      await open(page, href)
      await expect(main(page), href).toContainText('This page is not available')
      expect(await page.locator('body').innerText(), href).not.toMatch(/coming soon/i)
      await expect(page.locator(`nav a[href="${href}"]`)).toHaveCount(0)
    }
  })

  test('model setup shows a command for the customer’s own computer and takes no Tailscale key (INF-15)', async ({
    page,
  }) => {
    await open(page, '/local-inference')
    await expect(page.getByTestId('local-inference-mesh-command')).toContainText('tailscale up')
    await expect(page.getByTestId('local-inference-mesh')).toContainText(
      'Run the join command on the machine that will serve models'
    )
    await expect(page.getByTestId('local-inference-auth-key')).toHaveCount(0)
    const refused = await page.evaluate(async () => {
      const res = await fetch('/api/managed/local-inference', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'mesh',
          authKey: 'tskey-auth-not-a-real-key',
          controlPlane: 'tailscale',
          certTier: 'own-domain',
        }),
      })
      return { status: res.status, text: await res.text() }
    })
    expect(refused.status).toBeGreaterThanOrEqual(400)
    expect(refused.status).toBeLessThan(500)
    expect(refused.text).not.toContain('tskey-auth-not-a-real-key')
  })

  test('an org without Stripe billing sees empty states, not sample data (BILL-01, BILL-02, BILL-03)', async ({
    page,
  }) => {
    await open(page, '/usage')
    await page.getByTestId('usage-tab-plan').click()
    await expect(page.getByTestId('usage-plan')).toContainText('Internal')
    await expect(page.getByTestId('usage-invoices-empty')).toBeVisible()
    await page.getByTestId('usage-tab-payment').click()
    await expect(page.getByTestId('usage-payment-method')).not.toContainText(/\d{4}/)
    await expect(page.getByTestId('usage-payment')).not.toContainText(/team budgets|hard stop/i)
  })

  test('every test route answers 404 (SEC-07)', async ({ request }) => {
    const root = path.join(test.info().project.testDir, '../../../src/app/api/e2e')
    const routes = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => path.basename(file) === 'route.ts')
      .map((file) => `/api/e2e/${path.dirname(file).split(path.sep).join('/')}`)
      .map((route) => route.replace(/\[[^\]]+\]/g, 'x'))
    expect(routes.length).toBeGreaterThan(20)
    for (const route of routes) {
      for (const method of ['GET', 'POST', 'DELETE'] as const) {
        const res = await request.fetch(route, { method, data: method === 'GET' ? undefined : {} })
        expect(res.status(), `${method} ${route}`).toBe(404)
      }
    }
  })

  test('pages, API answers and files carry the security headers (SEC-08)', async ({ request }) => {
    for (const url of ['/', '/connections', '/login', '/api/managed/usage', '/api/k8s/health']) {
      const headers = (await request.get(url)).headers()
      expect(headers['content-security-policy'], url).toContain("frame-ancestors 'none'")
      expect(headers['content-security-policy'], url).toContain("object-src 'none'")
      expect(headers['strict-transport-security'], url).toMatch(/max-age=\d{8}/)
      expect(headers['x-frame-options'], url).toBe('DENY')
      expect(headers['referrer-policy'], url).toBe('strict-origin-when-cross-origin')
      expect(headers['x-content-type-options'], url).toBe('nosniff')
      expect(headers['x-powered-by'], url).toBeUndefined()
    }
  })
})
