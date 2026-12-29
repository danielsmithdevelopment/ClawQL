/**
 * Minimal PDF builders for the launch journey. Not product fixtures.
 *
 * - `buildTwoPagePdf`: two-page text PDF with known text on each page (step 4, step 19).
 * - `buildScanPdf`: one-page image-only PDF containing a grayscale raster
 *   XObject rendering `scanWord` with zero PDF text operators (step 12 / T44).
 */
import { inflateSync } from "node:zlib";

import { GLYPH_HEIGHT, GLYPH_PIXELS, GLYPH_WIDTHS } from "./scan-glyphs.mjs";

export function buildTwoPagePdf({ page1, page2 }) {
  const escape = (s) =>
    String(s).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const content1 = `BT /F1 12 Tf 72 720 Td (${escape(page1)}) Tj ET`;
  const content2 = `BT /F1 12 Tf 72 720 Td (${escape(page2)}) Tj ET`;
  const objects = [];
  objects.push("1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n");
  objects.push("2 0 obj << /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >> endobj\n");
  objects.push(
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 7 0 R >> >> >> endobj\n"
  );
  objects.push(`4 0 obj << /Length ${content1.length} >> stream\n${content1}\nendstream endobj\n`);
  objects.push(
    "5 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R /Resources << /Font << /F1 7 0 R >> >> >> endobj\n"
  );
  objects.push(`6 0 obj << /Length ${content2.length} >> stream\n${content2}\nendstream endobj\n`);
  objects.push("7 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n");

  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(body.length);
    body += obj;
  }
  const xrefStart = body.length;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  body += xref;
  body += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(body, "utf8");
}

/** Draw each line with the stored glyphs. Throws on a character that has none. */
function renderGrayscaleTextImage(lines) {
  const stored = inflateSync(Buffer.from(GLYPH_PIXELS, "base64"));
  const glyphs = new Map();
  let offset = 0;
  for (const [char, width] of Object.entries(GLYPH_WIDTHS)) {
    glyphs.set(char, { width, at: offset });
    offset += width * GLYPH_HEIGHT;
  }
  const margin = 60;
  const space = 16;
  const lineStep = 70;
  const advance = (char) => (char === " " ? space : glyphs.get(char).width);
  const rows = lines.map((line) => [...line]);
  for (const char of rows.flat()) {
    if (char !== " " && !glyphs.has(char)) throw new Error(`no scan glyph for "${char}"`);
  }
  const lineWidth = (row) => row.reduce((sum, char) => sum + advance(char), 0);
  const width = Math.max(...rows.map(lineWidth)) + margin * 2;
  const height = (rows.length - 1) * lineStep + GLYPH_HEIGHT + margin * 2;
  const pixels = Buffer.alloc(width * height, 0xff);
  rows.forEach((row, li) => {
    let x = margin;
    for (const char of row) {
      const glyph = glyphs.get(char);
      for (let y = 0; glyph && y < GLYPH_HEIGHT; y++) {
        const from = glyph.at + y * glyph.width;
        stored.copy(pixels, (margin + li * lineStep + y) * width + x, from, from + glyph.width);
      }
      x += advance(char);
    }
  });
  return { width, height, pixels };
}

/**
 * One-page image-only PDF with ZERO PDF text operators (`BT`/`Tj`).
 * Embeds an uncompressed DeviceGray raster `/Subtype /Image` XObject rendering
 * multiple readable lines including `scanWord` (>32 chars so OCR exceeds
 * PDF_MIN_READABLE_CHARS while native PDF text extraction sees zero characters).
 */
export function buildScanPdf(scanWord) {
  const { width, height, pixels } = renderGrayscaleTextImage([
    "QUARTERLY AUDIT REPORT PAGE ONE",
    `SCAN REFERENCE ${scanWord}`,
    "VERIFIED BY OPERATIONS TEAM",
  ]);
  const drawW = 540;
  const drawH = Math.max(80, Math.round((drawW * height) / width));
  const drawY = Math.max(72, 720 - drawH);
  const content = `q ${drawW} 0 0 ${drawH} 36 ${drawY} cm /Im0 Do Q`;

  const header = Buffer.from("%PDF-1.4\n%\xff\xff\xff\xff\n", "binary");
  const obj1 = Buffer.from("1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n", "utf8");
  const obj2 = Buffer.from("2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n", "utf8");
  const obj3 = Buffer.from(
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /Im0 5 0 R >> >> >> endobj\n",
    "utf8"
  );
  const obj4 = Buffer.from(
    `4 0 obj << /Length ${content.length} >> stream\n${content}\nendstream endobj\n`,
    "utf8"
  );
  const obj5Prefix = Buffer.from(
    `5 0 obj << /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ${pixels.length} >> stream\n`,
    "utf8"
  );
  const obj5Suffix = Buffer.from("\nendstream endobj\n", "utf8");
  const obj5 = Buffer.concat([obj5Prefix, pixels, obj5Suffix]);

  const objects = [obj1, obj2, obj3, obj4, obj5];
  const offsets = [0];
  let cursor = header.length;
  for (const obj of objects) {
    offsets.push(cursor);
    cursor += obj.length;
  }
  const xrefStart = cursor;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  const trailer = Buffer.from(
    `${xref}trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`,
    "utf8"
  );
  return Buffer.concat([header, ...objects, trailer]);
}
