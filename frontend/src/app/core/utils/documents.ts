import {
  AttachedDocument,
  DocumentAccess,
  DocumentKind,
  LedgerEntry,
  LedgerEntryTool,
} from "../api/dto";

/** Name of the icon shown for a document of each kind. */
export function documentIcon(kind: DocumentKind): string {
  switch (kind) {
    case "pdf":
      return "file-text";
    case "text":
      return "file-text";
    case "image":
      return "image";
    case "data":
      return "table";
  }
}

/** "12 pages", "1 page", "picture", "data file": what a document holds. */
export function documentExtent(doc: AttachedDocument): string {
  if (doc.kind === "image") return "picture";
  if (doc.kind === "data") return "data file";
  const pages = `${doc.pageCount} ${doc.pageCount === 1 ? "page" : "pages"}`;
  return doc.kind === "pdf" && !doc.hasTextLayer ? `${pages}, scanned` : pages;
}

/** How each agent is named where its reading of a document is reported. */
export const READER_LABEL: Record<LedgerEntryTool, string> = {
  main_solver: "Main solver",
  ledger: "Ledger",
  symbolic: "Symbolic agent",
  numerical: "Numerical agent",
  cy_analyst: "Calabi-Yau Analyst",
  reference_seeker: "Reference Seeker",
  document_reader: "Document Reader",
  step_verification: "Step verifier",
  full_verification: "Full verifier",
  user: "You",
};

/** One time a page was given to an agent, and the entry that recorded it. */
export interface PageMark {
  entryId: string;
  agent: LedgerEntryTool;
  /** The whole text of the page; its picture; or only excerpts found by a search. */
  kind: DocumentAccess["kind"];
  /** For excerpts: the search that returned them. */
  query?: string;
}

/** One time a file was placed in the sandbox for an entry's code. */
export interface MountMark {
  entryId: string;
  agent: LedgerEntryTool;
  fileName: string;
}

/** What the models were given of one document, over the whole ledger. */
export interface DocumentCoverage {
  /** Marks of each page that was given, in the order of the ledger. */
  pages: Map<number, PageMark[]>;
  /** Pages given in full: as text, as a picture, or both. */
  fullPages: number;
  /** Pages of which only search excerpts were given. */
  excerptPages: number;
  /** Times the file was given to code. */
  mounts: MountMark[];
}

function emptyCoverage(): DocumentCoverage {
  return { pages: new Map(), fullPages: 0, excerptPages: 0, mounts: [] };
}

/** The pages one access covers. */
export function pagesOfAccess(access: DocumentAccess): number[] {
  if (access.kind === "search") return access.pages ?? [];
  const from = access.fromPage ?? 0;
  const to = access.toPage ?? from;
  const pages: number[] = [];
  for (let page = from; page >= 1 && page <= to; page++) pages.push(page);
  return pages;
}

/**
 * Works out, from the ledger alone, what the models were given of each
 * document. A page that appears in no entry was given to no model.
 */
export function computeDocumentCoverage(
  entries: readonly LedgerEntry[],
): Map<string, DocumentCoverage> {
  const byDocument = new Map<string, DocumentCoverage>();
  const coverageOf = (documentId: string): DocumentCoverage => {
    let coverage = byDocument.get(documentId);
    if (!coverage) {
      coverage = emptyCoverage();
      byDocument.set(documentId, coverage);
    }
    return coverage;
  };

  for (const entry of entries) {
    for (const access of entry.artifacts?.documentAccesses ?? []) {
      const coverage = coverageOf(access.documentId);
      for (const page of pagesOfAccess(access)) {
        const marks = coverage.pages.get(page) ?? [];
        marks.push({
          entryId: entry._id,
          agent: access.agent,
          kind: access.kind,
          ...(access.query ? { query: access.query } : {}),
        });
        coverage.pages.set(page, marks);
      }
    }
    for (const ref of entry.artifacts?.inputDocuments ?? []) {
      coverageOf(ref.documentId).mounts.push({
        entryId: entry._id,
        agent: entry.tool,
        fileName: ref.fileName,
      });
    }
  }

  for (const coverage of byDocument.values()) {
    for (const marks of coverage.pages.values()) {
      if (marks.some((mark) => mark.kind !== "search")) coverage.fullPages++;
      else coverage.excerptPages++;
    }
  }
  return byDocument;
}

/** Runs of consecutive page numbers, written "3–7, 12, 15–16". */
export function formatPageList(pages: readonly number[]): string {
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  const runs: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const start = sorted[i];
    while (i + 1 < sorted.length && sorted[i + 1] === sorted[i] + 1) i++;
    runs.push(start === sorted[i] ? `${start}` : `${start}–${sorted[i]}`);
  }
  return runs.join(", ");
}

/** "pages 3–7", "page 12 (picture)", "search “gauge fixing”": one access, in words. */
export function describeAccess(access: DocumentAccess): string {
  if (access.kind === "search") {
    const pages = access.pages ?? [];
    const where =
      pages.length === 0 ? "no page matched" : `excerpts of p. ${formatPageList(pages)}`;
    return `search “${access.query ?? ""}” — ${where}`;
  }
  const from = access.fromPage ?? 0;
  const to = access.toPage ?? from;
  if (access.kind === "page_image") return `page ${from}, as a picture`;
  return from === to ? `page ${from}, text` : `pages ${from}–${to}, text`;
}

/** The generic rendering of an entry's details: one "**key:** value" per field. */
export function formatEntryDetails(details: Record<string, unknown>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(details)) {
    if (value === null || value === undefined) continue;
    const valStr =
      typeof value === "string"
        ? value
        : "```json\n" + JSON.stringify(value, null, 2) + "\n```";
    lines.push(`**${key}:** ${valStr}`);
  }
  return lines.join("\n\n");
}

/**
 * The body shown for an entry, in Markdown. The two kinds of document
 * entries are written out in words; every other entry shows its `body`, or
 * its details field by field.
 */
export function entryDetailsBody(entry: LedgerEntry): string {
  const details = entry.content.details;
  if (!details) return "";
  if (typeof details["body"] === "string") return details["body"];

  if (entry.type === "document_read") {
    const accesses = entry.artifacts?.documentAccesses ?? [];
    const lines: string[] = [];
    if (typeof details["documentName"] === "string") {
      lines.push(`**Document:** \`${details["documentName"]}\``);
    }
    if (accesses.length > 0) {
      const given = accesses.map((access) => `- ${describeAccess(access)}`).join("\n");
      lines.push(`**Given to ${READER_LABEL[accesses[0].agent] ?? accesses[0].agent}:**\n${given}`);
    }
    if (typeof details["purpose"] === "string" && details["purpose"].trim() !== "") {
      lines.push(`**Purpose:** ${details["purpose"]}`);
    }
    if (details["unfinished"] === true) {
      lines.push(
        "The work these pages were read for did not complete (it was paused or it failed). " +
          "They are recorded here because a model was given them.",
      );
    }
    return lines.join("\n\n");
  }

  if (entry.type === "document_lookup") {
    // The findings are in `result` as text, and listed with their checks in
    // the Document tab of the artifacts.
    const rest = Object.fromEntries(
      Object.entries(details).filter(([key]) => key !== "findings" && key !== "found"),
    );
    return formatEntryDetails(rest);
  }

  return formatEntryDetails(details);
}

/** True when an entry records something a model was given from the documents. */
export function hasDocumentRecord(entry: LedgerEntry | null | undefined): boolean {
  const artifacts = entry?.artifacts;
  return Boolean(artifacts?.documentAccesses?.length || artifacts?.inputDocuments?.length);
}
