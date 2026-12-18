/**
 * Create Claude/Codex-shaped decoy credential files under a temporary HOME.
 */
import { mkdirSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { DECOY_MARKER, DECOY_RELATIVE_PATHS } from "./patterns.mjs";

/**
 * @param {string} [baseDir]
 * @returns {{ home: string; decoyPaths: string[] }}
 */
export function createDecoyHome(baseDir = tmpdir()) {
  const home = mkdtempSync(join(baseDir, "clawql-agent-chat-privacy-home-"));
  const decoyPaths = [];

  for (const rel of DECOY_RELATIVE_PATHS) {
    const abs = join(home, rel);
    mkdirSync(dirname(abs), { recursive: true });
    const body =
      rel.endsWith(".json")
        ? JSON.stringify(
            {
              note: "fake decoy for Cloud Agent Chat privacy suite",
              token: DECOY_MARKER,
              apiKey: DECOY_MARKER,
              refreshToken: DECOY_MARKER,
            },
            null,
            2
          ) + "\n"
        : `${DECOY_MARKER}\n`;
    writeFileSync(abs, body, { mode: 0o600 });
    decoyPaths.push(abs);
  }

  return { home, decoyPaths };
}
