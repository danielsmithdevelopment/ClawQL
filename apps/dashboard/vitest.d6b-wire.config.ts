import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const dashboardRoot = path.dirname(fileURLToPath(import.meta.url));

/** D6b wire suites — needs full apps/dashboard install (next/server). */
export default defineConfig({
  root: dashboardRoot,
  resolve: {
    alias: {
      "@": path.join(dashboardRoot, "src"),
    },
  },
  test: {
    environment: "node",
    // Hosted mode refuses to rate limit without this secret. Tests for the missing case unset it.
    env: { CLAWQL_RATE_LIMIT_HMAC_SECRET: "vitest-rate-limit-hmac-secret-0123456789abcdef" },
    include: ["src/**/*.wire.test.ts"],
    pool: "forks",
  },
});
