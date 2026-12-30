/** Boots `audit-chain-append-worker.ts` with the `@` alias, as `two-server-worker-boot.mjs` does. */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createServer } from "vite";

const dashboardRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const server = await createServer({
  root: dashboardRoot,
  configFile: false,
  server: { middlewareMode: true, hmr: false, ws: false },
  appType: "custom",
  resolve: { alias: { "@": path.join(dashboardRoot, "src") } },
  optimizeDeps: { noDiscovery: true },
  logLevel: "silent",
});

await server.ssrLoadModule("/test-utils/audit-chain-append-worker.ts");
