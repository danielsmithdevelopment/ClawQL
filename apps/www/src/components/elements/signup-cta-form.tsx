'use client'

import { useSearchParams } from 'next/navigation'
import { Suspense, useMemo } from 'react'

import { SelfServeCheckoutForm } from '@/components/elements/self-serve-checkout-form'
import { SupabaseSignupForm } from '@/components/elements/supabase-signup-form'
import { WaitlistSignupForm } from '@/components/elements/waitlist-signup-form'
import { selfServeCheckoutPlanOrDefault, type SelfServeCheckoutPlan } from '@/lib/checkout-plan'
import { isSelfServeCheckoutConfigured } from '@/lib/self-serve-checkout'
import { isSupabaseAuthConfigured } from '@/lib/supabase-auth'

function SignupCtaFormBody({ className, checkoutPlan }: { className?: string; checkoutPlan: SelfServeCheckoutPlan }) {
  if (isSupabaseAuthConfigured()) {
    return <SupabaseSignupForm className={className} checkoutPlan={checkoutPlan} />
  }
  if (isSelfServeCheckoutConfigured()) {
    return <SelfServeCheckoutForm className={className} checkoutPlan={checkoutPlan} />
  }
  return <WaitlistSignupForm className={className} />
}

/**
 * Resolve `?plan=` on the client so `/signup` stays statically exportable
 * (Lighthouse / `output: 'export'` cannot await `searchParams` on the page).
 */
function SignupCtaFormFromQuery({
  className,
  checkoutPlan: checkoutPlanProp,
}: {
  className?: string
  checkoutPlan?: SelfServeCheckoutPlan
}) {
  const searchParams = useSearchParams()
  const checkoutPlan = useMemo(() => {
    if (checkoutPlanProp) return checkoutPlanProp
    return selfServeCheckoutPlanOrDefault(searchParams.get('plan'))
  }, [checkoutPlanProp, searchParams])

  return <SignupCtaFormBody className={className} checkoutPlan={checkoutPlan} />
}

/**
 * Signup CTA priority:
 * 1. Supabase Auth account form when public Supabase env is set (optional Checkout handoff)
 * 2. Stripe Checkout-only form when self-serve is configured without Supabase
 * 3. FormSubmit waitlist
 */
export function SignupCtaForm({
  className,
  checkoutPlan,
}: {
  className?: string
  checkoutPlan?: SelfServeCheckoutPlan
}) {
  return (
    <Suspense
      fallback={
        <SignupCtaFormBody className={className} checkoutPlan={checkoutPlan ?? selfServeCheckoutPlanOrDefault(null)} />
      }
    >
      <SignupCtaFormFromQuery className={className} checkoutPlan={checkoutPlan} />
    </Suspense>
  )
}
