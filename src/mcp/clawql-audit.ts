/**
 * In-process audit ring buffer for MCP `audit` tool (GitHub #89).
 * **Not durable** — restart clears buffer; use `memory_ingest` for compliance-grade trails.
 *
 * Ring buffer + Effect Schema live in `clawql-core`; this module adds Loki and Prometheus.
 * Operations run through {@link runAuditOperation} / {@link AuditService}.
 */

import {
  createAuditRingBuffer,
  decodeAuditInput,
  getClawqlAuditMaxEntries,
  resetDefaultAuditRingBufferForTests,
  runAuditOperation,
  type AuditRingBuffer,
  type ClawqlAuditEntry,
} from "clawql-core";
import { Effect } from "effect";
import { isMemoryMultiTenantMode, resolveMemoryRequestOrgId } from "clawql-memory/vault/config";
import { maybePushAuditEntryToLoki } from "../observability/clawql-audit-loki.js";
import { logMcpToolShape } from "./mcp-tool-log.js";
import { prometheusRecordAuditAppend, prometheusRecordAuditClear } from "clawql-api";

export type { ClawqlAuditEntry };

export { getClawqlAuditMaxEntries };

const orgAuditBuffers = new Map<string, AuditRingBuffer>();

function orgAuditBuffer(orgId: string): AuditRingBuffer {
  let buffer = orgAuditBuffers.get(orgId);
  if (!buffer) {
    buffer = createAuditRingBuffer(getClawqlAuditMaxEntries);
    orgAuditBuffers.set(orgId, buffer);
  }
  return buffer;
}

export function resetClawqlAuditBufferForTests(): void {
  resetDefaultAuditRingBufferForTests();
  orgAuditBuffers.clear();
}

function jsonResponse(obj: unknown): { content: { type: "text"; text: string }[] } {
  return {
    content: [{ type: "text", text: JSON.stringify(obj, null, 2) }],
  };
}

export async function handleAuditToolInput(
  params: unknown
): Promise<{ content: { type: "text"; text: string }[] }> {
  const parsed = await Effect.runPromise(decodeAuditInput(params));
  if (isMemoryMultiTenantMode()) {
    const orgId = resolveMemoryRequestOrgId();
    if (!orgId) {
      return jsonResponse({ ok: false, error: "org_required" });
    }
    logMcpToolShape("audit", {
      operation: parsed.operation,
      categoryLen: parsed.operation === "append" ? parsed.category.length : undefined,
      actionLen: parsed.operation === "append" ? parsed.action.length : undefined,
      summaryLen: parsed.operation === "append" ? parsed.summary.length : undefined,
      correlationIdLen: parsed.operation === "append" ? parsed.correlationId?.length : undefined,
    });
    const buffer = orgAuditBuffer(orgId);
    switch (parsed.operation) {
      case "append": {
        const { total, dropped, entry } = buffer.append({
          ts: new Date().toISOString(),
          category: parsed.category,
          action: parsed.action,
          summary: parsed.summary,
          correlationId: parsed.correlationId,
        });
        prometheusRecordAuditAppend(total, dropped);
        maybePushAuditEntryToLoki(entry);
        return jsonResponse({
          ok: true,
          total,
          dropped,
          seq: entry.seq,
          hash: entry.hash,
          prev_hash: entry.prev_hash,
        });
      }
      case "list": {
        const { total, maxEntries, entries } = buffer.list(parsed.limit);
        return jsonResponse({ ok: true, total, maxEntries, entries });
      }
      case "verify": {
        const verification = buffer.verify();
        return jsonResponse({
          ok: verification.ok,
          records: verification.records,
          head_hash: verification.head_hash,
          fromGenesis: verification.fromGenesis,
          issues: verification.issues,
        });
      }
      case "clear": {
        const { cleared } = buffer.clear();
        prometheusRecordAuditClear();
        return jsonResponse({ ok: true, cleared });
      }
      default:
        return jsonResponse({ ok: false, error: "unsupported operation" });
    }
  }
  return runAuditOperation(parsed, {
    onShapeLog: (meta) => logMcpToolShape("audit", meta),
    onAppend: (entry, total, dropped) => {
      prometheusRecordAuditAppend(total, dropped);
      maybePushAuditEntryToLoki(entry);
    },
    onClear: () => prometheusRecordAuditClear(),
  });
}
