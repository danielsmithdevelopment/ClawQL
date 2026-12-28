/**
 * T44 — Hardened, zero-dependency OOXML extractor for `.docx`, `.xlsx`, and `.pptx`.
 *
 * Security invariants (files are untrusted):
 * - Enforces hard caps on archive size (50 MB default), unpacked total size,
 *   per-entry unpacked size, entry count, compression ratio (zip-bomb defense
 *   using Node `zlib.inflateRawSync(..., { maxOutputLength })`), and wall time.
 * - Rejects password-protected / encrypted Office files (OLE2 EncryptedPackage
 *   and encrypted ZIP entries) and corrupt/truncated archives cleanly.
 * - Rejects XML containing `<!DOCTYPE` or `<!ENTITY` (XXE / billion-laughs).
 * - Never executes macros (explicitly skips `vbaProject.bin` / `*.bin` / ActiveX).
 * - Never fetches external links or images (`TargetMode="External"` is ignored).
 * - Emits structured location markers (`<!-- heading: ... -->`,
 *   `<!-- sheet: ...; row: N -->`, `<!-- slide: N -->`) for T16/T44 source links.
 */
import { inflateRawSync } from "node:zlib";
import { Effect } from "effect";
import { formatLocationMarkedText } from "./page-markers.js";

export const DOCUMENT_MAX_FILE_BYTES_DEFAULT = 50 * 1024 * 1024;
export const OFFICE_MAX_UNPACKED_BYTES_DEFAULT = 100 * 1024 * 1024;
export const OFFICE_MAX_ENTRY_BYTES_DEFAULT = 20 * 1024 * 1024;
export const OFFICE_MAX_ENTRIES_DEFAULT = 2_000;
export const OFFICE_MAX_COMPRESSION_RATIO_DEFAULT = 100;
export const OFFICE_MAX_SLIDES_DEFAULT = 500;
export const OFFICE_MAX_ROWS_DEFAULT = 10_000;
export const OFFICE_TIMEOUT_MS_DEFAULT = 30_000;

export type OfficeErrorCode =
  "file_too_large" | "password_protected" | "zip_bomb" | "corrupt_file" | "unsafe_xml" | "timeout";

export class OfficeDocumentError extends Error {
  readonly code: OfficeErrorCode;
  constructor(code: OfficeErrorCode, message: string) {
    super(message);
    this.name = "OfficeDocumentError";
    this.code = code;
  }
}

export type OfficeExtractOptions = {
  readonly maxFileBytes?: number;
  readonly maxUnpackedBytes?: number;
  readonly maxEntryBytes?: number;
  readonly maxEntries?: number;
  readonly maxCompressionRatio?: number;
  readonly maxSlides?: number;
  readonly maxRows?: number;
  readonly timeoutMs?: number;
};

export type OfficeExtractResult = {
  readonly format: "docx" | "xlsx" | "pptx";
  readonly markedText: string;
  readonly unitCount: number;
  readonly totalUnits: number;
  readonly unitLabel: "sections" | "sheets" | "slides";
  readonly rowCount?: number;
  readonly truncated: boolean;
  readonly notice?: string;
  readonly macrosIgnored: boolean;
  readonly externalLinksIgnored: number;
};

type ZipEntryHeader = {
  readonly name: string;
  readonly compressionMethod: number;
  readonly generalPurposeFlag: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
};

const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;

function hasOle2Magic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < OLE2_MAGIC.length) return false;
  for (let i = 0; i < OLE2_MAGIC.length; i++) {
    if (bytes[i] !== OLE2_MAGIC[i]) return false;
  }
  return true;
}

function readU16LE(buf: Uint8Array, offset: number): number {
  return (buf[offset]! | (buf[offset + 1]! << 8)) >>> 0;
}

function readU32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset]! |
      (buf[offset + 1]! << 8) |
      (buf[offset + 2]! << 16) |
      (buf[offset + 3]! << 24)) >>>
    0
  );
}

function isMacroOrUnsafeBinaryEntry(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.endsWith(".bin") ||
    lower.includes("vbaproject") ||
    lower.includes("vbadata") ||
    lower.includes("/activex/") ||
    lower.includes("/embeddings/") ||
    lower.startsWith("activex/") ||
    lower.startsWith("embeddings/")
  );
}

