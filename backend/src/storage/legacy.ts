/**
 * Files that are still in MongoDB.
 *
 * Until files moved to the file store, MongoDB held them: the bytes of
 * generated files in the field `data` of their record (`generatedFiles`),
 * the original documents and the page images in `documentBlobs`, the text of
 * documents in `documentPages`, one record per page. The server no longer
 * reads any of that. `migrateFilesToStore` moves it to the file store; it is
 * run by `debug/migrateFilesToStore.ts`.
 */
import { Binary, type Collection, type Db } from "mongodb";

import { getDb } from "../db/mongo";
import { decodePages, encodePages } from "../repositories/documentsRepo";
import { logger } from "../util/logger";
import type { BlobStore } from "./blobStore";
import { blobKeys } from "./keys";

interface LegacyGeneratedFile {
  _id: string;
  conversationId: string;
  mimeType?: string;
  data?: unknown;
}

interface LegacyDocumentBlob {
  _id: string;
  kind: "original" | "page_image";
  sourceSha256: string;
  page?: number;
  mimeType?: string;
  data: unknown;
}

interface LegacyDocumentPage {
  _id: string;
  sha256: string;
  extractor: string;
  page: number;
  text: string;
}

export interface LegacyCollections {
  generatedFiles: Collection<LegacyGeneratedFile>;
  documentBlobs: Collection<LegacyDocumentBlob>;
  documentPages: Collection<LegacyDocumentPage>;
}

export const LEGACY_FILE_COLLECTIONS = ["documentBlobs", "documentPages"] as const;

export function legacyCollections(db: Db): LegacyCollections {
  return {
    generatedFiles: db.collection<LegacyGeneratedFile>("generatedFiles"),
    documentBlobs: db.collection<LegacyDocumentBlob>("documentBlobs"),
    documentPages: db.collection<LegacyDocumentPage>("documentPages"),
  };
}

/** The driver returns bytes as a BSON Binary. */
function toBuffer(value: unknown): Buffer | null {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Binary) return Buffer.from(value.buffer);
  if (value instanceof Uint8Array) return Buffer.from(value);
  return null;
}

/** Whether MongoDB still holds files, looked up without reading any. */
export async function hasFilesInDatabase(legacy: LegacyCollections): Promise<boolean> {
  const idOnly = { projection: { _id: 1 } };
  const [file, blob, page] = await Promise.all([
    legacy.generatedFiles.findOne({ data: { $exists: true } }, idOnly),
    legacy.documentBlobs.findOne({}, idOnly),
    legacy.documentPages.findOne({}, idOnly),
  ]);
  return file !== null || blob !== null || page !== null;
}

/**
 * At startup: says so when files are still in MongoDB, because the documents
 * and generated files concerned cannot be opened until they are moved.
 */
export async function warnAboutFilesLeftInDatabase(): Promise<void> {
  try {
    if (await hasFilesInDatabase(legacyCollections(getDb()))) {
      logger.warn(
        "Files stored by an earlier version are still in MongoDB. The documents and generated " +
          "files concerned cannot be opened until they are moved to the file store: run " +
          "`npx tsx debug/migrateFilesToStore.ts` in backend/ (it explains the steps).",
      );
    }
  } catch (err) {
    logger.warn({ err }, "Could not check whether files are left in MongoDB");
  }
}

/**
 * `report` changes nothing. `copy` writes to the store what is not there and
 * leaves MongoDB as it is. `purge` removes from MongoDB each file whose
 * exact content has just been read back from the store, copying it first if
 * needed.
 */
export type MigrationMode = "report" | "copy" | "purge";

export interface MigrationTally {
  /** Files found in MongoDB. */
  found: number;
  /** Their size in MongoDB, in bytes (characters, for texts). */
  bytes: number;
  /** Of those, already in the store. */
  alreadyStored: number;
  /** Written to the store by this run. */
  copied: number;
  /** Removed from MongoDB by this run. */
  removed: number;
}

export interface MigrationReport {
  generatedFiles: MigrationTally;
  originals: MigrationTally;
  pageImages: MigrationTally;
  /** One per document content and extractor, whatever its number of pages. */
  texts: MigrationTally;
  /** What could not be moved, and why. Nothing listed here was removed from MongoDB. */
  problems: string[];
}

const emptyTally = (): MigrationTally => ({
  found: 0,
  bytes: 0,
  alreadyStored: 0,
  copied: 0,
  removed: 0,
});

