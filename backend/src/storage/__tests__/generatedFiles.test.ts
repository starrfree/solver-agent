/**
 * The files computations produce: their bytes are in the file store and
 * their records in the database, through creation, download by a model,
 * export, fork and deletion.
 */
import "../../documents/__tests__/testEnv";

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import type { ResponseFunctionToolCall } from "openai/resources/responses/responses";

import type { Conversation, Ledger, LedgerEntry } from "../../db/types";
import { installMemoryDb } from "../../documents/__tests__/memoryDb";
import { buildExport } from "../../export/buildExport";
import { filesRepo } from "../../repositories/filesRepo";
import { ledgerRepo } from "../../repositories/ledgerRepo";
import { forkConversation } from "../../services/forkConversation";
import { fetchArtifactFileHandler } from "../../tools/fetchArtifactFileTool";
import type { ToolContext } from "../../tools/types";
import { blobKeys, setBlobStore } from "../index";
import { MemoryBlobStore } from "../memoryBlobStore";

const db = installMemoryDb();

const AT = new Date("2026-11-10T10:00:00Z");
const PLOT = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const TABLE = Buffer.from("t,x\n0,1.0\n1,2.5\n");

const conversation: Conversation = {
  _id: "conv_1",
  userId: "github:1001",
  problemId: "prob_1",
  ledgerId: "ledg_1",
  title: "A pendulum",
  status: "paused",
  createdAt: AT,
  updatedAt: AT,
};
const ledger: Ledger = {
  _id: "ledg_1",
  problemId: "prob_1",
  conversationId: "conv_1",
  status: "paused",
  problemStatement: "Find the period.",
  createdAt: AT,
  updatedAt: AT,
};
const entry: LedgerEntry = {
  _id: "entry_1",
  ledgerId: "ledg_1",
  type: "numerical_computation",
  status: "accepted",
  dependsOn: [],
  content: { summary: "Integrated the equation of motion." },
  tool: "numerical",
  artifacts: { code: "print(1)", stdout: "1\n" },
  createdAt: AT,
};

/** A conversation with one computation that produced a plot and a table. */
async function seed(): Promise<{ plotId: string; tableId: string }> {
  await db.conversations.insertOne({ ...conversation });
  await db.ledgers.insertOne({ ...ledger });
  await db.ledgerEntries.insertOne({ ...entry });
  const create = (name: string, mimeType: string, data: Buffer) =>
    filesRepo.create({
      ledgerId: "ledg_1",
      conversationId: "conv_1",
      entryId: "entry_1",
      name,
      mimeType,
      size: data.byteLength,
      data,
    });
  const plot = await create("plot.png", "image/png", PLOT);
  const table = await create("table.csv", "text/csv", TABLE);
  await ledgerRepo.setEntryArtifactFiles("entry_1", [
    { fileId: plot._id, name: "plot.png", mimeType: "image/png", size: PLOT.byteLength },
    { fileId: table._id, name: "table.csv", mimeType: "text/csv", size: TABLE.byteLength },
  ]);
  return { plotId: plot._id, tableId: table._id };
}

beforeEach(() => db.reset());

