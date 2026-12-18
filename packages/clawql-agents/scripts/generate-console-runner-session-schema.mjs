#!/usr/bin/env node
/**
 * Regenerate schemas/console-runner-session.protocol.v1.json from Effect Schema.
 *
 *   npm run generate:console-runner-schema
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const writer = join(root, "scripts/write-console-runner-session-schema.ts");
const result = spawnSync("npx", ["tsx", writer], {
  cwd: root,
  stdio: "inherit",
  shell: false,
});
process.exit(result.status ?? 1);
