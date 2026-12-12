#!/usr/bin/env node
/**
 * Production empty-org webServer for the anti-demo Playwright gate.
 *
 * - Starts a loopback Supabase `/auth/v1/user` stub with EMPTY_ORG claims
 * - Ensures a Next production build exists
 * - Spawns `next start` with NODE_ENV=production, managed surface, live data,
 *   no CLAWQL_E2E_HARNESS / CLAWQL_MANAGED_AUTH_MOCK (V1 refuse)
 * - No CLAWQL_ANTI_DEMO_EMPTY_ORG product bypass — layout resolves session via
 *   the stub + Playwright cookie only
 *
 * Playwright sets clawql-supabase-access-token = anti-demo-empty-org-token.
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const dashboardRoot = path.join(__dirname, '../..')
const port = Number(process.env.CLAWQL_ANTI_DEMO_PORT ?? '3042')
const stubPort = Number(process.env.CLAWQL_ANTI_DEMO_STUB_PORT ?? '3099')
const token = 'anti-demo-empty-org-token'

const emptyOrgUser = {
  id: 'user_empty_org_owner',
  email: 'owner@neworg.test',
  app_metadata: {
    role: 'Org admin',
    org_id: 'org_empty_new',
    org_name: 'New Organization',
    plan_label: 'Free plan',
  },
  user_metadata: {
    full_name: 'Empty Org Owner',
  },
}

function startSupabaseStub() {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${stubPort}`)
      if (req.method === 'GET' && url.pathname === '/auth/v1/user') {
        const auth = req.headers.authorization ?? ''
        const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : ''
        if (bearer !== token) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ msg: 'invalid claim' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(emptyOrgUser))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'not found' }))
    })
    server.listen(stubPort, '127.0.0.1', () => {
      console.error(`[anti-demo] supabase stub on http://127.0.0.1:${stubPort}`)
      resolve(server)
    })
    server.on('error', reject)
  })
}

async function ensureBuild() {
  const nextDir = path.join(dashboardRoot, '.next')
  if (existsSync(path.join(nextDir, 'BUILD_ID')) && process.env.CLAWQL_ANTI_DEMO_FORCE_BUILD !== '1') {
    console.error('[anti-demo] reusing existing .next build')
    return
  }
  console.error('[anti-demo] building Next production bundle…')
  await new Promise((resolve, reject) => {
    const child = spawn('npm', ['run', 'build'], {
      cwd: dashboardRoot,
      stdio: 'inherit',
      env: {
        ...process.env,
        NODE_ENV: 'production',
        CLAWQL_CONSOLE_SURFACE: 'managed',
        NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE: 'managed',
        NEXT_TELEMETRY_DISABLED: '1',
      },
    })
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`build exited ${code}`))))
  })
}

async function main() {
  const home = mkdtempSync(path.join(tmpdir(), 'clawql-anti-demo-'))
  const stub = await startSupabaseStub()
  await ensureBuild()

  const stubUrl = `http://127.0.0.1:${stubPort}`
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    PORT: String(port),
    HOSTNAME: '127.0.0.1',
    CLAWQL_HOME: home,
    CLAWQL_OBSIDIAN_VAULT_PATH: home,
    CLAWQL_CONSOLE_SURFACE: 'managed',
    NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE: 'managed',
    CLAWQL_MANAGED_DATA_SOURCE: 'live',
    CLAWQL_SUPABASE_URL: stubUrl,
    CLAWQL_SUPABASE_ANON_KEY: 'anti-demo-anon',
    NEXT_PUBLIC_SUPABASE_URL: stubUrl,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anti-demo-anon',
    CLAWQL_PENDING_STORE: 'sqlite',
    CLAWQL_WORM_ENABLED: '1',
    CLAWQL_WORM_LOCAL: 'memory',
    CLAWQL_WORM_REMOTE: 'memory',
    CLAWQL_WORM_RECONCILE_MS: '0',
    NEXT_TELEMETRY_DISABLED: '1',
  }
  // Production managed must not honor harness / mock (instrumentation refuses).
  delete env.CLAWQL_E2E_HARNESS
  delete env.CLAWQL_MANAGED_AUTH_MOCK
  delete env.CLAWQL_DESKTOP_MANAGED_FIXTURE
  delete env.CLAWQL_DESKTOP_MODE
  delete env.CLAWQL_MANAGED_ORG_ID
  delete env.CLAWQL_ANTI_DEMO_EMPTY_ORG

  // Docker runner still uses `next start` with output:standalone (warns, still serves).
  console.error(
    `[anti-demo] next start on http://127.0.0.1:${port} (NODE_ENV=production, supabase stub + cookie)`,
  )
  const child = spawn(
    'npx',
    ['next', 'start', '--port', String(port), '--hostname', '127.0.0.1'],
    {
      cwd: dashboardRoot,
      stdio: 'inherit',
      env,
    },
  )

  const shutdown = () => {
    child.kill('SIGTERM')
    stub.close()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  child.on('exit', (code) => {
    stub.close()
    process.exit(code ?? 1)
  })
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