describe("a file produced by a computation", () => {
  test("has its bytes in the file store and its record, without them, in the database", async () => {
    const { plotId, tableId } = await seed();
    assert.deepEqual(db.blobs.keys(), [
      blobKeys.generatedFile("conv_1", plotId),
      blobKeys.generatedFile("conv_1", tableId),
    ].sort());
    assert.ok((await db.blobs.get(blobKeys.generatedFile("conv_1", plotId)))?.equals(PLOT));

    assert.equal(db.generatedFiles.docs.length, 2);
    for (const record of db.generatedFiles.docs) {
      assert.deepEqual(Object.keys(record).sort(), [
        "_id",
        "conversationId",
        "createdAt",
        "entryId",
        "ledgerId",
        "mimeType",
        "name",
        "size",
      ]);
    }

    const plot = await filesRepo.requireById(plotId);
    assert.deepEqual([plot.name, plot.mimeType, plot.size], ["plot.png", "image/png", PLOT.byteLength]);
    assert.ok((await filesRepo.readData(plot))?.equals(PLOT));
    assert.deepEqual((await filesRepo.findByEntry("entry_1")).map((f) => f.name), ["plot.png", "table.csv"]);
    assert.deepEqual((await filesRepo.findByLedger("ledg_1")).map((f) => f._id), [plotId, tableId]);
  });

  test("leaves nothing in the store when its record cannot be written", async () => {
    db.generatedFiles.insertOne = async () => {
      throw new Error("the database is down");
    };
    try {
      await assert.rejects(
        filesRepo.create({
          ledgerId: "ledg_1",
          conversationId: "conv_1",
          entryId: "entry_1",
          name: "plot.png",
          mimeType: "image/png",
          size: PLOT.byteLength,
          data: PLOT,
        }),
        /the database is down/,
      );
    } finally {
      delete (db.generatedFiles as { insertOne?: unknown }).insertOne;
    }
    assert.deepEqual(db.blobs.keys(), []);
    assert.equal(db.generatedFiles.docs.length, 0);
  });

  test("has no record when its bytes cannot be stored", async () => {
    class FullStore extends MemoryBlobStore {
      override async put(): Promise<void> {
        throw new Error("the store refuses");
      }
    }
    setBlobStore(new FullStore());
    await assert.rejects(
      filesRepo.create({
        ledgerId: "ledg_1",
        conversationId: "conv_1",
        entryId: "entry_1",
        name: "plot.png",
        mimeType: "image/png",
        size: PLOT.byteLength,
        data: PLOT,
      }),
      /the store refuses/,
    );
    assert.equal(db.generatedFiles.docs.length, 0);
  });

  test("goes with its conversation, and only with it", async () => {
    const { plotId } = await seed();
    const other = await filesRepo.create({
      ledgerId: "ledg_10",
      // An id that starts like the first one.
      conversationId: "conv_10",
      entryId: "entry_9",
      name: "other.csv",
      mimeType: "text/csv",
      size: 1,
      data: Buffer.from("x"),
    });

    assert.equal(await filesRepo.deleteByConversation("conv_1"), 2);
    assert.deepEqual(db.blobs.keys(), [blobKeys.generatedFile("conv_10", other._id)]);
    assert.deepEqual(db.generatedFiles.docs.map((f) => f._id), [other._id]);
    assert.equal(await filesRepo.findById(plotId), null);
    assert.equal(await filesRepo.deleteByConversation("conv_1"), 0);
  });
});

describe("a model fetching a generated file", () => {
  const context = (): ToolContext => ({
    conversation,
    ledger,
    extraInputItems: [],
    reasoningSpeed: "high",
  });
  const call = (fileId: string): ResponseFunctionToolCall => ({
    type: "function_call",
    call_id: "call_1",
    name: "fetch_artifact_file",
    arguments: JSON.stringify({ fileId, purpose: "check" }),
  });

  test("gets a small file inline, read from the store", async () => {
    const { tableId } = await seed();
    const ctx = context();
    const result = JSON.parse(await fetchArtifactFileHandler(ctx, call(tableId)));
    assert.equal(result.ok, true);
    assert.equal(result.contentDelivered, "base64");
    assert.equal(Buffer.from(result.base64, "base64").toString(), TABLE.toString());
    assert.equal(result.url, `/api/conversations/conv_1/files/${tableId}`);
    assert.deepEqual(ctx.extraInputItems, []);
  });

  test("gets an image as an image", async () => {
    const { plotId } = await seed();
    const ctx = context();
    const result = JSON.parse(await fetchArtifactFileHandler(ctx, call(plotId)));
    assert.equal(result.contentDelivered, "input_image");
    const message = ctx.extraInputItems[0] as { content: Array<{ type: string; image_url?: string }> };
    assert.equal(
      message.content.find((part) => part.type === "input_image")?.image_url,
      `data:image/png;base64,${PLOT.toString("base64")}`,
    );
  });

  test("is given the address of a large file, which is not read from the store for that", async () => {
    await db.conversations.insertOne({ ...conversation });
    const large = Buffer.alloc(300 * 1024, "7");
    const file = await filesRepo.create({
      ledgerId: "ledg_1",
      conversationId: "conv_1",
      entryId: "entry_1",
      name: "samples.csv",
      mimeType: "text/csv",
      size: large.byteLength,
      data: large,
    });
    let reads = 0;
    class CountingStore extends MemoryBlobStore {
      override async get(key: string): Promise<Buffer | null> {
        reads += 1;
        return super.get(key);
      }
    }
    setBlobStore(new CountingStore());

    const result = JSON.parse(await fetchArtifactFileHandler(context(), call(file._id)));
    assert.equal(result.ok, true);
    assert.equal(result.contentDelivered, "url_only");
    assert.equal(result.base64, undefined);
    assert.equal(reads, 0);
  });

  test("is told when the file is of another conversation, or no longer stored", async () => {
    const { tableId } = await seed();
    const foreign = await filesRepo.create({
      ledgerId: "ledg_2",
      conversationId: "conv_2",
      entryId: "entry_2",
      name: "secret.csv",
      mimeType: "text/csv",
      size: 6,
      data: Buffer.from("secret"),
    });
    const refused = JSON.parse(await fetchArtifactFileHandler(context(), call(foreign._id)));
    assert.equal(refused.ok, false);
    assert.match(refused.error, /not found in this conversation/);
    assert.ok(!JSON.stringify(refused).includes(Buffer.from("secret").toString("base64")));

    await db.blobs.delete(blobKeys.generatedFile("conv_1", tableId));
    const gone = JSON.parse(await fetchArtifactFileHandler(context(), call(tableId)));
    assert.equal(gone.ok, false);
    assert.match(gone.error, /no longer stored/);
  });
});

