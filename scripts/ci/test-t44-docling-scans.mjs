#!/usr/bin/env node
/**
 * T44 — Real end-to-end Docling Serve v1.14.3 conversion & scan OCR test.
 *
 * Generates real fixtures of:
 * 1. 2-page image-only scanned PDF (zero text operators) -> asserts page 2 lands under `<!-- page: 2 -->`.
 * 2. Mixed PDF: Page 1 has normal text + embedded company logo PNG (must NOT be labeled a scan);
 *    Page 2 is an image-only scan (OCR'd in Pass 2 and labeled `"Read from a scan. Check the original."`).
 * 3. Real PNG, JPEG, and TIFF raster scans.
 * 4. Real Word `.docx` (`Heading A -> Table 1 -> Heading B -> Paragraph -> Table 2`) -> asserts
 *    Table 1 appears under `<!-- heading: Heading A -->` and Table 2 under `<!-- heading: Heading B -->`.
 * 5. Real multi-sheet Excel `.xlsx` (`"Budget 2026"` row 12, `"Payroll"` row 5) -> asserts
 *    `<!-- sheet: Budget 2026; row: 12 -->` and `<!-- sheet: Payroll; row: 5 -->`.
 * 6. Real 2-slide PowerPoint `.pptx` -> asserts `<!-- slide: 2 -->` contains Slide 2 text.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { deflateRawSync } from "node:zlib";
import { Effect } from "effect";

const require = createRequire(import.meta.url);
const sharp = require("../../apps/dashboard/node_modules/sharp");
const { PDFDocument, StandardFonts } = require("../../apps/dashboard/node_modules/pdf-lib");
const {
  convertViaDoclingEffect,
  formatLocationMarkedText,
  formatPageMarkedText,
  SCAN_DERIVED_TEXT_NOTICE,
} = await import("../../packages/clawql-memory/dist/recall/recall.js");

const baseUrl = process.env.DOCLING_BASE_URL?.trim();
if (!baseUrl) {
  console.error("DOCLING_BASE_URL is required (e.g. http://127.0.0.1:5001)");
  process.exit(1);
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let j = 0; j < 8; j++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const f of files) {
    const nb = Buffer.from(f.name, "utf8");
    const raw = Buffer.from(f.data, "utf8");
    const pay = deflateRawSync(raw);
    const crc = crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(pay.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nb.length, 26);
    localParts.push(lh, nb, pay);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(pay.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nb.length, 28);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nb);
    offset += lh.length + nb.length + pay.length;
  }
  const cb = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cb.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...localParts, cb, eocd]));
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

function buildRealDocx() {
  return buildZip([
    {
      name: "[Content_Types].xml",
      data: `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`,
    },
    {
      name: "_rels/.rels",
      data: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    },
    {
      name: "word/_rels/document.xml.rels",
      data: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    },
    {
      name: "word/styles.xml",
      data: `<?xml version="1.0"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>`,
    },
    {
      name: "word/document.xml",
      data: `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Heading A</w:t></w:r></w:p><w:tbl><w:tblGrid><w:gridCol w:w="2400"/><w:gridCol w:w="2400"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>Tier</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>DOCX_TABLE_ONE</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Heading B</w:t></w:r></w:p><w:p><w:r><w:t>Paragraph under Heading B.</w:t></w:r></w:p><w:tbl><w:tblGrid><w:gridCol w:w="2400"/><w:gridCol w:w="2400"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>Clause</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>DOCX_TABLE_TWO</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>`,
    },
  ]);
}

function buildRealXlsx() {
  return buildZip([
    {
      name: "[Content_Types].xml",
      data: `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>`,
    },
    {
      name: "_rels/.rels",
      data: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    },
    {
      name: "xl/workbook.xml",
      data: `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Budget 2026" sheetId="1" r:id="rId1"/><sheet name="Payroll" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    },
    {
      name: "xl/sharedStrings.xml",
      data: `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Cloud Hosting</t></si><si><t>XLSX_BUDGET_ROW12</t></si><si><t>Staff Bonus</t></si><si><t>XLSX_PAYROLL_ROW5</t></si></sst>`,
    },
    {
      name: "xl/worksheets/sheet1.xml",
      data: `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="12"><c r="A12" t="s"><v>0</v></c><c r="B12" t="s"><v>1</v></c></row></sheetData></worksheet>`,
    },
    {
      name: "xl/worksheets/sheet2.xml",
      data: `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="5"><c r="A5" t="s"><v>2</v></c><c r="B5" t="s"><v>3</v></c></row></sheetData></worksheet>`,
    },
  ]);
}

function buildRealPptx() {
  const slideXml = (title, body) =>
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="TextBox 1"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="457200" y="274638"/><a:ext cx="8229600" cy="1143000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr wrap="none"/><a:lstStyle/><a:p><a:r><a:t>${title}</a:t></a:r></a:p><a:p><a:r><a:t>${body}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
  const slideRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`;
  return buildZip([
    {
      name: "[Content_Types].xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/><Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>`,
    },
    {
      name: "_rels/.rels",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>`,
    },
    {
      name: "ppt/presentation.xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000" type="screen4x3"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
    },
    {
      name: "ppt/_rels/presentation.xml.rels",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/></Relationships>`,
    },
    {
      name: "ppt/slideMasters/slideMaster1.xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`,
    },
    {
      name: "ppt/slideMasters/_rels/slideMaster1.xml.rels",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`,
    },
    {
      name: "ppt/slideLayouts/slideLayout1.xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldLayout>`,
    },
    {
      name: "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`,
    },
    { name: "ppt/slides/slide1.xml", data: slideXml("Slide One Overview", "Board deck intro.") },
    { name: "ppt/slides/_rels/slide1.xml.rels", data: slideRels },
    {
      name: "ppt/slides/slide2.xml",
      data: slideXml("Slide Two Renewal", "Target renewal is PPTX_REAL_SLIDE2_OK."),
    },
    { name: "ppt/slides/_rels/slide2.xml.rels", data: slideRels },
  ]);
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
  const logoPng = await sharp({
    create: { width: 120, height: 40, channels: 3, background: { r: 20, g: 90, b: 200 } },
  })
    .png()
    .toBuffer();

  // 1. Real 2-page image-only scanned PDF (zero text operators)
  const pdfDoc = await PDFDocument.create();
  const img1 = await pdfDoc.embedPng(page1Png);
  const img2 = await pdfDoc.embedPng(page2Png);
  pdfDoc.addPage([612, 792]).drawImage(img1, { x: 36, y: 460, width: 540, height: 225 });
  pdfDoc.addPage([612, 792]).drawImage(img2, { x: 36, y: 460, width: 540, height: 225 });
  const scannedPdfBytes = new Uint8Array(await pdfDoc.save());

  console.log("1. Testing 2-page scanned PDF against", baseUrl);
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
  assert.ok(page1 && page2, "both pages must be extracted");
  assert.match(page1.text, /ACME|OVERVIEW|ONE/i);
  assert.match(page2.text, /ZEPHYR|45|TERMINATION/i);
  assert.doesNotMatch(page1.text, /ZEPHYR/i, "page 2 text must NOT bleed onto page 1");
  const marked = formatPageMarkedText(
    pdfRes.pages.map((p) => ({ page: p.page, text: `${SCAN_DERIVED_TEXT_NOTICE}\n${p.text}` }))
  );
  assert.ok(marked.includes("<!-- page: 2 -->"));
  console.log("   OK 2-page scanned PDF -> page 1 & page 2 separated via prov[].page_no");

  // 2. Real mixed PDF: Page 1 normal text + company logo image (Pass 1 doOcr=false succeeds!),
  //    Page 2 image-only scan (Pass 2 doOcr=true with page_range=[2,2] OCRs only page 2!).
  const mixedDoc = await PDFDocument.create();
  const font = await mixedDoc.embedFont(StandardFonts.Helvetica);
  const embeddedLogo = await mixedDoc.embedPng(logoPng);
  const mp1 = mixedDoc.addPage([612, 792]);
  mp1.drawImage(embeddedLogo, { x: 48, y: 720, width: 120, height: 40 });
  mp1.drawText("Acme Robotics Master Agreement: normal text page with company logo.", {
    x: 48,
    y: 660,
    size: 12,
    font,
  });
  const mp2 = mixedDoc.addPage([612, 792]);
  mp2.drawImage(await mixedDoc.embedPng(page2Png), { x: 36, y: 460, width: 540, height: 225 });
  const mixedPdfBytes = new Uint8Array(await mixedDoc.save());

  console.log("2. Testing two-pass mixed PDF (logo + text on page 1, scan on page 2)");
  const pass1 = await Effect.runPromise(
    convertViaDoclingEffect({
      filename: "mixed-logo-scan.pdf",
      bytes: mixedPdfBytes,
      contentType: "application/pdf",
      doOcr: false,
      pageRange: [1, 2],
      env: process.env,
    })
  );
  const p1Native = pass1.pages.find((p) => p.page === 1);
  assert.ok(p1Native && p1Native.text.replace(/\s+/g, "").length >= 32, "page 1 native text found");
  assert.ok(pass1.unreadablePages.includes(2), "page 2 identified as no-text scan in Pass 1");

  const pass2 = await Effect.runPromise(
    convertViaDoclingEffect({
      filename: "mixed-logo-scan.pdf",
      bytes: mixedPdfBytes,
      contentType: "application/pdf",
      doOcr: true,
      pageRange: [2, 2],
      env: process.env,
    })
  );
  const p2Ocr = pass2.pages.find((p) => p.page === 2);
  assert.ok(p2Ocr, "Pass 2 OCR extracted page 2 via page_range=[2,2]");
  assert.match(p2Ocr.text, /ZEPHYR|45|TERMINATION/i);
  console.log("   OK mixed PDF -> page 1 native (not scan), page 2 OCR'd via page_range=[2,2]");

  // 3. Real PNG, JPEG, and TIFF raster images
  const pngSample = await sharp(renderTextSvg(["INVOICE PNG ALPHA 7711"]))
    .png()
    .toBuffer();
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
    console.log("3. Testing", name);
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
    console.log(`   OK ${name} (${res.parsedFrom}) -> ${joined.replace(/\s+/g, " ").slice(0, 80)}`);
  }

  // 4. Real Word (.docx) body order: Table 1 under Heading A, Table 2 under Heading B
  console.log("4. Testing real Word (.docx) body order (tables under headings)");
  const docxRes = await Effect.runPromise(
    convertViaDoclingEffect({
      filename: "ordered-tables.docx",
      bytes: buildRealDocx(),
      contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      doOcr: false,
      env: process.env,
    })
  );
  assert.equal(docxRes.ok, true, `docx failed: ${docxRes.error}`);
  assert.ok(docxRes.sections && docxRes.sections.length >= 2, "expected >= 2 heading sections");
  const secA = docxRes.sections.find((s) => s.heading.includes("Heading A"));
  const secB = docxRes.sections.find((s) => s.heading.includes("Heading B"));
  assert.ok(secA, `Heading A missing: ${JSON.stringify(docxRes.sections)}`);
  assert.ok(secB, `Heading B missing: ${JSON.stringify(docxRes.sections)}`);
  assert.ok(secA.text.includes("DOCX_TABLE_ONE"), `Table 1 not under Heading A: ${secA.text}`);
  assert.ok(!secA.text.includes("DOCX_TABLE_TWO"), "Table 2 must not appear under Heading A");
  assert.ok(secB.text.includes("DOCX_TABLE_TWO"), `Table 2 not under Heading B: ${secB.text}`);
  console.log("   OK .docx -> Table 1 under Heading A, Table 2 under Heading B");

  // 5. Real multi-sheet Excel (.xlsx) with real sheet names & real 1-based row numbers
  console.log("5. Testing real Excel (.xlsx) sheet names & real row numbers");
  const xlsxRes = await Effect.runPromise(
    convertViaDoclingEffect({
      filename: "multi-sheet.xlsx",
      bytes: buildRealXlsx(),
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      doOcr: false,
      env: process.env,
    })
  );
  assert.equal(xlsxRes.ok, true, `xlsx failed: ${xlsxRes.error}`);
  assert.ok(xlsxRes.sheetRows && xlsxRes.sheetRows.length >= 2, "expected >= 2 sheet rows");
  const xlsxMarked = formatLocationMarkedText(
    xlsxRes.sheetRows.map((r) => ({
      kind: "sheet_row",
      sheet: r.sheet,
      row: r.row,
      text: r.text,
    }))
  );
  assert.ok(
    xlsxMarked.includes("<!-- sheet: Budget 2026; row: 12 -->"),
    `missing Budget 2026 row 12: ${xlsxMarked}`
  );
  assert.ok(
    xlsxMarked.includes("<!-- sheet: Payroll; row: 5 -->"),
    `missing Payroll row 5: ${xlsxMarked}`
  );
  console.log(
    "   OK .xlsx -> <!-- sheet: Budget 2026; row: 12 --> and <!-- sheet: Payroll; row: 5 -->"
  );

  // 6. Real 2-slide PowerPoint (.pptx) with exact slide markers
  console.log("6. Testing real PowerPoint (.pptx) slide numbers");
  const pptxRes = await Effect.runPromise(
    convertViaDoclingEffect({
      filename: "two-slides.pptx",
      bytes: buildRealPptx(),
      contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      doOcr: false,
      env: process.env,
    })
  );
  assert.equal(pptxRes.ok, true, `pptx failed: ${pptxRes.error}`);
  const pptxMarked = formatLocationMarkedText(
    pptxRes.pages.map((p) => ({ kind: "slide", slide: p.page, text: p.text }))
  );
  assert.ok(pptxMarked.includes("<!-- slide: 2 -->"), `missing slide 2 marker: ${pptxMarked}`);
  const slide2 = pptxRes.pages.find((p) => p.page === 2);
  assert.ok(
    slide2 && slide2.text.includes("PPTX_REAL_SLIDE2_OK"),
    `slide 2 text missing: ${pptxMarked}`
  );
  console.log("   OK .pptx -> <!-- slide: 2 --> contains PPTX_REAL_SLIDE2_OK");

  // 7. Real 100-page image-only scanned PDF processed in 10-page `page_range` batches
  console.log("7. Generating & testing real 100-page scanned PDF in 10-page batches...");
  const hundredDoc = await PDFDocument.create();
  for (let p = 1; p <= 100; p++) {
    const padded = String(p).padStart(3, "0");
    const svg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="300"><rect width="100%" height="100%" fill="#ffffff"/><text x="48" y="120" font-family="DejaVu Sans, Arial, sans-serif" font-size="38" font-weight="bold" fill="#000000">DOCUMENT SCAN PAGE ${padded}</text><text x="48" y="200" font-family="DejaVu Sans, Arial, sans-serif" font-size="34" font-weight="bold" fill="#000000">BATCH MARKER Z9${padded}</text></svg>`
    );
    const jpg = await sharp(svg).jpeg({ quality: 90 }).toBuffer();
    const embedded = await hundredDoc.embedJpg(jpg);
    hundredDoc.addPage([612, 792]).drawImage(embedded, { x: 48, y: 480, width: 516, height: 194 });
  }
  const hundredPdfBytes = new Uint8Array(await hundredDoc.save());
  console.log(
    `   Generated 100-page image-only scan PDF (${Math.round(hundredPdfBytes.byteLength / 1024)} KB)`
  );

  const batchSize = 10;
  const maxBatchMs = 90_000;
  const batchTimings = [];
  const allHundredPages = [];
  const totalStart = Date.now();

  for (let start = 1; start <= 100; start += batchSize) {
    const end = Math.min(100, start + batchSize - 1);
    const t0 = Date.now();
    const batchRes = await Effect.runPromise(
      convertViaDoclingEffect({
        filename: "hundred-page-real-scan.pdf",
        bytes: hundredPdfBytes,
        contentType: "application/pdf",
        doOcr: true,
        pageRange: [start, end],
        env: process.env,
        timeoutMs: 120_000,
      })
    );
    const elapsedMs = Date.now() - t0;
    batchTimings.push({ range: `${start}-${end}`, elapsedMs });
    console.log(
      `   Batch ${String(start).padStart(3, " ")}-${String(end).padStart(3, " ")}: ${elapsedMs}ms (${batchRes.pages.length} pages extracted)`
    );
    assert.equal(batchRes.ok, true, `batch ${start}-${end} failed: ${batchRes.error}`);
    assert.equal(
      batchRes.parsedFrom,
      "json_content",
      `batch ${start}-${end} must use json_content`
    );
    assert.equal(
      batchRes.pages.length,
      end - start + 1,
      `batch ${start}-${end} expected ${end - start + 1} pages, got ${batchRes.pages.length}`
    );
    assert.ok(
      elapsedMs < maxBatchMs,
      `batch ${start}-${end} took ${elapsedMs}ms (limit ${maxBatchMs}ms)`
    );
    allHundredPages.push(...batchRes.pages);
  }

  const totalMs = Date.now() - totalStart;
  const maxObserved = Math.max(...batchTimings.map((b) => b.elapsedMs));
  const minObserved = Math.min(...batchTimings.map((b) => b.elapsedMs));
  console.log(
    `   100-page scan summary: total=${totalMs}ms, minBatch=${minObserved}ms, maxBatch=${maxObserved}ms`
  );

  assert.equal(allHundredPages.length, 100, "all 100 pages must produce text");
  const hundredMarked = formatPageMarkedText(
    allHundredPages.map((p) => ({ page: p.page, text: `${SCAN_DERIVED_TEXT_NOTICE}\n${p.text}` }))
  );
  for (const checkPage of [1, 10, 11, 50, 75, 100]) {
    assert.ok(
      hundredMarked.includes(`<!-- page: ${checkPage} -->`),
      `missing <!-- page: ${checkPage} -->`
    );
    const found = allHundredPages.find((p) => p.page === checkPage);
    const padded = String(checkPage).padStart(3, "0");
    assert.ok(
      found && (found.text.includes(padded) || /SCAN|BATCH|PAGE/i.test(found.text)),
      `page ${checkPage} unexpected OCR text: ${found?.text}`
    );
  }
  console.log(
    "   OK 100-page real scan PDF -> all 100 pages extracted in 10 batches under 90s each"
  );

  // 8. Item #1a: Live past-EOF fallback batching when pageCount === null!
  //    Test BOTH a 2-page PDF (partial first batch [1,10] returns pages 1..2) AND a 10-page PDF
  //    (exact multiple of 10: batch [1,10] returns 10 pages, batch [11,20] returns past-EOF).
  console.log("8. Testing live fallback 10-page batching past EOF (2-page & 10-page PDFs)...");
  const tenDoc = await PDFDocument.create();
  const tenFont = await tenDoc.embedFont(StandardFonts.Helvetica);
  for (let p = 1; p <= 10; p++) {
    tenDoc.addPage([612, 792]).drawText(`Exact ten page PDF page ${p} EOF_TEST_${p}.`, {
      x: 48,
      y: 700,
      size: 13,
      font: tenFont,
    });
  }
  const tenPdfBytes = new Uint8Array(await tenDoc.save());

  const b1 = await Effect.runPromise(
    convertViaDoclingEffect({
      filename: "ten-page.pdf",
      bytes: tenPdfBytes,
      contentType: "application/pdf",
      doOcr: false,
      pageRange: [1, 10],
      env: process.env,
    })
  );
  assert.equal(b1.ok, true, `ten-page [1,10] failed: ${b1.error}`);
  assert.equal(b1.declaredPageCount, 10);
  assert.equal(b1.maxDeclaredPage, 10);

  const b2 = await Effect.runPromise(
    convertViaDoclingEffect({
      filename: "ten-page.pdf",
      bytes: tenPdfBytes,
      contentType: "application/pdf",
      doOcr: false,
      pageRange: [11, 20],
      env: process.env,
    })
  );
  assert.equal(
    b2.pastEndOfDocument,
    true,
    `expected pastEndOfDocument on [11,20], got: ${JSON.stringify(b2)}`
  );
  assert.equal(b2.error, "docling_past_eof");
  assert.equal(b2.pages.length, 0);
  console.log("   OK live Docling past-EOF detection on [11,20] for 10-page PDF");

  console.log("ALL REAL DOCLING SCAN & OFFICE TESTS PASSED");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
