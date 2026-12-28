/**
 * T44 — Scans, Office files, durable background conversion queue, and Documents page tests.
 */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

import { DATA_LOCAL_ONLY_LABEL, updateJsonObject } from "clawql-core";
import { createOrg } from "clawql-payments";
import { executeMemoryIngestCore } from "clawql-memory/ingest/ingest";
import {
  OfficeDocumentError,
  SCAN_DERIVED_TEXT_NOTICE,
  stripLocationMarkers,
} from "clawql-memory/recall/recall";
import { readVaultTextFile } from "clawql-memory/vault/utils";
import { Effect } from "effect";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { afterEach, describe, expect, it } from "vitest";
import { readFile, writeFile } from "node:fs/promises";

import { memorySourceHref } from "@/lib/managed/agent-chat-sources-view";
import {
  DOCUMENT_UPLOAD_MAX_BYTES,
  SUPPORTED_DOCUMENT_EXTENSIONS,
} from "@/lib/managed/document-upload-types";
import { buildTurnContextEffect } from "@/lib/managed/live/agent-chat-context";
import { saveManagedDocumentDataPolicyEffect } from "@/lib/managed/live/data-policy";
import {
  cancelDocumentJobEffect,
  DOCUMENT_JOB_MAX_RETRIES,
  enqueueDocumentConversionJobEffect,
  ensureDocumentJobLeaseSweeperStarted,
  getDocumentJobEffect,
  hasActiveDocumentJobForHashEffect,
  pickNextFairDocumentJob,
  processNextDocumentJobEffect,
  pruneExpiredFailedDocumentStagingEffect,
  readDocumentJobsEffect,
  recoverInterruptedDocumentJobsEffect,
  retryDocumentJobEffect,
  sanitizeDocumentJobForApi,
  updateDocumentJobProgressCasEffect,
  type DocumentConversionJob,
} from "@/lib/managed/live/document-jobs";
import {
  deleteManagedDocumentEffect,
  listManagedDocumentsEffect,
} from "@/lib/managed/live/documents";
import { listManagedMemoryEffect } from "@/lib/managed/live/memory";
import {
  ISOLATED_CONVERTER_REQUIRED_ERROR,
  PDF_NEEDS_TEXT_RECOGNITION_STATUS,
  readManagedMemoryUploadRecordsEffect,
  resolveReadableOriginalDocumentEffect,
  resolveReadableScanPageImageEffect,
  uploadManagedMemoryFileEffect,
  type ManagedMemoryUploadRecord,
} from "@/lib/managed/live/memory-upload";
import type { ManagedSession } from "@/lib/managed/session";