function parseZipCentralDirectory(
  bytes: Uint8Array,
  limits: {
    readonly maxEntries: number;
    readonly maxUnpackedBytes: number;
    readonly maxEntryBytes: number;
    readonly maxCompressionRatio: number;
  }
): { readonly entries: Map<string, ZipEntryHeader>; readonly macrosIgnored: boolean } {
  if (hasOle2Magic(bytes)) {
    throw new OfficeDocumentError(
      "password_protected",
      "This Office file is password-protected or uses an encrypted legacy container and could not be read."
    );
  }
  if (bytes.byteLength < 22) {
    throw new OfficeDocumentError(
      "corrupt_file",
      "This Office file is damaged and could not be read."
    );
  }

  const minPos = Math.max(0, bytes.byteLength - 65557);
  let eocdOffset = -1;
  for (let i = bytes.byteLength - 22; i >= minPos; i--) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new OfficeDocumentError(
      "corrupt_file",
      "This Office file is damaged and could not be read."
    );
  }

  const totalEntries = readU16LE(bytes, eocdOffset + 10);
  const cdSize = readU32LE(bytes, eocdOffset + 12);
  const cdOffset = readU32LE(bytes, eocdOffset + 16);

  if (totalEntries > limits.maxEntries) {
    throw new OfficeDocumentError(
      "zip_bomb",
      `This archive contains too many entries (${totalEntries}; limit ${limits.maxEntries}).`
    );
  }
  if (cdOffset + cdSize > eocdOffset || cdOffset > bytes.byteLength) {
    throw new OfficeDocumentError(
      "corrupt_file",
      "This Office file has a damaged archive directory."
    );
  }

  const entries = new Map<string, ZipEntryHeader>();
  let pos = cdOffset;
  let declaredUnpackedTotal = 0;
  let macrosIgnored = false;
  const decoder = new TextDecoder("utf-8", { fatal: false });

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > bytes.byteLength || readU32LE(bytes, pos) !== 0x02014b50) {
      throw new OfficeDocumentError(
        "corrupt_file",
        "This Office file has a damaged archive entry."
      );
    }
    const generalPurposeFlag = readU16LE(bytes, pos + 8);
    const compressionMethod = readU16LE(bytes, pos + 10);
    const compressedSize = readU32LE(bytes, pos + 20);
    const uncompressedSize = readU32LE(bytes, pos + 24);
    const nameLen = readU16LE(bytes, pos + 28);
    const extraLen = readU16LE(bytes, pos + 30);
    const commentLen = readU16LE(bytes, pos + 32);
    const localHeaderOffset = readU32LE(bytes, pos + 42);
    const nextPos = pos + 46 + nameLen + extraLen + commentLen;
    if (nextPos > bytes.byteLength) {
      throw new OfficeDocumentError("corrupt_file", "This Office file is truncated.");
    }

    if ((generalPurposeFlag & 0x01) !== 0) {
      throw new OfficeDocumentError(
        "password_protected",
        "This Office file is password-protected and could not be read."
      );
    }

    const rawName = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    const normalizedName = rawName.replace(/\\/g, "/").replace(/^\/+/, "");
    pos = nextPos;

    if (normalizedName.includes("..")) {
      throw new OfficeDocumentError(
        "corrupt_file",
        "This Office file contains an unsafe entry path."
      );
    }

    if (isMacroOrUnsafeBinaryEntry(normalizedName)) {
      macrosIgnored = true;
      continue;
    }

    if (uncompressedSize > limits.maxEntryBytes) {
      throw new OfficeDocumentError(
        "zip_bomb",
        "This file expands beyond the safe unpacked entry size limit."
      );
    }
    declaredUnpackedTotal += uncompressedSize;
    if (declaredUnpackedTotal > limits.maxUnpackedBytes) {
      throw new OfficeDocumentError(
        "zip_bomb",
        "This file expands beyond the safe unpacked total size limit."
      );
    }
    if (
      uncompressedSize > 64 * 1024 &&
      compressedSize > 0 &&
      uncompressedSize / compressedSize > limits.maxCompressionRatio
    ) {
      throw new OfficeDocumentError(
        "zip_bomb",
        "This file exceeds the safe archive compression ratio limit."
      );
    }

    entries.set(normalizedName, {
      name: normalizedName,
      compressionMethod,
      generalPurposeFlag,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  return { entries, macrosIgnored };
}

function readZipEntryBytes(
  archive: Uint8Array,
  entry: ZipEntryHeader,
  state: { unpackedBytesRead: number },
  limits: {
    readonly maxUnpackedBytes: number;
    readonly maxEntryBytes: number;
    readonly maxCompressionRatio: number;
  }
): Uint8Array {
  const lh = entry.localHeaderOffset;
  if (lh + 30 > archive.byteLength || readU32LE(archive, lh) !== 0x04034b50) {
    throw new OfficeDocumentError("corrupt_file", "This Office file has a damaged entry header.");
  }
  const nameLen = readU16LE(archive, lh + 26);
  const extraLen = readU16LE(archive, lh + 28);
  const dataStart = lh + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > archive.byteLength) {
    throw new OfficeDocumentError("corrupt_file", "This Office file is truncated.");
  }

  const remainingBudget = Math.min(
    limits.maxEntryBytes,
    Math.max(0, limits.maxUnpackedBytes - state.unpackedBytesRead)
  );
  const slice = archive.subarray(dataStart, dataEnd);

  let out: Uint8Array;
  if (entry.compressionMethod === 0) {
    if (slice.byteLength > remainingBudget) {
      throw new OfficeDocumentError(
        "zip_bomb",
        "This file expands beyond the safe unpacked size limit."
      );
    }
    out = slice;
  } else if (entry.compressionMethod === 8) {
    try {
      const inflated = inflateRawSync(slice, { maxOutputLength: remainingBudget + 1 });
      if (inflated.byteLength > remainingBudget) {
        throw new OfficeDocumentError(
          "zip_bomb",
          "This file expands beyond the safe unpacked size limit."
        );
      }
      out = inflated;
    } catch (err) {
      if (err instanceof OfficeDocumentError) throw err;
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      const msg = err instanceof Error ? err.message : String(err);
      if (code === "ERR_BUFFER_TOO_LARGE" || /maxOutputLength|buffer length/i.test(msg)) {
        throw new OfficeDocumentError(
          "zip_bomb",
          "This file expands beyond the safe unpacked size limit."
        );
      }
      throw new OfficeDocumentError(
        "corrupt_file",
        "This Office file is damaged and could not be decompressed."
      );
    }
  } else {
    throw new OfficeDocumentError(
      "corrupt_file",
      `Unsupported archive compression method (${entry.compressionMethod}).`
    );
  }

  state.unpackedBytesRead += out.byteLength;
  if (state.unpackedBytesRead > limits.maxUnpackedBytes) {
    throw new OfficeDocumentError(
      "zip_bomb",
      "This file expands beyond the safe unpacked total size limit."
    );
  }
  if (
    out.byteLength > 64 * 1024 &&
    slice.byteLength > 0 &&
    out.byteLength / slice.byteLength > limits.maxCompressionRatio
  ) {
    throw new OfficeDocumentError(
      "zip_bomb",
      "This file exceeds the safe archive compression ratio limit."
    );
  }

  return out;
}

