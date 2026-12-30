import { clsx } from 'clsx/lite'
import Image from 'next/image'
import type { ComponentProps } from 'react'

const WORDMARK = {
  width: 426,
  height: 105,
} as const

export function ClawQLLogo({ className, ...props }: ComponentProps<'span'>) {
  return (
    <span className={clsx('inline-flex shrink-0 items-center', className)} {...props}>
      <Image
        src="/brand/clawql-wordmark-light.png"
        alt="Ontologiql"
        width={WORDMARK.width}
        height={WORDMARK.height}
        className="h-8 w-auto dark:hidden"
        priority
      />
      <Image
        src="/brand/clawql-wordmark-dark.png"
        alt=""
        width={WORDMARK.width}
        height={WORDMARK.height}
        className="hidden h-8 w-auto dark:block"
        aria-hidden="true"
        priority
      />
    </span>
  )
}
