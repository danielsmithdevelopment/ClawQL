import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const dashboardRoot = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  root: dashboardRoot,
  resolve: {
    alias: {
      '@': path.join(dashboardRoot, 'src'),
    },
  },
  test: {
    environment: 'node',
    // Hosted mode refuses to rate limit without this secret. Tests for the missing case unset it.
    env: { CLAWQL_RATE_LIMIT_HMAC_SECRET: 'vitest-rate-limit-hmac-secret-0123456789abcdef' },
    // Wire suites need a full apps/dashboard install (next/server). `*.wire.test.ts`
    // also matches `**/*.test.ts`, so exclude them here; run via `npm run test:d6b-wire`.
    include: ['src/**/*.test.ts', 'e2e-cloud/catalog/**/*.test.ts'],
    exclude: [
      '**/node_modules/**',
      '**/e2e/**',
      'src/**/*.wire.test.ts',
    ],
    pool: 'forks',
  },
})
