/**
 * A conversation with attached documents, as the application leaves it in the
 * database, for the export tests: three documents, and one ledger entry of
 * every kind that records something given from them.
 *
 * It is written through the functions the application uses (upload, attach,
 * the read handlers, the search, the quote check), so that the records have
 * the shape they really have. The entry of the Document Reader, of the
 * computation and of the verifier are appended by hand with what those
 * functions return, because running the agents needs a model
 * (`agents/__tests__/documentTools.test.ts` covers that those agents write
 * such entries).
 *
 * The caller installs the in-memory database first
 * (`documents/__tests__/memoryDb.ts`).
 *
 *   notes & data_v2.txt  3 pages; attached with the problem. Pages 1–2 read
 *                        by the Main Solver, page 1 given again to the step
 *                        verifier, page 3 only seen as a search excerpt.
 *   figure.png           attached with the problem; viewed by the Main Solver.
 *   table.csv            attached with a follow-up; given to one computation.
 */
import { checkFindings } from "../../agents/documentReaderAgent";
import { collections } from "../../db/mongo";
import type {
  Conversation,
  ConversationMessage,
  Ledger,
  LedgerEntry,
  StoredDocument,
} from "../../db/types";
import { readDocumentText, searchDocuments } from "../../documents/access";
import { commitAttachment } from "../../documents/attach";
import { ingestUpload } from "../../documents/ingest";
import { resolveInputDocuments } from "../../documents/inputFiles";
import { splitIntoPages } from "../../documents/textPages";
import { conversationRepo } from "../../repositories/conversationRepo";
import { documentsRepo } from "../../repositories/documentsRepo";
import { ledgerRepo } from "../../repositories/ledgerRepo";
import {
  readDocumentHandler,
  recordUnfinishedDocumentAccesses,
  viewDocumentPageHandler,
} from "../../tools/documentTools";
import type { ToolContext } from "../../tools/types";

const OWNER = "github:1001";

/** A 1x1 PNG. */
export const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

export const MASS = "The bob of the pendulum has mass m = 2.5 kg and hangs from a rod of length 0.8 m.";
export const DAMPING = "The damping coefficient measured in the second run is gamma = 0.31 per second.";
export const INVENTED = "The damping coefficient is gamma = 0.99 per second.";

const filler = (tag: string, lines: number) =>
  Array.from({ length: lines }, (_, i) => `${tag} ${i + 1} `.padEnd(79, ".") + "\n").join("");

export const NOTES_NAME = "notes & data_v2.txt";
export const NOTES = `${MASS}\n${filler("setup", 60)}${filler("method", 50)}${DAMPING}\n${filler("results", 20)}`;
export const NOTES_PAGES = splitIntoPages(NOTES);
export const TABLE = "t,x\n0,1.0\n1,2.5\n2,4.0\n";
export const QUERY = "damping coefficient";

export interface DocumentScenario {
  conversation: Conversation;
  ledger: Ledger;
  notes: StoredDocument;
  figure: StoredDocument;
  table: StoredDocument;
  /** The entries, by what they are. */
  entries: {
    read: LedgerEntry;
    view: LedgerEntry;
    followup: LedgerEntry;
    lookup: LedgerEntry;
    computation: LedgerEntry;
    verification: LedgerEntry;
    unfinished: LedgerEntry;
  };
  messages: { problem: ConversationMessage; followup: ConversationMessage };
}

/**
 * Entries are listed by time. Each step of the scenario gets a time of its
 * own, one second after the previous one, so that their order does not
 * depend on how fast the test runs.
 */
async function restamp(collection: "ledgerEntries" | "conversationMessages", id: string, at: Date) {
  const target = collection === "ledgerEntries" ? collections.ledgerEntries() : collections.conversationMessages();
  await (target as any).updateOne({ _id: id }, { $set: { createdAt: at } });
}

