import type {
  ResponseFunctionToolCall,
  ResponseInputItem,
} from "openai/resources/responses/responses";

import { env } from "../config/env";
import { DocumentAccess, ReasoningSpeed, StoredDocument } from "../db/types";
import { searchDocuments } from "../documents/access";
import { buildDocumentManifest } from "../documents/manifest";
import { checkQuote, type QuoteCheck } from "../documents/quotes";
import { documentsRepo } from "../repositories/documentsRepo";
import { performReadDocument, performViewDocumentPage } from "../tools/documentTools";
import { ToolError } from "../util/errors";
import { logger } from "../util/logger";
import {
  createResponse,
  effortFor,
  extractAssistantText,
  findFinalMessage,
  findFunctionCalls,
  isMissingPreviousResponseError,
  providerFor,
} from "./llmClient";
import type { ComputationResult } from "./symbolicAgent";
import { DOCUMENT_READER_AGENT_PROMPT } from "./systemPrompts";
import { documentReaderResultSchema, documentReaderTools } from "./toolSchemas";

/**
 * The Document Reader sub-agent: given something to look up in the attached
 * documents, it searches them, reads the pages that matter and reports
 * findings, each with a page and a verbatim quote. The quotes are then
 * checked here, in code, against the stored text of the pages (see
 * `documents/quotes.ts`): a quote that is not on its page is reported as
 * unverified rather than passed on as fact.
 *
 * Like the other sub-agents it is stateless and never sees the ledger. It
 * returns the shared {@link ComputationResult} shape so that
 * `makeComputationHandler` persists it; the findings and the record of every
 * page it was given travel in `extraDetails` and `documentAccesses`.
 */

/** One passage reported by the Reader, after its quote has been checked. */
export interface DocumentFinding {
  documentId: string;
  documentName: string;
  page: number;
  quote: string;
  comment: string;
  /** Outcome of looking for the quote on the page. */
  quoteCheck: QuoteCheck;
  /** Shorthand for `quoteCheck === "verified"`. */
  verified: boolean;
}

export interface RunDocumentReaderInput {
  task: string;
  /** Concatenated ledger context (entries this lookup depends on). */
  context?: string;
  reasoningSpeed: ReasoningSpeed;
  signal?: AbortSignal;
  conversationId: string;
  documents: StoredDocument[];
  /**
   * Filled, as the agent works, with the record of everything it is given.
   * Owned by the caller so that it survives an interruption of the agent.
   */
  accesses: DocumentAccess[];
}

interface ReportedFinding {
  documentId: string;
  page: number;
  quote: string;
  comment: string;
}

interface ParsedReaderOutput {
  status: "success" | "error";
  found: boolean;
  summary: string;
  findings: ReportedFinding[];
  error: string | null;
}

const EMPTY_RUN = { code: "", stdout: "", stderr: "", artifacts: [] };

/**
 * The budget of one lookup.
 *
 * A lookup in a long document takes many small steps (a search, a read,
 * another search…), each a few seconds, so the Reader has a budget of its
 * own rather than that of the computation sub-agents, and may put several
 * calls in one turn. What it has read is never thrown away when the budget
 * runs out: it is told to report, and if it asks for more instead, its last
 * turn is made without tools, so that it can only answer.
 */
interface ReaderBudget {
  /** Rounds of tool calls it may make before it has to report. */
  toolRounds: number;
  /** Characters its tools may return in all (text of pages, excerpts). */
  chars: number;
}

/** Rounds left at which the Reader is told to start wrapping up. */
const HEADS_UP_ROUNDS_LEFT = 3;

const readerBudget = (): ReaderBudget => ({
  toolRounds: env.DOCUMENT_READER_MAX_TURNS - 1,
  chars: env.DOCUMENT_READER_MAX_CHARS,
});

const budgetNotice = (budget: ReaderBudget): string =>
  `Budget: you may make at most ${budget.toolRounds} rounds of tool calls, then you must report. ` +
  "A round may hold several calls: put independent calls together (several search phrasings, " +
  "several page ranges) instead of one per round.";

const headsUp = (roundsLeft: number): string =>
  `[Budget] ${roundsLeft} rounds of tool calls left. Read what matters most now; ` +
  "after them you report what you have found.";

