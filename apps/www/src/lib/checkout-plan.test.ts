import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  checkoutPlanLabel,
  resolveSelfServeCheckoutPlan,
  selfServeCheckoutPlanOrDefault,
} from './checkout-plan'
import {
  billingPortalReturnUrl,
  checkoutSuccessUrl,
  managedConsoleLoginUrl,
  managedConsoleOrigin,
} from './managed-console'

const wwwSrc = join(dirname(fileURLToPath(import.meta.url)), '..')

describe('resolveSelfServeCheckoutPlan', () => {
  it('maps pricing gateway tiers to Stripe plan ids', () => {
    expect(resolveSelfServeCheckoutPlan('developer')).toBe('pro')
    expect(resolveSelfServeCheckoutPlan('teams')).toBe('team')
    expect(resolveSelfServeCheckoutPlan('Developer')).toBe('pro')
    expect(resolveSelfServeCheckoutPlan('TEAMS')).toBe('team')
  })

  it('accepts Stripe plan aliases', () => {
    expect(resolveSelfServeCheckoutPlan('pro')).toBe('pro')
    expect(resolveSelfServeCheckoutPlan('team')).toBe('team')
  })

  it('rejects IDP / unknown tiers (not self-serve Checkout)', () => {
    expect(resolveSelfServeCheckoutPlan('starter')).toBeNull()
    expect(resolveSelfServeCheckoutPlan('business')).toBeNull()
    expect(resolveSelfServeCheckoutPlan('professional')).toBeNull()
    expect(resolveSelfServeCheckoutPlan('')).toBeNull()
    expect(resolveSelfServeCheckoutPlan(undefined)).toBeNull()
  })

  it('defaults missing plan to pro', () => {
    expect(selfServeCheckoutPlanOrDefault(null)).toBe('pro')
    expect(selfServeCheckoutPlanOrDefault(undefined)).toBe('pro')
    expect(selfServeCheckoutPlanOrDefault('')).toBe('pro')
    expect(selfServeCheckoutPlanOrDefault('   ')).toBe('pro')
  })

  it('does not map unmapped tiers to pro (contact sales)', () => {
    expect(selfServeCheckoutPlanOrDefault('starter')).toBeNull()
    expect(selfServeCheckoutPlanOrDefault('business')).toBeNull()
    expect(selfServeCheckoutPlanOrDefault('professional')).toBeNull()
    expect(selfServeCheckoutPlanOrDefault('enterprise')).toBeNull()
    expect(selfServeCheckoutPlanOrDefault('Starter')).toBeNull()
  })

  it('labels plans for signup copy', () => {
    expect(checkoutPlanLabel('pro')).toBe('Hosted')
    expect(checkoutPlanLabel('team')).toBe('Hosted')
  })
})

describe('managedConsole', () => {
  it('defaults console origin and login handoff success URL', () => {
    expect(managedConsoleOrigin({})).toBe('https://cloud.ontologiql.com')
    expect(managedConsoleLoginUrl({})).toBe('https://cloud.ontologiql.com/login?next=%2F')
    expect(checkoutSuccessUrl({})).toBe(
      'https://cloud.ontologiql.com/login?next=%2F%3Fcheckout%3Dcomplete',
    )
    expect(billingPortalReturnUrl({})).toBe('https://cloud.ontologiql.com/login?next=%2Fsettings')
    expect(billingPortalReturnUrl({})).not.toContain('checkout=complete')
  })

  it('honors NEXT_PUBLIC_CLAWQL_CONSOLE_URL', () => {
    expect(managedConsoleOrigin({ NEXT_PUBLIC_CLAWQL_CONSOLE_URL: 'https://cloud.example/' })).toBe(
      'https://cloud.example',
    )
    expect(
      checkoutSuccessUrl({ NEXT_PUBLIC_CLAWQL_CONSOLE_URL: 'https://cloud.example/' }),
    ).toBe('https://cloud.example/login?next=%2F%3Fcheckout%3Dcomplete')
  })

  it('does not export cookie-persistence helpers', async () => {
    const mod = await import('./managed-console')
    expect('persistManagedAuthCookies' in mod).toBe(false)
    expect('managedAuthCookieDomain' in mod).toBe(false)
  })
})

describe('www client paths: no session cookie writes', () => {
  it('has no persistManagedAuthCookies or Domain=.clawql.com cookie writes', () => {
    const clientPaths = [
      'lib/managed-console.ts',
      'components/elements/supabase-signup-form.tsx',
      'components/elements/self-serve-checkout-form.tsx',
      'components/elements/signup-cta-form.tsx',
      'app/signup/thanks/page.tsx',
    ]
    for (const rel of clientPaths) {
      const src = readFileSync(join(wwwSrc, rel), 'utf8')
      expect(src).not.toMatch(/persistManagedAuthCookies/)
      expect(src).not.toMatch(/document\.cookie/)
      expect(src).not.toMatch(/Domain=\.clawql\.com/)
      expect(src).not.toMatch(/clawql-supabase-refresh-token/)
    }
  })
})
