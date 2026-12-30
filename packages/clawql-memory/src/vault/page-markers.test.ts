import { describe, expect, it } from "vitest";

import {
  extractLocationSections,
  findMatchedPageAndSnippet,
  formatLocationMarkedText,
  formatPageMarkedText,
  selectBestMatchingPagesForBudget,
  stripLocationMarkers,
  stripPageMarkers,
} from "./page-markers.js";

describe("page-markers Unicode and non-space language matching (T16)", () => {
  it("selects page 3 for a 3-page Russian document when the answer is on page 3", () => {
    const filler = "Стандартные условия договора и общие определения сторон. ".repeat(30);
    const body = formatPageMarkedText([
      { page: 1, text: `Введение и предмет соглашения.\n${filler}` },
      { page: 2, text: `Порядок оплаты и выставления счетов.\n${filler}` },
      {
        page: 3,
        text: `Срок уведомления о расторжении договора составляет сорок пять календарных дней.\n${filler}`,
      },
    ]);

    const query = "Какой срок уведомления о расторжении договора?";
    const matched = findMatchedPageAndSnippet(body, query);
    expect(matched.page).toBe(3);
    expect(matched.snippet).toContain("расторжении");

    const selected = selectBestMatchingPagesForBudget(body, query, 900);
    expect(selected.page).toBe(3);
    expect(selected.text).toContain("расторжении");
    expect(selected.text).not.toContain("<!-- page:");
    expect(stripPageMarkers(body)).not.toContain("<!-- page:");
  });

  it("selects page 3 for a 3-page Japanese document without spaces when the answer is on page 3", () => {
    const filler = "本契約における一般的な条項および定義を以下に記載します。".repeat(40);
    const body = formatPageMarkedText([
      { page: 1, text: `第一章概要と目的について。\n${filler}` },
      { page: 2, text: `第二章請求および支払条件について。\n${filler}` },
      {
        page: 3,
        text: `第三章解約通知期間は四十五日間とし書面で提出する。\n${filler}`,
      },
    ]);

    const query = "解約通知期間は何日ですか";
    const matched = findMatchedPageAndSnippet(body, query);
    expect(matched.page).toBe(3);
    expect(matched.snippet).toContain("解約通知期間");

    const selected = selectBestMatchingPagesForBudget(body, query, 900);
    expect(selected.page).toBe(3);
    expect(selected.text).toContain("解約通知期間");
    expect(selected.text).not.toContain("<!-- page:");
  });
});

describe("a page named in the question", () => {
  const body = formatPageMarkedText([
    { page: 1, text: "Page one of the journey PDF." },
    { page: 2, text: "The secret page two word is falcon." },
    { page: 3, text: "Payment terms and the uploaded PDF appendix." },
  ]);
  const pages = (query: string) => [
    selectBestMatchingPagesForBudget(body, query, 5000).page,
    selectBestMatchingPagesForBudget(body, query, 60).page,
    findMatchedPageAndSnippet(body, query).page,
  ];

  it("is the page cited, even when another page shares more words with the question", () => {
    expect(pages("What is on page 2 of the uploaded PDF?")).toEqual([2, 2, 2]);
    expect(pages("Quote p. 2 of the uploaded PDF")).toEqual([2, 2, 2]);
  });

  it("does not replace word matching when no such page exists or a number is not a page", () => {
    expect(pages("What are the payment terms on page 9?")).toEqual([3, 3, 3]);
    expect(pages("What payment terms start in 2 weeks?")).toEqual([3, 3, 3]);
  });

  it("chooses by words between several named pages", () => {
    expect(pages("Do pages 2 and 3 mention payment terms?")).toEqual([3, 3, 3]);
  });
});

describe("structured location markers for slides, sheets/rows, and headings (T44)", () => {
  it("matches PowerPoint slides, Excel sheet/row, and Word headings and strips all markers before model context", () => {
    const pptxBody = formatLocationMarkedText([
      { kind: "slide", slide: 1, text: "Quarterly Board Review Overview" },
      { kind: "slide", slide: 2, text: "Customer Growth Metrics" },
      { kind: "slide", slide: 3, text: "Target renewal date is October 15 under PPTX_RENEWAL_99." },
    ]);
    const pptxSel = selectBestMatchingPagesForBudget(pptxBody, "PPTX_RENEWAL_99 renewal date", 500);
    expect(pptxSel.page).toBe(3);
    expect(pptxSel.location).toBe("Slide 3");
    expect(pptxSel.text).not.toContain("<!-- slide:");

    const xlsxBody = formatLocationMarkedText([
      { kind: "sheet_row", sheet: "Summary", row: 1, text: "Region | Revenue" },
      {
        kind: "sheet_row",
        sheet: "Q4 Budget",
        row: 14,
        text: "Cloud Hosting | $48,200 | XLSX_CAP_48200",
      },
    ]);
    const xlsxSel = selectBestMatchingPagesForBudget(xlsxBody, "XLSX_CAP_48200 cloud hosting", 500);
    expect(xlsxSel.location).toBe("Sheet Q4 Budget, row 14");
    expect(xlsxSel.text).not.toContain("<!-- sheet:");

    const docxBody = formatLocationMarkedText([
      { kind: "heading", heading: "Introduction", text: "General agreement background." },
      {
        kind: "heading",
        heading: "Indemnification & Liability",
        text: "Liability cap is 12 months of fees under DOCX_CAP_12M.",
      },
    ]);
    const docxSel = selectBestMatchingPagesForBudget(docxBody, "DOCX_CAP_12M liability cap", 500);
    expect(docxSel.location).toBe("Heading: Indemnification & Liability");
    expect(docxSel.text).not.toContain("<!-- heading:");

    const combined = `${pptxBody}\n\n${xlsxBody}\n\n${docxBody}`;
    expect(extractLocationSections(combined).length).toBe(7);
    const stripped = stripLocationMarkers(combined);
    expect(stripped).not.toMatch(/<!--\s*(?:page|slide|sheet|heading):/i);
    expect(stripPageMarkers(combined)).toBe(stripped);

    // Sanitization strips comment delimiters (-->, --!>, <, >) and handles nested markers cleanly.
    const hostile = formatLocationMarkedText([
      { kind: "heading", heading: "Bad --> --!> <script>", text: "Safe body" },
    ]);
    expect(hostile).not.toContain("--!>");
    expect(hostile).not.toContain("<script>");
    const nested = "<!-- page: <!-- page: 2 --> 1 -->\nKept text";
    expect(stripLocationMarkers(nested)).toBe("Kept text");
  });
});
