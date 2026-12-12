import { readFileSync } from "node:fs";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";

import { env } from "../config/env";
import { DocumentOutlineItem } from "../db/types";
import { runPython, type RunPythonResult } from "../python/runner";
import { HttpError, TimeoutError } from "../util/errors";
import { logger } from "../util/logger";
import { DocumentRejection } from "./detect";

/**
 * PDF conversion and page drawing. Both are done by one fixed script,
 * `backend/python/convert_pdf.py`, run in the sandbox like any computation:
 * a PDF is a file from outside, and the library that parses it does not run
 * next to the API keys.
 */

const CONVERTER_PATH = path.resolve(__dirname, "..", "..", "python", "convert_pdf.py");

/** Time allowed to convert one PDF, or to draw one page. */
const CONVERSION_TIMEOUT_MS = 120_000;

/** Longest edge, in pixels, of a page image sent to a model. */
export const PAGE_IMAGE_MAX_EDGE = 1568;

/** Largest page image sent to a model, in bytes. */
export const PAGE_IMAGE_MAX_BYTES = 1_500_000;

let converterSource: string | null = null;
function converterCode(): string {
  converterSource ??= readFileSync(CONVERTER_PATH, "utf-8");
  return converterSource;
}

interface ConverterFailure {
  ok: false;
  code: string;
  message: string;
  /** With `converter_missing`: the interpreter that lacks the library. */
  python?: string;
}

/** The requirement the sandbox's Python must satisfy to convert PDFs. */
const PYMUPDF_REQUIREMENT = "pymupdf>=1.24,<2";

/**
 * What a user is told when the sandbox's Python has no PyMuPDF.
 *
 * On a personal machine the message names the interpreter and gives the
 * command to run with it: `pip install` on its own installs for whichever
 * Python comes first on the PATH, which is often not the one `PYTHON_BIN`
 * points at. On a server the path is kept for the log.
 */
export function converterMissingMessage(where: {
  python: string;
  production: boolean;
}): string {
  const start = "PDF files cannot be read: PyMuPDF is not installed";
  if (where.production) {
    return `${start} for the Python that runs the sandbox (PYTHON_BIN).`;
  }
  return (
    `${start} for the Python that runs the sandbox (${where.python}). ` +
    `Install it for that Python, then attach the file again: ` +
    `"${where.python}" -m pip install "${PYMUPDF_REQUIREMENT}"`
  );
}

interface ExtractResult {
  ok: true;
  pageCount: number;
  chunks: number;
  outline: DocumentOutlineItem[];
  extractor: string;
}

interface RenderResult {
  ok: true;
  file: string;
  mimeType: string;
  width: number;
  height: number;
}

/** The sandbox could not do the conversion; nothing is wrong with the file. */
function unavailable(message: string): HttpError {
  return new HttpError(503, "document_conversion_unavailable", message);
}

