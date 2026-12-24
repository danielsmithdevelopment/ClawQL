/**
 * Minimal two-page PDF with known text on each page. Not a product fixture.
 */
export function buildTwoPagePdf({ page1, page2 }) {
  const escape = (s) => String(s).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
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

/** One-page PDF with no extractable text, standing in for a scan. */
export function buildScanPdf() {
  return buildTwoPagePdf({ page1: " ", page2: " " });
}
