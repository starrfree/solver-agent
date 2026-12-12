/**
 * The file store: the two kinds of store (a directory, memory for the
 * tests) do the same thing (one contract, run against each), the settings
 * name the directory, and the files left in MongoDB by earlier versions are
 * moved without losing any.
 */
import "../../documents/__tests__/testEnv";

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";

import { Binary, type Collection } from "mongodb";

import { MemoryCollection } from "../../documents/__tests__/memoryDb";
import { decodePages, encodePages } from "../../repositories/documentsRepo";
import { bindFileStore, STORE_MARKER_KEY, type InstallationRecord } from "../binding";
import { deleteBlobsWithPrefix } from "../blobStore";
import { checkBlobStoreContract } from "../contract";
import { blobKeys, createBlobStore, documentHashOfKey, StorageConfigError } from "../index";
import {
  hasFilesInDatabase,
  migrateFilesToStore,
  type LegacyCollections,
} from "../legacy";
import { LocalBlobStore } from "../localBlobStore";
import { MemoryBlobStore } from "../memoryBlobStore";

const CONTRACT_CHECKS = 11;

describe("file store in memory", () => {
  it("meets the contract", async () => {
    const passed = await checkBlobStoreContract(new MemoryBlobStore(), "contract/run/");
    assert.equal(passed.length, CONTRACT_CHECKS);
  });
});

describe("file store in a directory", () => {
  let dir: string;
  let store: LocalBlobStore;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "solver-files-"));
    store = new LocalBlobStore(dir);
    await store.check();
  });
  after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("meets the contract", async () => {
    const passed = await checkBlobStoreContract(store, "contract/run/");
    assert.equal(passed.length, CONTRACT_CHECKS);
  });

  it("keeps one file per object, where the key says", async () => {
    await store.put("documents/abc/original", Buffer.from("the file"));
    assert.equal(
      await fs.readFile(path.join(dir, "documents", "abc", "original"), "utf8"),
      "the file",
    );
    // Another server process on the same directory finds it.
    const reopened = new LocalBlobStore(dir);
    assert.equal((await reopened.get("documents/abc/original"))?.toString(), "the file");
  });

  it("leaves no temporary file and no empty directory behind", async () => {
    await store.put("generated/conv/file-1", Buffer.from("1"));
    await store.putIfAbsent("generated/conv/file-2", Buffer.from("2"));
    await store.putIfAbsent("generated/conv/file-2", Buffer.from("again"));
    await store.copy("generated/conv/file-1", "generated/other/file-3");
    assert.deepEqual(await fs.readdir(path.join(dir, ".tmp")), []);

    assert.equal(await deleteBlobsWithPrefix(store, "generated/"), 3);
    assert.deepEqual(await fs.readdir(dir), [".tmp"]);
  });

  it("does not list what is not an object", async () => {
    await store.put("documents/abc/original", Buffer.from("x"));
    await fs.writeFile(path.join(dir, "documents", ".DS_Store"), "finder");
    assert.deepEqual(
      (await store.list("documents/")).map((o) => o.key),
      ["documents/abc/original"],
    );
  });

  it("cannot be made to read or write outside its directory", async () => {
    const outside = path.join(path.dirname(dir), `${path.basename(dir)}-outside`);
    await fs.writeFile(outside, "not ours");
    try {
      const escape = `../${path.basename(outside)}`;
      await assert.rejects(store.get(escape), /Invalid storage key/);
      await assert.rejects(store.put(escape, Buffer.from("x")), /Invalid storage key/);
      await assert.rejects(store.delete(escape), /Invalid storage key/);
      await assert.rejects(store.copy("a", escape), /Invalid storage key/);
      await assert.rejects(store.list("../"), /Invalid storage prefix/);
      assert.equal(await fs.readFile(outside, "utf8"), "not ours");
    } finally {
      await fs.rm(outside, { force: true });
    }
  });

  it("fails its check when the directory cannot be made", async () => {
    await fs.writeFile(path.join(dir, "a-file"), "x");
    await assert.rejects(new LocalBlobStore(path.join(dir, "a-file", "below")).check());
  });
});

describe("choice of the file store", () => {
  it("is the directory FILE_STORAGE_DIR names", () => {
    const store = createBlobStore({ FILE_STORAGE_DIR: "data/files" });
    assert.ok(store instanceof LocalBlobStore);
    assert.equal(store.description, `directory ${path.resolve("data/files")}`);
  });

  it("is refused without a directory", () => {
    assert.throws(() => createBlobStore({}), (err: Error) => {
      assert.ok(err instanceof StorageConfigError);
      assert.match(err.message, /set FILE_STORAGE_DIR/);
      return true;
    });
    assert.throws(() => createBlobStore({ FILE_STORAGE_DIR: "  " }), /set FILE_STORAGE_DIR/);
  });
});

