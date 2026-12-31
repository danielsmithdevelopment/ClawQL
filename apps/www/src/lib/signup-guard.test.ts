import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { managedConsoleLoginUrl } from './managed-console'
import { hostedSelfServeCheckoutOpen } from './pricing'
import {
  isThrowawaySignupEmail,
  normalizeSignupEmail,
  shouldShowSignupConsoleSignInLink,
  validateWebsiteSignupEnv,
} from './signup-guard'

const scriptPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../scripts/assert-signup-build-env.mjs',
)

describe('website production sign-up guard (T34 step 5 / WEB-02)', () => {
  it('stays in waitlist mode by default while T48 prices are unapproved', () => {
    expect(hostedSelfServeCheckoutOpen).toBe(false)
    const result = validateWebsiteSignupEnv({})
    expect(result.mode).toBe('waitlist')
    expect(result.ok).toBe(true)
    expect(result.errors).toEqual([])
  })

  it('fails loudly when production sign-up is enabled with missing env vars', () => {
    const result = validateWebsiteSignupEnv(
      { NEXT_PUBLIC_CLAWQL_PRODUCTION_SIGNUP: '1' },
      { hostedCheckoutOpen: true },
    )
    expect(result.mode).toBe('production_signup')
    expect(result.ok).toBe(false)
    expect(result.errors.join('\n')).toContain('NEXT_PUBLIC_SUPABASE_URL')
    expect(result.errors.join('\n')).toContain('NEXT_PUBLIC_SUPABASE_ANON_KEY')
    expect(result.errors.join('\n')).toContain('NEXT_PUBLIC_CLAWQL_CONSOLE_URL')
    expect(result.errors.join('\n')).toContain('NEXT_PUBLIC_CLAWQL_SELF_SERVE_CHECKOUT')
    expect(result.errors.join('\n')).toContain('NEXT_PUBLIC_CLAWQL_CHECKOUT_API')
  })

  it('blocks enabling production sign-up while T48 hosted pricing is closed', () => {
    const result = validateWebsiteSignupEnv(
      {
        NEXT_PUBLIC_CLAWQL_PRODUCTION_SIGNUP: '1',
        NEXT_PUBLIC_SUPABASE_URL: 'https://proj.supabase.co',
        NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key',
        NEXT_PUBLIC_CLAWQL_CONSOLE_URL: 'https://cloud.ontologiql.com',
        NEXT_PUBLIC_CLAWQL_SELF_SERVE_CHECKOUT: '1',
        NEXT_PUBLIC_CLAWQL_CHECKOUT_API: 'https://cloud.ontologiql.com/payments/checkout/session',
      },
      { hostedCheckoutOpen: false },
    )
    expect(result.ok).toBe(false)
    expect(result.errors.join('\n')).toContain('T48')
  })

  it('passes when T48 prices are open and all required production sign-up env vars are valid', () => {
    const result = validateWebsiteSignupEnv(
      {
        NEXT_PUBLIC_CLAWQL_PRODUCTION_SIGNUP: '1',
        NEXT_PUBLIC_SUPABASE_URL: 'https://proj.supabase.co',
        NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key',
        NEXT_PUBLIC_CLAWQL_CONSOLE_URL: 'https://cloud.ontologiql.com',
        NEXT_PUBLIC_CLAWQL_SELF_SERVE_CHECKOUT: '1',
        NEXT_PUBLIC_CLAWQL_CHECKOUT_API: 'https://cloud.ontologiql.com/payments/checkout/session',
      },
      { hostedCheckoutOpen: true },
    )
    expect(result.mode).toBe('production_signup')
    expect(result.ok).toBe(true)
    expect(result.errors).toEqual([])
  })

  it('normalizes mixed-case emails and blocks throwaway domains on sign-up', () => {
    expect(normalizeSignupEmail('  Alice@Example.COM ')).toBe('alice@example.com')
    expect(isThrowawaySignupEmail('Spam@MAILINATOR.COM')).toBe(true)
    expect(isThrowawaySignupEmail('user@sub.guerrillamail.com')).toBe(true)
    expect(isThrowawaySignupEmail('alice@company.com')).toBe(false)
  })

  it('hides the console Sign in link on /signup when real sign-up is closed and shows it when open', () => {
    // Closed by default while T48 prices are unapproved.
    expect(shouldShowSignupConsoleSignInLink({})).toBe(false)
    expect(
      shouldShowSignupConsoleSignInLink(
        {
          NEXT_PUBLIC_CLAWQL_SELF_SERVE_CHECKOUT: '1',
          NEXT_PUBLIC_CLAWQL_CHECKOUT_API: 'https://cloud.ontologiql.com/payments/checkout/session',
        },
        { hostedCheckoutOpen: false },
      ),
    ).toBe(false)

    // Open once T48 prices are approved and checkout env vars are configured.
    expect(
      shouldShowSignupConsoleSignInLink(
        {
          NEXT_PUBLIC_CLAWQL_SELF_SERVE_CHECKOUT: '1',
          NEXT_PUBLIC_CLAWQL_CHECKOUT_API: 'https://cloud.ontologiql.com/payments/checkout/session',
        },
        { hostedCheckoutOpen: true },
      ),
    ).toBe(true)

    expect(
      managedConsoleLoginUrl({ NEXT_PUBLIC_CLAWQL_CONSOLE_URL: 'https://cloud.ontologiql.com' }),
    ).toBe('https://cloud.ontologiql.com/login?next=%2F')
  })

  it('prebuild script exits non-zero when checkout/sign-up env vars are missing and zero when valid', () => {
    const waitlistRun = spawnSync(process.execPath, [scriptPath], {
      env: { PATH: process.env.PATH },
      encoding: 'utf8',
    })
    expect(waitlistRun.status).toBe(0)

    const missingEnvRun = spawnSync(process.execPath, [scriptPath], {
      env: {
        PATH: process.env.PATH,
        CLAWQL_TEST_HOSTED_CHECKOUT_OPEN: '1',
      },
      encoding: 'utf8',
    })
    expect(missingEnvRun.status).toBe(1)
    expect(missingEnvRun.stderr).toContain('NEXT_PUBLIC_SUPABASE_URL')
    expect(missingEnvRun.stderr).toContain('NEXT_PUBLIC_CLAWQL_CHECKOUT_API')

    const validProdRun = spawnSync(process.execPath, [scriptPath], {
      env: {
        PATH: process.env.PATH,
        CLAWQL_TEST_HOSTED_CHECKOUT_OPEN: '1',
        NEXT_PUBLIC_CLAWQL_PRODUCTION_SIGNUP: '1',
        NEXT_PUBLIC_SUPABASE_URL: 'https://proj.supabase.co',
        NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key',
        NEXT_PUBLIC_CLAWQL_CONSOLE_URL: 'https://cloud.ontologiql.com',
        NEXT_PUBLIC_CLAWQL_SELF_SERVE_CHECKOUT: '1',
        NEXT_PUBLIC_CLAWQL_CHECKOUT_API: 'https://cloud.ontologiql.com/payments/checkout/session',
      },
      encoding: 'utf8',
    })
    expect(validProdRun.status).toBe(0)
  })
})
