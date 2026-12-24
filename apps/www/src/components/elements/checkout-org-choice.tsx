'use client'

import type { CheckoutOrgOption } from '@/lib/signed-in-checkout'
import { clsx } from 'clsx/lite'

type CheckoutOrgChoiceProps = {
  orgs: CheckoutOrgOption[]
  value: string
  onChange: (value: string) => void
  className?: string
}

/** Ontologiql org picker for signed-in checkout (existing org or new company). */
export function CheckoutOrgChoice({ orgs, value, onChange, className }: CheckoutOrgChoiceProps) {
  if (orgs.length === 0) return null
  return (
    <fieldset className={clsx('flex flex-col gap-3 text-sm/7', className)}>
      <legend className="font-medium text-mist-950 dark:text-white">
        Choose an Ontologiql organization or start a new company
      </legend>
      {orgs.map((org) => (
        <label key={org.orgId} className="flex cursor-pointer items-start gap-2">
          <input
            type="radio"
            name="checkoutOrgChoice"
            className="mt-1"
            checked={value === org.orgId}
            onChange={() => onChange(org.orgId)}
          />
          <span>
            <span className="font-medium text-mist-950 dark:text-white">{org.displayName}</span>
            <span className="block text-mist-600 dark:text-mist-400">Organization id: {org.orgId}</span>
          </span>
        </label>
      ))}
      <label className="flex cursor-pointer items-start gap-2">
        <input
          type="radio"
          name="checkoutOrgChoice"
          className="mt-1"
          checked={value === '__new_company__'}
          onChange={() => onChange('__new_company__')}
        />
        <span className="font-medium text-mist-950 dark:text-white">New company</span>
      </label>
    </fieldset>
  )
}