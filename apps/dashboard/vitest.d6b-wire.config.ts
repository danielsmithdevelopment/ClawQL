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
    include: ["src/**/*.wire.test.ts"],
    pool: "forks",
  },
});