export async function documentScenario(): Promise<DocumentScenario> {
  let clock = Date.UTC(2026, 10, 14, 9, 0, 0);
  const tick = () => new Date((clock += 1000));

  const created = tick();
  const conversation: Conversation = {
    _id: "conv_docs",
    userId: OWNER,
    problemId: "prob_docs",
    ledgerId: "ledg_docs",
    title: "Damped pendulum & its period",
    status: "active",
    reasoningSpeed: "high",
    createdAt: created,
    updatedAt: created,
  };
  const ledger: Ledger = {
    _id: "ledg_docs",
    problemId: "prob_docs",
    conversationId: "conv_docs",
    status: "active",
    problemStatement: "Find the period of the damped pendulum described in the notes.",
    createdAt: created,
    updatedAt: created,
  };
  await collections.conversations().insertOne(conversation);
  await collections.ledgers().insertOne(ledger);
  const target = { conversationId: conversation._id, ledgerId: ledger._id };

  // The problem, with two documents.
  const uploads = [
    await ingestUpload({ userId: OWNER, name: NOTES_NAME, data: Buffer.from(NOTES) }),
    await ingestUpload({ userId: OWNER, name: "figure.png", data: PNG }),
  ];
  const [notes, figure] = await commitAttachment(uploads, target);
  const problem = await conversationRepo.appendMessage({
    conversationId: conversation._id,
    role: "user",
    content: ledger.problemStatement,
    documentIds: [notes._id, figure._id],
  });
  await restamp("conversationMessages", problem._id, tick());

  const ctx: ToolContext = {
    conversation,
    ledger,
    extraInputItems: [],
    reasoningSpeed: "high",
    documents: [notes, figure],
  };
  const call = (name: string, args: unknown) =>
    ({ type: "function_call", call_id: "call_scenario", name, arguments: JSON.stringify(args) }) as any;
  const entryOf = async (output: string): Promise<LedgerEntry> => {
    const { ok, entryId, error } = JSON.parse(output) as { ok: boolean; entryId?: string; error?: string };
    if (!ok || !entryId) throw new Error(`The scenario could not be built: ${error ?? output}`);
    await restamp("ledgerEntries", entryId, tick());
    return (await ledgerRepo.findEntry(entryId))!;
  };
  const append = async (input: Parameters<typeof ledgerRepo.appendEntry>[0]): Promise<LedgerEntry> => {
    const entry = await ledgerRepo.appendEntry(input);
    await restamp("ledgerEntries", entry._id, tick());
    return (await ledgerRepo.findEntry(entry._id))!;
  };

  // The Main Solver reads two pages of the notes and looks at the figure.
  const read = await entryOf(
    await readDocumentHandler(
      ctx,
      call("read_document", { documentId: notes._id, fromPage: 1, toPage: 2, purpose: "Find the mass of the bob." }),
    ),
  );
  const view = await entryOf(
    await viewDocumentPageHandler(
      ctx,
      call("view_document_page", { documentId: figure._id, page: 1, purpose: "See how the rod is fixed." }),
    ),
  );

  // A follow-up, with a data file.
  const followupText = "Use the measurements in the table as well.";
  const upload = await ingestUpload({ userId: OWNER, name: "table.csv", data: Buffer.from(TABLE) });
  // Documents are listed by the time they were attached: a follow-up comes
  // later than the message before it.
  while (Date.now() <= figure.attachedAt!.getTime()) await new Promise((resolve) => setTimeout(resolve, 1));
  const [table] = await commitAttachment([upload], target);
  const followup = await append({
    ledgerId: ledger._id,
    type: "problem_followup",
    status: "accepted",
    dependsOn: [],
    content: { summary: followupText, details: { body: followupText, documentIds: [table._id] } },
    tool: "user",
    reasoningSpeed: "high",
  });
  await documentsRepo.setAttachedEntry([table._id], followup._id);
  const followupMessage = await conversationRepo.appendMessage({
    conversationId: conversation._id,
    role: "user",
    content: followupText,
    relatedEntries: [followup._id],
    documentIds: [table._id],
  });
  await restamp("conversationMessages", followupMessage._id, tick());

  // The Document Reader searches, and reports two passages of page 3: one
  // that is there and one that is not.
  const documents = await documentsRepo.listByConversation(conversation._id);
  const search = await searchDocuments(conversation._id, QUERY, [], "document_reader");
  const findings = await checkFindings(
    [
      { documentId: notes._id, page: 3, quote: DAMPING, comment: "Measured in the **second** run." },
      { documentId: notes._id, page: 3, quote: INVENTED, comment: "" },
    ],
    documents,
  );
  const lookup = await append({
    ledgerId: ledger._id,
    type: "document_lookup",
    status: "accepted",
    dependsOn: [],
    content: {
      summary: "Document lookup: 2 passages (1 unverified) — The damping is given with the results.",
      details: {
        task: "What is the damping coefficient?",
        result: "The damping is given with the results.",
        error: null,
        status: "success",
        found: true,
        findings,
      },
    },
    tool: "document_reader",
    artifacts: { openaiResponseIds: ["resp_reader_1"], documentAccesses: search.accesses },
    reasoningSpeed: "high",
  });

  // A computation is given the table.
  const inputs = (await resolveInputDocuments(conversation._id, [table._id]))!;
  const computation = await append({
    ledgerId: ledger._id,
    type: "numerical_computation",
    status: "accepted",
    dependsOn: [read._id, followup._id],
    content: {
      summary: "Fit of the measured positions",
      details: { task: "Fit x(t) to the table.", result: "slope 1.5", error: null, status: "success" },
    },
    tool: "numerical",
    artifacts: {
      code: "import os\nprint(open(os.path.join(os.environ['SOLVER_INPUTS_DIR'], 'table.csv')).read())\n",
      stdout: "slope 1.5\n",
      openaiResponseIds: ["resp_numerical_1"],
      inputDocuments: inputs.refs,
    },
    reasoningSpeed: "high",
  });

  // The step verifier is given page 1 again.
  const again = await readDocumentText(notes, 1, 1, "step_verification");
  const verification = await append({
    ledgerId: ledger._id,
    type: "verification",
    status: "accepted",
    dependsOn: [computation._id, read._id],
    content: {
      summary: `Step verification of ${computation._id}: accepted`,
      verdict: "accepted",
      justification: "The fit uses the mass stated on page 1.",
      details: { targetEntryId: computation._id, method: "document", counterExample: null, focus: "" },
    },
    tool: "step_verification",
    artifacts: { openaiResponseIds: ["resp_step_1"], documentAccesses: [again.access] },
    reasoningSpeed: "high",
  });

  // A full verification that was paused after reading page 2.
  const paused = await readDocumentText(notes, 2, 2, "full_verification");
  await recordUnfinishedDocumentAccesses(ctx, "full_verification", [paused.access], "a full verification");
  const last = (await ledgerRepo.listEntries(ledger._id)).find(
    (e) => e.type === "document_read" && e.tool === "full_verification",
  )!;
  await restamp("ledgerEntries", last._id, tick());
  const unfinished = (await ledgerRepo.findEntry(last._id))!;

  // What one model call costs, so that the header of the export names a model.
  await collections.usageRecords().insertOne({
    _id: "usage_docs_1",
    conversationId: conversation._id,
    userId: OWNER,
    ledgerId: ledger._id,
    provider: "openai",
    model: "gpt-test",
    role: "document_reader",
    tokens: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, reasoningTokens: 5, totalTokens: 120 },
    costUsd: 0.01,
    createdAt: tick(),
  } as any);

  // As they are stored now (the table knows the follow-up it came with).
  const stored = async (doc: StoredDocument) => (await documentsRepo.findById(doc._id))!;
  return {
    conversation,
    ledger,
    notes: await stored(notes),
    figure: await stored(figure),
    table: await stored(table),
    entries: { read, view, followup, lookup, computation, verification, unfinished },
    messages: { problem, followup: followupMessage },
  };
}
