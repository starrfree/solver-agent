/**
 * Where the bytes of files are kept: the documents users attach (the
 * original file, its text, the page images given to models) and the files
 * computations produce. MongoDB holds the records that describe them, never
 * their content.
 *
 * A store maps keys to bytes. Keys are paths of plain segments
 * (`documents/<sha256>/original`): see `keys.ts`. The two stores (a local
 * directory, memory for the tests) behave the same;
 * `checkBlobStoreContract` in `contract.ts` says how, and is run against
 * each.
 */

export interface BlobInfo {
  key: string;
  /** Size in bytes. */
  size: number;
  /**
   * Changes each time the key is written. Passed to `delete` to delete an
   * object only if it has not been written since it was listed.
   */
  version: string;
}

export interface BlobStore {
  /** What the store is, for the logs: `directory /path`. */
  readonly description: string;

  /**
   * Checks that the store can be used.
   * @throws with a message that says what is wrong.
   */
  check(): Promise<void>;

  /** Writes the object, replacing the one under this key if there is one. */
  put(key: string, data: Buffer, contentType?: string): Promise<void>;

  /**
   * Writes the object unless one exists under this key. Of two calls made at
   * the same moment, exactly one writes.
   * @returns whether this call wrote it.
   */
  putIfAbsent(key: string, data: Buffer, contentType?: string): Promise<boolean>;

  /** The bytes of the object, or `null` when there is none. */
  get(key: string): Promise<Buffer | null>;

  exists(key: string): Promise<boolean>;

  /**
   * Copies an object under another key, replacing what is there.
   * @returns `false` when there is nothing to copy.
   */
  copy(from: string, to: string): Promise<boolean>;

  /**
   * Deletes the object. Nothing happens when there is none, nor, with
   * `ifVersion`, when the object has been written since it had that version.
   */
  delete(key: string, ifVersion?: string): Promise<void>;

  /** The objects whose key starts with `prefix`, in the order of their keys. */
  list(prefix: string): Promise<BlobInfo[]>;
}

const SEGMENT = /^[A-Za-z0-9._%-]+$/;

function validSegments(segments: string[]): boolean {
  return (
    segments.length > 0 &&
    // No segment starts with a dot: that excludes `.` and `..`, and leaves
    // such names to the stores (temporary files of the local one).
    segments.every((s) => SEGMENT.test(s) && !s.startsWith("."))
  );
}

/**
 * Refuses a key that is not a path of plain segments. Keys are built from
 * ids and hashes, so this never fails in practice; it is what keeps a key
 * from naming a file outside the directory of a local store.
 */
export function assertBlobKey(key: string): void {
  if (!validSegments(key.split("/"))) {
    throw new Error(`Invalid storage key: ${JSON.stringify(key)}`);
  }
}

/** A prefix is a key, complete or not, that may end with `/`. */
export function assertBlobPrefix(prefix: string): void {
  const body = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  if (!validSegments(body.split("/"))) {
    throw new Error(`Invalid storage prefix: ${JSON.stringify(prefix)}`);
  }
}

/** Runs `task` on every item, at most `limit` at a time. */
export async function forEachLimited<T>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await task(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** How many deletions are sent to the store at a time. */
const DELETE_CONCURRENCY = 16;

/**
 * Deletes every object whose key starts with `prefix`.
 * @returns how many there were.
 */
export async function deleteBlobsWithPrefix(store: BlobStore, prefix: string): Promise<number> {
  const objects = await store.list(prefix);
  await forEachLimited(objects, DELETE_CONCURRENCY, (object) => store.delete(object.key));
  return objects.length;
}

/**
 * Deletes the listed objects, each only if it has not been written since it
 * was listed.
 */
export async function deleteListedBlobs(
  store: BlobStore,
  objects: readonly BlobInfo[],
): Promise<void> {
  await forEachLimited(objects, DELETE_CONCURRENCY, (object) =>
    store.delete(object.key, object.version),
  );
}
