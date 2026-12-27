/**
 * T44 — Self-hosted Docling Serve HTTP client (`DOCLING_BASE_URL`).
 *
 * All document conversion and OCR runs strictly on our own servers (or the
 * customer's server in Ontologiql Local). Never calls an external reading service.
 *
 * Requests BOTH `md` and `json` (`to_formats=["md","json"]`) from Docling Serve
 * `/v1/convert/file` and traverses DoclingDocument v2 `document.json_content`
 * in exact document body order (`body.children` → `groups[]` / `texts[]` /
 * `tables[]` / `pictures[]` `$ref` pointers) so:
 * - Multi-page PDFs and slides map every text block & table to `prov[].page_no`.
 * - Word `.docx` tables stay under their exact preceding heading (never dumped at the end).
 * - Excel `.xlsx` preserves real workbook sheet names (`groups[].name = "sheet: <name>"`)
 *   and real 1-based Excel row numbers (`floor(prov[0].bbox.t) + rowOffset + 1`).
 * - Long PDFs can be processed in bounded `page_range: [startPage, endPage]` batches.
 * Falls back cleanly to `document.pages` or `document.md_content` only when
 * `json_content` is absent.
 */
import { Effect } from "effect";

export const SCAN_DERIVED_TEXT_NOTICE = "Read from a scan. Check the original.";

export type DoclingPageResult = {
  readonly page: number;
  readonly text: string;
  /** Optional base64 PNG page picture returned by Docling when `include_images=true`. */
  readonly imagePngBase64?: string;
};

export type DoclingSectionResult = {
  readonly heading: string;
  readonly text: string;
};

export type DoclingSheetRowResult = {
  readonly sheet: string;
  readonly row: number;
  readonly text: string;
};

export type DoclingConvertResult = {
  readonly ok: boolean;
  readonly pages: readonly DoclingPageResult[];
  /** Heading-grouped sections in exact document body order (Word `.docx`). */
  readonly sections?: readonly DoclingSectionResult[];
  /** Real sheet name + 1-based Excel row entries (Excel `.xlsx`). */
  readonly sheetRows?: readonly DoclingSheetRowResult[];
  readonly unreadablePages: readonly number[];
  readonly totalPages: number;
  /** Number of pages actually declared by Docling in `json_content.pages` for this call. */
  readonly declaredPageCount?: number;
  /** Highest 1-based page number present in Docling's response for this call. */
  readonly maxDeclaredPage?: number;
  /** True when Docling Serve returned its past-EOF response (`status: "failure"`, `errors: []`, `json_content: null`) for a `page_range` beyond the end of the PDF. */
  readonly pastEndOfDocument?: boolean;
  readonly parsedFrom?: "json_content" | "pages" | "md_content";
  readonly error?: string;
};

