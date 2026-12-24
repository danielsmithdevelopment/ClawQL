import { competitiveHeadline, competitiveSummary } from '@/lib/competitive-pricing'
import { clsx } from 'clsx/lite'
import type { ComponentProps } from 'react'
import { Section } from '../elements/section'

export function CompetitivePricingSection({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div className={clsx('flex flex-col gap-8', className)} {...props}>
      <Section
        id="competitive"
        eyebrow="Hosted"
        headline={competitiveHeadline}
        subheadline={<p>{competitiveSummary}</p>}
      />
    </div>
  )
}
