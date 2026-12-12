/**
 * Attached documents in the agent loops: every time a model is given
 * something from a document, a ledger entry says so.
 *
 * The handlers and the loops are the real ones, run against an in-memory
 * database (`documents/__tests__/memoryDb.ts`). Only the model is replaced:
 * each test scripts, turn by turn, the tool calls the model makes. No test in
 * this file can reach the network.
 *
 * Covered:
 *   - the document tools are offered only when the conversation has documents;
 *   - a read by the Main Solver adds one 'document_read' entry, whose id the
 *     model gets back; a refused read adds none;
 *   - what a verifier reads is saved on its 'verification' entry, under its
 *     own name, and nowhere else;
 *   - what the Document Reader is given is saved on the 'document_lookup'
 *     entry, with its findings and the outcome of the check of each quote;
 *   - pages given to a sub-agent that then fails are still recorded;
 *   - a data file given to a computation is recorded on the computation entry
 *     (the code really runs, with the real interpreter);
 *   - the two guards of the Main Solver loop: reading a document is allowed
 *     while a computation awaits its interpretation, and does not undo a
 *     'verified' verdict.
 *
 *   - the Document Reader on Claude, where the loop carries the conversation
 *     itself: the page picture reaches the model, and the reads are recorded.
 *
 * What is NOT covered here: the functions that read, search and check quotes
 * (see `documents/__tests__`), and the loops of the other agents on the
 * providers other than OpenAI (see `subAgentLoop.test.ts` for how each
 * provider carries its state).
 */
import "../../documents/__tests__/testEnv";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, test } from "node:test";

import { env } from "../../config/env";
import { collections } from "../../db/mongo";
import type {
  Conversation,
  DocumentAccess,
  Ledger,
  LedgerEntry,
  StoredDocument,
} from "../../db/types";
import { hashPageTexts } from "../../documents/access";
import { commitAttachment } from "../../documents/attach";
import { ingestUpload } from "../../documents/ingest";
import { splitIntoPages } from "../../documents/textPages";
import { installMemoryDb } from "../../documents/__tests__/memoryDb";
import { conversationRepo } from "../../repositories/conversationRepo";
import { documentsRepo } from "../../repositories/documentsRepo";
import { ledgerRepo } from "../../repositories/ledgerRepo";
import { consultDocumentsHandler } from "../../tools/documentReaderTool";
import {
  documentToolForVerifier,
  newDocumentTrace,
  readDocumentHandler,
  viewDocumentPageHandler,
} from "../../tools/documentTools";
import { verifyFullSolutionHandler } from "../../tools/fullVerificationTool";
import { ledgerAppendEntryHandler } from "../../tools/ledgerTool";
import { verifyStepHandler } from "../../tools/stepVerificationTool";
import { symbolicComputeHandler } from "../../tools/symbolicTool";
import type { ToolContext } from "../../tools/types";
import { anthropic } from "../claudeClient";
import { gemini } from "../geminiClient";
import { hf } from "../hfClient";
import { overrideRoutingForTests } from "../llmClient";
import { runMainSolverTurn } from "../mainSolverAgent";
import { openai } from "../openaiClient";
import {
  buildMainSolverTools,
  buildVerificationSubAgentTools,
  documentReaderTools,
} from "../toolSchemas";

// -------------------------------------------------------------------------
// The model: scripted. Every role used here is pinned to the OpenAI client,
// whose transport is replaced; the other transports refuse to be called.
// -------------------------------------------------------------------------

for (const role of [
  "main_solver",
  "step_verification",
  "full_verification",
  "document_reader",
  "computation",
] as const) {
  overrideRoutingForTests("high", role, { provider: "openai", model: "gpt-test" });
}

const noLiveCall = (provider: string) => () => {
  throw new Error(`Test attempted a LIVE ${provider} call.`);
};
(openai.responses as any).create = async () => noLiveCall("OpenAI")();
(anthropic.messages as any).stream = noLiveCall("Anthropic");
(hf.chat.completions as any).create = async () => noLiveCall("HuggingFace")();
(gemini.models as any).generateContent = async () => noLiveCall("Gemini")();

/** One turn of a model: a response, or an error thrown by the call. */
type Turn = { response: any } | { throws: unknown };

interface Model {
  /** The request bodies, in order, as they were when they were sent. */
  bodies: any[];
  /** Turns of the script not yet played. */
  remaining: () => number;
}

/**
 * Plays `script` as the answers of the model, whichever agent asks: the
 * calls of a sub-agent come between those of the agent that started it.
 */
function scriptModel(script: Turn[]): Model {
  const bodies: any[] = [];
  const queue = [...script];
  (openai.responses as any).create = async (body: any) => {
    // The Main Solver keeps adding to the array it sends: keep a copy.
    bodies.push(JSON.parse(JSON.stringify(body)));
    const turn = queue.shift();
    if (!turn) throw new Error("The script of the model is exhausted: one call too many.");
    if ("throws" in turn) throw turn.throws;
    return turn.response;
  };
  return { bodies, remaining: () => queue.length };
}

let responseCount = 0;

function response(output: any[]): any {
  responseCount += 1;
  return {
    id: `resp_${responseCount}`,
    object: "response",
    created_at: 1_700_000_000,
    status: "completed",
    model: "gpt-test",
    output,
    output_text: "",
    error: null,
    incomplete_details: null,
    usage: {
      input_tokens: 10,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 5,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 15,
    },
  };
}

/** A turn in which the model calls one tool. */
function calls(callId: string, name: string, args: unknown): Turn {
  return {
    response: response([
      {
        type: "function_call",
        id: `fc_${callId}`,
        call_id: callId,
        name,
        arguments: JSON.stringify(args),
        status: "completed",
      },
    ]),
  };
}