async function runConverter<T extends { ok: true }>(
  fileName: string,
  data: Buffer,
  params: Record<string, unknown>,
): Promise<{ result: T; run: RunPythonResult }> {
  let run: RunPythonResult;
  try {
    run = await runPython({
      code: converterCode(),
      timeoutMs: CONVERSION_TIMEOUT_MS,
      // The text of a document has no size limit: neither has what the
      // conversion returns.
      maxOutputBytes: Number.POSITIVE_INFINITY,
      inputFiles: [
        { name: fileName, data },
        {
          name: "params.json",
          data: Buffer.from(JSON.stringify({ ...params, file: fileName }), "utf-8"),
        },
      ],
    });
  } catch (err) {
    if (err instanceof TimeoutError) {
      throw new DocumentRejection(
        `The document took more than ${CONVERSION_TIMEOUT_MS / 1000} seconds to convert.`,
      );
    }
    logger.error({ err }, "Document conversion could not run");
    throw unavailable("Documents cannot be converted right now: the sandbox did not answer.");
  }

  const resultFile = run.artifacts.find((a) => a.name === "result.json");
  if (!resultFile?.data) {
    logger.error(
      { exitCode: run.exitCode, stderr: run.stderr.slice(-2000) },
      "Document conversion gave no result",
    );
    throw unavailable("Documents cannot be converted right now: the conversion failed to run.");
  }
  let parsed: T | ConverterFailure;
  try {
    parsed = JSON.parse(resultFile.data.toString("utf-8")) as T | ConverterFailure;
  } catch {
    throw unavailable("Documents cannot be converted right now: the conversion gave no result.");
  }
  if (!parsed.ok) {
    if (parsed.code === "converter_missing") {
      const python = parsed.python || env.PYTHON_BIN;
      logger.error({ python }, "PyMuPDF is not installed for the sandbox's Python");
      throw unavailable(
        converterMissingMessage({
          python,
          production: env.NODE_ENV === "production",
        }),
      );
    }
    if (run.stderr.trim() !== "") {
      logger.info({ code: parsed.code, stderr: run.stderr.slice(-1000) }, "Document refused");
    }
    throw new DocumentRejection(parsed.message);
  }
  return { result: parsed, run };
}

export interface ConvertedPdf {
  /** Text of each page, page 1 first. Empty for a page without text. */
  pages: string[];
  outline: DocumentOutlineItem[];
  /** Library, version and method that produced the text. */
  extractor: string;
}

/**
 * Extracts the text and the table of contents of a PDF.
 * @throws DocumentRejection when the file is not a readable PDF or is
 *   protected by a password.
 */
export async function convertPdf(data: Buffer): Promise<ConvertedPdf> {
  const { result, run } = await runConverter<ExtractResult>("document.pdf", data, {
    mode: "extract",
  });

  const parts: Buffer[] = [];
  for (let i = 0; i < result.chunks; i++) {
    const name = `pages-${String(i).padStart(3, "0")}.bin`;
    const part = run.artifacts.find((a) => a.name === name);
    if (!part?.data) {
      logger.error({ name, reason: part?.reason }, "Document conversion lost a piece of the text");
      throw unavailable("Documents cannot be converted right now: the text was not returned whole.");
    }
    parts.push(part.data);
  }
  let pages: unknown;
  try {
    pages = JSON.parse(gunzipSync(Buffer.concat(parts)).toString("utf-8"));
  } catch (err) {
    logger.error({ err }, "Document conversion returned unreadable text");
    throw unavailable("Documents cannot be converted right now: the text was not returned whole.");
  }
  if (
    !Array.isArray(pages) ||
    pages.length !== result.pageCount ||
    pages.some((p) => typeof p !== "string")
  ) {
    throw unavailable("Documents cannot be converted right now: the text was not returned whole.");
  }

  return {
    pages: pages as string[],
    outline: Array.isArray(result.outline) ? result.outline : [],
    extractor: result.extractor,
  };
}

export interface RenderedPage {
  data: Buffer;
  mimeType: string;
}

/**
 * Draws one page of a PDF, or an image file (page 1), as a picture within
 * the size a model accepts.
 */
export async function renderPage(
  source: { data: Buffer; kind: "pdf" | "image"; mimeType: string },
  page: number,
): Promise<RenderedPage> {
  const fileName =
    source.kind === "pdf"
      ? "document.pdf"
      : source.mimeType === "image/png"
        ? "document.png"
        : "document.jpg";
  const { result, run } = await runConverter<RenderResult>(fileName, source.data, {
    mode: "render",
    page,
    maxEdge: PAGE_IMAGE_MAX_EDGE,
    maxBytes: PAGE_IMAGE_MAX_BYTES,
    isImage: source.kind === "image",
  });
  const file = run.artifacts.find((a) => a.name === result.file);
  if (!file?.data) {
    throw unavailable("The page could not be drawn: the picture was not returned.");
  }
  return { data: file.data, mimeType: result.mimeType };
}
