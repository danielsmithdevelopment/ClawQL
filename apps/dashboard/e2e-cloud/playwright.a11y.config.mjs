import path from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig, devices } from "@playwright/test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const port = process.env.CLAWQL_A11Y_PORT ?? process.env.CLAWQL_ANTI_DEMO_PORT ?? "3044";
const baseURL = process.env.CLAWQL_CLOUD_E2E_BASE_URL ?? `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: path.join(__dirname, "specs/smoke"),
  testMatch: /t39-accessibility\.spec\.ts/,
  timeout: 180_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  workers: 1,
  repeatEach: 1,
  reporter: [
    ["list"],
    ["json", { outputFile: path.join(__dirname, "results/t39-a11y-results.json") }],
  ],
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer:
    process.env.CLAWQL_A11Y_START === "0"
      ? undefined
      : {
          command: "node e2e-cloud/helpers/anti-demo-webserver.mjs",
          cwd: path.join(__dirname, ".."),
          url: `${baseURL}/api/k8s/health`,
          reuseExistingServer: process.env.CLAWQL_A11Y_REUSE === "1",
          timeout: 600_000,
          env: {
            ...process.env,
            CLAWQL_ANTI_DEMO_PORT: port,
            CLAWQL_ANTI_DEMO_STUB_PORT: process.env.CLAWQL_ANTI_DEMO_STUB_PORT ?? "3101",
          },
        },
  projects: [
    {
      name: "a11y",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