describe("keys of stored files", () => {
  const sha = "ab".repeat(32);

  it("are plain paths, whatever the extractor is called", async () => {
    const keys = [
      blobKeys.original(sha),
      blobKeys.text(sha, "pymupdf-1.26.3/text-v1"),
      blobKeys.text(sha, "text v2 (é)"),
      blobKeys.pageImage(sha, 12),
      blobKeys.generatedFile("conv_1", "file_2"),
    ];
    assert.deepEqual(keys, [
      `documents/${sha}/original`,
      `documents/${sha}/text/pymupdf-1%2E26%2E3%2Ftext-v1.json.gz`,
      `documents/${sha}/text/text%20v2%20%28%E9%29.json.gz`,
      `documents/${sha}/pages/12`,
      "generated/conv_1/file_2",
    ]);
    const store = new MemoryBlobStore();
    for (const key of keys) await store.put(key, Buffer.from("x"));
    assert.equal((await store.list(blobKeys.document(sha))).length, 4);
    assert.equal((await store.list(blobKeys.pageImages(sha))).length, 1);
    assert.equal((await store.list(blobKeys.generated("conv_1"))).length, 1);
  });

  it("keep two extractors, and two conversations, apart", () => {
    assert.notEqual(blobKeys.text(sha, "a/b"), blobKeys.text(sha, "a%2Fb"));
    assert.notEqual(blobKeys.text(sha, "a.b"), blobKeys.text(sha, "a_b"));
    assert.ok(!blobKeys.generatedFile("conv_10", "f").startsWith(blobKeys.generated("conv_1")));
  });

  it("name the content a document object belongs to", () => {
    assert.equal(documentHashOfKey(blobKeys.original(sha)), sha);
    assert.equal(documentHashOfKey(blobKeys.pageImage(sha, 3)), sha);
    assert.equal(documentHashOfKey("generated/conv/file"), null);
  });
});