function assertSafeXml(xml: string): string {
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw new OfficeDocumentError(
      "unsafe_xml",
      "This file contains disallowed XML entity declarations and was rejected."
    );
  }
  return xml;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function countExternalRelationships(
  archive: Uint8Array,
  entries: Map<string, ZipEntryHeader>,
  state: { unpackedBytesRead: number },
  limits: {
    readonly maxUnpackedBytes: number;
    readonly maxEntryBytes: number;
    readonly maxCompressionRatio: number;
  }
): number {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let count = 0;
  for (const [name, header] of entries) {
    if (!name.toLowerCase().endsWith(".rels")) continue;
    const xml = assertSafeXml(decoder.decode(readZipEntryBytes(archive, header, state, limits)));
    const matches = xml.match(/TargetMode\s*=\s*["']External["']/gi);
    if (matches) count += matches.length;
  }
  return count;
}

function parseAttributes(tagAttrs: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tagAttrs)) !== null) {
    const key = m[1]!;
    out[key] = decodeXmlEntities(m[2] ?? m[3] ?? "");
  }
  return out;
}

function parseRelsMap(
  xml: string
): Map<string, { readonly target: string; readonly external: boolean }> {
  const map = new Map<string, { readonly target: string; readonly external: boolean }>();
  const re = /<Relationship\b([^>]*)\/?>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const attrs = parseAttributes(m[1] ?? "");
    const id = attrs.Id;
    const target = attrs.Target;
    if (!id || !target) continue;
    const external = (attrs.TargetMode ?? "").toLowerCase() === "external";
    map.set(id, { target, external });
  }
  return map;
}

