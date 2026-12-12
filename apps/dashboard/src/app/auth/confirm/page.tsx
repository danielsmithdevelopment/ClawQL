import { Suspense } from 'react'

import { AuthCallbackClient } from '@/components/managed/AuthCallbackClient'
import { requireManagedConsole } from '@/lib/managed/require-managed'

export default function AuthConfirmPage() {
  requireManagedConsole()
  return (
    <Suspense
      fallback={
        <div className="flex min-h-dvh items-center justify-center bg-[var(--cloud-canvas)] px-4">
          <p className="text-sm text-slate-600">Finishing sign-in…</p>
        </div>
      }
    >
      <AuthCallbackClient />
    </Suspense>
  )
}
