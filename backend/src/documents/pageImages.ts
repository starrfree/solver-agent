import { createHash } from "node:crypto";

import { LRUCache } from "lru-cache";

import { StoredDocument } from "../db/types";
import { documentsRepo } from "../repositories/documentsRepo";
import { BadRequestError, NotFoundError } from "../util/errors";
import { imageDimensions } from "./detect";
import { PAGE_IMAGE_MAX_BYTES, renderPage, type RenderedPage } from "./pdf";

/**
 * The picture of a page: what a model receives from `view_document_page`,
 * and what the interface shows as the page.
 *
 * A picture is stored only once a model has been given it; from then on that
 * stored picture is the one everybody gets, so the interface shows exactly
 * what the model saw. Pictures drawn for the interface alone are kept in
 * memory for a while and not stored.
 */

/** Largest side, in pixels, of an uploaded image that is sent to a model as it is. */
const IMAGE_AS_IS_MAX_EDGE = 2000;

export interface PageImage extends RenderedPage {
  sha256: string;
}

const sha256Of = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

/** Pictures drawn for the interface, kept until 48 MB are in use. */
const previews = new LRUCache<string, PageImage>({
  maxSize: 48 * 1024 * 1024,
  sizeCalculation: (image) => Math.max(1, image.data.byteLength),
});

/** Drawings in progress, so that two requests for one page draw it once. */
const inProgress = new Map<string, Promise<PageImage>>();

async function draw(doc: StoredDocument, page: number): Promise<PageImage> {
  const original = await documentsRepo.getOriginal(doc.sha256);
  if (!original) throw new NotFoundError("The file of this document is no longer stored.");

  if (doc.kind === "image") {
    const size = imageDimensions(original);
    const smallEnough =
      original.byteLength <= PAGE_IMAGE_MAX_BYTES &&
      size !== null &&
      size.width <= IMAGE_AS_IS_MAX_EDGE &&
      size.height <= IMAGE_AS_IS_MAX_EDGE;
    if (smallEnough) {
      return { data: original, mimeType: doc.mimeType, sha256: doc.sha256 };
    }
  }
  const rendered = await renderPage(
    { data: original, kind: doc.kind === "image" ? "image" : "pdf", mimeType: doc.mimeType },
    page,
  );
  return { ...rendered, sha256: sha256Of(rendered.data) };
}

/**
 * The picture of page `page` of a PDF or image document.
 * @param options.keep store the picture, because it is being given to a model.
 * @throws BadRequestError when the document has no pictures (text and data
 *   files) or no such page.
 */
export async function getPageImage(
  doc: StoredDocument,
  page: number,
  options: { keep: boolean },
): Promise<PageImage> {
  if (doc.kind !== "pdf" && doc.kind !== "image") {
    throw new BadRequestError("Only PDF and image documents have page images.");
  }
  if (!Number.isInteger(page) || page < 1 || page > doc.pageCount) {
    throw new BadRequestError(`The document has no page ${page}.`);
  }

  const stored = await documentsRepo.getPageImage(doc.sha256, page);
  if (stored) return stored;

  const key = `${doc.sha256}:${page}`;
  let image = previews.get(key);
  if (!image) {
    let pending = inProgress.get(key);
    if (!pending) {
      pending = draw(doc, page).finally(() => inProgress.delete(key));
      inProgress.set(key, pending);
    }
    image = await pending;
    previews.set(key, image);
  }

  if (options.keep) {
    await documentsRepo.putPageImage({
      sourceSha256: doc.sha256,
      page,
      mimeType: image.mimeType,
      data: image.data,
    });
    // Another call may have stored its own drawing a moment earlier; that one
    // is then the reference.
    const kept = await documentsRepo.getPageImage(doc.sha256, page);
    if (kept) return kept;
  }
  return image;
}
