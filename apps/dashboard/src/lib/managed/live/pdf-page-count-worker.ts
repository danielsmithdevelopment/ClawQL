/**
 * T44 Item #2 — Isolated `node:worker_threads` PDF page-count inspector.
 *
 * Opens untrusted PDFs inside a dedicated worker thread with strict V8 heap
 * `resourceLimits` (128 MB old-gen / 32 MB young-gen) and a hard 10-second
 * wall-clock timeout that forcefully terminates the worker (`worker.terminate()`),
 * so a malformed or hanging PDF never blocks or OOMs the Next.js console process.
 */
import { createRequire } from "node:module";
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
const { parentPort, workerData } = require("node:worker_threads");
(async () => {
  let pdf = null;
  try {
    const mod = await import(workerData.pdfjsUrl);
    const getDocument = mod.getDocument || (mod.default && mod.default.getDocument);
    if (typeof getDocument !== "function") {
      parentPort.postMessage({ ok: true, numPages: null });
      return;
    }
    pdf = await getDocument({
      data: new Uint8Array(workerData.bytes),
      useSystemFonts: true,
      isEvalSupported: false,
      disableFontFace: true,
    }).promise;
    const numPages = typeof pdf.numPages === "number" && pdf.numPages > 0 ? pdf.numPages : null;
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
  try {
    const req = createRequire(import.meta.url);
    const resolved = req.resolve("pdfjs-dist/legacy/build/pdf.mjs");
    return pathToFileURL(resolved).href;
  } catch {
    return null;
  }
}

export type InspectPdfPageCountOptions = {
  readonly timeoutMs?: number;
  readonly maxOldGenerationSizeMb?: number;
  readonly maxYoungGenerationSizeMb?: number;
  /** Test seam to exercise worker termination on slow/hanging PDFs. */
  readonly workerEvalScript?: string;
};

/**
 * Inspect PDF page count in an isolated worker thread with memory limits and
 * a hard timeout. Returns `null` if bytes are not a valid `%PDF-` document or
 * cannot be parsed; rejects with {@link PdfPageCountTimeoutError} on timeout.
 */
export async function inspectPdfPageCountIsolated(
  bytes: Uint8Array,
  options: InspectPdfPageCountOptions = {}
): Promise<number | null> {
  if (!options.workerEvalScript) {
    if (bytes.byteLength < 8) return null;
    const head = new TextDecoder("ascii").decode(bytes.subarray(0, 16));
    if (!head.includes("%PDF-")) return null;
  }

  const pdfjsUrl = options.workerEvalScript ? "" : resolvePdfjsModuleUrl();
  if (!options.workerEvalScript && !pdfjsUrl) return null;

  const timeoutMs = Math.max(10, options.timeoutMs ?? PDF_PAGE_COUNT_TIMEOUT_MS);
  const maxOld = options.maxOldGenerationSizeMb ?? PDF_PAGE_COUNT_MAX_OLD_GEN_MB;
  const maxYoung = options.maxYoungGenerationSizeMb ?? PDF_PAGE_COUNT_MAX_YOUNG_GEN_MB;

  // Copy bytes into a standalone ArrayBuffer so transferring never detaches the caller's buffer.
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
        } else {
          resolvePromise(null);
        }
      });
    });

    worker.once("error", () => {
      finish(() => {
        void worker.terminate().catch(() => undefined);
        resolvePromise(null);
      });
    });

    worker.once("exit", () => {
      finish(() => resolvePromise(null));
    });
  });
}
