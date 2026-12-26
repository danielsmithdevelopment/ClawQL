/**
 * Real Chromium browser test for T16 step 7 (`PdfSourceViewer` + same-origin `/pdf.worker.min.mjs`).
 *
 * Verifies:
 * 1. `/pdf.worker.min.mjs` loads from same origin (HTTP 200, no external CDN, no worker error).
 * 2. Opening `/memory?note=<path>&page=2#passage=<phrase>` renders page 2 of a 3-page PDF on canvas.
 * 3. Matching passage produces visible highlight overlays in the DOM.
 * 4. Non-matching passage opens page 2 cleanly with 0 highlights and 0 errors.
 */
import { expect, test } from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";

if (process.env.PLAYWRIGHT_BASE_URL) {
  test.use({ baseURL: process.env.PLAYWRIGHT_BASE_URL });
}

async function buildThreePagePdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const pages = [
    ["Page One Overview", "General introduction about Ontologiql document sources."],
    [
      "Page Two Termination Clause",
      "Termination notice period is 45 calendar days under clause ZEPHYR_45_DAYS.",
    ],
    ["Page Three Appendix", "Billing contact and mailing address details."],
  ];
  for (const lines of pages) {
    const page = doc.addPage([612, 792]);
    let y = 740;
    for (const line of lines) {
      page.drawText(line, { x: 48, y, size: 12, font });
      y -= 20;
    }
  }
  return Buffer.from(await doc.save());
}

test("PdfSourceViewer renders page 2 with same-origin worker and highlights #passage= in Chromium", async ({
  page,
  request,
}) => {
  test.skip(
    process.env.CLAWQL_DASHBOARD_E2E === "1" && process.env.CLAWQL_CONSOLE_SURFACE !== "managed",
    "Requires managed console surface"
  );

  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  let workerStatus = 0;
  let moduleStatus = 0;

  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("response", (res) => {
    if (res.url().endsWith("/pdf.worker.min.mjs")) {
      workerStatus = res.status();
    }
    if (res.url().endsWith("/pdf.min.mjs")) {
      moduleStatus = res.status();
    }
  });

  // Upload a real 3-page PDF via the live managed memory endpoint.
  const pdfBuffer = await buildThreePagePdf();
  const origin = process.env.PLAYWRIGHT_BASE_URL || "http://127.0.0.1:3040";
  const uploadRes = await request.post("/api/managed/memory", {
    headers: { origin },
    multipart: {
      visibility: "org",
      file: {
        name: "playwright-three-page.pdf",
        mimeType: "application/pdf",
        buffer: pdfBuffer,
      },
    },
  });
  expect(uploadRes.ok(), `upload failed (${uploadRes.status()}): ${await uploadRes.text()}`).toBe(
    true
  );
  const uploaded = (await uploadRes.json()) as { notePath: string };
  expect(uploaded.notePath).toMatch(/^Memory\/uploads\/.+\.md$/);

  // Open the source link at page 2 with #passage= hash (never ?passage=).
  const targetUrl = `/memory?note=${encodeURIComponent(uploaded.notePath)}&page=2#passage=${encodeURIComponent("ZEPHYR_45_DAYS")}`;
  await page.goto(targetUrl, { waitUntil: "networkidle" });

  await expect(page.getByTestId("pdf-source-viewer")).toBeVisible();
  await expect(page.getByTestId("pdf-source-page-indicator")).toContainText("Page 2 of 3");
  await expect(page.getByTestId("pdf-source-error")).toHaveCount(0);

  // Verify the canvas actually rendered non-zero dimensions and both pdf.js assets served HTTP 200 same-origin.
  const canvasBox = await page.getByTestId("pdf-source-canvas").boundingBox();
  expect(canvasBox?.width ?? 0).toBeGreaterThan(100);
  expect(canvasBox?.height ?? 0).toBeGreaterThan(100);
  expect(moduleStatus).toBe(200);
  expect(workerStatus).toBe(200);
  expect(page.url()).toContain("#passage=");
  expect(page.url()).not.toContain("?passage=");
  expect(page.url()).not.toContain("&passage=");

  // Verify at least one passage highlight overlay is visible in the DOM.
  await expect(page.getByTestId("pdf-source-highlight").first()).toBeVisible();
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);

  // Opening with an absent passage renders page 2 cleanly with 0 highlights and 0 errors.
  const noMatchUrl = `/memory?note=${encodeURIComponent(uploaded.notePath)}&page=2#passage=${encodeURIComponent("PASSAGE_NOT_PRESENT_9999")}`;
  await page.goto(noMatchUrl, { waitUntil: "networkidle" });
  await expect(page.getByTestId("pdf-source-viewer")).toBeVisible();
  await expect(page.getByTestId("pdf-source-page-indicator")).toContainText("Page 2 of 3");
  await expect(page.getByTestId("pdf-source-highlight")).toHaveCount(0);
  await expect(page.getByTestId("pdf-source-error")).toHaveCount(0);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
