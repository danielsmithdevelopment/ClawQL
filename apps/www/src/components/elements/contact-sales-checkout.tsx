'use client'

import { clsx } from 'clsx/lite'
import type { ComponentProps } from 'react'
import { ButtonLink } from './button'
import { site } from '@/lib/site'

/** Shown when `?plan=` is not a self-serve Checkout tier (IDP / unknown). */
export function ContactSalesCheckout({
  className,
  requestedPlan,
  ...props
}: ComponentProps<'div'> & { requestedPlan?: string | null }) {
  const hint = requestedPlan?.trim()
  return (
    <div
      className={clsx(
        'flex w-full max-w-md flex-col gap-4 rounded-2xl bg-white p-6 text-left inset-ring-1 inset-ring-black/10 dark:bg-white/10 dark:inset-ring-white/10',
        className,
      )}
      {...props}
    >
      <p className="text-sm/7 text-mist-700 dark:text-mist-300">
        {hint ? (
          <>
            <span className="font-medium text-mist-950 dark:text-white">{hint}</span> is not available via
            self-serve Checkout. Contact sales for IDP and enterprise tiers, or start with a gateway plan.
          </>
        ) : (
          <>
            That plan is not available via self-serve Checkout. Contact sales for IDP and enterprise tiers, or start
            with a gateway plan.
          </>
        )}
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <ButtonLink href={site.urls.contact}>Contact sales</ButtonLink>
        <ButtonLink href={`${site.urls.signup}?plan=developer`} color="light">
          Developer signup
        </ButtonLink>
      </div>
    </div>
  )
}
