import { NextResponse } from 'next/server'

import { isManagedConsole } from '@/lib/console-surface'
import { k8sSyncAllowed } from '@/lib/k8s-dashboard-auth'
import { kubectlVersionOk } from '@/lib/k8s-sync'

export const runtime = 'nodejs'

/** Self-hosted only: every call starts a kubectl process. Liveness is `/api/healthz`. */
export async function GET() {
  if (isManagedConsole()) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  const kubectl = await kubectlVersionOk()
  return NextResponse.json({
    kubectl,
    syncAllowed: k8sSyncAllowed(),
  })
}
