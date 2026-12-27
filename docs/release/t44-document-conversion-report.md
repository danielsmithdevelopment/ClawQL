# T44 Document Conversion Sample Report

Measured against real sample files generated and converted on December 26, 2026. No accuracy percentage is claimed or published from this sample check.

## Environment & Converters Tested

- **Node runtime:** Node.js v22.24.0 (`linux` x64)
- **Existing in-repo PDF classifier:** `@firecrawl/pdf-inspector` `1.25.2` (native NAPI binding installed)
- **Existing in-repo Office converter:** `@firecrawl/anydoc` (`^0.2.4` declared in `packages/clawql-documents`, native binding not installed in this VM)
- **Self-hosted Docling Serve sidecar:** `quay.io/docling-project/docling-serve-cpu:v1.14.3` (MIT) — requests `to_formats=["md","json"]` and parses `document.json_content` (`texts[]`, `tables[]`, `pictures[]`, `pages{}` with `prov[].page_no`) so multi-page text maps accurately to its exact `<!-- page: N -->`, `<!-- slide: N -->`, or `<!-- heading: ... -->` location.
- **Automated Docling CI verification:** `.github/workflows/t44-docling-scans.yml` runs `scripts/ci/test-t44-docling-scans.mjs` against the pinned `quay.io/docling-project/docling-serve-cpu:v1.14.3` container on an isolated `internal` Docker network (zero internet egress) with real generated 2-page scanned PDF, PNG, JPEG, and TIFF fixtures, asserting page 2 text lands under `<!-- page: 2 -->`.
- **Unconfigured local dev fallback (disabled in hosted mode):** `pdfjs-dist` `5.4.296` + hardened zero-dependency OOXML extractor (`packages/clawql-memory/src/vault/office-extract.ts`). In hosted multi-tenant mode, untrusted PDF, Office, and image files never unpack in the Next.js console process (`DOCLING_BASE_URL` is required; missing `DOCLING_BASE_URL` fails closed with `isolated_converter_required`).

## Method

One real sample file of each of the 8 target formats was constructed programmatically (`pdf-lib` for PDFs, `sharp` for raster PNG/JPEG/TIFF images, and valid ZIP/OOXML packages for Word, Excel, and PowerPoint) and tested against the converters.

## Measured Sample Results

