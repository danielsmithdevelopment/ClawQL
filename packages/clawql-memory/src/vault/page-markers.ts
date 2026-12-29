/**
 * T16 / T44 — Structured location marker helpers for multi-page and Office documents.
 *
 * Supported location markers stored in vault notes:
 * - PDF:        `<!-- page: N -->`
 * - PowerPoint: `<!-- slide: N -->`
 * - Excel:      `<!-- sheet: <name>; row: N -->`
 * - Word:       `<!-- heading: <title> -->`
 *
 * Recall uses these markers to link answers to the exact page, slide, sheet/row,
 * or heading. All markers are stripped before sending text to any model.
 */

const PAGE_MARKER_GLOBAL_RE = /<!--\s*page:\s*(\d+)\s*--!?>/gi;
const ANY_LOCATION_MARKER_GLOBAL_RE =
  /<!--\s*(?:(page):\s*(\d+)|(slide):\s*(\d+)|(sheet):\s*([^;<>]+?);\s*row:\s*(\d+)|(heading):\s*([^<>]+?))\s*--!?>/gi;
const ANY_LOCATION_MARKER_LINE_RE =
  /^[ \t]*<!--\s*(?:page:\s*\d+|slide:\s*\d+|sheet:\s*[^;<>]+?;\s*row:\s*\d+|heading:\s*[^<>]+?)\s*--!?>[ \t]*$/gim;

export type PageSection = {
  readonly page: number;
  readonly text: string;
};

export type LocationMarkerKind = "page" | "slide" | "sheet_row" | "heading";

export type LocationSection = {
  readonly kind: LocationMarkerKind;
  readonly label: string;
  readonly page: number | null;
  readonly slide?: number;
  readonly sheet?: string;
  readonly row?: number;
  readonly heading?: string;
  readonly text: string;
};