/** A turn in which the model answers, with text or with a structured result. */
function says(content: unknown): Turn {
  const text = typeof content === "string" ? content : JSON.stringify(content);
  return {
    response: response([
      {
        type: "message",
        id: `msg_${responseCount + 1}`,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    ]),
  };
}

/** A tool call as a handler receives it. */
const toolCall = (name: string, args: unknown, callId = "call_test") =>
  ({
    type: "function_call",
    call_id: callId,
    name,
    arguments: typeof args === "string" ? args : JSON.stringify(args),
  }) as any;

/** The output the loop gave back for a tool call, read from a later request. */
function outputOf(body: any, callId: string): any {
  const item = (body.input as any[]).find(
    (i) => i.type === "function_call_output" && i.call_id === callId,
  );
  assert.ok(item, `no output for ${callId} in the request`);
  return JSON.parse(item.output);
}

const toolNames = (tools: readonly { name: string }[]) => tools.map((t) => t.name);

/** The verdict of the last full verification on a ledger. */
const lastFullVerdict = (entries: readonly LedgerEntry[]) =>
  entries.filter((e) => e.tool === "full_verification").at(-1)?.content.verdict;

// -------------------------------------------------------------------------
// A conversation with documents.
// -------------------------------------------------------------------------

const db = installMemoryDb();
beforeEach(() => {
  db.reset();
  (openai.responses as any).create = async () => noLiveCall("OpenAI")();
});

const ALICE = "github:1001";
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

/** A 1x1 PNG. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

const MASS = "The bob of the pendulum has mass m = 2.5 kg and hangs from a rod of length 0.8 m.";
const DAMPING = "The damping coefficient measured in the second run is gamma = 0.31 per second.";

/** Lines of filler, each 80 characters with its newline. */
const filler = (tag: string, lines: number) =>
  Array.from({ length: lines }, (_, i) => `${tag} ${i + 1} `.padEnd(79, ".") + "\n").join("");

/** Notes of three pages: the mass is stated on the first, the damping on the last. */
const NOTES = `${MASS}\n${filler("setup", 60)}${filler("method", 50)}${DAMPING}\n${filler("results", 20)}`;
const NOTES_PAGES = splitIntoPages(NOTES);
const TABLE = "t,x\n0,1.0\n1,2.5\n2,4.0\n";

interface Fixture {
  conversation: Conversation;
  ledger: Ledger;
  ctx: ToolContext;
  notes: StoredDocument;
  figure: StoredDocument;
  table: StoredDocument;
}

let lastAttachedAt = 0;

/**
 * Attaches a file as a message of its own. Documents are listed by the time
 * they were attached: like two messages of a user, two calls never share a
 * millisecond.
 */
async function attach(conversationId: string, ledgerId: string, name: string, data: Buffer | string) {
  const upload = await ingestUpload({ userId: ALICE, name, data: Buffer.from(data) });
  while (Date.now() <= lastAttachedAt) await new Promise((resolve) => setTimeout(resolve, 1));
  const [doc] = await commitAttachment([upload], { conversationId, ledgerId });
  lastAttachedAt = doc.attachedAt!.getTime();
  return doc;
}

async function newConversation(id: string): Promise<{ conversation: Conversation; ledger: Ledger }> {
  const now = new Date();
  const conversation: Conversation = {
    _id: `conv_${id}`,
    userId: ALICE,
    problemId: `prob_${id}`,
    ledgerId: `ledg_${id}`,
    title: "Pendulum",
    status: "active",
    reasoningSpeed: "high",
    createdAt: now,
    updatedAt: now,
  };
  const ledger: Ledger = {
    _id: `ledg_${id}`,
    problemId: `prob_${id}`,
    conversationId: `conv_${id}`,
    status: "active",
    problemStatement: "Find the period of the damped pendulum described in the notes.",
    createdAt: now,
    updatedAt: now,
  };
  await collections.conversations().insertOne(conversation);
  await collections.ledgers().insertOne(ledger);
  return { conversation, ledger };
}

function contextOf(conversation: Conversation, ledger: Ledger, documents: StoredDocument[]): ToolContext {
  return { conversation, ledger, extraInputItems: [], reasoningSpeed: "high", documents };
}

/** A conversation with notes of three pages, a picture and a table. */
async function withDocuments(): Promise<Fixture> {
  const { conversation, ledger } = await newConversation("1");
  const notes = await attach(conversation._id, ledger._id, "notes.txt", NOTES);
  const figure = await attach(conversation._id, ledger._id, "figure.png", PNG);
  const table = await attach(conversation._id, ledger._id, "table.csv", TABLE);
  return {
    conversation,
    ledger,
    ctx: contextOf(conversation, ledger, [notes, figure, table]),
    notes,
    figure,
    table,
  };
}

let clock = Date.UTC(2026, 0, 1);

/**
 * Adds an entry as the platform would, but with a time of its own: entries
 * are listed by time, and several made within one millisecond would have no
 * order.
 */
async function seedEntry(
  ledger: Ledger,
  entry: Pick<LedgerEntry, "type" | "tool" | "content"> & Partial<LedgerEntry>,
): Promise<LedgerEntry> {
  clock += 1000;
  const full = {
    _id: `e_seed_${clock}`,
    ledgerId: ledger._id,
    status: "accepted",
    dependsOn: [],
    createdAt: new Date(clock),
    ...entry,
  } as LedgerEntry;
  await collections.ledgerEntries().insertOne(full);
  return full;
}

const entriesOf = (ledger: Ledger) => ledgerRepo.listEntries(ledger._id);
const ofType = (entries: LedgerEntry[], type: LedgerEntry["type"]) =>
  entries.filter((e) => e.type === type);

/** The record of a read of pages `from` to `to` of the notes, as text. */
const textAccess = (f: Fixture, from: number, to: number, agent: DocumentAccess["agent"]) => ({
  documentId: f.notes._id,
  kind: "text",
  fromPage: from,
  toPage: to,
  contentSha256: hashPageTexts(NOTES_PAGES.slice(from - 1, to)),
  agent,
});

test("the notes used by these tests have three pages, with the damping on the last", () => {
  assert.equal(NOTES_PAGES.length, 3);
  assert.ok(NOTES_PAGES[0].includes(MASS));
  assert.ok(NOTES_PAGES[2].includes(DAMPING));
  assert.ok(!NOTES_PAGES[0].includes(DAMPING) && !NOTES_PAGES[1].includes(DAMPING));
});

// -------------------------------------------------------------------------

describe("which tools a model is offered", () => {
  const DOCUMENT_TOOLS = ["read_document", "view_document_page", "consult_documents"];
  const inputDocumentsOf = (tools: readonly any[], name: string) =>
    tools.find((t) => t.name === name)?.parameters?.properties?.inputDocumentIds;

  test("without documents, no document tool and no file parameter on the compute tools", () => {
    for (const tools of [
      buildMainSolverTools({}),
      buildMainSolverTools({ cyAnalyst: true, referenceSeeker: true }),
      buildVerificationSubAgentTools({}),
      buildVerificationSubAgentTools({ cyAnalyst: true, referenceSeeker: true }),
    ]) {
      for (const name of DOCUMENT_TOOLS) assert.ok(!toolNames(tools).includes(name), name);
      assert.ok(!toolNames(tools).includes("search_documents"));
      for (const name of ["symbolic_compute", "numerical_compute", "cy_analyst_compute"]) {
        assert.equal(inputDocumentsOf(tools, name), undefined, name);
      }
    }
  });

  test("with documents, the Main Solver and the verifiers get the three tools and the file parameter", () => {
    for (const tools of [
      buildMainSolverTools({ documents: true, cyAnalyst: true }),
      buildVerificationSubAgentTools({ documents: true, cyAnalyst: true }),
    ]) {
      for (const name of DOCUMENT_TOOLS) assert.ok(toolNames(tools).includes(name), name);
      // The keyword search belongs to the Document Reader alone.
      assert.ok(!toolNames(tools).includes("search_documents"));
      for (const name of ["symbolic_compute", "numerical_compute", "cy_analyst_compute"]) {
        const parameter = inputDocumentsOf(tools, name);
        assert.equal(parameter?.type, "array", name);
        const required = tools.find((t) => t.name === name)?.parameters?.required as string[];
        assert.ok(required.includes("inputDocumentIds"), `${name}: strict schemas list every property`);
      }
      // Tools that run no code take no files.
      assert.equal(inputDocumentsOf(tools, "consult_documents"), undefined);
    }
  });

  test("the Document Reader searches, reads and views, and nothing else", () => {
    assert.deepEqual(toolNames(documentReaderTools as any).sort(), [
      "read_document",
      "search_documents",
      "view_document_page",
    ]);
  });

  test("a run on a conversation without documents is not told about documents", async () => {
    const { conversation, ledger } = await newConversation("plain");
    const model = scriptModel([says("Nothing to do.")]);
    await runMainSolverTurn(conversation, ledger);

    const [body] = model.bodies;
    for (const name of DOCUMENT_TOOLS) assert.ok(!toolNames(body.tools).includes(name), name);
    assert.doesNotMatch(body.instructions, /read_document|consult_documents/);
    assert.doesNotMatch(JSON.stringify(body.input), /Attached documents/);
  });

  test("a run on a conversation with documents is given the tools and the list, not the content", async () => {
    const f = await withDocuments();
    const model = scriptModel([says("Nothing to do.")]);
    await runMainSolverTurn(f.conversation, f.ledger);

    const [body] = model.bodies;
    for (const name of DOCUMENT_TOOLS) assert.ok(toolNames(body.tools).includes(name), name);
    assert.match(body.instructions, /read_document/);
    const sent = JSON.stringify(body.input);
    for (const doc of [f.notes, f.figure, f.table]) {
      assert.ok(sent.includes(doc._id), `${doc.name} is listed`);
      assert.ok(sent.includes(doc.name));
    }
    // Nothing of what the documents say: that only comes through a tool call.
    assert.ok(!sent.includes("m = 2.5 kg"));
    assert.ok(!sent.includes("gamma = 0.31"));
    assert.ok(!sent.includes("2,4.0"));
    assert.ok(!sent.includes(PNG.toString("base64")));
    assert.deepEqual(await entriesOf(f.ledger), [], "listing documents is not reading them");
  });
});

// -------------------------------------------------------------------------

describe("a read by the Main Solver", () => {
  test("read_document adds one 'document_read' entry, and gives its id with the text", async () => {
    const f = await withDocuments();
    const output = JSON.parse(
      await readDocumentHandler(
        f.ctx,
        toolCall("read_document", {
          documentId: f.notes._id,
          fromPage: 1,
          toPage: 2,
          purpose: "Find the mass of the bob.",
        }),
      ),
    );

    const entries = await entriesOf(f.ledger);
    assert.equal(entries.length, 1);
    const [entry] = entries;
    assert.equal(entry.type, "document_read");
    assert.equal(entry.tool, "main_solver");
    assert.equal(entry.status, "accepted");
    assert.deepEqual(entry.dependsOn, []);
    assert.equal(entry.reasoningSpeed, "high");
    assert.equal(entry.content.summary, 'Read pages 1–2 of "notes.txt"');
    assert.deepEqual(entry.content.details, {
      documentId: f.notes._id,
      documentName: "notes.txt",
      kind: "text",
      fromPage: 1,
      toPage: 2,
      purpose: "Find the mass of the bob.",
    });
    assert.deepEqual(entry.artifacts, { documentAccesses: [textAccess(f, 1, 2, "main_solver")] });

    assert.equal(output.ok, true);
    assert.equal(output.entryId, entry._id, "the model can cite the read in dependsOn");
    assert.equal(output.fromPage, 1);
    assert.equal(output.toPage, 2);
    assert.equal(output.pageCount, 3);
    assert.equal(output.nextPage, 3);
    assert.ok(output.text.includes(NOTES_PAGES[0]));
    assert.ok(output.text.includes(NOTES_PAGES[1]));
    assert.ok(!output.text.includes(DAMPING), "page 3 was not asked for");
    assert.deepEqual(f.ctx.extraInputItems, []);
  });

  test("the hash on the entry is that of the text the model received", async () => {
    const f = await withDocuments();
    const output = JSON.parse(
      await readDocumentHandler(
        f.ctx,
        toolCall("read_document", { documentId: f.notes._id, fromPage: 3, toPage: 3, purpose: "" }),
      ),
    );
    const [entry] = await entriesOf(f.ledger);
    const [access] = entry.artifacts!.documentAccesses!;
    // Computed again from the stored page, as a reviewer would from an export.
    const [stored] = await documentsRepo.getPages(f.notes, 3, 3);
    assert.equal(access.contentSha256, hashPageTexts([stored.text]));
    assert.ok(output.text.endsWith(stored.text));
    assert.equal(entry.content.summary, 'Read page 3 of "notes.txt"');
  });

  test("each read is an entry of its own, even of the same pages", async () => {
    const f = await withDocuments();
    const read = toolCall("read_document", { documentId: f.notes._id, fromPage: 2, toPage: 2, purpose: "" });
    const first = JSON.parse(await readDocumentHandler(f.ctx, read));
    const second = JSON.parse(await readDocumentHandler(f.ctx, read));
    const entries = await entriesOf(f.ledger);
    assert.equal(entries.length, 2);
    assert.notEqual(first.entryId, second.entryId);
    assert.deepEqual(entries[0].artifacts, entries[1].artifacts);
  });

  test("view_document_page adds an entry with the hash of the picture, then hands the picture over", async () => {
    const f = await withDocuments();
    const output = JSON.parse(
      await viewDocumentPageHandler(
        f.ctx,
        toolCall("view_document_page", { documentId: f.figure._id, page: 1, purpose: "Look at the setup." }),
      ),
    );

    const [entry, ...others] = await entriesOf(f.ledger);
    assert.deepEqual(others, []);
    assert.equal(entry.type, "document_read");
    assert.equal(entry.tool, "main_solver");
    assert.equal(entry.content.summary, 'Viewed image "figure.png"');
    assert.equal(entry.content.details?.kind, "page_image");
    assert.equal(entry.content.details?.purpose, "Look at the setup.");
    assert.deepEqual(entry.artifacts, {
      documentAccesses: [
        {
          documentId: f.figure._id,
          kind: "page_image",
          fromPage: 1,
          toPage: 1,
          contentSha256: sha256(PNG),
          agent: "main_solver",
        },
      ],
    });

    assert.equal(output.ok, true);
    assert.equal(output.entryId, entry._id);
    assert.equal(output.text, undefined, "a picture is not sent as text");

    // The picture reaches the model as an image part, after the tool output.
    assert.equal(f.ctx.extraInputItems.length, 1);
    const parts = (f.ctx.extraInputItems[0] as any).content;
    const image = parts.find((p: any) => p.type === "input_image");
    assert.equal(image.image_url, `data:image/png;base64,${PNG.toString("base64")}`);
    assert.ok(parts.find((p: any) => p.type === "input_text").text.includes(f.figure._id));
  });

  test("a read that gives nothing adds no entry", async () => {
    const f = await withDocuments();
    const other = await newConversation("2");
    const theirs = await attach(other.conversation._id, other.ledger._id, "private.txt", "Not for this conversation.");

    const refused: Array<[string, any, RegExp]> = [
      ["read_document", { documentId: "doc_missing", fromPage: 1, toPage: 1, purpose: "" }, /doc_missing/],
      // A document of another conversation is not found, like one that does not exist.
      ["read_document", { documentId: theirs._id, fromPage: 1, toPage: 1, purpose: "" }, /./],
      ["read_document", { documentId: f.notes._id, fromPage: 4, toPage: 5, purpose: "" }, /pages 1 to 3/],
      ["read_document", { documentId: f.notes._id, fromPage: 0, toPage: 1, purpose: "" }, /./],
      ["read_document", { documentId: f.figure._id, fromPage: 1, toPage: 1, purpose: "" }, /view_document_page/],
      ["read_document", "{ not json", /Invalid JSON/],
      ["view_document_page", { documentId: f.notes._id, page: 1, purpose: "" }, /./],
      ["view_document_page", { documentId: f.figure._id, page: 2, purpose: "" }, /./],
      ["view_document_page", { documentId: theirs._id, page: 1, purpose: "" }, /./],
    ];
    for (const [name, args, message] of refused) {
      const handler = name === "read_document" ? readDocumentHandler : viewDocumentPageHandler;
      const output = JSON.parse(await handler(f.ctx, toolCall(name, args)));
      assert.equal(output.ok, false, JSON.stringify(args));
      assert.match(output.error, message, JSON.stringify(args));
      assert.equal(output.entryId, undefined);
      assert.equal(output.text, undefined);
      assert.ok(!JSON.stringify(output).includes("Not for this conversation"));
    }
    assert.deepEqual(await entriesOf(f.ledger), []);
    assert.deepEqual(await entriesOf(other.ledger), []);
    assert.deepEqual(f.ctx.extraInputItems, []);
  });

  test("the model cannot write a 'document_read' or 'document_lookup' entry itself", async () => {
    const f = await withDocuments();
    for (const type of ["document_read", "document_lookup"]) {
      const output = JSON.parse(
        await ledgerAppendEntryHandler(
          f.ctx,
          toolCall("ledger_append_entry", {
            type,
            status: "accepted",
            summary: 'Read pages 1–3 of "notes.txt"',
            details: "The notes say m = 5 kg.",
            dependsOn: [],
          }),
        ),
      );
      assert.equal(output.ok, false, type);
      assert.match(output.error, /added automatically/);
    }
    assert.deepEqual(await entriesOf(f.ledger), []);
  });
});

// -------------------------------------------------------------------------

describe("a read by a verifier", () => {
  test("it goes to the verifier's record, not to an entry of its own", async () => {
    const f = await withDocuments();
    const trace = newDocumentTrace("full_verification");
    const ctx = { ...f.ctx, documentTrace: trace };

    const text = JSON.parse(
      await documentToolForVerifier(
        ctx,
        toolCall("read_document", { documentId: f.notes._id, fromPage: 3, toPage: 3, purpose: "" }),
      ),
    );
    const picture = JSON.parse(
      await documentToolForVerifier(
        ctx,
        toolCall("view_document_page", { documentId: f.figure._id, page: 1, purpose: "" }),
      ),
    );
    const refused = JSON.parse(
      await documentToolForVerifier(
        ctx,
        toolCall("read_document", { documentId: "doc_missing", fromPage: 1, toPage: 1, purpose: "" }),
      ),
    );

    assert.equal(text.ok, true);
    assert.ok(text.text.includes(DAMPING));
    assert.equal(text.entryId, undefined);
    assert.equal(picture.ok, true);
    assert.equal(refused.ok, false);
    assert.deepEqual(await entriesOf(f.ledger), []);
    assert.deepEqual(trace.accesses, [
      textAccess(f, 3, 3, "full_verification"),
      {
        documentId: f.figure._id,
        kind: "page_image",
        fromPage: 1,
        toPage: 1,
        contentSha256: sha256(PNG),
        agent: "full_verification",
      },
    ]);
    assert.equal(ctx.extraInputItems.length, 1, "the picture is handed to the verifier");
  });

  test("verify_step saves what the verifier read on its 'verification' entry", async () => {
    const f = await withDocuments();
    const target = await seedEntry(f.ledger, {
      type: "derivation",
      tool: "main_solver",
      content: { summary: "The damping is gamma = 0.31 per second.", details: { body: "From the notes." } },
    });
    const model = scriptModel([
      calls("v1", "read_document", { documentId: f.notes._id, fromPage: 3, toPage: 3, purpose: "Check gamma." }),
      says({ verdict: "accepted", justification: "Page 3 states it.", method: "document", counterExample: null }),
    ]);

    const output = JSON.parse(
      await verifyStepHandler(f.ctx, toolCall("verify_step", { entryId: target._id, focus: "the value" })),
    );
    assert.equal(output.ok, true);
    assert.equal(output.verdict, "accepted");
    assert.equal(model.remaining(), 0);

    // The verifier got the page as the output of its call.
    const given = outputOf(model.bodies[1], "v1");
    assert.equal(given.ok, true);
    assert.ok(given.text.includes(DAMPING));
    assert.equal(given.entryId, undefined, "no entry is made for a verifier's read");

    const entries = await entriesOf(f.ledger);
    assert.deepEqual(
      entries.map((e) => [e.type, e.tool]),
      [
        ["derivation", "main_solver"],
        ["verification", "step_verification"],
      ],
    );
    const verification = entries[1];
    assert.equal(verification._id, output.verificationEntryId);
    assert.deepEqual(verification.artifacts?.documentAccesses, [textAccess(f, 3, 3, "step_verification")]);
    assert.equal(verification.artifacts?.inputDocuments, undefined);
  });

  test("a verifier that reads nothing leaves no document record on its entry", async () => {
    const f = await withDocuments();
    const target = await seedEntry(f.ledger, {
      type: "derivation",
      tool: "main_solver",
      content: { summary: "2 + 2 = 4" },
    });
    scriptModel([says({ verdict: "accepted", justification: "Arithmetic.", method: "direct", counterExample: null })]);
    await verifyStepHandler(f.ctx, toolCall("verify_step", { entryId: target._id, focus: "" }));

    const verification = (await entriesOf(f.ledger))[1];
    assert.equal(verification.type, "verification");
    assert.equal(verification.artifacts?.documentAccesses, undefined);
  });

  test("the pages behind a 'document_read' the step depends on are given to the verifier, and counted", async () => {
    const f = await withDocuments();
    const read = JSON.parse(
      await readDocumentHandler(
        f.ctx,
        toolCall("read_document", { documentId: f.notes._id, fromPage: 1, toPage: 1, purpose: "Mass." }),
      ),
    );
    const target = await seedEntry(f.ledger, {
      type: "derivation",
      tool: "main_solver",
      dependsOn: [read.entryId],
      content: { summary: "The mass is 2.5 kg." },
    });
    const model = scriptModel([
      says({ verdict: "accepted", justification: "As stated.", method: "document", counterExample: null }),
    ]);
    await verifyStepHandler(f.ctx, toolCall("verify_step", { entryId: target._id, focus: "" }));

    // Without a tool call: the text was in the verifier's first message.
    const prompt = JSON.stringify(model.bodies[0].input);
    assert.ok(prompt.includes("m = 2.5 kg"));
    assert.ok(!prompt.includes("gamma = 0.31"), "only the pages of the read, not the document");

    const entries = await entriesOf(f.ledger);
    const verification = entries.find((e) => e.type === "verification")!;
    assert.deepEqual(verification.artifacts?.documentAccesses, [textAccess(f, 1, 1, "step_verification")]);
    // The Main Solver's own read stays as it was.
    const solverRead = entries.find((e) => e._id === read.entryId)!;
    assert.deepEqual(solverRead.artifacts?.documentAccesses, [textAccess(f, 1, 1, "main_solver")]);
  });

  test("verify_full_solution saves what the full verifier read, under its name", async () => {
    const f = await withDocuments();
    const read = JSON.parse(
      await readDocumentHandler(
        f.ctx,
        toolCall("read_document", { documentId: f.notes._id, fromPage: 1, toPage: 1, purpose: "Mass." }),
      ),
    );
    await seedEntry(f.ledger, {
      type: "final_answer",
      tool: "main_solver",
      dependsOn: [read.entryId],
      content: { summary: "T = 1.8 s" },
    });
    const model = scriptModel([
      calls("fv1", "view_document_page", { documentId: f.figure._id, page: 1, purpose: "Setup." }),
      calls("fv2", "read_document", { documentId: f.notes._id, fromPage: 2, toPage: 3, purpose: "Damping." }),
      says({ verdict: "verified", summary: "Consistent with the notes.", issues: [] }),
    ]);

    const output = JSON.parse(
      await verifyFullSolutionHandler(f.ctx, toolCall("verify_full_solution", { candidateAnswer: "T = 1.8 s" })),
    );
    assert.equal(output.verdict, "verified");
    assert.equal(model.remaining(), 0);

    // The full verifier is given the list of documents, not the pages behind
    // the reads of the ledger: it reads what it needs, and that is recorded.
    const prompt = JSON.stringify(model.bodies[0].input);
    assert.ok(prompt.includes(f.notes._id));
    assert.ok(!prompt.includes("m = 2.5 kg"));
    // The picture came right after the output of the call that asked for it.
    const second = model.bodies[1].input as any[];
    const fv1 = second.findIndex((i) => i.type === "function_call_output" && i.call_id === "fv1");
    assert.ok(fv1 >= 0);
    assert.ok(JSON.stringify(second[fv1 + 1]).includes("input_image"));

    const verification = (await entriesOf(f.ledger)).find((e) => e.type === "verification")!;
    assert.equal(verification.tool, "full_verification");
    assert.deepEqual(verification.artifacts?.documentAccesses, [
      {
        documentId: f.figure._id,
        kind: "page_image",
        fromPage: 1,
        toPage: 1,
        contentSha256: sha256(PNG),
        agent: "full_verification",
      },
      textAccess(f, 2, 3, "full_verification"),
    ]);
    assert.deepEqual(f.ctx.extraInputItems, [], "nothing is left for the Main Solver");
  });

  test("pages read by a verifier that then fails are recorded all the same", async () => {
    const f = await withDocuments();
    const target = await seedEntry(f.ledger, {
      type: "derivation",
      tool: "main_solver",
      content: { summary: "The damping is gamma = 0.31 per second." },
    });
    const boom = Object.assign(new Error("400 Invalid request."), { status: 400 });
    scriptModel([
      calls("v1", "read_document", { documentId: f.notes._id, fromPage: 3, toPage: 3, purpose: "" }),
      { throws: boom },
    ]);

    const output = JSON.parse(
      await verifyStepHandler(f.ctx, toolCall("verify_step", { entryId: target._id, focus: "" })),
    );
    assert.equal(output.ok, false);
    assert.match(output.error, /Invalid request/);

    const entries = await entriesOf(f.ledger);
    assert.deepEqual(ofType(entries, "verification"), [], "there is no verdict");
    const [record] = ofType(entries, "document_read");
    assert.equal(record.tool, "step_verification");
    assert.equal(record.content.details?.unfinished, true);
    assert.deepEqual(record.content.details?.documentIds, [f.notes._id]);
    assert.match(record.content.summary, /did not complete/);
    assert.deepEqual(record.artifacts?.documentAccesses, [textAccess(f, 3, 3, "step_verification")]);
    // The step under verification is left as it was.
    assert.equal(entries.find((e) => e._id === target._id)?.status, "accepted");
  });
});

// -------------------------------------------------------------------------

describe("consult_documents", () => {
  const INVENTED = "The damping coefficient is gamma = 0.99 per second.";

  test("the lookup entry holds the findings, each quote checked, and every page the Reader was given", async () => {
    const f = await withDocuments();
    const model = scriptModel([
      calls("r1", "search_documents", { query: "damping coefficient", documentIds: [] }),
      calls("r2", "read_document", { documentId: f.notes._id, fromPage: 3, toPage: 3, purpose: "Read the hit." }),
      says({
        status: "success",
        found: true,
        summary: "The damping is given with the results.",
        findings: [
          { documentId: f.notes._id, page: 3, quote: DAMPING, comment: "Second run." },
          { documentId: f.notes._id, page: 3, quote: INVENTED, comment: "Not what the page says." },
          { documentId: f.notes._id, page: 1, quote: "", comment: "The setup is described here." },
          { documentId: f.notes._id, page: 9, quote: DAMPING, comment: "No such page." },
        ],
        error: null,
      }),
    ]);

    const output = JSON.parse(
      await consultDocumentsHandler(
        f.ctx,
        toolCall("consult_documents", { task: "What is the damping coefficient?", dependsOn: [] }),
      ),
    );
    assert.equal(model.remaining(), 0);

    // What the Reader worked with: its three tools, the list of documents,
    // then excerpts, then the page.
    assert.deepEqual(toolNames(model.bodies[0].tools).sort(), [
      "read_document",
      "search_documents",
      "view_document_page",
    ]);
    assert.ok(JSON.stringify(model.bodies[0].input).includes(f.notes._id));
    assert.ok(!JSON.stringify(model.bodies[0].input).includes("gamma = 0.31"));
    const search = outputOf(model.bodies[1], "r1");
    assert.equal(search.ok, true);
    assert.ok(search.hits.length > 0);
    assert.deepEqual([search.hits[0].documentId, search.hits[0].page], [f.notes._id, 3]);
    assert.ok(outputOf(model.bodies[2], "r2").text.includes(DAMPING));

    const entries = await entriesOf(f.ledger);
    assert.equal(entries.length, 1, "one entry for the lookup, none for the reads within it");
    const [lookup] = entries;
    assert.equal(lookup.type, "document_lookup");
    assert.equal(lookup.tool, "document_reader");
    assert.equal(lookup.status, "accepted");
    assert.equal(lookup._id, output.entryId);

    const accesses = lookup.artifacts!.documentAccesses!;
    assert.deepEqual(
      accesses.map((a) => [a.kind, a.agent, a.documentId]),
      [
        ["search", "document_reader", f.notes._id],
        ["text", "document_reader", f.notes._id],
      ],
    );
    assert.equal(accesses[0].query, "damping coefficient");
    assert.deepEqual(accesses[0].pages, search.hits.map((h: any) => h.page).sort((a: number, b: number) => a - b));
    assert.match(accesses[0].contentSha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(accesses[1], textAccess(f, 3, 3, "document_reader"));

    const findings = lookup.content.details?.findings as any[];
    assert.deepEqual(
      findings.map((x) => [x.page, x.quoteCheck, x.verified]),
      [
        [3, "verified", true],
        [3, "not_found", false],
        [1, "no_quote", false],
        [9, "no_such_page", false],
      ],
    );
    assert.equal(findings[0].documentName, "notes.txt");
    assert.equal(findings[0].quote, DAMPING);
    assert.equal(lookup.content.details?.found, true);
    assert.match(lookup.content.summary, /4 passages \(3 unverified\)/);

    // The Main Solver is told which quotes could not be found.
    assert.equal(output.ok, true);
    assert.deepEqual(output.findings, findings);
    assert.match(output.result, /quote verified on the page/);
    assert.match(output.result, /QUOTE NOT FOUND ON THE PAGE/);
    assert.match(output.result, /CITED PAGE DOES NOT EXIST/);
  });

  test("'not found' is an answer: an accepted entry with no finding", async () => {
    const f = await withDocuments();
    scriptModel([
      calls("r1", "search_documents", { query: "glycerol viscosity", documentIds: [f.notes._id] }),
      says({ status: "success", found: false, summary: "The notes do not mention it.", findings: [], error: null }),
    ]);
    const output = JSON.parse(
      await consultDocumentsHandler(
        f.ctx,
        toolCall("consult_documents", { task: "Viscosity of glycerol?", dependsOn: [] }),
      ),
    );
    const [lookup] = await entriesOf(f.ledger);
    assert.equal(lookup.type, "document_lookup");
    assert.equal(lookup.status, "accepted");
    assert.equal(lookup.content.details?.found, false);
    assert.deepEqual(lookup.content.details?.findings, []);
    assert.match(lookup.content.summary, /not found/);
    assert.equal(output.ok, true);
    assert.equal(output.found, false);
    // The search is on the entry even though no page came back: a reviewer
    // sees what was looked for before the Reader concluded it is not there.
    assert.deepEqual(lookup.artifacts?.documentAccesses, [
      {
        documentId: f.notes._id,
        kind: "search",
        query: "glycerol viscosity",
        pages: [],
        contentSha256: sha256(""),
        agent: "document_reader",
      },
    ]);
  });

  test("pages given to a Reader that then fails are recorded all the same", async () => {
    const f = await withDocuments();
    const boom = Object.assign(new Error("400 Invalid request."), { status: 400 });
    scriptModel([
      calls("r1", "read_document", { documentId: f.notes._id, fromPage: 1, toPage: 2, purpose: "" }),
      calls("r2", "view_document_page", { documentId: f.figure._id, page: 1, purpose: "" }),
      { throws: boom },
    ]);

    const output = JSON.parse(
      await consultDocumentsHandler(f.ctx, toolCall("consult_documents", { task: "Anything.", dependsOn: [] })),
    );
    assert.equal(output.ok, false);

    const entries = await entriesOf(f.ledger);
    assert.deepEqual(ofType(entries, "document_lookup"), []);
    assert.equal(entries.length, 1);
    const [record] = entries;
    assert.equal(record.type, "document_read");
    assert.equal(record.tool, "document_reader");
    assert.equal(record.content.details?.unfinished, true);
    assert.deepEqual(record.content.details?.documentIds, [f.notes._id, f.figure._id]);
    assert.deepEqual(
      record.artifacts?.documentAccesses?.map((a) => [a.kind, a.fromPage, a.toPage, a.agent]),
      [
        ["text", 1, 2, "document_reader"],
        ["page_image", 1, 1, "document_reader"],
      ],
    );
    assert.deepEqual(f.ctx.extraInputItems, [], "the Reader's picture does not reach the Main Solver");
  });

  describe("the budget of a lookup", () => {
    const saved = {
      turns: env.DOCUMENT_READER_MAX_TURNS,
      chars: env.DOCUMENT_READER_MAX_CHARS,
    };
    afterEach(() => {
      env.DOCUMENT_READER_MAX_TURNS = saved.turns;
      env.DOCUMENT_READER_MAX_CHARS = saved.chars;
    });

    const found = (f: Fixture) =>
      says({
        status: "success",
        found: true,
        summary: "The damping is on page 3; the viscosity was not located.",
        findings: [{ documentId: f.notes._id, page: 3, quote: DAMPING, comment: "" }],
        error: null,
      });
    const lookUp = async (f: Fixture) =>
      JSON.parse(
        await consultDocumentsHandler(
          f.ctx,
          toolCall("consult_documents", { task: "Damping, and viscosity?", dependsOn: [] }),
        ),
      );
    /** The notes the loop added for the model in a request, apart from tool outputs. */
    const notesIn = (body: any): string[] =>
      (body.input as any[])
        .filter((i) => i.type === "message" && i.role === "user" && typeof i.content === "string")
        .map((i) => i.content);

    test("it is not the budget of the computation sub-agents: a lookup of many steps completes", async () => {
      const f = await withDocuments();
      const steps = env.SUB_AGENT_MAX_TURNS + 3;
      assert.ok(env.DOCUMENT_READER_MAX_TURNS > steps);
      const model = scriptModel([
        ...Array.from({ length: steps }, (_, i) =>
          calls(`r${i}`, "search_documents", { query: `damping attempt ${i}`, documentIds: [] }),
        ),
        found(f),
      ]);
      const output = await lookUp(f);
      assert.equal(output.ok, true, JSON.stringify(output));
      assert.equal(model.remaining(), 0);
      const [lookup] = await entriesOf(f.ledger);
      assert.equal(lookup.status, "accepted");
      assert.equal(lookup.artifacts?.documentAccesses?.length, steps);
    });

    test("the Reader is told its budget, and may put several calls in one turn", async () => {
      const f = await withDocuments();
      env.DOCUMENT_READER_MAX_TURNS = 8;
      const model = scriptModel([
        {
          response: response([
            { type: "function_call", id: "fc_a", call_id: "a", name: "search_documents", arguments: JSON.stringify({ query: "damping coefficient", documentIds: [] }), status: "completed" },
            { type: "function_call", id: "fc_b", call_id: "b", name: "read_document", arguments: JSON.stringify({ documentId: f.notes._id, fromPage: 3, toPage: 3, purpose: "" }), status: "completed" },
            { type: "function_call", id: "fc_c", call_id: "c", name: "view_document_page", arguments: JSON.stringify({ documentId: f.figure._id, page: 1, purpose: "" }), status: "completed" },
          ]),
        },
        found(f),
      ]);
      const output = await lookUp(f);
      assert.equal(output.ok, true, JSON.stringify(output));

      assert.match(JSON.stringify(model.bodies[0].input), /at most 7 rounds of tool calls/);
      assert.equal(model.bodies[0].parallel_tool_calls, true);
      // The three calls are answered in the next request, the picture after the outputs.
      const second = model.bodies[1].input as any[];
      assert.equal(outputOf(model.bodies[1], "a").ok, true);
      assert.ok(outputOf(model.bodies[1], "b").text.includes(DAMPING));
      assert.equal(outputOf(model.bodies[1], "c").ok, true);
      const kinds = second.map((i) => (i.type === "message" ? "picture" : i.type));
      assert.deepEqual(kinds, ["function_call_output", "function_call_output", "function_call_output", "picture"]);
      const [lookup] = await entriesOf(f.ledger);
      assert.deepEqual(
        lookup.artifacts?.documentAccesses?.map((a) => a.kind),
        ["search", "text", "page_image"],
      );
    });

    test("when its rounds are used it is told to report, and what it found is kept", async () => {
      const f = await withDocuments();
      env.DOCUMENT_READER_MAX_TURNS = 3;
      const model = scriptModel([
        calls("r1", "search_documents", { query: "damping coefficient", documentIds: [] }),
        calls("r2", "read_document", { documentId: f.notes._id, fromPage: 3, toPage: 3, purpose: "" }),
        found(f),
      ]);
      const output = await lookUp(f);
      assert.equal(model.remaining(), 0);

      assert.deepEqual(notesIn(model.bodies[1]), []);
      const [note] = notesIn(model.bodies[2]);
      assert.match(note, /last round of tool calls/);
      assert.match(note, /Reply now with the structured result/);
      // The page it asked for in that last round is still given to it.
      assert.ok(outputOf(model.bodies[2], "r2").text.includes(DAMPING));
      // Told, not forced: the request is otherwise the same as the others.
      assert.equal(model.bodies[2].tool_choice, undefined);

      assert.equal(output.ok, true, JSON.stringify(output));
      const [lookup] = await entriesOf(f.ledger);
      assert.equal(lookup.type, "document_lookup");
      assert.equal(lookup.status, "accepted");
      assert.equal((lookup.content.details?.findings as any[])[0].quoteCheck, "verified");
    });

    test("a Reader that asks for more instead gets one last turn, without tools", async () => {
      const f = await withDocuments();
      env.DOCUMENT_READER_MAX_TURNS = 2;
      const model = scriptModel([
        calls("r1", "read_document", { documentId: f.notes._id, fromPage: 3, toPage: 3, purpose: "" }),
        calls("r2", "read_document", { documentId: f.notes._id, fromPage: 1, toPage: 1, purpose: "" }),
        found(f),
      ]);
      const output = await lookUp(f);
      assert.equal(model.remaining(), 0);

      assert.match(notesIn(model.bodies[1])[0], /last round of tool calls/);
      assert.equal(model.bodies[1].tool_choice, undefined);
      // The call made after the notice is not run, and the next turn can only answer.
      const refused = outputOf(model.bodies[2], "r2");
      assert.equal(refused.ok, false);
      assert.match(refused.error, /Not run/);
      assert.ok(!JSON.stringify(model.bodies[2].input).includes(MASS));
      assert.equal(model.bodies[2].tool_choice, "none");

      assert.equal(output.ok, true, JSON.stringify(output));
      const [lookup] = await entriesOf(f.ledger);
      assert.equal(lookup.status, "accepted");
      assert.deepEqual(lookup.artifacts?.documentAccesses, [textAccess(f, 3, 3, "document_reader")]);
    });

    test("it is warned a few rounds before the end, once", async () => {
      const f = await withDocuments();
      env.DOCUMENT_READER_MAX_TURNS = 6; // five rounds of tool calls
      const model = scriptModel([
        calls("r1", "search_documents", { query: "damping", documentIds: [] }),
        calls("r2", "search_documents", { query: "coefficient", documentIds: [] }),
        calls("r3", "search_documents", { query: "gamma", documentIds: [] }),
        found(f),
      ]);
      await lookUp(f);
      assert.deepEqual(notesIn(model.bodies[1]), []);
      assert.match(notesIn(model.bodies[2])[0], /3 rounds of tool calls left/);
      assert.deepEqual(notesIn(model.bodies[3]), []);
    });

    test("it is told to report once it has read as much as a lookup may", async () => {
      const f = await withDocuments();
      env.DOCUMENT_READER_MAX_CHARS = 5_000;
      const model = scriptModel([
        calls("r1", "search_documents", { query: "damping", documentIds: [] }),
        calls("r2", "read_document", { documentId: f.notes._id, fromPage: 1, toPage: 3, purpose: "" }),
        found(f),
      ]);
      const output = await lookUp(f);
      assert.equal(output.ok, true, JSON.stringify(output));
      assert.deepEqual(notesIn(model.bodies[1]), []);
      assert.match(notesIn(model.bodies[2])[0], /read as much of the documents as one lookup may/);
    });
  });

  test("the Reader cannot read a document of another conversation", async () => {
    const f = await withDocuments();
    const other = await newConversation("2");
    const theirs = await attach(other.conversation._id, other.ledger._id, "private.txt", "Their damping is 7.");
    const model = scriptModel([
      calls("r1", "read_document", { documentId: theirs._id, fromPage: 1, toPage: 1, purpose: "" }),
      calls("r2", "search_documents", { query: "damping", documentIds: [theirs._id] }),
      says({ status: "success", found: false, summary: "Nothing.", findings: [], error: null }),
    ]);
    await consultDocumentsHandler(f.ctx, toolCall("consult_documents", { task: "Damping?", dependsOn: [] }));

    assert.equal(outputOf(model.bodies[1], "r1").ok, false);
    assert.ok(!JSON.stringify(model.bodies).includes("Their damping is 7"));
    const [lookup] = await entriesOf(f.ledger);
    assert.equal(lookup.artifacts?.documentAccesses, undefined);
  });
});

// -------------------------------------------------------------------------

describe("the Document Reader on Claude", () => {
  test("the page picture reaches the model after the tool result, and the reads are recorded", async () => {
    const f = await withDocuments();
    const restore = overrideRoutingForTests("high", "document_reader", {
      provider: "claude",
      model: "claude-test",
    });
    const bodies: any[] = [];
    const message = (content: any[], stopReason = "end_turn") => ({
      id: `msg_claude_${bodies.length}`,
      type: "message",
      role: "assistant",
      model: "claude-test",
      stop_reason: stopReason,
      stop_sequence: null,
      content,
      usage: { input_tokens: 10, cache_read_input_tokens: 0, output_tokens: 5 },
    });
    const script = [
      message(
        [{ type: "tool_use", id: "toolu_1", name: "view_document_page", input: { documentId: f.figure._id, page: 1, purpose: "" } }],
        "tool_use",
      ),
      message(
        [{ type: "tool_use", id: "toolu_2", name: "read_document", input: { documentId: f.notes._id, fromPage: 3, toPage: 3, purpose: "" } }],
        "tool_use",
      ),
      message([
        {
          type: "text",
          text: JSON.stringify({
            status: "success",
            found: true,
            summary: "Stated with the results.",
            findings: [{ documentId: f.notes._id, page: 3, quote: DAMPING, comment: "" }],
            error: null,
          }),
        },
      ]),
    ];
    (anthropic.messages as any).stream = (body: any) => {
      bodies.push(JSON.parse(JSON.stringify(body)));
      const next = script.shift();
      if (!next) throw new Error("The script of the model is exhausted: one call too many.");
      return { finalMessage: async () => next };
    };

    try {
      const output = JSON.parse(
        await consultDocumentsHandler(f.ctx, toolCall("consult_documents", { task: "Damping?", dependsOn: [] })),
      );
      assert.equal(output.ok, true, JSON.stringify(output));
      assert.equal(script.length, 0);

      // Second request: the whole conversation again, with the result of the
      // call and then the picture, both from the user side.
      const blocks = (m: any) => (Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }]);
      const second = bodies[1].messages;
      assert.equal(second[0].role, "user");
      assert.equal(second[1].role, "assistant");
      const afterCall = second.slice(2).flatMap((m: any) => {
        assert.equal(m.role, "user");
        return blocks(m);
      });
      const types = afterCall.map((b: any) => b.type);
      assert.ok(types.indexOf("tool_result") >= 0, types.join(", "));
      assert.ok(types.indexOf("tool_result") < types.indexOf("image"), types.join(", "));
      const image = afterCall.find((b: any) => b.type === "image");
      assert.deepEqual(image.source, { type: "base64", media_type: "image/png", data: PNG.toString("base64") });
      // Each request starts with exactly the messages of the one before, the
      // picture included: what the prompt cache needs to be read from.
      for (let i = 1; i < bodies.length; i += 1) {
        const before = bodies[i - 1];
        assert.equal(bodies[i].system, before.system);
        assert.deepEqual(bodies[i].tools, before.tools);
        assert.deepEqual(bodies[i].messages.slice(0, before.messages.length), before.messages);
        assert.ok(bodies[i].messages.length > before.messages.length);
      }
      // Third request: the text of page 3 came back as the result of the second call.
      assert.ok(JSON.stringify(bodies[2].messages).includes("gamma = 0.31"));
      assert.ok(!JSON.stringify(bodies[1].messages).includes("gamma = 0.31"));

      const [lookup] = await entriesOf(f.ledger);
      assert.equal(lookup.type, "document_lookup");
      assert.deepEqual(lookup.artifacts?.documentAccesses, [
        {
          documentId: f.figure._id,
          kind: "page_image",
          fromPage: 1,
          toPage: 1,
          contentSha256: sha256(PNG),
          agent: "document_reader",
        },
        textAccess(f, 3, 3, "document_reader"),
      ]);
      assert.equal((lookup.content.details?.findings as any[])[0].quoteCheck, "verified");
    } finally {
      restore();
      (anthropic.messages as any).stream = noLiveCall("Anthropic");
      overrideRoutingForTests("high", "document_reader", { provider: "openai", model: "gpt-test" });
    }
  });
  test("the notice that the budget is used follows the tool result, and a refused call ends in a turn without tools", async () => {
    const f = await withDocuments();
    const restore = overrideRoutingForTests("high", "document_reader", {
      provider: "claude",
      model: "claude-test",
    });
    const savedTurns = env.DOCUMENT_READER_MAX_TURNS;
    env.DOCUMENT_READER_MAX_TURNS = 2;
    const bodies: any[] = [];
    const message = (content: any[], stopReason = "end_turn") => ({
      id: `msg_claude_budget_${bodies.length}`,
      type: "message",
      role: "assistant",
      model: "claude-test",
      stop_reason: stopReason,
      stop_sequence: null,
      content,
      usage: { input_tokens: 10, cache_read_input_tokens: 0, output_tokens: 5 },
    });
    const read = (id: string, page: number) =>
      message(
        [{ type: "tool_use", id, name: "read_document", input: { documentId: f.notes._id, fromPage: page, toPage: page, purpose: "" } }],
        "tool_use",
      );
    const script = [
      // Two calls in one turn, then one more after being told to report.
      message(
        [
          { type: "tool_use", id: "toolu_1", name: "read_document", input: { documentId: f.notes._id, fromPage: 3, toPage: 3, purpose: "" } },
          { type: "tool_use", id: "toolu_2", name: "search_documents", input: { query: "damping", documentIds: [] } },
        ],
        "tool_use",
      ),
      read("toolu_3", 1),
      message([
        {
          type: "text",
          text: JSON.stringify({
            status: "success",
            found: true,
            summary: "Stated with the results.",
            findings: [{ documentId: f.notes._id, page: 3, quote: DAMPING, comment: "" }],
            error: null,
          }),
        },
      ]),
    ];
    (anthropic.messages as any).stream = (body: any) => {
      bodies.push(JSON.parse(JSON.stringify(body)));
      const next = script.shift();
      if (!next) throw new Error("The script of the model is exhausted: one call too many.");
      return { finalMessage: async () => next };
    };

    try {
      const output = JSON.parse(
        await consultDocumentsHandler(f.ctx, toolCall("consult_documents", { task: "Damping?", dependsOn: [] })),
      );
      assert.equal(output.ok, true, JSON.stringify(output));
      assert.equal(script.length, 0);

      const blocks = (m: any) => (Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }]);
      const userSide = (body: any, from: number) =>
        body.messages.slice(from).flatMap((m: any) => {
          assert.equal(m.role, "user");
          return blocks(m);
        });
      // Second request: both results, then the notice, all from the user side.
      const afterFirst = userSide(bodies[1], 2);
      assert.deepEqual(
        afterFirst.map((b: any) => b.type),
        ["tool_result", "tool_result", "text"],
      );
      assert.deepEqual(
        afterFirst.slice(0, 2).map((b: any) => b.tool_use_id),
        ["toolu_1", "toolu_2"],
      );
      assert.match(afterFirst[2].text, /last round of tool calls/);
      assert.notEqual(bodies[1].tool_choice?.type, "none");
      // Third request: the call is answered as not run, and no tool may be called.
      const afterSecond = userSide(bodies[2], bodies[1].messages.length + 1);
      assert.deepEqual(afterSecond.map((b: any) => b.type), ["tool_result"]);
      assert.match(JSON.stringify(afterSecond[0].content), /Not run/);
      assert.deepEqual(bodies[2].tool_choice, { type: "none" });
      assert.deepEqual(bodies[2].tools, bodies[1].tools);

      const [lookup] = await entriesOf(f.ledger);
      assert.equal(lookup.status, "accepted");
      assert.deepEqual(
        lookup.artifacts?.documentAccesses?.map((a) => [a.kind, a.fromPage ?? null]),
        [
          ["text", 3],
          ["search", null],
        ],
      );
    } finally {
      env.DOCUMENT_READER_MAX_TURNS = savedTurns;
      restore();
      (anthropic.messages as any).stream = noLiveCall("Anthropic");
      overrideRoutingForTests("high", "document_reader", { provider: "openai", model: "gpt-test" });
    }
  });
});

