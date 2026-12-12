/**
 * Attached documents: what is accepted, how it is cut into pages, and what a
 * model is given of it.
 *
 * The plain functions (type detection, the cut into pages, the search, the
 * quote check, the helpers of a fork) are tested directly. Uploading,
 * attaching, reading and deleting go through the real repositories against
 * an in-memory database (`memoryDb.ts`).
 *
 * PDFs are converted for real, by PyMuPDF in a subprocess, when the Python
 * interpreter of the sandbox (`PYTHON_BIN`) has it; those tests are skipped,
 * with the reason, when it does not.
 *
 * What is NOT covered here: the HTTP routes and what the agents do with the
 * document tools (see `agents/__tests__`).
 */
import "./testEnv";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { before, beforeEach, describe, test, type TestContext } from "node:test";

import { env } from "../../config/env";
import type { DocumentAccess, LedgerEntry, StoredDocument } from "../../db/types";
import { runPython } from "../../python/runner";
import { documentsRepo } from "../../repositories/documentsRepo";
import { blobKeys, setBlobStore } from "../../storage";
import { MemoryBlobStore } from "../../storage/memoryBlobStore";
import { ConflictError, HttpError, ToolError } from "../../util/errors";
import {
  expandDocumentReads,
  hashPageTexts,
  readDocumentText,
  requireConversationDocument,
  searchDocuments,
  viewDocumentPage,
} from "../access";
import { commitAttachment, prepareAttachment } from "../attach";
import {
  ACCEPTED_EXTENSIONS,
  cleanDocumentName,
  detectDocumentType,
  DocumentRejection,
  imageDimensions,
} from "../detect";
import { copyDocumentsForFork, documentIdRemapper, selectForkDocuments } from "../forkDocuments";
import { ingestUpload } from "../ingest";
import { resolveInputDocuments, sandboxFileName } from "../inputFiles";
import { formatBytes } from "../bytes";
import { buildDocumentManifest } from "../manifest";
import { getPageImage } from "../pageImages";
import { converterMissingMessage } from "../pdf";
import { checkQuote, normalizeForQuote } from "../quotes";
import { searchPages, tokenize, type SearchablePage } from "../search";
import { deleteConversationDocuments, sweepDocuments } from "../sweep";
import {
  decodeTextFile,
  extractTextOutline,
  splitIntoPages,
  TEXT_EXTRACTOR,
  TEXT_PAGE_CHARS,
} from "../textPages";
import { installMemoryDb, makePdf } from "./memoryDb";

const db = installMemoryDb();
beforeEach(() => db.reset());

const ALICE = "github:1001";
const BOB = "github:1002";

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

/** A 1x1 PNG. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

/** A text of `lines` numbered lines of `width` characters each (newline included). */
function numberedLines(lines: number, width = 80): string {
  return Array.from({ length: lines }, (_, i) => `line ${i + 1} `.padEnd(width - 1, ".") + "\n").join("");
}

const rejects = (fn: () => unknown, message: RegExp, status?: number) =>
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof DocumentRejection, `expected a DocumentRejection, got ${String(err)}`);
    assert.match(err.message, message);
    if (status !== undefined) assert.equal(err.status, status);
    return true;
  });

const rejectsAsync = (promise: Promise<unknown>, message: RegExp, status?: number) =>
  assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof DocumentRejection, `expected a DocumentRejection, got ${String(err)}`);
    assert.match(err.message, message);
    if (status !== undefined) assert.equal(err.status, status);
    return true;
  });

const toolError = (promise: Promise<unknown>, code: string, message?: RegExp) =>
  assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof ToolError, `expected a ToolError, got ${String(err)}`);
    assert.equal(err.code, code);
    if (message) assert.match(err.message, message);
    return true;
  });

let lastAttachedAt = 0;

/**
 * Uploads a file as `userId` and attaches it to a conversation, as a message
 * of its own. Documents are listed by the time they were attached: like two
 * messages of a user, two calls never share a millisecond.
 */
async function attached(
  name: string,
  data: Buffer | string,
  conversation = "conv_1",
  userId = ALICE,
): Promise<StoredDocument> {
  const upload = await ingestUpload({ userId, name, data: Buffer.from(data) });
  while (Date.now() <= lastAttachedAt) await new Promise((resolve) => setTimeout(resolve, 1));
  const [doc] = await commitAttachment([upload], {
    conversationId: conversation,
    ledgerId: conversation.replace("conv", "ledg"),
  });
  lastAttachedAt = doc.attachedAt!.getTime();
  return doc;
}

// ---------------------------------------------------------------------------

