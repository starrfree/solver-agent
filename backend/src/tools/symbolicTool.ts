import { isAbort } from "../agents/openaiClient";
import { ComputationInputs, ComputationResult } from "../agents/symbolicAgent";
import { runSymbolicAgent } from "../agents/symbolicAgent";
import { LedgerEntry, LedgerEntryArtifact, ReasoningSpeed } from "../db/types";
import { expandDocumentReads } from "../documents/access";
import { resolveInputDocuments, type SandboxInputs } from "../documents/inputFiles";
import { eventBus, trackAgentActivity } from "../events/eventBus";
import { filesRepo } from "../repositories/filesRepo";
import { ledgerRepo } from "../repositories/ledgerRepo";
import { logger } from "../util/logger";
import { ToolContext, ToolHandler } from "./types";

interface ComputeArgs {
  task: string;
  dependsOn: string[];
  /** Attached files to place in the sandbox; only the compute tools have it. */
  inputDocumentIds?: string[];
}

/**
 * The entries a computation or lookup depends on, as text for a sub-agent
 * that has no access to the ledger.
 * @param documentTexts the passages that 'document_read' entries recorded
 *   (`expandDocumentReads`). Such an entry only names pages; a sub-agent
 *   cannot go and read them, so the text itself is included.
 */
export function buildComputationContext(
  deps: LedgerEntry[],
  documentTexts: ReadonlyMap<string, string> = new Map(),
): string {
  if (deps.length === 0) return "";
  return deps
    .map((d) => {
      const detailsStr =
        d.content.details && Object.keys(d.content.details).length > 0
          ? `\n  details: ${JSON.stringify(d.content.details)}`
          : "";
      const documentText = documentTexts.get(d._id);
      const documentStr = documentText
        ? `\n  document text recorded by this entry:\n${documentText}`
        : "";
      return `[${d._id}] type=${d.type} status=${d.status} :: ${d.content.summary}${detailsStr}${documentStr}`;
    })
    .join("\n");
}

/** Ledger entry type + tool attribution for each computation-style tool. */
const COMPUTATION_TOOL_ENTRY = {
  symbolic_compute: { type: "symbolic_computation", tool: "symbolic" },
  numerical_compute: { type: "numerical_computation", tool: "numerical" },
  cy_analyst_compute: { type: "cy_analyst_computation", tool: "cy_analyst" },
  seek_references: { type: "reference_lookup", tool: "reference_seeker" },
  consult_documents: { type: "document_lookup", tool: "document_reader" },
} as const;

/** The tools whose code runs in the sandbox, and can therefore be given files. */
const TOOLS_WITH_INPUT_FILES: ReadonlySet<string> = new Set([
  "symbolic_compute",
  "numerical_compute",
  "cy_analyst_compute",
]);

/** What a sub-agent is started with by {@link makeComputationHandler}. */
export interface ComputationRunnerArgs {
  task: string;
  context?: string;
  reasoningSpeed: ReasoningSpeed;
  signal?: AbortSignal;
  /** Attached files for the code, when the tool was given `inputDocumentIds`. */
  inputs?: ComputationInputs;
}

