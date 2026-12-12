/**
 * Renderer-independent document model for a conversation export.
 *
 * `buildExport` turns the persisted conversation / ledger / files / usage into
 * an `ExportDocument`; `renderHtml` and `renderLatex` serialise it without
 * touching the database. Keeping the model separate makes the renderers pure
 * and testable against fixtures.
 */
import type {
  DocumentKind,
  LedgerEntryStatus,
  LedgerEntryTool,
  LedgerEntryType,
  LedgerStatus,
  ReasoningSpeed,
  UsageAgentRole,
} from "../db/types";

export interface ExportModelRow {
  role: UsageAgentRole;
  model: string;
  calls: number;
}

export interface ExportPromptRef {
  /** Constant name in `systemPrompts.ts`, e.g. `MAIN_SOLVER_PROMPT`. */
  name: string;
  /** Human label used as the heading in the System Prompts section. */
  label: string;
  /** Hex SHA-256 of the exact prompt text. */
  sha256: string;
  /** Exact prompt text. */
  text: string;
}

export interface ExportHeader {
  title: string;
  conversationId: string;
  ledgerId: string;
  /** ISO timestamp of the export. */
  exportedAt: string;
  /** ISO timestamp of the conversation's creation. */
  createdAt: string;
  ledgerStatus: LedgerStatus;
  reasoningSpeed: ReasoningSpeed;
  /** Human labels of the opt-in tools that were enabled. */
  enabledTools: string[];
  /** Models actually used, per agent role (from the usage records). */
  models: ExportModelRow[];
  /** SHA-256 over the concatenation of every included prompt's hash. */
  promptsSha256: string;
  solverAgentVersion: string;
}

export interface ExportPrompt {
  /** 0 = original problem statement, 1.. = follow-ups. */
  index: number;
  createdAt: string;
  /** Raw user text (Markdown with math). */
  content: string;
  /** Documents attached with this prompt. */
  documents?: ExportDocumentRef[];
}

/** A mention of an attached document: enough to name it and link to it. */
export interface ExportDocumentRef {
  id: string;
  name: string;
}

/** One page image a model was given, kept in the bundle. */
export interface ExportPageImage {
  page: number;
  /** Path inside the bundle, e.g. `documents/doc_x/page-0003.png`. */
  path: string;
  mimeType: string;
  /** SHA-256 of the image bytes: the `contentSha256` of the accesses that delivered it. */
  sha256: string;
}

/** A document attached to the conversation, with what the models were given of it. */
export interface ExportAttachedDocument {
  id: string;
  name: string;
  kind: DocumentKind;
  mimeType: string;
  /** Size of the original file, in bytes. */
  size: number;
  /** SHA-256 of the original file. */
  sha256: string;
  pageCount: number;
  textChars: number;
  hasTextLayer: boolean;
  /** What converted the file into text, with its version. */
  extractor: string;
  attachedAt: string;
  /** The follow-up entry it came with; absent when it came with the problem. */
  attachedEntryId?: string;
  /** Path of the original file inside the bundle; absent if it was not found in storage. */
  originalPath?: string;
  /** Path of the canonical text, page by page, inside the bundle. */
  pagesPath?: string;
  /** The page images given to models (not every page of the document). */
  pageImages: ExportPageImage[];
  /** Pages given to a model in full, as text or as a picture. */
  fullPages: number[];
  /** Pages of which a model was only given search excerpts. */
  excerptPages: number[];
  /** Ids of the entries whose code was given the file. */
  mountedBy: string[];
}

/** One time an agent was given content of a document. */
export interface ExportDocumentAccess {
  documentId: string;
  documentName: string;
  kind: "text" | "page_image" | "search";
  fromPage?: number;
  toPage?: number;
  query?: string;
  pages?: number[];
  /** Hash of exactly what was given. */
  contentSha256: string;
  agent: LedgerEntryTool;
  /** For a page image kept in the bundle: its path. */
  imagePath?: string;
}

/** A file placed in the sandbox for an entry's code. */
export interface ExportInputDocument {
  documentId: string;
  documentName: string;
  /** Name of the file in the sandbox. */
  fileName: string;
  sha256: string;
  size: number;
}

