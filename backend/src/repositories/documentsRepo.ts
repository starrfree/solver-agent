import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

import { LRUCache } from "lru-cache";

import { collections } from "../db/mongo";
import { DocumentKind, DocumentPage, DocumentPageImage, StoredDocument } from "../db/types";
import {
  blobKeys,
  blobStore,
  deleteListedBlobs,
  documentHashOfKey,
  type BlobStore,
} from "../storage";

/**
 * Data access for attached documents.
 *
 * MongoDB holds one record per document of a conversation (or per upload not
 * attached yet), in `documents`. The content is in the file store
 * (`storage/`), once per content whatever the number of records that have
 * it, under `documents/<sha256 of the file>/`:
 *
 *   - `original`: the file as it was uploaded;
 *   - `text/<extractor>.json.gz`: the canonical text, a JSON array with one
 *     string per page, compressed;
 *   - `pages/<n>`: the image of page n as it was delivered to a model.
 *
 * What is stored for a content is deleted when the last record that has it
 * goes (`deleteUnreferenced`).
 */

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/**
 * The text of the documents read lately, so that reading a document page
 * after page fetches it once. A text never changes: its key names the
 * content and the extractor. Bounded by the number of characters kept.
 */
const TEXT_CACHE_MAX_CHARS = 32 * 1024 * 1024;
let textCache = new LRUCache<string, string[]>({
  maxSize: TEXT_CACHE_MAX_CHARS,
  sizeCalculation: (pages) => pages.reduce((n, page) => n + page.length, 1),
});
/** Texts being fetched, so that two readers of one document fetch it once. */
let textLoads = new Map<string, Promise<string[] | null>>();
/** The store the cache was filled from; another store (in the tests) starts an empty one. */
let textCacheStore: BlobStore | null = null;

function store(): BlobStore {
  const current = blobStore();
  if (current !== textCacheStore) {
    textCache.clear();
    textLoads = new Map();
    textCacheStore = current;
  }
  return current;
}

/** The stored form of the text of a document: its pages as a JSON array, compressed. */
export async function encodePages(texts: string[]): Promise<Buffer> {
  return gzipAsync(Buffer.from(JSON.stringify(texts), "utf8"));
}

/** @throws when `data`, read from `key`, is not a stored text. */
export async function decodePages(key: string, data: Buffer): Promise<string[]> {
  let pages: unknown;
  try {
    pages = JSON.parse((await gunzipAsync(data)).toString("utf8"));
  } catch (err) {
    throw new Error(`The stored text ${key} cannot be read: ${(err as Error).message}`);
  }
  if (!Array.isArray(pages) || !pages.every((page) => typeof page === "string")) {
    throw new Error(`The stored text ${key} is not a list of pages.`);
  }
  return pages as string[];
}

/** The text of a content, page 1 first, or `null` when none is stored. */
async function loadPages(sha256: string, extractor: string): Promise<string[] | null> {
  const current = store();
  const key = blobKeys.text(sha256, extractor);
  const cached = textCache.get(key);
  if (cached) return cached;
  let pending = textLoads.get(key);
  if (!pending) {
    const loads = textLoads;
    pending = (async () => {
      const data = await current.get(key);
      if (!data) return null;
      const pages = await decodePages(key, data);
      if (current === textCacheStore) textCache.set(key, pages);
      return pages;
    })().finally(() => loads.delete(key));
    textLoads.set(key, pending);
  }
  return pending;
}

/** Page images are PNG or JPEG (`documents/pdf.ts`, `documents/detect.ts`). */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const imageMimeType = (data: Buffer): string =>
  data.subarray(0, 4).equals(PNG_SIGNATURE) ? "image/png" : "image/jpeg";

export interface AttachTarget {
  conversationId: string;
  ledgerId: string;
  /** The `problem_followup` entry the documents came with, if any. */
  attachedEntryId?: string;
  attachedAt: Date;
}

