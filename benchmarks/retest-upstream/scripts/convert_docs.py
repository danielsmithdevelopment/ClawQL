#!/usr/bin/env python3
"""Turn pilot PDFs into Markdown with real outline headings.

Born-digital files use the PDF outline plus page text. The scanned
derivative is rasterized, then sent through Docling. Both arms later
read the same Markdown.
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

from pypdf import PdfReader

ROOT = Path(__file__).resolve().parents[1]
CORPUS = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/retest/corpus")
OUT = Path(sys.argv[2] if len(sys.argv) > 2 else "/tmp/retest/md")
WORK = Path("/tmp/retest/work")


def outline_entries(reader: PdfReader) -> list[tuple[int, str, int]]:
    entries: list[tuple[int, str, int]] = []

    def walk(items, depth: int) -> None:
        for item in items or []:
            if isinstance(item, list):
                walk(item, depth + 1)
                continue
            title = str(getattr(item, "title", "") or "").strip()
            if not title:
                continue
            try:
                page = reader.get_destination_page_number(item)
            except Exception:
                continue
            entries.append((depth, title, page))

    walk(reader.outline, 1)
    return entries


def markdown_from_outline(pdf: Path) -> str:
    reader = PdfReader(str(pdf))
    pages = [(page.extract_text() or "") for page in reader.pages]
    entries = outline_entries(reader)
    if not entries:
        body = "\n\n".join(f"## Page {i}\n\n{text}" for i, text in enumerate(pages, 1))
        return f"# {pdf.stem}\n\n{body}\n"
    # Attach each outline heading to the start of its page, then keep page text once.
    by_page: dict[int, list[tuple[int, str]]] = {}
    for depth, title, page in entries:
        by_page.setdefault(page, []).append((depth, title))
    parts = [f"# {pdf.stem}", ""]
    for index, text in enumerate(pages):
        for depth, title in by_page.get(index, []):
            level = min(depth + 1, 6)
            parts.append(f"{'#' * level} {title}")
            parts.append("")
        parts.append(text.strip())
        parts.append("")
    return "\n".join(parts)


def rasterize(src: Path, dest: Path) -> None:
    WORK.mkdir(parents=True, exist_ok=True)
    prefix = WORK / "scan-page"
    subprocess.run(
        ["pdftoppm", "-r", "120", "-png", str(src), str(prefix)],
        check=True,
    )
    images = sorted(WORK.glob("scan-page*.png"))
    if not images:
        raise SystemExit("pdftoppm produced no pages")
    from PIL import Image

    pil_images = [Image.open(path).convert("RGB") for path in images]
    dest.parent.mkdir(parents=True, exist_ok=True)
    pil_images[0].save(dest, save_all=True, append_images=pil_images[1:])
    for image in pil_images:
        image.close()


def docling_markdown(pdf: Path) -> str:
    from docling.datamodel.base_models import InputFormat
    from docling.datamodel.pipeline_options import PdfPipelineOptions, TesseractCliOcrOptions
    from docling.document_converter import DocumentConverter, PdfFormatOption

    # RapidOCR's default torch weights fail on this VM's torch 2.16
    # (`weights_only=True` rejects the checkpoint). Tesseract is a supported
    # Docling OCR engine and is what this retest uses for scans.
    pipeline = PdfPipelineOptions()
    pipeline.do_ocr = True
    pipeline.ocr_options = TesseractCliOcrOptions(lang=["eng"])
    converter = DocumentConverter(
        format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=pipeline)}
    )
    result = converter.convert(str(pdf))
    return result.document.export_to_markdown()


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    sources = json.loads((ROOT / "corpus" / "sources.json").read_text())
    report = []
    scan_src = CORPUS / "irs-p17-2025.pdf"
    scan_pdf = CORPUS / "irs-p17-2025-scan.pdf"
    if scan_src.exists() and not scan_pdf.exists():
        rasterize(scan_src, scan_pdf)
    for doc in sources["pilot_documents"]:
        pdf = CORPUS / f"{doc['id']}.pdf"
        if doc["id"] == "irs-p17-2025-scan":
            pdf = scan_pdf
        if not pdf.exists():
            report.append({"id": doc["id"], "ok": False, "error": f"missing {pdf}"})
            continue
        if doc.get("scanned"):
            try:
                md = docling_markdown(pdf)
                method = "docling"
            except Exception as exc:
                report.append({"id": doc["id"], "ok": False, "error": f"docling failed: {exc}"})
                continue
        else:
            md = markdown_from_outline(pdf)
            method = "outline+pypdf"
        out = OUT / f"{doc['id']}.md"
        out.write_text(md)
        report.append(
            {
                "id": doc["id"],
                "ok": True,
                "method": method,
                "chars": len(md),
                "headings": md.count("\n#"),
                "path": str(out),
            }
        )
    print(json.dumps(report, indent=2))
    return 0 if all(row.get("ok") for row in report) else 1


if __name__ == "__main__":
    raise SystemExit(main())