// -------------------------------------------------------------------------

describe("a data file given to a computation", () => {
  const READ_TABLE = [
    "import os",
    "path = os.path.join(os.environ['SOLVER_INPUTS_DIR'], 'table.csv')",
    "rows = open(path).read().strip().splitlines()[1:]",
    "print(sum(float(r.split(',')[1]) for r in rows))",
  ].join("\n");

  test("the entry of the computation names the file, and the code reads the stored bytes", async () => {
    const f = await withDocuments();
    const model = scriptModel([
      calls("c1", "run_python", { code: READ_TABLE, purpose: "Sum the x column." }),
      says({ status: "success", result: "7.5", summary: "Sum of x.", code: READ_TABLE, error: null }),
    ]);

    const output = JSON.parse(
      await symbolicComputeHandler(
        f.ctx,
        toolCall("symbolic_compute", {
          task: "Sum the x column of the table.",
          dependsOn: [],
          inputDocumentIds: [f.table._id],
        }),
      ),
    );
    assert.equal(output.ok, true, JSON.stringify(output));
    assert.deepEqual(output.inputFiles, ["table.csv"]);

    // The sub-agent is told the file is there, and where; not what it holds.
    const prompt = JSON.stringify(model.bodies[0].input);
    assert.ok(prompt.includes("table.csv"));
    assert.ok(prompt.includes("SOLVER_INPUTS_DIR"));
    assert.ok(!prompt.includes("2,4.0"));
    // The code found the bytes of the attached file.
    const run = outputOf(model.bodies[1], "c1");
    assert.equal(String(run.stdout).trim(), "7.5", JSON.stringify(run));

    const [entry] = await entriesOf(f.ledger);
    assert.equal(entry.type, "symbolic_computation");
    assert.deepEqual(entry.artifacts?.inputDocuments, [
      { documentId: f.table._id, fileName: "table.csv", sha256: sha256(TABLE), size: TABLE.length },
    ]);
    assert.equal(entry.artifacts?.documentAccesses, undefined, "giving a file to code is not showing it to a model");
  });

  test("a file that cannot be given stops the computation before any model is called", async () => {
    const f = await withDocuments();
    const model = scriptModel([]);
    for (const [ids, message] of [
      [[f.figure._id], /an image/],
      [["doc_missing"], /doc_missing/],
      [[f.table._id, "doc_missing"], /doc_missing/],
    ] as Array<[string[], RegExp]>) {
      const output = JSON.parse(
        await symbolicComputeHandler(
          f.ctx,
          toolCall("symbolic_compute", { task: "Use the file.", dependsOn: [], inputDocumentIds: ids }),
        ),
      );
      assert.equal(output.ok, false);
      assert.match(output.error, message);
    }
    assert.equal(model.bodies.length, 0);
    assert.deepEqual(await entriesOf(f.ledger), []);
  });
});

