import type {
  ResponseFunctionToolCall,
  ResponseInputItem,
} from "openai/resources/responses/responses";

import {
  DocumentAccess,
  LedgerEntryArtifacts,
  LedgerEntryTool,
  StoredDocument,
} from "../db/types";
import {
  readDocumentText,
  requireConversationDocument,
  viewDocumentPage,
} from "../documents/access";
import type { PageImage } from "../documents/pageImages";
import { eventBus } from "../events/eventBus";
import { ledgerRepo } from "../repositories/ledgerRepo";
import { HttpError, ToolError } from "../util/errors";
import { logger } from "../util/logger";
import { DocumentTrace, ToolContext, ToolHandler } from "./types";

/**
 * `read_document` and `view_document_page`, for every agent that has them.
 *
 * `performReadDocument` / `performViewDocumentPage` do the read and return,
 * with the tool output, the record of what was given. What happens to that
 * record depends on who asked:
 *   - the Main Solver: one `document_read` ledger entry per call (the
 *     handlers at the bottom of this file);
 *   - a verifier: collected and saved on its `verification` entry
 *     (`recordForVerifier`);
 *   - the Document Reader: saved on its `document_lookup` entry
 *     (agents/documentReaderAgent.ts).
 */

interface ReadDocumentArgs {
  documentId: string;
  fromPage: number;
  toPage: number;
  purpose: string;
}

interface ViewDocumentPageArgs {
  documentId: string;
  page: number;
  purpose: string;
}

/** The outcome of a document tool call: what goes back to the model, and what was given. */
export interface DocumentToolOutcome {
  /** The tool output, before it is serialised. `ok: false` when nothing was given. */
  output: Record<string, unknown>;
  /** Present when content was given to the model. */
  access?: DocumentAccess;
  /** The picture, to be delivered right after the tool output. */
  extraInputItem?: ResponseInputItem;
  /** For the ledger entry of the Main Solver. */
  document?: StoredDocument;
  purpose?: string;
}

function failure(err: unknown): DocumentToolOutcome {
  // Messages written for the model (ToolError) or for a user (HttpError,
  // e.g. the sandbox that draws pages is unavailable) are passed on; anything
  // else is a fault of ours and is logged.
  if (!(err instanceof ToolError) && !(err instanceof HttpError)) {
    logger.error({ err }, "document tool failed");
  }
  return { output: { ok: false, error: err instanceof Error ? err.message : String(err) } };
}

function parseArgs<T>(call: ResponseFunctionToolCall): T | DocumentToolOutcome {
  try {
    return JSON.parse(call.arguments) as T;
  } catch (err) {
    return { output: { ok: false, error: `Invalid JSON: ${(err as Error).message}` } };
  }
}

const isOutcome = (value: unknown): value is DocumentToolOutcome =>
  typeof value === "object" && value !== null && "output" in value;

/** The input item that shows a page picture to a model. */
export function pageImageInputItem(
  doc: StoredDocument,
  page: number,
  image: PageImage,
): ResponseInputItem {
  return {
    type: "message",
    role: "user",
    content: [
      {
        type: "input_text",
        text:
          doc.kind === "image"
            ? `Image document ${doc._id} ("${doc.name}").`
            : `Page ${page} of ${doc.pageCount} of document ${doc._id} ("${doc.name}"), as an image.`,
      },
      {
        type: "input_image",
        image_url: `data:${image.mimeType};base64,${image.data.toString("base64")}`,
        detail: "high",
      },
    ],
  };
}

export async function performReadDocument(
  conversationId: string,
  call: ResponseFunctionToolCall,
  agent: LedgerEntryTool,
): Promise<DocumentToolOutcome> {
  const args = parseArgs<ReadDocumentArgs>(call);
  if (isOutcome(args)) return args;
  try {
    const doc = await requireConversationDocument(conversationId, args.documentId);
    const read = await readDocumentText(doc, args.fromPage, args.toPage, agent);
    return {
      output: {
        ok: true,
        documentId: doc._id,
        name: doc.name,
        fromPage: read.fromPage,
        toPage: read.toPage,
        pageCount: doc.pageCount,
        ...(read.cut
          ? {
              note: `Only pages ${read.fromPage} to ${read.toPage} fit in one read. Continue with fromPage=${read.toPage + 1}.`,
            }
          : {}),
        nextPage: read.nextPage,
        text: read.text,
      },
      access: read.access,
      document: doc,
      purpose: args.purpose ?? "",
    };
  } catch (err) {
    return failure(err);
  }
}

export async function performViewDocumentPage(
  conversationId: string,
  call: ResponseFunctionToolCall,
  agent: LedgerEntryTool,
): Promise<DocumentToolOutcome> {
  const args = parseArgs<ViewDocumentPageArgs>(call);
  if (isOutcome(args)) return args;
  try {
    const doc = await requireConversationDocument(conversationId, args.documentId);
    const view = await viewDocumentPage(doc, args.page, agent);
    return {
      output: {
        ok: true,
        documentId: doc._id,
        name: doc.name,
        page: args.page,
        pageCount: doc.pageCount,
        contentDelivered: "input_image",
        note: "The page is appended as an input_image content part in the next user message.",
      },
      access: view.access,
      extraInputItem: pageImageInputItem(doc, args.page, view.image),
      document: doc,
      purpose: args.purpose ?? "",
    };
  } catch (err) {
    return failure(err);
  }
}

