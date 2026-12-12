import type {
  ResponseFunctionToolCall,
  ResponseInputItem,
} from "openai/resources/responses/responses";

import {
  Conversation,
  DocumentAccess,
  InputDocumentRef,
  Ledger,
  LedgerEntryTool,
  ReasoningSpeed,
  StoredDocument,
} from "../db/types";

/**
 * What a verification sub-agent took from the attached documents during one
 * verification. The verify handlers create it, the document tools fill it,
 * and it is saved on the `verification` entry, so that everything a verifier
 * saw of a document is on the ledger like the Main Solver's own reads.
 */
export interface DocumentTrace {
  /** The verifier the accesses are attributed to. */
  agent: LedgerEntryTool;
  accesses: DocumentAccess[];
  /** Data files placed in the sandbox for the verifier's computations. */
  inputDocuments: InputDocumentRef[];
}

export interface ToolContext {
  conversation: Conversation;
  ledger: Ledger;
  /**
   * Per-call buffer that handlers may push extra Responses API input items
   * into. The agent loop appends them right after the matching
   * `function_call_output`, so they reach the model on the next turn.
   * Used by `fetch_artifact_file` and `view_document_page` to deliver a
   * picture via an `input_image` content part.
   */
  extraInputItems: ResponseInputItem[];
  /**
   * Reasoning speed for sub-agents spawned from this turn. Resolved from
   * the conversation document at the start of a solver run and then read
   * by every tool handler that delegates to a sub-agent.
   */
  reasoningSpeed: ReasoningSpeed;
  /**
   * Abort signal forwarded by the orchestrator. Tool handlers and the
   * sub-agents they spawn should pass this signal into their own
   * `createResponse` calls so that pausing the solver run interrupts
   * in-flight model calls quickly.
   */
  signal?: AbortSignal;
  /**
   * The documents attached to the conversation when the run started. Absent
   * or empty, the document tools are not offered. A follow-up that attaches
   * more starts a new run, so this never goes stale within one.
   */
  documents?: StoredDocument[];
  /** Set while a verification sub-agent runs; see {@link DocumentTrace}. */
  documentTrace?: DocumentTrace;
}

export type ToolHandler = (
  ctx: ToolContext,
  call: ResponseFunctionToolCall,
) => Promise<string>;
