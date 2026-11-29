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
    // Wire suites (*.wire.test.ts) need a full apps/dashboard install (next/server).
    // Run them via `npm run test:d6b-wire` (regulated-refusals d6b-wire job), not default `npm test`.
    include: ['src/**/*.test.ts', 'e2e-cloud/catalog/**/*.test.ts'],
    pool: 'forks',
  },
})
