'use client'

import { CheckoutOrgChoice } from '@/components/elements/checkout-org-choice'
import { type SelfServeCheckoutPlan } from '@/lib/checkout-plan'
import { hostedPricingCopy } from '@/lib/pricing'
import {
  isSignupStripeCheckoutActive,
  selfServeCheckoutApiUrl,
  selfServeCheckoutRedirectUrls,
} from '@/lib/self-serve-checkout'
import {
  CheckoutOrgChoiceRequiredError,
  type CheckoutOrgOption,
  signedInCheckoutHandoff,
} from '@/lib/signed-in-checkout'
import { isThrowawaySignupEmail, normalizeSignupEmail } from '@/lib/signup-guard'
import { supabaseSignUpWithPassword, type SupabaseAuthSession } from '@/lib/supabase-auth'
import { clsx } from 'clsx/lite'
import { useState, type ComponentProps, type FormEvent } from 'react'
import { Button } from './button'

/** Managed account signup via Supabase Auth; optional Stripe Checkout handoff. */
export function SupabaseSignupForm({
  className,
  checkoutPlan = 'pro',
  ...props
}: ComponentProps<'form'> & { checkoutPlan?: SelfServeCheckoutPlan }) {
  const [orgName, setOrgName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [authSession, setAuthSession] = useState<SupabaseAuthSession | null>(null)
  const [orgChoices, setOrgChoices] = useState<CheckoutOrgOption[] | null>(null)
  const [orgChoiceValue, setOrgChoiceValue] = useState('__new_company__')
  const checkoutReady = isSignupStripeCheckoutActive()

  async function redirectToStripeHandoff(session: { accessToken: string; email?: string }) {
    const api = selfServeCheckoutApiUrl()
    if (!api) {
      setError('Checkout API is not configured.')
      return
    }
    const { successUrl, cancelUrl, billingReturnUrl } = selfServeCheckoutRedirectUrls()
    const choice =
      orgChoiceValue === '__new_company__'
        ? ({ type: 'new_company' } as const)
        : ({ type: 'existing', orgId: orgChoiceValue } as const)
    const handoff = await signedInCheckoutHandoff({
      checkoutSessionApiUrl: api,
      accessToken: session.accessToken,
      plan: checkoutPlan,
      orgName: orgName.trim(),
      ownerEmail: (session.email ?? email).trim(),
      successUrl,
      cancelUrl,
      billingReturnUrl,
      choice: orgChoices ? choice : undefined,
    })
    window.location.assign(handoff.url)
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setError(null)
    setPending(true)
    try {
      if (orgChoices && authSession) {
        await redirectToStripeHandoff(authSession)
        return
      }

      if (!checkoutReady) {
        setError('Hosted sign-up requires an active paid plan. Join the early-access waitlist instead.')
        return
      }

      const normalizedEmail = normalizeSignupEmail(email)
      if (isThrowawaySignupEmail(normalizedEmail)) {
        setError('Disposable or throwaway email addresses are not allowed. Use a permanent work email.')
        return
      }

      const api = selfServeCheckoutApiUrl()
      if (!api) {
        setError('Checkout API is not configured.')
        return
      }

      const session = await supabaseSignUpWithPassword({
        email: normalizedEmail,
        password,
      })

      setAuthSession(session)
      try {
        await redirectToStripeHandoff(session)
      } catch (err) {
        if (err instanceof CheckoutOrgChoiceRequiredError) {
          setOrgChoices(err.orgs)
          if (err.orgs.length === 1) {
            setOrgChoiceValue(err.orgs[0]!.orgId)
          }
          return
        }
        throw err
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Signup failed')
    } finally {
      setPending(false)
    }
  }

  const choosingOrg = Boolean(orgChoices?.length)

  return (
    <form
      onSubmit={onSubmit}
      className={clsx(
        'flex w-full max-w-md flex-col gap-4 rounded-2xl bg-white p-6 text-left inset-ring-1 inset-ring-black/10 dark:bg-white/10 dark:inset-ring-white/10',
        className,
      )}
      {...props}
    >
      <p className="text-sm/7 text-mist-700 dark:text-mist-300">
        Create your Ontologiql account
        {checkoutReady ? ` — ${hostedPricingCopy.body}` : ` — ${hostedPricingCopy.body}`}
      </p>
      {!choosingOrg ? (
        <>
          <label className="flex flex-col gap-1.5 text-sm/7">
            <span className="font-medium text-mist-950 dark:text-white">Organization name</span>
            <input
              type="text"
              name="orgName"
              required
              autoComplete="organization"
              value={orgName}
              onChange={(ev) => setOrgName(ev.target.value)}
              placeholder="Acme Corp"
              className="rounded-lg border border-black/10 bg-white px-3 py-2 text-mist-950 dark:border-white/10 dark:bg-black/20 dark:text-white"
            />
          </label>
          <label className="flex flex-col gap-1.5 text-sm/7">
            <span className="font-medium text-mist-950 dark:text-white">Work email</span>
            <input
              type="email"
              name="email"
              required
              autoComplete="email"
              value={email}
              onChange={(ev) => setEmail(ev.target.value)}
              placeholder="you@company.com"
              className="rounded-lg border border-black/10 bg-white px-3 py-2 text-mist-950 dark:border-white/10 dark:bg-black/20 dark:text-white"
            />
          </label>
          <label className="flex flex-col gap-1.5 text-sm/7">
            <span className="font-medium text-mist-950 dark:text-white">Password</span>
            <input
              type="password"
              name="password"
              required
              minLength={8}
              autoComplete="new-password"
              value={password}
              onChange={(ev) => setPassword(ev.target.value)}
              className="rounded-lg border border-black/10 bg-white px-3 py-2 text-mist-950 dark:border-white/10 dark:bg-black/20 dark:text-white"
            />
          </label>
        </>
      ) : (
        <CheckoutOrgChoice orgs={orgChoices ?? []} value={orgChoiceValue} onChange={setOrgChoiceValue} />
      )}
      {error ? (
        <p className="text-sm text-red-600 dark:text-red-400" role="alert">
          {error}
        </p>
      ) : null}
      <Button type="submit" disabled={pending} className="w-full">
        {pending
          ? choosingOrg
            ? 'Redirecting…'
            : 'Creating account…'
          : choosingOrg
            ? 'Continue to billing'
            : checkoutReady
              ? 'Create account & checkout'
              : 'Create account'}
      </Button>
    </form>
  )
}