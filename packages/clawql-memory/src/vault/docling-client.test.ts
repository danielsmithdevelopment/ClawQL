import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { convertViaDoclingEffect, parseDoclingConvertPayload } from "./docling-client.js";

describe("Docling Serve v1 json_content parser (T44)", () => {
  it("maps json_content texts[] and tables[] to exact prov[].page_no and extracts page pictures", async () => {
    const samplePng =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    let capturedFormats: string[] = [];
    let capturedOcrEngine: string | null = null;

    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const form = init?.body as FormData;
      capturedFormats = form.getAll("to_formats").map(String);
      capturedOcrEngine = form.get("ocr_engine") ? String(form.get("ocr_engine")) : null;
      return new Response(
        JSON.stringify({
          document: {
            filename: "three-page-scan.pdf",
            md_content: "Flattened markdown without page markers",
            json_content: {
              schema_name: "DoclingDocument",
              pages: {
                "1": { page_no: 1, size: { width: 612, height: 792 } },
                "2": {
                  page_no: 2,
                  size: { width: 612, height: 792 },
                  image: { uri: `data:image/png;base64,${samplePng}` },
                },
                "3": { page_no: 3, size: { width: 612, height: 792 } },
              },
              texts: [
                {
                  self_ref: "#/texts/0",
                  label: "section_header",
                  text: "Overview",
                  prov: [{ page_no: 1 }],
                },
                {
                  self_ref: "#/texts/1",
                  label: "text",
                  text: "Page one introduction.",
                  prov: [{ page_no: 1 }],
                },
                {
                  self_ref: "#/texts/2",
                  label: "section_header",
                  text: "Termination Clause",
                  prov: [{ page_no: 2 }],
                },
                {
                  self_ref: "#/texts/3",
                  label: "text",
                  text: "Notice period is 45 days under DOCLING_P2_45.",
                  prov: [{ page_no: 2 }],
                },
              ],
              tables: [
                {
                  self_ref: "#/tables/0",
                  prov: [{ page_no: 2 }],
                  data: {
                    grid: [
                      [{ text: "Plan" }, { text: "SLA" }],
                      [{ text: "Enterprise" }, { text: "99.95%" }],
                    ],
                  },
                },
              ],
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const result = await Effect.runPromise(
      convertViaDoclingEffect({
        filename: "three-page-scan.pdf",
        bytes: new Uint8Array([1, 2, 3]),
        contentType: "application/pdf",
        env: { DOCLING_BASE_URL: "http://127.0.0.1:5001" },
        fetchImpl: fakeFetch,
      })
    );

    expect(capturedFormats).toEqual(["md", "json"]);
    expect(capturedOcrEngine).toBe("rapidocr");
    expect(result.ok).toBe(true);
    expect(result.parsedFrom).toBe("json_content");
    expect(result.totalPages).toBe(3);
    expect(result.unreadablePages).toEqual([3]);
    expect(result.pages).toHaveLength(2);
    expect(result.pages[0]?.page).toBe(1);
    expect(result.pages[0]?.text).toContain("Page one introduction.");
    expect(result.pages[1]?.page).toBe(2);
    expect(result.pages[1]?.text).toContain("DOCLING_P2_45");
    expect(result.pages[1]?.text).toContain("Enterprise | 99.95%");
    expect(result.pages[1]?.imagePngBase64).toBe(samplePng);
    expect(result.sections?.map((s) => s.heading)).toEqual(["Overview", "Termination Clause"]);
  });

  it("falls back cleanly to md_content only when json_content is absent", () => {
    const parsed = parseDoclingConvertPayload({
      document: {
        md_content: "Page one text\fPage two text",
      },
    });
    expect(parsed.parsedFrom).toBe("md_content");
    expect(parsed.pages).toEqual([
      { page: 1, text: "Page one text" },
      { page: 2, text: "Page two text" },
    ]);
  });

  it("traverses Word body.children and nested text.children in exact document order so tables stay under their headings", () => {
    const parsed = parseDoclingConvertPayload({
      document: {
        json_content: {
          body: { self_ref: "#/body", children: [{ $ref: "#/groups/0" }] },
          groups: [
            {
              self_ref: "#/groups/0",
              name: "header-0",
              children: [{ $ref: "#/texts/0" }, { $ref: "#/texts/1" }],
            },
          ],
          texts: [
            {
              self_ref: "#/texts/0",
              label: "section_header",
              text: "Heading A",
              children: [{ $ref: "#/tables/0" }],
            },
            {
              self_ref: "#/texts/1",
              label: "section_header",
              text: "Heading B",
              children: [{ $ref: "#/texts/2" }, { $ref: "#/tables/1" }],
            },
            {
              self_ref: "#/texts/2",
              label: "text",
              text: "Paragraph under B.",
              children: [],
            },
          ],
          tables: [
            {
              self_ref: "#/tables/0",
              data: { grid: [[{ text: "ColA" }, { text: "TABLE_ONE_VAL" }]] },
            },
            {
              self_ref: "#/tables/1",
              data: { grid: [[{ text: "ColB" }, { text: "TABLE_TWO_VAL" }]] },
            },
          ],
        },
      },
    });

    expect(parsed.sections).toHaveLength(2);
    expect(parsed.sections?.[0]?.heading).toBe("Heading A");
    expect(parsed.sections?.[0]?.text).toContain("ColA | TABLE_ONE_VAL");
    expect(parsed.sections?.[0]?.text).not.toContain("TABLE_TWO_VAL");
    expect(parsed.sections?.[1]?.heading).toBe("Heading B");
    expect(parsed.sections?.[1]?.text).toContain("Paragraph under B.");
    expect(parsed.sections?.[1]?.text).toContain("ColB | TABLE_TWO_VAL");
  });

  it("extracts real Excel sheet names and real 1-based row numbers from Docling groups and table bbox", () => {
    const parsed = parseDoclingConvertPayload({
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
                grid: [[{ start_row_offset_idx: 0, text: "Cloud" }, { text: "XLSX_ROW12" }]],
              },
            },
            {
              self_ref: "#/tables/1",
              prov: [{ page_no: 2, bbox: { l: 0, t: 4, r: 2, b: 5 } }],
              data: {
                grid: [[{ start_row_offset_idx: 0, text: "Bonus" }, { text: "XLSX_ROW5" }]],
              },
            },
          ],
        },
      },
    });

    expect(parsed.sheetRows).toEqual([
      { sheet: "Budget 2026", row: 12, text: "Cloud | XLSX_ROW12" },
      { sheet: "Payroll", row: 5, text: "Bonus | XLSX_ROW5" },
    ]);
  });

  it("sends page_range form fields and scopes unreadablePages strictly to the requested batch", async () => {
    let capturedRange: string[] = [];
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const form = init?.body as FormData;
      capturedRange = form.getAll("page_range").map(String);
      return new Response(
        JSON.stringify({
          document: {
            json_content: {
              pages: { "11": { page_no: 11 }, "12": { page_no: 12 } },
              texts: [{ text: "Batch page eleven text", prov: [{ page_no: 11 }] }],
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const res = await Effect.runPromise(
      convertViaDoclingEffect({
        filename: "long.pdf",
        bytes: new Uint8Array([1, 2, 3]),
        contentType: "application/pdf",
        doOcr: false,
        pageRange: [11, 12],
        env: { DOCLING_BASE_URL: "http://127.0.0.1:5001" },
        fetchImpl: fakeFetch,
      })
    );

    expect(capturedRange).toEqual(["11", "12"]);
    expect(res.pages).toEqual([{ page: 11, text: "Batch page eleven text" }]);
    expect(res.unreadablePages).toEqual([12]);
    expect(res.declaredPageCount).toBe(2);
    expect(res.maxDeclaredPage).toBe(12);
  });

  it("detects Docling Serve v1.14.3 past-EOF response cleanly when page_range exceeds PDF length", () => {
    const pastEof = parseDoclingConvertPayload(
      {
        status: "failure",
        errors: [],
        document: { filename: "two.pdf", json_content: null, md_content: null },
      },
      [11, 20]
    );
    expect(pastEof.pastEndOfDocument).toBe(true);
    expect(pastEof.pages).toEqual([]);
    expect(pastEof.unreadablePages).toEqual([]);
    expect(pastEof.declaredPageCount).toBe(0);
  });
});