describe("moving the files an earlier version left in MongoDB", () => {
  const sha = "cd".repeat(32);
  const otherSha = "ef".repeat(32);
  const extractor = "pymupdf-1.26.3/text-v1";
  const pdf = Buffer.from("%PDF-1.4 the original file");
  const pageImage = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const plot = Buffer.from("a plot produced by a computation");

  let generatedFiles: MemoryCollection;
  let documentBlobs: MemoryCollection;
  let documentPages: MemoryCollection;
  let legacy: LegacyCollections;
  let store: MemoryBlobStore;

  beforeEach(async () => {
    generatedFiles = new MemoryCollection();
    documentBlobs = new MemoryCollection();
    documentPages = new MemoryCollection();
    legacy = {
      generatedFiles: generatedFiles as unknown as Collection<never>,
      documentBlobs: documentBlobs as unknown as Collection<never>,
      documentPages: documentPages as unknown as Collection<never>,
    } as unknown as LegacyCollections;
    store = new MemoryBlobStore();

    await generatedFiles.insertOne({
      _id: "file_old",
      ledgerId: "ledger_1",
      conversationId: "conv_1",
      entryId: "entry_1",
      name: "plot.png",
      mimeType: "image/png",
      size: plot.byteLength,
      data: plot,
      createdAt: new Date("2026-10-01T00:00:00Z"),
    });
    // Created by the present version: its bytes are in the store already.
    await generatedFiles.insertOne({
      _id: "file_new",
      ledgerId: "ledger_1",
      conversationId: "conv_1",
      entryId: "entry_2",
      name: "table.csv",
      mimeType: "text/csv",
      size: 3,
      createdAt: new Date("2026-11-01T00:00:00Z"),
    });
    await store.put(blobKeys.generatedFile("conv_1", "file_new"), Buffer.from("a,b"));

    await documentBlobs.insertOne({
      _id: `original:${sha}`,
      kind: "original",
      sourceSha256: sha,
      mimeType: "application/pdf",
      size: pdf.byteLength,
      sha256: sha,
      data: pdf,
    });
    await documentBlobs.insertOne({
      _id: `page:${sha}:2`,
      kind: "page_image",
      sourceSha256: sha,
      page: 2,
      mimeType: "image/png",
      size: pageImage.byteLength,
      sha256: "unused",
      data: pageImage,
    });
    // Inserted out of order, as nothing guarantees the order of the records.
    for (const page of [2, 1, 3]) {
      await documentPages.insertOne({
        _id: `${sha}:${extractor}:${page}`,
        sha256: sha,
        extractor,
        page,
        text: `Text of page ${page} — ∫ f(x) dx`,
      });
    }
    await documentPages.insertOne({
      _id: `${otherSha}:text-v1:1`,
      sha256: otherSha,
      extractor: "text-v1",
      page: 1,
      text: "A text file.",
    });
  });

  const storedText = async (hash: string, by: string): Promise<string[] | null> => {
    const key = blobKeys.text(hash, by);
    const data = await store.get(key);
    return data ? decodePages(key, data) : null;
  };

  it("reports without changing anything", async () => {
    assert.equal(await hasFilesInDatabase(legacy), true);
    const keysBefore = store.keys();
    const report = await migrateFilesToStore(legacy, store, "report");

    assert.deepEqual(report.problems, []);
    assert.deepEqual(
      [report.generatedFiles.found, report.originals.found, report.pageImages.found, report.texts.found],
      [1, 1, 1, 2],
    );
    assert.equal(report.generatedFiles.bytes, plot.byteLength);
    assert.equal(report.originals.bytes, pdf.byteLength);
    for (const tally of [report.generatedFiles, report.originals, report.pageImages, report.texts]) {
      assert.deepEqual([tally.alreadyStored, tally.copied, tally.removed], [0, 0, 0]);
    }
    assert.deepEqual(store.keys(), keysBefore);
    assert.equal(documentBlobs.docs.length, 2);
    assert.equal(documentPages.docs.length, 4);
    assert.ok(generatedFiles.docs.find((d) => d._id === "file_old")!.data instanceof Binary);
  });

  it("copies everything to the store and leaves MongoDB as it was", async () => {
    const report = await migrateFilesToStore(legacy, store, "copy");
    assert.deepEqual(report.problems, []);
    assert.deepEqual(
      [report.generatedFiles.copied, report.originals.copied, report.pageImages.copied, report.texts.copied],
      [1, 1, 1, 2],
    );

    assert.deepEqual(store.keys(), [
      blobKeys.original(sha),
      blobKeys.pageImage(sha, 2),
      blobKeys.text(sha, extractor),
      blobKeys.text(otherSha, "text-v1"),
      blobKeys.generatedFile("conv_1", "file_new"),
      blobKeys.generatedFile("conv_1", "file_old"),
    ].sort());
    assert.ok((await store.get(blobKeys.original(sha)))?.equals(pdf));
    assert.ok((await store.get(blobKeys.pageImage(sha, 2)))?.equals(pageImage));
    assert.ok((await store.get(blobKeys.generatedFile("conv_1", "file_old")))?.equals(plot));
    assert.equal((await store.get(blobKeys.generatedFile("conv_1", "file_new")))?.toString(), "a,b");
    assert.deepEqual(await storedText(sha, extractor), [
      "Text of page 1 — ∫ f(x) dx",
      "Text of page 2 — ∫ f(x) dx",
      "Text of page 3 — ∫ f(x) dx",
    ]);
    assert.deepEqual(await storedText(otherSha, "text-v1"), ["A text file."]);

    // MongoDB is untouched: the version still running reads from it.
    assert.equal(documentBlobs.docs.length, 2);
    assert.equal(documentPages.docs.length, 4);
    assert.ok(generatedFiles.docs.find((d) => d._id === "file_old")!.data instanceof Binary);
    assert.equal(await hasFilesInDatabase(legacy), true);

    // A second run finds everything in place and writes nothing.
    const again = await migrateFilesToStore(legacy, store, "copy");
    assert.deepEqual(
      [again.generatedFiles.copied, again.originals.copied, again.pageImages.copied, again.texts.copied],
      [0, 0, 0, 0],
    );
    assert.deepEqual(
      [again.generatedFiles.alreadyStored, again.originals.alreadyStored, again.pageImages.alreadyStored, again.texts.alreadyStored],
      [1, 1, 1, 2],
    );
  });

  it("purges MongoDB of what the store holds, and only of that", async () => {
    await migrateFilesToStore(legacy, store, "copy");
    // Uploaded to the old version after the copy.
    const late = Buffer.from("uploaded after the copy");
    await documentBlobs.insertOne({
      _id: `original:${otherSha}`,
      kind: "original",
      sourceSha256: otherSha,
      mimeType: "text/plain",
      size: late.byteLength,
      sha256: otherSha,
      data: late,
    });

    const report = await migrateFilesToStore(legacy, store, "purge");
    assert.deepEqual(report.problems, []);
    assert.deepEqual([report.originals.alreadyStored, report.originals.copied, report.originals.removed], [1, 1, 2]);
    assert.deepEqual([report.generatedFiles.alreadyStored, report.generatedFiles.removed], [1, 1]);
    assert.deepEqual([report.pageImages.removed, report.texts.removed], [1, 2]);

    assert.equal(await hasFilesInDatabase(legacy), false);
    assert.deepEqual(documentBlobs.docs, []);
    assert.deepEqual(documentPages.docs, []);
    // The records of generated files stay, without their bytes.
    assert.equal(generatedFiles.docs.length, 2);
    const record = generatedFiles.docs.find((d) => d._id === "file_old")!;
    assert.equal("data" in record, false);
    assert.equal(record.name, "plot.png");

    assert.ok((await store.get(blobKeys.original(otherSha)))?.equals(late));
    assert.ok((await store.get(blobKeys.generatedFile("conv_1", "file_old")))?.equals(plot));

    // Nothing is left to do.
    const again = await migrateFilesToStore(legacy, store, "purge");
    assert.deepEqual(
      [again.generatedFiles.found, again.originals.found, again.pageImages.found, again.texts.found],
      [0, 0, 0, 0],
    );
  });

  it("replaces what the store holds under a key when it is not the file in MongoDB", async () => {
    await store.put(blobKeys.original(sha), Buffer.from("truncated"));
    await store.put(blobKeys.pageImage(sha, 2), Buffer.from(pageImage).fill(7));
    await store.put(blobKeys.text(sha, extractor), await encodePages(["only one page"]));

    const report = await migrateFilesToStore(legacy, store, "purge");
    assert.deepEqual(report.problems, []);
    assert.ok((await store.get(blobKeys.original(sha)))?.equals(pdf));
    assert.ok((await store.get(blobKeys.pageImage(sha, 2)))?.equals(pageImage));
    assert.equal((await storedText(sha, extractor))?.length, 3);
    assert.deepEqual(documentBlobs.docs, []);
  });

  it("keeps in MongoDB what the store does not return as written", async () => {
    /** A store that loses the original documents. */
    class LossyStore extends MemoryBlobStore {
      override async put(key: string, data: Buffer): Promise<void> {
        await super.put(key, key.endsWith("/original") ? Buffer.from("garbled") : data);
      }
    }
    store = new LossyStore();
    const report = await migrateFilesToStore(legacy, store, "purge");

    assert.equal(report.problems.length, 1);
    assert.match(report.problems[0], /did not return what was written; left in MongoDB/);
    assert.equal(report.originals.removed, 0);
    assert.deepEqual(documentBlobs.docs.map((d) => d._id), [`original:${sha}`]);
    // The rest went through.
    assert.deepEqual(documentPages.docs, []);
    assert.equal(report.pageImages.removed, 1);
  });

  it("keeps going past a file it cannot move, and says which", async () => {
    await documentPages.insertOne({
      _id: `${otherSha}:gap:3`,
      sha256: otherSha,
      extractor: "gap",
      page: 3,
      text: "page 3 of a text whose pages 1 and 2 are missing",
    });
    await generatedFiles.insertOne({
      _id: "file_odd",
      conversationId: "conv_2",
      name: "odd",
      data: "not bytes",
    });
    /** A store that fails on one key. */
    class FailingStore extends MemoryBlobStore {
      override async put(key: string, data: Buffer): Promise<void> {
        if (key === blobKeys.pageImage(sha, 2)) throw new Error("503 from the store");
        await super.put(key, data);
      }
    }
    store = new FailingStore();
    const report = await migrateFilesToStore(legacy, store, "purge");

    assert.equal(report.problems.length, 3);
    assert.ok(report.problems.some((p) => /generated file file_odd: its `data` field does not hold bytes/.test(p)));
    assert.ok(report.problems.some((p) => p.includes(`document file page:${sha}:2: 503 from the store`)));
    assert.ok(report.problems.some((p) => /\(gap\): its pages are not numbered 1, 2, 3/.test(p)));

    assert.deepEqual(documentBlobs.docs.map((d) => d._id), [`page:${sha}:2`]);
    assert.deepEqual(documentPages.docs.map((d) => d._id), [`${otherSha}:gap:3`]);
    assert.equal(generatedFiles.docs.find((d) => d._id === "file_odd")!.data, "not bytes");
    assert.equal(await store.exists(blobKeys.text(otherSha, "gap")), false);
    assert.equal(report.originals.removed, 1);
    assert.equal(await hasFilesInDatabase(legacy), true);
  });
});

