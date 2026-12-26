import { clsx } from 'clsx/lite'
import Image from 'next/image'
import type { ComponentProps } from 'react'

export function ClawQLHeroLogo({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div className={clsx('flex w-full max-w-xl items-center justify-center px-2', className)} {...props}>
      <Image
        src="/brand/clawql-wordmark-light.png"
        alt="Ontologiql"
        width={1005}
        height={342}
        className="h-auto w-full dark:hidden"
        priority
      />
      <Image
        src="/brand/clawql-wordmark-dark.png"
        alt=""
        width={1005}
        height={342}
        className="hidden h-auto w-full dark:block"
        aria-hidden="true"
        priority
      />
    </div>
  )
}
