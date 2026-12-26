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
});
