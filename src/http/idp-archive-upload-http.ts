/**
 * Native IDP archive intake — lands bytes, returns an archive-relative document_path.
 *
 * **`POST /idp/archive/upload`**
 */

import type { Request, Response } from "express";
import { recordCrossOrgRefusalMetric } from "clawql-api";
import {
  ingestArchiveUpload,
  ArchiveError,
  resolveAuthenticatedArchiveOrgId,
} from "clawql-documents/archive";
import { runIdpPipeline } from "clawql-documents";
import { getDocumentsPluginDeps } from "clawql-documents/plugin";
import { publishDocumentInboxArrivedEvent } from "clawql-automation/nats/publish-hooks";
import { runWithMcpRequestContext } from "clawql-core";

import { bearerFromRequest, checkWebhookToken } from "./webhooks/webhook-token-auth.js";
import { sendGenericClientError } from "./generic-client-error.js";

type ArchiveRequestClaims = {
  orgId?: string;
  tenantId?: string;
};

function claimsFromRequest(req: Request): ArchiveRequestClaims | undefined {
  return (req as Request & { clawqlClaims?: ArchiveRequestClaims }).clawqlClaims;
}

export function claimsOrgIdFromRequest(req: Request): string | undefined {
  const claims = claimsFromRequest(req);
  const org = claims?.orgId?.trim() || claims?.tenantId?.trim();
  return org || undefined;
}

/** Org comes from verified claims or process binding — never from the JSON body. */
export function archiveOrgIdFromRequest(req: Request): string {
  return resolveAuthenticatedArchiveOrgId(claimsOrgIdFromRequest(req));
}

function decodeUpload(body: Record<string, unknown>): {
  filename: string;
  bytes: Buffer;
  channel?: string;
  idempotencyKey?: string;
  contentType?: string;
  runPipeline: boolean;
} {
  const filename =
    (typeof body.filename === "string" && body.filename.trim()) ||
    (typeof body.fileName === "string" && body.fileName.trim()) ||
    "document.bin";
  const b64 =
    (typeof body.content_base64 === "string" && body.content_base64) ||
    (typeof body.pdf_base64 === "string" && body.pdf_base64) ||
    "";
  if (!b64.trim()) {
    throw new ArchiveError("missing_body", "content_base64 is required");
  }
  return {
    filename,
    bytes: Buffer.from(b64, "base64"),
    channel: typeof body.channel === "string" ? body.channel : undefined,
    idempotencyKey:
      (typeof body.idempotency_key === "string" && body.idempotency_key) ||
      (typeof body.idempotencyKey === "string" && body.idempotencyKey) ||
      undefined,
    contentType: typeof body.content_type === "string" ? body.content_type : undefined,
    runPipeline: body.run_pipeline === true || body.runPipeline === true,
  };
}

export async function handleIdpArchiveUploadRequest(req: Request, res: Response): Promise<void> {
  const auth = checkWebhookToken({
    expectedEnvName: "CLAWQL_IDP_PIPELINE_RUN_TOKEN",
    presented: bearerFromRequest(req),
  });
  if (!auth.ok) {
    res.status(auth.status).json({ ok: false, error: auth.error });
    return;
  }

  try {
    const orgId = archiveOrgIdFromRequest(req);
    await runWithMcpRequestContext({ orgId, tenantId: orgId }, async () => {
      const upload = decodeUpload((req.body ?? {}) as Record<string, unknown>);
      const record = await ingestArchiveUpload({
        filename: upload.filename,
        bytes: upload.bytes,
        channel: upload.channel,
        orgId,
        idempotencyKey: upload.idempotencyKey,
        contentType: upload.contentType,
      });

      const published = await publishDocumentInboxArrivedEvent({
        document_path: record.document_path,
        org: orgId,
        correlation_id: upload.idempotencyKey,
        source: "archive-upload",
      });

      if (!upload.runPipeline) {
        res.status(200).json({ ok: true, archive: record, nats_published: published });
        return;
      }

      const deps = getDocumentsPluginDeps();
      const result = await runIdpPipeline(
        {
          document_path: record.document_path,
          dry_run: false,
          correlation_id: upload.idempotencyKey,
        },
        { execute: deps.execute, orgId }
      );
      res
        .status(200)
        .json({ ok: result.ok, archive: record, nats_published: published, pipeline: result });
    });
  } catch (err: unknown) {
    if (err instanceof ArchiveError) {
      const isCrossOrg = err.code === "org_required" || err.code === "org_invalid";
      if (isCrossOrg) {
        recordCrossOrgRefusalMetric("gateway");
      }
      const status = err.code === "too_large" ? 413 : isCrossOrg ? 403 : 400;
      res.status(status).json({ ok: false, error: err.message, code: err.code });
      return;
    }
    sendGenericClientError(res, 500, "clawql-idp-archive-upload", err, "archive upload failed");
  }
}