/** A passage reported by the Document Reader, with the check of its quote. */
export interface ExportDocumentFinding {
  documentId: string;
  documentName: string;
  page: number;
  quote: string;
  comment: string;
  /** `verified`, `not_found`, `no_quote` or `no_such_page`. */
  quoteCheck: string;
  verified: boolean;
}

export interface ExportMessage {
  id: string;
  role: "user" | "assistant";
  createdAt: string;
  /** Raw Markdown with math, exactly as typed / generated. */
  content: string;
  /** Ledger entry ids this message refers to (e.g. the final answer). */
  relatedEntries: string[];
  /** Documents attached with this message. */
  documents?: ExportDocumentRef[];
}

export interface ExportFile {
  /** Id of the persisted file (absent when skipped). */
  fileId?: string;
  /** File name as produced by the sandbox. */
  name: string;
  /** Path inside the bundle, e.g. `artifacts/ledg_x/figure-1.png`. */
  path: string;
  mimeType: string;
  size: number;
  /** Raster image that renderers may embed inline. */
  isImage: boolean;
  /** Not persisted (over the size cap); `path` is absent in that case. */
  skipped: boolean;
  reason?: string;
}

export interface ExportComputation {
  task?: string;
  status?: string;
  result?: string;
  error?: string;
  code?: string;
  /** Path of the code file inside the bundle, e.g. `code/ledg_x.py`. */
  codePath?: string;
  stdout?: string;
  stderr?: string;
  durationMs?: number;
  files: ExportFile[];
}

export interface ExportVerificationIssue {
  entryId: string;
  problem: string;
  requiredCorrection: string;
}

export interface ExportVerification {
  verdict?: string;
  method?: string;
  justification?: string;
  counterExample?: string;
  focus?: string;
  targetEntryId?: string;
  candidateAnswer?: string;
  issues?: ExportVerificationIssue[];
}

export interface ExportEntry {
  id: string;
  type: LedgerEntryType;
  tool: LedgerEntryTool;
  status: LedgerEntryStatus;
  reasoningSpeed?: ReasoningSpeed;
  createdAt: string;
  dependsOn: string[];
  summary: string;
  /** Markdown/LaTeX body written by the solver (assumptions, derivations, ...). */
  body?: string;
  /** Models used by the agent role that produced this entry. */
  models: string[];
  computation?: ExportComputation;
  verification?: ExportVerification;
  finalAnswer?: string;
  /** What the entry's agent was given from the attached documents. */
  documentAccesses?: ExportDocumentAccess[];
  /** Attached files placed in the sandbox for the entry's code. */
  inputDocuments?: ExportInputDocument[];
  /** Passages reported by the Document Reader (`document_lookup` entries). */
  documentFindings?: ExportDocumentFinding[];
  /** Whether the Document Reader said the documents hold what was asked for. */
  documentFound?: boolean;
  /** Why the solver read the pages (`document_read` entries). */
  documentPurpose?: string;
  /** True when the work the pages were read for did not complete. */
  documentReadUnfinished?: boolean;
  /** Documents that came with a follow-up (`problem_followup` entries). */
  attachedDocuments?: ExportDocumentRef[];
  /** Any `content.details` keys not covered by the fields above. */
  extraDetails?: Record<string, unknown>;
}

export interface ExportDocument {
  header: ExportHeader;
  prompts: ExportPrompt[];
  /** The attached documents, in the order they were attached. */
  documents: ExportAttachedDocument[];
  entries: ExportEntry[];
  systemPrompts: ExportPromptRef[];
  /**
   * Full chat transcript (user and assistant turns, oldest first). Only
   * `report.html` shows it; `report.tex` presents the prompts and
   * the ledger.
   */
  messages: ExportMessage[];
}

/** A file to place in the bundle alongside the rendered documents. */
export interface ExportBinary {
  path: string;
  data: Buffer;
}

export interface ExportBundle {
  document: ExportDocument;
  /** Machine-readable dump of the raw records (serialised to `ledger.json`). */
  ledgerJson: unknown;
  binaries: ExportBinary[];
  /** Suggested zip file name. */
  fileName: string;
}
