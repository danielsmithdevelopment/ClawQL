/**
 * In-process IDP hops for the native archive. These replace Nextcloud download
 * and Paperless create in {@link DEFAULT_IDP_PIPELINE}.
 */

import type { McpToolResult } from "clawql-core";
import {
  ArchiveError,
  readArchiveInboxFile,
  resolveAuthenticatedArchiveOrgId,
  storeArchiveExtraction,
} from "./archive-store.js";

export const ARCHIVE_READ_INBOX = "archive::archive_read_inbox";
export const ARCHIVE_STORE = "archive::archive_store";

export function isNativeArchiveOperation(operationId: string): boolean {
  return operationId === ARCHIVE_READ_INBOX || operationId === ARCHIVE_STORE;
}

function okResult(payload: Record<string, unknown>): McpToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function errResult(message: string): McpToolResult {
  return { content: [{ type: "text", text: JSON.stringify({ error: message }) }] };
}

export async function executeNativeArchiveHop(
  operationId: string,
  args: Record<string, unknown>,
  orgId?: string
): Promise<McpToolResult> {
  try {
    const callerOrg = resolveAuthenticatedArchiveOrgId(orgId);
    if (operationId === ARCHIVE_READ_INBOX) {
      const documentPath = typeof args.document_path === "string" ? args.document_path : "";
      const seeded = typeof args.pdf_base64 === "string" ? args.pdf_base64.trim() : "";
      if (seeded) {
        return okResult({
          ok: true,
          encoding: "base64",
          data: seeded,
          contentType: "application/pdf",
          document_path: documentPath || undefined,
          source: "pdf_base64",
        });
      }
      const file = await readArchiveInboxFile(documentPath, callerOrg);
      return okResult({
        ok: true,
        encoding: "base64",
        data: file.base64,
        contentType: "application/octet-stream",
        document_path: file.recordPath,
        filename: file.filename,
        source: "archive_inbox",
      });
    }
    if (operationId === ARCHIVE_STORE) {
      const documentPath = typeof args.document_path === "string" ? args.document_path : "";
      const extracted =
        typeof args.extracted_text === "string" && args.extracted_text.trim()
          ? args.extracted_text
          : typeof args.document_text === "string"
            ? args.document_text
            : "";
      const pdfBase64 = typeof args.pdf_base64 === "string" ? args.pdf_base64 : undefined;
      const record = await storeArchiveExtraction({
        documentPath,
        extractedText: extracted || `(no extracted text for ${documentPath})`,
        pdfBase64,
        orgId: callerOrg,
      });
      return okResult({ ok: true, archive: record });
    }
    return errResult(`unknown native archive operation: ${operationId}`);
  } catch (err) {
    const message =
      err instanceof ArchiveError ? err.message : err instanceof Error ? err.message : String(err);
    return errResult(message);
  }
}
