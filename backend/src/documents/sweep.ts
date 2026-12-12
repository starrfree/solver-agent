import { documentsRepo } from "../repositories/documentsRepo";
import { logger } from "../util/logger";

/**
 * Removes what nobody uses any more: uploads that were never sent with a
 * message, and stored bytes that no document refers to.
 */

/** How long an upload may wait for its message before it is deleted. */
export const UNATTACHED_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export async function sweepDocuments(now = new Date()): Promise<{
  uploads: number;
  contents: number;
}> {
  const stale = await documentsRepo.findUnattachedBefore(
    new Date(now.getTime() - UNATTACHED_MAX_AGE_MS),
  );
  for (const doc of stale) {
    await documentsRepo.deleteById(doc._id);
  }
  // Every stored content is checked, not only those of the uploads deleted
  // above: a server stopped in the middle of a deletion leaves bytes behind.
  const deleted = await documentsRepo.deleteUnreferenced(
    await documentsRepo.storedContentHashes(),
  );
  return { uploads: stale.length, contents: deleted.length };
}

/**
 * Deletes the documents of a conversation, and the stored bytes that only
 * they used.
 */
export async function deleteConversationDocuments(conversationId: string): Promise<void> {
  const hashes = await documentsRepo.deleteByConversation(conversationId);
  await documentsRepo.deleteUnreferenced(hashes);
}

/** Runs the cleanup now, then every hour, for as long as the server runs. */
export function startDocumentSweep(): void {
  const run = () => {
    sweepDocuments()
      .then((removed) => {
        if (removed.uploads > 0 || removed.contents > 0) {
          logger.info(removed, "Unused documents removed");
        }
      })
      .catch((err) => logger.warn({ err }, "Document cleanup failed"));
  };
  run();
  setInterval(run, SWEEP_INTERVAL_MS).unref();
}
