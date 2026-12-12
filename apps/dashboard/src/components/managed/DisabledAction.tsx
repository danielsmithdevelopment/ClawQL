'use client'

import type { ComponentProps, ReactNode } from 'react'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

type ButtonProps = ComponentProps<typeof Button>

/**
 * Explicitly non-interactive control with a visible UX reason (title + optional hint).
 * Use when a console action is intentionally deferred for go-live.
 */
export function DisabledAction({
  reason,
  children,
  className,
  variant = 'outline',
  size,
  asLink = false,
  'data-testid': testId,
}: {
  reason: string
  children: ReactNode
  className?: string
  variant?: ButtonProps['variant']
  size?: ButtonProps['size']
  /** Render as a muted text control instead of a Button. */
  asLink?: boolean
  'data-testid'?: string
}) {
  if (asLink) {
    return (
      <button
        type="button"
        disabled
        title={reason}
        aria-disabled="true"
        data-testid={testId}
        className={cn('cursor-not-allowed text-slate-400', className)}
      >
        {children}
      </button>
    )
  }
  return (
    <Button
      type="button"
      variant={variant}
      size={size}
      disabled
      title={reason}
      aria-disabled="true"
      data-testid={testId}
      className={className}
    >
      {children}
    </Button>
  )
}
