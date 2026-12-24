/**
 * Child-process entry for the two-process missed-audit flush test.
 */
import { flushMissedAgentChatAudit } from "./agent-chat-turn/save";

const orgId = process.env.CLAWQL_FLUSH_ORG_ID?.trim() ?? "";
if (!orgId) {
  console.error("CLAWQL_FLUSH_ORG_ID required");
  process.exit(2);
}

void flushMissedAgentChatAudit({ orgId, env: process.env }).then(
  () => process.exit(0),
  (cause: unknown) => {
    console.error(cause instanceof Error ? cause.message : String(cause));
    process.exit(1);
  }
);
