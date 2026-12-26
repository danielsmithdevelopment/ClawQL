/**
 * Boots `backup-restore-probe.ts` via Vite SSR loader (same pattern as `two-server-worker-boot.mjs`).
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
  const mod = await server.ssrLoadModule("/test-utils/backup-restore-probe.ts");
  await mod.runRestoreProbe();
  await server.close();
} catch (cause) {
  await server.close().catch(() => undefined);
  console.error(cause);
  process.exit(1);
}
