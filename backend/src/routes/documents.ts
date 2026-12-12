import express, { Request, Router } from "express";

import { ACCEPTED_EXTENSIONS } from "../documents/detect";
import { toDocumentDto } from "../documents/dto";
import { ingestUpload } from "../documents/ingest";
import { documentsRepo } from "../repositories/documentsRepo";
import { asyncHandler, pathParam } from "../util/asyncHandler";
import { BadRequestError, HttpError, NotFoundError } from "../util/errors";

/**
 * Uploads, before they belong to a conversation. A user uploads a file
 * here, gets an id back, and sends that id with the problem or the follow-up
 * message the file goes with (`documentIds`). An upload that is never sent
 * with a message is deleted after a day.
 *
 * Mounted at `/api/documents`.
 */
const router = Router();

/** The user the request is made for: the `userId` query parameter, as for conversations. */
function callerId(req: Request): string {
  const userId = req.query.userId;
  if (typeof userId !== "string" || userId === "") {
    throw new BadRequestError("Give the user in the 'userId' query parameter.");
  }
  return userId;
}

/**
 * What may be uploaded, for the file picker to refuse the rest before
 * sending it: the file types. Files are kept on this machine, so neither
 * their size nor their number is limited.
 */
router.get("/limits", (_req, res) => {
  res.json({ extensions: ACCEPTED_EXTENSIONS });
});

/**
 * Reads the request body as the bytes of the file, whatever its size. Only
 * this route takes such a body; everywhere else the 1 MB limit of `index.ts`
 * applies.
 */
const fileBody = express.raw({ type: "application/octet-stream", limit: Infinity });

/**
 * `POST /api/documents?name=<file name>&userId=<user>` with the file as the
 * body (`Content-Type: application/octet-stream`). Answers once the file is
 * converted, with the document; or with the reason it is refused
 * (`document_rejected`).
 */
router.post(
  "/",
  fileBody,
  asyncHandler(async (req, res) => {
    const name = req.query.name;
    if (typeof name !== "string" || name.trim() === "") {
      throw new BadRequestError("Give the name of the file in the 'name' query parameter.");
    }
    const userId = callerId(req);
    if (!Buffer.isBuffer(req.body)) {
      throw new HttpError(
        415,
        "unsupported_media_type",
        "Send the file as the request body, with Content-Type: application/octet-stream.",
      );
    }
    const doc = await ingestUpload({ userId, name, data: req.body });
    res.status(201).json({ document: toDocumentDto(doc) });
  }),
);

/** Withdraws an upload that has not been sent with a message. */
router.delete(
  "/:documentId",
  asyncHandler(async (req, res) => {
    const id = pathParam(req, "documentId");
    const doc = await documentsRepo.findById(id);
    // Someone else's upload, and a document already part of a conversation,
    // get the same answer as an id that does not exist.
    if (!doc || doc.userId !== callerId(req) || doc.conversationId !== undefined) {
      throw new NotFoundError(`Upload ${id} not found`);
    }
    await documentsRepo.deleteById(id);
    await documentsRepo.deleteUnreferenced([doc.sha256]);
    res.status(204).end();
  }),
);

export default router;
