/**
 * Boots `two-server-ops-worker.ts` inside an isolated Node child process using
 * Vite's ESM SSR module loader (matching `apps/dashboard/vitest.config.ts`).
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createServer } from "vite";

const here = path.dirname(fileURLToPath(import.meta.url));
const dashboardRoot = path.resolve(here, "..");

const server = await createServer({
  root: dashboardRoot,
  configFile: false,
  server: { middlewareMode: true, hmr: false, ws: false },
  appType: "custom",
  resolve: {
    alias: {
      "@": path.join(dashboardRoot, "src"),
    },
  },
  ssr: {
    noExternal: [],
  },
  optimizeDeps: {
    noDiscovery: true,
  },
  logLevel: "silent",
});

try {
  const mod = await server.ssrLoadModule("/test-utils/two-server-ops-worker.ts");
  await mod.startTwoServerOpsWorker({
    onShutdown: async () => {
      await server.close();
    },
  });
} catch (cause) {
  await server.close().catch(() => undefined);
  console.error(cause);
  process.exit(1);
}
