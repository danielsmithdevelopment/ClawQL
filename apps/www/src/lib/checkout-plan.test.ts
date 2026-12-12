import { describe, expect, it } from 'vitest'
import {
  checkoutPlanLabel,
  resolveSelfServeCheckoutPlan,
  selfServeCheckoutPlanOrDefault,
} from './checkout-plan'
import { checkoutSuccessUrl, managedAuthCookieDomain, managedConsoleOrigin } from './managed-console'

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
    expect(resolveSelfServeCheckoutPlan('')).toBeNull()
    expect(resolveSelfServeCheckoutPlan(undefined)).toBeNull()
  })

  it('defaults missing plan to pro', () => {
    expect(selfServeCheckoutPlanOrDefault(null)).toBe('pro')
    expect(selfServeCheckoutPlanOrDefault('starter')).toBe('pro')
  })

  it('labels plans for signup copy', () => {
    expect(checkoutPlanLabel('pro')).toMatch(/Developer/)
    expect(checkoutPlanLabel('team')).toBe('Teams')
  })
})

describe('managedConsole', () => {
  it('defaults console origin and success URL', () => {
    expect(managedConsoleOrigin({})).toBe('https://cloud.clawql.com')
    expect(checkoutSuccessUrl({})).toBe('https://cloud.clawql.com/?checkout=complete')
  })

  it('honors NEXT_PUBLIC_CLAWQL_CONSOLE_URL', () => {
    expect(managedConsoleOrigin({ NEXT_PUBLIC_CLAWQL_CONSOLE_URL: 'https://cloud.example/' })).toBe(
      'https://cloud.example',
    )
  })

  it('shares auth cookies only on clawql.com hosts', () => {
    expect(managedAuthCookieDomain('clawql.com')).toBe('.clawql.com')
    expect(managedAuthCookieDomain('www.clawql.com')).toBe('.clawql.com')
    expect(managedAuthCookieDomain('localhost')).toBeUndefined()
    expect(managedAuthCookieDomain('127.0.0.1')).toBeUndefined()
  })
})
