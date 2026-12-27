import { PDFDocument, StandardFonts } from "pdf-lib";
import { describe, expect, it, vi } from "vitest";

import {
  inspectPdfPageCountIsolated,
  PdfPageCountTimeoutError,
} from "@/lib/managed/live/pdf-page-count-worker";

describe("isolated worker_threads PDF page count inspector (T44 Item #2)", () => {
  it("counts pages accurately inside a bounded worker thread and ignores non-PDF bytes", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 1; i <= 5; i++) {
      doc.addPage([612, 792]).drawText(`Page ${i}`, { x: 48, y: 720, size: 12, font });
    }
    const bytes = new Uint8Array(await doc.save());

    const count = await inspectPdfPageCountIsolated(bytes);
    expect(count).toBe(5);

    const notPdf = await inspectPdfPageCountIsolated(Buffer.from("plain text not a pdf"));
    expect(notPdf).toBeNull();
  }, 15_000);

  it("terminates a hanging worker cleanly when timeoutMs is exceeded", async () => {
    const t0 = Date.now();
    await expect(
      inspectPdfPageCountIsolated(new Uint8Array([1, 2, 3]), {
        timeoutMs: 150,
        workerEvalScript: "setInterval(() => {}, 1000);",
      })
    ).rejects.toThrow(PdfPageCountTimeoutError);
    expect(Date.now() - t0).toBeLessThan(3_000);
  });

  it("logs a structured warning whenever a %PDF- file yields no page count (Item #1b)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const corruptPdf = Buffer.from("%PDF-1.7\nthis is truncated garbage with no xref");
      const count = await inspectPdfPageCountIsolated(corruptPdf);
      expect(count).toBeNull();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const logged = String(warnSpy.mock.calls[0]?.[0] ?? "");
      expect(logged).toContain("pdf_page_count_unavailable");
      expect(logged).toContain("10-page Docling page_range batching");
    } finally {
      warnSpy.mockRestore();
    }
  });
});
