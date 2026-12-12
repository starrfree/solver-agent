/**
 * Mirror of `backend/src/db/types.ts`. Kept as plain interfaces so the
 * frontend remains decoupled from the backend module while being
 * type-aligned with the wire format.
 */

export type ConversationStatus =
  | "active"
  | "paused"
  | "solved"
  | "failed"
  | "archived";

export type ConversationRole = "user" | "assistant" | "system";

/**
 * How much reasoning effort the solver should spend per turn. `high` is the
 * deep / careful default; `fast` shaves one tier off every agent in the
 * pipeline.
 */
export type ReasoningSpeed = "high" | "fast";

export const DEFAULT_REASONING_SPEED: ReasoningSpeed = "high";

/**
 * Optional, opt-in extra tools the solver may use for a conversation. Absent /
 * `false` means the base pipeline (symbolic + numerical) only.
 */
export interface AdditionalTools {
  /** Calabi-Yau Analyst sub-agent (CYTools-backed) available to the solver. */
  cyAnalyst?: boolean;
  /** Reference Seeker sub-agent (web-search-backed) available to the solver. */
  referenceSeeker?: boolean;
}

export interface Conversation {
  _id: string;
  userId: string;
  problemId: string;
  ledgerId: string;
  title: string;
  status: ConversationStatus;
  reasoningSpeed?: ReasoningSpeed;
  /** Per-conversation opt-in extra tools (e.g. the Calabi-Yau Analyst). */
  additionalTools?: AdditionalTools;
  /** Running token/cost aggregate across every LLM call for this conversation. */
  usage?: ConversationUsage;
  createdAt: string;
  updatedAt: string;
}

/** Logical agent role an LLM call is attributed to. */
export type UsageAgentRole =
  | "main_solver"
  | "full_verification"
  | "step_verification"
  | "computation"
  | "cy_analyst"
  | "reference_seeker"
  | "document_reader"
  | "proof_narrator"
  | "side_talk";

