'use client'

import { CheckoutOrgChoice } from '@/components/elements/checkout-org-choice'
import { type SelfServeCheckoutPlan } from '@/lib/checkout-plan'
import { hostedPricingCopy } from '@/lib/pricing'
import { hostedSelfServeCheckoutOpen } from '@/lib/pricing'
import {
  isSelfServeCheckoutConfigured,
  selfServeCheckoutApiUrl,
  selfServeCheckoutRedirectUrls,
} from '@/lib/self-serve-checkout'
import {
  CheckoutOrgChoiceRequiredError,
  type CheckoutOrgOption,
  signedInCheckoutHandoff,
} from '@/lib/signed-in-checkout'
import { clsx } from 'clsx/lite'
import { useState, type ComponentProps, type FormEvent } from 'react'
import { Button } from './button'

/** Self-serve Checkout form — POSTs to CPC `POST …/checkout/session` and redirects to Stripe. */
export function SelfServeCheckoutForm({
  className,
  checkoutPlan = 'pro',
  signedInAccessToken,
  ...props
}: ComponentProps<'form'> & {
  checkoutPlan?: SelfServeCheckoutPlan
  /** When set, load ClawQL org options and follow billing portal for active customers. */
  signedInAccessToken?: string
}) {
  const [orgName, setOrgName] = useState('')
  const [email, setEmail] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [orgChoices, setOrgChoices] = useState<CheckoutOrgOption[] | null>(null)
  const [orgChoiceValue, setOrgChoiceValue] = useState('__new_company__')
  const checkoutLive = hostedSelfServeCheckoutOpen && isSelfServeCheckoutConfigured()

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setError(null)
    const api = selfServeCheckoutApiUrl()
    if (!api) {
      setError('Checkout API is not configured.')
      return
    }
    const { successUrl, cancelUrl, billingReturnUrl } = selfServeCheckoutRedirectUrls()
    setPending(true)
    try {
      const accessToken = signedInAccessToken?.trim()
      if (accessToken) {
        const choice =
          orgChoices && orgChoiceValue !== '__new_company__'
            ? ({ type: 'existing', orgId: orgChoiceValue } as const)
            : orgChoices
              ? ({ type: 'new_company' } as const)
              : undefined
        try {
          const handoff = await signedInCheckoutHandoff({
            checkoutSessionApiUrl: api,
            accessToken,
            plan: checkoutPlan,
            orgName: orgName.trim(),
            ownerEmail: email.trim(),
            successUrl,
            cancelUrl,
            billingReturnUrl,
            choice,
          })
          window.location.assign(handoff.url)
          return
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
      }

      const res = await fetch(api, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          plan: checkoutPlan,
          orgName: orgName.trim(),
          ownerEmail: email.trim(),
          successUrl,
          cancelUrl,
          billingMode: 'stripe_checkout',
        }),
      })
      const body = (await res.json().catch(() => ({}))) as { url?: string; error?: string }
      if (!res.ok || !body.url) {
        setError(body.error || `Checkout failed (${res.status})`)
        return
      }
      window.location.assign(body.url)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error starting Checkout')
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
        {hostedPricingCopy.body} Checkout stays off until hosted pricing is announced.
      </p>
      {!choosingOrg ? (
        <>
          <label className="flex flex-col gap-1.5 text-sm/7">
            <span className="font-medium text-mist-950 dark:text-white">
              Organization name <span className="text-mist-600">(required)</span>
            </span>
            <input
              type="text"
              name="orgName"
              required
              autoComplete="organization"
              value={orgName}
              onChange={(ev) => setOrgName(ev.target.value)}
              placeholder="Acme Corp"
              className="rounded-lg border border-mist-950/15 bg-transparent px-3 py-2 text-mist-950 placeholder:text-mist-600 focus:border-mist-950 focus:outline-hidden dark:border-white/20 dark:text-white dark:placeholder:text-mist-400 dark:focus:border-white"
            />
          </label>
          <label className="flex flex-col gap-1.5 text-sm/7">
            <span className="font-medium text-mist-950 dark:text-white">
              Work email <span className="text-mist-600">(required)</span>
            </span>
            <input
              type="email"
              name="email"
              required
              autoComplete="email"
              value={email}
              onChange={(ev) => setEmail(ev.target.value)}
              placeholder="you@company.com"
              className="rounded-lg border border-mist-950/15 bg-transparent px-3 py-2 text-mist-950 placeholder:text-mist-600 focus:border-mist-950 focus:outline-hidden dark:border-white/20 dark:text-white dark:placeholder:text-mist-400 dark:focus:border-white"
            />
          </label>
        </>
      ) : (
        <CheckoutOrgChoice orgs={orgChoices ?? []} value={orgChoiceValue} onChange={setOrgChoiceValue} />
      )}
      {error ? (
        <p className="text-sm text-red-700 dark:text-red-300" role="alert">
          {error}
        </p>
      ) : null}
      <Button type="submit" color="dark/light" className="self-start" disabled={pending || !checkoutLive}>
        {pending
          ? 'Redirecting…'
          : choosingOrg
            ? 'Continue to billing'
            : checkoutLive
              ? 'Continue to checkout'
              : 'Checkout is off until hosted pricing is announced'}
      </Button>
    </form>
  )
}