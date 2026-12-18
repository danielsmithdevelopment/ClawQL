/**
 * Optional network-namespace smoke for Track E4.
 * Full install/launch/multi-agent/quit capture remains phased; this only proves
 * the reusable c15-netns helper can wrap the inventory probe when available.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../..");
const netns = join(root, "scripts/security/c15-netns-enter.sh");
const probe = join(here, "inventory-probe.mjs");

/**
 * @returns {{
 *   ok: boolean;
 *   phased: boolean;
 *   skipped?: string;
 *   status?: number | null;
 * }}
 */
export function runNetnsProbe() {
  const required = process.env.CLAWQL_PRIVACY_NETNS_REQUIRED?.trim() === "1";
  const canTun = existsSync("/dev/net/tun");
  const hasIp = spawnSync("ip", ["-V"], { encoding: "utf8" }).status === 0;
  const hasTcpdump = spawnSync("tcpdump", ["--version"], { encoding: "utf8" }).status === 0;

  const missing = [];
  if (!existsSync(netns)) missing.push("c15-netns-enter.sh");
  if (!hasIp) missing.push("ip");
  if (!hasTcpdump) missing.push("tcpdump");
  if (!canTun) missing.push("/dev/net/tun");
  if (missing.length > 0) {
    const skipped = `netns multi-agent capture is phased; missing: ${missing.join(", ")}`;
    if (required) {
      return { ok: false, phased: true, skipped };
    }
    return { ok: true, phased: true, skipped };
  }

  try {
    chmodSync(netns, 0o755);
  } catch {
    /* ignore */
  }

  const work = mkdtempSync(join(tmpdir(), "clawql-privacy-netns-"));
  mkdirSync(work, { recursive: true });
  // Short-circuit: inventory only inside the namespace (no agent launch yet).
  const inner = join(work, "inner.sh");
  writeFileSync(
    inner,
    `#!/usr/bin/env bash
set -euo pipefail
exec "${process.execPath}" --import tsx "${probe}"
`,
    { mode: 0o755 }
  );

  const result = spawnSync(netns, [work, "--", "bash", inner], {
    cwd: root,
    env: {
      ...process.env,
      CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
      CLAWQL_AGENT_CHAT_AGENTS_DISABLED: "1",
      // Keep idle short if inner ever grows a session loop.
      CLAWQL_C15_IDLE_MS: "1000",
    },
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });

  if (result.status !== 0) {
    // Namespace enter can fail on restricted hosts; treat as phased skip unless required.
    const skipped = `netns enter/probe failed (phased): status=${result.status}\n${result.stderr || result.stdout}`;
    if (required) {
      return { ok: false, phased: true, skipped, status: result.status };
    }
    return { ok: true, phased: true, skipped, status: result.status };
  }

  return { ok: true, phased: false, status: result.status };
}
