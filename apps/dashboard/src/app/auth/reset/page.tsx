import { Suspense } from 'react'

import { ResetPasswordForm } from '@/components/managed/ResetPasswordForm'
import { requireManagedConsole } from '@/lib/managed/require-managed'
import { loadSupabasePublicConfig } from '@/lib/managed/supabase-client'

export default function ResetPasswordPage() {
  requireManagedConsole()
  const configured = Boolean(loadSupabasePublicConfig())

  return (
    <Suspense
      fallback={
        <div className="flex min-h-dvh items-center justify-center bg-[var(--cloud-canvas)]">
          <p className="text-sm text-slate-600">Loading…</p>
        </div>
      }
    >
      <ResetPasswordForm supabaseConfigured={configured} />
    </Suspense>
  )
}