const cleanupDirs: string[] = [];

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function crc32(buf: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(
  files: ReadonlyArray<{
    readonly name: string;
    readonly data: Uint8Array | string;
    readonly compress?: boolean;
    readonly encryptedFlag?: boolean;
  }>
): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const nameBuf = Buffer.from(file.name, "utf8");
    const raw =
      typeof file.data === "string" ? Buffer.from(file.data, "utf8") : Buffer.from(file.data);
    const method = file.compress ? 8 : 0;
    const payload = file.compress ? deflateRawSync(raw) : raw;
    const crc = crc32(raw);
    const flag = file.encryptedFlag ? 0x01 : 0x00;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(flag, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(payload.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, payload);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(flag, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(payload.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + payload.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function makeDocxBytes(heading: string, body: string): Uint8Array {
  return buildZip([
    {
      name: "word/document.xml",
      data: `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Overview</w:t></w:r></w:p><w:p><w:r><w:t>General introduction.</w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>${heading}</w:t></w:r></w:p><w:p><w:r><w:t>${body}</w:t></w:r></w:p></w:body></w:document>`,
      compress: true,
    },
  ]);
}

function makeXlsxBytes(sheetName: string, rowNum: number, cellText: string): Uint8Array {
  return buildZip([
    {
      name: "xl/workbook.xml",
      data: `<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Summary" sheetId="1" r:id="rId1"/><sheet name="${sheetName}" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`,
    },
    {
      name: "xl/sharedStrings.xml",
      data: `<?xml version="1.0"?><sst><si><t>Intro</t></si><si><t>${cellText}</t></si></sst>`,
    },
    {
      name: "xl/worksheets/sheet1.xml",
      data: `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c t="s"><v>0</v></c></row></sheetData></worksheet>`,
    },
    {
      name: "xl/worksheets/sheet2.xml",
      data: `<?xml version="1.0"?><worksheet><sheetData><row r="${rowNum}"><c t="s"><v>1</v></c><c><v>98500</v></c></row></sheetData></worksheet>`,
    },
  ]);
}

function makePptxBytes(slides: readonly string[]): Uint8Array {
  const sldIds = slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join("");
  const rels = slides
    .map((_, i) => `<Relationship Id="rId${i + 1}" Target="slides/slide${i + 1}.xml"/>`)
    .join("");
  return buildZip([
    {
      name: "ppt/presentation.xml",
      data: `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst>${sldIds}</p:sldIdLst></p:presentation>`,
    },
    {
      name: "ppt/_rels/presentation.xml.rels",
      data: `<?xml version="1.0"?><Relationships>${rels}</Relationships>`,
    },
    ...slides.map((text, i) => ({
      name: `ppt/slides/slide${i + 1}.xml`,
      data: `<?xml version="1.0"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:sld>`,
    })),
  ]);
}

async function makePdfBytes(pages: readonly string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of pages) {
    const p = doc.addPage([612, 792]);
    if (text) {
      p.drawText(text, { x: 48, y: 720, size: 12, font });
    }
  }
  return new Uint8Array(await doc.save());
}

async function setupOrg(orgId = "org_t44"): Promise<{
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly alice: ManagedSession;
  readonly bob: ManagedSession;
}> {
  const home = await mkdtemp(join(tmpdir(), "clawql-t44-"));
  cleanupDirs.push(home);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    CLAWQL_MEMORY_DB: "0",
    CLAWQL_HOSTED_BILLING: "0",
  };
  delete env.CLAWQL_STATE_DATABASE_URL;
  delete env.DOCLING_BASE_URL;

  const alice: ManagedSession = {
    mode: "mock",
    userId: "user_alice",
    orgId,
    orgName: orgId,
    planLabel: "Team plan",
    initials: "AA",
    email: "alice@example.com",
    displayName: "Alice Admin",
    role: "Org admin",
  };
  const bob: ManagedSession = {
    mode: "mock",
    userId: "user_bob",
    orgId,
    orgName: orgId,
    planLabel: "Team plan",
    initials: "BM",
    email: "bob@example.com",
    displayName: "Bob Member",
    role: "Member",
  };

  await createOrg(
    {
      orgId,
      billingAdminTenantId: alice.userId,
      planId: "internal",
    },
    { ...env, CLAWQL_CREDITS_ENABLED: "1" }
  );

  await Effect.runPromise(
    saveManagedDocumentDataPolicyEffect({
      session: alice,
      documents: "cloud_allowed",
      allowedProviders: ["anthropic"],
      env,
    })
  );

  return { home, env, alice, bob };
}

// 1x1 valid PNG (base64) for scan page picture tests
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("T44 — Scans, Office files, background jobs, and Documents page", () => {
  it("supports PDF, Word, Excel, PowerPoint, PNG, JPEG, TIFF, Markdown, and text up to 50 MB with exact location markers", async () => {
    expect(DOCUMENT_UPLOAD_MAX_BYTES).toBe(50 * 1024 * 1024);
    for (const ext of [
      ".pdf",
      ".docx",
      ".xlsx",
      ".pptx",
      ".png",
      ".jpg",
      ".jpeg",
      ".tif",
      ".tiff",
      ".md",
      ".markdown",
      ".txt",
    ]) {
      expect(SUPPORTED_DOCUMENT_EXTENSIONS.has(ext)).toBe(true);
    }

    const { env, alice } = await setupOrg("org_t44_types");

    const docxUp = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: alice,
        filename: "msa-contract.docx",
        bytes: makeDocxBytes("Indemnification", "Liability cap is 12 months under DOCX_CAP_12M."),
        env,
      })
    );
    const xlsxUp = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: alice,
        filename: "q4-budget.xlsx",
        bytes: makeXlsxBytes("Q4 Budget", 14, "XLSX_HOSTING_98500"),
        env,
      })
    );
    const pptxUp = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: alice,
        filename: "board-deck.pptx",
        bytes: makePptxBytes([
          "Welcome Slide",
          "Revenue Summary",
          "Renewal target date is PPTX_OCT_15.",
        ]),
        env,
      })
    );
    const pdfUp = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: alice,
        filename: "handbook.pdf",
        bytes: await makePdfBytes([
          "Page 1 Welcome to the employee handbook overview.",
          "Page 2 Vacation policy gives 25 days under PDF_PTO_25.",
        ]),
        env,
      })
    );

    const docxCtx = await Effect.runPromise(
      buildTurnContextEffect({
        orgId: alice.orgId,
        userId: alice.userId,
        sessionId: "sess_docx",
        query: "DOCX_CAP_12M liability cap",
        attachedNotePaths: [docxUp.notePath],
        destination: "cloud-model",
        provider: "anthropic",
        env,
      })
    );
    expect(docxCtx.sources[0]?.location, `docxCtx=${JSON.stringify(docxCtx)}`).toBe(
      "Heading: Indemnification"
    );
    expect(docxCtx.contextText).not.toContain("<!-- heading:");
    expect(memorySourceHref(docxCtx.sources[0]!)).toContain("loc=Heading");
    expect(memorySourceHref(docxCtx.sources[0]!)).toContain("#passage=");
    expect(memorySourceHref(docxCtx.sources[0]!)).not.toContain("?passage=");

    const xlsxCtx = await Effect.runPromise(
      buildTurnContextEffect({
        orgId: alice.orgId,
        userId: alice.userId,
        sessionId: "sess_xlsx",
        query: "XLSX_HOSTING_98500",
        attachedNotePaths: [xlsxUp.notePath],
        destination: "cloud-model",
        provider: "anthropic",
        env,
      })
    );
    expect(xlsxCtx.sources[0]?.location).toBe("Sheet Q4 Budget, row 14");
    expect(xlsxCtx.contextText).not.toContain("<!-- sheet:");
    expect(memorySourceHref(xlsxCtx.sources[0]!)).toContain("loc=Sheet+Q4+Budget");

    const pptxCtx = await Effect.runPromise(
      buildTurnContextEffect({
        orgId: alice.orgId,
        userId: alice.userId,
        sessionId: "sess_pptx",
        query: "PPTX_OCT_15 renewal",
        attachedNotePaths: [pptxUp.notePath],
        destination: "cloud-model",
        provider: "anthropic",
        env,
      })
    );
    expect(pptxCtx.sources[0]?.page).toBe(3);
    expect(pptxCtx.sources[0]?.location).toBe("Slide 3");
    expect(pptxCtx.contextText).not.toContain("<!-- slide:");

    const pdfCtx = await Effect.runPromise(
      buildTurnContextEffect({
        orgId: alice.orgId,
        userId: alice.userId,
        sessionId: "sess_pdf",
        query: "PDF_PTO_25 vacation",
        attachedNotePaths: [pdfUp.notePath],
        destination: "cloud-model",
        provider: "anthropic",
        env,
      })
    );
    expect(pdfCtx.sources[0]?.page).toBe(2);
    expect(pdfCtx.contextText).not.toContain("<!-- page:");
  }, 20_000);

  it("handles scanned PDF without Docling honestly and with self-hosted Docling OCR + scan page pictures + delete cleanup", async () => {
    const { home, env, alice, bob } = await setupOrg("org_t44_scan");
    const scannedPdf = await makePdfBytes(["", ""]);

    // 1. Without DOCLING_BASE_URL: honest Needs text recognition + scan notice, never fabricates text.
    const noOcr = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: alice,
        filename: "invoice-scan.pdf",
        bytes: scannedPdf,
        env,
      })
    );
    expect(noOcr.needsTextRecognition).toBe(true);
    expect(noOcr.upload.status).toBe(PDF_NEEDS_TEXT_RECOGNITION_STATUS);
    expect(noOcr.upload.fromScan).toBe(true);
    expect(noOcr.upload.unreadablePages).toEqual([1, 2]);
    expect(noOcr.notice).toContain("This PDF is a scan and has not been read yet.");
    const noOcrVault = join(home, "orgs", alice.orgId);
    expect(await readVaultTextFile(noOcrVault, noOcr.notePath)).toContain(SCAN_DERIVED_TEXT_NOTICE);

    // 2. With self-hosted DOCLING_BASE_URL: OCR reads page 1, page 2 still unreadable -> marked + page picture saved!
    const doclingEnv = { ...env, DOCLING_BASE_URL: "http://127.0.0.1:5001" };
    const fakeDoclingFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const form = init?.body as FormData;
      const doOcr = String(form.get("do_ocr")) === "true";
      if (!doOcr) {
        return new Response(
          JSON.stringify({
            document: {
              pages: [
                { page_no: 1, text: "" },
                { page_no: 2, text: "" },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          document: {
            pages: [
              {
                page_no: 1,
                text: "Scanned Invoice #8841 Total Due $4,500 under SCAN_OCR_8841.",
                image_png_base64: TINY_PNG_B64,
              },
              { page_no: 2, text: "" },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const withOcr = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: alice,
        filename: "invoice-scan-ocr.pdf",
        bytes: scannedPdf,
        visibility: "private",
        localOnly: true,
        env: doclingEnv,
        doclingFetchImpl: fakeDoclingFetch,
      })
    );

    expect(withOcr.needsTextRecognition).toBe(false);
    expect(withOcr.upload.fromScan).toBe(true);
    expect(withOcr.upload.unreadablePages).toEqual([2]);
    expect(withOcr.upload.pageImageCount).toBe(1);
    expect(withOcr.upload.notice).toContain(SCAN_DERIVED_TEXT_NOTICE);
    expect(withOcr.upload.notice).toContain("Could not read page(s): 2");

    // Verify scan page picture is served to owner Alice and refused to Bob (T43 private!).
    const imgAlice = await Effect.runPromise(
      resolveReadableScanPageImageEffect({
        orgId: alice.orgId,
        requesterUserId: alice.userId,
        notePath: withOcr.notePath,
        page: 1,
        env: doclingEnv,
      })
    );
    expect(imgAlice?.bytes.byteLength).toBeGreaterThan(20);

    const imgBob = await Effect.runPromise(
      resolveReadableScanPageImageEffect({
        orgId: bob.orgId,
        requesterUserId: bob.userId,
        notePath: withOcr.notePath,
        page: 1,
        env: doclingEnv,
      })
    );
    expect(imgBob).toBeNull();

    // Verify private + local-only are preserved on the Documents page.
    const docsAsAlice = await Effect.runPromise(
      listManagedDocumentsEffect({
        orgId: alice.orgId,
        requesterUserId: alice.userId,
        env: doclingEnv,
      })
    );
    const privateRow = docsAsAlice.documents.find((d) => d.notePath === withOcr.notePath);
    expect(privateRow?.visibilityLabel).toBe("Only me");
    expect(privateRow?.cloudModelsAllowed).toBe(false);
    expect(privateRow?.cloudModelsLabel).toBe("Local only");
    expect(privateRow?.fromScan).toBe(true);

    const docsAsBob = await Effect.runPromise(
      listManagedDocumentsEffect({
        orgId: bob.orgId,
        requesterUserId: bob.userId,
        env: doclingEnv,
      })
    );
    expect(docsAsBob.documents.some((d) => d.notePath === withOcr.notePath)).toBe(false);

    // Delete both uploads sharing the same sha256 and verify original, text, page pictures, jobs, and index are all removed!
    await Effect.runPromise(
      deleteManagedDocumentEffect({
        session: alice,
        notePath: noOcr.notePath,
        env: doclingEnv,
      })
    );
    await Effect.runPromise(
      deleteManagedDocumentEffect({
        session: alice,
        notePath: withOcr.notePath,
        env: doclingEnv,
      })
    );

    const vault = join(home, "orgs", alice.orgId);
    await expect(access(join(vault, withOcr.originalPath))).rejects.toThrow();
    await expect(
      access(join(vault, "Documents", "pages", withOcr.upload.sha256!, "page-1.png"))
    ).rejects.toThrow();
    await expect(readVaultTextFile(vault, withOcr.notePath)).rejects.toThrow();

    const afterDelete = await Effect.runPromise(
      listManagedMemoryEffect({
        orgId: alice.orgId,
        requesterUserId: alice.userId,
        env: doclingEnv,
      })
    );
    expect(afterDelete.results.some((r) => r.id === withOcr.notePath)).toBe(false);
  });

  it("rejects damaged files, passwords, zip bombs, and blocks macros + external links with 0 HTTP requests", async () => {
    const { env, alice } = await setupOrg("org_t44_safety");

    // Damaged file
    await expect(
      Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session: alice,
          filename: "broken.docx",
          bytes: Buffer.from("not-a-zip"),
          env,
        })
      )
    ).rejects.toThrow(OfficeDocumentError);

    // Password-protected Office file (OLE2)
    await expect(
      Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session: alice,
          filename: "secret.xlsx",
          bytes: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]),
          env,
        })
      )
    ).rejects.toThrow(/password-protected/i);

    // Zip bomb
    const bomb = buildZip([
      { name: "word/document.xml", data: Buffer.alloc(4 * 1024 * 1024, 0x41), compress: true },
    ]);
    await expect(
      Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session: alice,
          filename: "bomb.docx",
          bytes: bomb,
          officeOptions: { maxUnpackedBytes: 256 * 1024 },
          env,
        })
      )
    ).rejects.toThrow(/unpacked|compression ratio/i);

    // Macro + external link -> neither executes, 0 HTTP requests
    let hits = 0;
    const srv = createServer((_req, res) => {
      hits += 1;
      res.end("no");
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
      const macroDoc = buildZip([
        { name: "word/vbaProject.bin", data: Buffer.from("VBA_AUTOEXEC_PAYLOAD") },
        {
          name: "word/_rels/document.xml.rels",
          data: `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="http://127.0.0.1:${port}/leak.png" TargetMode="External"/></Relationships>`,
        },
        {
          name: "word/document.xml",
          data: `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Safe macro-stripped body text.</w:t></w:r></w:p></w:body></w:document>`,
        },
      ]);
      const res = await Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session: alice,
          filename: "macro-and-link.docx",
          bytes: macroDoc,
          env,
        })
      );
      expect(res.notePath).toMatch(/^Memory\/uploads\/.+\.md$/);
      expect(hits).toBe(0);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("recovers jobs across server restart, caps retries at 2, supports cancel + retry, and preserves private/local-only", async () => {
    const { home, env, alice } = await setupOrg("org_t44_jobs");

    // 1. Enqueue private + local-only docx job, simulate server crash while in `reading`, recover & finish.
    const job = await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: alice,
        filename: "board-private.docx",
        bytes: makeDocxBytes("Confidential", "Board vote approved RESTART_OK_77."),
        visibility: "private",
        localOnly: true,
        env,
      })
    );
    expect(job.status).toBe("waiting");

    // Simulate process holding an ACTIVE lease (must NOT be recovered) vs EXPIRED lease (MUST be recovered).
    const jobFilePath = join(home, "orgs", alice.orgId, "Auth", "document-jobs", `${job.id}.json`);
    const currentJob = JSON.parse(await readFile(jobFilePath, "utf8")) as DocumentConversionJob;
    await writeFile(
      jobFilePath,
      JSON.stringify({
        ...currentJob,
        status: "reading",
        attempts: 1,
        leaseOwner: "server-other",
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
      "utf8"
    );

    const activeCheck = await Effect.runPromise(
      recoverInterruptedDocumentJobsEffect({ orgId: alice.orgId, env })
    );
    expect(activeCheck.requeued).toBe(0);

    // Now expire the lease (simulating server death past TTL).
    await writeFile(
      jobFilePath,
      JSON.stringify({
        ...currentJob,
        status: "reading",
        attempts: 1,
        leaseOwner: "server-dead",
        leaseExpiresAt: new Date(Date.now() - 5_000).toISOString(),
      }),
      "utf8"
    );

    const recovered = await Effect.runPromise(
      recoverInterruptedDocumentJobsEffect({ orgId: alice.orgId, env })
    );
    expect(recovered.requeued).toBe(1);

    const finished = await Effect.runPromise(
      processNextDocumentJobEffect({ orgId: alice.orgId, env })
    );
    expect(finished?.status, `finished=${JSON.stringify(finished)}`).toBe("ready");
    expect(finished?.notePath).toBeTruthy();

    // Verify private + data:local-only preserved on the resulting note & upload record!
    const vault = join(home, "orgs", alice.orgId);
    const md = await readVaultTextFile(vault, finished!.notePath!);
    expect(md).toMatch(/visibility:\s*"?private"?/);
    expect(md).toContain(DATA_LOCAL_ONLY_LABEL);
    expect(stripLocationMarkers(md)).toContain("RESTART_OK_77");

    // 2. Transient failure retries at most twice (3 total attempts -> failed), then manual retry works.
    const retryJob = await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: alice,
        filename: "flaky.txt",
        bytes: Buffer.from("Flaky transient content."),
        env,
      })
    );
    let callCount = 0;
    const alwaysFail = () => {
      callCount += 1;
      return Effect.fail(new Error("transient_io_error"));
    };
    const r1 = await Effect.runPromise(
      processNextDocumentJobEffect({ orgId: alice.orgId, env, uploadImpl: alwaysFail })
    );
    expect(r1?.status).toBe("waiting");
    expect(r1?.retries).toBe(1);

    const r2 = await Effect.runPromise(
      processNextDocumentJobEffect({ orgId: alice.orgId, env, uploadImpl: alwaysFail })
    );
    expect(r2?.status).toBe("waiting");
    expect(r2?.retries).toBe(DOCUMENT_JOB_MAX_RETRIES);

    const r3 = await Effect.runPromise(
      processNextDocumentJobEffect({ orgId: alice.orgId, env, uploadImpl: alwaysFail })
    );
    expect(r3?.status).toBe("failed");
    expect(callCount).toBe(DOCUMENT_JOB_MAX_RETRIES + 1);

    // Manual retry succeeds!
    const requeued = await Effect.runPromise(
      retryDocumentJobEffect({
        orgId: alice.orgId,
        jobId: retryJob.id,
        requesterUserId: alice.userId,
        env,
      })
    );
    expect(requeued?.status).toBe("waiting");
    const r4 = await Effect.runPromise(processNextDocumentJobEffect({ orgId: alice.orgId, env }));
    expect(r4?.status).toBe("ready");

    // 3. Cancel a waiting job removes its staged file.
    const toCancel = await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: alice,
        filename: "cancel-me.txt",
        bytes: Buffer.from("Will cancel."),
        env,
      })
    );
    const cancelled = await Effect.runPromise(
      cancelDocumentJobEffect({
        orgId: alice.orgId,
        jobId: toCancel.id,
        requesterUserId: alice.userId,
        env,
      })
    );
    expect(cancelled?.status).toBe("cancelled");
    const remaining = await Effect.runPromise(readDocumentJobsEffect({ orgId: alice.orgId, env }));
    expect(remaining.find((j) => j.id === toCancel.id)?.status).toBe("cancelled");
  });

  it("fairly schedules User B ahead of User A's 500-file batch and handles 10,000 documents paginated", async () => {
    const { home, env, alice, bob } = await setupOrg("org_t44_scale");

    // Build 500 waiting jobs for Alice + 1 waiting job for Bob.
    const batchJobs: DocumentConversionJob[] = [];
    for (let i = 0; i < 500; i++) {
      batchJobs.push({
        id: `docjob_alice_${String(i).padStart(4, "0")}`,
        orgId: alice.orgId,
        filename: `batch-${i}.txt`,
        ext: ".txt",
        contentType: "text/plain",
        sizeBytes: 64,
        uploaderUserId: alice.userId,
        uploaderEmail: alice.email,
        uploaderDisplayName: alice.displayName,
        visibility: "org",
        localOnly: false,
        status: "waiting",
        retries: 0,
        attempts: 0,
        createdAt: `2026-12-26T10:00:${String(Math.floor(i / 10)).padStart(2, "0")}.${String(i % 10)}00Z`,
        updatedAt: "2026-12-26T10:00:00.000Z",
      });
    }
    batchJobs.push({
      id: "docjob_bob_urgent",
      orgId: bob.orgId,
      filename: "bob-question-doc.txt",
      ext: ".txt",
      contentType: "text/plain",
      sizeBytes: 64,
      uploaderUserId: bob.userId,
      uploaderEmail: bob.email,
      uploaderDisplayName: bob.displayName,
      visibility: "org",
      localOnly: false,
      status: "waiting",
      retries: 0,
      attempts: 0,
      createdAt: "2026-12-26T10:05:00.000Z",
      updatedAt: "2026-12-26T10:05:00.000Z",
    });

    // After serving 1 Alice job, fair round-robin MUST pick Bob's job next (not Alice #2..#500)!
    const first = pickNextFairDocumentJob(batchJobs, null);
    expect(first?.uploaderUserId).toBe(alice.userId);
    const second = pickNextFairDocumentJob(
      batchJobs.filter((j) => j.id !== first!.id),
      first!.uploaderUserId
    );
    expect(second?.id).toBe("docjob_bob_urgent");
    expect(second?.uploaderUserId).toBe(bob.userId);

    // Seed 10,000 upload records and verify paginated Documents list & search stay fast and exact.
    const uploadsPath = join(home, "orgs", alice.orgId, "Auth", "memory-uploads.json");
    const tenThousand: ManagedMemoryUploadRecord[] = Array.from({ length: 10_000 }, (_, i) => ({
      id: `up_bulk_${i}`,
      file:
        i === 7_342 ? "needle-contract-7342.docx" : `bulk-doc-${String(i).padStart(5, "0")}.pdf`,
      meta: "PDF, 12 KB, 3 pages",
      addedBy: alice.displayName,
      uploaderUserId: alice.userId,
      pipeline: "Console upload",
      added: `2026-12-26T00:${String(Math.floor(i / 600)).padStart(2, "0")}:00.000Z`,
      status: "Indexed",
      tone: "ok",
      source: "people",
      notePath: `Memory/uploads/bulk-${i}.md`,
      labels: ["source:untrusted-upload", "clawql-tainted"],
      sizeBytes: 12_288,
      contentType: "application/pdf",
      originalPath: `Documents/${"a".repeat(64)}.pdf`,
      sha256: "a".repeat(64),
      visibility: "org",
      totalPages: 3,
      pagesRead: 3,
    }));
    await updateJsonObject(
      uploadsPath,
      () => ({
        version: 1,
        uploads: tenThousand,
        updatedAt: new Date().toISOString(),
      }),
      env
    );

    const page1 = await Effect.runPromise(
      listManagedDocumentsEffect({
        orgId: alice.orgId,
        requesterUserId: alice.userId,
        offset: 0,
        limit: 50,
        env,
      })
    );
    expect(page1.total).toBe(10_000);
    expect(page1.documents.length).toBe(50);
    expect(page1.hasMore).toBe(true);

    const searchRes = await Effect.runPromise(
      listManagedDocumentsEffect({
        orgId: alice.orgId,
        requesterUserId: alice.userId,
        query: "needle-contract-7342",
        offset: 0,
        limit: 50,
        env,
      })
    );
    expect(searchRes.total).toBe(1);
    expect(searchRes.documents[0]?.name).toBe("needle-contract-7342.docx");
    expect(searchRes.documents[0]?.typeLabel).toBe("Word");

    // Sanity check upload records stayed intact.
    const stored = await Effect.runPromise(
      readManagedMemoryUploadRecordsEffect({ orgId: alice.orgId, env })
    );
    expect(stored.length).toBe(10_000);

    // Confirm resolveReadableOriginalDocumentEffect rejects missing notes cleanly.
    const missingOrig = await Effect.runPromise(
      resolveReadableOriginalDocumentEffect({
        orgId: alice.orgId,
        requesterUserId: alice.userId,
        notePath: "Memory/uploads/does-not-exist.md",
        env,
      })
    );
    expect(missingOrig).toBeNull();
  });

  it("routes Office/PDF/images through Docling when configured, refuses in-process unpacking in hosted mode, and cleans up notes on mid-read cancel", async () => {
    const { home, env, alice } = await setupOrg("org_t44_isolated");

    // 1. Hosted mode WITHOUT DOCLING_BASE_URL must refuse in-process Office/PDF unpacking (Item #4).
    const hostedNoDoclingEnv: NodeJS.ProcessEnv = {
      ...env,
      CLAWQL_CONSOLE_SURFACE: "managed",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_REQUIRE_ISOLATED_CONVERTER: "1",
    };
    delete hostedNoDoclingEnv.DOCLING_BASE_URL;

    await expect(
      Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session: alice,
          filename: "hosted-blocked.docx",
          bytes: makeDocxBytes("Blocked", "Must not unpack in console process."),
          env: hostedNoDoclingEnv,
        })
      )
    ).rejects.toThrow(ISOLATED_CONVERTER_REQUIRED_ERROR);

    // 2. When DOCLING_BASE_URL IS configured, Office + PNG/JPEG/TIFF route through Docling json_content (Items #1, #4, #9).
    const doclingCalls: string[] = [];
    const fakeDoclingFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const form = init?.body as FormData;
      const f = form.get("files") as File;
      doclingCalls.push(f.name);
      return new Response(
        JSON.stringify({
          document: {
            json_content: {
              pages: { "1": { page_no: 1 }, "2": { page_no: 2 } },
              texts: [
                {
                  label: "section_header",
                  text: "Docling Isolated Section",
                  prov: [{ page_no: 1 }],
                },
                {
                  label: "text",
                  text: `Converted remotely for ${f.name} REMOTE_PAGE2_OK.`,
                  prov: [{ page_no: 2 }],
                },
              ],
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const hostedWithDoclingEnv = {
      ...hostedNoDoclingEnv,
      DOCLING_BASE_URL: "http://127.0.0.1:5001",
    };
    // Send arbitrary non-ZIP bytes with .docx ext — proves in-process ZIP parser was NEVER called!
    const docxViaDocling = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: alice,
        filename: "isolated.docx",
        bytes: Buffer.from("NOT_UNPACKED_IN_PROCESS"),
        env: hostedWithDoclingEnv,
        doclingFetchImpl: fakeDoclingFetch,
      })
    );
    expect(doclingCalls).toContain("isolated.docx");
    const vault = join(home, "orgs", alice.orgId);
    const docxNote = await readVaultTextFile(vault, docxViaDocling.notePath);
    expect(docxNote).toContain("<!-- heading: Docling Isolated Section -->");
    expect(docxNote).toContain("REMOTE_PAGE2_OK");

    // PNG / JPEG / TIFF OCR through Docling stamps scan notice and stores original in Documents/.
    const pngBytes = Buffer.from(TINY_PNG_B64, "base64");
    const pngViaDocling = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: alice,
        filename: "receipt.png",
        bytes: pngBytes,
        contentType: "image/png",
        env: hostedWithDoclingEnv,
        doclingFetchImpl: fakeDoclingFetch,
      })
    );
    expect(pngViaDocling.upload.fromScan).toBe(true);
    expect(pngViaDocling.upload.notice).toContain(SCAN_DERIVED_TEXT_NOTICE);
    expect(pngViaDocling.originalPath).toMatch(/^Documents\/[a-f0-9]{64}\.png$/);

    // 3. Mid-read cancellation race test (Item #7): cancel fires while uploadImpl is mid-flight writing a REAL note!
    const raceJob = await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: alice,
        filename: "cancel-mid-read.txt",
        bytes: Buffer.from("Secret content that must disappear on mid-read cancel."),
        env,
      })
    );

    let createdNotePath = "";
    let createdOriginalPath = "";
    const processed = await Effect.runPromise(
      processNextDocumentJobEffect({
        orgId: alice.orgId,
        env,
        uploadImpl: (uploadInput) =>
          Effect.gen(function* () {
            // Write the real note, original, and upload record first...
            const res = yield* uploadManagedMemoryFileEffect(uploadInput);
            createdNotePath = res.notePath;
            createdOriginalPath = res.originalPath;
            // ...then user cancels while `reading` is still finishing!
            yield* cancelDocumentJobEffect({
              orgId: alice.orgId,
              jobId: raceJob.id,
              requesterUserId: alice.userId,
              env,
            });
            return res;
          }),
      })
    );

    expect(processed?.status).toBe("cancelled");
    expect(processed?.notePath).toBeUndefined();
    expect(createdNotePath).toMatch(/^Memory\/uploads\/.+\.md$/);
    // Just-created note, original, and upload record MUST all be removed!
    await expect(readVaultTextFile(vault, createdNotePath)).rejects.toThrow();
    await expect(access(join(vault, createdOriginalPath))).rejects.toThrow();
    const remainingUploads = await Effect.runPromise(
      readManagedMemoryUploadRecordsEffect({ orgId: alice.orgId, env })
    );
    expect(remainingUploads.some((u) => u.notePath === createdNotePath)).toBe(false);
  });

  it("batches a 100-page scan PDF via page_range with saved progress, runs two-pass scan detection (logo page != scan), preserves Excel/Word Docling structure, sweeps expired leases, and prunes 7-day failed staging", async () => {
    const { home, env, alice } = await setupOrg("org_t44_review2");
    const doclingEnv = { ...env, DOCLING_BASE_URL: "http://127.0.0.1:5001" };

    // 1. Real 100-page scan PDF processed in 10-page batches via page_range!
    const hundredPageDoc = await PDFDocument.create();
    for (let i = 0; i < 100; i++) {
      hundredPageDoc.addPage([612, 792]);
    }
    const hundredPageBytes = new Uint8Array(await hundredPageDoc.save());

    const pass1Ranges: string[] = [];
    const pass2Ranges: string[] = [];
    const hundredPageFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const form = init?.body as FormData;
      const doOcr = String(form.get("do_ocr")) === "true";
      const range = form.getAll("page_range").map((v) => Number.parseInt(String(v), 10));
      const start = range[0] ?? 1;
      const end = range[1] ?? 100;
      if (doOcr) pass2Ranges.push(`${start}-${end}`);
      else pass1Ranges.push(`${start}-${end}`);

      const pagesObj: Record<string, { page_no: number }> = {};
      const texts: Array<{ text: string; prov: Array<{ page_no: number }> }> = [];
      for (let p = start; p <= end; p++) {
        pagesObj[String(p)] = { page_no: p };
        if (doOcr) {
          texts.push({
            text: `Scanned text on page ${p} marker SCAN_PAGE_${p}_OK.`,
            prov: [{ page_no: p }],
          });
        }
      }
      return new Response(
        JSON.stringify({ document: { json_content: { pages: pagesObj, texts } } }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const hundredJob = await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: alice,
        filename: "hundred-page-scan.pdf",
        bytes: hundredPageBytes,
        contentType: "application/pdf",
        env: doclingEnv,
      })
    );

    const hundredDone = await Effect.runPromise(
      processNextDocumentJobEffect({
        orgId: alice.orgId,
        env: doclingEnv,
        doclingBatchSize: 10,
        doclingFetchImpl: hundredPageFetch,
      })
    );
    expect(hundredDone?.status).toBe("ready");
    expect(hundredDone?.pagesProcessed).toBe(100);
    expect(hundredDone?.totalPages).toBe(100);
    expect(pass1Ranges).toHaveLength(10);
    expect(pass1Ranges[0]).toBe("1-10");
    expect(pass1Ranges[9]).toBe("91-100");
    expect(pass2Ranges).toHaveLength(10);
    expect(pass2Ranges[9]).toBe("91-100");

    const vault = join(home, "orgs", alice.orgId);
    const hundredMd = await readVaultTextFile(vault, hundredDone!.notePath!);
    expect(hundredMd).toContain("<!-- page: 1 -->");
    expect(hundredMd).toContain("<!-- page: 55 -->");
    expect(hundredMd).toContain("SCAN_PAGE_55_OK");
    expect(hundredMd).toContain("<!-- page: 100 -->");
    expect(hundredMd).toContain("SCAN_PAGE_100_OK");

    // 2. Two-pass accurate scan detection: Page 1 has normal text + company logo (NOT labeled scan!),
    //    Page 2 has no text (OCR'd in Pass 2 and labeled scan!).
    const mixedBytes = await makePdfBytes(["Page 1 normal agreement text with company logo.", ""]);
    const mixedOcrCalls: string[] = [];
    const mixedFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const form = init?.body as FormData;
      const doOcr = String(form.get("do_ocr")) === "true";
      const range = form.getAll("page_range").map((v) => Number.parseInt(String(v), 10));
      if (doOcr) {
        mixedOcrCalls.push(`${range[0]}-${range[1]}`);
        return new Response(
          JSON.stringify({
            document: {
              json_content: {
                pages: { "2": { page_no: 2 } },
                texts: [{ text: "Scanned page two text MIXED_OCR_P2.", prov: [{ page_no: 2 }] }],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          document: {
            json_content: {
              pages: {
                "1": { page_no: 1, image: { uri: `data:image/png;base64,${TINY_PNG_B64}` } },
                "2": { page_no: 2 },
              },
              texts: [
                {
                  text: "Acme Robotics Master Agreement: normal text page with company logo.",
                  prov: [{ page_no: 1 }],
                },
              ],
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const mixedUp = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: alice,
        filename: "logo-plus-scan.pdf",
        bytes: mixedBytes,
        contentType: "application/pdf",
        env: doclingEnv,
        doclingFetchImpl: mixedFetch,
      })
    );
    // Pass 2 OCR ran ONLY on page 2 (never page 1!).
    expect(mixedOcrCalls).toEqual(["2-2"]);
    const mixedMd = await readVaultTextFile(vault, mixedUp.notePath);
    const p1Slice = mixedMd.slice(
      mixedMd.indexOf("<!-- page: 1 -->"),
      mixedMd.indexOf("<!-- page: 2 -->")
    );
    const p2Slice = mixedMd.slice(mixedMd.indexOf("<!-- page: 2 -->"));
    expect(p1Slice).not.toContain(SCAN_DERIVED_TEXT_NOTICE);
    expect(p2Slice).toContain(SCAN_DERIVED_TEXT_NOTICE);
    expect(p2Slice).toContain("MIXED_OCR_P2");

    // 3. Excel real sheet names + real 1-based row numbers & Word body order via Docling!
    const xlsxDoclingFetch = (async () =>
      new Response(
        JSON.stringify({
          document: {
            json_content: {
              body: { children: [{ $ref: "#/groups/0" }, { $ref: "#/groups/1" }] },
              groups: [
                {
                  self_ref: "#/groups/0",
                  name: "sheet: Budget 2026",
                  children: [{ $ref: "#/tables/0" }],
                },
                {
                  self_ref: "#/groups/1",
                  name: "sheet: Payroll",
                  children: [{ $ref: "#/tables/1" }],
                },
              ],
              tables: [
                {
                  self_ref: "#/tables/0",
                  prov: [{ page_no: 1, bbox: { l: 0, t: 11, r: 2, b: 12 } }],
                  data: {
                    grid: [[{ start_row_offset_idx: 0, text: "Hosting" }, { text: "48200" }]],
                  },
                },
                {
                  self_ref: "#/tables/1",
                  prov: [{ page_no: 2, bbox: { l: 0, t: 4, r: 2, b: 5 } }],
                  data: { grid: [[{ start_row_offset_idx: 0, text: "Bonus" }, { text: "9500" }]] },
                },
              ],
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )) as unknown as typeof fetch;

    const xlsxDocling = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: alice,
        filename: "real-sheets.xlsx",
        bytes: Buffer.from("DOCLING_XLSX_BYTES"),
        env: doclingEnv,
        doclingFetchImpl: xlsxDoclingFetch,
      })
    );
    const xlsxMd = await readVaultTextFile(vault, xlsxDocling.notePath);
    expect(xlsxMd).toContain("<!-- sheet: Budget 2026; row: 12 -->");
    expect(xlsxMd).toContain("<!-- sheet: Payroll; row: 5 -->");

    // 4. Periodic sweeper automatically picks up an expired-lease job without any new upload (Item #6)
    //    and prunes failed staged files older than 7 days (Item #7)!
    const stuckJob = await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: alice,
        filename: "sweeper-pickup.txt",
        bytes: Buffer.from("Picked up automatically by periodic sweeper."),
        env,
      })
    );
    const stuckPath = join(
      home,
      "orgs",
      alice.orgId,
      "Auth",
      "document-jobs",
      `${stuckJob.id}.json`
    );
    const stuckRaw = JSON.parse(await readFile(stuckPath, "utf8")) as DocumentConversionJob;
    await writeFile(
      stuckPath,
      JSON.stringify({
        ...stuckRaw,
        status: "reading",
        attempts: 1,
        leaseOwner: "dead-replica",
        leaseExpiresAt: new Date(Date.now() - 10_000).toISOString(),
      }),
      "utf8"
    );

    const stopSweeper = ensureDocumentJobLeaseSweeperStarted(env, 60);
    try {
      let latestStuck: DocumentConversionJob | null = null;
      for (let i = 0; i < 40; i++) {
        latestStuck = await Effect.runPromise(
          getDocumentJobEffect({ orgId: alice.orgId, jobId: stuckJob.id, env })
        );
        if (latestStuck?.status === "ready") break;
        await new Promise((r) => setTimeout(r, 60));
      }
      expect(latestStuck?.status).toBe("ready");
    } finally {
      stopSweeper();
    }

    // 5. 7-day failed-job staging cleanup removes staged bytes & clears stagingRelPath (canRetry=false).
    // Use an isolated org so no in-flight sweeper tick from step 4 can race with the explicit prune assertion.
    const { home: pruneHome, env: pruneEnv, alice: pruneAlice } = await setupOrg("org_t44_prune7d");
    const pruneVault = join(pruneHome, "orgs", pruneAlice.orgId);
    const oldFailed = await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: pruneAlice,
        filename: "old-failed.txt",
        bytes: Buffer.from("Old failed staged payload."),
        env: pruneEnv,
      })
    );
    const oldFailedPath = join(
      pruneHome,
      "orgs",
      pruneAlice.orgId,
      "Auth",
      "document-jobs",
      `${oldFailed.id}.json`
    );
    const oldFailedRaw = JSON.parse(await readFile(oldFailedPath, "utf8")) as DocumentConversionJob;
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    await writeFile(
      oldFailedPath,
      JSON.stringify({
        ...oldFailedRaw,
        status: "failed",
        error: "boom",
        updatedAt: eightDaysAgo,
        finishedAt: eightDaysAgo,
        batchProgress: {
          pagesProcessed: 1,
          totalPages: 2,
          completedPages: [{ page: 1, text: "STALE_FAILED_PAGE_TEXT", fromScan: true }],
          unreadablePages: [],
        },
      }),
      "utf8"
    );

    const prunedCount = await Effect.runPromise(
      pruneExpiredFailedDocumentStagingEffect({ orgId: pruneAlice.orgId, env: pruneEnv })
    );
    expect(prunedCount).toBe(1);
    const afterPrune = await Effect.runPromise(
      getDocumentJobEffect({ orgId: pruneAlice.orgId, jobId: oldFailed.id, env: pruneEnv })
    );
    expect(afterPrune?.stagingRelPath).toBeUndefined();
    expect(afterPrune?.batchProgress).toBeUndefined();
    await expect(access(join(pruneVault, oldFailed.stagingRelPath!))).rejects.toThrow();
  }, 30_000);

  it("strips batchProgress from API DTOs, enforces leaseOwner CAS on progress writes, and preserves batch page pictures across mid-job server restart", async () => {
    const { home, env, alice } = await setupOrg("org_t44_review3");
    const doclingEnv = { ...env, DOCLING_BASE_URL: "http://127.0.0.1:5001" };

    // 1. Mid-job restart preserves page pictures from Batch 1 AND Batch 2 (Item #4)!
    const twoPageScan = await makePdfBytes(["", ""]);
    const restartJob = await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: alice,
        filename: "restart-page-images.pdf",
        bytes: twoPageScan,
        contentType: "application/pdf",
        env: doclingEnv,
      })
    );

    let batch2CrashOnce = true;
    const restartDoclingFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const form = init?.body as FormData;
      const doOcr = String(form.get("do_ocr")) === "true";
      const range = form.getAll("page_range").map((v) => Number.parseInt(String(v), 10));
      const p = range[0] ?? 1;
      if (!doOcr) {
        return new Response(
          JSON.stringify({
            document: { json_content: { pages: { [String(p)]: { page_no: p } }, texts: [] } },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (p === 2 && batch2CrashOnce) {
        batch2CrashOnce = false;
        throw new Error("simulated_server_crash_before_batch_2");
      }
      return new Response(
        JSON.stringify({
          document: {
            json_content: {
              pages: {
                [String(p)]: {
                  page_no: p,
                  image: { uri: `data:image/png;base64,${TINY_PNG_B64}` },
                },
              },
              texts: [
                { text: `Restartable scan page ${p} RESTART_PIC_${p}.`, prov: [{ page_no: p }] },
              ],
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    // Server 1 finishes Batch 1 (saves page 1 picture + batchProgress), then crashes on Batch 2.
    const afterCrash = await Effect.runPromise(
      processNextDocumentJobEffect({
        orgId: alice.orgId,
        env: doclingEnv,
        leaseOwner: "server-1",
        doclingBatchSize: 1,
        doclingFetchImpl: restartDoclingFetch,
      })
    );
    expect(afterCrash?.status).toBe("waiting");
    expect(afterCrash?.pagesProcessed).toBe(1);
    expect(afterCrash?.batchProgress?.savedPageImageNumbers).toEqual([1]);

    // Verify sanitizeDocumentJobForApi strips batchProgress completely (Item #1a).
    const sanitized = sanitizeDocumentJobForApi(afterCrash!);
    expect("batchProgress" in sanitized).toBe(false);
    expect(JSON.stringify(sanitized)).not.toContain("RESTART_PIC_1");

    // Server 2 resumes from Batch 2 and completes the job.
    const afterResume = await Effect.runPromise(
      processNextDocumentJobEffect({
        orgId: alice.orgId,
        env: doclingEnv,
        leaseOwner: "server-2",
        doclingBatchSize: 1,
        doclingFetchImpl: restartDoclingFetch,
      })
    );
    expect(afterResume?.status).toBe("ready");
    expect(afterResume?.batchProgress).toBeUndefined();
    expect(afterResume?.notePath).toBeTruthy();

    // BOTH Batch 1's page-1.png AND Batch 2's page-2.png must be present in Documents/pages/<sha256>/!
    const pic1 = await Effect.runPromise(
      resolveReadableScanPageImageEffect({
        orgId: alice.orgId,
        requesterUserId: alice.userId,
        notePath: afterResume!.notePath!,
        page: 1,
        env: doclingEnv,
      })
    );
    const pic2 = await Effect.runPromise(
      resolveReadableScanPageImageEffect({
        orgId: alice.orgId,
        requesterUserId: alice.userId,
        notePath: afterResume!.notePath!,
        page: 2,
        env: doclingEnv,
      })
    );
    expect(pic1?.bytes.byteLength).toBeGreaterThan(20);
    expect(pic2?.bytes.byteLength).toBeGreaterThan(20);

    // 2. Stale leaseOwner CAS check (Item #3): Server A cannot overwrite Server B's progress!
    const casJob = await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: alice,
        filename: "cas-lease.txt",
        bytes: Buffer.from("Lease CAS test"),
        env,
      })
    );
    const casPath = join(home, "orgs", alice.orgId, "Auth", "document-jobs", `${casJob.id}.json`);
    const casRaw = JSON.parse(await readFile(casPath, "utf8")) as DocumentConversionJob;
    await writeFile(
      casPath,
      JSON.stringify({
        ...casRaw,
        status: "reading",
        leaseOwner: "server-b",
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        pagesProcessed: 20,
        totalPages: 50,
      }),
      "utf8"
    );

    const staleWriteOk = await Effect.runPromise(
      updateDocumentJobProgressCasEffect({
        orgId: alice.orgId,
        jobId: casJob.id,
        leaseOwner: "server-a-stale",
        progress: {
          pagesProcessed: 10,
          totalPages: 50,
          completedPages: [{ page: 1, text: "STALE_OVERWRITE", fromScan: false }],
          unreadablePages: [],
        },
        env,
      })
    );
    expect(staleWriteOk).toBe(false);

    const verifiedCas = await Effect.runPromise(
      getDocumentJobEffect({ orgId: alice.orgId, jobId: casJob.id, env })
    );
    expect(verifiedCas?.leaseOwner).toBe("server-b");
    expect(verifiedCas?.pagesProcessed).toBe(20);
    expect(verifiedCas?.batchProgress).toBeUndefined();

    // 3. Item #1a: When `inspectPdfPageCount` returns `null`, still batches in 10-page `page_range`
    //    windows and stops cleanly on Docling's past-EOF response (tested on an exact 10-page PDF
    //    AND a 12-page PDF!).
    const fallbackRanges: string[] = [];
    const fallbackFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const form = init?.body as FormData;
      const range = form.getAll("page_range").map((v) => Number.parseInt(String(v), 10));
      const start = range[0] ?? 1;
      const end = range[1] ?? 10;
      fallbackRanges.push(`${start}-${end}`);
      // Simulate a 10-page PDF: [1,10] returns 10 pages, [11,20] returns Docling v1.14.3 past-EOF!
      if (start > 10) {
        return new Response(
          JSON.stringify({
            status: "failure",
            errors: [],
            document: { filename: "unknown-count.pdf", json_content: null, md_content: null },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      const pagesObj: Record<string, { page_no: number }> = {};
      const texts: Array<{ text: string; prov: Array<{ page_no: number }> }> = [];
      for (let p = start; p <= Math.min(10, end); p++) {
        pagesObj[String(p)] = { page_no: p };
        texts.push({
          text: `Fallback batch native text on page ${p} FALLBACK_P${p}_OK.`,
          prov: [{ page_no: p }],
        });
      }
      return new Response(
        JSON.stringify({ document: { json_content: { pages: pagesObj, texts } } }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const fallbackUpload = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: alice,
        filename: "unknown-count.pdf",
        bytes: Buffer.from("%PDF-1.7\nfallback-batch-bytes"),
        contentType: "application/pdf",
        env: doclingEnv,
        doclingBatchSize: 10,
        inspectPageCountImpl: async () => null,
        doclingFetchImpl: fallbackFetch,
      })
    );
    expect(fallbackRanges).toEqual(["1-10", "11-20"]);
    expect(fallbackUpload.upload.totalPages).toBe(10);
    const fallbackMd = await readVaultTextFile(
      join(home, "orgs", alice.orgId),
      fallbackUpload.notePath
    );
    expect(fallbackMd).toContain("<!-- page: 10 -->");
    expect(fallbackMd).toContain("FALLBACK_P10_OK");

    // 4. Item #2: Rendered page pictures MUST be saved strictly BEFORE `onBatchProgress` commits!
    //    Also prove a crash right after picture save before progress save resumes cleanly with zero lost pictures.
    const orderEvents: string[] = [];
    let failProgressOnce = true;
    const savedBeforeProgress = new Map<number, Uint8Array>();

    const twoPageOrderPdf = await makePdfBytes(["", ""]);
    const orderFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const form = init?.body as FormData;
      const doOcr = String(form.get("do_ocr")) === "true";
      const range = form.getAll("page_range").map((v) => Number.parseInt(String(v), 10));
      const p = range[0] ?? 1;
      if (!doOcr) {
        return new Response(
          JSON.stringify({
            document: { json_content: { pages: { [String(p)]: { page_no: p } }, texts: [] } },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          document: {
            json_content: {
              pages: {
                [String(p)]: {
                  page_no: p,
                  image: { uri: `data:image/png;base64,${TINY_PNG_B64}` },
                },
              },
              texts: [{ text: `Order test scan page ${p} ORDER_OK_${p}.`, prov: [{ page_no: p }] }],
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    // Attempt 1 crashes right AFTER saving page 1's picture, BEFORE saving progress.
    await expect(
      Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session: alice,
          filename: "order-crash.pdf",
          bytes: twoPageOrderPdf,
          contentType: "application/pdf",
          env: doclingEnv,
          doclingBatchSize: 1,
          doclingFetchImpl: orderFetch,
          onSaveBatchPageImages: (imgs) => {
            for (const img of imgs) {
              orderEvents.push(`save_pictures_p${img.page}`);
              savedBeforeProgress.set(img.page, img.pngBytes);
            }
          },
          onBatchProgress: (prog) => {
            orderEvents.push(`save_progress_p${prog.pagesProcessed}`);
            if (failProgressOnce) {
              failProgressOnce = false;
              throw new Error("simulated_crash_after_picture_save_before_progress_save");
            }
          },
        })
      )
    ).rejects.toThrow("simulated_crash_after_picture_save_before_progress_save");

    // Picture for page 1 was saved BEFORE progress failed!
    expect(orderEvents).toEqual(["save_pictures_p1", "save_progress_p1"]);
    expect(savedBeforeProgress.has(1)).toBe(true);

    // Attempt 2 resumes cleanly and saves pictures strictly before progress on every batch.
    orderEvents.length = 0;
    const recoveredOrder = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: alice,
        filename: "order-crash.pdf",
        bytes: twoPageOrderPdf,
        contentType: "application/pdf",
        env: doclingEnv,
        doclingBatchSize: 1,
        doclingFetchImpl: orderFetch,
        loadRestoredPageImages: async () =>
          [...savedBeforeProgress.entries()].map(([page, pngBytes]) => ({ page, pngBytes })),
        onSaveBatchPageImages: (imgs) => {
          for (const img of imgs) {
            orderEvents.push(`save_pictures_p${img.page}`);
            savedBeforeProgress.set(img.page, img.pngBytes);
          }
        },
        onBatchProgress: (prog) => {
          orderEvents.push(`save_progress_p${prog.pagesProcessed}`);
        },
      })
    );
    expect(orderEvents).toEqual([
      "save_pictures_p1",
      "save_progress_p1",
      "save_pictures_p2",
      "save_progress_p2",
    ]);
    expect(recoveredOrder.upload.pageImageCount).toBe(2);
  }, 20_000);

  it("Follow-up to #1945 (file mode): lost-lease cleanup & failed ingest preserve shared original and page pictures while another server has an active job for the same hash, and delete once unreferenced", async () => {
    const { home, env, alice } = await setupOrg("org_t44_shared_guard");
    const doclingEnv: NodeJS.ProcessEnv = {
      ...env,
      DOCLING_BASE_URL: "http://127.0.0.1:5999",
    };

    const pdfBytes = await makePdfBytes([""]);
    const sha256 = createHash("sha256").update(pdfBytes).digest("hex");
    const vault = join(home, "orgs", alice.orgId);
    const originalAbs = join(vault, "Documents", `${sha256}.pdf`);
    const page1Abs = join(vault, "Documents", "pages", sha256, "page-1.png");

    const stubDoclingFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const form = init?.body as FormData;
      const doOcr = String(form.get("do_ocr")) === "true";
      if (!doOcr) {
        return new Response(
          JSON.stringify({
            document: { json_content: { pages: { "1": { page_no: 1 } }, texts: [] } },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          document: {
            json_content: {
              pages: {
                "1": {
                  page_no: 1,
                  image: { uri: `data:image/png;base64,${TINY_PNG_B64}` },
                },
              },
              texts: [{ text: "Shared original scan SHARED_GUARD_OK.", prov: [{ page_no: 1 }] }],
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const job = await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: alice,
        filename: "shared-scan.pdf",
        bytes: pdfBytes,
        contentType: "application/pdf",
        env: doclingEnv,
      })
    );
    expect(job.sha256).toBe(sha256);

    // Server 1 claims the job, writes original + page picture + upload record, then pauses
    // right before processNextDocumentJobEffect commits the job as ready.
    let server1Uploaded!: () => void;
    const server1UploadedPromise = new Promise<void>((r) => {
      server1Uploaded = r;
    });
    let releaseServer1!: () => void;
    const server1Hold = new Promise<void>((r) => {
      releaseServer1 = r;
    });

    const server1Task = Effect.runPromise(
      processNextDocumentJobEffect({
        orgId: alice.orgId,
        env: doclingEnv,
        leaseOwner: "server-1",
        leaseTtlMs: 60_000,
        doclingFetchImpl: stubDoclingFetch,
        uploadImpl: (uploadIn) =>
          Effect.gen(function* () {
            const res = yield* uploadManagedMemoryFileEffect(uploadIn);
            server1Uploaded();
            yield* Effect.promise(() => server1Hold);
            return res;
          }),
      })
    );

    await server1UploadedPromise;

    // Lease expires and Server 2 claims the same job.
    const recovered = await Effect.runPromise(
      recoverInterruptedDocumentJobsEffect({
        orgId: alice.orgId,
        env: doclingEnv,
        nowMs: Date.now() + 120_000,
      })
    );
    expect(recovered.requeued).toBe(1);

    // Server 2 stores the shared original + page picture, then pauses BEFORE saving its upload record.
    let server2StoredFiles!: () => void;
    const server2StoredFilesPromise = new Promise<void>((r) => {
      server2StoredFiles = r;
    });
    let releaseServer2!: () => void;
    const server2Hold = new Promise<void>((r) => {
      releaseServer2 = r;
    });

    const server2Task = Effect.runPromise(
      processNextDocumentJobEffect({
        orgId: alice.orgId,
        env: doclingEnv,
        leaseOwner: "server-2",
        leaseTtlMs: 60_000,
        doclingFetchImpl: stubDoclingFetch,
        uploadImpl: (uploadIn) =>
          uploadManagedMemoryFileEffect({
            ...uploadIn,
            ingestImpl: async (v, req) => {
              // At this point storeOriginalDocumentFile + storeScanPageImages have run,
              // but Server 2 has NOT saved its upload record to Auth/memory-uploads.json yet!
              server2StoredFiles();
              await server2Hold;
              return executeMemoryIngestCore(v, req);
            },
          }),
      })
    );

    await server2StoredFilesPromise;

    // Server 1 now finishes and runs lost-lease cleanup while Server 2 is still reading
    // (before Server 2's upload record exists in Auth/memory-uploads.json!).
    releaseServer1();
    await server1Task;

    // Active job check sees Server 2's reading job -> shared original AND page picture MUST survive!
    expect(
      await Effect.runPromise(
        hasActiveDocumentJobForHashEffect({
          orgId: alice.orgId,
          sha256,
          env: doclingEnv,
        })
      )
    ).toBe(true);
    await expect(access(originalAbs)).resolves.toBeUndefined();
    await expect(access(page1Abs)).resolves.toBeUndefined();

    // Even if a stale Server 1 ingest fails and runs cleanupOrphanedOriginalEffect,
    // Server 2's active lease on `job.id` MUST protect the shared original and page picture!
    await expect(
      Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session: alice,
          filename: "shared-scan.pdf",
          bytes: pdfBytes,
          contentType: "application/pdf",
          env: doclingEnv,
          jobId: job.id,
          leaseOwner: "server-1",
          doclingFetchImpl: stubDoclingFetch,
          ingestImpl: async () => {
            throw new Error("stale_server_ingest_boom");
          },
        })
      )
    ).rejects.toThrow("stale_server_ingest_boom");
    await expect(access(originalAbs)).resolves.toBeUndefined();
    await expect(access(page1Abs)).resolves.toBeUndefined();

    // Release Server 2 so it saves its upload record and marks the job ready.
    releaseServer2();
    const server2Final = await server2Task;
    expect(server2Final?.status).toBe("ready");
    expect(server2Final?.notePath).toBeTruthy();

    // Both original PDF and rendered page-1 picture are intact and readable through Server 2's record!
    await expect(access(originalAbs)).resolves.toBeUndefined();
    await expect(access(page1Abs)).resolves.toBeUndefined();
    const readableOrig = await Effect.runPromise(
      resolveReadableOriginalDocumentEffect({
        orgId: alice.orgId,
        requesterUserId: alice.userId,
        notePath: server2Final!.notePath!,
        env: doclingEnv,
      })
    );
    expect(readableOrig?.bytes.byteLength).toBe(pdfBytes.byteLength);
    const readablePage1 = await Effect.runPromise(
      resolveReadableScanPageImageEffect({
        orgId: alice.orgId,
        requesterUserId: alice.userId,
        notePath: server2Final!.notePath!,
        page: 1,
        env: doclingEnv,
      })
    );
    expect(readablePage1?.bytes.byteLength).toBeGreaterThan(0);

    // Once Server 2's document is deleted (no remaining upload record AND no active job for `sha256`),
    // cleanup DOES delete both the original and its page pictures!
    await Effect.runPromise(
      deleteManagedDocumentEffect({
        session: alice,
        notePath: server2Final!.notePath!,
        env: doclingEnv,
      })
    );
    expect(
      await Effect.runPromise(
        hasActiveDocumentJobForHashEffect({
          orgId: alice.orgId,
          sha256,
          env: doclingEnv,
        })
      )
    ).toBe(false);
    await expect(access(originalAbs)).rejects.toThrow();
    await expect(access(page1Abs)).rejects.toThrow();

    // Also prove cleanupOrphanedOriginalEffect deletes an unreferenced original when NO active job exists.
    await expect(
      Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session: alice,
          filename: "shared-scan.pdf",
          bytes: pdfBytes,
          contentType: "application/pdf",
          env: doclingEnv,
          doclingFetchImpl: stubDoclingFetch,
          ingestImpl: async () => {
            throw new Error("unreferenced_ingest_boom");
          },
        })
      )
    ).rejects.toThrow("unreferenced_ingest_boom");
    await expect(access(originalAbs)).rejects.toThrow();
    await expect(access(page1Abs)).rejects.toThrow();
  }, 20_000);

  it("Follow-up to #1952 (file mode): erasing a note during a waiting job keeps the shared original/pictures, and cancelling or failing that job deletes them when unreferenced", async () => {
    const { home, env, alice } = await setupOrg("org_t44_erase_then_cancel");
    const doclingEnv: NodeJS.ProcessEnv = {
      ...env,
      DOCLING_BASE_URL: "http://127.0.0.1:5999",
    };

    const pdfBytes = await makePdfBytes([""]);
    const sha256 = createHash("sha256").update(pdfBytes).digest("hex");
    const vault = join(home, "orgs", alice.orgId);
    const originalAbs = join(vault, "Documents", `${sha256}.pdf`);
    const page1Abs = join(vault, "Documents", "pages", sha256, "page-1.png");

    const stubDoclingFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const form = init?.body as FormData;
      const doOcr = String(form.get("do_ocr")) === "true";
      if (!doOcr) {
        return new Response(
          JSON.stringify({
            document: { json_content: { pages: { "1": { page_no: 1 } }, texts: [] } },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          document: {
            json_content: {
              pages: {
                "1": {
                  page_no: 1,
                  image: { uri: `data:image/png;base64,${TINY_PNG_B64}` },
                },
              },
              texts: [{ text: "Erase-then-cancel scan ERASE_CANCEL_OK.", prov: [{ page_no: 1 }] }],
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    // 1. Upload & finish note A for PDF with hash H (creates Documents/<H>.pdf + Documents/pages/<H>/page-1.png).
    const noteA = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: alice,
        filename: "erase-cancel-a.pdf",
        bytes: pdfBytes,
        contentType: "application/pdf",
        env: doclingEnv,
        doclingFetchImpl: stubDoclingFetch,
      })
    );
    await expect(access(originalAbs)).resolves.toBeUndefined();
    await expect(access(page1Abs)).resolves.toBeUndefined();

    // 2. Enqueue a waiting job B for the SAME PDF (hash H).
    const jobB = await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: alice,
        filename: "erase-cancel-b.pdf",
        bytes: pdfBytes,
        contentType: "application/pdf",
        env: doclingEnv,
      })
    );
    expect(jobB.status).toBe("waiting");
    expect(jobB.sha256).toBe(sha256);

    // 3. Erase note A while job B is waiting -> original & page pictures MUST stay on disk!
    await Effect.runPromise(
      deleteManagedDocumentEffect({
        session: alice,
        notePath: noteA.notePath,
        env: doclingEnv,
      })
    );
    await expect(access(originalAbs)).resolves.toBeUndefined();
    await expect(access(page1Abs)).resolves.toBeUndefined();

    // 4. Cancel job B -> now ZERO upload records and ZERO active jobs use H -> files MUST be gone!
    const cancelledB = await Effect.runPromise(
      cancelDocumentJobEffect({
        orgId: alice.orgId,
        jobId: jobB.id,
        requesterUserId: alice.userId,
        isAdmin: true,
        env: doclingEnv,
      })
    );
    expect(cancelledB?.status).toBe("cancelled");
    await expect(access(originalAbs)).rejects.toThrow();
    await expect(access(page1Abs)).rejects.toThrow();

    // 5. Same sequence when the waiting job FAILS terminally without producing a note.
    const noteC = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: alice,
        filename: "erase-fail-c.pdf",
        bytes: pdfBytes,
        contentType: "application/pdf",
        env: doclingEnv,
        doclingFetchImpl: stubDoclingFetch,
      })
    );
    const jobD = await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: alice,
        filename: "erase-fail-d.pdf",
        bytes: pdfBytes,
        contentType: "application/pdf",
        env: doclingEnv,
      })
    );
    await Effect.runPromise(
      deleteManagedDocumentEffect({
        session: alice,
        notePath: noteC.notePath,
        env: doclingEnv,
      })
    );
    await expect(access(originalAbs)).resolves.toBeUndefined();
    await expect(access(page1Abs)).resolves.toBeUndefined();

    const failedD = await Effect.runPromise(
      processNextDocumentJobEffect({
        orgId: alice.orgId,
        env: doclingEnv,
        leaseOwner: "server-fail-test",
        uploadImpl: () => Effect.fail(new Error("corrupt_pdf_permanent")),
      })
    );
    expect(failedD?.id).toBe(jobD.id);
    expect(failedD?.status).toBe("failed");
    await expect(access(originalAbs)).rejects.toThrow();
    await expect(access(page1Abs)).rejects.toThrow();

    // 6. Safety: if an upload record STILL exists when another job is cancelled, files MUST stay!
    const noteE = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: alice,
        filename: "still-referenced-e.pdf",
        bytes: pdfBytes,
        contentType: "application/pdf",
        env: doclingEnv,
        doclingFetchImpl: stubDoclingFetch,
      })
    );
    expect(noteE.notePath).toBeTruthy();
    const jobF = await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: alice,
        filename: "still-referenced-f.pdf",
        bytes: pdfBytes,
        contentType: "application/pdf",
        env: doclingEnv,
      })
    );
    await Effect.runPromise(
      cancelDocumentJobEffect({
        orgId: alice.orgId,
        jobId: jobF.id,
        requesterUserId: alice.userId,
        isAdmin: true,
        env: doclingEnv,
      })
    );
    await expect(access(originalAbs)).resolves.toBeUndefined();
    await expect(access(page1Abs)).resolves.toBeUndefined();
  }, 20_000);
});
