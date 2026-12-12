import { Request, Router } from "express";
import { z } from "zod";

import { StoredDocument } from "../db/types";
import { toDocumentDto } from "../documents/dto";
import { textPageCount } from "../documents/ingest";
import { getPageImage } from "../documents/pageImages";
import { documentsRepo } from "../repositories/documentsRepo";
import { asyncHandler, pathParam } from "../util/asyncHandler";
import { BadRequestError, NotFoundError } from "../util/errors";

/**
 * The documents of one conversation: the list, the text and the picture of
 * each page exactly as the models are given them, and the original files.
 *
 * Mounted at `/api/conversations/:id/documents`. Each route checks that the
 * document belongs to that conversation.
 */
const router = Router({ mergeParams: true });

/** Most pages of text one request returns. */
const MAX_PAGES_PER_REQUEST = 25;

async function requireDocument(req: Request): Promise<StoredDocument> {
  const conversationId = pathParam(req, "id");
  const documentId = pathParam(req, "documentId");
  const doc = await documentsRepo.findById(documentId);
  if (!doc || doc.conversationId !== conversationId) {
    throw new NotFoundError(`Document ${documentId} not found`);
  }
  return doc;
}

router.get(
  "/",
  asyncHandler(async (req, res) => {
    const docs = await documentsRepo.listByConversation(pathParam(req, "id"));
    res.json({ documents: docs.map(toDocumentDto) });
  }),
);

const PagesQuery = z.object({
  from: z.coerce.number().int().positive(),
  to: z.coerce.number().int().positive().optional(),
});

/** The stored text of pages `from`..`to`: what `read_document` gives a model. */
router.get(
  "/:documentId/pages",
  asyncHandler(async (req, res) => {
    const doc = await requireDocument(req);
    const parsed = PagesQuery.safeParse(req.query);
    if (!parsed.success) {
      throw new BadRequestError("Invalid query", parsed.error.issues);
    }
    const from = parsed.data.from;
    const to = Math.min(
      parsed.data.to ?? from,
      from + MAX_PAGES_PER_REQUEST - 1,
      textPageCount(doc),
    );
    const pages = to >= from ? await documentsRepo.getPages(doc, from, to) : [];
    res.set("Cache-Control", "private, max-age=3600");
    res.json({ pages: pages.map((p) => ({ page: p.page, text: p.text })) });
  }),
);

/**
 * The picture of a page: the one stored when a model was given it, if any,
 * otherwise one drawn the same way for this request.
 */
router.get(
  "/:documentId/pages/:page/image",
  asyncHandler(async (req, res) => {
    const doc = await requireDocument(req);
    const page = Number(pathParam(req, "page"));
    const image = await getPageImage(doc, page, { keep: false });
    res.setHeader("Content-Type", image.mimeType);
    res.setHeader("Content-Length", String(image.data.byteLength));
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.status(200).end(image.data);
  }),
);

/** The file as it was uploaded. Always sent as a download, never displayed by the browser. */
router.get(
  "/:documentId/original",
  asyncHandler(async (req, res) => {
    const doc = await requireDocument(req);
    const original = await documentsRepo.getOriginal(doc.sha256);
    if (!original) throw new NotFoundError(`The file of document ${doc._id} is not stored`);
    // RFC 5987 form for names outside ASCII, plus a plain fallback.
    const fallback = doc.name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Length", String(original.byteLength));
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(doc.name)}`,
    );
    res.status(200).end(original);
  }),
);

export default router;