describe("what kind of document a file is", () => {
  test("the extension decides, and the first bytes must agree with it", () => {
    const cases: [name: string, data: Buffer, kind: string, mimeType: string][] = [
      ["paper.pdf", Buffer.from("%PDF-1.7\n..."), "pdf", "application/pdf"],
      ["PAPER.PDF", Buffer.from("%PDF-1.7\n..."), "pdf", "application/pdf"],
      ["junk-before.pdf", Buffer.from("\n\n  %PDF-1.4"), "pdf", "application/pdf"],
      ["figure.png", PNG, "image", "image/png"],
      ["photo.jpg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]), "image", "image/jpeg"],
      ["photo.jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]), "image", "image/jpeg"],
      ["table.csv", Buffer.from("a,b\n1,2\n"), "data", "text/csv"],
      ["table.tsv", Buffer.from("a\tb\n"), "data", "text/tab-separated-values"],
      ["values.json", Buffer.from("{}"), "data", "application/json"],
      ["array.npy", Buffer.from("\x93NUMPY\x01\x00", "latin1"), "data", "application/octet-stream"],
      ["arrays.npz", Buffer.from("PK\x03\x04....", "latin1"), "data", "application/octet-stream"],
      ["raw.dat", Buffer.from([0, 1, 2, 3]), "data", "application/octet-stream"],
      ["notes.txt", Buffer.from("hello"), "text", "text/plain; charset=utf-8"],
      ["notes.md", Buffer.from("# hello"), "text", "text/plain; charset=utf-8"],
      ["paper.tex", Buffer.from("\\section{A}"), "text", "text/plain; charset=utf-8"],
      ["script.py", Buffer.from("print(1)"), "text", "text/plain; charset=utf-8"],
      ["archive.v2.txt", Buffer.from("hello"), "text", "text/plain; charset=utf-8"],
    ];
    for (const [name, data, kind, mimeType] of cases) {
      assert.deepEqual(detectDocumentType(name, data), { kind, mimeType }, name);
    }
  });

  test("a file whose content is not what its extension says is refused", () => {
    rejects(() => detectDocumentType("paper.pdf", Buffer.from("<html>not a pdf</html>")), /is not a PDF file/);
    rejects(() => detectDocumentType("figure.png", Buffer.from([0xff, 0xd8, 0xff])), /is not a PNG image/);
    rejects(() => detectDocumentType("photo.jpg", PNG), /is not a JPEG image/);
    rejects(() => detectDocumentType("array.npy", Buffer.from("a,b\n")), /is not a NumPy array file/);
    rejects(() => detectDocumentType("arrays.npz", Buffer.from("a,b\n")), /is not a NumPy archive/);
  });

  test("types that are not accepted are refused, with the list of those that are", () => {
    for (const name of ["report.docx", "slides.pptx", "sheet.xlsx", "archive.zip", "run.exe", "page.html"]) {
      rejects(() => detectDocumentType(name, Buffer.from("PK\x03\x04")), /are not accepted\. Accepted: PDF/);
      assert.ok(!ACCEPTED_EXTENSIONS.includes(name.split(".").pop() as string), name);
    }
    rejects(() => detectDocumentType("README", Buffer.from("hello")), /has no extension/);
    rejects(() => detectDocumentType(".gitignore", Buffer.from("hello")), /has no extension/);
  });

  test("the name kept is the last path component, without control characters", () => {
    assert.equal(cleanDocumentName("notes.txt"), "notes.txt");
    assert.equal(cleanDocumentName("/home/alice/notes.txt"), "notes.txt");
    assert.equal(cleanDocumentName("C:\\Users\\alice\\notes.txt"), "notes.txt");
    assert.equal(cleanDocumentName("../../etc/notes.txt"), "notes.txt");
    assert.equal(cleanDocumentName("  no\ttes\n.txt "), "notes.txt");
    assert.equal(cleanDocumentName("théorème 1.pdf"), "théorème 1.pdf");
    for (const name of ["", "   ", "dir/", "..", ".", "\u0000"]) {
      rejects(() => cleanDocumentName(name), /has no name/, 400);
    }
    rejects(() => cleanDocumentName(`${"a".repeat(201)}.txt`), /longer than 200 characters/, 400);
  });

  test("the size of an image is read from its header", () => {
    assert.deepEqual(imageDimensions(PNG), { width: 1, height: 1 });
    assert.equal(imageDimensions(Buffer.from("not an image")), null);
    assert.equal(imageDimensions(PNG.subarray(0, 20)), null);
  });
});

// ---------------------------------------------------------------------------

describe("cutting a text file into pages", () => {
  test("the pages put back together are the text, exactly", () => {
    const texts = [
      numberedLines(500),
      "one line without an end",
      "\n\n\n",
      `${"x".repeat(3 * TEXT_PAGE_CHARS + 17)}\nshort\n`,
      `${"é".repeat(5000)}\n${"😀".repeat(3000)}\n`,
      "",
    ];
    for (const text of texts) {
      assert.equal(splitIntoPages(text).join(""), text);
    }
  });

  test("a page holds whole lines and never more than its size", () => {
    const text = numberedLines(500);
    const pages = splitIntoPages(text);
    // 500 lines of 80 characters, 50 to a page of 4,000.
    assert.equal(pages.length, 10);
    for (const page of pages) {
      assert.ok(page.length <= TEXT_PAGE_CHARS);
      assert.ok(page.endsWith("\n"));
      assert.ok(page.startsWith("line "));
    }
  });

  test("page numbers follow the text: page n starts where page n-1 ended", () => {
    const pages = splitIntoPages(numberedLines(500));
    pages.forEach((page, i) => {
      assert.ok(page.startsWith(`line ${i * 50 + 1} `), `page ${i + 1} starts with ${page.slice(0, 12)}`);
      assert.ok(page.includes(`line ${i * 50 + 50} `), `page ${i + 1}`);
    });
  });

  test("a line that does not fit a page starts a new one rather than being cut", () => {
    const text = `${"a".repeat(3000)}\n${"b".repeat(3000)}\n${"c".repeat(100)}\n`;
    assert.deepEqual(
      splitIntoPages(text).map((p) => [p[0], p.length]),
      [
        ["a", 3001],
        ["b", 3102],
      ],
    );
  });

  test("a line longer than a page is cut where the page is full, never inside a character", () => {
    const pages = splitIntoPages("x".repeat(9000));
    assert.deepEqual(pages.map((p) => p.length), [4000, 4000, 1000]);

    // An emoji takes two units; the cut would fall between them.
    const emoji = splitIntoPages(`${"x".repeat(3999)}😀${"y".repeat(10)}`, 4000);
    assert.equal(emoji[0], "x".repeat(3999));
    assert.ok(emoji[1].startsWith("😀"));
    for (const page of emoji) assert.equal(Buffer.from(page, "utf-8").toString("utf-8"), page);
  });

  test("the cut depends on nothing but the text", () => {
    const text = numberedLines(321, 67);
    assert.deepEqual(splitIntoPages(text), splitIntoPages(text));
  });

  test("line ends are made uniform and a byte-order mark is dropped", () => {
    assert.equal(decodeTextFile("a.txt", Buffer.from("a\r\nb\rc\n")), "a\nb\nc\n");
    assert.equal(decodeTextFile("a.txt", Buffer.from("\ufeffhello")), "hello");
  });

  test("bytes that are not UTF-8 text are refused", () => {
    rejects(() => decodeTextFile("latin1.txt", Buffer.from("caf\xe9", "latin1")), /is not UTF-8 text/);
    rejects(() => decodeTextFile("binary.txt", Buffer.from("a\u0000b")), /contains binary data/);
  });

  test("headings of Markdown and LaTeX sources are listed with the page they are on", () => {
    const filler = numberedLines(49);
    const md = [`# Title\n${filler}`, `## Section A\n\`\`\`\n# not a heading\n\`\`\`\n### Sub ###\n`];
    assert.deepEqual(extractTextOutline("notes.md", md), [
      { title: "Title", page: 1, level: 1 },
      { title: "Section A", page: 2, level: 2 },
      { title: "Sub", page: 2, level: 3 },
    ]);

    const tex = [`\\section{Introduction}\n${filler}`, "\\subsection*{Setup}\n% \\section{no}\n  \\section[short]{Results}\n"];
    assert.deepEqual(extractTextOutline("paper.tex", tex), [
      { title: "Introduction", page: 1, level: 2 },
      { title: "Setup", page: 2, level: 3 },
      { title: "Results", page: 2, level: 2 },
    ]);

    // Other text files have no headings that can be told from their text.
    assert.deepEqual(extractTextOutline("script.py", ["# a comment\n"]), []);
  });
});

// ---------------------------------------------------------------------------

describe("what is stored", () => {
  test("an empty file is refused", async () => {
    await rejectsAsync(ingestUpload({ userId: ALICE, name: "empty.csv", data: Buffer.alloc(0) }), /is empty/);
    await rejectsAsync(ingestUpload({ userId: ALICE, name: "empty.txt", data: Buffer.alloc(0) }), /is empty/);
    assert.equal(db.documents.docs.length, 0);
  });

  test("neither the size of a file nor the number of documents is limited", async () => {
    const large = await ingestUpload({
      userId: ALICE,
      name: "large.csv",
      data: Buffer.alloc(20 * 1024 * 1024, "1"),
    });
    assert.equal(large.size, 20 * 1024 * 1024);
    assert.deepEqual(db.blobs.keys(), [blobKeys.original(large.sha256)]);

    const ids = [large._id];
    for (let n = 1; n <= 40; n++) {
      const small = await ingestUpload({
        userId: ALICE,
        name: `small-${n}.csv`,
        data: Buffer.from(`x\n${n}\n`),
      });
      ids.push(small._id);
    }
    // All of them at once, with one message.
    const uploads = await prepareAttachment(ALICE, ids);
    assert.equal(uploads.length, 41);
    const docs = await commitAttachment(uploads, { conversationId: "conv_1", ledgerId: "ledg_1" });
    assert.equal(docs.length, 41);
    assert.equal((await documentsRepo.listByConversation("conv_1")).length, 41);
  });

  test("sizes are shown the way a user reads them", () => {
    assert.equal(formatBytes(0), "0 B");
    assert.equal(formatBytes(1023), "1023 B");
    assert.equal(formatBytes(1024), "1 kB");
    assert.equal(formatBytes(1024 * 1024), "1 MB");
    assert.equal(formatBytes(1.5 * 1024 * 1024), "1.5 MB");
    assert.equal(formatBytes(12 * 1024 * 1024), "12 MB");
    assert.equal(formatBytes(250 * 1024 * 1024), "250 MB");
  });
});

// ---------------------------------------------------------------------------

describe("storing an upload", () => {
  test("a text file is stored with its hash, its pages and the name of what cut it", async () => {
    const text = numberedLines(120);
    const doc = await ingestUpload({ userId: ALICE, name: "dir/notes.txt", data: Buffer.from(text) });

    assert.equal(doc.name, "notes.txt");
    assert.equal(doc.kind, "text");
    assert.equal(doc.userId, ALICE);
    assert.equal(doc.conversationId, undefined);
    assert.equal(doc.size, text.length);
    assert.equal(doc.sha256, sha256(text));
    assert.equal(doc.pageCount, 3);
    assert.equal(doc.textChars, text.length);
    assert.equal(doc.extractor, TEXT_EXTRACTOR);
    assert.equal(doc.hasTextLayer, true);

    const pages = await documentsRepo.getAllPages(doc);
    assert.deepEqual(pages.map((p) => p.page), [1, 2, 3]);
    assert.equal(pages.map((p) => p.text).join(""), text);
    assert.equal((await documentsRepo.getOriginal(doc.sha256))?.toString(), text);
    // In the file store, under the hash of the file; nothing of it in the database.
    assert.deepEqual(db.blobs.keys(), [
      blobKeys.original(doc.sha256),
      blobKeys.text(doc.sha256, TEXT_EXTRACTOR),
    ]);
    assert.ok(!JSON.stringify(db.documents.docs).includes("line 1 "));
  });

  test("an image and a data file have no pages of text", async () => {
    const image = await ingestUpload({ userId: ALICE, name: "figure.png", data: PNG });
    assert.deepEqual(
      [image.kind, image.pageCount, image.textChars, image.hasTextLayer],
      ["image", 1, 0, false],
    );
    const data = await ingestUpload({ userId: ALICE, name: "table.csv", data: Buffer.from("a,b\n1,2\n") });
    assert.deepEqual(
      [data.kind, data.pageCount, data.textChars, data.hasTextLayer],
      ["data", 0, 0, false],
    );
    assert.deepEqual(
      db.blobs.keys(),
      [blobKeys.original(image.sha256), blobKeys.original(data.sha256)].sort(),
    );
  });

  test("the same file uploaded twice is stored once, and kept until its last record goes", async () => {
    const text = numberedLines(60);
    const first = await ingestUpload({ userId: ALICE, name: "a.txt", data: Buffer.from(text) });
    const second = await ingestUpload({ userId: BOB, name: "b.txt", data: Buffer.from(text) });
    assert.notEqual(first._id, second._id);
    assert.equal(second.pageCount, first.pageCount);
    assert.equal(second.textChars, first.textChars);
    const stored = [
      blobKeys.original(first.sha256),
      blobKeys.text(first.sha256, TEXT_EXTRACTOR),
    ];
    assert.deepEqual(db.blobs.keys(), stored);

    await documentsRepo.deleteById(first._id);
    assert.deepEqual(await documentsRepo.deleteUnreferenced([first.sha256]), []);
    assert.deepEqual(db.blobs.keys(), stored);
    assert.equal((await documentsRepo.getAllPages(second)).length, 2);

    await documentsRepo.deleteById(second._id);
    assert.deepEqual(await documentsRepo.deleteUnreferenced([first.sha256]), [first.sha256]);
    assert.deepEqual(db.blobs.keys(), []);
    // Nothing is read from a memory of what was stored.
    assert.deepEqual(await documentsRepo.getAllPages(second), []);
    assert.equal(await documentsRepo.getOriginal(second.sha256), null);
  });

  test("a second upload of a file whose stored copy is damaged stores it again", async () => {
    const text = numberedLines(60);
    const first = await ingestUpload({ userId: ALICE, name: "a.txt", data: Buffer.from(text) });
    const pages = (await documentsRepo.getAllPages(first)).map((p) => p.text);

    // The original is lost: the next upload of the same file puts it back.
    await db.blobs.delete(blobKeys.original(first.sha256));
    const second = await ingestUpload({ userId: BOB, name: "b.txt", data: Buffer.from(text) });
    assert.equal((await documentsRepo.getOriginal(first.sha256))?.toString(), text);
    assert.equal(second.textChars, first.textChars);

    // The text is lost (here with the server restarted, so that nothing of
    // it is left in memory): the file is converted again.
    const restarted = new MemoryBlobStore();
    await restarted.put(blobKeys.original(first.sha256), Buffer.from(text));
    setBlobStore(restarted);
    assert.deepEqual(await documentsRepo.getAllPages(first), []);
    const third = await ingestUpload({ userId: BOB, name: "c.txt", data: Buffer.from(text) });
    assert.deepEqual([third.pageCount, third.textChars], [first.pageCount, first.textChars]);
    assert.deepEqual((await documentsRepo.getAllPages(first)).map((p) => p.text), pages);
    assert.deepEqual(restarted.keys(), [
      blobKeys.original(first.sha256),
      blobKeys.text(first.sha256, TEXT_EXTRACTOR),
    ]);
  });

  test("a file uploaded while the cleanup deletes the same content is not lost", async () => {
    const text = numberedLines(60);
    const first = await ingestUpload({ userId: ALICE, name: "a.txt", data: Buffer.from(text) });
    await documentsRepo.deleteById(first._id);

    // The cleanup has listed what is stored and seen that no record has this
    // content. Before it deletes anything, the same file is uploaded again.
    let second: Awaited<ReturnType<typeof ingestUpload>> | null = null;
    let uploading: Promise<void> | null = null;
    class RacedStore extends MemoryBlobStore {
      override async delete(key: string, ifVersion?: string): Promise<void> {
        uploading ??= ingestUpload({ userId: BOB, name: "b.txt", data: Buffer.from(text) }).then(
          (doc) => {
            second = doc;
          },
        );
        await uploading;
        await super.delete(key, ifVersion);
      }
    }
    const raced = new RacedStore();
    for (const key of db.blobs.keys()) await raced.put(key, (await db.blobs.get(key))!);
    setBlobStore(raced);

    await documentsRepo.deleteUnreferenced([first.sha256]);
    assert.ok(second, "the upload did not run during the cleanup");
    const doc = second as Awaited<ReturnType<typeof ingestUpload>>;
    assert.equal((await documentsRepo.getOriginal(doc.sha256))?.toString(), text);
    assert.equal((await documentsRepo.getAllPages(doc)).map((p) => p.text).join(""), text);
    assert.deepEqual(raced.keys(), [
      blobKeys.original(doc.sha256),
      blobKeys.text(doc.sha256, TEXT_EXTRACTOR),
    ]);

    // Once that record goes too, the next cleanup removes the content.
    await documentsRepo.deleteById(doc._id);
    assert.deepEqual(await documentsRepo.deleteUnreferenced([doc.sha256]), [doc.sha256]);
    assert.deepEqual(raced.keys(), []);
  });

  test("the text of a document is fetched from the store once, however many pages are read", async () => {
    const text = numberedLines(150);
    const doc = await ingestUpload({ userId: ALICE, name: "long.txt", data: Buffer.from(text) });
    const textKey = blobKeys.text(doc.sha256, TEXT_EXTRACTOR);

    // A server that has just started: nothing in memory.
    const fetched: string[] = [];
    class CountingStore extends MemoryBlobStore {
      override async get(key: string): Promise<Buffer | null> {
        fetched.push(key);
        return super.get(key);
      }
    }
    const counting = new CountingStore();
    for (const key of db.blobs.keys()) await counting.put(key, (await db.blobs.get(key))!);
    setBlobStore(counting);

    const [a, b] = await Promise.all([
      documentsRepo.getPages(doc, 1, 2),
      documentsRepo.getPages(doc, 2, 3),
    ]);
    assert.deepEqual(a.map((p) => p.page), [1, 2]);
    assert.deepEqual(b.map((p) => p.page), [2, 3]);
    for (let page = 1; page <= doc.pageCount; page += 1) {
      const [read] = await documentsRepo.getPages(doc, page, page);
      assert.equal(read.page, page);
    }
    assert.equal((await documentsRepo.getAllPages(doc)).map((p) => p.text).join(""), text);
    assert.deepEqual(fetched, [textKey]);

    // Pages outside the document are simply not there.
    assert.deepEqual(await documentsRepo.getPages(doc, doc.pageCount + 1, doc.pageCount + 5), []);
    assert.deepEqual(
      (await documentsRepo.getPages(doc, doc.pageCount, doc.pageCount + 5)).map((p) => p.page),
      [doc.pageCount],
    );
    // What a reader does with the pages it got changes nothing for the next one.
    a[0].text = "changed by the caller";
    assert.notEqual((await documentsRepo.getPages(doc, 1, 1))[0].text, "changed by the caller");
  });

  test("a stored text that cannot be read is an error, not an empty document", async () => {
    const doc = await ingestUpload({ userId: ALICE, name: "a.txt", data: Buffer.from(numberedLines(10)) });
    const damaged = new MemoryBlobStore();
    await damaged.put(blobKeys.text(doc.sha256, TEXT_EXTRACTOR), Buffer.from("not gzip"));
    setBlobStore(damaged);
    await assert.rejects(documentsRepo.getAllPages(doc), /cannot be read/);
  });

  test("uploads are attached all together or not at all, and only once", async () => {
    const a = await ingestUpload({ userId: ALICE, name: "a.csv", data: Buffer.from("a\n") });
    const b = await ingestUpload({ userId: ALICE, name: "b.csv", data: Buffer.from("b\n") });
    const prepared = await prepareAttachment(ALICE, [a._id, b._id, a._id]);
    assert.deepEqual(prepared.map((d) => d._id), [a._id, b._id]);

    // `b` is attached elsewhere between the check and the attachment.
    await commitAttachment([b], { conversationId: "conv_other", ledgerId: "ledg_other" });
    await assert.rejects(
      commitAttachment(prepared, { conversationId: "conv_1", ledgerId: "ledg_1" }),
      ConflictError,
    );
    assert.equal((await documentsRepo.findById(a._id))?.conversationId, undefined);
    assert.equal((await documentsRepo.findById(b._id))?.conversationId, "conv_other");
    assert.deepEqual(await documentsRepo.listByConversation("conv_1"), []);

    // Once attached, an upload cannot be prepared again, by anyone.
    await assert.rejects(prepareAttachment(ALICE, [b._id]), /not an upload of yours/);
    await assert.rejects(prepareAttachment(BOB, [a._id]), /not an upload of yours/);
    await assert.rejects(prepareAttachment(ALICE, ["doc_nobody"]), /not an upload of yours/);
  });

  test("the documents of a conversation are listed in the order they were attached", async () => {
    const first = await attached("first.csv", "1\n");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await attached("second.csv", "2\n");
    await attached("elsewhere.csv", "3\n", "conv_2");
    assert.deepEqual(
      (await documentsRepo.listByConversation("conv_1")).map((d) => d._id),
      [first._id, second._id],
    );
  });

  test("the documents sent with one message are listed in the order the user gave them", async () => {
    // Uploaded in another order than the one they are sent in.
    const upload = (name: string) => ingestUpload({ userId: ALICE, name, data: Buffer.from(`${name}\n`) });
    const c = await upload("c.csv");
    const a = await upload("a.csv");
    const b = await upload("b.csv");
    const sent = await commitAttachment([a, b, c], { conversationId: "conv_1", ledgerId: "ledg_1" });
    assert.deepEqual(
      (await documentsRepo.listByConversation("conv_1")).map((d) => d.name),
      ["a.csv", "b.csv", "c.csv"],
    );
    // What the caller gets back is what is stored.
    assert.deepEqual(
      sent.map((d) => d.attachedAt),
      (await documentsRepo.listByConversation("conv_1")).map((d) => d.attachedAt),
    );
  });

  test("deleting a conversation deletes its documents, and the bytes only they used", async () => {
    const shared = numberedLines(10);
    await attached("shared.txt", shared, "conv_1");
    await attached("only.txt", "only in the first\n", "conv_1");
    const kept = await attached("shared.txt", shared, "conv_2");

    await deleteConversationDocuments("conv_1");
    assert.deepEqual(db.documents.docs.map((d) => d._id), [kept._id]);
    assert.deepEqual(db.blobs.keys(), [
      blobKeys.original(kept.sha256),
      blobKeys.text(kept.sha256, TEXT_EXTRACTOR),
    ]);
    assert.equal((await documentsRepo.getAllPages(kept)).map((p) => p.text).join(""), shared);
  });

  test("the hourly cleanup removes uploads never sent, after a day, and bytes nobody refers to", async () => {
    const stale = await ingestUpload({ userId: ALICE, name: "stale.csv", data: Buffer.from("stale\n") });
    const recent = await ingestUpload({ userId: ALICE, name: "recent.csv", data: Buffer.from("recent\n") });
    const sent = await attached("sent.csv", "sent\n");
    const now = Date.now();
    const age = (id: string, hours: number) =>
      db.documents.updateOne({ _id: id }, { $set: { createdAt: new Date(now - hours * 3_600_000) } });
    await age(stale._id, 25);
    await age(recent._id, 23);
    await age(sent._id, 1000);
    // Bytes left behind by a deletion that stopped half-way.
    await documentsRepo.putOriginal({ sha256: "orphan", mimeType: "text/csv", data: Buffer.from("x") });

    const swept = await sweepDocuments(new Date(now));
    assert.equal(swept.uploads, 1);
    assert.deepEqual(swept, { uploads: 1, contents: 2 });
    assert.deepEqual(db.documents.docs.map((d) => d._id).sort(), [recent._id, sent._id].sort());
    assert.deepEqual(
      db.blobs.keys(),
      [blobKeys.original(recent.sha256), blobKeys.original(sent.sha256)].sort(),
    );
  });
});

// ---------------------------------------------------------------------------

describe("reading pages of a document", () => {
  // 500 lines of 80 characters: 10 pages of 50 lines.
  const text = numberedLines(500);
  const pageTexts = splitIntoPages(text);
  let doc: StoredDocument;
  beforeEach(async () => {
    doc = await attached("notes.txt", text);
  });

  test("the pages asked for are returned, each under a line naming it", async () => {
    const read = await readDocumentText(doc, 3, 4, "main_solver");
    assert.equal(read.fromPage, 3);
    assert.equal(read.toPage, 4);
    assert.equal(read.nextPage, 5);
    assert.equal(read.cut, false);
    assert.equal(
      read.text,
      `=== "notes.txt" — page 3 of 10 ===\n${pageTexts[2]}\n\n=== "notes.txt" — page 4 of 10 ===\n${pageTexts[3]}`,
    );
    // Page 3 is lines 101 to 150 of the file.
    assert.ok(read.text.includes("line 101 "));
    assert.ok(read.text.includes("line 200 "));
    assert.ok(!read.text.includes("line 100 "));
    assert.ok(!read.text.includes("line 201 "));
  });

  test("the record says which pages were given, to whom, with the hash of their stored text", async () => {
    const { access } = await readDocumentText(doc, 3, 4, "step_verification");
    assert.deepEqual(access, {
      documentId: doc._id,
      kind: "text",
      fromPage: 3,
      toPage: 4,
      contentSha256: hashPageTexts([pageTexts[2], pageTexts[3]]),
      agent: "step_verification",
    });
    // The hash can be computed again from the stored pages: each text followed by a form feed.
    assert.equal(access.contentSha256, sha256(`${pageTexts[2]}\f${pageTexts[3]}\f`));
    // And it tells one range from another.
    assert.notEqual(
      access.contentSha256,
      (await readDocumentText(doc, 3, 3, "step_verification")).access.contentSha256,
    );
  });

  test("a read that does not fit is cut at a page boundary, and says where to continue", async () => {
    // 9,000 characters per read in these tests: two pages of 4,000.
    const read = await readDocumentText(doc, 2, 10, "main_solver");
    assert.deepEqual([read.fromPage, read.toPage, read.nextPage, read.cut], [2, 3, 4, true]);
    assert.deepEqual([read.access.fromPage, read.access.toPage], [2, 3]);
    assert.equal(read.access.contentSha256, hashPageTexts([pageTexts[1], pageTexts[2]]));
    assert.ok(read.text.endsWith(pageTexts[2]));

    // The first page asked for is always given, even when it alone is over the size.
    const one = await readDocumentText(doc, 5, 9, "main_solver", 100);
    assert.deepEqual([one.fromPage, one.toPage, one.nextPage, one.cut], [5, 5, 6, true]);
  });

  test("the last page has no next page, and a range past the end stops at the end", async () => {
    const read = await readDocumentText(doc, 10, 99, "main_solver");
    assert.deepEqual([read.fromPage, read.toPage, read.nextPage, read.cut], [10, 10, null, false]);
    const single = await readDocumentText(doc, 4, 2, "main_solver");
    assert.deepEqual([single.fromPage, single.toPage], [4, 4]);
  });

  test("a page that does not exist is refused, with the pages that do", async () => {
    await toolError(readDocumentText(doc, 11, 12, "main_solver"), "no_such_page", /pages 1 to 10; page 11/);
    await toolError(readDocumentText(doc, 0, 1, "main_solver"), "no_such_page");
  });

  test("an image and a data file have no text to read, and say what to do instead", async () => {
    const image = await attached("figure.png", PNG);
    const data = await attached("table.csv", "a,b\n1,2\n");
    await toolError(readDocumentText(image, 1, 1, "main_solver"), "not_text", /view_document_page/);
    await toolError(readDocumentText(data, 1, 1, "main_solver"), "not_text", /inputDocumentIds/);
    await toolError(viewDocumentPage(doc, 1, "main_solver"), "no_page_image", /read_document/);
    await toolError(viewDocumentPage(data, 1, "main_solver"), "no_page_image");
  });

  test("a document of another conversation is not found, and the answer lists this conversation's", async () => {
    const other = await attached("other.txt", "elsewhere\n", "conv_2");
    await toolError(
      requireConversationDocument("conv_1", other._id),
      "unknown_document",
      new RegExp(`Attached: ${doc._id} \\("notes\\.txt"\\)\\.$`),
    );
    await toolError(requireConversationDocument("conv_1", "doc_nobody"), "unknown_document");
    // An upload not sent yet belongs to no conversation.
    const upload = await ingestUpload({ userId: ALICE, name: "u.txt", data: Buffer.from("u\n") });
    await toolError(requireConversationDocument("conv_1", upload._id), "unknown_document");
    assert.equal((await requireConversationDocument("conv_1", doc._id))._id, doc._id);
  });

  test("an image document is given as it is, and the record holds the hash of the image", async () => {
    const image = await attached("figure.png", PNG);
    const view = await viewDocumentPage(image, 1, "document_reader");
    assert.ok(view.image.data.equals(PNG));
    assert.deepEqual(view.access, {
      documentId: image._id,
      kind: "page_image",
      fromPage: 1,
      toPage: 1,
      contentSha256: sha256(PNG),
      agent: "document_reader",
    });
    // Stored, so that the interface and the export show the image the model was given.
    const kept = await documentsRepo.getPageImage(image.sha256, 1);
    assert.ok(kept?.data.equals(PNG));
    assert.deepEqual([kept?.mimeType, kept?.sha256], ["image/png", sha256(PNG)]);
    assert.ok(db.blobs.keys().includes(blobKeys.pageImage(image.sha256, 1)));
    await toolError(viewDocumentPage(image, 2, "document_reader"), "no_such_page");
  });

  test("an image shown to a user only is not stored", async () => {
    const image = await attached("figure.png", PNG);
    const preview = await getPageImage(image, 1, { keep: false });
    assert.ok(preview.data.equals(PNG));
    assert.equal(await documentsRepo.getPageImage(image.sha256, 1), null);
  });

  test("the text behind 'document_read' entries is given again from the stored pages", async () => {
    const other = await attached("other.txt", "elsewhere\n", "conv_2");
    const entry = (id: string, type: string, accesses: DocumentAccess[]): LedgerEntry =>
      ({
        _id: id,
        ledgerId: "ledg_1",
        type,
        status: "accepted",
        dependsOn: [],
        content: { summary: id },
        tool: "main_solver",
        artifacts: { documentAccesses: accesses },
        createdAt: new Date(),
      }) as LedgerEntry;
    const access = (documentId: string, kind: DocumentAccess["kind"], from: number, to: number) =>
      ({ documentId, kind, fromPage: from, toPage: to, contentSha256: "x", agent: "main_solver" }) as DocumentAccess;

    const texts = await expandDocumentReads("conv_1", [
      entry("read_text", "document_read", [access(doc._id, "text", 7, 8)]),
      entry("read_image", "document_read", [access(doc._id, "page_image", 2, 2)]),
      // Not a read entry: its accesses are those of a sub-agent, not text to hand on.
      entry("lookup", "document_lookup", [access(doc._id, "text", 1, 1)]),
      // A document of another conversation is never expanded.
      entry("read_other", "document_read", [access(other._id, "text", 1, 1)]),
    ]);
    assert.deepEqual([...texts.keys()], ["read_text", "read_image"]);
    assert.equal(
      texts.get("read_text"),
      (await readDocumentText(doc, 7, 8, "main_solver")).text,
    );
    assert.match(texts.get("read_image") ?? "", /Page 2 of "notes\.txt" .* was viewed as an image/);
  });
});

// ---------------------------------------------------------------------------

describe("searching the documents", () => {
  const page = (documentId: string, n: number, text: string): SearchablePage => ({
    documentId,
    documentName: `${documentId}.pdf`,
    page: n,
    text,
  });
  const corpus: SearchablePage[] = [
    page("doc_a", 1, "Introduction. We study the spectrum of the Laplacian on a compact manifold."),
    page("doc_a", 2, "The heat kernel expansion gives the Weyl law for the eigenvalue counting function."),
    page("doc_a", 3, "Appendix: notation. The manifold is compact; the metric is smooth."),
    page("doc_b", 1, "Table of masses. The pion mass is 139.57 MeV, the kaon mass is 493.68 MeV."),
    page("doc_b", 2, "The Weyl law fails here. Weyl, Weyl, Weyl: the name appears often on this page."),
  ];

  test("the same pages and the same query always give the same hits in the same order", () => {
    const first = searchPages(corpus, "Weyl law eigenvalue");
    for (let i = 0; i < 5; i += 1) {
      assert.deepEqual(searchPages(corpus, "Weyl law eigenvalue"), first);
    }
    // The order of the words, their case and repeats change nothing.
    assert.deepEqual(searchPages(corpus, "EIGENVALUE law weyl Weyl"), first);
    // A copy of the pages gives the same result: nothing is kept between two searches.
    assert.deepEqual(searchPages(structuredClone(corpus), "Weyl law eigenvalue"), first);
  });

  test("pages are ranked by the query words they hold, rare words counting more", () => {
    const hits = searchPages(corpus, "Weyl law eigenvalue");
    assert.deepEqual(
      hits.map((h) => [h.documentId, h.page]),
      [
        ["doc_a", 2],
        ["doc_b", 2],
      ],
    );
    assert.ok(hits[0].score > hits[1].score);
    // "the" is on every page and decides nothing; "pion" is on one.
    assert.deepEqual(
      searchPages(corpus, "the pion").map((h) => [h.documentId, h.page])[0],
      ["doc_b", 1],
    );
  });

  test("a page that shares no word with the query is never returned", () => {
    assert.deepEqual(searchPages(corpus, "supersymmetry"), []);
    assert.deepEqual(searchPages(corpus, ""), []);
    assert.deepEqual(searchPages(corpus, "?!  ..."), []);
    assert.deepEqual(searchPages([], "Weyl"), []);
    const hits = searchPages(corpus, "kaon");
    assert.deepEqual(hits.map((h) => [h.documentId, h.page]), [["doc_b", 1]]);
  });

  test("pages with equal scores keep the order in which they were given", () => {
    const same = [page("doc_a", 1, "alpha beta"), page("doc_a", 2, "alpha beta"), page("doc_b", 1, "alpha beta")];
    assert.deepEqual(
      searchPages(same, "alpha").map((h) => [h.documentId, h.page]),
      [
        ["doc_a", 1],
        ["doc_a", 2],
        ["doc_b", 1],
      ],
    );
    assert.deepEqual(
      searchPages([...same].reverse(), "alpha").map((h) => [h.documentId, h.page]),
      [
        ["doc_b", 1],
        ["doc_a", 2],
        ["doc_a", 1],
      ],
    );
  });

  test("the number of hits is limited", () => {
    const many = Array.from({ length: 30 }, (_, i) => page("doc_a", i + 1, `common word ${i}`));
    assert.equal(searchPages(many, "common").length, 8);
    assert.equal(searchPages(many, "common", 3).length, 3);
  });

  test("words are compared without case, and ligatures are read as their letters", () => {
    assert.deepEqual(tokenize("The ﬁeld Φ_2, naïve x²!"), ["the", "field", "φ", "2", "naïve", "x2"]);
    const hits = searchPages([page("doc_a", 1, "A scalar ﬁeld theory.")], "FIELD");
    assert.equal(hits.length, 1);
    assert.match(hits[0].snippet, /scalar field theory/);
  });

  test("the excerpt is a passage of the page around the rarest word found", () => {
    const long = `${"filler ".repeat(200)}the unique word zeta sits here ${"filler ".repeat(200)}`;
    const [hit] = searchPages([page("doc_a", 1, long), page("doc_a", 2, "filler filler")], "filler zeta");
    assert.match(hit.snippet, /^… .*zeta sits here.* …$/);
    assert.ok(hit.snippet.length < 400);
  });

  test("a search of a conversation records, per document, the pages whose excerpts were given", async () => {
    const a = await attached("a.txt", `${numberedLines(50)}the Weyl law is stated here\n${numberedLines(60)}`);
    const b = await attached("b.txt", "nothing relevant\n");
    const image = await attached("figure.png", PNG);
    const data = await attached("table.csv", "Weyl,law\n");
    await attached("elsewhere.txt", "the Weyl law, in another conversation\n", "conv_2");

    const search = await searchDocuments("conv_1", "Weyl law", [], "document_reader");
    assert.deepEqual(search.hits.map((h) => [h.documentId, h.page]), [[a._id, 2]]);
    assert.deepEqual(search.searched.map((s) => s.documentId), [a._id, b._id]);
    assert.deepEqual(
      search.skipped.map((s) => [s.documentId, s.reason]),
      [
        [image._id, "an image has no text"],
        [data._id, "data files are not searched"],
      ],
    );
    assert.deepEqual(
      search.accesses.map((x) => [x.documentId, x.kind, x.query, x.pages, x.agent]),
      [
        [a._id, "search", "Weyl law", [2], "document_reader"],
        [b._id, "search", "Weyl law", [], "document_reader"],
      ],
    );
    // The hash is that of the excerpts given: page, excerpt, form feed.
    assert.equal(
      search.accesses[0].contentSha256,
      sha256(`${search.hits[0].page}\n${search.hits[0].snippet}\f`),
    );
    assert.equal(search.accesses[1].contentSha256, sha256(""));

    // The same search again gives the same record.
    assert.deepEqual(await searchDocuments("conv_1", "Weyl law", [], "document_reader"), search);

    // Restricted to some documents; one of another conversation is refused.
    const onlyB = await searchDocuments("conv_1", "Weyl law", [b._id], "document_reader");
    assert.deepEqual(onlyB.hits, []);
    assert.deepEqual(onlyB.searched.map((s) => s.documentId), [b._id]);
    await toolError(searchDocuments("conv_1", "Weyl", ["doc_nobody"], "document_reader"), "unknown_document");
  });
});

// ---------------------------------------------------------------------------

describe("checking a quote against the page it cites", () => {
  const pageText = [
    "Theorem 3.2 (Weyl). Let M be a compact Riemannian manifold of",
    "dimension n. Then N(λ) ~ c_n vol(M) λ^{n/2} as λ → ∞.",
    "",
    "   The proof uses the heat kernel; see Section 4 for the coefﬁcients.",
  ].join("\n");

  test("a passage of the page is found, whatever its line breaks and spacing", () => {
    assert.equal(checkQuote("Let M be a compact Riemannian manifold of dimension n.", pageText), "verified");
    assert.equal(checkQuote("  Then   N(λ) ~ c_n vol(M)\nλ^{n/2}  ", pageText), "verified");
    assert.equal(checkQuote(pageText, pageText), "verified");
  });

  test("a ligature in the document matches its letters in the quote", () => {
    assert.equal(checkQuote("see Section 4 for the coefficients", pageText), "verified");
    assert.equal(normalizeForQuote("coefﬁcients\n\n  here"), "coefficients here");
  });

  test("spacing that the extraction made irregular does not hide a quote", () => {
    assert.equal(checkQuote("N(λ)~c_n vol(M)λ^{n/2}", pageText), "verified");
    assert.equal(checkQuote("x^2 + y^2", "the curve x ^ 2 + y ^ 2 = 1"), "verified");
  });

  test("a quote that changes a word, a number or a symbol is not found", () => {
    assert.equal(checkQuote("Let M be a closed Riemannian manifold", pageText), "not_found");
    assert.equal(checkQuote("Theorem 3.3 (Weyl)", pageText), "not_found");
    assert.equal(checkQuote("λ^{n/3}", pageText), "not_found");
    assert.equal(checkQuote("let m be a compact riemannian manifold", pageText), "not_found");
    assert.equal(checkQuote("The proof does not use the heat kernel", pageText), "not_found");
  });

  test("a quote that is on another page is not found on this one", () => {
    assert.equal(checkQuote("The spectrum is discrete.", pageText), "not_found");
    assert.equal(checkQuote("The spectrum is discrete.", pageText, "Unrelated next page."), "not_found");
  });

  test("a passage that runs over the page break is found on the page where it starts", () => {
    const page = "... and therefore the counting function";
    const next = "grows like a power of λ. Next paragraph.";
    assert.equal(checkQuote("the counting function grows like a power of λ.", page, next), "verified");
    // Without the next page, it is not.
    assert.equal(checkQuote("the counting function grows like a power of λ.", page), "not_found");
    // A quote wholly on the next page is not attributed to this one.
    assert.equal(checkQuote("grows like a power of λ.", page, next), "not_found");
  });

  test("no quote is not a verified quote", () => {
    assert.equal(checkQuote("", pageText), "no_quote");
    assert.equal(checkQuote("  \n ", pageText), "no_quote");
    assert.equal(checkQuote("anything", ""), "not_found");
  });
});

// ---------------------------------------------------------------------------

describe("handing files to a computation", () => {
  test("a file gets a name the sandbox accepts, distinct from the others", () => {
    assert.equal(sandboxFileName("table.csv", new Set()), "table.csv");
    assert.equal(sandboxFileName("my données (v2).csv", new Set()), "my_donn_es__v2_.csv");
    assert.equal(sandboxFileName(".hidden.json", new Set()), "_.hidden.json");
    assert.equal(sandboxFileName("-rf.dat", new Set()), "_-rf.dat");
    assert.equal(sandboxFileName("table.csv", new Set(["table.csv"])), "2_table.csv");
    assert.equal(sandboxFileName("table.csv", new Set(["table.csv", "2_table.csv"])), "3_table.csv");
  });

  test("data and text files of the conversation are given, with what goes on the ledger", async () => {
    const csv = await attached("table.csv", "a,b\n1,2\n");
    const notes = await attached("notes.txt", "some notes\n");

    assert.equal(await resolveInputDocuments("conv_1", undefined), null);
    assert.equal(await resolveInputDocuments("conv_1", []), null);

    const inputs = await resolveInputDocuments("conv_1", [csv._id, notes._id, csv._id]);
    assert.deepEqual(
      inputs?.files.map((f) => [f.name, f.data.toString()]),
      [
        ["table.csv", "a,b\n1,2\n"],
        ["notes.txt", "some notes\n"],
      ],
    );
    assert.deepEqual(inputs?.refs, [
      { documentId: csv._id, fileName: "table.csv", sha256: sha256("a,b\n1,2\n"), size: 8 },
      { documentId: notes._id, fileName: "notes.txt", sha256: sha256("some notes\n"), size: 11 },
    ]);
    assert.match(inputs?.note ?? "", /SOLVER_INPUTS_DIR/);
    assert.match(inputs?.note ?? "", /- table\.csv \(8 B\) — the attached document "table\.csv"/);
  });

  test("a PDF, an image, an unknown id and a document of another conversation are refused", async () => {
    const image = await attached("figure.png", PNG);
    const other = await attached("other.csv", "x\n", "conv_2");
    await toolError(resolveInputDocuments("conv_1", [image._id]), "invalid_input_documents", /is an image/);
    await toolError(resolveInputDocuments("conv_1", [other._id]), "unknown_document");
    await toolError(resolveInputDocuments("conv_1", ["doc_nobody"]), "unknown_document");
    await toolError(resolveInputDocuments("conv_1", "table.csv"), "invalid_input_documents");
    await toolError(resolveInputDocuments("conv_1", [1, 2]), "invalid_input_documents");
  });
});

// ---------------------------------------------------------------------------

describe("what a model is told about the documents before reading them", () => {
  test("the list names each document and how to get at it, and holds none of the content", async () => {
    const secret = "the secret content of the notes";
    const notes = await attached("notes.md", `# Heading One\n${secret}\n${numberedLines(100)}## Heading Two\n`);
    const image = await attached("figure.png", PNG);
    const data = await attached("table.csv", "secret,cells\n1,2\n");
    await documentsRepo.setAttachedEntry([data._id], "ledg_followup1");

    const manifest = buildDocumentManifest(await documentsRepo.listByConversation("conv_1"));
    assert.match(manifest, /^Attached documents \(3\)\. Their content is NOT included here/);
    assert.ok(manifest.includes(`- [${notes._id}] "notes.md" — text file, 3 pages of about 4,000 characters`));
    assert.ok(manifest.includes("Heading One (p. 1)"));
    assert.ok(manifest.includes("  Heading Two (p. 3)"));
    assert.ok(manifest.includes(`- [${image._id}] "figure.png" — image: see it with view_document_page, page 1`));
    assert.ok(manifest.includes(`- [${data._id}] "table.csv" — data file, 17 B: not readable as text`));
    assert.ok(manifest.includes("attached with the problem statement"));
    assert.ok(manifest.includes("attached with follow-up ledg_followup1"));
    assert.ok(!manifest.includes(secret));
    assert.ok(!manifest.includes("secret,cells"));

    assert.equal(buildDocumentManifest([]), "");
  });
});

// ---------------------------------------------------------------------------

describe("forking a conversation with documents", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 10, minute));
  const doc = (id: string, attachedAt: Date, attachedEntryId?: string): StoredDocument => ({
    _id: id,
    userId: ALICE,
    conversationId: "conv_1",
    ledgerId: "ledg_1",
    attachedAt,
    ...(attachedEntryId ? { attachedEntryId } : {}),
    name: `${id}.txt`,
    kind: "text",
    mimeType: "text/plain",
    size: 10,
    sha256: `sha_${id}`,
    pageCount: 1,
    textChars: 10,
    outline: [],
    hasTextLayer: true,
    extractor: TEXT_EXTRACTOR,
    createdAt: attachedAt,
  });
  const initial = doc("doc_initial", at(0));
  const early = doc("doc_early", at(10), "ledg_followup1");
  const late = doc("doc_late", at(30), "ledg_followup2");

  test("the fork keeps the documents of the problem and of the follow-ups it keeps", () => {
    const all = [initial, early, late];
    const cutoff = at(20).getTime();
    assert.deepEqual(
      selectForkDocuments(all, new Set(["ledg_followup1"]), cutoff).map((d) => d._id),
      ["doc_initial", "doc_early"],
    );
    // The follow-up entry decides, not the clock: one kept is kept with its documents.
    assert.deepEqual(
      selectForkDocuments(all, new Set(["ledg_followup1", "ledg_followup2"]), cutoff).map((d) => d._id),
      ["doc_initial", "doc_early", "doc_late"],
    );
    assert.deepEqual(selectForkDocuments(all, new Set(), at(-1).getTime()), []);
  });

  test("the copies get new ids and the fork's conversation, and share the stored content", () => {
    let n = 0;
    const { copies, idMap } = copyDocumentsForFork([initial, early], {
      conversationId: "conv_fork",
      ledgerId: "ledg_fork",
      entryIdMap: new Map([["ledg_followup1", "ledg_copy1"]]),
      newId: () => `doc_new${(n += 1)}`,
    });
    assert.deepEqual([...idMap], [
      ["doc_initial", "doc_new1"],
      ["doc_early", "doc_new2"],
    ]);
    assert.deepEqual(copies[0], {
      ...initial,
      _id: "doc_new1",
      conversationId: "conv_fork",
      ledgerId: "ledg_fork",
    });
    assert.equal(copies[0].attachedEntryId, undefined);
    assert.deepEqual(copies[1], {
      ...early,
      _id: "doc_new2",
      conversationId: "conv_fork",
      ledgerId: "ledg_fork",
      attachedEntryId: "ledg_copy1",
    });
    // Same content hash: the bytes and pages are not copied.
    assert.deepEqual(copies.map((c) => c.sha256), ["sha_doc_initial", "sha_doc_early"]);
    // The originals are untouched.
    assert.equal(initial._id, "doc_initial");
    assert.equal(early.attachedEntryId, "ledg_followup1");
  });

  test("every mention of a document id in what is copied is rewritten", () => {
    const remap = documentIdRemapper(
      new Map([
        ["doc_initial", "doc_new1"],
        ["doc_early", "doc_new2"],
      ]),
    );
    const when = new Date();
    const bytes = Buffer.from("doc_initial");
    const entry = {
      summary: 'Read pages 3–7 of "doc_initial.txt" (doc_initial)',
      details: { documentId: "doc_early", documentIds: ["doc_initial", "doc_late"], page: 3 },
      artifacts: {
        documentAccesses: [{ documentId: "doc_initial", kind: "text", fromPage: 3, toPage: 7 }],
        inputDocuments: [{ documentId: "doc_early", fileName: "doc_early.txt" }],
      },
      when,
      bytes,
      nothing: null,
    };
    const copy = remap(entry);
    assert.deepEqual(copy, {
      summary: 'Read pages 3–7 of "doc_new1.txt" (doc_new1)',
      details: { documentId: "doc_new2", documentIds: ["doc_new1", "doc_late"], page: 3 },
      artifacts: {
        documentAccesses: [{ documentId: "doc_new1", kind: "text", fromPage: 3, toPage: 7 }],
        inputDocuments: [{ documentId: "doc_new2", fileName: "doc_new2.txt" }],
      },
      when,
      bytes,
      nothing: null,
    });
    // Dates and bytes are passed as they are; the source is not modified.
    assert.equal(copy.when, when);
    assert.equal(copy.bytes, bytes);
    assert.equal(entry.details.documentId, "doc_early");

    // Without documents there is nothing to rewrite.
    const same = documentIdRemapper(new Map());
    assert.equal(same(entry), entry);
  });
});

