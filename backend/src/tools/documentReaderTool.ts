import { runDocumentReaderAgent } from "../agents/documentReaderAgent";
import type { ComputationResult } from "../agents/symbolicAgent";
import { DocumentAccess, ReasoningSpeed } from "../db/types";
import { documentsRepo } from "../repositories/documentsRepo";
import { recordUnfinishedDocumentAccesses } from "./documentTools";
import { makeComputationHandler } from "./symbolicTool";
import { ToolContext, ToolHandler } from "./types";

/**
 * Starts the Document Reader on the documents of the conversation.
 *
 * @param accesses receives the record of every page the Reader is given, as
 *   it works, so that the caller still has it if the Reader is interrupted.
 */
export async function consultDocuments(
  ctx: ToolContext,
  args: { task: string; context?: string; reasoningSpeed: ReasoningSpeed; signal?: AbortSignal },
  accesses: DocumentAccess[],
): Promise<ComputationResult> {
  const documents = await documentsRepo.listByConversation(ctx.conversation._id);
  if (documents.length === 0) {
    return {
      status: "error",
      result: "",
      summary: "No document is attached to this conversation.",
      code: "",
      error: "no_documents",
      stdout: "",
      stderr: "",
      artifacts: [],
      openaiResponseIds: [],
      extraDetails: { found: false, findings: [] },
    };
  }
  return runDocumentReaderAgent({
    task: args.task,
    reasoningSpeed: args.reasoningSpeed,
    conversationId: ctx.conversation._id,
    documents,
    accesses,
    ...(args.context ? { context: args.context } : {}),
    ...(args.signal ? { signal: args.signal } : {}),
  });
}

/**
 * `consult_documents` for the Main Solver: runs the Reader and persists a
 * 'document_lookup' entry holding its findings and every page it was given.
 */
export const consultDocumentsHandler: ToolHandler = makeComputationHandler(
  "consult_documents",
  async (args, ctx) => {
    const accesses: DocumentAccess[] = [];
    try {
      return await consultDocuments(ctx, args, accesses);
    } catch (err) {
      // Paused or failed part-way: no 'document_lookup' entry will be
      // written, so the pages already given are recorded on their own.
      await recordUnfinishedDocumentAccesses(ctx, "document_reader", accesses, "a document lookup");
      throw err;
    }
  },
);
