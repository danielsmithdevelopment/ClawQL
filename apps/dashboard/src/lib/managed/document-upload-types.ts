/**
 * Single shared list of document upload types supported by Agent Chat, Memory, and Documents (T16 / T44).
 *
 * Includes PDF (text, mixed, and scanned), Word (.docx), Excel (.xlsx), PowerPoint (.pptx),
 * scanned images (PNG, JPEG, TIFF via self-hosted Docling OCR), Markdown, and plain text.
 */

export type SupportedDocumentType = {
  readonly ext: string;
  readonly mimeTypes: readonly string[];
  readonly label: string;
};

/** Per-file upload cap: 50 MB (T44 Step 6). */
export const DOCUMENT_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;

export const SUPPORTED_DOCUMENT_UPLOAD_TYPES: readonly SupportedDocumentType[] = [
  { ext: ".pdf", mimeTypes: ["application/pdf"], label: "PDF" },
  {
    ext: ".docx",
    mimeTypes: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    label: "Word",
  },
  {
    ext: ".xlsx",
    mimeTypes: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    label: "Excel",
  },
  {
    ext: ".pptx",
    mimeTypes: ["application/vnd.openxmlformats-officedocument.presentationml.presentation"],
    label: "PowerPoint",
  },
  { ext: ".png", mimeTypes: ["image/png"], label: "Image (PNG)" },
  { ext: ".jpg", mimeTypes: ["image/jpeg"], label: "Image (JPEG)" },
  { ext: ".jpeg", mimeTypes: ["image/jpeg"], label: "Image (JPEG)" },
  { ext: ".tif", mimeTypes: ["image/tiff"], label: "Image (TIFF)" },
  { ext: ".tiff", mimeTypes: ["image/tiff"], label: "Image (TIFF)" },
  { ext: ".md", mimeTypes: ["text/markdown", "text/x-markdown"], label: "Markdown" },
  { ext: ".markdown", mimeTypes: ["text/markdown", "text/x-markdown"], label: "Markdown" },
  { ext: ".txt", mimeTypes: ["text/plain"], label: "Text" },
] as const;

export const IMAGE_DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".tif",
  ".tiff",
]);

export const OFFICE_DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  ".docx",
  ".xlsx",
  ".pptx",
]);

export const CONVERTER_CONTAINER_EXTENSIONS: ReadonlySet<string> = new Set([
  ".pdf",
  ".docx",
  ".xlsx",
  ".pptx",
  ".png",
  ".jpg",
  ".jpeg",
  ".tif",
  ".tiff",
]);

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

export const SUPPORTED_DOCUMENT_LABELS_TEXT =
  "PDF, Word, Excel, PowerPoint, PNG, JPEG, TIFF, Markdown, or text";

export function labelForDocumentExtension(ext: string): string {
  const clean = ext.trim().toLowerCase();
  const hit = SUPPORTED_DOCUMENT_UPLOAD_TYPES.find((entry) => entry.ext === clean);
  return hit?.label ?? (clean ? clean.replace(/^\./, "").toUpperCase() : "Document");
}

/** What a person sees when an upload is refused. Unknown codes are shown as they are. */
export function documentUploadRefusalMessage(code: string, maxBytes: number): string {
  if (code === "file_too_large") {
    return `This file is over the ${Math.round(maxBytes / (1024 * 1024))} MB limit. It was not saved.`;
  }
  if (code === "type_not_allowed") {
    return `This file type is not supported. Use ${SUPPORTED_DOCUMENT_LABELS_TEXT}. It was not saved.`;
  }
  if (code === "empty_file" || code === "empty_content") {
    return "This file is empty. It was not saved.";
  }
  return code;
}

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
