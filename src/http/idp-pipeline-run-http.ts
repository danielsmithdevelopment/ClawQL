/**
 * Internal HTTP entry for NATS workers to run {@link runIdpPipeline} when documents
 * deps are not configured in the worker process.
 *
 * **`POST /idp/pipeline/run`** — gated by optional **`CLAWQL_IDP_PIPELINE_RUN_TOKEN`**.
 */

import type { Request, Response } from "express";
import { runIdpPipeline, type RunIdpPipelineInput } from "clawql-documents";
import { ArchiveError, assertRelativeDocumentPath } from "clawql-documents/archive";
import { getDocumentsPluginDeps } from "clawql-documents/plugin";
import { publishDocumentPipelineHopEvent } from "clawql-automation/nats/publish-hooks";
import { runWithMcpRequestContext } from "clawql-core";

import { archiveOrgIdFromRequest } from "./idp-archive-upload-http.js";
import { bearerFromRequest, checkWebhookToken } from "./webhooks/webhook-token-auth.js";
import { sendGenericClientError } from "./generic-client-error.js";

export async function handleIdpPipelineRunRequest(req: Request, res: Response): Promise<void> {
  const auth = checkWebhookToken({
    expectedEnvName: "CLAWQL_IDP_PIPELINE_RUN_TOKEN",
    presented: bearerFromRequest(req),
  });
  if (!auth.ok) {
    res.status(auth.status).json({ ok: false, error: auth.error });
    return;
  }

  const body = (req.body ?? {}) as RunIdpPipelineInput;
  if (!body.document_path?.trim() && !body.pdf_base64?.trim()) {
    res.status(400).json({ ok: false, error: "document_path or pdf_base64 is required" });
    return;
  }

  try {
    const orgId = archiveOrgIdFromRequest(req);
    if (body.document_path?.trim()) {
      assertRelativeDocumentPath(orgId, body.document_path);
    }
    const deps = getDocumentsPluginDeps();
    const result = await runWithMcpRequestContext({ orgId, tenantId: orgId }, () =>
      runIdpPipeline(
        {
          ...body,
          dry_run: body.dry_run === true,
        },
        {
          execute: deps.execute,
          orgId,
          onHop: async (event) => {
            void publishDocumentPipelineHopEvent({
              correlation_id: event.correlation_id,
              hop: {
                index: event.hop.index,
                stage: event.hop.stage,
                operationId: event.hop.operationId,
                ok: event.hop.ok,
                skipped: event.hop.skipped,
                error: event.hop.error,
              },
            });
          },
        }
      )
    );
    res.status(200).json(result);
  } catch (e: unknown) {
    if (e instanceof ArchiveError) {
      const status = e.code === "org_required" || e.code === "org_invalid" ? 403 : 400;
      res.status(status).json({ ok: false, error: e.message, code: e.code });
      return;
    }
    sendGenericClientError(res, 500, "clawql-idp-pipeline-run", e, "pipeline run failed");
  }
}
