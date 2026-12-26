/**
 * T44 — Self-hosted Docling Serve HTTP client (`DOCLING_BASE_URL`).
 *
 * All document conversion and OCR runs strictly on our own servers (or the
 * customer's server in Ontologiql Local). Never calls an external reading service.
 *
 * Requests BOTH `md` and `json` (`to_formats=["md","json"]`) from Docling Serve
 * `/v1/convert/file` and parses DoclingDocument v2 `document.json_content`
 * (`texts[]`, `tables[]`, `pictures[]`, `pages{}` with `prov[].page_no`) so
 * every text block and table maps accurately to its exact page/slide/heading.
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

export type DoclingConvertResult = {
  readonly ok: boolean;
  readonly pages: readonly DoclingPageResult[];
  /** Optional heading-grouped sections extracted from `json_content` (used for `.docx`). */
  readonly sections?: readonly DoclingSectionResult[];
  readonly unreadablePages: readonly number[];
  readonly totalPages: number;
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

function extractTableLines(table: Record<string, unknown>): string[] {
  const data =
    table.data && typeof table.data === "object" ? (table.data as Record<string, unknown>) : null;
  if (!data) return [];

  if (Array.isArray(data.grid) && data.grid.length > 0) {
    const lines: string[] = [];
    for (const row of data.grid) {
      if (!Array.isArray(row)) continue;
      const cells = row
        .map((cell) =>
          cell &&
          typeof cell === "object" &&
          typeof (cell as Record<string, unknown>).text === "string"
            ? ((cell as Record<string, unknown>).text as string).replace(/\s+/g, " ").trim()
            : ""
        )
        .filter(Boolean);
      if (cells.length > 0) lines.push(cells.join(" | "));
    }
    if (lines.length > 0) return lines;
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
      .map(([, cells]) => cells.join(" | "));
  }

  return [];
}

function parseDoclingJsonContent(jsonContent: Record<string, unknown>): {
  readonly pages: DoclingPageResult[];
  readonly sections: DoclingSectionResult[];
  readonly unreadablePages: number[];
  readonly totalPages: number;
} {
  const pageLines = new Map<number, string[]>();
  const pageImages = new Map<number, string>();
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

  const sections: Array<{ readonly heading: string; readonly lines: string[] }> = [];
  let currentSection: { readonly heading: string; readonly lines: string[] } | null = null;

  if (Array.isArray(jsonContent.texts)) {
    for (const rawItem of jsonContent.texts) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const item = rawItem as Record<string, unknown>;
      const text =
        typeof item.text === "string"
          ? item.text.trim()
          : typeof item.orig === "string"
            ? item.orig.trim()
            : "";
      if (!text) continue;
      const pageNo = readProvPageNo(item) ?? 1;
      pushPageLine(pageNo, text);

      const label = typeof item.label === "string" ? item.label.toLowerCase() : "";
      if (label === "section_header" || label === "title") {
        currentSection = { heading: text, lines: [text] };
        sections.push(currentSection);
      } else {
        if (!currentSection) {
          currentSection = { heading: "Document", lines: [] };
          sections.push(currentSection);
        }
        currentSection.lines.push(text);
      }
    }
  }

  if (Array.isArray(jsonContent.tables)) {
    for (const rawTable of jsonContent.tables) {
      if (!rawTable || typeof rawTable !== "object") continue;
      const table = rawTable as Record<string, unknown>;
      const lines = extractTableLines(table);
      if (lines.length === 0) continue;
      const pageNo = readProvPageNo(table) ?? 1;
      for (const line of lines) {
        pushPageLine(pageNo, line);
        if (!currentSection) {
          currentSection = { heading: "Document", lines: [] };
          sections.push(currentSection);
        }
        currentSection.lines.push(line);
      }
    }
  }

  if (Array.isArray(jsonContent.pictures)) {
    for (const rawPic of jsonContent.pictures) {
      if (!rawPic || typeof rawPic !== "object") continue;
      const pic = rawPic as Record<string, unknown>;
      const pageNo = readProvPageNo(pic);
      if (pageNo != null) {
        if (pageNo > maxPageNo) maxPageNo = pageNo;
        if (!pageLines.has(pageNo)) pageLines.set(pageNo, []);
        if (!pageImages.has(pageNo)) {
          const png = extractPngBase64FromImage(pic.image);
          if (png) pageImages.set(pageNo, png);
        }
      }
    }
  }

  const totalPages = Math.max(maxPageNo, pageLines.size);
  const pages: DoclingPageResult[] = [];
  const unreadablePages: number[] = [];

  for (let p = 1; p <= totalPages; p++) {
    const text = (pageLines.get(p) ?? []).join("\n").trim();
    const imagePngBase64 = pageImages.get(p);
    if (!text) {
      unreadablePages.push(p);
    } else {
      pages.push({ page: p, text, ...(imagePngBase64 ? { imagePngBase64 } : {}) });
    }
  }

  const nonEmptySections: DoclingSectionResult[] = sections
    .map((s) => ({ heading: s.heading, text: s.lines.join("\n").trim() }))
    .filter((s) => s.text.length > 0);

  return { pages, sections: nonEmptySections, unreadablePages, totalPages };
}

/** Exported for direct unit testing of Docling Serve v1 responses. */
export function parseDoclingConvertPayload(payload: unknown): {
  readonly pages: DoclingPageResult[];
  readonly sections?: readonly DoclingSectionResult[];
  readonly unreadablePages: number[];
  readonly totalPages: number;
  readonly parsedFrom: "json_content" | "pages" | "md_content";
} {
  const root = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const doc =
    root.document && typeof root.document === "object"
      ? (root.document as Record<string, unknown>)
      : root;

  if (
    doc.json_content &&
    typeof doc.json_content === "object" &&
    !Array.isArray(doc.json_content)
  ) {
    const parsed = parseDoclingJsonContent(doc.json_content as Record<string, unknown>);
    if (parsed.pages.length > 0 || parsed.totalPages > 0) {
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
            : i + 1;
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

  if (!mdContent.trim()) {
    return { pages: [], unreadablePages: [1], totalPages: 1, parsedFrom: "md_content" };
  }

  const rawChunks = mdContent.includes("\f") ? mdContent.split("\f") : [mdContent];
  const pages: DoclingPageResult[] = [];
  const unreadablePages: number[] = [];
  for (let i = 0; i < rawChunks.length; i++) {
    const chunk = rawChunks[i]!.trim();
    if (!chunk) unreadablePages.push(i + 1);
    else pages.push({ page: i + 1, text: chunk });
  }
  return { pages, unreadablePages, totalPages: rawChunks.length, parsedFrom: "md_content" };
}

export function convertViaDoclingEffect(input: {
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly contentType?: string | null;
  readonly doOcr?: boolean;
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
        const parsed = parseDoclingConvertPayload(json);
        return {
          ok: parsed.pages.length > 0,
          pages: parsed.pages,
          ...(parsed.sections && parsed.sections.length > 0 ? { sections: parsed.sections } : {}),
          unreadablePages: parsed.unreadablePages,
          totalPages: parsed.totalPages,
          parsedFrom: parsed.parsedFrom,
          ...(parsed.pages.length === 0 ? { error: "docling_no_text" } : {}),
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