function resolveZipRelativePath(baseDir: string, target: string): string {
  const cleaned = target.replace(/\\/g, "/");
  if (cleaned.startsWith("/")) return cleaned.replace(/^\/+/, "");
  const parts = `${baseDir}/${cleaned}`.split("/").filter((p) => p && p !== ".");
  const resolved: string[] = [];
  for (const part of parts) {
    if (part === "..") resolved.pop();
    else resolved.push(part);
  }
  return resolved.join("/");
}

/**
 * Lower-case A–Z only. `String.prototype.toLowerCase()` can change the length
 * (Turkish "İ" becomes two UTF-16 units), so offsets found in its result do not
 * point at the same place in the original XML.
 */
function asciiLowerCase(text: string): string {
  return text.replace(/[A-Z]+/g, (run) => run.toLowerCase());
}

/**
 * Linear-time XML element block scanner (`<tag ...>...</tag>`).
 * Avoids quadratic regex backtracking when untrusted XML contains thousands of
 * unclosed opening tags with no matching closing tag.
 */
function forEachXmlElementBlock(
  xml: string,
  tagName: string,
  visit: (openAttrs: string, innerXml: string, fullXml: string) => boolean | void,
  checkDeadline?: () => void
): void {
  const lower = asciiLowerCase(xml);
  const openToken = `<${tagName.toLowerCase()}`;
  const closeToken = `</${tagName.toLowerCase()}>`;
  const openLen = openToken.length;
  const closeLen = closeToken.length;
  let pos = 0;
  let iter = 0;
  while (pos < xml.length) {
    if (checkDeadline && (iter++ & 0xff) === 0) checkDeadline();
    const start = lower.indexOf(openToken, pos);
    if (start < 0) break;
    const afterName = lower[start + openLen];
    if (
      afterName !== undefined &&
      afterName !== ">" &&
      afterName !== "/" &&
      afterName !== " " &&
      afterName !== "\t" &&
      afterName !== "\r" &&
      afterName !== "\n"
    ) {
      pos = start + openLen;
      continue;
    }
    const openEnd = xml.indexOf(">", start + openLen);
    if (openEnd < 0) break;
    if (xml[openEnd - 1] === "/") {
      pos = openEnd + 1;
      continue;
    }
    const closeIdx = lower.indexOf(closeToken, openEnd + 1);
    if (closeIdx < 0) {
      // No closing tag anywhere in the remainder — stop immediately in O(1) instead of O(n^2).
      break;
    }
    const fullEnd = closeIdx + closeLen;
    const openAttrs = xml.slice(start + openLen, openEnd);
    const innerXml = xml.slice(openEnd + 1, closeIdx);
    const fullXml = xml.slice(start, fullEnd);
    const keepGoing = visit(openAttrs, innerXml, fullXml);
    pos = fullEnd;
    if (keepGoing === false) break;
  }
}