| #   | Format                                   | Real sample description                                                                                    | Existing converters (`pdf-inspector` / `anydoc`)                                                  | Local fallback / Docling (`DOCLING_BASE_URL`)                                                                                                                                                                                                                                                         | Offered in `SUPPORTED_DOCUMENT_UPLOAD_TYPES`? |
| --- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| 1   | **Scanned PDF** (`scanned.pdf`, 1,176 B) | 2-page image-only PDF containing embedded PNGs and zero text operators                                     | `pdf-inspector`: `pdfType="Scanned"`, `pagesNeedingOcr=[0,1]`, `confidence=0.95`, `markdownLen=0` | Routed to self-hosted Docling (`json_content` `prov[].page_no` maps page 2 text to `<!-- page: 2 -->`, stamps `"Read from a scan. Check the original."`, reports unreadable pages, stores page pictures). Without Docling in local dev: flagged **"Needs text recognition"** without fabricating text | **Yes** (`.pdf`)                              |
| 2   | **Mixed PDF** (`mixed.pdf`, 1,596 B)     | 3-page PDF: page 1 native text (63 chars), page 2 image-only scan (0 chars), page 3 native text (68 chars) | `pdf-inspector`: `pdfType="ImageBased"`, `pagesNeedingOcr=[0,1,2]`, `markdownLen=0`               | With Docling: `json_content` preserves all pages with exact `prov[].page_no` markers and OCRs scanned page 2. Local dev fallback: extracts pages 1 & 3 via `pdfjs-dist` and reports page 2 as unreadable                                                                                              | **Yes** (`.pdf`)                              |
| 3   | **Word** (`.docx`)                       | Multi-section OOXML document with `Heading1`, `Heading2`, body paragraphs, and a 2-column table            | `anydoc`: native package missing on VM                                                            | Routed to Docling when `DOCLING_BASE_URL` is configured (emits `<!-- heading: ... -->` from `json_content` headings). Hardened local dev fallback ignores `vbaProject.bin` macros and `TargetMode="External"` links with 0 HTTP requests                                                              | **Yes** (`.docx`)                             |
| 4   | **Excel** (`.xlsx`)                      | 2-sheet workbook (`Summary`, `Q4 Budget`) using `sharedStrings.xml`, numeric cells, and sparse rows        | `anydoc`: native package missing on VM                                                            | Routed to Docling when `DOCLING_BASE_URL` is configured; hardened local dev fallback emits `<!-- sheet: ...; row: N -->` markers with zip-bomb/XXE/macro protection                                                                                                                                   | **Yes** (`.xlsx`)                             |
| 5   | **PowerPoint** (`.pptx`)                 | Multi-slide presentation with `presentation.xml` slide ordering and `<a:t>` text runs                      | `anydoc`: native package missing on VM                                                            | Routed to Docling when `DOCLING_BASE_URL` is configured (emits `<!-- slide: N -->` from `prov[].page_no`); hardened local dev fallback emits `<!-- slide: N -->`                                                                                                                                      | **Yes** (`.pptx`)                             |
| 6   | **PNG** (`sample.png`)                   | Raster PNG image with rendered high-contrast text                                                          | `anydoc`: native package missing                                                                  | Routed through self-hosted Docling OCR (`DOCLING_BASE_URL`), stamped `"Read from a scan. Check the original."`, original stored in `Documents/`. Verified in `.github/workflows/t44-docling-scans.yml`                                                                                                | **Yes** (`.png`)                              |
| 7   | **JPEG** (`sample.jpg`)                  | Raster JPEG image with rendered high-contrast text                                                         | `anydoc`: native package missing                                                                  | Routed through self-hosted Docling OCR (`DOCLING_BASE_URL`), stamped `"Read from a scan. Check the original."`, original stored in `Documents/`. Verified in `.github/workflows/t44-docling-scans.yml`                                                                                                | **Yes** (`.jpg`, `.jpeg`)                     |
| 8   | **TIFF** (`sample.tif`)                  | Raster TIFF image with rendered high-contrast text                                                         | `anydoc`: native package missing                                                                  | Routed through self-hosted Docling OCR (`DOCLING_BASE_URL`), stamped `"Read from a scan. Check the original."`, original stored in `Documents/`. Verified in `.github/workflows/t44-docling-scans.yml`                                                                                                | **Yes** (`.tif`, `.tiff`)                     |

## Supported Types Enabled

`SUPPORTED_DOCUMENT_UPLOAD_TYPES` in `apps/dashboard/src/lib/managed/document-upload-types.ts` enables:

- `.pdf` (text, mixed, and scanned PDFs)
- `.docx` (Word)
- `.xlsx` (Excel)
- `.pptx` (PowerPoint)
- `.png`, `.jpg`, `.jpeg`, `.tif`, `.tiff` (scanned images via self-hosted Docling OCR)
- `.md`, `.markdown` (Markdown)
- `.txt` (Plain text)

## License Audit of Helm Chart Defaults (`manifests/charts/clawql-mcp/values.yaml`)

- **Default enabled converter:** `documentPipeline.docling.enabled: true` (`quay.io/docling-project/docling-serve-cpu:v1.14.3`) — **MIT** license.
- **Docker Compose local proxy (`docker/compose/docling-classifier.compose.yml`):** `caddy:2.8.4-alpine` — **Apache-2.0** license (proxies `127.0.0.1:5001` to the `internal: true` Docling container so Docling keeps zero internet egress).
- **GPL/AGPL components in chart templates (all OFF by default):**
  - `documentPipeline.paperless.enabled: false` (Paperless-ngx, GPL-3.0). Note: `providerIngress.paperless.enabled` is `true` while `providerIngress.enabled: false`, and `stores.postgres.auth.{database,username}` still use the legacy name `paperless`.
  - `idpCollaboration.nextcloud.enabled: false` (Nextcloud, AGPL-3.0). Note: `providerIngress.nextcloud.enabled` is `true` while `providerIngress.enabled: false`.
  - `idpCollaboration.coneshare.enabled: false` (ConeShare, AGPL-3.0). Note: `providerIngress.coneshare.enabled` is `true` while `providerIngress.enabled: false`.
- **Non-GPL opt-in converters (OFF by default):** Tika (Apache-2.0), Gotenberg (MIT wrapper over LibreOffice MPL-2.0), Stirling-PDF (MIT/dual).
- **Note on `stores.dragonfly`:** enabled by default (`docker.dragonflydb.io/dragonflydb/dragonfly:v1.37.2`), licensed under BSL 1.1 (source-available, not GPL/AGPL).
