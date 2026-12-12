import { createHash } from "node:crypto";

import { env } from "../config/env";
import {
  DocumentAccess,
  DocumentPage,
  LedgerEntry,
  LedgerEntryTool,
  StoredDocument,
} from "../db/types";
import { documentsRepo } from "../repositories/documentsRepo";
import { ToolError } from "../util/errors";
import { getPageImage, type PageImage } from "./pageImages";
import { searchPages, type SearchablePage, type SearchHit } from "./search";

/**
 * The only way document content reaches a model. Each function here returns,
 * with the content, a `DocumentAccess` record saying exactly what was given:
 * the caller stores that record on a ledger entry. What no entry records, no
 * model has seen.
 */

/** Most pages one `read_document` call looks at, whatever their length. */
export const MAX_PAGES_PER_READ = 100;

/** Shown to a model in place of the text of a page that has none. */
const NO_TEXT_NOTICE =
  "[No text could be extracted from this page. Use view_document_page to see it.]";

/**
 * Hash recorded for a passage of text: SHA-256 of the stored text of each
 * page, in order, each followed by a form feed (U+000C). It can be computed
 * again from the page texts of an export to check that they are the ones a
 * model was given.
 */
export function hashPageTexts(texts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const text of texts) hash.update(`${text}\f`, "utf8");
  return hash.digest("hex");
}

/** The pages of a document as a model receives them: each under a line naming it. */
export function renderPagesForModel(
  doc: Pick<StoredDocument, "name" | "pageCount">,
  pages: ReadonlyArray<Pick<DocumentPage, "page" | "text">>,
): string {
  return pages
    .map(
      (p) =>
        `=== "${doc.name}" — page ${p.page} of ${doc.pageCount} ===\n${
          p.text.trim() === "" ? NO_TEXT_NOTICE : p.text
        }`,
    )
    .join("\n\n");
}

/**
 * A document of the conversation, by id.
 * @throws ToolError, with the ids that do exist, when it is not one of them.
 */
export async function requireConversationDocument(
  conversationId: string,
  documentId: string,
): Promise<StoredDocument> {
  const doc = typeof documentId === "string" ? await documentsRepo.findById(documentId) : null;
  if (!doc || doc.conversationId !== conversationId) {
    const others = await documentsRepo.listByConversation(conversationId);
    throw new ToolError(
      "unknown_document",
      `No document '${String(documentId)}' is attached to this conversation. Attached: ${
        others.map((d) => `${d._id} ("${d.name}")`).join(", ") || "none"
      }.`,
    );
  }
  return doc;
}

export interface TextRead {
  /** First and last page delivered. */
  fromPage: number;
  toPage: number;
  /** The text as given to the model. */
  text: string;
  /** Where to continue, when the document has more pages; otherwise `null`. */
  nextPage: number | null;
  /** True when fewer pages were delivered than were asked for. */
  cut: boolean;
  access: DocumentAccess;
}

/**
 * Reads pages `fromPage`..`toPage` of a PDF or text document. Pages are
 * delivered whole, as many as fit in `maxChars`; the first is always
 * delivered.
 * @throws ToolError when the document has no text to read or no such page.
 */
export async function readDocumentText(
  doc: StoredDocument,
  fromPage: number,
  toPage: number,
  agent: LedgerEntryTool,
  maxChars: number = env.DOCUMENT_READ_MAX_CHARS,
): Promise<TextRead> {
  if (doc.kind === "image") {
    throw new ToolError(
      "not_text",
      `"${doc.name}" is an image: it has no text. See it with view_document_page (page 1).`,
    );
  }
  if (doc.kind === "data") {
    throw new ToolError(
      "not_text",
      `"${doc.name}" is a data file: it is not read into context. Pass its id in inputDocumentIds of a compute tool, which makes it available to the code as a file.`,
    );
  }
  const from = Number.isInteger(fromPage) ? fromPage : 1;
  if (from < 1 || from > doc.pageCount) {
    throw new ToolError(
      "no_such_page",
      `"${doc.name}" has pages 1 to ${doc.pageCount}; page ${from} does not exist.`,
    );
  }
  const requestedTo = Math.min(
    Number.isInteger(toPage) && toPage >= from ? toPage : from,
    doc.pageCount,
  );
  const to = Math.min(requestedTo, from + MAX_PAGES_PER_READ - 1);

  const stored = await documentsRepo.getPages(doc, from, to);
  const delivered: DocumentPage[] = [];
  let chars = 0;
  for (const page of stored) {
    // Whole pages only, and no gap: stop at the first page that does not fit.
    if (page.page !== from + delivered.length) break;
    if (delivered.length > 0 && chars + page.text.length > maxChars) break;
    delivered.push(page);
    chars += page.text.length;
  }
  if (delivered.length === 0) {
    throw new ToolError("not_stored", `The text of "${doc.name}" is not stored.`);
  }

  const last = from + delivered.length - 1;
  return {
    fromPage: from,
    toPage: last,
    text: renderPagesForModel(doc, delivered),
    nextPage: last < doc.pageCount ? last + 1 : null,
    cut: last < requestedTo,
    access: {
      documentId: doc._id,
      kind: "text",
      fromPage: from,
      toPage: last,
      contentSha256: hashPageTexts(delivered.map((p) => p.text)),
      agent,
    },
  };
}

export interface PageView {
  image: PageImage;
  access: DocumentAccess;
}

