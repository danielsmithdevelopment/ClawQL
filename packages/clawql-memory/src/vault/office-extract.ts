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

function extractWordParagraphText(paraXml: string): string {
  const withBreaks = paraXml
    .replace(/<w:tab\b[^>]*\/?>/gi, "\t")
    .replace(/<w:(?:br|cr)\b[^>]*\/?>/gi, "\n");
  const pieces: string[] = [];
  const re = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(withBreaks)) !== null) {
    pieces.push(decodeXmlEntities(m[1] ?? ""));
  }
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

function extractDocxFromXml(docXml: string): {
  readonly sections: Array<{ readonly heading: string; readonly lines: string[] }>;
} {
  const normalizedXml = docXml.replace(/<w:tbl\b[\s\S]*?<\/w:tbl>/gi, (tableXml) => {
    const rows: string[] = [];
    const rowRe = /<w:tr\b[\s\S]*?<\/w:tr>/gi;
    let rm: RegExpExecArray | null;
    while ((rm = rowRe.exec(tableXml)) !== null) {
      const cells: string[] = [];
      const cellRe = /<w:tc\b[\s\S]*?<\/w:tc>/gi;
      let cm: RegExpExecArray | null;
      while ((cm = cellRe.exec(rm[0])) !== null) {
        const cellText = extractWordParagraphText(cm[0]).replace(/\s+/g, " ").trim();
        if (cellText) cells.push(cellText);
      }
      if (cells.length > 0) rows.push(cells.join(" | "));
    }
    return rows
      .map(
        (r) =>
          `<w:p><w:r><w:t>${r.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</w:t></w:r></w:p>`
      )
      .join("");
  });

  const sections: Array<{ readonly heading: string; readonly lines: string[] }> = [];
  let current: { readonly heading: string; readonly lines: string[] } | null = null;

  const paraRe = /<w:p\b[\s\S]*?<\/w:p>/gi;
  let m: RegExpExecArray | null;
  while ((m = paraRe.exec(normalizedXml)) !== null) {
    const pXml = m[0];
    const text = extractWordParagraphText(pXml);
    if (!text) continue;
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
  }
  return { sections };
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/gi;
  let m: RegExpExecArray | null;
  while ((m = siRe.exec(xml)) !== null) {
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
    const parts: string[] = [];
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(m[1] ?? "")) !== null) {
      parts.push(decodeXmlEntities(tm[1] ?? ""));
    }
    strings.push(parts.join(""));
  }
  return strings;
}

function extractSheetRows(
  sheetXml: string,
  sharedStrings: readonly string[],
  maxRowsRemaining: number
): {
  readonly rows: Array<{ readonly row: number; readonly text: string }>;
  readonly truncated: boolean;
} {
  const rows: Array<{ readonly row: number; readonly text: string }> = [];
  const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>/gi;
  let m: RegExpExecArray | null;
  let fallbackRow = 0;
  let truncated = false;

  while ((m = rowRe.exec(sheetXml)) !== null) {
    fallbackRow += 1;
    const rowAttrs = parseAttributes(m[1] ?? "");
    const rowNum = Number.parseInt(rowAttrs.r ?? "", 10) || fallbackRow;
    const cells: string[] = [];
    const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/gi;
    let cm: RegExpExecArray | null;
    while ((cm = cellRe.exec(m[2] ?? "")) !== null) {
      const attrs = parseAttributes(cm[1] ?? "");
      const body = cm[2] ?? "";
      const cellType = attrs.t ?? "";
      let value: string;
      if (cellType === "s") {
        const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(body);
        const idx = vm ? Number.parseInt(vm[1]!.trim(), 10) : -1;
        value = idx >= 0 && idx < sharedStrings.length ? (sharedStrings[idx] ?? "") : "";
      } else if (cellType === "inlineStr") {
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
        const parts: string[] = [];
        let tm: RegExpExecArray | null;
        while ((tm = tRe.exec(body)) !== null) parts.push(decodeXmlEntities(tm[1] ?? ""));
        value = parts.join("");
      } else if (cellType === "b") {
        const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(body);
        value = vm && vm[1]!.trim() === "1" ? "TRUE" : "FALSE";
      } else {
        const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(body);
        value = vm ? decodeXmlEntities(vm[1] ?? "") : "";
      }
      const cleaned = value.replace(/\s+/g, " ").trim();
      if (cleaned) cells.push(cleaned);
    }
    if (cells.length > 0) {
      if (rows.length >= maxRowsRemaining) {
        truncated = true;
        break;
      }
      rows.push({ row: rowNum, text: cells.join(" | ") });
    }
  }
  return { rows, truncated };
}

function extractSlideText(slideXml: string): string {
  const lines: string[] = [];
  const pRe = /<a:p\b[\s\S]*?<\/a:p>/gi;
  let pm: RegExpExecArray | null;
  while ((pm = pRe.exec(slideXml)) !== null) {
    const pieces: string[] = [];
    const tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/gi;
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(pm[0])) !== null) {
      pieces.push(decodeXmlEntities(tm[1] ?? ""));
    }
    const line = pieces.join("").replace(/\s+/g, " ").trim();
    if (line) lines.push(line);
  }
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
    const { sections } = extractDocxFromXml(docXml);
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
          assertSafeXml(decoder.decode(readZipEntryBytes(input.bytes, ssEntry, state, limits)))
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
      const extracted = extractSheetRows(sheetXml, sharedStrings, remaining);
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
    const text = extractSlideText(xml);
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
