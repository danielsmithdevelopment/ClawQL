import { createServer } from "node:http";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { OfficeDocumentError, extractOfficeDocumentSync } from "./office-extract.js";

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

/** Build a valid minimal ZIP buffer in memory for real OOXML fixtures. */
export function buildTestZip(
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
    lh.writeUInt16LE(0, 28);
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

describe("hardened OOXML extractor (T44)", () => {
  it("extracts Word (.docx) with heading location markers and table rows", () => {
    const docx = buildTestZip([
      {
        name: "word/document.xml",
        data: `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Executive Summary</w:t></w:r></w:p>
    <w:p><w:r><w:t>Annual renewal agreement for Acme Robotics.</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Termination Notice</w:t></w:r></w:p>
    <w:p><w:r><w:t>Either party may terminate with 60 days written notice (CLAUSE_DOCX_60).</w:t></w:r></w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Tier</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>SLA 99.9%</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
  </w:body>
</w:document>`,
        compress: true,
      },
    ]);

    const res = extractOfficeDocumentSync({ ext: ".docx", bytes: docx });
    expect(res.format).toBe("docx");
    expect(res.unitCount).toBe(2);
    expect(res.markedText).toContain("<!-- heading: Executive Summary -->");
    expect(res.markedText).toContain("<!-- heading: Termination Notice -->");
    expect(res.markedText).toContain("CLAUSE_DOCX_60");
    expect(res.markedText).toContain("Tier | SLA 99.9%");
  });

  it("extracts Excel (.xlsx) with sheet and row location markers", () => {
    const xlsx = buildTestZip([
      {
        name: "xl/workbook.xml",
        data: `<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Summary" sheetId="1" r:id="rId1"/><sheet name="Q4 Budget" sheetId="2" r:id="rId2"/></sheets></workbook>`,
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        data: `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`,
      },
      {
        name: "xl/sharedStrings.xml",
        data: `<?xml version="1.0"?><sst><si><t>Department</t></si><si><t>Amount</t></si><si><t>Cloud Ops</t></si><si><t>XLSX_TARGET_912</t></si></sst>`,
      },
      {
        name: "xl/worksheets/sheet1.xml",
        data: `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row></sheetData></worksheet>`,
      },
      {
        name: "xl/worksheets/sheet2.xml",
        data: `<?xml version="1.0"?><worksheet><sheetData><row r="12"><c t="s"><v>2</v></c><c><v>48200</v></c><c t="s"><v>3</v></c></row></sheetData></worksheet>`,
      },
    ]);

    const res = extractOfficeDocumentSync({ ext: ".xlsx", bytes: xlsx });
    expect(res.format).toBe("xlsx");
    expect(res.unitCount).toBe(2);
    expect(res.markedText).toContain("<!-- sheet: Summary; row: 1 -->");
    expect(res.markedText).toContain("<!-- sheet: Q4 Budget; row: 12 -->");
    expect(res.markedText).toContain("Cloud Ops | 48200 | XLSX_TARGET_912");
  });

  it("extracts PowerPoint (.pptx) with slide location markers", () => {
    const pptx = buildTestZip([
      {
        name: "ppt/presentation.xml",
        data: `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>`,
      },
      {
        name: "ppt/_rels/presentation.xml.rels",
        data: `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="slides/slide2.xml"/></Relationships>`,
      },
      {
        name: "ppt/slides/slide1.xml",
        data: `<?xml version="1.0"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>Board Deck Q4</a:t></a:r></a:p></p:sld>`,
      },
      {
        name: "ppt/slides/slide2.xml",
        data: `<?xml version="1.0"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>Launch milestone PPTX_SLIDE2_OK</a:t></a:r></a:p></p:sld>`,
      },
    ]);

    const res = extractOfficeDocumentSync({ ext: ".pptx", bytes: pptx });
    expect(res.format).toBe("pptx");
    expect(res.unitCount).toBe(2);
    expect(res.markedText).toContain("<!-- slide: 1 -->");
    expect(res.markedText).toContain("<!-- slide: 2 -->");
    expect(res.markedText).toContain("PPTX_SLIDE2_OK");
  });

  it("rejects damaged/corrupt files, password-protected files, XXE, and zip bombs cleanly", () => {
    expect(() =>
      extractOfficeDocumentSync({ ext: ".docx", bytes: Buffer.from("not a zip at all") })
    ).toThrow(OfficeDocumentError);

    // OLE2 encrypted Office wrapper magic bytes
    const ole2 = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
    try {
      extractOfficeDocumentSync({ ext: ".docx", bytes: ole2 });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(OfficeDocumentError);
      expect((err as OfficeDocumentError).code).toBe("password_protected");
    }

    // Encrypted ZIP entry flag
    const encZip = buildTestZip([
      { name: "word/document.xml", data: "<w:document/>", encryptedFlag: true },
    ]);
    try {
      extractOfficeDocumentSync({ ext: ".docx", bytes: encZip });
      expect.unreachable();
    } catch (err) {
      expect((err as OfficeDocumentError).code).toBe("password_protected");
    }

    // Zip bomb: 4 MB of zeros compresses to ~4 KB (~1000:1 ratio) -> rejected by maxUnpackedBytes & ratio
    const bombPayload = Buffer.alloc(4 * 1024 * 1024, 0x41);
    const zipBomb = buildTestZip([
      { name: "word/document.xml", data: bombPayload, compress: true },
    ]);
    expect(zipBomb.byteLength).toBeLessThan(30_000);
    try {
      extractOfficeDocumentSync({
        ext: ".docx",
        bytes: zipBomb,
        options: { maxUnpackedBytes: 256 * 1024 },
      });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(OfficeDocumentError);
      expect((err as OfficeDocumentError).code).toBe("zip_bomb");
    }

    // XXE / DOCTYPE rejected
    const xxeDocx = buildTestZip([
      {
        name: "word/document.xml",
        data: `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "http://127.0.0.1:9/secret">]><w:document><w:body><w:p><w:r><w:t>&xxe;</w:t></w:r></w:p></w:body></w:document>`,
      },
    ]);
    try {
      extractOfficeDocumentSync({ ext: ".docx", bytes: xxeDocx });
      expect.unreachable();
    } catch (err) {
      expect((err as OfficeDocumentError).code).toBe("unsafe_xml");
    }
  });

  it("ignores macros and external links without making any outbound HTTP request", async () => {
    let inboundRequests = 0;
    const server = createServer((_req, res) => {
      inboundRequests += 1;
      res.statusCode = 200;
      res.end("should never be fetched");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const docxWithMacroAndLink = buildTestZip([
        {
          name: "word/vbaProject.bin",
          data: Buffer.from("FAKE_VBA_MACRO_PAYLOAD_AUTOOPEN"),
        },
        {
          name: "word/_rels/document.xml.rels",
          data: `<?xml version="1.0"?><Relationships><Relationship Id="rIdExt" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="http://127.0.0.1:${port}/tracker.png" TargetMode="External"/></Relationships>`,
        },
        {
          name: "word/document.xml",
          data: `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Safe Content</w:t></w:r></w:p><w:p><w:r><w:t>Clean text without running macro.</w:t></w:r></w:p></w:body></w:document>`,
        },
      ]);

      const res = extractOfficeDocumentSync({ ext: ".docx", bytes: docxWithMacroAndLink });
      expect(res.macrosIgnored).toBe(true);
      expect(res.externalLinksIgnored).toBe(1);
      expect(res.markedText).toContain("Clean text without running macro.");
      expect(res.markedText).not.toContain("FAKE_VBA_MACRO_PAYLOAD");
      expect(inboundRequests).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