function replaceXmlElementBlocks(
  xml: string,
  tagName: string,
  replacer: (fullXml: string) => string,
  checkDeadline?: () => void
): string {
  const lower = asciiLowerCase(xml);
  const openToken = `<${tagName.toLowerCase()}`;
  const closeToken = `</${tagName.toLowerCase()}>`;
  const openLen = openToken.length;
  const closeLen = closeToken.length;
  const chunks: string[] = [];
  let cursor = 0;
  let pos = 0;
  let iter = 0;
  while (pos < xml.length) {
    if (checkDeadline && (iter++ & 0xff) === 0) checkDeadline();
    const start = lower.indexOf(openToken, pos);
    if (start < 0) break;
    const afterName = lower[start + openLen];
    if (
      afterName !== undefined &&
      afterName !== ">" &&
      afterName !== "/" &&
      afterName !== " " &&
      afterName !== "\t" &&
      afterName !== "\r" &&
      afterName !== "\n"
    ) {
      pos = start + openLen;
      continue;
    }
    const openEnd = xml.indexOf(">", start + openLen);
    if (openEnd < 0) break;
    if (xml[openEnd - 1] === "/") {
      pos = openEnd + 1;
      continue;
    }
    const closeIdx = lower.indexOf(closeToken, openEnd + 1);
    if (closeIdx < 0) break;
    const fullEnd = closeIdx + closeLen;
    chunks.push(xml.slice(cursor, start));
    chunks.push(replacer(xml.slice(start, fullEnd)));
    cursor = fullEnd;
    pos = fullEnd;
  }
  if (cursor === 0) return xml;
  chunks.push(xml.slice(cursor));
  return chunks.join("");
}