/**
 * The picture of one page of a PDF, or of an image document (page 1). The
 * picture is stored, so that the interface and the export show the very
 * picture the model was given.
 * @throws ToolError when the document has no pictures or no such page.
 */
export async function viewDocumentPage(
  doc: StoredDocument,
  page: number,
  agent: LedgerEntryTool,
): Promise<PageView> {
  if (doc.kind === "text") {
    throw new ToolError(
      "no_page_image",
      `"${doc.name}" is a text file: it has no page images. Read it with read_document.`,
    );
  }
  if (doc.kind === "data") {
    throw new ToolError(
      "no_page_image",
      `"${doc.name}" is a data file: it has no page images. Pass its id in inputDocumentIds of a compute tool.`,
    );
  }
  if (!Number.isInteger(page) || page < 1 || page > doc.pageCount) {
    throw new ToolError(
      "no_such_page",
      `"${doc.name}" has pages 1 to ${doc.pageCount}; page ${String(page)} does not exist.`,
    );
  }
  const image = await getPageImage(doc, page, { keep: true });
  return {
    image,
    access: {
      documentId: doc._id,
      kind: "page_image",
      fromPage: page,
      toPage: page,
      contentSha256: image.sha256,
      agent,
    },
  };
}

export interface DocumentSearch {
  hits: SearchHit[];
  /** Names of the documents that were searched. */
  searched: Array<{ documentId: string; name: string }>;
  /** Documents left out because they have no text to search. */
  skipped: Array<{ documentId: string; name: string; reason: string }>;
  /** One record per document searched, with the pages whose excerpts were given. */
  accesses: DocumentAccess[];
}

/**
 * Searches the text of documents of a conversation for the Document Reader.
 * @param documentIds the documents to search; empty for all of them.
 * @throws ToolError when an id is not a document of the conversation.
 */
export async function searchDocuments(
  conversationId: string,
  query: string,
  documentIds: readonly string[],
  agent: LedgerEntryTool,
): Promise<DocumentSearch> {
  const all = await documentsRepo.listByConversation(conversationId);
  let docs = all;
  if (documentIds.length > 0) {
    docs = [];
    for (const id of new Set(documentIds)) {
      const doc = all.find((d) => d._id === id);
      if (!doc) {
        throw new ToolError(
          "unknown_document",
          `No document '${id}' is attached to this conversation. Attached: ${
            all.map((d) => `${d._id} ("${d.name}")`).join(", ") || "none"
          }.`,
        );
      }
      docs.push(doc);
    }
  }

  const pages: SearchablePage[] = [];
  const searched: DocumentSearch["searched"] = [];
  const skipped: DocumentSearch["skipped"] = [];
  for (const doc of docs) {
    if (doc.kind !== "pdf" && doc.kind !== "text") {
      skipped.push({
        documentId: doc._id,
        name: doc.name,
        reason: doc.kind === "image" ? "an image has no text" : "data files are not searched",
      });
      continue;
    }
    if (!doc.hasTextLayer) {
      skipped.push({
        documentId: doc._id,
        name: doc.name,
        reason: "scanned document with no extractable text; browse it with view_document_page",
      });
      continue;
    }
    searched.push({ documentId: doc._id, name: doc.name });
    for (const page of await documentsRepo.getAllPages(doc)) {
      pages.push({
        documentId: doc._id,
        documentName: doc.name,
        page: page.page,
        text: page.text,
      });
    }
  }

  const hits = searchPages(pages, query);
  const accesses: DocumentAccess[] = searched.map(({ documentId }) => {
    const own = hits.filter((h) => h.documentId === documentId);
    const hash = createHash("sha256");
    for (const hit of own) hash.update(`${hit.page}\n${hit.snippet}\f`, "utf8");
    return {
      documentId,
      kind: "search",
      query,
      pages: own.map((h) => h.page).sort((a, b) => a - b),
      contentSha256: hash.digest("hex"),
      agent,
    };
  });
  return { hits, searched, skipped, accesses };
}

/**
 * The passages that `document_read` entries recorded, as text, keyed by entry
 * id. Used where an entry is handed to an agent that cannot go back to the
 * documents (a computation sub-agent) or that must check a step against what
 * it relied on (the step verifier): the entry alone only names the pages.
 */
export async function expandDocumentReads(
  conversationId: string,
  entries: readonly LedgerEntry[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const docs = new Map<string, StoredDocument | null>();
  for (const entry of entries) {
    if (entry.type !== "document_read") continue;
    const parts: string[] = [];
    for (const access of entry.artifacts?.documentAccesses ?? []) {
      if (!docs.has(access.documentId)) {
        const found = await documentsRepo.findById(access.documentId);
        docs.set(access.documentId, found?.conversationId === conversationId ? found : null);
      }
      const doc = docs.get(access.documentId);
      if (!doc) continue;
      if (access.kind === "page_image") {
        parts.push(
          `[Page ${access.fromPage} of "${doc.name}" (${doc._id}) was viewed as an image; its content is not reproduced here as text.]`,
        );
        continue;
      }
      if (access.kind !== "text" || !access.fromPage || !access.toPage) continue;
      const pages = await documentsRepo.getPages(doc, access.fromPage, access.toPage);
      if (pages.length > 0) parts.push(renderPagesForModel(doc, pages));
    }
    if (parts.length > 0) out.set(entry._id, parts.join("\n\n"));
  }
  return out;
}
