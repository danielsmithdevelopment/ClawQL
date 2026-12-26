#!/usr/bin/env node
/**
 * Copy the pdfjs-dist browser ESM bundle and worker into `public/` so
 * PdfSourceViewer loads both from our own origin (`/pdf.min.mjs` and
 * `/pdf.worker.min.mjs`) with zero CDN calls and no webpack ESM wrapping bugs.
 */
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const dashboardDir = dirname(dirname(fileURLToPath(import.meta.url)));
const pdfjsRoot = dirname(require.resolve("pdfjs-dist/package.json"));
const buildDir = join(pdfjsRoot, "build");
const destDir = join(dashboardDir, "public");

const assets = ["pdf.min.mjs", "pdf.worker.min.mjs"];
mkdirSync(destDir, { recursive: true });

for (const filename of assets) {
  const src = join(buildDir, filename);
  const dest = join(destDir, filename);
  if (!existsSync(src)) {
    console.error(`[copy-pdf-worker] missing pdfjs-dist asset at ${src}`);
    process.exit(1);
  }
  copyFileSync(src, dest);
  console.log(`Copied pdfjs asset → ${dest}`);
}
