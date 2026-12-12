import { Suspense } from 'react'

import { LoginForm } from '@/components/managed/LoginForm'
import { requireManagedConsole } from '@/lib/managed/require-managed'
import { listSsoProviders, loadSupabasePublicConfig, ssoProviderLabel } from '@/lib/managed/supabase-client'

export default function LoginPage() {
  requireManagedConsole()
  const configured = Boolean(loadSupabasePublicConfig())
  const providers = listSsoProviders().map((id) => ({ id, label: ssoProviderLabel(id) }))

  return (
    <Suspense
      fallback={
        <div className="flex min-h-dvh items-center justify-center bg-[var(--cloud-canvas)]">
          <p className="text-sm text-slate-600">Loading…</p>
        </div>
      }
    >
      <LoginForm supabaseConfigured={configured} ssoProviders={providers} />
    </Suspense>
  )
}
