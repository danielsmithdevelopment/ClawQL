/**
 * Dashboard-side verification probe for the T32 end-to-end restore drill.
 * Runs the real managed console modules (`getAgentChatSessionEffect`,
 * `getOrgVaultNoteEffect`, `verifyManagedAuditChainEffect`) against a
 * freshly restored Postgres DB + CLAWQL_HOME.
 */
import { Effect } from "effect";

import { getAgentChatSessionEffect } from "@/lib/managed/live/agent-session-journal";
import { verifyManagedAuditChainEffect } from "@/lib/managed/live/audit-chain";
import { getOrgVaultNoteEffect } from "@/lib/managed/live/memory-vault";

export async function runRestoreProbe(): Promise<void> {
  const keepOrgId = process.env.T32_KEEP_ORG_ID?.trim();
  const eraseOrgId = process.env.T32_ERASE_ORG_ID?.trim();
  const keepSessionId = process.env.T32_KEEP_SESSION_ID?.trim();
  const eraseSessionId = process.env.T32_ERASE_SESSION_ID?.trim();
  const keepNotePath = process.env.T32_KEEP_NOTE_PATH?.trim();
  const eraseNotePath = process.env.T32_ERASE_NOTE_PATH?.trim();
  const expectedAuditEntries = Number(process.env.T32_KEEP_AUDIT_ENTRIES ?? "0");

  if (
    !keepOrgId ||
    !eraseOrgId ||
    !keepSessionId ||
    !eraseSessionId ||
    !keepNotePath ||
    !eraseNotePath
  ) {
    throw new Error("Missing T32_* probe environment variables");
  }

  const keepSession = await Effect.runPromise(
    getAgentChatSessionEffect({ orgId: keepOrgId, id: keepSessionId, env: process.env })
  );
  if (!keepSession) {
    throw new Error(`Surviving org session ${keepSessionId} missing after restore`);
  }
  const citedSource = keepSession.messages
    .flatMap((m) => m.sources ?? [])
    .find((s) => s.notePath === keepNotePath);
  if (!citedSource) {
    throw new Error(`Surviving session missing cited document source ${keepNotePath}`);
  }

  const erasedSession = await Effect.runPromise(
    getAgentChatSessionEffect({ orgId: eraseOrgId, id: eraseSessionId, env: process.env })
  );
  if (erasedSession !== null) {
    throw new Error(`Erased org session ${eraseSessionId} resurrected after tombstone replay`);
  }

  const keepNote = await Effect.runPromise(
    getOrgVaultNoteEffect(keepNotePath, { orgId: keepOrgId, env: process.env })
  );
  if (!keepNote) {
    throw new Error(`Surviving note ${keepNotePath} missing after restore`);
  }

  const erasedNote = await Effect.runPromise(
    getOrgVaultNoteEffect(eraseNotePath, { orgId: keepOrgId, env: process.env })
  );
  if (erasedNote !== null) {
    throw new Error(`Erased note ${eraseNotePath} resurrected after tombstone replay`);
  }

  const auditStatus = await Effect.runPromise(
    verifyManagedAuditChainEffect({ orgId: keepOrgId, env: process.env })
  );
  if (auditStatus.status !== "verified") {
    throw new Error(
      `verifyManagedAuditChainEffect failed for ${keepOrgId}: ${JSON.stringify(auditStatus)}`
    );
  }
  if (expectedAuditEntries > 0 && auditStatus.entries !== expectedAuditEntries) {
    throw new Error(
      `Expected ${expectedAuditEntries} verified audit entries for ${keepOrgId}, got ${auditStatus.entries}`
    );
  }

  console.log(
    JSON.stringify({
      ok: true,
      keepSessionId: keepSession.id,
      keepSessionMessageCount: keepSession.messages.length,
      citedSourcePath: citedSource.notePath,
      keepNoteTitle: keepNote.title,
      auditStatus,
    })
  );
}
