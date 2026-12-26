/**
 * T44 — Self-hosted Docling Serve HTTP client (`DOCLING_BASE_URL`).
 *
 * All document OCR runs strictly on our own servers (or the customer's server in
 * Ontologiql Local). Never calls an external third-party reading service.
 */
import { Effect } from "effect";

export const SCAN_DERIVED_TEXT_NOTICE = "Read from a scan. Check the original.";

export type DoclingPageResult = {
  readonly page: number;
  readonly text: string;
  /** Optional base64 PNG page picture returned by Docling when `include_images=true`. */
  readonly imagePngBase64?: string;
};

export type DoclingConvertResult = {
  readonly ok: boolean;
  readonly pages: readonly DoclingPageResult[];
  readonly unreadablePages: readonly number[];
  readonly totalPages: number;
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

function parseDoclingResponsePages(payload: unknown): {
  readonly pages: DoclingPageResult[];
  readonly unreadablePages: number[];
  readonly totalPages: number;
} {
  const root = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const doc =
    root.document && typeof root.document === "object"
      ? (root.document as Record<string, unknown>)
      : root;

  const pages: DoclingPageResult[] = [];
  const unreadablePages: number[] = [];

  if (Array.isArray(doc.pages)) {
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
      const imageObj =
        entry?.image && typeof entry.image === "object"
          ? (entry.image as Record<string, unknown>)
          : null;
      const imagePngBase64 =
        typeof entry?.image_png_base64 === "string"
          ? entry.image_png_base64
          : typeof imageObj?.uri === "string" && imageObj.uri.startsWith("data:image/png;base64,")
            ? imageObj.uri.slice("data:image/png;base64,".length)
            : undefined;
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
    return { pages: [], unreadablePages: [1], totalPages: 1 };
  }

  const rawChunks = mdContent.includes("\f") ? mdContent.split("\f") : [mdContent];
  for (let i = 0; i < rawChunks.length; i++) {
    const chunk = rawChunks[i]!.trim();
    if (!chunk) unreadablePages.push(i + 1);
    else pages.push({ page: i + 1, text: chunk });
  }
  return { pages, unreadablePages, totalPages: rawChunks.length };
}

export function convertViaDoclingEffect(input: {
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly contentType?: string | null;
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

  const timeoutMs = input.timeoutMs ?? 60_000;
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
        form.append("do_ocr", "true");
        form.append("to_formats", "md");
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
        const parsed = parseDoclingResponsePages(json);
        return {
          ok: parsed.pages.length > 0,
          pages: parsed.pages,
          unreadablePages: parsed.unreadablePages,
          totalPages: parsed.totalPages,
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
