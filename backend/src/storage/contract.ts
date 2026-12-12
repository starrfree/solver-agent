import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import { deleteBlobsWithPrefix, deleteListedBlobs, type BlobStore } from "./blobStore";

/**
 * What every file store does, as checks that throw at the first one that
 * fails. Run by the tests against each kind of store, and by
 * `debug/checkFileStorage.ts` against the one the server is configured
 * with.
 *
 * Everything is written under `prefix` (which ends with `/`) and removed at
 * the end.
 * @returns the names of the checks that passed.
 */
export async function checkBlobStoreContract(store: BlobStore, prefix: string): Promise<string[]> {
  const passed: string[] = [];
  const key = (name: string) => `${prefix}${name}`;
  const check = async (name: string, body: () => Promise<void>): Promise<void> => {
    try {
      await body();
    } catch (err) {
      throw new Error(`${name}: ${(err as Error).message}`, { cause: err });
    }
    passed.push(name);
  };

  try {
    await check("nothing is there before anything is written", async () => {
      assert.equal(await store.get(key("absent")), null);
      assert.equal(await store.exists(key("absent")), false);
      assert.equal(await store.copy(key("absent"), key("absent-copy")), false);
      assert.equal(await store.exists(key("absent-copy")), false);
      await store.delete(key("absent"));
      await store.delete(key("absent"), "1");
      assert.deepEqual(await store.list(prefix), []);
    });

    await check("what is written is what is read", async () => {
      const everyByte = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
      const large = randomBytes(1024 * 1024 + 17);
      await store.put(key("bytes"), everyByte, "application/octet-stream");
      await store.put(key("large"), large);
      await store.put(key("empty"), Buffer.alloc(0));
      assert.ok((await store.get(key("bytes")))?.equals(everyByte));
      assert.ok((await store.get(key("large")))?.equals(large));
      assert.equal((await store.get(key("empty")))?.byteLength, 0);
      assert.equal(await store.exists(key("bytes")), true);
      assert.equal(await store.exists(key("empty")), true);
    });

    await check("the store keeps its own copy", async () => {
      const data = Buffer.from("as written");
      await store.put(key("own-copy"), data);
      data.write("CHANGED");
      const read = await store.get(key("own-copy"));
      assert.equal(read?.toString(), "as written");
      read?.write("CHANGED");
      assert.equal((await store.get(key("own-copy")))?.toString(), "as written");
    });

    await check("put replaces, and the version changes", async () => {
      await store.put(key("replaced"), Buffer.from("first"));
      const [before] = await store.list(key("replaced"));
      await store.put(key("replaced"), Buffer.from("second, longer"));
      const [after] = await store.list(key("replaced"));
      assert.equal((await store.get(key("replaced")))?.toString(), "second, longer");
      assert.equal(before.size, 5);
      assert.equal(after.size, 14);
      assert.notEqual(before.version, after.version);
    });

    await check("putIfAbsent writes once", async () => {
      assert.equal(await store.putIfAbsent(key("once"), Buffer.from("first"), "text/plain"), true);
      assert.equal(await store.putIfAbsent(key("once"), Buffer.from("second")), false);
      assert.equal((await store.get(key("once")))?.toString(), "first");

      const attempts = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          store.putIfAbsent(key("race"), Buffer.from(`writer ${i}`)),
        ),
      );
      const winners = attempts.flatMap((won, i) => (won ? [i] : []));
      assert.equal(winners.length, 1, `${winners.length} of 8 simultaneous writers wrote`);
      assert.equal((await store.get(key("race")))?.toString(), `writer ${winners[0]}`);
    });

    await check("copy gives the same bytes under another key", async () => {
      await store.put(key("copy/source"), Buffer.from("original"));
      await store.put(key("copy/target"), Buffer.from("to be replaced"));
      assert.equal(await store.copy(key("copy/source"), key("copy/target")), true);
      assert.equal(await store.copy(key("copy/source"), key("copy/deep/er/target")), true);
      assert.equal((await store.get(key("copy/target")))?.toString(), "original");
      assert.equal((await store.get(key("copy/deep/er/target")))?.toString(), "original");
      assert.equal((await store.get(key("copy/source")))?.toString(), "original");
    });

    await check("list returns the keys under a prefix, in order, with sizes", async () => {
      for (const name of ["list/b/2", "list/a", "list/b/1", "list/bc", "list/b/10"]) {
        await store.put(key(name), Buffer.from(name));
      }
      const names = async (p: string) => (await store.list(key(p))).map((o) => o.key);
      assert.deepEqual(
        await names("list/"),
        ["list/a", "list/b/1", "list/b/10", "list/b/2", "list/bc"].map(key),
      );
      assert.deepEqual(await names("list/b/"), ["list/b/1", "list/b/10", "list/b/2"].map(key));
      // A prefix is a prefix of the key, not a directory.
      assert.deepEqual(
        await names("list/b"),
        ["list/b/1", "list/b/10", "list/b/2", "list/bc"].map(key),
      );
      assert.deepEqual(await names("list/none/"), []);
      for (const object of await store.list(key("list/"))) {
        assert.equal(object.size, object.key.length - prefix.length);
        assert.ok(object.version.length > 0);
      }
    });

    await check("delete removes one object", async () => {
      await store.put(key("delete/gone"), Buffer.from("x"));
      await store.put(key("delete/kept"), Buffer.from("y"));
      await store.delete(key("delete/gone"));
      assert.equal(await store.get(key("delete/gone")), null);
      assert.equal(await store.exists(key("delete/gone")), false);
      assert.equal((await store.get(key("delete/kept")))?.toString(), "y");
      await store.delete(key("delete/gone"));
    });

    await check("delete with a version spares what was written since", async () => {
      await store.put(key("versioned/rewritten"), Buffer.from("old"));
      await store.put(key("versioned/untouched"), Buffer.from("same"));
      const listed = await store.list(key("versioned/"));
      assert.equal(listed.length, 2);
      // Written again after the listing, with the same content and size.
      await store.put(key("versioned/rewritten"), Buffer.from("old"));
      await deleteListedBlobs(store, listed);
      assert.equal((await store.get(key("versioned/rewritten")))?.toString(), "old");
      assert.equal(await store.get(key("versioned/untouched")), null);
    });

    await check("keys that are not plain paths are refused", async () => {
      for (const bad of ["", "/a", "a/", "a//b", "../a", "a/../b", "a/./b", ".hidden", "a b", "a\\b"]) {
        await assert.rejects(store.put(bad, Buffer.from("x")), /Invalid storage key/, bad);
        await assert.rejects(store.get(bad), /Invalid storage key/, bad);
        await assert.rejects(store.delete(bad), /Invalid storage key/, bad);
      }
      await assert.rejects(store.list("../"), /Invalid storage prefix/);
    });
  } finally {
    await deleteBlobsWithPrefix(store, prefix);
  }

  await check("everything written was removed", async () => {
    assert.deepEqual(await store.list(prefix), []);
  });
  return passed;
}
