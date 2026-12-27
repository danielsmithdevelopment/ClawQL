/**
 * T44 Item #2 / #1b / #1c — Isolated `node:worker_threads` PDF page-count inspector.
 *
 * Opens untrusted PDFs inside a dedicated worker thread with strict V8 heap
 * `resourceLimits` (128 MB old-gen / 32 MB young-gen) and a hard 10-second
 * wall-clock timeout that forcefully terminates the worker (`worker.terminate()`),
 * so a malformed or hanging PDF never blocks or OOMs the Next.js console process.
 *
 * Whenever a `%PDF-` input yields `null` (missing `pdfjs-dist`, worker failure, or
 * unreadable PDF header), emits a structured `console.warn` so failures are never silent.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

export const PDF_PAGE_COUNT_TIMEOUT_MS = 10_000;
export const PDF_PAGE_COUNT_MAX_OLD_GEN_MB = 128;
export const PDF_PAGE_COUNT_MAX_YOUNG_GEN_MB = 32;

export class PdfPageCountTimeoutError extends Error {
  readonly code = "pdf_page_count_timeout";
  constructor(timeoutMs: number) {
    super(`Inspecting PDF page count timed out after ${timeoutMs}ms.`);
    this.name = "PdfPageCountTimeoutError";
  }
}

const DEFAULT_WORKER_SCRIPT = `
const { createRequire } = require("node:module");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { parentPort, workerData } = require("node:worker_threads");
(async () => {
  let pdf = null;
  try {
    let pdfjsUrl = workerData.pdfjsUrl;
    if (!pdfjsUrl) {
      const req = createRequire(pathToFileURL(join(process.cwd(), "package.json")).href);
      pdfjsUrl = pathToFileURL(req.resolve("pdfjs-dist/legacy/build/pdf.mjs")).href;
    }
    const mod = await import(pdfjsUrl);
    const getDocument = mod.getDocument || (mod.default && mod.default.getDocument);
    if (typeof getDocument !== "function") {
      parentPort.postMessage({ ok: false, error: "pdfjs_getDocument_missing" });
      return;
    }
    pdf = await getDocument({
      data: new Uint8Array(workerData.bytes),
      useSystemFonts: true,
      isEvalSupported: false,
      disableFontFace: true,
    }).promise;
    const numPages = typeof pdf.numPages === "number" && pdf.numPages > 0 ? pdf.numPages : null;
    if (numPages === null) {
      parentPort.postMessage({ ok: false, error: "pdf_zero_pages" });
      return;
    }
    parentPort.postMessage({ ok: true, numPages });
  } catch (err) {
    parentPort.postMessage({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (pdf && typeof pdf.destroy === "function") {
      await pdf.destroy().catch(() => undefined);
    }
  }
})();
`;

function resolvePdfjsModuleUrl(): string | null {
  let dir = process.cwd();
  for (let depth = 0; depth < 8; depth += 1) {
    const candidates = [
      join(dir, "node_modules", "pdfjs-dist", "legacy", "build", "pdf.mjs"),
      join(dir, "apps", "dashboard", "node_modules", "pdfjs-dist", "legacy", "build", "pdf.mjs"),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        return pathToFileURL(candidate).href;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function hasPdfSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 8) return false;
  return new TextDecoder("ascii").decode(bytes.subarray(0, 16)).includes("%PDF-");
}

function warnMissingPdfPageCount(reason: string, byteLength: number): void {
  console.warn(
    JSON.stringify({
      level: "warn",
      component: "pdf-page-count-worker",
      event: "pdf_page_count_unavailable",
      reason,
      byteLength,
      fallback: "10-page Docling page_range batching until EOF",
    })
  );
}

export type InspectPdfPageCountOptions = {
  readonly timeoutMs?: number;
  readonly maxOldGenerationSizeMb?: number;
  readonly maxYoungGenerationSizeMb?: number;
  /** Test seam to exercise worker termination or worker failure paths. */
  readonly workerEvalScript?: string;
};

/**
 * Inspect PDF page count in an isolated worker thread with memory limits and
 * a hard timeout. Returns `null` (and logs a structured warning for `%PDF-` inputs)
 * if the count cannot be determined; rejects with {@link PdfPageCountTimeoutError}
 * on timeout.
 */
export async function inspectPdfPageCountIsolated(
  bytes: Uint8Array,
  options: InspectPdfPageCountOptions = {}
): Promise<number | null> {
  const isPdf = hasPdfSignature(bytes);
  if (!options.workerEvalScript && !isPdf) {
    return null;
  }

  const pdfjsUrl = options.workerEvalScript ? "" : (resolvePdfjsModuleUrl() ?? "");

  const timeoutMs = Math.max(10, options.timeoutMs ?? PDF_PAGE_COUNT_TIMEOUT_MS);
  const maxOld = options.maxOldGenerationSizeMb ?? PDF_PAGE_COUNT_MAX_OLD_GEN_MB;
  const maxYoung = options.maxYoungGenerationSizeMb ?? PDF_PAGE_COUNT_MAX_YOUNG_GEN_MB;

  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);

  return new Promise<number | null>((resolvePromise, rejectPromise) => {
    let settled = false;
    const worker = new Worker(options.workerEvalScript ?? DEFAULT_WORKER_SCRIPT, {
      eval: true,
      workerData: { bytes: copy, pdfjsUrl },
      transferList: [copy.buffer],
      resourceLimits: {
        maxOldGenerationSizeMb: maxOld,
        maxYoungGenerationSizeMb: maxYoung,
      },
    });

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const timer = setTimeout(() => {
      finish(() => {
        void worker.terminate().catch(() => undefined);
        if (isPdf) {
          warnMissingPdfPageCount(`timeout_after_${timeoutMs}ms`, bytes.byteLength);
        }
        rejectPromise(new PdfPageCountTimeoutError(timeoutMs));
      });
    }, timeoutMs);
    timer.unref?.();

    worker.once("message", (msg: unknown) => {
      finish(() => {
        void worker.terminate().catch(() => undefined);
        if (
          msg &&
          typeof msg === "object" &&
          (msg as { ok?: unknown }).ok === true &&
          typeof (msg as { numPages?: unknown }).numPages === "number"
        ) {
          resolvePromise((msg as { numPages: number }).numPages);
          return;
        }
        const reason =
          msg && typeof msg === "object" && typeof (msg as { error?: unknown }).error === "string"
            ? (msg as { error: string }).error
            : "worker_returned_no_count";
        if (isPdf) warnMissingPdfPageCount(reason, bytes.byteLength);
        resolvePromise(null);
      });
    });

    worker.once("error", (err) => {
      finish(() => {
        void worker.terminate().catch(() => undefined);
        if (isPdf) {
          warnMissingPdfPageCount(
            err instanceof Error ? err.message : String(err),
            bytes.byteLength
          );
        }
        resolvePromise(null);
      });
    });

    worker.once("exit", (code) => {
      finish(() => {
        if (isPdf) warnMissingPdfPageCount(`worker_exited_${code}`, bytes.byteLength);
        resolvePromise(null);
      });
    });
  });
}
