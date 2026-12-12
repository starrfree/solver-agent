import { env } from "../config/env";
import { logger } from "../util/logger";
import type { BlobStore } from "./blobStore";
import { LocalBlobStore } from "./localBlobStore";

export type { BlobInfo, BlobStore } from "./blobStore";
export { deleteBlobsWithPrefix, deleteListedBlobs, forEachLimited } from "./blobStore";
export { blobKeys, documentHashOfKey } from "./keys";

/** Thrown when the settings do not say, or say wrongly, where files are stored. */
export class StorageConfigError extends Error {
  constructor(message: string) {
    super(`Invalid file storage configuration: ${message}`);
    this.name = "StorageConfigError";
  }
}

/** The settings that choose the store; `env` in the server, a literal in the tests. */
export interface StorageSettings {
  FILE_STORAGE_DIR?: string;
}

/** The store the settings ask for: the directory `FILE_STORAGE_DIR`. */
export function createBlobStore(settings: StorageSettings): BlobStore {
  const dir = settings.FILE_STORAGE_DIR?.trim();
  if (!dir) {
    throw new StorageConfigError(
      "set FILE_STORAGE_DIR to the directory that holds the files (attached documents, " +
        "files produced by computations), e.g. FILE_STORAGE_DIR=data/files.",
    );
  }
  return new LocalBlobStore(dir);
}

let current: BlobStore | null = null;

/** The store files are kept in. */
export function blobStore(): BlobStore {
  current ??= createBlobStore({ FILE_STORAGE_DIR: env.FILE_STORAGE_DIR });
  return current;
}

/** Replaces the store. For the tests, which use one in memory. */
export function setBlobStore(store: BlobStore | null): void {
  current = store;
}

/**
 * Called once at startup: chooses the store and checks that it can be used,
 * so that a directory that cannot be written to stops the server with an
 * explanation instead of failing the first upload.
 */
export async function initBlobStore(): Promise<BlobStore> {
  const store = blobStore();
  try {
    await store.check();
  } catch (err) {
    throw new StorageConfigError((err as Error).message);
  }
  logger.info({ store: store.description }, "File storage ready");
  return store;
}
