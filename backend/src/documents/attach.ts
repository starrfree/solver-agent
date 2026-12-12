import { z } from "zod";

import { StoredDocument } from "../db/types";
import { documentsRepo } from "../repositories/documentsRepo";
import { BadRequestError, ConflictError } from "../util/errors";

/**
 * Attaching uploads to a conversation, in two steps so that nothing is
 * created when the documents are refused: `prepareAttachment` checks, before
 * the message is stored; `commitAttachment` attaches, once the message and
 * its ledger entry exist.
 */

/** The `documentIds` field of a request: ids of uploads sent with a message. */
export const DocumentIdsSchema = z.array(z.string().min(1).max(64));

/**
 * Checks that the caller may attach these uploads to a conversation.
 * @returns the uploads, in the order given, without repeats.
 * @throws BadRequestError when an id is not an upload of the caller waiting
 *   to be attached.
 */
export async function prepareAttachment(
  userId: string,
  documentIds: readonly string[],
): Promise<StoredDocument[]> {
  const unique = [...new Set(documentIds)];
  if (unique.length === 0) return [];

  const docs: StoredDocument[] = [];
  for (const id of unique) {
    const doc = await documentsRepo.findById(id);
    // One answer for "does not exist", "is someone else's" and "is attached
    // already", so that ids cannot be probed.
    if (!doc || doc.userId !== userId || doc.conversationId !== undefined) {
      throw new BadRequestError(
        `Document ${id} is not an upload of yours waiting to be attached. Upload the file again.`,
      );
    }
    docs.push(doc);
  }
  return docs;
}

/**
 * Attaches uploads checked by `prepareAttachment` to a conversation. All of
 * them are attached, or none.
 * @throws ConflictError when one of them was attached elsewhere in between.
 */
export async function commitAttachment(
  docs: readonly StoredDocument[],
  target: { conversationId: string; ledgerId: string; attachedEntryId?: string },
): Promise<StoredDocument[]> {
  if (docs.length === 0) return [];
  const now = Date.now();
  const done: StoredDocument[] = [];
  for (const [i, doc] of docs.entries()) {
    // One millisecond apart, so that the documents of one message are listed
    // in the order the user gave them (documents are listed by this time).
    const attachedAt = new Date(now + i);
    const attached = await documentsRepo.attach(doc._id, doc.userId, { ...target, attachedAt });
    if (!attached) {
      for (const d of done) await documentsRepo.detach(d._id, target.conversationId);
      throw new ConflictError(`Document ${doc._id} was attached to another message meanwhile.`);
    }
    done.push({ ...doc, ...target, attachedAt });
  }
  return done;
}