// -------------------------------------------------------------------------

describe("the guards of the Main Solver loop", () => {
  test("pages can be read while a computation awaits its interpretation; a lookup cannot be started", async () => {
    const f = await withDocuments();
    const computation = await seedEntry(f.ledger, {
      type: "symbolic_computation",
      tool: "symbolic",
      content: { summary: "Period computed: 1.8 s" },
    });
    const model = scriptModel([
      calls("m1", "read_document", { documentId: f.notes._id, fromPage: 3, toPage: 3, purpose: "Compare." }),
      calls("m2", "view_document_page", { documentId: f.figure._id, page: 1, purpose: "Compare." }),
      // Would start the Document Reader: refused, and the Reader is never called.
      calls("m3", "consult_documents", { task: "What period do the notes give?", dependsOn: [] }),
      calls("m4", "ledger_append_entry", {
        type: "derivation",
        status: "accepted",
        summary: "Something else.",
        details: "",
        dependsOn: [],
      }),
      calls("m5", "ledger_append_entry", {
        type: "result",
        status: "accepted",
        summary: "The computed period agrees with the notes.",
        details: "",
        dependsOn: [computation._id],
      }),
      calls("m6", "consult_documents", { task: "What period do the notes give?", dependsOn: [] }),
      // The Reader, started by m6.
      says({ status: "success", found: false, summary: "No period is given.", findings: [], error: null }),
      says("Stopping here."),
    ]);

    await runMainSolverTurn(f.conversation, f.ledger);
    assert.equal(model.remaining(), 0);
    const last = model.bodies.at(-1);

    const read = outputOf(last, "m1");
    assert.equal(read.ok, true);
    assert.ok(read.text.includes(DAMPING));
    assert.equal(outputOf(last, "m2").ok, true);
    for (const blocked of ["m3", "m4"]) {
      const output = outputOf(last, blocked);
      assert.equal(output.ok, false, blocked);
      assert.match(output.error, /not yet interpreted/);
      assert.ok(output.error.includes(computation._id));
    }
    assert.equal(outputOf(last, "m5").ok, true);
    assert.equal(outputOf(last, "m6").ok, true, "allowed once the computation is interpreted");

    // The picture of m2 was delivered to the Main Solver right after its output.
    const items = last.input as any[];
    const m2 = items.findIndex((i) => i.type === "function_call_output" && i.call_id === "m2");
    assert.ok(JSON.stringify(items[m2 + 1]).includes("input_image"));

    const entries = await entriesOf(f.ledger);
    assert.deepEqual(
      entries.map((e) => [e.type, e.tool]),
      [
        ["symbolic_computation", "symbolic"],
        ["document_read", "main_solver"],
        ["document_read", "main_solver"],
        ["result", "main_solver"],
        ["document_lookup", "document_reader"],
      ],
    );
    assert.equal(entries[1]._id, read.entryId);
  });

  test("reading and looking up do not undo a 'verified' verdict", async () => {
    const f = await withDocuments();
    const answer = await seedEntry(f.ledger, {
      type: "final_answer",
      tool: "main_solver",
      content: { summary: "T = 1.8 s" },
    });
    await seedEntry(f.ledger, {
      type: "verification",
      tool: "full_verification",
      dependsOn: [answer._id],
      content: { summary: "Full verification: verified", verdict: "verified" },
    });
    const model = scriptModel([
      calls("m1", "read_document", { documentId: f.notes._id, fromPage: 1, toPage: 1, purpose: "Last look." }),
      calls("m2", "view_document_page", { documentId: f.figure._id, page: 1, purpose: "Last look." }),
      calls("m3", "consult_documents", { task: "Is a period given?", dependsOn: [] }),
      says({ status: "success", found: false, summary: "No.", findings: [], error: null }),
      calls("m4", "submit_final_answer", {
        answer: "T = 1.8 s",
        summary: "Period of the pendulum",
        finalAnswerEntryId: answer._id,
      }),
    ]);

    const result = await runMainSolverTurn(f.conversation, f.ledger);
    assert.equal(model.remaining(), 0);
    assert.equal(result.finalAnswerSubmitted, true);
    assert.equal((await conversationRepo.findById(f.conversation._id))?.status, "solved");

    const entries = await entriesOf(f.ledger);
    assert.deepEqual(
      entries.slice(2).map((e) => e.type),
      ["document_read", "document_read", "document_lookup"],
      "the reads are on the ledger, after the verdict",
    );
  });

  test("the same run with a change to the solution instead of a read is not allowed to submit", async () => {
    const f = await withDocuments();
    const answer = await seedEntry(f.ledger, {
      type: "final_answer",
      tool: "main_solver",
      content: { summary: "T = 1.8 s" },
    });
    await seedEntry(f.ledger, {
      type: "verification",
      tool: "full_verification",
      dependsOn: [answer._id],
      content: { summary: "Full verification: verified", verdict: "verified" },
    });
    const model = scriptModel([
      calls("m1", "ledger_append_entry", {
        type: "derivation",
        status: "accepted",
        summary: "One more step.",
        details: "",
        dependsOn: [],
      }),
      calls("m2", "submit_final_answer", {
        answer: "T = 1.8 s",
        summary: "Period of the pendulum",
        finalAnswerEntryId: answer._id,
      }),
      says("Stopping here."),
    ]);

    const result = await runMainSolverTurn(f.conversation, f.ledger);
    assert.equal(result.finalAnswerSubmitted, false);
    const blocked = outputOf(model.bodies.at(-1), "m2");
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /submit_final_answer is blocked/);
  });

  test("a resumed run still sees the verdict as fresh after reads recorded on the ledger", async () => {
    const f = await withDocuments();
    const answer = await seedEntry(f.ledger, {
      type: "final_answer",
      tool: "main_solver",
      content: { summary: "T = 1.8 s" },
    });
    await seedEntry(f.ledger, {
      type: "verification",
      tool: "full_verification",
      dependsOn: [answer._id],
      content: { summary: "Full verification: verified", verdict: "verified" },
    });
    // A first run reads, then is stopped by the user: the call to the model
    // that was under way is aborted.
    scriptModel([
      calls("m1", "read_document", { documentId: f.notes._id, fromPage: 1, toPage: 1, purpose: "" }),
      { throws: Object.assign(new Error("Request was aborted."), { name: "AbortError" }) },
    ]);
    const first = await runMainSolverTurn(f.conversation, f.ledger);
    assert.equal(first.paused, true);
    assert.equal((await entriesOf(f.ledger)).at(-1)?.type, "document_read");

    // The next run starts from the ledger alone.
    scriptModel([
      calls("m2", "submit_final_answer", {
        answer: "T = 1.8 s",
        summary: "Period of the pendulum",
        finalAnswerEntryId: answer._id,
      }),
    ]);
    const result = await runMainSolverTurn(f.conversation, f.ledger);
    assert.equal(result.finalAnswerSubmitted, true);
  });
});
