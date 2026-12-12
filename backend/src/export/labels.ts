/**
 * Human-readable labels shared by the Markdown and LaTeX renderers. Kept
 * exhaustive over the domain unions so adding an entry type, tool or role
 * without a label is a compile error.
 */
import type {
  DocumentKind,
  LedgerEntryStatus,
  LedgerEntryTool,
  LedgerEntryType,
  UsageAgentRole,
} from "../db/types";
import type { ExportAttachedDocument, ExportDocumentAccess } from "./types";

export const TYPE_LABELS: Record<LedgerEntryType, string> = {
  assumption: "Assumption",
  derivation: "Derivation",
  result: "Result",
  symbolic_computation: "Symbolic computation",
  numerical_computation: "Numerical computation",
  cy_analyst_computation: "Calabi-Yau computation",
  reference_lookup: "Reference lookup",
  document_read: "Document read",
  document_lookup: "Document lookup",
  verification: "Verification",
  correction: "Correction",
  final_answer: "Final answer",
  problem_followup: "Follow-up",
};

export const TOOL_LABELS: Record<LedgerEntryTool, string> = {
  main_solver: "Main solver",
  ledger: "Ledger",
  symbolic: "Symbolic agent",
  numerical: "Numerical agent",
  cy_analyst: "Calabi-Yau Analyst",
  reference_seeker: "Reference Seeker",
  document_reader: "Document Reader",
  step_verification: "Step verifier",
  full_verification: "Full-solution verifier",
  user: "User",
};

export const STATUS_LABELS: Record<LedgerEntryStatus, string> = {
  pending: "Pending",
  accepted: "Accepted",
  rejected: "Rejected",
  superseded: "Superseded",
};

export const ROLE_LABELS: Record<UsageAgentRole, string> = {
  main_solver: "Main solver",
  full_verification: "Full-solution verifier",
  step_verification: "Step verifier",
  computation: "Symbolic / numerical agents",
  cy_analyst: "Calabi-Yau Analyst",
  reference_seeker: "Reference Seeker",
  document_reader: "Document Reader",
  proof_narrator: "Proof narrator",
  side_talk: "Side-talk",
};

/** Usage role whose model produced entries attributed to a given tool. */
export const TOOL_TO_ROLE: Record<LedgerEntryTool, UsageAgentRole | null> = {
  main_solver: "main_solver",
  ledger: "main_solver",
  symbolic: "computation",
  numerical: "computation",
  cy_analyst: "cy_analyst",
  reference_seeker: "reference_seeker",
  document_reader: "document_reader",
  step_verification: "step_verification",
  full_verification: "full_verification",
  user: null,
};

export const COMPUTATION_TYPES: ReadonlySet<LedgerEntryType> = new Set<LedgerEntryType>([
  "symbolic_computation",
  "numerical_computation",
  "cy_analyst_computation",
  "reference_lookup",
  "document_lookup",
]);

export function isComputationType(type: LedgerEntryType): boolean {
  return COMPUTATION_TYPES.has(type);
}

export function isRasterImage(mimeType: string): boolean {
  return /^image\/(png|jpe?g|gif|webp|bmp)$/i.test(mimeType);
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 2 : 1)} s`;
  const m = Math.floor(s / 60);
  const rest = Math.round(s - m * 60);
  return `${m} min ${rest} s`;
}

export function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

export const DOCUMENT_KIND_LABELS: Record<DocumentKind, string> = {
  pdf: "PDF",
  text: "Text",
  image: "Image",
  data: "Data file",
};

/** What the server found when it looked for a reported quote on the page cited. */
export const QUOTE_CHECK_LABELS: Record<string, string> = {
  verified: "Quote found on the page",
  not_found: "Quote not found on the page",
  no_quote: "No quote given",
  no_such_page: "No such page",
};

/** Runs of consecutive page numbers: "3–7, 12, 15–16". */
export function formatPageRuns(pages: readonly number[]): string {
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  const runs: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const start = sorted[i];
    while (i + 1 < sorted.length && sorted[i + 1] === sorted[i] + 1) i++;
    runs.push(start === sorted[i] ? `${start}` : `${start}–${sorted[i]}`);
  }
  return runs.join(", ");
}

/** One access in words: "pages 3–7, text", "page 4, as an image", "search …". */
export function describeDocumentAccess(access: ExportDocumentAccess): string {
  if (access.kind === "search") {
    const pages = access.pages ?? [];
    const where =
      pages.length === 0 ? "nothing matched" : `excerpts of p. ${formatPageRuns(pages)}`;
    return `search “${access.query ?? ""}”: ${where}`;
  }
  const from = access.fromPage ?? 0;
  const to = access.toPage ?? from;
  if (access.kind === "page_image") return `page ${from}, as an image`;
  return from === to ? `page ${from}, text` : `pages ${from}–${to}, text`;
}

function times(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/**
 * Whether something turned the file into pages of text. Images and data files
 * are kept as they are: their `extractor` is "none", which is not shown.
 */
export function wasConverted(doc: Pick<ExportAttachedDocument, "extractor">): boolean {
  return doc.extractor !== "" && doc.extractor !== "none";
}

/** What the models were given of a document, in a sentence or two. */
export function documentCoverageSummary(doc: ExportAttachedDocument): string {
  const mounted =
    doc.mountedBy.length > 0
      ? `Given to the code of ${times(doc.mountedBy.length, "computation")}.`
      : "";
  if (doc.kind === "data") {
    return mounted
      ? `${mounted} Never read into a model's context.`
      : "Not used by any computation. Never read into a model's context.";
  }
  if (doc.kind === "image") {
    return doc.fullPages.length > 0 ? "Viewed by a model." : "Not viewed by any model.";
  }
  const parts: string[] = [];
  parts.push(
    doc.fullPages.length === 0
      ? `None of its ${times(doc.pageCount, "page")} was given to a model in full.`
      : `${doc.fullPages.length} of ${times(doc.pageCount, "page")} given to a model in full: ${formatPageRuns(doc.fullPages)}.`,
  );
  if (doc.excerptPages.length > 0) {
    parts.push(
      `Search excerpts only of ${doc.excerptPages.length} more: ${formatPageRuns(doc.excerptPages)}.`,
    );
  }
  if (mounted) parts.push(mounted);
  return parts.join(" ");
}