export const documentsRepo = {
  // --- records ---------------------------------------------------------------

  async insert(doc: StoredDocument): Promise<void> {
    await collections.documents().insertOne(doc);
  },

  async findById(id: string): Promise<StoredDocument | null> {
    return collections.documents().findOne({ _id: id });
  },

  async deleteById(id: string): Promise<void> {
    await collections.documents().deleteOne({ _id: id });
  },

  /** The documents of a conversation, in the order they were attached. */
  async listByConversation(conversationId: string): Promise<StoredDocument[]> {
    return collections
      .documents()
      .find({ conversationId })
      // Documents sent with one message share `attachedAt`: among them the
      // order is that of their upload, then of their id, so that the list is
      // the same every time it is read.
      .sort({ attachedAt: 1, createdAt: 1, _id: 1 })
      .toArray();
  },

  /**
   * A record with the same content, handled the same way, if one exists: its
   * conversion is reused instead of converting the file again.
   */
  async findConverted(sha256: string, kind: DocumentKind): Promise<StoredDocument | null> {
    return collections.documents().findOne({ sha256, kind });
  },

  /**
   * Attaches an upload to a conversation, unless it has been attached in the
   * meantime.
   * @returns whether this call attached it.
   */
  async attach(id: string, userId: string, target: AttachTarget): Promise<boolean> {
    const result = await collections.documents().updateOne(
      { _id: id, userId, conversationId: { $exists: false } },
      {
        $set: {
          conversationId: target.conversationId,
          ledgerId: target.ledgerId,
          attachedAt: target.attachedAt,
          ...(target.attachedEntryId ? { attachedEntryId: target.attachedEntryId } : {}),
        },
      },
    );
    return result.modifiedCount === 1;
  },

  /** Records the follow-up entry that documents already attached came with. */
  async setAttachedEntry(documentIds: string[], attachedEntryId: string): Promise<void> {
    if (documentIds.length === 0) return;
    await collections
      .documents()
      .updateMany({ _id: { $in: documentIds } }, { $set: { attachedEntryId } });
  },

  /** Undoes `attach`, when attaching the documents of one message failed part-way. */
  async detach(id: string, conversationId: string): Promise<void> {
    await collections.documents().updateOne(
      { _id: id, conversationId },
      { $unset: { conversationId: "", ledgerId: "", attachedAt: "", attachedEntryId: "" } },
    );
  },

  /**
   * Deletes the records of a conversation.
   * @returns the content hashes they had, for `deleteUnreferenced`.
   */
  async deleteByConversation(conversationId: string): Promise<string[]> {
    const docs = await collections
      .documents()
      .find({ conversationId }, { projection: { sha256: 1 } })
      .toArray();
    await collections.documents().deleteMany({ conversationId });
    return [...new Set(docs.map((d) => d.sha256))];
  },

  /** Uploads made before `before` that were never attached to a message. */
  async findUnattachedBefore(before: Date): Promise<StoredDocument[]> {
    return collections
      .documents()
      .find({ conversationId: { $exists: false }, createdAt: { $lt: before } })
      .toArray();
  },

  // --- canonical text ----------------------------------------------------------

  /** Stores the canonical text of a content, page 1 first. Nothing is stored for no page. */
  async putPages(sha256: string, extractor: string, texts: string[]): Promise<void> {
    if (texts.length === 0) return;
    const key = blobKeys.text(sha256, extractor);
    await store().put(key, await encodePages(texts), "application/gzip");
    textCache.set(key, [...texts]);
  },

  /** Pages `from`..`to` (1-based, inclusive) of a document, in order. */
  async getPages(
    doc: Pick<StoredDocument, "sha256" | "extractor">,
    from: number,
    to: number,
  ): Promise<DocumentPage[]> {
    const all = await this.getAllPages(doc);
    return all.slice(Math.max(0, from - 1), Math.max(0, to));
  },

  /** Every page of text of a document; none when its text is not stored. */
  async getAllPages(doc: Pick<StoredDocument, "sha256" | "extractor">): Promise<DocumentPage[]> {
    const texts = await loadPages(doc.sha256, doc.extractor);
    return (texts ?? []).map((text, i) => ({ page: i + 1, text }));
  },

  // --- bytes -------------------------------------------------------------------

  /** Stores the original file. */
  async putOriginal(file: { sha256: string; mimeType: string; data: Buffer }): Promise<void> {
    await store().put(blobKeys.original(file.sha256), file.data, file.mimeType);
  },

  /** The original file, or `null` when it is not stored. */
  async getOriginal(sha256: string): Promise<Buffer | null> {
    return store().get(blobKeys.original(sha256));
  },

  /**
   * Stores the image of a page as it was delivered to a model, unless one is
   * stored already for this page.
   */
  async putPageImage(image: {
    sourceSha256: string;
    page: number;
    mimeType: string;
    data: Buffer;
  }): Promise<void> {
    await store().putIfAbsent(
      blobKeys.pageImage(image.sourceSha256, image.page),
      image.data,
      image.mimeType,
    );
  },

  /** The stored image of a page, or `null` when no model was given that page. */
  async getPageImage(sourceSha256: string, page: number): Promise<DocumentPageImage | null> {
    const data = await store().get(blobKeys.pageImage(sourceSha256, page));
    if (!data) return null;
    return {
      data,
      mimeType: imageMimeType(data),
      sha256: createHash("sha256").update(data).digest("hex"),
    };
  },

  // --- cleanup -----------------------------------------------------------------

  /**
   * Deletes what is stored for the given contents that no record refers to
   * any more.
   * @returns the contents of which something was deleted.
   */
  async deleteUnreferenced(sha256s: string[]): Promise<string[]> {
    const current = store();
    const deleted: string[] = [];
    for (const sha256 of new Set(sha256s)) {
      // In this order: list, check, delete what was listed and has not been
      // written since. An upload of the same file at this very moment inserts
      // its record, then writes its objects (`ingestUpload`): either the
      // record is seen here, or its objects are written after the listing
      // and are no longer the ones this deletes.
      const prefix = blobKeys.document(sha256);
      const objects = await current.list(prefix);
      if (objects.length === 0) continue;
      if (await collections.documents().findOne({ sha256 }, { projection: { _id: 1 } })) {
        continue;
      }
      await deleteListedBlobs(current, objects);
      for (const key of [...textCache.keys()]) {
        if (key.startsWith(prefix)) textCache.delete(key);
      }
      deleted.push(sha256);
    }
    return deleted;
  },

  /** Content hashes that have something stored, for the sweep that looks for unreferenced ones. */
  async storedContentHashes(): Promise<string[]> {
    const hashes = new Set<string>();
    for (const object of await store().list(blobKeys.documents)) {
      const hash = documentHashOfKey(object.key);
      if (hash) hashes.add(hash);
    }
    return [...hashes];
  },
};
