/**
 * Checks the file store the server is configured with: the directory
 * `FILE_STORAGE_DIR`.
 *
 * It writes, reads, copies, lists and deletes a handful of small objects
 * under `selftest/<random>/`, the same checks the tests run, and removes
 * everything it wrote. Nothing else in the store is touched, and MongoDB is
 * not used.
 *
 * Run from backend/, with the same `.env` as the server:
 *
 *   npx tsx debug/checkFileStorage.ts
 */
/* eslint-disable no-console */
import { randomUUID } from "node:crypto";

import { initBlobStore } from "../src/storage";
import { checkBlobStoreContract } from "../src/storage/contract";

async function main(): Promise<void> {
  const store = await initBlobStore();
  console.log(`File store: ${store.description}`);
  const prefix = `selftest/${randomUUID()}/`;
  console.log(`Writing under ${prefix}\n`);
  const started = Date.now();
  const passed = await checkBlobStoreContract(store, prefix);
  for (const name of passed) console.log(`  ok  ${name}`);
  console.log(`\nThe file store works (${passed.length} checks, ${Date.now() - started} ms).`);
}

main().catch((err) => {
  console.error(`\nFAILED: ${(err as Error).message}`);
  const cause = (err as { cause?: Error }).cause;
  if (cause?.message && cause.message !== (err as Error).message) console.error(`  ${cause.message}`);
  process.exitCode = 1;
});
