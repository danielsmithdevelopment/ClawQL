/**
 * Child-process entry for the two-process missed-audit flush test.
 */
import { access, writeFile } from "node:fs/promises";

import { flushMissedAgentChatAudit } from "./agent-chat-turn/save";

const orgId = process.env.CLAWQL_FLUSH_ORG_ID?.trim() ?? "";
if (!orgId) {
  console.error("CLAWQL_FLUSH_ORG_ID required");
  process.exit(2);
}

async function waitForGo(path: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      await access(path);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error(`flush worker did not see start signal ${path}`);
}

async function main(): Promise<void> {
  const readyPath = process.env.CLAWQL_FLUSH_READY?.trim() ?? "";
  const goPath = process.env.CLAWQL_FLUSH_GO?.trim() ?? "";
  if (readyPath) await writeFile(readyPath, `${process.pid}\n`, "utf8");
  if (goPath) await waitForGo(goPath);
  await flushMissedAgentChatAudit({ orgId, env: process.env });
}

void main().then(
  () => process.exit(0),
  (cause: unknown) => {
    console.error(cause instanceof Error ? cause.message : String(cause));
    process.exit(1);
  }
);
