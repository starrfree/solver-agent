import { StoredDocument } from "../db/types";
import { formatBytes } from "./bytes";

/**
 * The list of attached documents given to the Main Solver and to the
 * verifiers at the start of their prompt: what exists and how large it is,
 * never the content. Content only arrives through the document tools.
 */

/** Most table-of-contents lines shown per document. */
const MAX_OUTLINE_LINES = 40;

/** Rough number of tokens of a text of `chars` characters. */
export function approxTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

function describe(doc: StoredDocument): string {
  const pages = `${doc.pageCount} page${doc.pageCount === 1 ? "" : "s"}`;
  const tokens = `about ${approxTokens(doc.textChars).toLocaleString("en-US")} tokens of text`;
  switch (doc.kind) {
    case "pdf":
      return doc.hasTextLayer
        ? `PDF, ${pages}, ${tokens}`
        : `PDF, ${pages}, scanned (little or no extractable text): its content is only visible through view_document_page`;
    case "text":
      return `text file, ${pages} of about 4,000 characters, ${tokens}`;
    case "image":
      return "image: see it with view_document_page, page 1";
    case "data":
      return `data file, ${formatBytes(doc.size)}: not readable as text; pass its id in inputDocumentIds of a compute tool`;
  }
}

function outlineLines(doc: StoredDocument): string[] {
  if (doc.outline.length === 0) return [];
  // When the table of contents is long, keep its upper levels.
  let items = doc.outline;
  for (const maxLevel of [3, 2, 1]) {
    if (items.length <= MAX_OUTLINE_LINES) break;
    items = doc.outline.filter((o) => o.level <= maxLevel);
  }
  const shown = items.slice(0, MAX_OUTLINE_LINES);
  const lines = shown.map((o) => `${"  ".repeat(Math.max(0, o.level - 1))}${o.title} (p. ${o.page})`);
  if (shown.length < doc.outline.length) {
    lines.push(`(${doc.outline.length - shown.length} more headings not shown)`);
  }
  return lines;
}

/**
 * The manifest block, or an empty string when the conversation has no
 * documents. The same text is given to every agent that has the document
 * tools.
 */
export function buildDocumentManifest(documents: readonly StoredDocument[]): string {
  if (documents.length === 0) return "";
  const lines: string[] = [
    `Attached documents (${documents.length}). Their content is NOT included here: use the document tools to read it. Every read is recorded on the ledger.`,
  ];
  for (const doc of documents) {
    const origin = doc.attachedEntryId
      ? `attached with follow-up ${doc.attachedEntryId}`
      : "attached with the problem statement";
    lines.push(`- [${doc._id}] "${doc.name}" — ${describe(doc)} — ${origin}`);
    const outline = outlineLines(doc);
    if (outline.length > 0) {
      lines.push("    Table of contents:");
      for (const line of outline) lines.push(`      ${line}`);
    }
  }
  return lines.join("\n");
}
