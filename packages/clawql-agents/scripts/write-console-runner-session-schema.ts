import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_SCHEMA_PATH,
  buildConsoleRunnerSessionJsonSchemaDocument,
} from "../src/console-runner/session-protocol.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const doc = buildConsoleRunnerSessionJsonSchemaDocument();
const out = join(root, CONSOLE_RUNNER_SESSION_PROTOCOL_SCHEMA_PATH);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
// Keep the checked-in artifact Prettier-clean (CI format:check covers schemas/).
spawnSync("npx", ["prettier", "--write", out], { cwd: root, stdio: "inherit" });
console.log(`wrote ${CONSOLE_RUNNER_SESSION_PROTOCOL_SCHEMA_PATH}`);
