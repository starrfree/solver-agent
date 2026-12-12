/**
 * One-off migration: moves the files an earlier version kept in MongoDB to
 * the file store (the directory named by `FILE_STORAGE_DIR`).
 *
 * Until files moved to the file store, MongoDB held them: the files
 * computations produce in the field `data` of their record
 * (`generatedFiles`), the attached documents and the page images shown to
 * models in `documentBlobs`, the text of the documents in `documentPages`.
 * The present version reads none of that: until this script has run, those
 * documents and files cannot be opened.
 *
 * Run from backend/, with the same `.env` as the server (MongoDB, and
 * `FILE_STORAGE_DIR` if it is set):
 *
 *   npx tsx debug/migrateFilesToStore.ts
 *       Reports what MongoDB still holds, and how much of it is in the store
 *       already. Changes nothing.
 *
 *   npx tsx debug/migrateFilesToStore.ts --copy
 *       Copies to the store what is not there yet. MongoDB is left as it is,
 *       so the earlier version keeps working: run this BEFORE starting the
 *       present one, and nothing is ever missing.
 *
 *   npx tsx debug/migrateFilesToStore.ts --purge
 *       Removes from MongoDB each file once the same bytes have been read
 *       back from the store (copying it first if it is not there), then
 *       drops the collections left empty. Run this AFTER the present version
 *       is started: the earlier one cannot read files from the store.
 *
 * Every step can be run again; a file that could not be moved is listed and
 * stays in MongoDB.
 */
/* eslint-disable no-console */
import { parseArgs } from "node:util";

import { connectMongo, disconnectMongo, getDb } from "../src/db/mongo";
import { initBlobStore } from "../src/storage";
import { bindConfiguredFileStore } from "../src/storage/binding";
import {
  LEGACY_FILE_COLLECTIONS,
  legacyCollections,
  migrateFilesToStore,
  type MigrationMode,
  type MigrationTally,
} from "../src/storage/legacy";

const megabytes = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

function line(label: string, tally: MigrationTally, mode: MigrationMode, unit = "MB"): string {
  const size = unit === "MB" ? megabytes(tally.bytes) : `${tally.bytes.toLocaleString("en")} characters`;
  const parts = [`${String(tally.found).padStart(6)} in MongoDB (${size})`];
  if (mode === "report") {
    parts.push(`${tally.alreadyStored} already in the store`);
  } else {
    parts.push(`${tally.alreadyStored} already in the store`, `${tally.copied} copied`);
    if (mode === "purge") parts.push(`${tally.removed} removed from MongoDB`);
  }
  return `  ${label.padEnd(22)} ${parts.join(", ")}`;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { copy: { type: "boolean" }, purge: { type: "boolean" } },
  });
  if (values.copy && values.purge) {
    throw new Error("Use --copy or --purge, not both: --purge copies what is missing before it removes.");
  }
  const mode: MigrationMode = values.purge ? "purge" : values.copy ? "copy" : "report";

  const store = await initBlobStore();
  const db = await connectMongo();
  console.log(`Database:   ${db.databaseName}`);
  console.log(`File store: ${store.description}`);
  // A store holds the files of one database: stops here if this one is another's.
  const binding = await bindConfiguredFileStore({ readOnly: mode === "report" });
  console.log(
    binding === "bound"
      ? "            (the store of this database)"
      : "            (not used yet; --copy makes it the store of this database)",
  );
  console.log(
    mode === "report"
      ? "Mode:       report (nothing is changed)\n"
      : mode === "copy"
        ? "Mode:       copy (MongoDB is left as it is)\n"
        : "Mode:       purge (files are removed from MongoDB once read back from the store)\n",
  );

  const report = await migrateFilesToStore(legacyCollections(db), store, mode, (text) =>
    console.log(text),
  );

  console.log("");
  console.log(line("Generated files", report.generatedFiles, mode));
  console.log(line("Original documents", report.originals, mode));
  console.log(line("Page images", report.pageImages, mode));
  console.log(line("Texts of documents", report.texts, mode, "characters"));

  if (report.problems.length > 0) {
    console.log(`\n${report.problems.length} file(s) could not be moved and are still in MongoDB:`);
    for (const problem of report.problems) console.log(`  - ${problem}`);
  }

  if (mode === "purge") {
    for (const name of LEGACY_FILE_COLLECTIONS) {
      const left = await getDb().collection(name).countDocuments({});
      if (left > 0) {
        console.log(`\nCollection ${name}: ${left} record(s) left, not dropped.`);
        continue;
      }
      const exists = (await getDb().listCollections({ name }).toArray()).length > 0;
      if (exists) {
        await getDb().collection(name).drop();
        console.log(`\nCollection ${name}: empty, dropped.`);
      }
    }
  }

  const found =
    report.generatedFiles.found +
    report.originals.found +
    report.pageImages.found +
    report.texts.found;
  console.log("");
  if (found === 0) {
    console.log("MongoDB holds no file. Nothing to do.");
  } else if (mode === "report") {
    console.log(
      "Nothing was changed. Next: --copy (before starting the present version), then --purge (after).",
    );
  } else if (mode === "copy") {
    console.log(
      report.problems.length === 0
        ? "Everything is in the store. MongoDB is unchanged: start the present version, then run with --purge."
        : "Some files were not copied (see above). Run --copy again.",
    );
  } else {
    console.log(
      report.problems.length === 0
        ? "Done: the files are in the store and no longer in MongoDB."
        : "Some files are still in MongoDB (see above). Run --purge again.",
    );
  }
  if (report.problems.length > 0) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error(`\n${(err as Error).message}`);
    process.exitCode = 1;
  })
  .finally(() => disconnectMongo());
