"""Converts an attached document for the solver. Runs inside the sandbox.

The server sends this file as the script of an ordinary sandbox run (see
``backend/src/documents/pdf.ts``), with two input files:

  - ``params.json``: what to do;
  - the document itself, under the name ``params.json`` gives.

Two modes:

``extract``  Reads a PDF once, when it is uploaded: the text of each page,
             the table of contents, the number of pages.
``render``   Draws one page of a PDF, or an image file, as a picture small
             enough to be sent to a model.

Results are written as files in the working directory, which the runner
returns to the server. Nothing is reported on standard output, because the
PDF library may print its own warnings there.

  result.json      always: ``{"ok": true, ...}`` or
                   ``{"ok": false, "code": ..., "message": ...}``
  pages-NNN.bin    extract: a gzip-compressed JSON list of the page texts, cut
                   into pieces the runner accepts
  page.png / .jpg  render: the picture
"""

import gzip
import json
import os
import sys
from pathlib import Path

# Changing how text is extracted (options, clean-up) needs a new name here:
# the text of a document is stored once per content and per this name.
TEXT_VERSION = "text-v1"

# A piece of the compressed page texts. Below the runner's limit on one file.
CHUNK_BYTES = 1_000_000

# Longest text kept for one page. A page with more is cut, with a notice, so
# that one page can always be read in one call.
MAX_PAGE_CHARS = 30_000

MAX_OUTLINE_ITEMS = 300
MAX_TITLE_CHARS = 120


def finish(result: dict) -> None:
    Path("result.json").write_text(json.dumps(result), encoding="utf-8")
    raise SystemExit(0)


def fail(code: str, message: str, **details) -> None:
    finish({"ok": False, "code": code, "message": message, **details})


def clean_text(text: str) -> str:
    """Page text as it is stored: Unix line ends, no NUL, valid Unicode, no
    trailing blank space."""
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")
    text = text.encode("utf-8", "replace").decode("utf-8")
    text = "\n".join(line.rstrip() for line in text.split("\n")).strip("\n")
    if len(text) > MAX_PAGE_CHARS:
        dropped = len(text) - MAX_PAGE_CHARS
        text = (
            text[:MAX_PAGE_CHARS]
            + f"\n[The text of this page is cut here: {dropped} more characters"
            " were not kept. The page image shows the whole page.]"
        )
    return text


def open_document(pymupdf, path: Path):
    try:
        doc = pymupdf.open(str(path))
    except Exception as e:  # noqa: BLE001 - the library raises its own types
        # The library's message names paths of the sandbox; it goes to the
        # log, not to the user.
        sys.stderr.write(f"[convert_pdf] {type(e).__name__}: {e}\n")
        fail("unreadable", "The file is damaged or is not what its extension says.")
    if doc.needs_pass and not doc.authenticate(""):
        fail("encrypted", "The PDF is protected by a password.")
    return doc


def extract(pymupdf, doc, params: dict) -> None:
    page_count = doc.page_count
    if page_count == 0:
        fail("empty", "The PDF has no pages.")

    texts: list[str] = []
    for page in doc:
        try:
            texts.append(clean_text(page.get_text("text")))
        except Exception:  # noqa: BLE001 - one damaged page does not stop the rest
            texts.append("")

    outline: list[dict] = []
    try:
        for level, title, page_number, *_ in doc.get_toc(simple=True):
            if len(outline) >= MAX_OUTLINE_ITEMS:
                break
            title = " ".join(str(title).split())[:MAX_TITLE_CHARS]
            if not title or not 1 <= page_number <= page_count:
                continue
            outline.append({"title": title, "page": int(page_number), "level": int(level)})
    except Exception:  # noqa: BLE001 - a damaged table of contents is left out
        outline = []

    packed = gzip.compress(
        json.dumps(texts, ensure_ascii=False).encode("utf-8"), compresslevel=6, mtime=0
    )
    chunks = 0
    for start in range(0, len(packed), CHUNK_BYTES):
        Path(f"pages-{chunks:03d}.bin").write_bytes(packed[start : start + CHUNK_BYTES])
        chunks += 1

    finish(
        {
            "ok": True,
            "pageCount": page_count,
            "chunks": chunks,
            "outline": outline,
            "extractor": f"pymupdf-{pymupdf_version(pymupdf)}/{TEXT_VERSION}",
        }
    )


def render(pymupdf, doc, params: dict) -> None:
    page_number = int(params.get("page") or 1)
    max_edge = int(params.get("maxEdge") or 1568)
    max_bytes = int(params.get("maxBytes") or 1_500_000)
    # A picture is never enlarged; a PDF page is drawn at up to 3 times its
    # nominal size, which is where small print stops gaining.
    max_zoom = 1.0 if params.get("isImage") else 3.0

    if not 1 <= page_number <= doc.page_count:
        fail("no_such_page", f"The document has no page {page_number}.")
    page = doc[page_number - 1]
    rect = page.rect
    longest = max(rect.width, rect.height)
    if longest <= 0:
        fail("unreadable", "The page has no size.")
    zoom = min(max_edge / longest, max_zoom)

    for _ in range(6):
        pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), alpha=False)
        candidates = [("png", "image/png", lambda p=pix: p.tobytes("png"))]
        for quality in (85, 70):
            candidates.append(
                ("jpg", "image/jpeg", lambda p=pix, q=quality: p.tobytes("jpeg", jpg_quality=q))
            )
        for ext, mime, make in candidates:
            data = make()
            if len(data) <= max_bytes:
                Path(f"page.{ext}").write_bytes(data)
                finish(
                    {
                        "ok": True,
                        "file": f"page.{ext}",
                        "mimeType": mime,
                        "width": pix.width,
                        "height": pix.height,
                    }
                )
        zoom *= 0.75
    fail("too_large", "The page could not be drawn within the size limit.")


def pymupdf_version(pymupdf) -> str:
    return str(getattr(pymupdf, "__version__", None) or getattr(pymupdf, "VersionBind", "unknown"))


def main() -> None:
    inputs = Path(os.environ["SOLVER_INPUTS_DIR"])
    params = json.loads((inputs / "params.json").read_text(encoding="utf-8"))

    try:
        import pymupdf  # PyMuPDF 1.24.3 and later
    except ImportError:
        try:
            import fitz as pymupdf  # earlier releases
        except ImportError:
            # The interpreter is named so that the server can say where the
            # library is missing: it is rarely the one a bare ``pip`` installs
            # into.
            fail(
                "converter_missing",
                "PyMuPDF is not installed in the Python environment of the sandbox.",
                python=sys.executable,
            )

    doc = open_document(pymupdf, inputs / str(params["file"]))
    if params.get("mode") == "extract":
        extract(pymupdf, doc, params)
    elif params.get("mode") == "render":
        render(pymupdf, doc, params)
    else:
        fail("bad_request", "Unknown mode.")


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as e:  # noqa: BLE001 - reported to the server, not printed
        sys.stderr.write(f"[convert_pdf] {type(e).__name__}: {e}\n")
        Path("result.json").write_text(
            json.dumps(
                {
                    "ok": False,
                    "code": "unreadable",
                    "message": "The file could not be converted: it may be damaged.",
                }
            ),
            encoding="utf-8",
        )