describe("a file store belongs to one database", () => {
  const sha = "ab".repeat(32);

  /** A database: its record of the store it uses, and whether it has records of files. */
  function database(name: string, withFiles = false) {
    const records = new MemoryCollection();
    return {
      records,
      withFiles,
      start(store: MemoryBlobStore, readOnly = false) {
        return bindFileStore(records as unknown as Collection<InstallationRecord>, store, {
          databaseName: name,
          hasFileRecords: async () => this.withFiles,
          readOnly,
        });
      },
    };
  }

  const markerOf = async (store: MemoryBlobStore): Promise<string> =>
    (JSON.parse((await store.get(STORE_MARKER_KEY))!.toString("utf8")) as { id: string }).id;

  it("ties a database to the empty store it is first started with, and starts again", async () => {
    const store = new MemoryBlobStore();
    const production = database("production", true);
    assert.equal(await production.start(store), "bound");
    const record = await production.records.findOne({ _id: "fileStore" });
    assert.equal(await markerOf(store), record?.storeId);
    assert.ok(record?.confirmedAt instanceof Date);

    await store.put(blobKeys.original(sha), Buffer.from("a document"));
    assert.equal(await production.start(store), "bound");
    assert.equal(await markerOf(store), record?.storeId);
  });

  it("refuses the store of another database, and leaves both as they are", async () => {
    const store = new MemoryBlobStore();
    await database("production", true).start(store);
    await store.put(blobKeys.original(sha), Buffer.from("a document of production"));
    const before = store.keys();

    const development = database("development");
    await assert.rejects(development.start(store), (err: Error) => {
      assert.ok(err instanceof StorageConfigError);
      assert.match(err.message, /holds the files of another database, not of the database development/);
      return true;
    });
    assert.deepEqual(store.keys(), before);
    assert.equal(await development.records.countDocuments({}), 0);
  });

  it("refuses a store other than the one the database is tied to", async () => {
    const production = database("production", true);
    await production.start(new MemoryBlobStore());
    const other = new MemoryBlobStore();
    await database("other", true).start(other);

    await assert.rejects(production.start(other), /whose files are in another store/);
  });

  it("refuses a store that holds files nobody marked", async () => {
    for (const key of [blobKeys.original(sha), blobKeys.generatedFile("conv_1", "file_1")]) {
      const store = new MemoryBlobStore();
      await store.put(key, Buffer.from("of unknown origin"));
      await assert.rejects(database("new").start(store), /holds files, but no installation\.json/);
      assert.deepEqual(store.keys(), [key]);
    }
  });

  it("refuses an empty store for a database whose files are elsewhere", async () => {
    const production = database("production", true);
    await production.start(new MemoryBlobStore());

    const empty = new MemoryBlobStore();
    await assert.rejects(production.start(empty), /keeps its files in another store/);
    assert.deepEqual(empty.keys(), []);

    // Without any record of a file there is nothing to lose: the new store is taken.
    production.withFiles = false;
    assert.equal(await production.start(empty), "bound");
    const record = await production.records.findOne({ _id: "fileStore" });
    assert.equal(await markerOf(empty), record?.storeId);
  });

  it("finishes a first start that was interrupted before the store was marked", async () => {
    const production = database("production", true);
    await production.records.insertOne({ _id: "fileStore", storeId: "store-1", createdAt: new Date() });
    const store = new MemoryBlobStore();

    assert.equal(await production.start(store), "bound");
    assert.equal(await markerOf(store), "store-1");
    assert.ok((await production.records.findOne({ _id: "fileStore" }))?.confirmedAt);
  });

  it("writes nothing when asked only to check", async () => {
    const store = new MemoryBlobStore();
    const production = database("production", true);
    assert.equal(await production.start(store, true), "unbound");
    assert.deepEqual(store.keys(), []);
    assert.equal(await production.records.countDocuments({}), 0);

    await production.start(store);
    assert.equal(await production.start(store, true), "bound");
    await assert.rejects(database("development").start(store, true), /another database/);
  });

  it("gives two servers that start at once the same answer", async () => {
    const store = new MemoryBlobStore();
    const production = database("production", true);
    assert.deepEqual(await Promise.all([production.start(store), production.start(store)]), [
      "bound",
      "bound",
    ]);
    assert.equal(await production.records.countDocuments({}), 1);
    assert.equal(
      await markerOf(store),
      (await production.records.findOne({ _id: "fileStore" }))?.storeId,
    );
  });

  it("refuses a store whose mark cannot be read", async () => {
    const store = new MemoryBlobStore();
    await store.put(STORE_MARKER_KEY, Buffer.from("not json"));
    await assert.rejects(database("production").start(store), /installation\.json .* cannot be read/);
  });
});