export function resolveConfiguredDoclingBaseUrl(
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const raw = env.DOCLING_BASE_URL?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return raw.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function extractPngBase64FromImage(imageField: unknown): string | undefined {
  if (!imageField || typeof imageField !== "object") return undefined;
  const obj = imageField as Record<string, unknown>;
  const uri = typeof obj.uri === "string" ? obj.uri : "";
  if (uri.startsWith("data:image/png;base64,")) {
    return uri.slice("data:image/png;base64,".length);
  }
  return undefined;
}

function readProvPageNo(item: Record<string, unknown>): number | null {
  const prov = item.prov;
  if (!Array.isArray(prov) || prov.length === 0) return null;
  for (const p of prov) {
    if (p && typeof p === "object") {
      const pn = (p as Record<string, unknown>).page_no;
      if (typeof pn === "number" && Number.isFinite(pn) && pn >= 1) {
        return Math.floor(pn);
      }
    }
  }
  return null;
}

function readProvTopRowBase(item: Record<string, unknown>): number {
  const prov = item.prov;
  if (!Array.isArray(prov) || prov.length === 0) return 0;
  for (const p of prov) {
    if (p && typeof p === "object") {
      const bbox = (p as Record<string, unknown>).bbox;
      if (bbox && typeof bbox === "object") {
        const t = (bbox as Record<string, unknown>).t;
        if (typeof t === "number" && Number.isFinite(t) && t >= 0) {
          return Math.floor(t);
        }
      }
    }
  }
  return 0;
}

function extractTableRowsWithOffsets(
  table: Record<string, unknown>
): Array<{ readonly rowOffset: number; readonly text: string }> {
  const data =
    table.data && typeof table.data === "object" ? (table.data as Record<string, unknown>) : null;
  if (!data) return [];

  if (Array.isArray(data.grid) && data.grid.length > 0) {
    const out: Array<{ readonly rowOffset: number; readonly text: string }> = [];
    for (let rIdx = 0; rIdx < data.grid.length; rIdx++) {
      const row = data.grid[rIdx];
      if (!Array.isArray(row)) continue;
      let explicitOffset: number | null = null;
      const cells: string[] = [];
      for (const cell of row) {
        if (!cell || typeof cell !== "object") continue;
        const c = cell as Record<string, unknown>;
        if (
          explicitOffset === null &&
          typeof c.start_row_offset_idx === "number" &&
          Number.isFinite(c.start_row_offset_idx)
        ) {
          explicitOffset = Math.floor(c.start_row_offset_idx);
        }
        const text = typeof c.text === "string" ? c.text.replace(/\s+/g, " ").trim() : "";
        if (text) cells.push(text);
      }
      if (cells.length > 0) {
        out.push({ rowOffset: explicitOffset ?? rIdx, text: cells.join(" | ") });
      }
    }
    if (out.length > 0) return out;
  }

  if (Array.isArray(data.table_cells) && data.table_cells.length > 0) {
    const rowsByIdx = new Map<number, string[]>();
    for (const cell of data.table_cells) {
      if (!cell || typeof cell !== "object") continue;
      const c = cell as Record<string, unknown>;
      const rowIdx = typeof c.start_row_offset_idx === "number" ? c.start_row_offset_idx : 0;
      const text = typeof c.text === "string" ? c.text.replace(/\s+/g, " ").trim() : "";
      if (!text) continue;
      const list = rowsByIdx.get(rowIdx) ?? [];
      list.push(text);
      rowsByIdx.set(rowIdx, list);
    }
    return [...rowsByIdx.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([rowOffset, cells]) => ({ rowOffset, text: cells.join(" | ") }));
  }

  return [];
}

function childRefsOf(node: Record<string, unknown>): string[] {
  const raw = node.children;
  if (!Array.isArray(raw)) return [];
  const refs: string[] = [];
  for (const child of raw) {
    if (
      child &&
      typeof child === "object" &&
      typeof (child as Record<string, unknown>).$ref === "string"
    ) {
      refs.push((child as Record<string, unknown>).$ref as string);
    }
  }
  return refs;
}

function parseDoclingJsonContent(
  jsonContent: Record<string, unknown>,
  requestedPageRange?: readonly [number, number]
): {
  readonly pages: DoclingPageResult[];
  readonly sections: DoclingSectionResult[];
  readonly sheetRows: DoclingSheetRowResult[];
  readonly unreadablePages: number[];
  readonly totalPages: number;
  readonly declaredPageCount: number;
  readonly maxDeclaredPage: number;
} {
  const pageLines = new Map<number, string[]>();
  const pageImages = new Map<number, string>();
  const declaredPages = new Set<number>();
  let maxPageNo = 0;

  const pagesObj = jsonContent.pages;
  if (pagesObj && typeof pagesObj === "object" && !Array.isArray(pagesObj)) {
    for (const [key, val] of Object.entries(pagesObj as Record<string, unknown>)) {
      const pageObj = val && typeof val === "object" ? (val as Record<string, unknown>) : null;
      const pageNo =
        typeof pageObj?.page_no === "number" && pageObj.page_no >= 1
          ? Math.floor(pageObj.page_no)
          : Number.parseInt(key, 10);
      if (!Number.isFinite(pageNo) || pageNo < 1) continue;
      declaredPages.add(pageNo);
      if (pageNo > maxPageNo) maxPageNo = pageNo;
      if (!pageLines.has(pageNo)) pageLines.set(pageNo, []);
      const png = extractPngBase64FromImage(pageObj?.image);
      if (png) pageImages.set(pageNo, png);
    }
  }

  const pushPageLine = (pageNo: number, line: string) => {
    const clean = line.trim();
    if (!clean) return;
    if (pageNo > maxPageNo) maxPageNo = pageNo;
    const arr = pageLines.get(pageNo) ?? [];
    arr.push(clean);
    pageLines.set(pageNo, arr);
  };

  // Index all nodes by `self_ref` (or canonical `#/<kind>/<idx>`) for exact body-order traversal.
  const groupsByRef = new Map<string, Record<string, unknown>>();
  const textsByRef = new Map<string, Record<string, unknown>>();
  const tablesByRef = new Map<string, Record<string, unknown>>();
  const picturesByRef = new Map<string, Record<string, unknown>>();

  const groupsList = Array.isArray(jsonContent.groups) ? jsonContent.groups : [];
  groupsList.forEach((raw, idx) => {
    if (!raw || typeof raw !== "object") return;
    const obj = raw as Record<string, unknown>;
    const ref = typeof obj.self_ref === "string" ? obj.self_ref : `#/groups/${idx}`;
    groupsByRef.set(ref, obj);
  });

  const textsList = Array.isArray(jsonContent.texts) ? jsonContent.texts : [];
  textsList.forEach((raw, idx) => {
    if (!raw || typeof raw !== "object") return;
    const obj = raw as Record<string, unknown>;
    const ref = typeof obj.self_ref === "string" ? obj.self_ref : `#/texts/${idx}`;
    textsByRef.set(ref, obj);
  });

  const tablesList = Array.isArray(jsonContent.tables) ? jsonContent.tables : [];
  tablesList.forEach((raw, idx) => {
    if (!raw || typeof raw !== "object") return;
    const obj = raw as Record<string, unknown>;
    const ref = typeof obj.self_ref === "string" ? obj.self_ref : `#/tables/${idx}`;
    tablesByRef.set(ref, obj);
  });

  const picturesList = Array.isArray(jsonContent.pictures) ? jsonContent.pictures : [];
  picturesList.forEach((raw, idx) => {
    if (!raw || typeof raw !== "object") return;
    const obj = raw as Record<string, unknown>;
    const ref = typeof obj.self_ref === "string" ? obj.self_ref : `#/pictures/${idx}`;
    picturesByRef.set(ref, obj);
  });

  const sections: Array<{ readonly heading: string; readonly lines: string[] }> = [];
  let currentSection: { readonly heading: string; readonly lines: string[] } | null = null;
  const sheetRows: DoclingSheetRowResult[] = [];
  const visited = new Set<string>();

  const appendLineToCurrentSection = (line: string) => {
    if (!currentSection) {
      currentSection = { heading: "Document", lines: [] };
      sections.push(currentSection);
    }
    currentSection.lines.push(line);
  };

  const visitRef = (ref: string, activeSheet: string | null) => {
    if (!ref || visited.has(ref)) return;
    visited.add(ref);

    const group = groupsByRef.get(ref);
    if (group) {
      let nextSheet = activeSheet;
      const gName = typeof group.name === "string" ? group.name.trim() : "";
      const sheetMatch = /^sheet:\s*(.+)$/i.exec(gName);
      if (sheetMatch && sheetMatch[1]?.trim()) {
        nextSheet = sheetMatch[1].trim();
      }
      for (const childRef of childRefsOf(group)) {
        visitRef(childRef, nextSheet);
      }
      return;
    }

    const textItem = textsByRef.get(ref);
    if (textItem) {
      const text =
        typeof textItem.text === "string"
          ? textItem.text.trim()
          : typeof textItem.orig === "string"
            ? textItem.orig.trim()
            : "";
      if (text) {
        const pageNo = readProvPageNo(textItem) ?? requestedPageRange?.[0] ?? 1;
        pushPageLine(pageNo, text);
        const label = typeof textItem.label === "string" ? textItem.label.toLowerCase() : "";
        if (label === "section_header" || label === "title") {
          currentSection = { heading: text, lines: [text] };
          sections.push(currentSection);
        } else {
          appendLineToCurrentSection(text);
        }
      }
      // Docling nests child paragraphs & tables under `section_header` nodes via `children[]`.
      for (const childRef of childRefsOf(textItem)) {
        visitRef(childRef, activeSheet);
      }
      return;
    }

    const table = tablesByRef.get(ref);
    if (table) {
      const rows = extractTableRowsWithOffsets(table);
      if (rows.length > 0) {
        const pageNo = readProvPageNo(table) ?? requestedPageRange?.[0] ?? 1;
        const baseRow = readProvTopRowBase(table);
        for (const row of rows) {
          pushPageLine(pageNo, row.text);
          appendLineToCurrentSection(row.text);
          if (activeSheet) {
            sheetRows.push({
              sheet: activeSheet,
              row: baseRow + row.rowOffset + 1,
              text: row.text,
            });
          }
        }
      }
      for (const childRef of childRefsOf(table)) {
        visitRef(childRef, activeSheet);
      }
      return;
    }

    const pic = picturesByRef.get(ref);
    if (pic) {
      const pageNo = readProvPageNo(pic);
      if (pageNo != null) {
        if (pageNo > maxPageNo) maxPageNo = pageNo;
        if (!pageLines.has(pageNo)) pageLines.set(pageNo, []);
        if (!pageImages.has(pageNo)) {
          const png = extractPngBase64FromImage(pic.image);
          if (png) pageImages.set(pageNo, png);
        }
      }
      for (const childRef of childRefsOf(pic)) {
        visitRef(childRef, activeSheet);
      }
    }
  };

  // Primary walk: traverse `body.children` in exact document body order!
  const bodyObj =
    jsonContent.body && typeof jsonContent.body === "object"
      ? (jsonContent.body as Record<string, unknown>)
      : null;
  if (bodyObj) {
    for (const ref of childRefsOf(bodyObj)) {
      visitRef(ref, null);
    }
  }

  // Fallback sweep for any items not reachable from `body.children` (e.g. minimal mocks without `body`).
  for (const ref of textsByRef.keys()) {
    if (!visited.has(ref)) visitRef(ref, null);
  }
  for (const ref of tablesByRef.keys()) {
    if (!visited.has(ref)) visitRef(ref, null);
  }
  for (const ref of picturesByRef.keys()) {
    if (!visited.has(ref)) visitRef(ref, null);
  }

  // Determine the exact page range to inspect so batched `page_range=[11,20]` calls never
  // falsely mark pages 1..10 as unreadable.
  const pageNumbersToEmit: number[] = [];
  if (requestedPageRange) {
    const [start, end] = requestedPageRange;
    for (let p = Math.max(1, Math.floor(start)); p <= Math.max(start, Math.floor(end)); p++) {
      pageNumbersToEmit.push(p);
    }
  } else {
    const total = Math.max(maxPageNo, pageLines.size);
    for (let p = 1; p <= total; p++) {
      pageNumbersToEmit.push(p);
    }
  }

  const pages: DoclingPageResult[] = [];
  const unreadablePages: number[] = [];
  for (const p of pageNumbersToEmit) {
    const text = (pageLines.get(p) ?? []).join("\n").trim();
    const imagePngBase64 = pageImages.get(p);
    if (!text) {
      if (!requestedPageRange || declaredPages.size === 0 || declaredPages.has(p)) {
        unreadablePages.push(p);
      }
    } else {
      pages.push({ page: p, text, ...(imagePngBase64 ? { imagePngBase64 } : {}) });
    }
  }

  const totalPages = Math.max(maxPageNo, declaredPages.size, pages.length + unreadablePages.length);
  const declaredPageCount = declaredPages.size;
  const maxDeclaredPage = declaredPages.size > 0 ? Math.max(...declaredPages) : maxPageNo;
  const nonEmptySections: DoclingSectionResult[] = sections
    .map((s) => ({ heading: s.heading, text: s.lines.join("\n").trim() }))
    .filter((s) => s.text.length > 0);

  return {
    pages,
    sections: nonEmptySections,
    sheetRows,
    unreadablePages,
    totalPages,
    declaredPageCount,
    maxDeclaredPage,
  };
}

/** Exported for direct unit testing of Docling Serve v1 responses. */
export function parseDoclingConvertPayload(
  payload: unknown,
  requestedPageRange?: readonly [number, number]
): {
  readonly pages: DoclingPageResult[];
  readonly sections?: readonly DoclingSectionResult[];
  readonly sheetRows?: readonly DoclingSheetRowResult[];
  readonly unreadablePages: number[];
  readonly totalPages: number;
  readonly declaredPageCount?: number;
  readonly maxDeclaredPage?: number;
  readonly pastEndOfDocument?: boolean;
  readonly parsedFrom: "json_content" | "pages" | "md_content";
} {
  const root = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const doc =
    root.document && typeof root.document === "object"
      ? (root.document as Record<string, unknown>)
      : root;

  // Live Docling Serve v1.14.3 past-EOF response for `page_range` beyond the last page:
  // HTTP 200 with `{ status: "failure", errors: [], document: { json_content: null, md_content: null } }`.
  const rootStatus = typeof root.status === "string" ? root.status.toLowerCase() : "";
  const rootErrors = Array.isArray(root.errors) ? root.errors : [];
  if (
    requestedPageRange &&
    requestedPageRange[0] > 1 &&
    rootStatus === "failure" &&
    rootErrors.length === 0 &&
    doc.json_content == null &&
    !doc.md_content
  ) {
    return {
      pages: [],
      unreadablePages: [],
      totalPages: 0,
      declaredPageCount: 0,
      maxDeclaredPage: 0,
      pastEndOfDocument: true,
      parsedFrom: "json_content",
    };
  }

  if (
    doc.json_content &&
    typeof doc.json_content === "object" &&
    !Array.isArray(doc.json_content)
  ) {
    const parsed = parseDoclingJsonContent(
      doc.json_content as Record<string, unknown>,
      requestedPageRange
    );
    if (
      requestedPageRange &&
      requestedPageRange[0] > 1 &&
      parsed.declaredPageCount === 0 &&
      parsed.pages.length === 0
    ) {
      return {
        ...parsed,
        unreadablePages: [],
        pastEndOfDocument: true,
        parsedFrom: "json_content",
      };
    }
    if (parsed.pages.length > 0 || parsed.totalPages > 0 || parsed.unreadablePages.length > 0) {
      return { ...parsed, parsedFrom: "json_content" };
    }
  }

  if (Array.isArray(doc.pages)) {
    const pages: DoclingPageResult[] = [];
    const unreadablePages: number[] = [];
    for (let i = 0; i < doc.pages.length; i++) {
      const entry = doc.pages[i] as Record<string, unknown> | undefined;
      const pageNum =
        typeof entry?.page_no === "number" && entry.page_no >= 1
          ? Math.floor(entry.page_no)
          : typeof entry?.page === "number" && entry.page >= 1
            ? Math.floor(entry.page)
            : (requestedPageRange?.[0] ?? 1) + i;
      const text =
        typeof entry?.text === "string"
          ? entry.text.trim()
          : typeof entry?.md_content === "string"
            ? entry.md_content.trim()
            : "";
      const imagePngBase64 =
        typeof entry?.image_png_base64 === "string"
          ? entry.image_png_base64
          : extractPngBase64FromImage(entry?.image);
      if (text.length === 0) {
        unreadablePages.push(pageNum);
      } else {
        pages.push({ page: pageNum, text, ...(imagePngBase64 ? { imagePngBase64 } : {}) });
      }
    }
    return {
      pages,
      unreadablePages,
      totalPages: Math.max(doc.pages.length, pages.length + unreadablePages.length),
      parsedFrom: "pages",
    };
  }

  const mdContent =
    typeof doc.md_content === "string"
      ? doc.md_content
      : typeof doc.markdown === "string"
        ? doc.markdown
        : typeof doc.text_content === "string"
          ? doc.text_content
          : "";

  const startPage = requestedPageRange?.[0] ?? 1;
  if (!mdContent.trim()) {
    return {
      pages: [],
      unreadablePages: requestedPageRange
        ? Array.from(
            { length: Math.max(1, requestedPageRange[1] - requestedPageRange[0] + 1) },
            (_, i) => requestedPageRange[0] + i
          )
        : [startPage],
      totalPages: requestedPageRange ? requestedPageRange[1] : 1,
      parsedFrom: "md_content",
    };
  }

  const rawChunks = mdContent.includes("\f") ? mdContent.split("\f") : [mdContent];
  const pages: DoclingPageResult[] = [];
  const unreadablePages: number[] = [];
  for (let i = 0; i < rawChunks.length; i++) {
    const chunk = rawChunks[i]!.trim();
    if (!chunk) unreadablePages.push(startPage + i);
    else pages.push({ page: startPage + i, text: chunk });
  }
  return {
    pages,
    unreadablePages,
    totalPages: Math.max(rawChunks.length, startPage + rawChunks.length - 1),
    parsedFrom: "md_content",
  };
}

export function convertViaDoclingEffect(input: {
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly contentType?: string | null;
  readonly doOcr?: boolean;
  /** Optional 1-based inclusive `[startPage, endPage]` batch range for long PDFs. */
  readonly pageRange?: readonly [number, number];
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<DoclingConvertResult, never> {
  const env = input.env ?? process.env;
  const baseUrl = resolveConfiguredDoclingBaseUrl(env);
  if (!baseUrl) {
    return Effect.succeed({
      ok: false,
      pages: [],
      unreadablePages: [],
      totalPages: 0,
      error: "docling_not_configured",
    });
  }

  const timeoutMs = input.timeoutMs ?? 120_000;
  const fetchFn = input.fetchImpl ?? fetch;

  return Effect.tryPromise({
    try: async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const onOuterAbort = () => controller.abort();
      input.signal?.addEventListener("abort", onOuterAbort, { once: true });
      try {
        const form = new FormData();
        const blob = new Blob([new Uint8Array(input.bytes)], {
          type: input.contentType || "application/octet-stream",
        });
        form.append("files", blob, input.filename);
        form.append("do_ocr", input.doOcr === false ? "false" : "true");
        if (input.doOcr !== false) {
          form.append("ocr_engine", env.DOCLING_OCR_ENGINE?.trim() || "rapidocr");
        }
        if (input.pageRange) {
          form.append("page_range", String(Math.max(1, Math.floor(input.pageRange[0]))));
          form.append("page_range", String(Math.max(1, Math.floor(input.pageRange[1]))));
        }
        form.append("to_formats", "md");
        form.append("to_formats", "json");
        form.append("include_images", "true");

        const headers: Record<string, string> = {};
        const apiKey = env.DOCLING_API_KEY?.trim();
        if (apiKey) headers["X-Api-Key"] = apiKey;

        const res = await fetchFn(`${baseUrl}/v1/convert/file`, {
          method: "POST",
          headers,
          body: form,
          signal: controller.signal,
        });
        if (!res.ok) {
          return {
            ok: false,
            pages: [],
            unreadablePages: [],
            totalPages: 0,
            error: `docling_http_${res.status}`,
          } satisfies DoclingConvertResult;
        }
        const json = (await res.json()) as unknown;
        const parsed = parseDoclingConvertPayload(json, input.pageRange);
        return {
          ok: parsed.pages.length > 0,
          pages: parsed.pages,
          ...(parsed.sections && parsed.sections.length > 0 ? { sections: parsed.sections } : {}),
          ...(parsed.sheetRows && parsed.sheetRows.length > 0
            ? { sheetRows: parsed.sheetRows }
            : {}),
          unreadablePages: parsed.unreadablePages,
          totalPages: parsed.totalPages,
          ...(parsed.declaredPageCount !== undefined
            ? { declaredPageCount: parsed.declaredPageCount }
            : {}),
          ...(parsed.maxDeclaredPage !== undefined
            ? { maxDeclaredPage: parsed.maxDeclaredPage }
            : {}),
          ...(parsed.pastEndOfDocument ? { pastEndOfDocument: true } : {}),
          parsedFrom: parsed.parsedFrom,
          ...(parsed.pastEndOfDocument
            ? { error: "docling_past_eof" }
            : parsed.pages.length === 0
              ? { error: "docling_no_text" }
              : {}),
        } satisfies DoclingConvertResult;
      } finally {
        clearTimeout(timer);
        input.signal?.removeEventListener("abort", onOuterAbort);
      }
    },
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) =>
      Effect.succeed({
        ok: false,
        pages: [],
        unreadablePages: [],
        totalPages: 0,
        error: cause instanceof Error ? cause.message : String(cause),
      } satisfies DoclingConvertResult)
    )
  );
}
