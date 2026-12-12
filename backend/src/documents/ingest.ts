import { createHash } from "node:crypto";

import { DocumentKind, DocumentOutlineItem, StoredDocument } from "../db/types";
import { documentsRepo } from "../repositories/documentsRepo";
import { ids } from "../util/ids";
import { logger } from "../util/logger";
import {
  cleanDocumentName,
  detectDocumentType,
  DocumentRejection,
  imageDimensions,
} from "./detect";
import { convertPdf } from "./pdf";
import { decodeTextFile, extractTextOutline, splitIntoPages, TEXT_EXTRACTOR } from "./textPages";

/**
 * Turns an uploaded file into a document: checks it, converts it once into
 * the form that models and users read (text per page), and stores it.
 */

/** A PDF with fewer characters per page than this, on average, is treated as scanned. */
const TEXT_LAYER_MIN_CHARS_PER_PAGE = 20;

interface Conversion {
  pageCount: number;
  /** Text of each page; empty for images and data files, which have none. */
  pages: string[];
  outline: DocumentOutlineItem[];
  hasTextLayer: boolean;
  extractor: string;
}

/** Number of pages of text a document of this kind has stored. */
export function textPageCount(doc: Pick<StoredDocument, "kind" | "pageCount">): number {
  return doc.kind === "pdf" || doc.kind === "text" ? doc.pageCount : 0;
}

async function convert(name: string, kind: DocumentKind, data: Buffer): Promise<Conversion> {
  switch (kind) {
    case "pdf": {
      const pdf = await convertPdf(data);
      const letters = pdf.pages.reduce((n, p) => n + p.replace(/\s+/g, "").length, 0);
      return {
        pageCount: pdf.pages.length,
        pages: pdf.pages,
        outline: pdf.outline,
        hasTextLayer: letters >= TEXT_LAYER_MIN_CHARS_PER_PAGE * pdf.pages.length,
        extractor: pdf.extractor,
      };
    }
    case "text": {
      const pages = splitIntoPages(decodeTextFile(name, data));
      if (pages.length === 0) throw new DocumentRejection(`"${name}" is empty.`);
      return {
        pageCount: pages.length,
        pages,
        outline: extractTextOutline(name, pages),
        hasTextLayer: true,
        extractor: TEXT_EXTRACTOR,
      };
    }
    case "image": {
      if (!imageDimensions(data)) {
        throw new DocumentRejection(`"${name}" could not be read as an image.`);
      }
      return { pageCount: 1, pages: [], outline: [], hasTextLayer: false, extractor: "none" };
    }
    case "data":
      return { pageCount: 0, pages: [], outline: [], hasTextLayer: false, extractor: "none" };
  }
}

/**
 * Checks, converts and stores a file a user uploaded. The document is not
 * attached to a conversation yet: that happens when the message it comes
 * with is sent.
 * @throws DocumentRejection with the reason, for a file that is not accepted.
 */
export async function ingestUpload(input: {
  userId: string;
  name: string;
  data: Buffer;
}): Promise<StoredDocument> {
  const name = cleanDocumentName(input.name);
  const { data, userId } = input;

  if (data.byteLength === 0) throw new DocumentRejection(`"${name}" is empty.`);
  const { kind, mimeType } = detectDocumentType(name, data);
  const sha256 = createHash("sha256").update(data).digest("hex");

  // The same file, converted the same way, may be stored already: its
  // conversion is taken as it is instead of converting the file again.
  let conversion: Conversion | null = null;
  const twin = await documentsRepo.findConverted(sha256, kind);
  if (twin && (kind !== "text" || twin.extractor === TEXT_EXTRACTOR)) {
    const pages = (await documentsRepo.getAllPages(twin)).map((p) => p.text);
    if (pages.length === textPageCount(twin)) {
      conversion = {
        pageCount: twin.pageCount,
        pages,
        outline: twin.outline,
        hasTextLayer: twin.hasTextLayer,
        extractor: twin.extractor,
      };
    }
  }
  const reused = conversion !== null;
  conversion ??= await convert(name, kind, data);

  const doc: StoredDocument = {
    _id: ids.document(),
    userId,
    name,
    kind,
    mimeType,
    size: data.byteLength,
    sha256,
    pageCount: conversion.pageCount,
    textChars: conversion.pages.reduce((n, p) => n + p.length, 0),
    outline: conversion.outline,
    hasTextLayer: conversion.hasTextLayer,
    extractor: conversion.extractor,
    createdAt: new Date(),
  };

  // The record first, then the file and its text, written even when the same
  // content is stored already. A cleanup running at this very moment either
  // sees the record and keeps the content, or deletes only what was there
  // before these writes (`documentsRepo.deleteUnreferenced`).
  await documentsRepo.insert(doc);
  try {
    await documentsRepo.putOriginal({ sha256, mimeType, data });
    await documentsRepo.putPages(sha256, doc.extractor, conversion.pages);
  } catch (err) {
    await documentsRepo.deleteById(doc._id).catch(() => undefined);
    await documentsRepo.deleteUnreferenced([sha256]).catch(() => undefined);
    throw err;
  }

  logger.info(
    { documentId: doc._id, kind, size: doc.size, pages: doc.pageCount, reused },
    "Document stored",
  );
  return doc;
}
