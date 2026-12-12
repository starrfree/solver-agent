/**
 * The export of a conversation with attached documents.
 *
 * A reviewer who has only the bundle must be able to tell what every model
 * was given of every document, and to check it. These tests build the bundle
 * of the conversation of `documentsScenario.ts` (three documents, reads by
 * the Main Solver, a lookup by the Document Reader, a file given to a
 * computation, a read by a verifier, a read of unfinished work) from an
 * in-memory database, through the same `buildExport` the route calls, and
 * check:
 *   - the Documents section: hashes, what was given in full, what was only
 *     seen as search excerpts, which computations got the file;
 *   - the files of `documents/`: the originals, the text of the pages, and
 *     the page images that were given, and no other;
 *   - that the hashes on the entries can be computed again from those files;
 *   - what each entry says it was given, in `ledger.json` and in both reports;
 *   - that a conversation without documents exports as before.
 *
 * What is NOT covered here: that `report.tex` compiles (it is not compiled by
 * the tests), and PDFs (their page images need PyMuPDF; the path through the
 * export is the same as for the image document used here).
 */
import "../../documents/__tests__/testEnv";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { before, describe, test } from "node:test";

import { hashPageTexts } from "../../documents/access";
import { installMemoryDb } from "../../documents/__tests__/memoryDb";
import { buildExport, safeFileName } from "../buildExport";
import { renderHtml } from "../renderHtml";
import { renderLatex } from "../renderLatex";
import type { ExportBundle, ExportEntry } from "../types";
import { createExportArchive } from "../zipBundle";
import {
  DAMPING,
  documentScenario,
  INVENTED,
  NOTES,
  NOTES_NAME,
  NOTES_PAGES,
  PNG,
  QUERY,
  TABLE,
  type DocumentScenario,
} from "./documentsScenario";
import { DOC } from "./fixture";

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