function sanitizeCommentValue(raw: string, maxLen = 120): string {
  return raw
    .replace(/[<>]/g, " ")
    .replace(/-{2,}/g, "-")
    .replace(/;/g, ",")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/** Join page texts with `<!-- page: N -->` markers for storage in vault notes. */
export function formatPageMarkedText(pages: readonly PageSection[]): string {
  return pages
    .map((entry) => `<!-- page: ${entry.page} -->\n${entry.text.trimEnd()}`)
    .join("\n\n")
    .trim();
}

/** Format a single structured location marker comment. */
export function formatLocationMarker(
  loc:
    | { readonly kind: "page"; readonly page: number }
    | { readonly kind: "slide"; readonly slide: number }
    | { readonly kind: "sheet_row"; readonly sheet: string; readonly row: number }
    | { readonly kind: "heading"; readonly heading: string }
): string {
  if (loc.kind === "page") return `<!-- page: ${Math.max(1, Math.floor(loc.page))} -->`;
  if (loc.kind === "slide") return `<!-- slide: ${Math.max(1, Math.floor(loc.slide))} -->`;
  if (loc.kind === "sheet_row") {
    const sheet = sanitizeCommentValue(loc.sheet || "Sheet1", 80) || "Sheet1";
    return `<!-- sheet: ${sheet}; row: ${Math.max(1, Math.floor(loc.row))} -->`;
  }
  const heading = sanitizeCommentValue(loc.heading || "Document", 120) || "Document";
  return `<!-- heading: ${heading} -->`;
}

/** Join structured location sections with HTML comment markers for vault storage. */
export function formatLocationMarkedText(
  sections: ReadonlyArray<
    (
      | { readonly kind: "page"; readonly page: number }
      | { readonly kind: "slide"; readonly slide: number }
      | { readonly kind: "sheet_row"; readonly sheet: string; readonly row: number }
      | { readonly kind: "heading"; readonly heading: string }
    ) & { readonly text: string }
  >
): string {
  return sections
    .map((entry) => `${formatLocationMarker(entry)}\n${entry.text.trimEnd()}`)
    .join("\n\n")
    .trim();
}

/** Remove all location markers (`page`, `slide`, `sheet/row`, `heading`) before sending text to any model. */
export function stripLocationMarkers(text: string): string {
  let out = text;
  let prev: string;
  let passes = 0;
  do {
    prev = out;
    out = out.replace(ANY_LOCATION_MARKER_LINE_RE, "").replace(ANY_LOCATION_MARKER_GLOBAL_RE, "");
    passes += 1;
  } while (out !== prev && passes < 16);
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

/** Remove all page and structured document location markers before sending text to any model. */
export function stripPageMarkers(text: string): string {
  return stripLocationMarkers(text);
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

/** Parse a note body into structured location sections (`page`, `slide`, `sheet/row`, or `heading`). */
export function extractLocationSections(text: string): LocationSection[] {
  const re = new RegExp(ANY_LOCATION_MARKER_GLOBAL_RE.source, "gi");
  const markers: Array<{
    readonly kind: LocationMarkerKind;
    readonly label: string;
    readonly page: number | null;
    readonly slide?: number;
    readonly sheet?: string;
    readonly row?: number;
    readonly heading?: string;
    readonly start: number;
    readonly end: number;
  }> = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match[1] && match[2]) {
      const page = Number.parseInt(match[2], 10);
      if (!Number.isFinite(page) || page < 1) continue;
      markers.push({
        kind: "page",
        label: `Page ${page}`,
        page,
        start: match.index,
        end: match.index + match[0].length,
      });
    } else if (match[3] && match[4]) {
      const slide = Number.parseInt(match[4], 10);
      if (!Number.isFinite(slide) || slide < 1) continue;
      markers.push({
        kind: "slide",
        label: `Slide ${slide}`,
        page: slide,
        slide,
        start: match.index,
        end: match.index + match[0].length,
      });
    } else if (match[5] && match[6] && match[7]) {
      const sheet = match[6].trim();
      const row = Number.parseInt(match[7], 10);
      if (!sheet || !Number.isFinite(row) || row < 1) continue;
      markers.push({
        kind: "sheet_row",
        label: `Sheet ${sheet}, row ${row}`,
        page: null,
        sheet,
        row,
        start: match.index,
        end: match.index + match[0].length,
      });
    } else if (match[8] && match[9]) {
      const heading = match[9].trim();
      if (!heading) continue;
      markers.push({
        kind: "heading",
        label: `Heading: ${heading}`,
        page: null,
        heading,
        start: match.index,
        end: match.index + match[0].length,
      });
    }
  }
  if (markers.length === 0) return [];
  const sections: LocationSection[] = [];
  for (let i = 0; i < markers.length; i++) {
    const cur = markers[i]!;
    const nextStart = i + 1 < markers.length ? markers[i + 1]!.start : text.length;
    const raw = text.slice(cur.end, nextStart).trim();
    sections.push({
      kind: cur.kind,
      label: cur.label,
      page: cur.page,
      ...(cur.slide != null ? { slide: cur.slide } : {}),
      ...(cur.sheet != null ? { sheet: cur.sheet } : {}),
      ...(cur.row != null ? { row: cur.row } : {}),
      ...(cur.heading != null ? { heading: cur.heading } : {}),
      text: raw,
    });
  }
  return sections;
}

/** Find the last `<!-- page: N -->` (or `<!-- slide: N -->`) marker appearing at or before `offset` in `text`. */
export function findLastPageBeforeOffset(text: string, offset: number): number | null {
  if (offset < 0) return null;
  const prefix = text.slice(0, Math.min(text.length, offset));
  const re = /<!--\s*(?:page|slide):\s*(\d+)\s*-->/gi;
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

/** Page or slide numbers a question names, such as "page 2", "pages 2 and 3" or "slide 4". */
function pagesNamedInQuery(query: string): ReadonlySet<number> {
  const pages = new Set<number>();
  const named = /\b(?:pages?|slides?|pp?\.)\s*(\d{1,5}(?:\s*(?:,|and|&)\s*\d{1,5})*)\b/gi;
  for (const match of query.matchAll(named)) {
    for (const digits of match[1]!.match(/\d+/g) ?? []) pages.add(Number(digits));
  }
  return pages;
}

/** Best match first. A page the question names beats any page that only shares words with it. */
function rankSections(
  sections: readonly LocationSection[],
  query: string,
  terms: readonly string[]
): { readonly section: LocationSection; readonly index: number }[] {
  const named = pagesNamedInQuery(query);
  return sections
    .map((section, index) => ({
      section,
      index,
      named: section.page != null && named.has(section.page) ? 1 : 0,
      score: scorePageText(`${section.label}\n${section.text}`, terms),
    }))
    .sort((a, b) => b.named - a.named || b.score - a.score || a.index - b.index);
}

function snippetAroundMatch(text: string, queryTerms: readonly string[], maxLen = 240): string {
  const clean = stripLocationMarkers(text);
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
 * Find the location, page (when page/slide-numbered), and clean snippet for the
 * best-matching passage in a note body.
 */
export function findMatchedPageAndSnippet(
  body: string,
  query: string,
  maxSnippetLen = 240
): { readonly page: number | null; readonly location: string | null; readonly snippet: string } {
  const terms = [...new Set(tokenizeForPageMatch(query))];
  const sections = extractLocationSections(body);
  if (sections.length > 0) {
    const best = rankSections(sections, query, terms)[0]!.section;
    return {
      page: best.page,
      location: best.label,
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
    location: page != null ? `Page ${page}` : null,
    snippet: snippetAroundMatch(body, terms, maxSnippetLen),
  };
}

/**
 * Select the best-matching pages/sections within `charBudget` for a long marked note,
 * stripping all HTML location markers before returning text for the model.
 */
export function selectBestMatchingPagesForBudget(
  body: string,
  query: string,
  charBudget: number,
  maxSnippetLen = 240
): {
  readonly text: string;
  readonly page: number | null;
  readonly location: string | null;
  readonly snippet: string;
} {
  const budget = Math.max(0, charBudget);
  const terms = [...new Set(tokenizeForPageMatch(query))];
  const sections = extractLocationSections(body);

  if (sections.length === 0) {
    const clean = stripLocationMarkers(body);
    const taken = clean.slice(0, budget).trim();
    return {
      text: taken,
      page: null,
      location: null,
      snippet: snippetAroundMatch(taken, terms, maxSnippetLen),
    };
  }

  const topScored = rankSections(sections, query, terms);
  const bestSection = topScored[0]?.section ?? null;
  const bestPage = bestSection?.page ?? null;
  const bestLocation = bestSection?.label ?? null;
  const bestSectionText = bestSection?.text ?? "";

  const fullStripped = stripLocationMarkers(body);
  if (fullStripped.length <= budget) {
    return {
      text: fullStripped,
      page: bestPage,
      location: bestLocation,
      snippet: snippetAroundMatch(bestSectionText || fullStripped, terms, maxSnippetLen),
    };
  }

  const chosen: Array<{ readonly index: number; readonly text: string }> = [];
  let remaining = budget;
  for (const item of topScored) {
    if (remaining <= 0) break;
    const cleanSection = stripLocationMarkers(item.section.text);
    if (!cleanSection) continue;
    const header = `${item.section.label}:\n`;
    const separator = chosen.length > 0 ? "\n\n" : "";
    const overhead = header.length + separator.length;
    if (remaining <= overhead + 20 && chosen.length > 0) break;
    const available = Math.max(0, remaining - overhead);
    const slice = cleanSection.slice(0, available).trim();
    if (!slice) continue;
    chosen.push({ index: item.index, text: `${header}${slice}` });
    remaining -= separator.length + header.length + slice.length;
  }

  // Present chosen sections in document order for readability while keeping bestPage/bestLocation on the source.
  chosen.sort((a, b) => a.index - b.index);
  const combined = chosen
    .map((c) => c.text)
    .join("\n\n")
    .trim();
  return {
    text: combined,
    page: bestPage,
    location: bestLocation,
    snippet: snippetAroundMatch(bestSectionText || combined, terms, maxSnippetLen),
  };
}