const reportNow = (why: "rounds" | "chars"): string =>
  `[Budget] ${
    why === "rounds"
      ? "That was your last round of tool calls."
      : "You have read as much of the documents as one lookup may."
  } No further tool call will be answered. Reply now with the structured result: every passage ` +
  "you have read that answers the task, as findings, and in 'summary' which parts of the task " +
  "you answered and which you could not locate, with the searches made and the pages read. " +
  "A partial result is a valid result ('status' stays 'success').";

const NOT_RUN = JSON.stringify({
  ok: false,
  error: "Not run: the budget of this lookup is used up. Reply with the structured result now.",
});

const userNote = (text: string): ResponseInputItem =>
  ({ type: "message", role: "user", content: text }) as ResponseInputItem;

export async function runDocumentReaderAgent(
  input: RunDocumentReaderInput,
): Promise<ComputationResult> {
  const { accesses } = input;
  const manifest = buildDocumentManifest(input.documents);
  const budget = readerBudget();
  const initialMessage = [
    `What to look for:\n${input.task}`,
    ...(input.context
      ? [`Context (ledger entries this lookup depends on):\n${input.context}`]
      : []),
    manifest,
    budgetNotice(budget),
  ].join("\n\n");

  // Same state handling as the computation sub-agents: OpenAI chains turns
  // server-side; for the other back-ends the input array is carried here.
  const useServerState = providerFor(input.reasoningSpeed, "document_reader") === "openai";
  const inputItems: ResponseInputItem[] = [
    { type: "message", role: "user", content: initialMessage } as ResponseInputItem,
  ];
  let nextInput: string | ResponseInputItem[] = initialMessage;
  let previousResponseId: string | undefined;
  const openaiResponseIds: string[] = [];
  let restarts = 0;
  /** Rounds of tool calls answered so far. */
  let rounds = 0;
  /** Characters the tools have returned so far. */
  let charsRead = 0;
  /** Set once the Reader has been told to report. */
  let toldToReport = false;
  /** The next call is made without tools: the Reader asked for more after being told to report. */
  let forced = false;

  for (;;) {
    if (input.signal?.aborted) {
      throw new DOMException("aborted", "AbortError");
    }
    let response;
    try {
      response = await createResponse({
        reasoningSpeed: input.reasoningSpeed,
        reasoningRole: "document_reader",
        instructions: DOCUMENT_READER_AGENT_PROMPT,
        input: useServerState ? nextInput : inputItems,
        tools: documentReaderTools,
        reasoning: {
          effort: effortFor(input.reasoningSpeed, "document_reader"),
          summary: "auto",
        },
        responseFormat: documentReaderResultSchema,
        ...(useServerState && previousResponseId ? { previousResponseId } : {}),
        store: true,
        promptCacheKey: "document-reader-agent",
        // Several searches or reads in one turn: the loop below answers them all.
        parallelToolCalls: true,
        ...(forced ? { toolChoice: "none" as const } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (err) {
      if (
        useServerState &&
        previousResponseId !== undefined &&
        restarts < 1 &&
        isMissingPreviousResponseError(err)
      ) {
        restarts += 1;
        rounds = 0;
        charsRead = 0;
        toldToReport = false;
        forced = false;
        previousResponseId = undefined;
        nextInput = initialMessage;
        logger.warn(
          { task: input.task, err },
          "Document Reader lost its previous response; restarting from the initial input",
        );
        continue;
      }
      throw err;
    }
    openaiResponseIds.push(response.id);
    previousResponseId = response.id;

    if (!useServerState) {
      for (const item of response.output) {
        if (
          item.type === "reasoning" ||
          item.type === "function_call" ||
          item.type === "message"
        ) {
          inputItems.push(item as ResponseInputItem);
        }
      }
    }

    const calls = findFunctionCalls(response);
    if (calls.length === 0) {
      const final = findFinalMessage(response);
      const parsed = parseStructuredOutput(final ? extractAssistantText(final) : "");
      const findings = await checkFindings(parsed.findings, input.documents);
      return {
        ...toComputationResult(parsed, findings),
        documentAccesses: accesses,
        openaiResponseIds,
      };
    }

    // Asked for tools on a turn that had none: nothing more can be done.
    if (forced) break;

    const followUp: ResponseInputItem[] = [];
    if (toldToReport) {
      // It was told to report and asks for more: the calls are not run, and
      // the next turn has no tools.
      for (const call of calls) {
        followUp.push({ type: "function_call_output", call_id: call.call_id, output: NOT_RUN });
      }
      forced = true;
    } else {
      const images: ResponseInputItem[] = [];
      for (const call of calls) {
        const { output, image } = await dispatchReaderTool(call, input.conversationId, accesses);
        followUp.push({ type: "function_call_output", call_id: call.call_id, output });
        charsRead += output.length;
        if (image) images.push(image);
      }
      // Pictures go after all the tool outputs of the turn, as the API requires.
      followUp.push(...images);
      rounds += 1;
      const roundsLeft = budget.toolRounds - rounds;
      if (roundsLeft <= 0 || charsRead >= budget.chars) {
        followUp.push(userNote(reportNow(roundsLeft <= 0 ? "rounds" : "chars")));
        toldToReport = true;
      } else if (roundsLeft === HEADS_UP_ROUNDS_LEFT) {
        followUp.push(userNote(headsUp(roundsLeft)));
      }
    }
    if (useServerState) {
      nextInput = followUp;
    } else {
      inputItems.push(...followUp);
    }
  }

  logger.warn(
    { task: input.task, rounds, charsRead },
    "Document Reader used its budget and did not report",
  );
  return {
    status: "error",
    result: "",
    summary: "Document Reader used its budget without reporting.",
    error: `The Document Reader made ${rounds} rounds of tool calls and did not report when told to.`,
    ...EMPTY_RUN,
    extraDetails: { found: false, findings: [] },
    documentAccesses: accesses,
    openaiResponseIds,
  };
}

interface SearchArgs {
  query: string;
  documentIds: string[];
}

async function dispatchReaderTool(
  call: ResponseFunctionToolCall,
  conversationId: string,
  accesses: DocumentAccess[],
): Promise<{ output: string; image?: ResponseInputItem }> {
  if (call.name === "read_document" || call.name === "view_document_page") {
    const outcome =
      call.name === "read_document"
        ? await performReadDocument(conversationId, call, "document_reader")
        : await performViewDocumentPage(conversationId, call, "document_reader");
    if (outcome.access) accesses.push(outcome.access);
    return {
      output: JSON.stringify(outcome.output),
      ...(outcome.extraInputItem ? { image: outcome.extraInputItem } : {}),
    };
  }
  if (call.name === "search_documents") {
    let args: SearchArgs;
    try {
      args = JSON.parse(call.arguments) as SearchArgs;
    } catch (err) {
      return {
        output: JSON.stringify({ ok: false, error: `Invalid JSON: ${(err as Error).message}` }),
      };
    }
    if (typeof args.query !== "string" || args.query.trim() === "") {
      return { output: JSON.stringify({ ok: false, error: "Field 'query' is required." }) };
    }
    try {
      const search = await searchDocuments(
        conversationId,
        args.query,
        Array.isArray(args.documentIds) ? args.documentIds : [],
        "document_reader",
      );
      accesses.push(...search.accesses);
      return {
        output: JSON.stringify({
          ok: true,
          query: args.query,
          searched: search.searched,
          ...(search.skipped.length > 0 ? { notSearched: search.skipped } : {}),
          hits: search.hits,
          note:
            search.hits.length === 0
              ? "No page shares a word with the query. Try other words, or browse with the table of contents."
              : "Excerpts are pointers only. Read a page with read_document before reporting anything from it.",
        }),
      };
    } catch (err) {
      if (!(err instanceof ToolError)) logger.error({ err }, "search_documents failed");
      return {
        output: JSON.stringify({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }),
      };
    }
  }
  return {
    output: JSON.stringify({
      ok: false,
      error: `Unknown tool '${call.name}'. Available: search_documents, read_document, view_document_page.`,
    }),
  };
}

/** Looks for each reported quote on the page it cites. */
export async function checkFindings(
  reported: readonly ReportedFinding[],
  documents: readonly StoredDocument[],
): Promise<DocumentFinding[]> {
  const out: DocumentFinding[] = [];
  for (const finding of reported) {
    const doc = documents.find((d) => d._id === finding.documentId);
    const base = {
      documentId: finding.documentId,
      documentName: doc?.name ?? "",
      page: finding.page,
      quote: finding.quote,
      comment: finding.comment,
    };
    let quoteCheck: QuoteCheck;
    if (!doc || !Number.isInteger(finding.page) || finding.page < 1 || finding.page > doc.pageCount) {
      quoteCheck = "no_such_page";
    } else if (finding.quote.trim() === "" || (doc.kind !== "pdf" && doc.kind !== "text")) {
      quoteCheck = finding.quote.trim() === "" ? "no_quote" : "not_found";
    } else {
      const pages = await documentsRepo.getPages(doc, finding.page, finding.page + 1);
      const text = pages.find((p) => p.page === finding.page)?.text ?? "";
      const next = pages.find((p) => p.page === finding.page + 1)?.text ?? "";
      quoteCheck = checkQuote(finding.quote, text, next);
    }
    out.push({ ...base, quoteCheck, verified: quoteCheck === "verified" });
  }
  return out;
}

const QUOTE_CHECK_LABEL: Record<QuoteCheck, string> = {
  verified: "quote verified on the page",
  not_found: "QUOTE NOT FOUND ON THE PAGE — unverified",
  no_quote: "no quote — unverified",
  no_such_page: "CITED PAGE DOES NOT EXIST — unverified",
};

/** The findings as text, for the tool output and the ledger entry. */
export function renderFindings(summary: string, findings: readonly DocumentFinding[]): string {
  if (findings.length === 0) return summary;
  const lines = findings.map((f, i) => {
    const where = `${f.documentId}${f.documentName ? ` "${f.documentName}"` : ""}, p. ${f.page}`;
    const quote = f.quote.trim() === "" ? "" : ` "${f.quote.trim()}"`;
    const comment = f.comment.trim() === "" ? "" : ` — ${f.comment.trim()}`;
    return `${i + 1}. [${where}; ${QUOTE_CHECK_LABEL[f.quoteCheck]}]${quote}${comment}`;
  });
  return `${summary}\n\nFindings:\n${lines.join("\n")}`;
}

function oneLine(text: string, max: number): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  return cleaned.length <= max ? cleaned : `${cleaned.slice(0, max - 1).trimEnd()}…`;
}

function toComputationResult(
  parsed: ParsedReaderOutput,
  findings: DocumentFinding[],
): Omit<ComputationResult, "openaiResponseIds"> {
  const unverified = findings.filter((f) => !f.verified).length;
  const headline =
    parsed.status === "error"
      ? "Document lookup failed"
      : !parsed.found
        ? "Document lookup: not found"
        : `Document lookup: ${findings.length} passage${findings.length === 1 ? "" : "s"}${
            unverified > 0 ? ` (${unverified} unverified)` : ""
          }`;
  return {
    status: parsed.status,
    result: renderFindings(parsed.summary, findings),
    summary: parsed.summary ? `${headline} — ${oneLine(parsed.summary, 140)}` : headline,
    error: parsed.error,
    ...EMPTY_RUN,
    extraDetails: { found: parsed.found, findings },
  };
}

function parseStructuredOutput(text: string): ParsedReaderOutput {
  const failed = (summary: string, error: string): ParsedReaderOutput => ({
    status: "error",
    found: false,
    summary,
    findings: [],
    error,
  });
  if (!text.trim()) {
    return failed("Document Reader returned an empty message.", "empty_response");
  }
  try {
    const obj = JSON.parse(text) as Partial<ParsedReaderOutput>;
    const findings = Array.isArray(obj.findings)
      ? obj.findings.map((f) => ({
          documentId: typeof f?.documentId === "string" ? f.documentId : "",
          page: typeof f?.page === "number" ? f.page : 0,
          quote: typeof f?.quote === "string" ? f.quote : "",
          comment: typeof f?.comment === "string" ? f.comment : "",
        }))
      : [];
    return {
      status: obj.status === "success" ? "success" : "error",
      found: obj.found === true && findings.length > 0,
      summary: typeof obj.summary === "string" ? obj.summary : "",
      findings,
      error: typeof obj.error === "string" ? obj.error : null,
    };
  } catch (err) {
    return failed(
      "Document Reader produced unparsable structured output.",
      `parse_error: ${(err as Error).message}`,
    );
  }
}
