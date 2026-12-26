import { describe, expect, it } from "vitest";

import {
  findMatchedPageAndSnippet,
  formatPageMarkedText,
  selectBestMatchingPagesForBudget,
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
