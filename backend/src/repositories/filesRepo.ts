import { collections } from "../db/mongo";
import { GeneratedFile } from "../db/types";
import { blobKeys, blobStore, deleteBlobsWithPrefix } from "../storage";
import { NotFoundError } from "../util/errors";
import { ids } from "../util/ids";

/**
 * The files computations produce. MongoDB holds one record per file, in
 * `generatedFiles`; the bytes are in the file store (`storage/`), under
 * `generated/<conversationId>/<file id>`.
 */

export interface CreateGeneratedFileInput {
  ledgerId: string;
  conversationId: string;
  entryId: string;
  name: string;
  mimeType: string;
  size: number;
  data: Buffer;
}

/**
 * Records are read without `data`: the field where the bytes were kept
 * before they moved to the file store, still present in a database whose
 * files have not been moved yet (`debug/migrateFilesToStore.ts`).
 */
const RECORD_ONLY = { projection: { data: 0 } } as const;

const keyOf = (file: Pick<GeneratedFile, "_id" | "conversationId">): string =>
  blobKeys.generatedFile(file.conversationId, file._id);

export const filesRepo = {
  async create(input: CreateGeneratedFileInput): Promise<GeneratedFile> {
    const doc: GeneratedFile = {
      _id: ids.file(),
      ledgerId: input.ledgerId,
      conversationId: input.conversationId,
      entryId: input.entryId,
      name: input.name,
      mimeType: input.mimeType,
      size: input.size,
      createdAt: new Date(),
    };
    // The bytes first: a record always has its file.
    const store = blobStore();
    await store.put(keyOf(doc), input.data, input.mimeType || undefined);
    try {
      await collections.generatedFiles().insertOne(doc);
    } catch (err) {
      await store.delete(keyOf(doc)).catch(() => undefined);
      throw err;
    }
    return doc;
  },

  async findById(id: string): Promise<GeneratedFile | null> {
    return collections.generatedFiles().findOne({ _id: id }, RECORD_ONLY);
  },

  async requireById(id: string): Promise<GeneratedFile> {
    const doc = await this.findById(id);
    if (!doc) throw new NotFoundError(`GeneratedFile ${id} not found`);
    return doc;
  },

  async findByEntry(entryId: string): Promise<GeneratedFile[]> {
    return collections
      .generatedFiles()
      .find({ entryId }, RECORD_ONLY)
      .sort({ createdAt: 1 })
      .toArray();
  },

  async findByLedger(ledgerId: string): Promise<GeneratedFile[]> {
    return collections
      .generatedFiles()
      .find({ ledgerId }, RECORD_ONLY)
      .sort({ createdAt: 1 })
      .toArray();
  },

  /** The bytes of a file, or `null` when they are not in the file store. */
  async readData(file: Pick<GeneratedFile, "_id" | "conversationId">): Promise<Buffer | null> {
    return blobStore().get(keyOf(file));
  },

  /**
   * Copies files into another conversation, for a fork: same bytes, a record
   * of their own.
   * @returns the id of the copy of each file that was copied. A file whose
   *   bytes are not stored is left out.
   */
  async copyToConversation(
    files: GeneratedFile[],
    target: { ledgerId: string; conversationId: string; entryId: string; createdAt: Date },
  ): Promise<Map<string, string>> {
    const store = blobStore();
    const copies: GeneratedFile[] = [];
    const copyOf = new Map<string, string>();
    for (const file of files) {
      const copy: GeneratedFile = {
        _id: ids.file(),
        ledgerId: target.ledgerId,
        conversationId: target.conversationId,
        entryId: target.entryId,
        name: file.name,
        mimeType: file.mimeType,
        size: file.size,
        createdAt: target.createdAt,
      };
      if (!(await store.copy(keyOf(file), keyOf(copy)))) continue;
      copies.push(copy);
      copyOf.set(file._id, copy._id);
    }
    if (copies.length > 0) await collections.generatedFiles().insertMany(copies);
    return copyOf;
  },

  /** Deletes the files of a conversation: the bytes, then the records. */
  async deleteByConversation(conversationId: string): Promise<number> {
    await deleteBlobsWithPrefix(blobStore(), blobKeys.generated(conversationId));
    const result = await collections.generatedFiles().deleteMany({ conversationId });
    return result.deletedCount ?? 0;
  },
};