/** File names listed in a zip's central directory. */
function zipEntryNames(zip: Buffer): string[] {
  const names: string[] = [];
  let offset = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(offset >= 0, "end-of-central-directory record not found");
  const count = zip.readUInt16LE(offset + 10);
  offset = zip.readUInt32LE(offset + 16);
  for (let i = 0; i < count; i += 1) {
    const nameLen = zip.readUInt16LE(offset + 28);
    const extraLen = zip.readUInt16LE(offset + 30);
    const commentLen = zip.readUInt16LE(offset + 32);
    names.push(zip.subarray(offset + 46, offset + 46 + nameLen).toString("utf8"));
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

installMemoryDb();

let s: DocumentScenario;
let bundle: ExportBundle;
/** The files of the bundle, by path. */
let files: Map<string, Buffer>;
/** The entries of the report, by id. */
let exported: Map<string, ExportEntry>;
let ledgerJson: any;

before(async () => {
  s = await documentScenario();
  bundle = await buildExport(s.conversation._id, new Date("2026-11-14T12:00:00.000Z"));
  files = new Map(bundle.binaries.map((b) => [b.path, b.data]));
  exported = new Map(bundle.document.entries.map((e) => [e.id, e]));
  // As a reader of the bundle gets it: after a trip through JSON.
  ledgerJson = JSON.parse(JSON.stringify(bundle.ledgerJson));
});

const dir = (id: string) => `documents/${id}`;

describe("the Documents section", () => {
  test("lists the documents in the order they were attached, with the hash of each file", () => {
    const docs = bundle.document.documents;
    assert.deepEqual(
      docs.map((d) => [d.id, d.name, d.kind, d.sha256, d.size]),
      [
        [s.notes._id, NOTES_NAME, "text", sha256(NOTES), NOTES.length],
        [s.figure._id, "figure.png", "image", sha256(PNG), PNG.length],
        [s.table._id, "table.csv", "data", sha256(TABLE), TABLE.length],
      ],
    );
    assert.equal(docs[0].pageCount, 3);
    assert.equal(docs[0].extractor, "utf8/pages-v1");
  });

  test("says which pages were given in full, and which were only seen as search excerpts", () => {
    const [notes, figure, table] = bundle.document.documents;
    // Pages 1–2 by the Main Solver (1 again by the step verifier, 2 again by
    // the paused full verifier); page 3 only through the Reader's search.
    assert.deepEqual(notes.fullPages, [1, 2]);
    assert.deepEqual(notes.excerptPages, [3]);
    assert.deepEqual(notes.mountedBy, []);
    assert.deepEqual(figure.fullPages, [1]);
    assert.deepEqual(figure.excerptPages, []);
    // The table never entered a model's context: it was given to code.
    assert.deepEqual(table.fullPages, []);
    assert.deepEqual(table.excerptPages, []);
    assert.deepEqual(table.mountedBy, [s.entries.computation._id]);
  });

  test("says what each document came with", () => {
    const [notes, figure, table] = bundle.document.documents;
    assert.equal(notes.attachedEntryId, undefined);
    assert.equal(figure.attachedEntryId, undefined);
    assert.equal(table.attachedEntryId, s.entries.followup._id);

    assert.deepEqual(bundle.document.prompts.map((p) => p.documents), [
      [
        { id: s.notes._id, name: NOTES_NAME },
        { id: s.figure._id, name: "figure.png" },
      ],
      [{ id: s.table._id, name: "table.csv" }],
    ]);
    assert.deepEqual(
      bundle.document.messages.map((m) => (m.documents ?? []).map((d) => d.id)),
      [[s.notes._id, s.figure._id], [s.table._id]],
    );
    assert.deepEqual(exported.get(s.entries.followup._id)?.attachedDocuments, [
      { id: s.table._id, name: "table.csv" },
    ]);
  });

  test("the prompts given to the document agents are in the catalog only when there are documents", () => {
    const names = bundle.document.systemPrompts.map((p) => p.name);
    for (const name of ["MAIN_SOLVER_DOCUMENTS_NOTE", "DOCUMENT_READER_AGENT_PROMPT", "VERIFICATION_DOCUMENTS_NOTE"]) {
      assert.ok(names.includes(name), name);
      assert.ok(!DOC.systemPrompts.some((p) => p.name === name), `${name} without documents`);
    }
    assert.deepEqual(
      ledgerJson.systemPrompts.map((p: any) => p.name),
      names,
    );
  });
});

describe("the files of documents/", () => {
  test("are the originals, the text of the pages, and the page images given, and no other", () => {
    const paths = [...files.keys()].filter((p) => p.startsWith("documents/")).sort();
    assert.deepEqual(
      paths,
      [
        `${dir(s.notes._id)}/original/${safeFileName(NOTES_NAME)}`,
        `${dir(s.notes._id)}/pages.json`,
        `${dir(s.figure._id)}/original/figure.png`,
        `${dir(s.figure._id)}/page-0001.png`,
        `${dir(s.table._id)}/original/table.csv`,
      ].sort(),
    );
    // A name with a space and an ampersand is made safe for a zip and for LaTeX.
    assert.match(safeFileName(NOTES_NAME), /^[\w.-]+$/);

    const [notes, figure, table] = bundle.document.documents;
    assert.equal(notes.originalPath, `${dir(s.notes._id)}/original/${safeFileName(NOTES_NAME)}`);
    assert.equal(notes.pagesPath, `${dir(s.notes._id)}/pages.json`);
    assert.deepEqual(notes.pageImages, []);
    assert.equal(figure.pagesPath, undefined);
    assert.deepEqual(figure.pageImages, [
      { page: 1, path: `${dir(s.figure._id)}/page-0001.png`, mimeType: "image/png", sha256: sha256(PNG) },
    ]);
    assert.equal(table.pagesPath, undefined, "a data file has no pages");
    assert.deepEqual(table.pageImages, []);
  });

  test("the originals are the bytes that were uploaded", () => {
    const [notes, figure, table] = bundle.document.documents;
    assert.ok(files.get(notes.originalPath!)!.equals(Buffer.from(NOTES)));
    assert.ok(files.get(figure.originalPath!)!.equals(PNG));
    assert.ok(files.get(table.originalPath!)!.equals(Buffer.from(TABLE)));
    for (const doc of [notes, figure, table]) {
      assert.equal(sha256(files.get(doc.originalPath!)!), doc.sha256);
    }
  });

  test("pages.json holds the text of every page, as the models are given it", () => {
    const pages = JSON.parse(files.get(`${dir(s.notes._id)}/pages.json`)!.toString("utf8"));
    assert.equal(pages.documentId, s.notes._id);
    assert.equal(pages.name, NOTES_NAME);
    assert.equal(pages.sha256, sha256(NOTES));
    assert.equal(pages.extractor, "utf8/pages-v1");
    assert.deepEqual(
      pages.pages,
      NOTES_PAGES.map((text, i) => ({ page: i + 1, text })),
    );
    assert.equal(pages.pages.map((p: any) => p.text).join(""), NOTES, "the pages are the whole file");
  });

  test("every hash on an entry can be computed again from the files of the bundle", () => {
    const pages: { page: number; text: string }[] = JSON.parse(
      files.get(`${dir(s.notes._id)}/pages.json`)!.toString("utf8"),
    ).pages;
    let text = 0;
    let images = 0;
    for (const entry of ledgerJson.entries) {
      for (const access of entry.artifacts.documentAccesses ?? []) {
        if (access.kind === "text") {
          const given = pages.filter((p) => p.page >= access.fromPage && p.page <= access.toPage);
          assert.equal(
            // The rule stated in pages.json: each page text followed by a form feed.
            sha256(given.map((p) => `${p.text}\f`).join("")),
            access.contentSha256,
            `${entry._id}: pages ${access.fromPage}–${access.toPage}`,
          );
          assert.equal(hashPageTexts(given.map((p) => p.text)), access.contentSha256);
          text += 1;
        } else if (access.kind === "page_image") {
          const image = bundle.document.documents
            .find((d) => d.id === access.documentId)!
            .pageImages.find((i) => i.page === access.fromPage)!;
          assert.equal(sha256(files.get(image.path)!), access.contentSha256, entry._id);
          images += 1;
        }
      }
    }
    assert.equal(text, 3, "the read, the verifier's read and the unfinished read");
    assert.equal(images, 1);
  });
});

describe("what each entry was given", () => {
  test("a read by the Main Solver: the pages, the purpose, the hash", () => {
    const read = exported.get(s.entries.read._id)!;
    assert.equal(read.type, "document_read");
    assert.equal(read.tool, "main_solver");
    assert.deepEqual(read.documentAccesses, [
      {
        documentId: s.notes._id,
        documentName: NOTES_NAME,
        kind: "text",
        fromPage: 1,
        toPage: 2,
        contentSha256: hashPageTexts(NOTES_PAGES.slice(0, 2)),
        agent: "main_solver",
      },
    ]);
    assert.equal(read.documentPurpose, "Find the mass of the bob.");
    assert.equal(read.documentReadUnfinished, undefined);
    assert.equal(read.extraDetails, undefined, "what is shown as a section is not repeated as raw details");
  });

  test("a page viewed: the access points to the image kept in the bundle", () => {
    const view = exported.get(s.entries.view._id)!;
    assert.deepEqual(view.documentAccesses, [
      {
        documentId: s.figure._id,
        documentName: "figure.png",
        kind: "page_image",
        fromPage: 1,
        toPage: 1,
        contentSha256: sha256(PNG),
        agent: "main_solver",
        imagePath: `${dir(s.figure._id)}/page-0001.png`,
      },
    ]);
  });

  test("a lookup: the search, and each passage with the outcome of the check of its quote", () => {
    const lookup = exported.get(s.entries.lookup._id)!;
    assert.equal(lookup.type, "document_lookup");
    assert.equal(lookup.tool, "document_reader");
    assert.equal(lookup.documentFound, true);
    assert.deepEqual(
      lookup.documentFindings?.map((f) => [f.documentName, f.page, f.quote, f.quoteCheck, f.verified]),
      [
        [NOTES_NAME, 3, DAMPING, "verified", true],
        [NOTES_NAME, 3, INVENTED, "not_found", false],
      ],
    );
    assert.deepEqual(
      lookup.documentAccesses?.map((a) => [a.kind, a.query, a.pages, a.agent]),
      [["search", QUERY, [3], "document_reader"]],
    );
    assert.equal(lookup.extraDetails, undefined);
  });

  test("a computation: the file its code could load", () => {
    const computation = exported.get(s.entries.computation._id)!;
    assert.deepEqual(computation.inputDocuments, [
      {
        documentId: s.table._id,
        documentName: "table.csv",
        fileName: "table.csv",
        sha256: sha256(TABLE),
        size: TABLE.length,
      },
    ]);
    assert.equal(computation.documentAccesses, undefined);
  });

  test("a verifier, and work that did not complete: under the name of the agent that read", () => {
    const verification = exported.get(s.entries.verification._id)!;
    assert.deepEqual(
      verification.documentAccesses?.map((a) => [a.fromPage, a.toPage, a.agent]),
      [[1, 1, "step_verification"]],
    );
    const unfinished = exported.get(s.entries.unfinished._id)!;
    assert.equal(unfinished.tool, "full_verification");
    assert.equal(unfinished.documentReadUnfinished, true);
    assert.deepEqual(
      unfinished.documentAccesses?.map((a) => [a.fromPage, a.toPage, a.agent]),
      [[2, 2, "full_verification"]],
    );
  });

  test("ledger.json keeps the records as stored, and lists the documents", () => {
    assert.deepEqual(ledgerJson.documents, JSON.parse(JSON.stringify(bundle.document.documents)));
    const stored = new Map<string, any>(ledgerJson.entries.map((e: any) => [e._id, e]));
    assert.deepEqual(stored.get(s.entries.read._id).artifacts.documentAccesses, [
      {
        documentId: s.notes._id,
        kind: "text",
        fromPage: 1,
        toPage: 2,
        contentSha256: hashPageTexts(NOTES_PAGES.slice(0, 2)),
        agent: "main_solver",
      },
    ]);
    assert.equal(stored.get(s.entries.lookup._id).content.details.findings.length, 2);
    assert.deepEqual(stored.get(s.entries.computation._id).artifacts.inputDocuments, [
      { documentId: s.table._id, fileName: "table.csv", sha256: sha256(TABLE), size: TABLE.length },
    ]);
    assert.deepEqual(stored.get(s.entries.followup._id).content.details.documentIds, [s.table._id]);
    assert.deepEqual(
      ledgerJson.messages.map((m: any) => m.documentIds),
      [[s.notes._id, s.figure._id], [s.table._id]],
    );
    // Not in the bundle: who owns the conversation, and the provider's ids.
    const raw = JSON.stringify(ledgerJson);
    assert.ok(!raw.includes("github:1001"));
    assert.ok(!raw.includes("resp_reader_1"));
    assert.equal(ledgerJson.conversation.userId, undefined);
  });
});

describe("report.html with documents", () => {
  let html: string;
  before(() => {
    html = renderHtml(bundle.document);
  });

  test("has a Documents section with one card per document, linked from the entries", () => {
    assert.ok(html.includes('<section class="documents" id="documents">'));
    for (const doc of [s.notes, s.figure, s.table]) {
      assert.ok(html.includes(`<article class="doc-card" id="${doc._id}">`), doc.name);
      assert.ok(html.includes(`href="#${doc._id}"`), `${doc.name} is linked to`);
    }
    assert.ok(html.includes(sha256(NOTES)));
    assert.ok(html.includes("3 documents"));
  });

  test("states what was given of each document", () => {
    assert.ok(html.includes("2 of 3 pages given to a model in full: 1–2."));
    assert.ok(html.includes("Search excerpts only of 1 more: 3."));
    assert.ok(html.includes("Viewed by a model."));
    assert.ok(html.includes("Given to the code of 1 computation. Never read into a model&#39;s context."));
  });

  test("names what converted a file only when something did", () => {
    const card = (id: string) => {
      const from = html.indexOf(`<article class="doc-card" id="${id}">`);
      return html.slice(from, html.indexOf("</article>", from));
    };
    assert.ok(card(s.notes._id).includes('converted by <span class="mono">utf8/pages-v1</span>'));
    // An image and a data file are kept as they are.
    assert.ok(!card(s.figure._id).includes("converted by"));
    assert.ok(!card(s.table._id).includes("converted by"));
  });

  test("shows, on each entry, what its agent was given", () => {
    for (const title of [
      "Given from the documents",
      "Passages reported",
      "Files given to the code",
      "Documents attached",
      "Purpose",
    ]) {
      assert.ok(html.includes(title), title);
    }
    assert.ok(html.includes("pages 1–2, text"));
    assert.ok(html.includes("page 1, as an image"));
    assert.ok(html.includes(`search “${QUERY}”: excerpts of p. 3`));
    assert.ok(html.includes("Quote found on the page"));
    assert.ok(html.includes("Quote not found on the page"));
    assert.ok(html.includes("Unfinished work."));
    assert.ok(html.includes(`<blockquote>${DAMPING}</blockquote>`));
    // The picture the model was given, from the bundle.
    assert.ok(html.includes(`<img src="${dir(s.figure._id)}/page-0001.png"`));
    assert.ok(html.includes(`href="${dir(s.notes._id)}/original/${safeFileName(NOTES_NAME)}"`));
    assert.ok(html.includes(`href="${dir(s.notes._id)}/pages.json"`));
  });

  test("escapes the names of documents", () => {
    assert.ok(html.includes("notes &amp; data_v2.txt"));
    assert.ok(!html.includes("notes & data_v2.txt"));
  });

  test("does not hold the text of pages no entry quotes", () => {
    // The report says which pages were given; their text is in pages.json.
    assert.ok(!html.includes("m = 2.5 kg"));
    assert.ok(!html.includes("setup 12 "));
  });
});

describe("report.tex with documents", () => {
  let tex: string;
  before(() => {
    tex = renderLatex(bundle.document);
  });

  test("has a Documents section between the prompts and the ledger, one labelled card per document", () => {
    const sections = [...tex.matchAll(/\\section\{([^}]*)\}/g)].map((m) => m[1]);
    const at = sections.indexOf("Documents");
    assert.ok(at > 0, sections.join(", "));
    assert.ok(sections.indexOf("Prompts") < at, sections.join(", "));
    assert.ok(at < sections.indexOf("Ledger"), sections.join(", "));
    for (const doc of [s.notes, s.figure, s.table]) {
      assert.equal(tex.split(`\\label{doc:${doc._id}}`).length - 1, 1, `${doc.name}: one label`);
      assert.ok(tex.includes(`\\hyperref[doc:${doc._id}]`), `${doc.name} is linked to`);
    }
    assert.ok(tex.includes(sha256(NOTES)));
  });

  test("shows, on each entry, what its agent was given", () => {
    for (const title of [
      "Given from the documents",
      "Passages reported",
      "Files given to the code",
      "Documents attached",
    ]) {
      assert.ok(tex.includes(title), title);
    }
    assert.ok(tex.includes("pages 1–2, text"));
    assert.ok(tex.includes("Quote found on the page"));
    assert.ok(tex.includes("Quote not found on the page"));
    assert.ok(tex.includes("2 of 3 pages given to a model in full: 1–2."));
    assert.ok(tex.includes(`\\url{${dir(s.figure._id)}/page-0001.png}`));
    assert.ok(tex.includes(hashPageTexts(NOTES_PAGES.slice(0, 2))));
    assert.equal(tex.split("CONVERTED BY &").length - 1, 1, "only the text file was converted");
    assert.ok(tex.includes("CONVERTED BY & \\mono{utf8/pages-v1}"));
  });

  test("escapes the names of documents, and stays balanced", () => {
    assert.ok(tex.includes("notes \\& data\\_v2.txt"));
    assert.ok(!tex.includes("notes & data_v2.txt"));
    for (const environment of ["tcolorbox", "itemize", "metatable", "mdquote"]) {
      const begins = tex.split(`\\begin{${environment}}`).length - 1;
      const ends = tex.split(`\\end{${environment}}`).length - 1;
      assert.equal(begins, ends, environment);
      assert.ok(begins > 0, environment);
    }
  });
});

describe("the archive", () => {
  test("holds the documents next to the reports", async () => {
    const archive = createExportArchive(bundle);
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      archive.on("data", (c: Buffer) => chunks.push(c));
      archive.on("end", resolve);
      archive.on("error", reject);
    });
    const names = zipEntryNames(Buffer.concat(chunks));
    for (const path of files.keys()) assert.ok(names.includes(path), path);
    for (const name of ["report.html", "report.tex", "ledger.json"]) assert.ok(names.includes(name), name);
    assert.equal(new Set(names).size, names.length, "no path is used twice");
  });
});

describe("a conversation without documents", () => {
  test("has no Documents section in either report", () => {
    assert.deepEqual(DOC.documents, []);
    const html = renderHtml(DOC);
    assert.ok(!html.includes('id="documents"'));
    assert.ok(!html.includes("Given from the documents"));
    const tex = renderLatex(DOC);
    assert.ok(!tex.includes("\\section{Documents}"));
    assert.ok(!tex.includes("\\label{doc:"));
  });
});
