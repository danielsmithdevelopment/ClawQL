#!/usr/bin/env node
/**
 * T44 — Real end-to-end Docling Serve v1.14.3 scan OCR test.
 *
 * Generates genuine raster images (PNG, JPEG, TIFF) and a 2-page image-only
 * scanned PDF (zero text operators) with legible black-on-white text, sends
 * each through our real `convertViaDoclingEffect()` against `DOCLING_BASE_URL`,
 * and asserts:
 * - Multi-page scanned PDF maps page 2 text strictly under `<!-- page: 2 -->`
 *   using Docling's `document.json_content` (`prov[].page_no`), NOT page 1.
 * - Real PNG, JPEG, and TIFF images extract readable OCR text cleanly.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { Effect } from "effect";

const require = createRequire(import.meta.url);
const sharp = require("../../apps/dashboard/node_modules/sharp");
const { PDFDocument } = require("../../apps/dashboard/node_modules/pdf-lib");
const {
  convertViaDoclingEffect,
  formatPageMarkedText,
  SCAN_DERIVED_TEXT_NOTICE,
} = await import("../../packages/clawql-memory/dist/recall/recall.js");

const baseUrl = process.env.DOCLING_BASE_URL?.trim();
if (!baseUrl) {
  console.error("DOCLING_BASE_URL is required (e.g. http://127.0.0.1:5001)");
  process.exit(1);
}

function renderTextSvg(lines) {
  const tspans = lines
    .map(
      (line, i) =>
        `<text x="60" y="${120 + i * 70}" font-family="DejaVu Sans, Arial, sans-serif" font-size="40" font-weight="bold" fill="#000000">${line}</text>`
    )
    .join("");
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="500"><rect width="100%" height="100%" fill="#ffffff"/>${tspans}</svg>`
  );
}

async function run() {
  const page1Png = await sharp(
    renderTextSvg(["ACME ROBOTICS OVERVIEW", "MASTER AGREEMENT PAGE ONE"])
  )
    .png()
    .toBuffer();
  const page2Png = await sharp(
    renderTextSvg(["TERMINATION CLAUSE", "NOTICE PERIOD IS 45 DAYS", "CODE ZEPHYR 9042"])
  )
    .png()
    .toBuffer();

  // 1. Real 2-page image-only scanned PDF (zero text operators)
  const pdfDoc = await PDFDocument.create();
  const img1 = await pdfDoc.embedPng(page1Png);
  const img2 = await pdfDoc.embedPng(page2Png);
  const p1 = pdfDoc.addPage([612, 792]);
  p1.drawImage(img1, { x: 36, y: 460, width: 540, height: 225 });
  const p2 = pdfDoc.addPage([612, 792]);
  p2.drawImage(img2, { x: 36, y: 460, width: 540, height: 225 });
  const scannedPdfBytes = new Uint8Array(await pdfDoc.save());

  console.log("Testing 2-page scanned PDF against", baseUrl);
  const pdfRes = await Effect.runPromise(
    convertViaDoclingEffect({
      filename: "two-page-scan.pdf",
      bytes: scannedPdfBytes,
      contentType: "application/pdf",
      doOcr: true,
      env: process.env,
      timeoutMs: 120_000,
    })
  );
  assert.equal(pdfRes.ok, true, `scanned PDF failed: ${pdfRes.error}`);
  assert.equal(pdfRes.parsedFrom, "json_content", "must parse Docling json_content");
  const page1 = pdfRes.pages.find((p) => p.page === 1);
  const page2 = pdfRes.pages.find((p) => p.page === 2);
  assert.ok(page1, "page 1 missing from Docling result");
  assert.ok(page2, "page 2 missing from Docling result");
  assert.match(page1.text, /ACME|OVERVIEW|ONE/i, `unexpected page 1 text: ${page1.text}`);
  assert.match(page2.text, /ZEPHYR|45|TERMINATION/i, `unexpected page 2 text: ${page2.text}`);
  assert.doesNotMatch(page1.text, /ZEPHYR/i, "page 2 text must NOT bleed onto page 1");
  const marked = formatPageMarkedText(
    pdfRes.pages.map((p) => ({ page: p.page, text: `${SCAN_DERIVED_TEXT_NOTICE}\n${p.text}` }))
  );
  assert.ok(marked.includes("<!-- page: 2 -->"), "missing <!-- page: 2 --> marker");
  console.log("  OK scanned PDF -> page 1 & page 2 separated via json_content prov[].page_no");

  // 2. Real PNG, JPEG, and TIFF raster images
  const pngSample = await sharp(renderTextSvg(["INVOICE PNG ALPHA 7711"])).png().toBuffer();
  const jpegSample = await sharp(renderTextSvg(["RECEIPT JPEG BETA 8822"]))
    .jpeg({ quality: 95 })
    .toBuffer();
  const tiffSample = await sharp(renderTextSvg(["STATEMENT TIFF GAMMA 9933"]))
    .tiff()
    .toBuffer();

  for (const [name, bytes, contentType, pattern] of [
    ["scan-sample.png", new Uint8Array(pngSample), "image/png", /ALPHA|7711|INVOICE/i],
    ["scan-sample.jpg", new Uint8Array(jpegSample), "image/jpeg", /BETA|8822|RECEIPT/i],
    ["scan-sample.tif", new Uint8Array(tiffSample), "image/tiff", /GAMMA|9933|STATEMENT/i],
  ]) {
    console.log("Testing", name);
    const res = await Effect.runPromise(
      convertViaDoclingEffect({
        filename: name,
        bytes,
        contentType,
        doOcr: true,
        env: process.env,
        timeoutMs: 120_000,
      })
    );
    assert.equal(res.ok, true, `${name} failed: ${res.error}`);
    const joined = res.pages.map((p) => p.text).join("\n");
    assert.match(joined, pattern, `${name} OCR mismatch: ${joined}`);
    console.log(`  OK ${name} (${res.parsedFrom}) -> ${joined.replace(/\s+/g, " ").slice(0, 80)}`);
  }

  console.log("ALL REAL DOCLING SCAN TESTS PASSED");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