// ---------------------------------------------------------------------------

describe("PDF files", () => {
  let unavailable: string | null = null;
  /** The sandbox's Python runs, but has no PyMuPDF. */
  let libraryMissing = false;
  before(async () => {
    try {
      const probe = await runPython({
        code: "try:\n    import pymupdf\nexcept ImportError:\n    import fitz\nprint('ok')",
        timeoutMs: 60_000,
      });
      if (probe.exitCode !== 0) {
        libraryMissing = true;
        unavailable = `PyMuPDF is not installed for ${env.PYTHON_BIN} ("${env.PYTHON_BIN}" -m pip install "pymupdf>=1.24,<2")`;
      }
    } catch (err) {
      unavailable = `Python could not be run (${env.PYTHON_BIN}): ${String(err)}`;
    }
  });
  const needsPyMuPdf = (t: TestContext): boolean => {
    if (unavailable) t.skip(unavailable);
    return unavailable === null;
  };

  const pageLine = (n: number) => `Page ${n} holds the marker word number${n}`;

  test("without PyMuPDF, a PDF is refused with the command that installs it for the sandbox's Python", async (t) => {
    if (!libraryMissing) {
      t.skip("the sandbox's Python has PyMuPDF (or cannot be run)");
      return;
    }
    let refusal: unknown;
    try {
      await ingestUpload({ userId: ALICE, name: "paper.pdf", data: makePdf([pageLine(1)]) });
    } catch (err) {
      refusal = err;
    }
    assert.ok(refusal instanceof HttpError, `expected an HttpError, got ${String(refusal)}`);
    assert.equal(refusal.status, 503);
    assert.equal(refusal.code, "document_conversion_unavailable");
    // The interpreter named is the one that ran the conversion: a command
    // run with it installs the library where it is missing.
    const named = /"([^"]+)" -m pip install "pymupdf>=1\.24,<2"$/.exec(refusal.message);
    assert.ok(named, refusal.message);
    const probe = await runPython({
      code: "import sys\nprint(sys.executable)",
      timeoutMs: 60_000,
    });
    assert.equal(named[1], probe.stdout.trim());
    assert.equal(db.documents.docs.length, 0);
    assert.deepEqual(db.blobs.keys(), []);
  });

  test("what is said when PyMuPDF is missing depends on where the server runs", () => {
    const python = "/home/me/solver-agent/backend/python/.venv/bin/python";
    assert.equal(
      converterMissingMessage({ python, production: false }),
      "PDF files cannot be read: PyMuPDF is not installed for the Python that runs the sandbox " +
        `(${python}). Install it for that Python, then attach the file again: ` +
        `"${python}" -m pip install "pymupdf>=1.24,<2"`,
    );
    // A server does not show its paths to users.
    const onServer = converterMissingMessage({ python, production: true });
    assert.ok(!onServer.includes(python) && !onServer.includes("pip install"), onServer);
    assert.match(onServer, /PYTHON_BIN/);
  });

  test("a PDF is stored page by page, the text of page n being that of page n", async (t) => {
    if (!needsPyMuPdf(t)) return;
    const data = makePdf([1, 2, 3, 4].map(pageLine));
    const doc = await attached("paper.pdf", data);

    assert.equal(doc.kind, "pdf");
    assert.equal(doc.pageCount, 4);
    assert.equal(doc.hasTextLayer, true);
    assert.equal(doc.sha256, sha256(data));
    assert.match(doc.extractor, /^pymupdf-\d+\.\d+(\.\d+)?\/text-v\d+$/);

    const pages = await documentsRepo.getAllPages(doc);
    assert.deepEqual(pages.map((p) => [p.page, p.text]), [1, 2, 3, 4].map((n) => [n, pageLine(n)]));

    const read = await readDocumentText(doc, 2, 3, "main_solver");
    assert.equal(
      read.text,
      `=== "paper.pdf" — page 2 of 4 ===\n${pageLine(2)}\n\n=== "paper.pdf" — page 3 of 4 ===\n${pageLine(3)}`,
    );
    assert.equal(read.access.contentSha256, hashPageTexts([pageLine(2), pageLine(3)]));

    const [hit] = (await searchDocuments("conv_1", "number3", [], "document_reader")).hits;
    assert.deepEqual([hit.documentId, hit.page], [doc._id, 3]);
  });

  test("the number of pages of a PDF is not limited", async (t) => {
    if (!needsPyMuPdf(t)) return;
    const numbers = Array.from({ length: 60 }, (_, i) => i + 1);
    const doc = await ingestUpload({
      userId: ALICE,
      name: "sixty.pdf",
      data: makePdf(numbers.map(pageLine)),
    });
    assert.equal(doc.pageCount, 60);
    assert.deepEqual(db.blobs.keys(), [
      blobKeys.original(doc.sha256),
      blobKeys.text(doc.sha256, doc.extractor),
    ]);
  });

  test("a file that is not a PDF inside is refused", async (t) => {
    if (!needsPyMuPdf(t)) return;
    await rejectsAsync(
      ingestUpload({ userId: ALICE, name: "broken.pdf", data: Buffer.from("%PDF-1.4\nthis is not a pdf") }),
      /damaged or is not what its extension says/,
    );
    assert.equal(db.documents.docs.length, 0);
  });

  test("a PDF without text is marked as scanned: its pages can only be viewed", async (t) => {
    if (!needsPyMuPdf(t)) return;
    const doc = await attached("scan.pdf", makePdf(["", ""]));
    assert.equal(doc.hasTextLayer, false);
    const search = await searchDocuments("conv_1", "anything", [], "document_reader");
    assert.deepEqual(search.searched, []);
    assert.match(search.skipped[0].reason, /scanned document/);
    const read = await readDocumentText(doc, 1, 1, "main_solver");
    assert.match(read.text, /No text could be extracted from this page\. Use view_document_page/);
  });

  test("the image of a page given to a model is stored, and is the one shown afterwards", async (t) => {
    if (!needsPyMuPdf(t)) return;
    const doc = await attached("paper.pdf", makePdf([1, 2].map(pageLine)));

    const view = await viewDocumentPage(doc, 2, "full_verification");
    assert.ok(["image/png", "image/jpeg"].includes(view.image.mimeType));
    assert.ok(view.image.data.byteLength > 100);
    assert.deepEqual(imageDimensions(view.image.data) !== null, true);
    assert.deepEqual(view.access, {
      documentId: doc._id,
      kind: "page_image",
      fromPage: 2,
      toPage: 2,
      contentSha256: sha256(view.image.data),
      agent: "full_verification",
    });

    const stored = await documentsRepo.getPageImage(doc.sha256, 2);
    assert.ok(stored?.data.equals(view.image.data));
    assert.equal(stored?.sha256, view.access.contentSha256);
    assert.equal(stored?.mimeType, view.image.mimeType);
    // The interface gets the stored image; page 1, never given to a model, is not stored.
    assert.ok((await getPageImage(doc, 2, { keep: false })).data.equals(view.image.data));
    await getPageImage(doc, 1, { keep: false });
    assert.deepEqual(
      db.blobs.keys().filter((key) => key.startsWith(blobKeys.pageImages(doc.sha256))),
      [blobKeys.pageImage(doc.sha256, 2)],
    );
    await toolError(viewDocumentPage(doc, 3, "full_verification"), "no_such_page");
  });
});