function extractWordParagraphText(paraXml: string): string {
  const withBreaks = paraXml
    .replace(/<w:tab\b[^>]*\/?>/gi, "\t")
    .replace(/<w:(?:br|cr)\b[^>]*\/?>/gi, "\n");
  const pieces: string[] = [];
  forEachXmlElementBlock(withBreaks, "w:t", (_attrs, inner) => {
    pieces.push(decodeXmlEntities(inner));
  });
  return pieces
    .join("")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function isWordHeadingParagraph(paraXml: string): boolean {
  const styleMatch = /<w:pStyle\b[^>]*w:val\s*=\s*["']([^"']+)["']/i.exec(paraXml);
  if (styleMatch) {
    const style = styleMatch[1]!.trim();
    if (/^(?:Heading\s*\d+|Title|Subtitle|TOC\s*Heading)$/i.test(style)) {
      return true;
    }
  }
  if (/<w:outlineLvl\b[^>]*w:val\s*=\s*["']([0-5])["']/i.test(paraXml)) {
    return true;
  }
  return false;
}

function extractDocxFromXml(
  docXml: string,
  checkDeadline?: () => void
): {
  readonly sections: Array<{ readonly heading: string; readonly lines: string[] }>;
} {
  const normalizedXml = replaceXmlElementBlocks(
    docXml,
    "w:tbl",
    (tableXml) => {
      const rows: string[] = [];
      forEachXmlElementBlock(
        tableXml,
        "w:tr",
        (_trAttrs, _trInner, trFull) => {
          const cells: string[] = [];
          forEachXmlElementBlock(trFull, "w:tc", (_tcAttrs, _tcInner, tcFull) => {
            const cellText = extractWordParagraphText(tcFull).replace(/\s+/g, " ").trim();
            if (cellText) cells.push(cellText);
          });
          if (cells.length > 0) rows.push(cells.join(" | "));
        },
        checkDeadline
      );
      return rows
        .map(
          (r) =>
            `<w:p><w:r><w:t>${r.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</w:t></w:r></w:p>`
        )
        .join("");
    },
    checkDeadline
  );

  const sections: Array<{ readonly heading: string; readonly lines: string[] }> = [];
  let current: { readonly heading: string; readonly lines: string[] } | null = null;

  forEachXmlElementBlock(
    normalizedXml,
    "w:p",
    (_attrs, _inner, pXml) => {
      const text = extractWordParagraphText(pXml);
      if (!text) return;
      if (isWordHeadingParagraph(pXml)) {
        current = { heading: text, lines: [text] };
        sections.push(current);
      } else {
        if (!current) {
          current = { heading: "Document", lines: [] };
          sections.push(current);
        }
        current.lines.push(text);
      }
    },
    checkDeadline
  );
  return { sections };
}

function parseSharedStrings(xml: string, checkDeadline?: () => void): string[] {
  const strings: string[] = [];
  forEachXmlElementBlock(
    xml,
    "si",
    (_attrs, inner) => {
      const parts: string[] = [];
      forEachXmlElementBlock(inner, "t", (_tAttrs, tInner) => {
        parts.push(decodeXmlEntities(tInner));
      });
      strings.push(parts.join(""));
    },
    checkDeadline
  );
  return strings;
}

function extractSheetRows(
  sheetXml: string,
  sharedStrings: readonly string[],
  maxRowsRemaining: number,
  checkDeadline?: () => void
): {
  readonly rows: Array<{ readonly row: number; readonly text: string }>;
  readonly truncated: boolean;
} {
  const rows: Array<{ readonly row: number; readonly text: string }> = [];
  let fallbackRow = 0;
  let truncated = false;

  forEachXmlElementBlock(
    sheetXml,
    "row",
    (openAttrs, innerXml) => {
      fallbackRow += 1;
      const rowAttrs = parseAttributes(openAttrs);
      const rowNum = Number.parseInt(rowAttrs.r ?? "", 10) || fallbackRow;
      const cells: string[] = [];
      forEachXmlElementBlock(innerXml, "c", (cAttrsRaw, body) => {
        const attrs = parseAttributes(cAttrsRaw);
        const cellType = attrs.t ?? "";
        let value = "";
        if (cellType === "s") {
          forEachXmlElementBlock(body, "v", (_vA, vInner) => {
            const idx = Number.parseInt(vInner.trim(), 10);
            value = idx >= 0 && idx < sharedStrings.length ? (sharedStrings[idx] ?? "") : "";
            return false;
          });
        } else if (cellType === "inlineStr") {
          const parts: string[] = [];
          forEachXmlElementBlock(body, "t", (_tA, tInner) => {
            parts.push(decodeXmlEntities(tInner));
          });
          value = parts.join("");
        } else if (cellType === "b") {
          forEachXmlElementBlock(body, "v", (_vA, vInner) => {
            value = vInner.trim() === "1" ? "TRUE" : "FALSE";
            return false;
          });
        } else {
          forEachXmlElementBlock(body, "v", (_vA, vInner) => {
            value = decodeXmlEntities(vInner);
            return false;
          });
        }
        const cleaned = value.replace(/\s+/g, " ").trim();
        if (cleaned) cells.push(cleaned);
      });
      if (cells.length > 0) {
        if (rows.length >= maxRowsRemaining) {
          truncated = true;
          return false;
        }
        rows.push({ row: rowNum, text: cells.join(" | ") });
      }
      return true;
    },
    checkDeadline
  );
  return { rows, truncated };
}

function extractSlideText(slideXml: string, checkDeadline?: () => void): string {
  const lines: string[] = [];
  forEachXmlElementBlock(
    slideXml,
    "a:p",
    (_attrs, _inner, pXml) => {
      const pieces: string[] = [];
      forEachXmlElementBlock(pXml, "a:t", (_tAttrs, tInner) => {
        pieces.push(decodeXmlEntities(tInner));
      });
      const line = pieces.join("").replace(/\s+/g, " ").trim();
      if (line) lines.push(line);
    },
    checkDeadline
  );
  return lines.join("\n").trim();
}

export function extractOfficeDocumentSync(input: {
  readonly ext: ".docx" | ".xlsx" | ".pptx";
  readonly bytes: Uint8Array;
  readonly options?: OfficeExtractOptions;
}): OfficeExtractResult {
  const opts = input.options ?? {};
  const maxFileBytes = opts.maxFileBytes ?? DOCUMENT_MAX_FILE_BYTES_DEFAULT;
  const limits = {
    maxUnpackedBytes: opts.maxUnpackedBytes ?? OFFICE_MAX_UNPACKED_BYTES_DEFAULT,
    maxEntryBytes: opts.maxEntryBytes ?? OFFICE_MAX_ENTRY_BYTES_DEFAULT,
    maxEntries: opts.maxEntries ?? OFFICE_MAX_ENTRIES_DEFAULT,
    maxCompressionRatio: opts.maxCompressionRatio ?? OFFICE_MAX_COMPRESSION_RATIO_DEFAULT,
  };
  const maxSlides = opts.maxSlides ?? OFFICE_MAX_SLIDES_DEFAULT;
  const maxRows = opts.maxRows ?? OFFICE_MAX_ROWS_DEFAULT;
  const deadline = Date.now() + (opts.timeoutMs ?? OFFICE_TIMEOUT_MS_DEFAULT);

  if (input.bytes.byteLength > maxFileBytes) {
    throw new OfficeDocumentError(
      "file_too_large",
      `This file exceeds the ${Math.round(maxFileBytes / (1024 * 1024))} MB limit.`
    );
  }

  const { entries, macrosIgnored } = parseZipCentralDirectory(input.bytes, limits);
  const state = { unpackedBytesRead: 0 };
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const externalLinksIgnored = countExternalRelationships(input.bytes, entries, state, limits);

  const checkDeadline = () => {
    if (Date.now() > deadline) {
      throw new OfficeDocumentError("timeout", "Reading this Office file timed out.");
    }
  };

  if (input.ext === ".docx") {
    const docEntry = entries.get("word/document.xml");
    if (!docEntry) {
      throw new OfficeDocumentError(
        "corrupt_file",
        "This Word document is damaged (missing word/document.xml)."
      );
    }
    checkDeadline();
    const docXml = assertSafeXml(
      decoder.decode(readZipEntryBytes(input.bytes, docEntry, state, limits))
    );
    const { sections } = extractDocxFromXml(docXml, checkDeadline);
    const nonEmpty = sections.filter((s) => s.lines.join("\n").trim().length > 0);
    const markedText = formatLocationMarkedText(
      nonEmpty.map((s) => ({
        kind: "heading" as const,
        heading: s.heading,
        text: s.lines.join("\n"),
      }))
    );
    return {
      format: "docx",
      markedText,
      unitCount: nonEmpty.length,
      totalUnits: nonEmpty.length,
      unitLabel: "sections",
      truncated: false,
      macrosIgnored,
      externalLinksIgnored,
    };
  }

  if (input.ext === ".xlsx") {
    const wbEntry = entries.get("xl/workbook.xml");
    if (!wbEntry) {
      throw new OfficeDocumentError(
        "corrupt_file",
        "This Excel workbook is damaged (missing xl/workbook.xml)."
      );
    }
    const wbXml = assertSafeXml(
      decoder.decode(readZipEntryBytes(input.bytes, wbEntry, state, limits))
    );
    const relsEntry = entries.get("xl/_rels/workbook.xml.rels");
    const relsMap = relsEntry
      ? parseRelsMap(
          assertSafeXml(decoder.decode(readZipEntryBytes(input.bytes, relsEntry, state, limits)))
        )
      : new Map<string, { readonly target: string; readonly external: boolean }>();

    const ssEntry = entries.get("xl/sharedStrings.xml");
    const sharedStrings = ssEntry
      ? parseSharedStrings(
          assertSafeXml(decoder.decode(readZipEntryBytes(input.bytes, ssEntry, state, limits))),
          checkDeadline
        )
      : [];

    const sheetSpecs: Array<{ readonly name: string; readonly path: string }> = [];
    const sheetRe = /<sheet\b([^>]*)\/?>/gi;
    let sm: RegExpExecArray | null;
    while ((sm = sheetRe.exec(wbXml)) !== null) {
      const attrs = parseAttributes(sm[1] ?? "");
      const name = attrs.name?.trim() || `Sheet${sheetSpecs.length + 1}`;
      const rid = attrs["r:id"] ?? attrs.id ?? "";
      const rel = rid ? relsMap.get(rid) : undefined;
      if (rel && !rel.external) {
        sheetSpecs.push({ name, path: resolveZipRelativePath("xl", rel.target) });
      } else {
        sheetSpecs.push({
          name,
          path: `xl/worksheets/sheet${sheetSpecs.length + 1}.xml`,
        });
      }
    }

    const rowSections: Array<{
      readonly kind: "sheet_row";
      readonly sheet: string;
      readonly row: number;
      readonly text: string;
    }> = [];
    let truncated = false;
    let sheetsRead = 0;

    for (const spec of sheetSpecs) {
      checkDeadline();
      const entry = entries.get(spec.path);
      if (!entry) continue;
      sheetsRead += 1;
      const sheetXml = assertSafeXml(
        decoder.decode(readZipEntryBytes(input.bytes, entry, state, limits))
      );
      const remaining = Math.max(0, maxRows - rowSections.length);
      if (remaining === 0) {
        truncated = true;
        break;
      }
      const extracted = extractSheetRows(sheetXml, sharedStrings, remaining, checkDeadline);
      for (const r of extracted.rows) {
        rowSections.push({
          kind: "sheet_row",
          sheet: spec.name,
          row: r.row,
          text: r.text,
        });
      }
      if (extracted.truncated) {
        truncated = true;
        break;
      }
    }

    return {
      format: "xlsx",
      markedText: formatLocationMarkedText(rowSections),
      unitCount: sheetsRead,
      totalUnits: sheetSpecs.length || sheetsRead,
      unitLabel: "sheets",
      rowCount: rowSections.length,
      truncated,
      ...(truncated ? { notice: `Read ${rowSections.length} rows (row limit reached).` } : {}),
      macrosIgnored,
      externalLinksIgnored,
    };
  }

  const slidePaths: string[] = [];
  const presEntry = entries.get("ppt/presentation.xml");
  const presRelsEntry = entries.get("ppt/_rels/presentation.xml.rels");
  if (presEntry && presRelsEntry) {
    const presXml = assertSafeXml(
      decoder.decode(readZipEntryBytes(input.bytes, presEntry, state, limits))
    );
    const relsMap = parseRelsMap(
      assertSafeXml(decoder.decode(readZipEntryBytes(input.bytes, presRelsEntry, state, limits)))
    );
    const sldRe = /<p:sldId\b([^>]*)\/?>/gi;
    let sm: RegExpExecArray | null;
    while ((sm = sldRe.exec(presXml)) !== null) {
      const attrs = parseAttributes(sm[1] ?? "");
      const rid = attrs["r:id"] ?? attrs.id ?? "";
      const rel = rid ? relsMap.get(rid) : undefined;
      if (rel && !rel.external) {
        slidePaths.push(resolveZipRelativePath("ppt", rel.target));
      }
    }
  }
  if (slidePaths.length === 0) {
    const discovered = [...entries.keys()]
      .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
      .sort((a, b) => {
        const na = Number.parseInt(a.match(/slide(\d+)/i)?.[1] ?? "0", 10);
        const nb = Number.parseInt(b.match(/slide(\d+)/i)?.[1] ?? "0", 10);
        return na - nb;
      });
    slidePaths.push(...discovered);
  }
  if (slidePaths.length === 0) {
    throw new OfficeDocumentError(
      "corrupt_file",
      "This PowerPoint presentation is damaged (no slides found)."
    );
  }

  const totalSlides = slidePaths.length;
  const takeCount = Math.min(totalSlides, maxSlides);
  const slideSections: Array<{
    readonly kind: "slide";
    readonly slide: number;
    readonly text: string;
  }> = [];

  for (let i = 0; i < takeCount; i++) {
    checkDeadline();
    const entry = entries.get(slidePaths[i]!);
    if (!entry) continue;
    const xml = assertSafeXml(decoder.decode(readZipEntryBytes(input.bytes, entry, state, limits)));
    const text = extractSlideText(xml, checkDeadline);
    if (text) {
      slideSections.push({ kind: "slide", slide: i + 1, text });
    }
  }

  const truncated = totalSlides > maxSlides;
  return {
    format: "pptx",
    markedText: formatLocationMarkedText(slideSections),
    unitCount: takeCount,
    totalUnits: totalSlides,
    unitLabel: "slides",
    truncated,
    ...(truncated
      ? { notice: `Read slides 1–${takeCount} of ${totalSlides} (slide limit reached).` }
      : {}),
    macrosIgnored,
    externalLinksIgnored,
  };
}

/** Effect-primary OOXML extraction wrapper. */
export function extractOfficeDocumentEffect(input: {
  readonly ext: ".docx" | ".xlsx" | ".pptx";
  readonly bytes: Uint8Array;
  readonly options?: OfficeExtractOptions;
}): Effect.Effect<OfficeExtractResult, OfficeDocumentError> {
  return Effect.try({
    try: () => extractOfficeDocumentSync(input),
    catch: (cause) =>
      cause instanceof OfficeDocumentError
        ? cause
        : new OfficeDocumentError(
            "corrupt_file",
            cause instanceof Error ? cause.message : String(cause)
          ),
  });
}
