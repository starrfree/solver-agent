/**
 * A file store belongs to one database, and a database to one file store.
 *
 * The records in MongoDB say which files exist; the store has their bytes.
 * The cleanup deletes from the store every document no record refers to
 * (`documents/sweep.ts`), at each start and every hour. A server started
 * with the database of one installation and the store of another would
 * therefore delete, within seconds, every document of the other. And a
 * server started with its database and a second, empty store would write
 * new files where the first server never looks.
 *
 * So the two are tied together the first time they are used: the same
 * identifier is written in the store (the object `installation.json`) and in
 * the database (the record `fileStore` of the collection `installation`),
 * and the server does not start when they disagree.
 */
import { randomUUID } from "node:crypto";

import type { Collection } from "mongodb";

import { getDb } from "../db/mongo";
import { logger } from "../util/logger";
import type { BlobStore } from "./blobStore";
import { blobKeys } from "./keys";
import { blobStore, StorageConfigError } from "./index";

/** The object that says which database the files of a store belong to. */
export const STORE_MARKER_KEY = "installation.json";

export const INSTALLATION_COLLECTION = "installation";

export interface InstallationRecord {
  _id: "fileStore";
  /** The identifier written in `installation.json` in the store. */
  storeId: string;
  createdAt: Date;
  /**
   * Set once the identifier has been read back from the store. A record
   * without it is a first start that was interrupted before the store was
   * marked, and is simply finished at the next start.
   */
  confirmedAt?: Date;
}

export interface FileStoreBindingOptions {
  /** For the messages. */
  databaseName: string;
  /** Whether the database has records of files (documents, generated files). */
  hasFileRecords: () => Promise<boolean>;
  /** Check only: an unused store and a new database are left as they are. */
  readOnly?: boolean;
}

type InstallationRecords = Pick<
  Collection<InstallationRecord>,
  "findOne" | "insertOne" | "updateOne"
>;

const isDuplicateKey = (err: unknown): boolean => (err as { code?: number })?.code === 11000;

async function readMarker(store: BlobStore): Promise<string | null> {
  const data = await store.get(STORE_MARKER_KEY);
  if (!data) return null;
  try {
    const id = (JSON.parse(data.toString("utf8")) as { id?: unknown }).id;
    if (typeof id === "string" && id.length > 0) return id;
  } catch {
    // Reported below.
  }
  throw new StorageConfigError(
    `${STORE_MARKER_KEY} in the file store (${store.description}) cannot be read. It says which ` +
      "database the files belong to; restore it, or use another store.",
  );
}

async function holdsFiles(store: BlobStore): Promise<boolean> {
  for (const prefix of [blobKeys.documents, "generated/"]) {
    if ((await store.list(prefix)).length > 0) return true;
  }
  return false;
}

/**
 * Ties the store and the database together when neither has been used with
 * another, and refuses (`StorageConfigError`) every other combination.
 *
 * @returns "unbound" only with `readOnly`, when there was nothing to check.
 */
export async function bindFileStore(
  records: InstallationRecords,
  store: BlobStore,
  options: FileStoreBindingOptions,
): Promise<"bound" | "unbound"> {
  const where = `the file store (${store.description})`;
  const database = `the database ${options.databaseName}`;
  const marker = await readMarker(store);
  const record = await records.findOne({ _id: "fileStore" });

  const confirm = async (): Promise<void> => {
    if (options.readOnly) return;
    await records.updateOne(
      { _id: "fileStore", confirmedAt: { $exists: false } },
      { $set: { confirmedAt: new Date() } },
    );
  };

  if (marker !== null) {
    if (record?.storeId === marker) {
      if (!record.confirmedAt) await confirm();
      return "bound";
    }
    throw new StorageConfigError(
      `${where} holds the files of another database, not of ${database}` +
        (record ? ", whose files are in another store" : "") +
        ". Two databases cannot share a file store: the cleanup of each would delete the " +
        "documents of the other. Give this database a store of its own (another directory " +
        "in FILE_STORAGE_DIR), or set MONGODB_URI and MONGODB_DB to the database this store " +
        "belongs to.",
    );
  }

  if (await holdsFiles(store)) {
    throw new StorageConfigError(
      `${where} holds files, but no ${STORE_MARKER_KEY} that says which database they belong to. ` +
        "Use an empty directory" +
        (record ? `, or the store ${database} has used so far.` : "."),
    );
  }
  if (record?.confirmedAt && (await options.hasFileRecords())) {
    throw new StorageConfigError(
      `${database} keeps its files in another store, and ${where} is empty. A database has one ` +
        "file store: set FILE_STORAGE_DIR to the one it has used so far. To move to " +
        `this one, copy everything the other holds into it, ${STORE_MARKER_KEY} included.`,
    );
  }
  if (options.readOnly) return "unbound";

  let storeId = record?.storeId;
  if (!storeId) {
    // Two servers starting at once must agree: the first record wins.
    try {
      await records.insertOne({ _id: "fileStore", storeId: randomUUID(), createdAt: new Date() });
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
    }
    storeId = (await records.findOne({ _id: "fileStore" }))?.storeId;
    if (!storeId) {
      throw new Error("The record that ties the database to its file store was not written.");
    }
  }
  const content = {
    id: storeId,
    database: options.databaseName,
    createdAt: new Date().toISOString(),
  };
  await store.putIfAbsent(
    STORE_MARKER_KEY,
    Buffer.from(`${JSON.stringify(content, null, 2)}\n`, "utf8"),
    "application/json",
  );
  if ((await readMarker(store)) !== storeId) {
    throw new StorageConfigError(
      `${where} was taken by another database while this server started. Use another store.`,
    );
  }
  await confirm();
  logger.info(
    { store: store.description, database: options.databaseName },
    "File store tied to the database",
  );
  return "bound";
}

/** The check of the server and of the migration script, on the configured store and database. */
export async function bindConfiguredFileStore(
  options: { readOnly?: boolean } = {},
): Promise<"bound" | "unbound"> {
  const db = getDb();
  const idOnly = { projection: { _id: 1 } };
  return bindFileStore(db.collection<InstallationRecord>(INSTALLATION_COLLECTION), blobStore(), {
    databaseName: db.databaseName,
    readOnly: options.readOnly,
    hasFileRecords: async () =>
      (await db.collection("documents").findOne({}, idOnly)) !== null ||
      (await db.collection("generatedFiles").findOne({}, idOnly)) !== null,
  });
}
