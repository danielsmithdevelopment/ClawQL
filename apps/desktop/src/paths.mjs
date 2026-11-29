import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

export const DASHBOARD_PORT = 3040
export const BRIDGE_PORT = 8787

/** Per-launch token for dashboard /api (audit 8.02). */
export function mintDesktopApiToken() {
  return randomBytes(32).toString('base64url')
}

/** `import.meta.url` of `src/main.mjs` — URL `..` is the file's directory parent. */
export function repoRootFromMain(mainUrl) {
  return resolve(fileURLToPath(new URL('../../..', mainUrl)))
}

export function desktopRootFromMain(mainUrl) {
  return resolve(fileURLToPath(new URL('..', mainUrl)))
}

export function clawqlHome() {
  return process.env.CLAWQL_OBSIDIAN_VAULT_PATH?.trim() || join(homedir(), '.ClawQL')
}

export async function ensureClawqlHome() {
  const home = clawqlHome()
  for (const sub of ['Memory', 'Dashboard/chats', 'Dashboard/logs', 'vault']) {
    await mkdir(join(home, sub), { recursive: true })
  }
  return home
}

export function desktopServiceEnv(home) {
  const managedFixture =
    process.env.CLAWQL_DESKTOP_MANAGED_FIXTURE === '1' ||
    process.env.CLAWQL_CONSOLE_SURFACE === 'managed'
  // AA4: token is in process env — same-OS-user agent shells can read it (Z4 class).
  // Prefer sandboxed agents or approve from another device for regulated installs.
  const desktopToken =
    process.env.CLAWQL_DESKTOP_API_TOKEN?.trim() || mintDesktopApiToken()

  return {
    ...process.env,
    CLAWQL_DESKTOP_MODE: '1',
    NEXT_PUBLIC_CLAWQL_DESKTOP_MODE: '1',
    CLAWQL_DESKTOP_API_TOKEN: desktopToken,
    CLAWQL_DASHBOARD_ALLOWED_HOSTS: '127.0.0.1,localhost',
    CLAWQL_DASHBOARD_ALLOW_K8S_SYNC: '0',
    CLAWQL_OBSIDIAN_VAULT_PATH: home,
    CLAWQL_DASHBOARD_OPENCLAW_CHAT_URL: `http://127.0.0.1:${BRIDGE_PORT}/v1/chat`,
    CLAWQL_DASHBOARD_CHAT_STREAM: process.env.CLAWQL_DASHBOARD_CHAT_STREAM ?? '1',
    OPENCLAW_CHAT_BRIDGE_PORT: String(BRIDGE_PORT),
    PORT: String(DASHBOARD_PORT),
    HOSTNAME: '127.0.0.1',
    // V1: production managed refuses CLAWQL_DESKTOP_MANAGED_FIXTURE / mock.
    // Local PhoneApprove fixture stays non-production only.
    NODE_ENV: managedFixture ? 'development' : 'production',
    // Opt-in PhoneApprove / managed Review surface for local desktop (no cloud auth).
    ...(managedFixture
      ? {
          CLAWQL_CONSOLE_SURFACE: 'managed',
          CLAWQL_DESKTOP_MANAGED_FIXTURE: '1',
          CLAWQL_MANAGED_AUTH_MOCK: '1',
        }
      : {}),
  }
}

export function waitForHttp(url, timeoutMs = 120_000) {
  const started = Date.now()
  return new Promise((resolvePromise, reject) => {
    const tick = () => {
      fetch(url)
        .then((res) => {
          if (res.ok || res.status < 500) resolvePromise()
          else if (Date.now() - started > timeoutMs) reject(new Error(`Timeout waiting for ${url}`))
          else setTimeout(tick, 400)
        })
        .catch(() => {
          if (Date.now() - started > timeoutMs) reject(new Error(`Timeout waiting for ${url}`))
          else setTimeout(tick, 400)
        })
    }
    tick()
  })
}