describe("the export of a conversation", () => {
  test("carries the files of its computations, read from the store", async () => {
    await seed();
    const bundle = await buildExport("conv_1", new Date("2026-11-14T12:00:00Z"));
    const binaries = new Map(bundle.binaries.map((b) => [b.path, b.data]));
    assert.ok(binaries.get("artifacts/entry_1/plot.png")?.equals(PLOT));
    assert.ok(binaries.get("artifacts/entry_1/table.csv")?.equals(TABLE));
    const files = bundle.document.entries[0].computation?.files ?? [];
    assert.deepEqual(
      files.map((f) => [f.name, f.path, f.skipped]),
      [
        ["plot.png", "artifacts/entry_1/plot.png", false],
        ["table.csv", "artifacts/entry_1/table.csv", false],
      ],
    );
  });

  test("says of a file whose bytes are gone that it was not found, and carries the others", async () => {
    const { plotId } = await seed();
    await db.blobs.delete(blobKeys.generatedFile("conv_1", plotId));
    const bundle = await buildExport("conv_1", new Date("2026-11-14T12:00:00Z"));
    const paths = bundle.binaries.map((b) => b.path);
    assert.ok(!paths.includes("artifacts/entry_1/plot.png"));
    assert.ok(paths.includes("artifacts/entry_1/table.csv"));
    const [plot, table] = bundle.document.entries[0].computation?.files ?? [];
    assert.deepEqual([plot.skipped, plot.reason], [true, "file not found in storage"]);
    assert.equal(table.skipped, false);
  });
});

describe("a fork", () => {
  test("gets its own copy of the generated files, which outlives the source", async () => {
    const { plotId, tableId } = await seed();
    const fork = await forkConversation({
      sourceConversationId: "conv_1",
      upToCreatedAt: new Date(AT.getTime() + 1000),
    });

    const copies = await filesRepo.findByLedger(fork.ledgerId);
    assert.deepEqual(copies.map((f) => f.name).sort(), ["plot.png", "table.csv"]);
    for (const copy of copies) {
      assert.ok(![plotId, tableId].includes(copy._id));
      assert.equal(copy.conversationId, fork.conversationId);
      assert.equal("data" in copy, false);
    }
    // The entry of the fork points at the copies, not at the files of the source.
    const [forkEntry] = await ledgerRepo.listEntries(fork.ledgerId);
    assert.deepEqual(
      (forkEntry.artifacts?.files ?? []).map((f) => f.fileId).sort(),
      copies.map((f) => f._id).sort(),
    );
    assert.equal(db.blobs.keys().length, 4);

    await filesRepo.deleteByConversation("conv_1");
    assert.deepEqual(
      db.blobs.keys(),
      copies.map((f) => blobKeys.generatedFile(fork.conversationId, f._id)).sort(),
    );
    const plot = copies.find((f) => f.name === "plot.png")!;
    assert.ok((await filesRepo.readData(plot))?.equals(PLOT));

    // And the fork exports them.
    const bundle = await buildExport(fork.conversationId, new Date("2026-11-14T12:00:00Z"));
    const exported = bundle.binaries.find((b) => b.path.endsWith("/plot.png"));
    assert.ok(exported?.data.equals(PLOT));
  });

  test("leaves out a file whose bytes are gone", async () => {
    const { plotId } = await seed();
    await db.blobs.delete(blobKeys.generatedFile("conv_1", plotId));
    const fork = await forkConversation({
      sourceConversationId: "conv_1",
      upToCreatedAt: new Date(AT.getTime() + 1000),
    });
    const copies = await filesRepo.findByLedger(fork.ledgerId);
    assert.deepEqual(copies.map((f) => f.name), ["table.csv"]);
    assert.ok(db.blobs.keys().every((key) => !key.includes(plotId)));
  });
});
