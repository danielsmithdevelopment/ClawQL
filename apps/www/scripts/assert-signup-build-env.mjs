#!/usr/bin/env node
/**
 * Build-time guard for apps/www production sign-up (T34 Step 5 / WEB-02).
 *
 * When real sign-up or self-serve checkout is enabled (or once T48 flips
 * `hostedSelfServeCheckoutOpen = true` in src/lib/pricing.ts), fails the build
 * loudly if any required production sign-up environment variable is missing or
 * invalid instead of silently shipping the waitlist form.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pricingPath = path.join(__dirname, '../src/lib/pricing.ts')

function isTruthy(value) {
  if (!value) return false
  const n = String(value).trim().toLowerCase()
  return n === '1' || n === 'true' || n === 'yes' || n === 'on'
}

function isValidHttpUrl(raw) {
  if (!raw || !String(raw).trim()) return false
  try {
    const parsed = new URL(String(raw).trim())
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function readHostedCheckoutOpen() {
  if (process.env.CLAWQL_TEST_HOSTED_CHECKOUT_OPEN !== undefined) {
    return isTruthy(process.env.CLAWQL_TEST_HOSTED_CHECKOUT_OPEN)
  }
  const src = fs.readFileSync(pricingPath, 'utf8')
  const match = /export\s+const\s+hostedSelfServeCheckoutOpen\s*=\s*(true|false)/.exec(src)
  if (!match) {
    throw new Error(`Could not determine hostedSelfServeCheckoutOpen in ${pricingPath}`)
  }
  return match[1] === 'true'
}

const pricesOpen = readHostedCheckoutOpen()
const prodSignupRequested = isTruthy(process.env.NEXT_PUBLIC_CLAWQL_PRODUCTION_SIGNUP)
const checkoutFlagOn = isTruthy(process.env.NEXT_PUBLIC_CLAWQL_SELF_SERVE_CHECKOUT)
const mustValidate = prodSignupRequested || checkoutFlagOn || pricesOpen

if (!mustValidate) {
  console.log('[signup-guard] Waitlist mode active (T48 hosted pricing not yet open).')
  process.exit(0)
}

const errors = []
if (prodSignupRequested && !pricesOpen) {
  errors.push(
    'NEXT_PUBLIC_CLAWQL_PRODUCTION_SIGNUP=1 cannot be enabled while hosted pricing (T48) is closed (hostedSelfServeCheckoutOpen=false).',
  )
}
if (!isValidHttpUrl(process.env.NEXT_PUBLIC_SUPABASE_URL)) {
  errors.push('Missing or invalid NEXT_PUBLIC_SUPABASE_URL (must be an https:// URL).')
}
if (!process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim()) {
  errors.push('Missing NEXT_PUBLIC_SUPABASE_ANON_KEY.')
}
if (!isValidHttpUrl(process.env.NEXT_PUBLIC_CLAWQL_CONSOLE_URL)) {
  errors.push('Missing or invalid NEXT_PUBLIC_CLAWQL_CONSOLE_URL (must be an https:// URL).')
}
if (!checkoutFlagOn) {
  errors.push('Hosted sign-up requires a paid plan: set NEXT_PUBLIC_CLAWQL_SELF_SERVE_CHECKOUT=1.')
}
if (!isValidHttpUrl(process.env.NEXT_PUBLIC_CLAWQL_CHECKOUT_API)) {
  errors.push('Missing or invalid NEXT_PUBLIC_CLAWQL_CHECKOUT_API (must be an https:// URL).')
}

if (errors.length > 0) {
  console.error('[signup-guard] Production sign-up build blocked due to missing/invalid settings:')
  for (const err of errors) {
    console.error(`  - ${err}`)
  }
  process.exit(1)
}

console.log('[signup-guard] Production sign-up settings verified.')
