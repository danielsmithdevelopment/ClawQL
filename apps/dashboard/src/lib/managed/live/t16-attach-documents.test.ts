import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createOrg } from "clawql-payments";
import { Effect } from "effect";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { afterEach, describe, expect, it } from "vitest";

import { seedState } from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import { memorySourceHref } from "@/lib/managed/agent-chat-sources-view";
import { isUnsafeInlineDocument } from "@/lib/managed/document-upload-types";
import { sendAgentChatTurnEffect } from "@/lib/managed/live/agent-chat-turn";
import { getAgentChatSessionEffect } from "@/lib/managed/live/agent-session-journal";
import { eraseManagedMemorySubjectEffect, getManagedMemoryEffect } from "@/lib/managed/live/memory";
import {
  classifyUploadFile,
  extractPdfPlaintext,
  PDF_NEEDS_TEXT_RECOGNITION_STATUS,
  PDF_SCAN_CHAT_NOTICE,
  PdfUploadError,
  readManagedMemoryUploadRecordsEffect,
  resolveReadableOriginalDocumentEffect,
  uploadManagedMemoryFileEffect,
} from "@/lib/managed/live/memory-upload";
import { findPassageMatchIndices } from "@/lib/managed/pdf-passage-highlight";

const dashboardSrc = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const cleanupDirs: string[] = [];

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "clawql-t16-"));
  cleanupDirs.push(dir);
  return dir;
}

async function seedBillingOrg(orgId: string, env: NodeJS.ProcessEnv, adminId = "user_alice") {
  await createOrg(
    {
      orgId,
      billingAdminTenantId: adminId,
      planId: "internal",
    },
    { ...env, CLAWQL_CREDITS_ENABLED: "1" }
  );
}

function makeSession(orgId: string, userId = "user_alice", role = "Member") {
  return {
    mode: "mock" as const,
    userId,
    email: `${userId}@example.test`,
    displayName: userId,
    role,
    initials: "AL",
    orgId,
    orgName: orgId,
    planLabel: "Team plan",
  };
}

async function buildTextPdf(pages: readonly (readonly string[])[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const lines of pages) {
    const page = doc.addPage([612, 792]);
    let y = 740;
    for (const line of lines) {
      if (line) {
        page.drawText(line, { x: 48, y, size: 12, font });
      }
      y -= 18;
    }
  }
  return doc.save();
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function startFakeCloudServer(seen: string[]): Promise<{
  readonly v1BaseUrl: string;
  readonly close: () => Promise<void>;
}> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = req.url ?? "";
      if (req.method === "GET" && url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "fake-cloud-model" }] }));
        return;
      }
      const body = await readBody(req);
      seen.push(body);
      const parsed = JSON.parse(body || "{}") as { stream?: boolean };
      if (parsed.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "The clause is on page 2 [1]." } }] })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            choices: [{ finish_reason: "stop", delta: {} }],
            usage: { prompt_tokens: 10, completion_tokens: 6 },
          })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ choices: [{ message: { content: "The clause is on page 2 [1]." } }] })
      );
    })();
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("missing address");
      resolve({
        v1BaseUrl: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise((done, fail) => server.close((err) => (err ? fail(err) : done()))),
      });
    });
  });
}

