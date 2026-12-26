/**
 * Single shared list of document upload types supported by Agent Chat and Memory (T16 step 5).
 * T44 extends this list in one place.
 */

export type SupportedDocumentType = {
  readonly ext: string;
  readonly mimeTypes: readonly string[];
  readonly label: string;
};

export const SUPPORTED_DOCUMENT_UPLOAD_TYPES: readonly SupportedDocumentType[] = [
  { ext: ".pdf", mimeTypes: ["application/pdf"], label: "PDF" },
  { ext: ".md", mimeTypes: ["text/markdown", "text/x-markdown"], label: "Markdown" },
  { ext: ".markdown", mimeTypes: ["text/markdown", "text/x-markdown"], label: "Markdown" },
  { ext: ".txt", mimeTypes: ["text/plain"], label: "Text" },
] as const;

export const SUPPORTED_DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set(
  SUPPORTED_DOCUMENT_UPLOAD_TYPES.map((entry) => entry.ext)
);

export const SUPPORTED_DOCUMENT_MIME_TYPES: ReadonlySet<string> = new Set([
  ...SUPPORTED_DOCUMENT_UPLOAD_TYPES.flatMap((entry) => entry.mimeTypes),
  "application/octet-stream", // browsers often omit type; extension still gates
]);

export const SUPPORTED_DOCUMENT_ACCEPT_ATTR = SUPPORTED_DOCUMENT_UPLOAD_TYPES.map(
  (entry) => entry.ext
).join(",");

export const SUPPORTED_DOCUMENT_LABELS_TEXT = "PDF, Markdown, or text";

/** Content types that must never be rendered inline by browsers. */
const UNSAFE_INLINE_MIME_RE =
  /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml|application\/javascript|text\/javascript|text\/xml|application\/xml)$/i;

const UNSAFE_INLINE_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".xhtml",
  ".svg",
  ".xml",
  ".js",
  ".mjs",
]);

export function isUnsafeInlineDocument(input: {
  readonly ext?: string | null;
  readonly contentType?: string | null;
}): boolean {
  const ext = (input.ext ?? "").trim().toLowerCase();
  if (UNSAFE_INLINE_EXTENSIONS.has(ext)) return true;
  const mime = (input.contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return Boolean(mime && UNSAFE_INLINE_MIME_RE.test(mime));
}
