"use client";

import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { findPassageMatchIndices } from "@/lib/managed/pdf-passage-highlight";

type HighlightBox = {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
};

type PdfJsModule = typeof import("pdfjs-dist");

const PDFJS_MODULE_URL = "/pdf.min.mjs";
const PDFJS_WORKER_URL = "/pdf.worker.min.mjs";

async function loadSameOriginPdfJs(): Promise<PdfJsModule> {
  const mod = (await import(/* webpackIgnore: true */ PDFJS_MODULE_URL)) as PdfJsModule;
  mod.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
  return mod;
}

type PdfSourceViewerProps = {
  readonly notePath: string;
  readonly initialPage?: number | null;
  readonly passage?: string | null;
  readonly filename?: string | null;
};

export function PdfSourceViewer({
  notePath,
  initialPage,
  passage,
  filename,
}: PdfSourceViewerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const defaultPage = initialPage && initialPage >= 1 ? Math.floor(initialPage) : 1;
  const [pageOverride, setPageOverride] = useState<{
    readonly notePath: string;
    readonly page: number;
  } | null>(null);
  const pageNum =
    pageOverride && pageOverride.notePath === notePath ? pageOverride.page : defaultPage;
  const [numPages, setNumPages] = useState<number>(0);
  const [highlights, setHighlights] = useState<readonly HighlightBox[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [viewerError, setViewerError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let destroyPdf: (() => Promise<void>) | null = null;

    const renderPage = async () => {
      setLoading(true);
      setViewerError(null);
      setHighlights([]);
      try {
        const pdfjs = await loadSameOriginPdfJs();
        const url = `/api/managed/documents/original?notePath=${encodeURIComponent(notePath)}`;
        const response = await fetch(url, { credentials: "same-origin" });
        if (!response.ok) {
          throw new Error("Could not load the source PDF.");
        }
        const rawBytes = new Uint8Array(await response.arrayBuffer());
        const loadingTask = pdfjs.getDocument({
          data: rawBytes,
          isEvalSupported: false,
          useWorkerFetch: false,
        });
        const pdf = await loadingTask.promise;
        destroyPdf = () => pdf.destroy();
        if (cancelled) return;

        setNumPages(pdf.numPages);
        const targetPage = Math.max(1, Math.min(pageNum, pdf.numPages));
        if (targetPage !== pageNum) {
          setPageOverride({ notePath, page: targetPage });
        }

        const page = await pdf.getPage(targetPage);
        const viewport = page.getViewport({ scale: 1.25 });
        const canvas = canvasRef.current;
        if (!canvas || cancelled) return;
        const context = canvas.getContext("2d");
        if (!context) return;

        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        await page.render({ canvasContext: context, viewport, canvas }).promise;
        if (cancelled) return;

        const textContent = await page.getTextContent();
        const rawItems: Array<{
          readonly str: string;
          readonly transform: number[];
          readonly width: number;
          readonly height: number;
        }> = [];
        for (const item of textContent.items) {
          if (
            item &&
            typeof item === "object" &&
            "str" in item &&
            typeof item.str === "string" &&
            "transform" in item &&
            Array.isArray(item.transform)
          ) {
            rawItems.push({
              str: item.str,
              transform: item.transform as number[],
              width: "width" in item && typeof item.width === "number" ? item.width : 0,
              height: "height" in item && typeof item.height === "number" ? item.height : 0,
            });
          }
        }
        const matchedIndices = findPassageMatchIndices(
          rawItems.map((item) => item.str),
          passage
        );
        const boxes: HighlightBox[] = [];
        for (const index of matchedIndices) {
          const item = rawItems[index];
          if (!item) continue;
          const tx = pdfjs.Util.transform(viewport.transform, item.transform);
          const fontHeight = Math.max(10, Math.hypot(tx[2] ?? 0, tx[3] ?? 12));
          const width = Math.max(8, (item.width || 0) * viewport.scale);
          const left = tx[4] ?? 0;
          const top = (tx[5] ?? 0) - fontHeight;
          boxes.push({
            left: (left / viewport.width) * 100,
            top: (top / viewport.height) * 100,
            width: (width / viewport.width) * 100,
            height: (fontHeight / viewport.height) * 100,
          });
        }
        if (!cancelled) {
          setHighlights(boxes);
        }
      } catch (cause) {
        if (!cancelled) {
          setViewerError(cause instanceof Error ? cause.message : "Could not open this PDF page.");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void renderPage();
    return () => {
      cancelled = true;
      if (destroyPdf) void destroyPdf().catch(() => undefined);
    };
  }, [notePath, pageNum, passage]);

  const downloadUrl = `/api/managed/documents/original?notePath=${encodeURIComponent(notePath)}&download=1`;

  return (
    <div
      className="mt-4 space-y-2 rounded-lg border border-slate-200 bg-slate-50/70 p-3"
      data-testid="pdf-source-viewer"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
        <span data-testid="pdf-source-page-indicator">
          Source{filename ? `: ${filename}` : ""} · Page {pageNum}
          {numPages > 0 ? ` of ${numPages}` : ""}
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={loading || pageNum <= 1}
            onClick={() => setPageOverride({ notePath, page: Math.max(1, pageNum - 1) })}
          >
            Previous page
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={loading || (numPages > 0 && pageNum >= numPages)}
            onClick={() =>
              setPageOverride({
                notePath,
                page: numPages > 0 ? Math.min(numPages, pageNum + 1) : pageNum + 1,
              })
            }
          >
            Next page
          </Button>
          <a
            href={downloadUrl}
            className="text-sky-700 hover:underline"
            data-testid="pdf-source-download"
          >
            Download original
          </a>
        </div>
      </div>

      {viewerError ? (
        <p className="text-xs text-amber-900" data-testid="pdf-source-error">
          {viewerError}
        </p>
      ) : (
        <div className="relative overflow-auto rounded border border-slate-200 bg-white">
          <div className="relative inline-block">
            <canvas ref={canvasRef} className="block max-w-full" data-testid="pdf-source-canvas" />
            {highlights.map((box, index) => (
              <div
                key={`hl-${index}`}
                data-testid="pdf-source-highlight"
                className="pointer-events-none absolute rounded-xs bg-amber-300/45"
                style={{
                  left: `${box.left}%`,
                  top: `${box.top}%`,
                  width: `${box.width}%`,
                  height: `${box.height}%`,
                }}
              />
            ))}
          </div>
          {loading ? <p className="p-3 text-xs text-slate-500">Loading source page…</p> : null}
        </div>
      )}
    </div>
  );
}
