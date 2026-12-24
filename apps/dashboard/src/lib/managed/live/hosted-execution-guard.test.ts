import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { isManagedMultiTenantModeEffect } from "@/lib/managed/org-home";
import { ensureDefaultAgentChatRunner } from "@/lib/managed/live/agent-chat-default-runner";
import { runRecordedCommand } from "@/lib/managed/live/agent-chat-command-result";
import {
  HOSTED_EXECUTION_BLOCKED_CODE,
  HOSTED_EXECUTION_BLOCKED_MESSAGE,
  HostedExecutionBlockedError,
  assertHostExecutionAllowed,
  isHostedExecutionBlocked,
} from "@/lib/managed/live/hosted-execution-guard";

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");

const CHILD_PROCESS_ALLOWLIST: ReadonlyArray<{ readonly file: string; readonly reason: string }> = [
  {
    file: "lib/k8s-sync.ts",
    reason: "Dashboard vault sync shells out to kubectl; it is not Agent Chat execution.",
  },
  {
    file: "lib/managed/live/local-inference-hardware.ts",
    reason: "T06",
  },
  {
    file: "lib/managed/live/local-inference-mesh.ts",
    reason: "T06",
  },
];

async function walkTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkTsFiles(path)));
      continue;
    }
    if (!entry.name.endsWith(".ts") && !entry.name.endsWith(".tsx")) continue;
    if (entry.name.endsWith(".test.ts") || entry.name.endsWith(".test.tsx")) continue;
    files.push(path);
  }
  return files;
}

describe("hosted execution guard", () => {
  it("is true exactly when managed multi-tenant mode is true", async () => {
    const cases: NodeJS.ProcessEnv[] = [
      {},
      { CLAWQL_MANAGED_MULTI_TENANT: "0" },
      { CLAWQL_MANAGED_MULTI_TENANT: "1" },
      { CLAWQL_MANAGED_MULTI_TENANT: "true" },
      { CLAWQL_MANAGED_ORG_ID: "org_hosted" },
      { NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID: "org_hosted" },
      {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
        CLAWQL_HOSTED_EXECUTION: "0",
        CLAWQL_ALLOW_HOST_EXECUTION: "1",
      },
    ];
    for (const env of cases) {
      const multi = await Effect.runPromise(isManagedMultiTenantModeEffect(env));
      expect(isHostedExecutionBlocked(env), JSON.stringify(env)).toBe(multi);
    }
  });

  it("cannot be turned off in hosted mode by env, setting, or parameter", () => {
    const env: NodeJS.ProcessEnv = {
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_HOSTED_EXECUTION_GUARD: "0",
      CLAWQL_ALLOW_HOST_EXECUTION: "1",
      CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "0",
    };
    expect(isHostedExecutionBlocked(env)).toBe(true);
    expect(() => assertHostExecutionAllowed("probe", env)).toThrow(HostedExecutionBlockedError);
    expect(HOSTED_EXECUTION_BLOCKED_CODE).toBe("hosted_execution_blocked");
    expect(HOSTED_EXECUTION_BLOCKED_MESSAGE).toBe(
      "Connect your computer to run code. ClawQL's servers never run it."
    );
    expect(HOSTED_EXECUTION_BLOCKED_MESSAGE).not.toMatch(/Ontologiql/i);
  });

  it("blocks recorded commands before a process starts", async () => {
    await expect(
      runRecordedCommand({
        cwd: "/tmp",
        command: "printf should-not-run",
        sessionId: "acs_guard",
        orgId: "org_guard",
        env: { CLAWQL_MANAGED_MULTI_TENANT: "1" },
      })
    ).rejects.toBeInstanceOf(HostedExecutionBlockedError);
  });

  it("returns from the default runner without starting anything when hosted", async () => {
    const url = await ensureDefaultAgentChatRunner({
      NODE_ENV: "production",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_AGENT_CHAT_RUNNER_URL: "",
    });
    expect(url).toBeNull();
  });

  it("requires every dashboard child_process importer to use the guard or an allowlist reason", async () => {
    const files = await walkTsFiles(SRC_ROOT);
    const offenders: string[] = [];
    for (const file of files) {
      const text = await readFile(file, "utf8");
      if (!/from ["']node:child_process["']/.test(text) && !/from ["']child_process["']/.test(text)) {
        continue;
      }
      const rel = relative(SRC_ROOT, file).replaceAll("\\", "/");
      const allowed = CHILD_PROCESS_ALLOWLIST.find((row) => row.file === rel);
      if (allowed) {
        expect(allowed.reason.trim().length).toBeGreaterThan(0);
        continue;
      }
      if (!text.includes("hosted-execution-guard")) {
        offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });
});