export function makeComputationHandler(
  toolName: keyof typeof COMPUTATION_TOOL_ENTRY,
  /**
   * Starts the sub-agent. The second argument is for a sub-agent that works
   * on the conversation itself (the Document Reader); the others ignore it.
   */
  runner: (args: ComputationRunnerArgs, ctx: ToolContext) => Promise<ComputationResult>,
): ToolHandler {
  const { type: entryType, tool: entryTool } = COMPUTATION_TOOL_ENTRY[toolName];

  return async (ctx: ToolContext, call) => {
    let args: ComputeArgs;
    try {
      args = JSON.parse(call.arguments) as ComputeArgs;
    } catch (err) {
      return JSON.stringify({ ok: false, error: `Invalid JSON: ${(err as Error).message}` });
    }
    if (!args.task) {
      return JSON.stringify({ ok: false, error: "Field 'task' is required." });
    }

    try {
      const deps =
        args.dependsOn && args.dependsOn.length > 0
          ? await ledgerRepo.findEntries(ctx.ledger._id, args.dependsOn)
          : [];
      const context = buildComputationContext(
        deps,
        await expandDocumentReads(ctx.conversation._id, deps),
      );
      // A refused file (unknown id, a PDF, too large) throws here, before
      // anything runs; the message reaches the model through the catch below.
      const inputs: SandboxInputs | null = TOOLS_WITH_INPUT_FILES.has(toolName)
        ? await resolveInputDocuments(ctx.conversation._id, args.inputDocumentIds)
        : null;
      const result = await trackAgentActivity(
        {
          ledgerId: ctx.ledger._id,
          conversationId: ctx.conversation._id,
          tool: entryTool,
        },
        () =>
          runner(
            {
              task: args.task,
              reasoningSpeed: ctx.reasoningSpeed,
              ...(context ? { context } : {}),
              ...(ctx.signal ? { signal: ctx.signal } : {}),
              ...(inputs ? { inputs: { files: inputs.files, note: inputs.note } } : {}),
            },
            ctx,
          ),
      );

      const entry = await ledgerRepo.appendEntry({
        ledgerId: ctx.ledger._id,
        type: entryType,
        status: result.status === "success" ? "accepted" : "rejected",
        dependsOn: args.dependsOn ?? [],
        content: {
          summary: result.summary || `${toolName}: ${args.task.slice(0, 80)}`,
          details: {
            task: args.task,
            result: result.result,
            error: result.error,
            status: result.status,
            ...(result.extraDetails ?? {}),
          },
        },
        tool: entryTool,
        artifacts: {
          ...(result.code ? { code: result.code } : {}),
          ...(result.stdout ? { stdout: result.stdout } : {}),
          ...(result.stderr ? { stderr: result.stderr } : {}),
          ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
          openaiResponseIds: result.openaiResponseIds,
          // Which attached files the code could load, and which pages a
          // Document Reader was given: both part of what the models saw.
          ...(inputs ? { inputDocuments: inputs.refs } : {}),
          ...(result.documentAccesses?.length
            ? { documentAccesses: result.documentAccesses }
            : {}),
        },
        reasoningSpeed: ctx.reasoningSpeed,
      });

      const fileRefs: LedgerEntryArtifact[] = [];
      for (const a of result.artifacts) {
        if (a.skipped || !a.data) {
          fileRefs.push({
            name: a.name,
            mimeType: a.mimeType,
            size: a.size,
            skipped: true,
            ...(a.reason ? { reason: a.reason } : {}),
          });
          continue;
        }
        try {
          const file = await filesRepo.create({
            ledgerId: ctx.ledger._id,
            conversationId: ctx.conversation._id,
            entryId: entry._id,
            name: a.name,
            mimeType: a.mimeType,
            size: a.size,
            data: a.data,
          });
          fileRefs.push({
            fileId: file._id,
            name: a.name,
            mimeType: a.mimeType,
            size: a.size,
          });
        } catch (err) {
          logger.warn(
            { err, name: a.name, entryId: entry._id },
            "Failed to persist generated file",
          );
        }
      }

      let finalEntry: LedgerEntry = entry;
      if (fileRefs.length > 0) {
        finalEntry = await ledgerRepo.setEntryArtifactFiles(entry._id, fileRefs);
      }

      eventBus.emit({
        type: "ledger.entry.added",
        ledgerId: ctx.ledger._id,
        conversationId: ctx.conversation._id,
        entry: finalEntry,
      });

      return JSON.stringify({
        ok: result.status === "success",
        status: result.status,
        entryId: finalEntry._id,
        result: result.result,
        summary: result.summary,
        error: result.error,
        ...(result.extraDetails ?? {}),
        ...(inputs ? { inputFiles: inputs.refs.map((r) => r.fileName) } : {}),
        artifacts: fileRefs.map((a) => ({
          fileId: a.fileId ?? null,
          name: a.name,
          mimeType: a.mimeType,
          size: a.size,
          skipped: a.skipped ?? false,
          ...(a.fileId
            ? {
                url: `/api/conversations/${ctx.conversation._id}/files/${a.fileId}`,
              }
            : {}),
        })),
      });
    } catch (err) {
      if (isAbort(err)) throw err;
      logger.error({ err, toolName }, "computation tool dispatch failed");
      return JSON.stringify({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

export const symbolicComputeHandler: ToolHandler = makeComputationHandler(
  "symbolic_compute",
  runSymbolicAgent,
);
