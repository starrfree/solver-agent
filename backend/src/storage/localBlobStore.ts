import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { assertBlobKey, assertBlobPrefix, type BlobInfo, type BlobStore } from "./blobStore";

const codeOf = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | null)?.code;
const isMissing = (err: unknown): boolean => {
  const code = codeOf(err);
  return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR";
};

/** Changes when the file is written again: each write puts a new file in place. */
const versionOf = (stats: Stats): string => `${stats.ino}:${stats.mtimeMs}:${stats.size}`;

/**
 * A store in a directory of this machine, one file per object.
 *
 * An object is written to a temporary file and moved into place, so that a
 * reader never sees half of one. Changes are made one at a time, which makes
 * `putIfAbsent` and `delete(key, ifVersion)` exact for the one server that
 * uses the directory; two servers must not share one.
 */
export class LocalBlobStore implements BlobStore {
  readonly description: string;
  private readonly dir: string;
  private readonly tmpDir: string;
  private last: Promise<unknown> = Promise.resolve();

  constructor(dir: string) {
    this.dir = path.resolve(dir);
    this.tmpDir = path.join(this.dir, ".tmp");
    this.description = `directory ${this.dir}`;
  }

  private pathOf(key: string): string {
    assertBlobKey(key);
    return path.join(this.dir, ...key.split("/"));
  }

  async check(): Promise<void> {
    await fs.mkdir(this.tmpDir, { recursive: true });
    await fs.access(this.dir, constants.R_OK | constants.W_OK);
  }

  private async tempPath(): Promise<string> {
    await fs.mkdir(this.tmpDir, { recursive: true });
    return path.join(this.tmpDir, randomUUID());
  }

  /** Runs `change` once the changes asked for before it are done. */
  private inTurn<T>(change: () => Promise<T>): Promise<T> {
    const result = this.last.then(change, change);
    this.last = result.catch(() => undefined);
    return result;
  }

  /** Moves a temporary file into place, in the directory of the target, made if needed. */
  private intoPlace(target: string, move: () => Promise<void>): Promise<void> {
    return this.inTurn(async () => {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await move();
    });
  }

  async put(key: string, data: Buffer): Promise<void> {
    const target = this.pathOf(key);
    const tmp = await this.tempPath();
    try {
      await fs.writeFile(tmp, data);
      await this.intoPlace(target, () => fs.rename(tmp, target));
    } catch (err) {
      await fs.rm(tmp, { force: true });
      throw err;
    }
  }

  async putIfAbsent(key: string, data: Buffer): Promise<boolean> {
    const target = this.pathOf(key);
    const tmp = await this.tempPath();
    try {
      await fs.writeFile(tmp, data);
      // A link fails when the name is taken, which a rename does not.
      await this.intoPlace(target, () => fs.link(tmp, target));
      return true;
    } catch (err) {
      if (codeOf(err) === "EEXIST") return false;
      throw err;
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      return await fs.readFile(this.pathOf(key));
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      return (await fs.stat(this.pathOf(key))).isFile();
    } catch (err) {
      if (isMissing(err)) return false;
      throw err;
    }
  }

  async copy(from: string, to: string): Promise<boolean> {
    const source = this.pathOf(from);
    const target = this.pathOf(to);
    const tmp = await this.tempPath();
    try {
      await fs.copyFile(source, tmp);
    } catch (err) {
      if (isMissing(err)) return false;
      throw err;
    }
    try {
      await this.intoPlace(target, () => fs.rename(tmp, target));
    } catch (err) {
      await fs.rm(tmp, { force: true });
      throw err;
    }
    return true;
  }

  async delete(key: string, ifVersion?: string): Promise<void> {
    const target = this.pathOf(key);
    await this.inTurn(() => this.remove(target, ifVersion));
  }

  private async remove(target: string, ifVersion?: string): Promise<void> {
    try {
      if (ifVersion !== undefined && versionOf(await fs.stat(target)) !== ifVersion) return;
      await fs.unlink(target);
    } catch (err) {
      if (isMissing(err)) return;
      throw err;
    }
    // Directories left empty are removed, up to the root of the store.
    for (let dir = path.dirname(target); dir !== this.dir; dir = path.dirname(dir)) {
      try {
        await fs.rmdir(dir);
      } catch {
        break;
      }
    }
  }

  async list(prefix: string): Promise<BlobInfo[]> {
    assertBlobPrefix(prefix);
    // Walk the deepest directory the prefix names, then keep what matches.
    const dirKey = prefix.slice(0, prefix.lastIndexOf("/") + 1);
    const found: BlobInfo[] = [];
    await this.walk(path.join(this.dir, ...dirKey.split("/").filter(Boolean)), dirKey, found);
    return found
      .filter((object) => object.key.startsWith(prefix))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  private async walk(dir: string, keyPrefix: string, found: BlobInfo[]): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (isMissing(err)) return;
      throw err;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue; // `.tmp`, and what the system adds (.DS_Store)
      const key = keyPrefix + entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await this.walk(full, `${key}/`, found);
      } else if (entry.isFile()) {
        try {
          const stats = await fs.stat(full);
          found.push({ key, size: stats.size, version: versionOf(stats) });
        } catch (err) {
          if (!isMissing(err)) throw err; // deleted meanwhile
        }
      }
    }
  }
}
