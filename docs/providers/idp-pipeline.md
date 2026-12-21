# IDP document pipeline (native archive + Docling)

ClawQL ships a native filesystem archive and **Docling** as the default intelligent document processing (IDP) path. Agents compose remaining vendors with **`search`** → **`execute`**. Helm can co-deploy Docling, Onyx, and Coneshare. **Paperless-ngx (GPL-3.0) and Nextcloud (AGPL-3.0) are not part of the default pipeline or the default Helm deploy.** Their OpenAPI specs stay on disk for operators who already run those services and opt in with `CLAWQL_BUNDLED_PROVIDERS=paperless,nextcloud`.

**8.0 converter cut:** Docling is the **sole default converter** — Tika, Gotenberg, and Stirling are **opt-in only** (`CLAWQL_BUNDLED_PROVIDERS=tika,gotenberg,stirling` and/or `documentPipeline.{tika,gotenberg,stirling}.enabled=true` in Helm).

**Canonical recipe:** `DEFAULT_IDP_PIPELINE` in **`packages/clawql-documents`** (`idp-pipeline.ts`) — native archive inbox → Docling (layout parse) → native archive store → Onyx → Coneshare share/VDR.

**Related:** [IDP Platform vision](../vision/clawql-idp-platform.md) · [OpenClaw IDP skill profile](../openclaw/openclaw-idp-skill-profile.md) · [Slack-first IDP runbook](../openclaw/slack-first-idp-runbook.md) · [Requirements matrix](../roadmap/idp-master-requirements-matrix.md) · [Umbrella Helm](../deployment/clawql-idp-helm.md) · [Observability bundle](../observability/README.md) · [Agent chat contract](../dashboard/agent-chat.md) · [Helm `clawql-mcp`](../../manifests/charts/clawql-mcp/README.md)

---

## Deployment models

Self-hosted and hosted deployments run the same pipeline logic. The archive is ClawQL-native: files and JSON metadata under `CLAWQL_IDP_ARCHIVE_ROOT` (default `$CLAWQL_HOME/idp-archive`), partitioned as `<orgId>/inbox`, `<orgId>/objects`, and `<orgId>/idempotency`. Onyx remains the retrieval index. Paperless and Nextcloud are optional operator-run stores, not bundled services.

---

## Stack overview

```text
POST /idp/archive/upload (or drop into archive inbox) → Docling (layout OCR, default) → native archive store → Onyx → Coneshare (VDR)
```

Opt-in-only (specs still on disk): `tika`, `gotenberg`, `stirling`, `paperless`, `nextcloud`.

| Stage | Provider id | Role | Helm block | Default |
| ----- | ----------- | ---- | ---------- | ------- |
| Intake / archive | **native archive** | Filesystem inbox, originals, extracted text, metadata | `CLAWQL_IDP_ARCHIVE_ROOT` | **on** |
| Fast convert (opt-in) | **`convert_document`** (in-process) | Firecrawl anydoc — Office/PDF/CSV → GFM; OCR → Docling | `enableAnydoc` | off |
| PDF route (opt-in) | **`inspect_pdf`** (in-process) | Firecrawl pdf-inspector | `enablePdfInspector` | off |
| Layout parse (sole default converter) | **`docling`** | Layout-aware OCR + tables | `documentPipeline.docling` | **on** |
| Extract (opt-in only) | **`tika`** | Text + metadata | `documentPipeline.tika` | off |
| Normalize (opt-in only) | **`gotenberg`** | Office/HTML → PDF | `documentPipeline.gotenberg` | off |
| Redact / fix PDF (opt-in only) | **`stirling`** | PII redaction, split/merge | `documentPipeline.stirling` | off |
| Archive (opt-in only) | **`paperless`** | Optional operator-run DMS | `documentPipeline.paperless` | **off** |
| File server (opt-in only) | **`nextcloud`** | Optional operator-run WebDAV | `idpCollaboration.nextcloud` | **off** |
| Enterprise search | **`onyx`** | Hybrid search + ingestion API | `onyx.enabled` | off (flag) |
| Secure sharing | **`coneshare`** | VDR, share links | `idpCollaboration.coneshare` | off |

Default **`all-providers`** document vendors: **`coneshare`**, **`docling`**, **`onyx`**. Pull a store or converter back with **`CLAWQL_BUNDLED_PROVIDERS=paperless,nextcloud,tika,…`**.

---

## Intake

**`POST /idp/archive/upload`** (documents tier) accepts JSON:

```json
{
  "filename": "w2.pdf",
  "content_base64": "<bytes>",
  "channel": "web",
  "idempotency_key": "upload-1",
  "run_pipeline": false
}
```

The archive namespaces every object and idempotency key under the authenticated org (`orgId` or `tenantId` from gateway claims). A missing org is refused. Single-tenant deployments opt in with `CLAWQL_ORG_ID` (for example `CLAWQL_ORG_ID=local`) or `CLAWQL_IDP_ARCHIVE_SINGLE_TENANT=1`. Hosted multi-tenant processes (`CLAWQL_MANAGED_MULTI_TENANT=1`) require claims and do not fall back to a process org. A JSON `org` field is ignored. The response includes `archive.document_path` (for example `local/inbox/doc_…-w2.pdf`). Submitted paths must begin with that org segment. **`POST /idp/pipeline/run`** accepts that `document_path` or a seed `pdf_base64`. Auth uses `CLAWQL_IDP_PIPELINE_RUN_TOKEN` when set.

MCP **`run_idp_pipeline`** reads the same archive-relative `document_path`.

---

## MCP tools beside raw execute

| Tool | When |
| ---- | ---- |
| **`run_idp_pipeline`** | Automated **`DEFAULT_IDP_PIPELINE`** executor (`CLAWQL_ENABLE_IDP_PIPELINE=1`) |
| **`convert_document`** | Firecrawl anydoc (`CLAWQL_ENABLE_ANYDOC=1`) |
| **`inspect_pdf`** | Firecrawl pdf-inspector (`CLAWQL_ENABLE_PDF_INSPECTOR=1`) |
| **`classify_document`** | Classifier (`CLAWQL_ENABLE_IDP_CLASSIFIER=1`) |
| **`extract_document`** | LangExtract (`CLAWQL_ENABLE_LANGEXTRACT=1`) |
| **`knowledge_search_onyx`** | Onyx search (`CLAWQL_ENABLE_ONYX=1`) |

See **[idp-pipeline-runner.md](../mcp/idp-pipeline-runner.md)**.

---

## Helm

Chart default: Docling on, Paperless **off**, Nextcloud **off**, Tika/Gotenberg/Stirling off.

```yaml
documentPipeline:
  enabled: true
  docling:
    enabled: true
  paperless:
    enabled: false
idpCollaboration:
  nextcloud:
    enabled: false
```

Set `CLAWQL_IDP_ARCHIVE_ROOT` on the MCP workload (default `$CLAWQL_HOME/idp-archive`). Single-tenant installs also set `CLAWQL_ORG_ID=local` or `CLAWQL_IDP_ARCHIVE_SINGLE_TENANT=1`. Enable chart `persistence` so the archive survives pod restart.