export interface UsageTokens {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

export interface ConversationUsage extends UsageTokens {
  costUsd: number;
  calls: number;
}

export interface UsageBreakdownRow {
  role: UsageAgentRole;
  model: string;
  tokens: UsageTokens;
  costUsd: number;
  calls: number;
}

export interface ConversationMessage {
  _id: string;
  conversationId: string;
  role: ConversationRole;
  content: string;
  relatedEntries: string[];
  /** Documents attached with this message. */
  documentIds?: string[];
  createdAt: string;
}

export interface SideTalkEntryRef {
  entryId: string;
  entryType: LedgerEntryType;
  summary: string;
}

export interface SideTalkArtifactRef {
  fileId: string;
  entryId: string;
  name: string;
  mimeType: string;
}

export interface SideTalkMessage {
  _id: string;
  conversationId: string;
  role: "user" | "assistant";
  content: string;
  loadedEntries?: SideTalkEntryRef[];
  loadedArtifacts?: SideTalkArtifactRef[];
  createdAt: string;
}

export type LedgerStatus = "active" | "paused" | "solved" | "failed" | "verified";

export interface Ledger {
  _id: string;
  problemId: string;
  conversationId: string;
  status: LedgerStatus;
  problemStatement: string;
  normalizedProblem?: string;
  finalAnswer?: string;
  /** Markdown walkthrough of the successful reasoning chain (proof narrator). */
  narrative?: string;
  createdAt: string;
  updatedAt: string;
}

export type LedgerEntryType =
  | "assumption"
  | "derivation"
  | "result"
  | "symbolic_computation"
  | "numerical_computation"
  | "cy_analyst_computation"
  | "reference_lookup"
  | "document_read"
  | "document_lookup"
  | "verification"
  | "correction"
  | "final_answer"
  | "problem_followup";

export type LedgerEntryStatus = "pending" | "accepted" | "rejected" | "superseded";

export type LedgerEntryTool =
  | "main_solver"
  | "ledger"
  | "symbolic"
  | "numerical"
  | "cy_analyst"
  | "reference_seeker"
  | "document_reader"
  | "step_verification"
  | "full_verification"
  | "user";

/** Subset of `LedgerEntryTool` that corresponds to actual reasoning agents. */
export type AgentTool =
  | "main_solver"
  | "symbolic"
  | "numerical"
  | "cy_analyst"
  | "reference_seeker"
  | "document_reader"
  | "step_verification"
  | "full_verification"
  | "proof_narrator";

export interface LedgerEntryArtifact {
  /** Id of the persisted file in the generatedFiles collection. */
  fileId?: string;
  name: string;
  mimeType: string;
  size: number;
  skipped?: boolean;
  reason?: string;
}

export interface LedgerEntryContent {
  summary: string;
  details?: Record<string, unknown>;
  verdict?: "accepted" | "rejected" | "verified";
  justification?: string;
  finalAnswer?: string;
}

export interface LedgerEntryArtifacts {
  code?: string;
  stdout?: string;
  stderr?: string;
  files?: LedgerEntryArtifact[];
  durationMs?: number;
  openaiResponseIds?: string[];
  /** What this entry's agent was given from the attached documents. */
  documentAccesses?: DocumentAccess[];
  /** Attached files that were placed in the sandbox for this entry's code. */
  inputDocuments?: InputDocumentRef[];
}

// --- Attached documents --------------------------------------------------

/** How a document is handled: read as text and pages, viewed, or given to code. */
export type DocumentKind = "pdf" | "text" | "image" | "data";

export interface DocumentOutlineItem {
  title: string;
  page: number;
  level: number;
}

/** A document attached to a conversation, or an upload waiting for its message. */
export interface AttachedDocument {
  _id: string;
  name: string;
  kind: DocumentKind;
  mimeType: string;
  /** Size of the original file, in bytes. */
  size: number;
  /** SHA-256 of the original file. */
  sha256: string;
  /** Pages of a PDF, or of a text file cut into pages; 1 for an image; 0 for a data file. */
  pageCount: number;
  textChars: number;
  outline: DocumentOutlineItem[];
  /** False for a scanned PDF, whose pages can only be viewed. */
  hasTextLayer: boolean;
  /** What converted the file into text, with its version. */
  extractor: string;
  conversationId?: string;
  /** The follow-up entry the document came with; absent when it came with the problem. */
  attachedEntryId?: string;
  attachedAt?: string;
  createdAt: string;
}

/**
 * One time an agent was given content of a document. Recorded on the ledger
 * entry of that agent's work; an agent has seen nothing of a document beyond
 * what these records say.
 */
export interface DocumentAccess {
  documentId: string;
  /** Extracted text of pages; the picture of one page; or search excerpts. */
  kind: "text" | "page_image" | "search";
  fromPage?: number;
  toPage?: number;
  /** For a search: the query, and the pages whose excerpts were returned. */
  query?: string;
  pages?: number[];
  /** Hash of exactly what was given. */
  contentSha256: string;
  agent: LedgerEntryTool;
}

export interface InputDocumentRef {
  documentId: string;
  /** Name of the file in the sandbox. */
  fileName: string;
  sha256: string;
  size: number;
}

/** One passage reported by the Document Reader, in `details.findings` of a `document_lookup` entry. */
export interface DocumentFinding {
  documentId: string;
  documentName: string;
  page: number;
  quote: string;
  comment: string;
  quoteCheck: "verified" | "not_found" | "no_quote" | "no_such_page";
  /** True when the quote was found, by the server, on the cited page. */
  verified: boolean;
}

/** What may be uploaded: the file types. Neither size nor number is limited. */
export interface DocumentLimits {
  extensions: string[];
}

export interface DocumentResponse {
  document: AttachedDocument;
}

export interface DocumentsResponse {
  documents: AttachedDocument[];
}

export interface DocumentPagesResponse {
  pages: { page: number; text: string }[];
}

export interface LedgerEntry {
  _id: string;
  ledgerId: string;
  type: LedgerEntryType;
  status: LedgerEntryStatus;
  dependsOn: string[];
  content: LedgerEntryContent;
  tool: LedgerEntryTool;
  artifacts?: LedgerEntryArtifacts;
  /**
   * Reasoning speed under which the entry was produced. Used by the UI to
   * tag fast-mode entries; not exposed back to the models.
   */
  reasoningSpeed?: ReasoningSpeed;
  createdAt: string;
  updatedAt?: string;
}

// --- Wire wrapper shapes -----------------------------------------------

export interface ListConversationsResponse {
  conversations: Conversation[];
}

export interface CreateConversationResponse {
  conversationId: string;
  ledgerId: string;
  problemId: string;
}

export interface ConversationResponse {
  conversation: Conversation;
}

export interface MessagesResponse {
  messages: ConversationMessage[];
}

export interface MessageResponse {
  message: ConversationMessage;
}

export interface LedgerResponse {
  ledger: Ledger;
}

export interface EntriesResponse {
  entries: LedgerEntry[];
}

export interface UsageResponse {
  usage: ConversationUsage;
  breakdown: UsageBreakdownRow[];
}

export interface SideTalkMessagesResponse {
  messages: SideTalkMessage[];
}

export interface SideTalkReplyResponse {
  userMessage: SideTalkMessage;
  assistantMessage: SideTalkMessage;
}

// --- SSE event payloads ------------------------------------------------

export type SolverEvent =
  | {
      type: "ready";
      conversationId: string;
      ledgerId: string;
      activeAgents: AgentTool[];
    }
  | {
      type: "ledger.entry.added";
      ledgerId: string;
      conversationId: string;
      entry: LedgerEntry;
    }
  | {
      type: "ledger.entry.updated";
      ledgerId: string;
      conversationId: string;
      entry: LedgerEntry;
    }
  | {
      type: "ledger.status.changed";
      ledgerId: string;
      conversationId: string;
      status: LedgerStatus;
    }
  | {
      type: "ledger.normalized_problem.set";
      ledgerId: string;
      conversationId: string;
      normalizedProblem: string;
    }
  | {
      type: "ledger.final_answer.set";
      ledgerId: string;
      conversationId: string;
      finalAnswer: string;
    }
  | {
      type: "ledger.narrative.set";
      ledgerId: string;
      conversationId: string;
      narrative: string;
    }
  | {
      type: "conversation.message.added";
      ledgerId: string;
      conversationId: string;
      message: ConversationMessage;
    }
  | {
      type: "conversation.status.changed";
      ledgerId: string;
      conversationId: string;
      status: ConversationStatus;
    }
  | {
      type: "solver.error";
      ledgerId: string;
      conversationId: string;
      error: { code: string; message: string };
    }
  | {
      type: "agent.activity";
      ledgerId: string;
      conversationId: string;
      tool: AgentTool;
      status: "started" | "finished";
    }
  | {
      type: "usage.updated";
      ledgerId: string;
      conversationId: string;
      usage: ConversationUsage;
    }
  | { type: "heartbeat"; ts: number };

export type SolverEventName = SolverEvent["type"];
