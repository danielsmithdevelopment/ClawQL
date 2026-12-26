/**
 * T16 — Page marker helpers (`<!-- page: N -->`) for multi-page documents.
 *
 * Saved notes contain `<!-- page: N -->` before each page's text so recall can
 * link answers to the exact page. Markers are stripped before sending text to
 * any model.
 */

const PAGE_MARKER_GLOBAL_RE = /<!--\s*page:\s*(\d+)\s*-->/gi;
const PAGE_MARKER_LINE_RE = /^[ \t]*<!--\s*page:\s*(\d+)\s*-->[ \t]*$/gim;

export type PageSection = {
  readonly page: number;
  readonly text: string;
};

/** Join page texts with `<!-- page: N -->` markers for storage in vault notes. */
export function formatPageMarkedText(pages: readonly PageSection[]): string {
  return pages
    .map((entry) => `<!-- page: ${entry.page} -->\n${entry.text.trimEnd()}`)
    .join("\n\n")
    .trim();
}

/** Remove all `<!-- page: N -->` markers before sending text to any model. */
export function stripPageMarkers(text: string): string {
  return text
    .replace(PAGE_MARKER_LINE_RE, "")
    .replace(PAGE_MARKER_GLOBAL_RE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Parse a note body into page sections delimited by `<!-- page: N -->`. */
export function extractPageSections(text: string): PageSection[] {
  const re = new RegExp(PAGE_MARKER_GLOBAL_RE.source, "gi");
  const markers: Array<{ readonly page: number; readonly start: number; readonly end: number }> =
    [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const page = Number.parseInt(match[1] ?? "", 10);
    if (!Number.isFinite(page) || page < 1) continue;
    markers.push({
      page,
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  if (markers.length === 0) return [];
  const sections: PageSection[] = [];
  for (let i = 0; i < markers.length; i++) {
    const cur = markers[i]!;
    const nextStart = i + 1 < markers.length ? markers[i + 1]!.start : text.length;
    const raw = text.slice(cur.end, nextStart).trim();
    sections.push({ page: cur.page, text: raw });
  }
  return sections;
}

/** Find the last `<!-- page: N -->` marker appearing at or before `offset` in `text`. */
export function findLastPageBeforeOffset(text: string, offset: number): number | null {
  if (offset < 0) return null;
  const prefix = text.slice(0, Math.min(text.length, offset));
  const re = new RegExp(PAGE_MARKER_GLOBAL_RE.source, "gi");
  let lastPage: number | null = null;
  let match: RegExpExecArray | null;
  while ((match = re.exec(prefix)) !== null) {
    const page = Number.parseInt(match[1] ?? "", 10);
    if (Number.isFinite(page) && page >= 1) {
      lastPage = page;
    }
  }
  return lastPage;
}

const wordSegmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "word" })
    : null;

function tokenizeForPageMatch(text: string): string[] {
  const normalized = text.normalize("NFKC").replace(/([\p{Ll}])([\p{Lu}])/gu, "$1 $2");
  const out = new Set<string>();
  if (wordSegmenter) {
    for (const seg of wordSegmenter.segment(normalized)) {
      if (!seg.isWordLike) continue;
      const token = seg.segment.toLowerCase().trim();
      if (!token || /^[a-z0-9]$/i.test(token)) continue;
      out.add(token);
    }
  }
  for (const match of normalized.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    const token = match[0];
    if (!token || /^[a-z0-9]$/i.test(token)) continue;
    out.add(token);
  }
  return [...out];
}

function scorePageText(pageText: string, queryTerms: readonly string[]): number {
  if (queryTerms.length === 0 || !pageText.trim()) return 0;
  const lower = pageText.toLowerCase();
  let score = 0;
  let matchedTerms = 0;
  for (const term of queryTerms) {
    let idx = 0;
    let count = 0;
    while ((idx = lower.indexOf(term, idx)) !== -1) {
      count += 1;
      idx += term.length;
      if (count >= 12) break;
    }
    if (count > 0) {
      matchedTerms += 1;
      score += 1 + Math.log(1 + count);
    }
  }
  return score + matchedTerms * 1.5;
}

function snippetAroundMatch(text: string, queryTerms: readonly string[], maxLen = 240): string {
  const clean = stripPageMarkers(text);
  if (!clean) return "";
  const lower = clean.toLowerCase();
  let hitOffset = -1;
  for (const term of queryTerms) {
    const i = lower.indexOf(term);
    if (i !== -1 && (hitOffset === -1 || i < hitOffset)) {
      hitOffset = i;
    }
  }
  const pos = hitOffset >= 0 ? Math.max(0, hitOffset - Math.floor(maxLen / 4)) : 0;
  const slice = clean
    .slice(pos, pos + maxLen)
    .replace(/\s+/g, " ")
    .trim();
  return slice.length < clean.length ? `${slice}…` : slice;
}

/**
 * Find the page and clean snippet for the best-matching passage in a note body.
 */
export function findMatchedPageAndSnippet(
  body: string,
  query: string,
  maxSnippetLen = 240
): { readonly page: number | null; readonly snippet: string } {
  const terms = [...new Set(tokenizeForPageMatch(query))];
  const sections = extractPageSections(body);
  if (sections.length > 0) {
    let best = sections[0]!;
    let bestScore = scorePageText(best.text, terms);
    for (let i = 1; i < sections.length; i++) {
      const candidate = sections[i]!;
      const score = scorePageText(candidate.text, terms);
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
    return {
      page: best.page,
      snippet: snippetAroundMatch(best.text, terms, maxSnippetLen),
    };
  }
  const lower = body.toLowerCase();
  let pos = 0;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1) {
      pos = idx;
      break;
    }
  }
  const page = findLastPageBeforeOffset(body, pos);
  return {
    page,
    snippet: snippetAroundMatch(body, terms, maxSnippetLen),
  };
}

/**
 * Select the best-matching pages within `charBudget` for a long page-marked note,
 * stripping all `<!-- page: N -->` markers before returning text for the model.
 */
export function selectBestMatchingPagesForBudget(
  body: string,
  query: string,
  charBudget: number,
  maxSnippetLen = 240
): { readonly text: string; readonly page: number | null; readonly snippet: string } {
  const budget = Math.max(0, charBudget);
  const terms = [...new Set(tokenizeForPageMatch(query))];
  const sections = extractPageSections(body);

  if (sections.length === 0) {
    const clean = stripPageMarkers(body);
    const taken = clean.slice(0, budget).trim();
    return {
      text: taken,
      page: null,
      snippet: snippetAroundMatch(taken, terms, maxSnippetLen),
    };
  }

  const scored = sections.map((section, index) => ({
    section,
    index,
    score: scorePageText(section.text, terms),
  }));
  const topScored = [...scored].sort((a, b) => b.score - a.score || a.index - b.index);
  const bestPage = topScored[0]?.section.page ?? null;
  const bestSectionText = topScored[0]?.section.text ?? "";

  const fullStripped = stripPageMarkers(body);
  if (fullStripped.length <= budget) {
    return {
      text: fullStripped,
      page: bestPage,
      snippet: snippetAroundMatch(bestSectionText || fullStripped, terms, maxSnippetLen),
    };
  }

  const chosen: Array<{ readonly page: number; readonly index: number; readonly text: string }> =
    [];
  let remaining = budget;
  for (const item of topScored) {
    if (remaining <= 0) break;
    const cleanPage = stripPageMarkers(item.section.text);
    if (!cleanPage) continue;
    const header = `Page ${item.section.page}:\n`;
    const separator = chosen.length > 0 ? "\n\n" : "";
    const overhead = header.length + separator.length;
    if (remaining <= overhead + 20 && chosen.length > 0) break;
    const available = Math.max(0, remaining - overhead);
    const slice = cleanPage.slice(0, available).trim();
    if (!slice) continue;
    chosen.push({ page: item.section.page, index: item.index, text: `${header}${slice}` });
    remaining -= separator.length + header.length + slice.length;
  }

  // Present chosen pages in document order for readability while keeping bestPage on the source.
  chosen.sort((a, b) => a.index - b.index);
  const combined = chosen
    .map((c) => c.text)
    .join("\n\n")
    .trim();
  return {
    text: combined,
    page: bestPage,
    snippet: snippetAroundMatch(bestSectionText || combined, terms, maxSnippetLen),
  };
}