/** Moves the files MongoDB still holds to `store`. Can be run again at any point. */
export async function migrateFilesToStore(
  legacy: LegacyCollections,
  store: BlobStore,
  mode: MigrationMode,
  progress: (line: string) => void = () => undefined,
): Promise<MigrationReport> {
  const report: MigrationReport = {
    generatedFiles: emptyTally(),
    originals: emptyTally(),
    pageImages: emptyTally(),
    texts: emptyTally(),
    problems: [],
  };

  // What the store holds already, to copy only what is missing.
  const stored = new Map<string, number>();
  for (const prefix of [blobKeys.documents, "generated/"]) {
    for (const object of await store.list(prefix)) stored.set(object.key, object.size);
  }

  /**
   * Brings one file to the store.
   * @returns whether it may be removed from MongoDB: only in `purge`, and
   *   only once the store has returned the same content.
   */
  const move = async (
    tally: MigrationTally,
    what: string,
    file: {
      key: string;
      data: Buffer;
      contentType?: string;
      /** Size counted in the report. */
      size: number;
      /** Whether the listing shows the file as stored. */
      listed: boolean;
      /** Whether what the store returned is this file. */
      same: (found: Buffer) => boolean | Promise<boolean>;
    },
  ): Promise<boolean> => {
    tally.found += 1;
    tally.bytes += file.size;
    if (mode === "report") {
      if (file.listed) tally.alreadyStored += 1;
      return false;
    }
    if (mode === "copy") {
      if (file.listed) {
        tally.alreadyStored += 1;
      } else {
        await store.put(file.key, file.data, file.contentType);
        tally.copied += 1;
      }
      return false;
    }
    const isSame = async (): Promise<boolean> => {
      const found = await store.get(file.key);
      return found !== null && (await file.same(found));
    };
    if (await isSame()) {
      tally.alreadyStored += 1;
      return true;
    }
    await store.put(file.key, file.data, file.contentType);
    tally.copied += 1;
    if (await isSame()) return true;
    report.problems.push(`${what}: the store did not return what was written; left in MongoDB.`);
    return false;
  };

  const guarded = async (what: string, task: () => Promise<void>): Promise<void> => {
    try {
      await task();
    } catch (err) {
      report.problems.push(`${what}: ${(err as Error).message}`);
    }
  };

  // --- generated files ---------------------------------------------------------
  const fileIds = await legacy.generatedFiles
    .find({ data: { $exists: true } }, { projection: { _id: 1 } })
    .toArray();
  progress(`Generated files: ${fileIds.length} in MongoDB`);
  for (const { _id } of fileIds) {
    const what = `generated file ${_id}`;
    await guarded(what, async () => {
      const file = await legacy.generatedFiles.findOne({ _id });
      if (!file || file.data === undefined) return;
      const data = toBuffer(file.data);
      if (!data) throw new Error("its `data` field does not hold bytes");
      const key = blobKeys.generatedFile(file.conversationId, file._id);
      const removable = await move(report.generatedFiles, what, {
        key,
        data,
        contentType: file.mimeType || undefined,
        size: data.byteLength,
        listed: stored.get(key) === data.byteLength,
        same: (found) => found.equals(data),
      });
      if (removable) {
        await legacy.generatedFiles.updateOne({ _id }, { $unset: { data: "" } });
        report.generatedFiles.removed += 1;
      }
    });
  }

  // --- original documents and page images ---------------------------------------
  const blobIds = await legacy.documentBlobs.find({}, { projection: { _id: 1 } }).toArray();
  progress(`Documents and page images: ${blobIds.length} in MongoDB`);
  for (const { _id } of blobIds) {
    const what = `document file ${_id}`;
    await guarded(what, async () => {
      const blob = await legacy.documentBlobs.findOne({ _id });
      if (!blob) return;
      const data = toBuffer(blob.data);
      if (!data) throw new Error("its `data` field does not hold bytes");
      let key: string;
      let tally: MigrationTally;
      if (blob.kind === "original") {
        key = blobKeys.original(blob.sourceSha256);
        tally = report.originals;
      } else if (blob.kind === "page_image" && Number.isInteger(blob.page)) {
        key = blobKeys.pageImage(blob.sourceSha256, blob.page as number);
        tally = report.pageImages;
      } else {
        throw new Error(`unknown kind ${JSON.stringify(blob.kind)}`);
      }
      const removable = await move(tally, what, {
        key,
        data,
        contentType: blob.mimeType || undefined,
        size: data.byteLength,
        listed: stored.get(key) === data.byteLength,
        same: (found) => found.equals(data),
      });
      if (removable) {
        await legacy.documentBlobs.deleteOne({ _id });
        tally.removed += 1;
      }
    });
  }

  // --- text of documents ---------------------------------------------------------
  const groups = await legacy.documentPages
    .aggregate<{ _id: { sha256: string; extractor: string } }>([
      { $group: { _id: { sha256: "$sha256", extractor: "$extractor" } } },
    ])
    .toArray();
  progress(`Texts of documents: ${groups.length} in MongoDB`);
  for (const { _id: group } of groups) {
    const what = `text of document ${group.sha256} (${group.extractor})`;
    await guarded(what, async () => {
      const pages = await legacy.documentPages
        .find({ sha256: group.sha256, extractor: group.extractor })
        .sort({ page: 1 })
        .toArray();
      if (pages.length === 0) return;
      if (!pages.every((page, i) => page.page === i + 1 && typeof page.text === "string")) {
        throw new Error("its pages are not numbered 1, 2, 3, …; left in MongoDB");
      }
      const texts = pages.map((page) => page.text);
      const key = blobKeys.text(group.sha256, group.extractor);
      const removable = await move(report.texts, what, {
        key,
        data: await encodePages(texts),
        contentType: "application/gzip",
        size: texts.reduce((n, text) => n + text.length, 0),
        listed: stored.has(key),
        same: async (found) => {
          const kept = await decodePages(key, found).catch(() => null);
          return (
            kept !== null && kept.length === texts.length && kept.every((t, i) => t === texts[i])
          );
        },
      });
      if (removable) {
        await legacy.documentPages.deleteMany({
          sha256: group.sha256,
          extractor: group.extractor,
        });
        report.texts.removed += 1;
      }
    });
  }

  return report;
}
