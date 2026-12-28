/**
 * Minimal PDF builders for the launch journey. Not product fixtures.
 *
 * - `buildTwoPagePdf`: two-page text PDF with known text on each page (step 4, step 19).
 * - `buildScanPdf`: one-page image-only PDF containing a crisp monochrome raster
 *   XObject rendering `scanWord` with zero PDF text operators (step 12 / T44).
 */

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

/** Minimal 5x7 uppercase + digit bitmap font for rasterizing scan text into a PDF image XObject. */
const FONT_5X7 = {
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  0: ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  1: ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  2: ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  3: ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  4: ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  5: ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  6: ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  7: ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  8: ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  9: ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01110", "10001", "10000", "10111", "10001", "10001", "01110"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  J: ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "11001", "10101", "10011", "10011", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
};

function renderGrayscaleTextImage(lines, scale = 6, margin = 48) {
  const rowStrings = (Array.isArray(lines) ? lines : [String(lines || "SCAN")]).map((line) =>
    String(line).toUpperCase()
  );
  const glyphW = 5;
  const glyphH = 7;
  const gap = 3;
  const lineGap = 6;
  const maxChars = Math.max(1, ...rowStrings.map((s) => s.length));
  const contentW = (maxChars * (glyphW + gap) - gap) * scale;
  const contentH = (rowStrings.length * (glyphH + lineGap) - lineGap) * scale;
  const width = contentW + margin * 2;
  const height = contentH + margin * 2;
  const pixels = Buffer.alloc(width * height, 0xff); // white background

  for (let li = 0; li < rowStrings.length; li++) {
    const chars = rowStrings[li].split("");
    const baseY = margin + li * (glyphH + lineGap) * scale;
    for (let ci = 0; ci < chars.length; ci++) {
      const glyph = FONT_5X7[chars[ci]] ?? FONT_5X7[" "];
      const baseX = margin + ci * (glyphW + gap) * scale;
      for (let gy = 0; gy < glyphH; gy++) {
        const row = glyph[gy];
        for (let gx = 0; gx < glyphW; gx++) {
          if (row[gx] !== "1") continue;
          for (let sy = 0; sy < scale; sy++) {
            const py = baseY + gy * scale + sy;
            const rowOff = py * width;
            for (let sx = 0; sx < scale; sx++) {
              pixels[rowOff + baseX + gx * scale + sx] = 0x00; // crisp black stroke
            }
          }
        }
      }
    }
  }
  return { width, height, pixels };
}

/**
 * One-page image-only PDF with ZERO PDF text operators (`BT`/`Tj`).
 * Embeds an uncompressed DeviceGray raster `/Subtype /Image` XObject rendering
 * multiple readable lines including `scanWord` (>32 chars so OCR exceeds
 * PDF_MIN_READABLE_CHARS while native PDF text extraction sees zero characters).
 */
export function buildScanPdf(scanWord = "SCAN 2026") {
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
