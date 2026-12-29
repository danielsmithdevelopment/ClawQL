/**
 * A hosted production console with a stateful sign-in service behind it, for tests that
 * need real people, real sessions and real routes on the screens.
 *
 * Uses the `.next` build the anti-demo web server already made.
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { startSupabaseAuthFake } from '../../src/test-utils/supabase-auth-fake'

const dashboardRoot = path.join(__dirname, '../..')

/** The workspace packages are ESM, and Playwright loads specs as CommonJS. */
function runModule(script: string, input: unknown, env: NodeJS.ProcessEnv): void {
  execFileSync(
    process.execPath,
    ['--input-type=module', '-e', script, JSON.stringify(input)],
    { cwd: dashboardRoot, env, stdio: ['ignore', 'ignore', 'inherit'] },
  )
}

export async function startHostedConsole(port: number, extraEnv: Record<string, string> = {}) {
  const auth = await startSupabaseAuthFake()
  const root = mkdtempSync(path.join(tmpdir(), 'clawql-hosted-console-'))
  const home = path.join(root, 'home')
  const origin = `http://localhost:${port}`
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: 'production',
    CLAWQL_HOME: home,
    CLAWQL_OBSIDIAN_VAULT_PATH: home,
    CLAWQL_CONSOLE_SURFACE: 'managed',
    NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE: 'managed',
    CLAWQL_MANAGED_DATA_SOURCE: 'live',
    CLAWQL_MANAGED_MULTI_TENANT: '1',
    CLAWQL_MANAGED_HOSTING: '1',
    CLAWQL_CREDITS_ENABLED: '1',
    CLAWQL_CONSOLE_ORIGIN: origin,
    CLAWQL_PASSKEY_RP_ID: 'localhost',
    CLAWQL_RATE_LIMIT_HMAC_SECRET: 'hosted-console-test-secret-0123456789abcdef',
    CLAWQL_ERASURE_TOMBSTONES_PATH: path.join(root, 'erased', 'tombstones.jsonl'),
    CLAWQL_PENDING_STORE: 'sqlite',
    CLAWQL_WORM_ENABLED: '1',
    CLAWQL_WORM_LOCAL: 'memory',
    CLAWQL_WORM_REMOTE: 'memory',
    CLAWQL_WORM_RECONCILE_MS: '0',
    NEXT_PUBLIC_SUPABASE_URL: auth.baseUrl,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: auth.anonKey,
    CLAWQL_SUPABASE_URL: auth.baseUrl,
    CLAWQL_SUPABASE_ANON_KEY: auth.anonKey,
    CLAWQL_SUPABASE_SERVICE_ROLE_KEY: auth.serviceKey,
    NEXT_TELEMETRY_DISABLED: '1',
    ...extraEnv,
  }
  const child = spawn('npx', ['next', 'start', '--port', String(port)], {
    cwd: dashboardRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  })
  let log = ''
  child.stdout.on('data', (d) => (log += d))
  child.stderr.on('data', (d) => (log += d))
  const deadline = Date.now() + 60_000
  for (;;) {
    const up = await fetch(`${origin}/login`).then(
      (r) => r.ok,
      () => false,
    )
    if (up) break
    if (child.exitCode !== null || Date.now() > deadline) {
      throw new Error(`hosted console did not start:\n${log.slice(-4000)}`)
    }
    await new Promise((r) => setTimeout(r, 300))
  }

  return {
    auth,
    env,
    home,
    origin,
    log: () => log,
    /** A company whose admin signed up with a password. */
    async addCompany(input: { orgId: string; name: string; email: string; password: string; fullName: string; planId?: string }) {
      const user = auth.addUser({
        email: input.email,
        password: input.password,
        app_metadata: { org_id: input.orgId, org_name: input.name, role: 'Billing admin', plan_label: 'Team plan' },
        user_metadata: { full_name: input.fullName },
      })
      runModule(
        `import { createOrg } from 'clawql-payments'
         await createOrg(JSON.parse(process.argv[1]), process.env)`,
        {
          orgId: input.orgId,
          displayName: input.name,
          billingAdminTenantId: user.id,
          billingAdminEmail: input.email,
          planId: input.planId ?? 'internal',
        },
        env,
      )
      return user
    },
    userId(email: string): string {
      return auth.users().find((u) => u.email === email)!.id
    },
    /** Changes waiting for a person, as an agent would leave them. */
    parkChanges(orgId: string, operationIds: readonly string[]): void {
      runModule(
        `import { parkMandateExecute } from 'clawql-api'
         const { home, operationIds } = JSON.parse(process.argv[1])
         for (const operationId of operationIds) {
           await parkMandateExecute({
             operationId,
             args: { id: operationId },
             risk: { level: 'HIGH', policy: 'mandate', source: 'spec-default', reason: 'test' },
             home,
           })
         }`,
        { home: path.join(home, 'orgs', orgId), operationIds },
        env,
      )
    },
    async stop() {
      if (child.pid && child.exitCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve))
        process.kill(-child.pid, 'SIGTERM')
        await exited
      }
      await auth.close()
    },
  }
}

export type HostedConsole = Awaited<ReturnType<typeof startHostedConsole>>
