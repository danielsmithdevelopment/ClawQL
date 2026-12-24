import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const configDir = dirname(fileURLToPath(import.meta.url));
/** CJS `main` — same file `graphql-compose` resolves; avoids Vitest loading `index.mjs` alongside it (#138, #149). */
const graphqlMain = createRequire(import.meta.url).resolve("graphql");

export default defineConfig({
  /** Keep globs and `node_modules` resolution anchored to the repo even if `cwd` differs (CI, tooling). */
  root: configDir,
  resolve: {
    dedupe: ["graphql"],
    alias: {
      graphql: graphqlMain,
      "clawql-api/graphql/in-process-execute": `${configDir}/packages/clawql-api/src/graphql/in-process-execute.ts`,
    },
  },
  test: {
    environment: "node",
    /** Classify risk without refusing execute (Slack/Onyx POST fixtures). */
    env: {
      CLAWQL_OPERATION_RISK_ENFORCE: "0",
      /**
       * Catalog defaults on in production (Ready LOAD=db). Vitest must opt out so
       * a shared `$CLAWQL_HOME/catalog.sqlite` from one fixture does not short-
       * circuit later suites that change CLAWQL_SPEC_PATHS / providers.
       * Catalog unit tests set CLAWQL_CATALOG_SQLITE=1 themselves.
       */
      CLAWQL_CATALOG_SQLITE: "0",
    },
    include: [
      "src/**/*.test.ts",
      "packages/mcp-grpc-transport/src/**/*.test.ts",
      "packages/clawql-merkle/src/**/*.test.ts",
      "packages/clawql-gdp/src/**/*.test.ts",
      "packages/clawql-audit/src/**/*.test.ts",
      "packages/clawql-observability/src/**/*.test.ts",
      "packages/clawql-analytics/src/**/*.test.ts",
      "packages/clawql-observability/worker/src/**/*.test.ts",
      "packages/clawql-agents/src/**/*.test.ts",
      "packages/clawql-core/src/**/*.test.ts",
      "packages/clawql-api/src/**/*.test.ts",
      "packages/clawql-auth/src/**/*.test.ts",
      "packages/clawql-memory/src/**/*.test.ts",
      "packages/clawql-ontology/src/**/*.test.ts",
      "packages/clawql-documents/src/**/*.test.ts",
      "packages/clawql-automation/src/**/*.test.ts",
      "packages/clawql-sandbox/src/**/*.test.ts",
      "packages/clawql-supabase/src/**/*.test.ts",
      "packages/clawql-network/src/**/*.test.ts",
      "packages/clawql-mcp-events/src/**/*.test.ts",
      "packages/clawql-data/src/**/*.test.ts",
      "packages/clawql-ouroboros/src/**/*.test.ts",
      "packages/clawql-operator/src/**/*.test.ts",
      "packages/clawql-inference/src/**/*.test.ts",
      "packages/openbench-dataset/src/**/*.test.ts",
      "packages/clawql-payments/src/**/*.test.ts",
      "packages/clawql-providers/src/**/*.test.ts",
      "scripts/ops/stripe-setup.test.mjs",
      "scripts/launch-claims-limits.test.mjs",
      "packages/clawql-release/src/**/*.test.ts",
      "packages/panguard-mcp-bridge/src/**/*.test.ts",
      "packages/clawql-harness/src/**/*.test.ts",
      "packages/clawql-web/src/**/*.test.ts",
      "packages/clawql-tee/src/**/*.test.ts",
      "packages/mcp-api-adapter/src/**/*.test.ts",
      "scripts/kubernetes/**/*.test.ts",
      "apps/www/src/lib/**/*.test.ts",
    ],
    exclude: [
      "**/node_modules/**",
      "**/*.e2e.test.ts",
      "**/*.live.test.ts",
      "packages/mcp-api-adapter/node_modules/**",
    ],
    /** Avoid worker RPC teardown races when HTTP servers + fetch leave sockets pending. */
    teardownTimeout: 30_000,
    /** HTTP/MCP tests log to stderr; intercepting console queues onUserConsoleLog RPC that can race worker exit. */
    disableConsoleIntercept: true,
    pool: "forks",
    coverage: {
      provider: "v8",
      reporter: ["text", "text-summary", "html"],
      include: [
        "src/**/*.ts",
        "packages/mcp-grpc-transport/src/**/*.ts",
        "packages/clawql-core/src/**/*.ts",
        "packages/clawql-api/src/**/*.ts",
        "packages/clawql-memory/src/**/*.ts",
        "packages/clawql-automation/src/**/*.ts",
        "packages/clawql-ouroboros/src/**/*.ts",
        "packages/panguard-mcp-bridge/src/**/*.ts",
        "packages/clawql-audit/src/**/*.ts",
        "packages/mcp-api-adapter/src/**/*.ts",
      ],
      exclude: [
        "src/**/*.test.ts",
        "packages/mcp-grpc-transport/src/**/*.test.ts",
        "packages/clawql-core/src/**/*.test.ts",
        "packages/clawql-api/src/**/*.test.ts",
        "packages/clawql-automation/src/**/*.test.ts",
        "packages/clawql-ouroboros/src/**/*.test.ts",
        "packages/panguard-mcp-bridge/src/**/*.test.ts",
        "packages/clawql-audit/src/**/*.test.ts",
        "packages/mcp-api-adapter/src/**/*.test.ts",
        "packages/mcp-api-adapter/src/**/*.e2e.test.ts",
        "src/test-utils/**",
        "src/swagger2openapi.d.ts",
      ],
    },
  },
});
