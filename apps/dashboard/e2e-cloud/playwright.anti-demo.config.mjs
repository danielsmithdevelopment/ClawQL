import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { defineConfig, devices } from '@playwright/test'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
// Pin before importing harness helpers (waitForServer defaults to :3040 otherwise).
if (!process.env.CLAWQL_CLOUD_E2E_BASE_URL) {
  process.env.CLAWQL_CLOUD_E2E_BASE_URL = 'http://127.0.0.1:3042'
}
if (!process.env.CLAWQL_ANTI_DEMO_PORT) {
  process.env.CLAWQL_ANTI_DEMO_PORT = '3042'
}
const baseURL = process.env.CLAWQL_CLOUD_E2E_BASE_URL

/**
 * Production empty-org anti-demo gate (launch blocker).
 * Separate from the 202-catalog Acme fixture suite — see helpers/anti-demo.ts.
 *
 * Run:
 *   npm run test:e2e:cloud:anti-demo --prefix apps/dashboard
 */
export default defineConfig({
  testDir: path.join(__dirname, 'specs/anti-demo'),
  timeout: 300_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  workers: 1,
  repeatEach: 1,
  reporter: [
    ['list'],
    ['json', { outputFile: path.join(__dirname, 'results/anti-demo-results.json') }],
  ],
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  webServer:
    process.env.CLAWQL_ANTI_DEMO_START === '0'
      ? undefined
      : {
          command: 'node e2e-cloud/helpers/anti-demo-webserver.mjs',
          cwd: path.join(__dirname, '..'),
          // `/` dies without a session cookie under production managed — probe health instead.
          url: `${baseURL}/api/k8s/health`,
          reuseExistingServer: process.env.CLAWQL_ANTI_DEMO_REUSE === '1',
          timeout: 600_000,
        },
  projects: [
    {
      name: 'anti-demo',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
})