describe("T16 attach documents and link answers to the page", () => {
  it("extracts a 3-page PDF keeping line breaks, links answers on page 2 to page 2, strips page markers before model, and survives reload", async () => {
    const home = await makeTempHome();
    const orgId = "org_t16_three_page";
    const seen: string[] = [];
    const server = await startFakeCloudServer(seen);
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CLAWQL_HOME: home,
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_MANAGED_DATA_SOURCE: "live",
        CLAWQL_MEMORY_DB: "0",
        CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
        CLAWQL_OPENAI_BASE_URL: server.v1BaseUrl,
        NODE_ENV: "test",
        CLAWQL_E2E_HARNESS: "1",
      };
      await seedBillingOrg(orgId, env);

      // Write org OpenAI key + allow cloud documents for OpenAI.
      const orgRoot = join(home, "orgs", orgId);
      await mkdir(join(orgRoot, "vault"), { recursive: true });
      await writeFile(
        join(orgRoot, "vault", "providers.json"),
        JSON.stringify({ openaiApiKey: "sk-t16-test-openai-key-111111" }),
        "utf8"
      );
      await mkdir(join(orgRoot, "Dashboard"), { recursive: true });
      await seedState(
        join(orgRoot, "Dashboard", "data-policy.json"),
        {
          version: 1,
          documents: "cloud_allowed",
          allowedProviders: ["openai"],
          changedBy: "admin",
          changedAt: "2026-12-26T00:00:00.000Z",
        },
        env
      );

      const pdfBytes = await buildTextPdf([
        ["Page One Overview", "General introduction about Northwind services."],
        [
          "Page Two Termination Clause",
          "Termination notice period is 45 calendar days under clause ZEPHYR_45_DAYS.",
        ],
        ["Page Three Appendix", "Billing contact and mailing address details."],
      ]);

      // Verify extractPdfPlaintext keeps page structure and line breaks.
      const extracted = await extractPdfPlaintext(pdfBytes);
      expect(extracted.truncated).toBe(false);
      expect(extracted.pages).toHaveLength(3);
      expect(extracted.pages[0]?.text).toContain("Page One Overview\nGeneral introduction");
      expect(extracted.pages[1]?.page).toBe(2);
      expect(extracted.pages[1]?.text).toContain("ZEPHYR_45_DAYS");

      const uploaded = await Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session: makeSession(orgId, "user_alice"),
          filename: "three-page-msa.pdf",
          bytes: pdfBytes,
          contentType: "application/pdf",
          visibility: "private",
          env,
        })
      );
      expect(uploaded.needsTextRecognition).toBe(false);
      expect(uploaded.originalPath).toMatch(/^Documents\/[a-f0-9]{64}\.pdf$/);
      expect(await exists(join(orgRoot, uploaded.originalPath))).toBe(true);

      const savedMarkdown = await readFile(join(orgRoot, uploaded.notePath), "utf8");
      expect(savedMarkdown).toContain("<!-- page: 1 -->");
      expect(savedMarkdown).toContain("<!-- page: 2 -->");
      expect(savedMarkdown).toContain("<!-- page: 3 -->");

      // Send a turn with the attached PDF asking about page 2.
      const session = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "What is the termination notice period under ZEPHYR_45_DAYS?",
          providerId: "openai",
          modelId: "fake-cloud-model",
          orgId,
          actor: "alice@example.test",
          actorUserId: "user_alice",
          attachedNotePaths: [uploaded.notePath],
          env,
        })
      );

      // Model text must include page 2 fact and NEVER contain <!-- page: N --> markers.
      const lastBody = seen[seen.length - 1] ?? "";
      expect(lastBody).toContain("ZEPHYR_45_DAYS");
      expect(lastBody).not.toContain("<!-- page:");

      // Reload from journal: source links to page 2 and survives reload!
      const reloaded = await Effect.runPromise(
        getAgentChatSessionEffect({ id: session.id, orgId, env })
      );
      const agentMsg = reloaded?.messages.find((m) => m.role === "agent");
      expect(agentMsg?.sources?.[0]?.notePath).toBe(uploaded.notePath);
      expect(agentMsg?.sources?.[0]?.page).toBe(2);
      const href = memorySourceHref(agentMsg!.sources![0]!);
      expect(href).toContain("page=2");
      expect(href).toContain("#passage=");
      expect(href).not.toContain("?passage=");
      expect(href).not.toContain("&passage=");

      // Exact-path Memory detail reports original PDF availability.
      const detail = await Effect.runPromise(
        getManagedMemoryEffect(uploaded.notePath, { orgId, env, requesterUserId: "user_alice" })
      );
      expect(detail.result?.originalAvailable).toBe(true);
      expect(detail.result?.originalExt).toBe(".pdf");
    } finally {
      await server.close();
    }
  }, 30_000);

  it("picks the best matching page for a long multi-page document exceeding the turn char budget", async () => {
    const home = await makeTempHome();
    const orgId = "org_t16_long_doc";
    const seen: string[] = [];
    const server = await startFakeCloudServer(seen);
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CLAWQL_HOME: home,
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_MANAGED_DATA_SOURCE: "live",
        CLAWQL_MEMORY_DB: "0",
        CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
        CLAWQL_OPENAI_BASE_URL: server.v1BaseUrl,
        NODE_ENV: "test",
        CLAWQL_E2E_HARNESS: "1",
      };
      const orgRoot = join(home, "orgs", orgId);
      await mkdir(join(orgRoot, "vault"), { recursive: true });
      await writeFile(
        join(orgRoot, "vault", "providers.json"),
        JSON.stringify({ openaiApiKey: "sk-t16-long-openai-key-222222" }),
        "utf8"
      );
      await mkdir(join(orgRoot, "Dashboard"), { recursive: true });
      await seedState(
        join(orgRoot, "Dashboard", "data-policy.json"),
        {
          version: 1,
          documents: "cloud_allowed",
          allowedProviders: ["openai"],
          changedBy: "admin",
          changedAt: "2026-12-26T00:00:00.000Z",
        },
        env
      );

      // Write a 10-page document (> 16,000 chars total, exceeding TURN_CONTEXT_MAX_CHARS = 12,000)
      // where the distinctive answer lives on page 8.
      const filler = "Standard boilerplate terms and general definitions. ".repeat(40);
      const pageBlocks: string[] = [];
      for (let p = 1; p <= 10; p++) {
        pageBlocks.push(
          p === 8
            ? `<!-- page: 8 -->\nIndemnity cap is 2.5x annual fees under QUASAR_CAP_888.\n${filler}`
            : `<!-- page: ${p} -->\nPage ${p} filler section.\n${filler}`
        );
      }
      const noteRel = "Memory/uploads/long-contract.md";
      await mkdir(join(orgRoot, "Memory", "uploads"), { recursive: true });
      await writeFile(
        join(orgRoot, noteRel),
        `---\ntitle: Long Contract\nifc_labels: ["source:untrusted-upload"]\n---\n${pageBlocks.join("\n\n")}\n`,
        "utf8"
      );

      const session = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "What is the indemnity cap under QUASAR_CAP_888?",
          providerId: "openai",
          modelId: "fake-cloud-model",
          orgId,
          actor: "alice@example.test",
          actorUserId: "user_alice",
          attachedNotePaths: [noteRel],
          env,
        })
      );
      const lastBody = seen[seen.length - 1] ?? "";
      expect(lastBody).toContain("QUASAR_CAP_888");
      expect(lastBody).not.toContain("<!-- page:");
      const agentMsg = session.messages.find((m) => m.role === "agent");
      expect(agentMsg?.sources?.[0]?.page).toBe(8);
    } finally {
      await server.close();
    }
  }, 30_000);

  it("marks a scanned PDF (<32 readable chars) as Needs text recognition with warning tone and scan chat notice", async () => {
    const home = await makeTempHome();
    const orgId = "org_t16_scan";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MEMORY_DB: "0",
    };
    await seedBillingOrg(orgId, env);

    const blankScanPdf = await buildTextPdf([[""]]);
    const uploaded = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: makeSession(orgId),
        filename: "scanned-invoice.pdf",
        bytes: blankScanPdf,
        contentType: "application/pdf",
        env,
      })
    );
    expect(uploaded.needsTextRecognition).toBe(true);
    expect(uploaded.upload.status).toBe(PDF_NEEDS_TEXT_RECOGNITION_STATUS);
    expect(uploaded.upload.tone).toBe("warn");
    expect(uploaded.notice).toBe(PDF_SCAN_CHAT_NOTICE);
  });

  it("handles a 501-page PDF by reading up to the 500-page limit and reporting which pages were read", async () => {
    const home = await makeTempHome();
    const orgId = "org_t16_501";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MEMORY_DB: "0",
    };
    await seedBillingOrg(orgId, env);

    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 1; i <= 501; i++) {
      const page = doc.addPage([200, 100]);
      if (i <= 2 || i === 501) {
        page.drawText(`Page ${i} contract clause reference text number ${i}`, {
          x: 10,
          y: 50,
          size: 10,
          font,
        });
      }
    }
    const pdf501 = await doc.save();

    const uploaded = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: makeSession(orgId),
        filename: "huge-501.pdf",
        bytes: pdf501,
        contentType: "application/pdf",
        env,
      })
    );
    expect(uploaded.truncated).toBe(true);
    expect(uploaded.upload.pagesRead).toBe(500);
    expect(uploaded.upload.totalPages).toBe(501);
    expect(uploaded.notice).toContain("1–500");
    expect(uploaded.notice).toContain("501");
  }, 60_000);

  it("rejects corrupt PDFs and password-protected PDFs cleanly without crashing", async () => {
    const home = await makeTempHome();
    const orgId = "org_t16_bad_pdf";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MEMORY_DB: "0",
    };
    await seedBillingOrg(orgId, env);

    const corruptBytes = new TextEncoder().encode("%PDF-1.7\nnot a real pdf stream at all!!!");
    await expect(
      Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session: makeSession(orgId),
          filename: "corrupt.pdf",
          bytes: corruptBytes,
          contentType: "application/pdf",
          env,
        })
      )
    ).rejects.toThrow(/damaged/i);

    // Minimal encrypted PDF fixture that triggers pdfjs PasswordException.
    const encryptedPdf = new TextEncoder().encode(
      [
        "%PDF-1.4",
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
        "2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj",
        "3 0 obj << /Filter /Standard /V 1 /R 2 /O (01234567890123456789012345678901) /U (01234567890123456789012345678901) /P -4 >> endobj",
        "xref",
        "0 4",
        "0000000000 65535 f ",
        "0000000009 00000 n ",
        "0000000058 00000 n ",
        "0000000109 00000 n ",
        "trailer << /Size 4 /Root 1 0 R /Encrypt 3 0 R /ID [<0123456789abcdef> <0123456789abcdef>] >>",
        "startxref",
        "245",
        "%%EOF",
      ].join("\n")
    );
    await expect(extractPdfPlaintext(encryptedPdf)).rejects.toThrow(PdfUploadError);
    await expect(
      Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session: makeSession(orgId),
          filename: "locked.pdf",
          bytes: encryptedPdf,
          contentType: "application/pdf",
          env,
        })
      )
    ).rejects.toThrow(/password-protected/i);
  });

  it("handles Unicode filenames, duplicate uploads, erase cleanup (note + original + record), and org deletion", async () => {
    const home = await makeTempHome();
    const orgId = "org_t16_unicode_dup";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MEMORY_DB: "0",
    };
    await seedBillingOrg(orgId, env);

    const pdfBytes = await buildTextPdf([
      ["Unicode Agreement", "Contract terms for Tokyo subsidiary UNICODE_OK_8841."],
    ]);
    const session = makeSession(orgId, "user_alice");

    // Upload the same Unicode-named file twice.
    const first = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session,
        filename: "契約書-über-résumé.pdf",
        bytes: pdfBytes,
        contentType: "application/pdf",
        env,
      })
    );
    const second = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session,
        filename: "契約書-über-résumé.pdf",
        bytes: pdfBytes,
        contentType: "application/pdf",
        env,
      })
    );
    expect(first.upload.file).toBe("契約書-über-résumé.pdf");
    expect(first.notePath).not.toBe(second.notePath);
    expect(first.originalPath).toBe(second.originalPath);

    const orgRoot = join(home, "orgs", orgId);
    const originalAbs = join(orgRoot, first.originalPath);
    expect(await exists(originalAbs)).toBe(true);

    // Erase the first copy -> first note & record removed, original stays for second copy.
    await Effect.runPromise(
      eraseManagedMemorySubjectEffect({
        subject: first.notePath,
        acceptIrreversible: true,
        acceptAuditKept: true,
        orgId,
        actor: "alice",
        session,
        env,
      })
    );
    expect(await exists(join(orgRoot, first.notePath))).toBe(false);
    expect(await exists(originalAbs)).toBe(true);
    const midRecords = await Effect.runPromise(
      readManagedMemoryUploadRecordsEffect({ orgId, env })
    );
    expect(midRecords.some((r) => r.notePath === first.notePath)).toBe(false);
    expect(midRecords.some((r) => r.notePath === second.notePath)).toBe(true);

    // Erase the second copy -> note, upload record, AND original file are all removed.
    await Effect.runPromise(
      eraseManagedMemorySubjectEffect({
        subject: second.notePath,
        acceptIrreversible: true,
        acceptAuditKept: true,
        orgId,
        actor: "alice",
        session,
        env,
      })
    );
    expect(await exists(join(orgRoot, second.notePath))).toBe(false);
    expect(await exists(originalAbs)).toBe(false);
    const finalRecords = await Effect.runPromise(
      readManagedMemoryUploadRecordsEffect({ orgId, env })
    );
    expect(finalRecords).toHaveLength(0);

    // Re-upload and simulate org deletion removing org root (including Documents/).
    const third = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session,
        filename: "to-delete-org.pdf",
        bytes: pdfBytes,
        contentType: "application/pdf",
        env,
      })
    );
    expect(await exists(join(orgRoot, third.originalPath))).toBe(true);
    await rm(orgRoot, { recursive: true, force: true });
    expect(await exists(join(orgRoot, "Documents"))).toBe(false);
  }, 30_000);

  it("refuses cross-org and private original downloads and never renders HTML inline", async () => {
    const home = await makeTempHome();
    const orgA = "org_t16_iso_a";
    const orgB = "org_t16_iso_b";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MEMORY_DB: "0",
    };
    await seedBillingOrg(orgA, env, "user_alice");
    await seedBillingOrg(orgB, env, "user_bob");

    // HTML uploads are rejected by classifyUploadFile and unsafe-inline guard.
    expect(classifyUploadFile({ filename: "xss.html", contentType: "text/html" }).ok).toBe(false);
    expect(isUnsafeInlineDocument({ ext: ".html", contentType: "text/html" })).toBe(true);
    expect(isUnsafeInlineDocument({ ext: ".svg", contentType: "image/svg+xml" })).toBe(true);

    const pdfBytes = await buildTextPdf([
      ["Private doc", "Private contract terms for Alice only."],
    ]);
    const uploaded = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: makeSession(orgA, "user_alice"),
        filename: "alice-private.pdf",
        bytes: pdfBytes,
        contentType: "application/pdf",
        visibility: "private",
        env,
      })
    );

    // Owner in Org A can download.
    const asOwner = await Effect.runPromise(
      resolveReadableOriginalDocumentEffect({
        orgId: orgA,
        requesterUserId: "user_alice",
        notePath: uploaded.notePath,
        env,
      })
    );
    expect(asOwner).not.toBeNull();
    expect(asOwner?.contentType).toBe("application/pdf");
    expect(asOwner?.contentDisposition).toContain("inline");

    // Another member / admin in Org A gets null (404) for Alice's private doc.
    const asColleague = await Effect.runPromise(
      resolveReadableOriginalDocumentEffect({
        orgId: orgA,
        requesterUserId: "user_colleague",
        notePath: uploaded.notePath,
        env,
      })
    );
    expect(asColleague).toBeNull();

    // Org B gets null (404).
    const asOrgB = await Effect.runPromise(
      resolveReadableOriginalDocumentEffect({
        orgId: orgB,
        requesterUserId: "user_bob",
        notePath: uploaded.notePath,
        env,
      })
    );
    expect(asOrgB).toBeNull();
  });

  it("matches passage highlights on PDF text items, handles missing passages cleanly, and never uses the word verified", () => {
    const items = [
      "Page Two",
      "Termination notice period is",
      "45 calendar days",
      "under clause A.",
    ];
    expect(findPassageMatchIndices(items, "notice period is 45 calendar days")).toEqual([1, 2]);
    expect(findPassageMatchIndices(items, "passage that is not on this page")).toEqual([]);

    const viewerSrc = readFileSync(
      join(dashboardSrc, "components/managed/PdfSourceViewer.tsx"),
      "utf8"
    );
    expect(viewerSrc).not.toMatch(/\bverified\b/i);
    expect(viewerSrc).toContain("Source");
    expect(viewerSrc).toContain("Page ");
    expect(viewerSrc).toContain('"/pdf.min.mjs"');
    expect(viewerSrc).toContain('"/pdf.worker.min.mjs"');
    expect(viewerSrc).toContain("GlobalWorkerOptions.workerSrc");
  });

  it("preserves all upload records under concurrent uploads via atomic CAS updateJsonObject", async () => {
    const home = await makeTempHome();
    const orgId = "org_t16_concurrent";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MEMORY_DB: "0",
    };
    await seedBillingOrg(orgId, env);
    const session = makeSession(orgId, "user_alice");

    const results = await Promise.all([
      Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session,
          filename: "alpha-doc.txt",
          bytes: new TextEncoder().encode("Alpha concurrent document body ALPHA_1."),
          contentType: "text/plain",
          env,
        })
      ),
      Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session,
          filename: "beta-doc.txt",
          bytes: new TextEncoder().encode("Beta concurrent document body BETA_2."),
          contentType: "text/plain",
          env,
        })
      ),
      Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session,
          filename: "gamma-doc.txt",
          bytes: new TextEncoder().encode("Gamma concurrent document body GAMMA_3."),
          contentType: "text/plain",
          env,
        })
      ),
    ]);

    const stored = await Effect.runPromise(readManagedMemoryUploadRecordsEffect({ orgId, env }));
    expect(stored).toHaveLength(3);
    for (const res of results) {
      expect(stored.some((row) => row.notePath === res.notePath)).toBe(true);
    }
  });

  it("deletes orphaned Documents/<sha256> on note-write failure, while preserving shared originals referenced by an earlier upload", async () => {
    const home = await makeTempHome();
    const orgId = "org_t16_orphan";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MEMORY_DB: "0",
    };
    await seedBillingOrg(orgId, env);
    const session = makeSession(orgId, "user_alice");
    const orgRoot = join(home, "orgs", orgId);

    // 1. Fresh upload whose note write fails -> original file must be cleaned up (no orphan).
    const orphanBytes = new TextEncoder().encode("Orphan upload body that fails ingest.");
    const { createHash } = await import("node:crypto");
    const orphanSha = createHash("sha256").update(orphanBytes).digest("hex");
    const orphanAbs = join(orgRoot, "Documents", `${orphanSha}.txt`);

    await expect(
      Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session,
          filename: "orphan.txt",
          bytes: orphanBytes,
          contentType: "text/plain",
          env,
          ingestImpl: async () => {
            throw new Error("simulated_ingest_failure");
          },
        })
      )
    ).rejects.toThrow(/simulated_ingest_failure/);

    expect(await exists(orphanAbs)).toBe(false);

    // 2. Shared original: first upload succeeds, second duplicate upload fails -> original stays!
    const sharedBytes = new TextEncoder().encode("Shared original body preserved on dup fail.");
    const first = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session,
        filename: "shared.txt",
        bytes: sharedBytes,
        contentType: "text/plain",
        env,
      })
    );
    const sharedAbs = join(orgRoot, first.originalPath);
    expect(await exists(sharedAbs)).toBe(true);

    await expect(
      Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session,
          filename: "shared.txt",
          bytes: sharedBytes,
          contentType: "text/plain",
          env,
          ingestImpl: async () => ({ ok: false, error: "simulated_dup_ingest_failure" }),
        })
      )
    ).rejects.toThrow(/simulated_dup_ingest_failure/);

    expect(await exists(sharedAbs)).toBe(true);
  });
});