/** An empty record of what a verifier takes from the documents. */
export function newDocumentTrace(agent: LedgerEntryTool): DocumentTrace {
  return { agent, accesses: [], inputDocuments: [] };
}

/** The part of a 'verification' entry's artifacts that a trace fills. */
export function documentTraceArtifacts(
  trace: DocumentTrace,
): Pick<LedgerEntryArtifacts, "documentAccesses" | "inputDocuments"> {
  return {
    ...(trace.accesses.length > 0 ? { documentAccesses: [...trace.accesses] } : {}),
    ...(trace.inputDocuments.length > 0 ? { inputDocuments: [...trace.inputDocuments] } : {}),
  };
}

/**
 * Runs a document read for a verification sub-agent: the picture, if any,
 * goes to the context's buffer, and the record of the read to its trace.
 */
export async function documentToolForVerifier(
  ctx: ToolContext,
  call: ResponseFunctionToolCall,
): Promise<string> {
  const agent = ctx.documentTrace?.agent ?? "step_verification";
  const outcome =
    call.name === "read_document"
      ? await performReadDocument(ctx.conversation._id, call, agent)
      : await performViewDocumentPage(ctx.conversation._id, call, agent);
  if (outcome.access) ctx.documentTrace?.accesses.push(outcome.access);
  if (outcome.extraInputItem) ctx.extraInputItems.push(outcome.extraInputItem);
  return JSON.stringify(outcome.output);
}

/**
 * A Main Solver read: the content goes back to the model and a
 * `document_read` entry is appended, whose id the model gets, to cite in
 * `dependsOn`.
 */
async function recordSolverRead(ctx: ToolContext, outcome: DocumentToolOutcome): Promise<string> {
  const { access, document: doc } = outcome;
  if (!access || !doc) return JSON.stringify(outcome.output);

  const pages =
    access.fromPage === access.toPage
      ? `page ${access.fromPage}`
      : `pages ${access.fromPage}–${access.toPage}`;
  const summary =
    access.kind === "page_image"
      ? doc.kind === "image"
        ? `Viewed image "${doc.name}"`
        : `Viewed ${pages} of "${doc.name}" as an image`
      : `Read ${pages} of "${doc.name}"`;

  const entry = await ledgerRepo.appendEntry({
    ledgerId: ctx.ledger._id,
    type: "document_read",
    status: "accepted",
    dependsOn: [],
    content: {
      summary,
      details: {
        documentId: doc._id,
        documentName: doc.name,
        kind: access.kind,
        fromPage: access.fromPage,
        toPage: access.toPage,
        purpose: outcome.purpose ?? "",
      },
    },
    tool: "main_solver",
    artifacts: { documentAccesses: [access] },
    reasoningSpeed: ctx.reasoningSpeed,
  });
  eventBus.emit({
    type: "ledger.entry.added",
    ledgerId: ctx.ledger._id,
    conversationId: ctx.conversation._id,
    entry,
  });
  // Only now that the read is on the ledger is the picture handed over.
  if (outcome.extraInputItem) ctx.extraInputItems.push(outcome.extraInputItem);
  const { ok, ...rest } = outcome.output;
  return JSON.stringify({ ok, entryId: entry._id, ...rest });
}

/**
 * Saves what a sub-agent was given from the documents when its work ended
 * without the entry that would have recorded it (the run was paused, or the
 * sub-agent failed). Without this, pages a model did see would be missing
 * from the ledger.
 */
export async function recordUnfinishedDocumentAccesses(
  ctx: ToolContext,
  agent: LedgerEntryTool,
  accesses: readonly DocumentAccess[],
  work: string,
): Promise<void> {
  if (accesses.length === 0) return;
  try {
    const entry = await ledgerRepo.appendEntry({
      ledgerId: ctx.ledger._id,
      type: "document_read",
      status: "accepted",
      dependsOn: [],
      content: {
        summary: `Documents consulted during ${work} that did not complete`,
        details: {
          unfinished: true,
          documentIds: [...new Set(accesses.map((a) => a.documentId))],
        },
      },
      tool: agent,
      artifacts: { documentAccesses: [...accesses] },
      reasoningSpeed: ctx.reasoningSpeed,
    });
    eventBus.emit({
      type: "ledger.entry.added",
      ledgerId: ctx.ledger._id,
      conversationId: ctx.conversation._id,
      entry,
    });
  } catch (err) {
    logger.error({ err, agent }, "Could not record the document accesses of unfinished work");
  }
}

export const readDocumentHandler: ToolHandler = async (ctx, call) =>
  recordSolverRead(ctx, await performReadDocument(ctx.conversation._id, call, "main_solver"));

export const viewDocumentPageHandler: ToolHandler = async (ctx, call) =>
  recordSolverRead(ctx, await performViewDocumentPage(ctx.conversation._id, call, "main_solver"));
