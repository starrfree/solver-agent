import { assertBlobKey, assertBlobPrefix, type BlobInfo, type BlobStore } from "./blobStore";

/**
 * A store in memory, for the tests. Like the others it keeps a copy of what
 * it is given and returns copies of what it keeps.
 */
export class MemoryBlobStore implements BlobStore {
  readonly description = "memory";
  private readonly objects = new Map<string, { data: Buffer; version: number }>();
  private writes = 0;

  async check(): Promise<void> {}

  async put(key: string, data: Buffer): Promise<void> {
    assertBlobKey(key);
    this.writes += 1;
    this.objects.set(key, { data: Buffer.from(data), version: this.writes });
  }

  async putIfAbsent(key: string, data: Buffer): Promise<boolean> {
    assertBlobKey(key);
    if (this.objects.has(key)) return false;
    await this.put(key, data);
    return true;
  }

  async get(key: string): Promise<Buffer | null> {
    assertBlobKey(key);
    const object = this.objects.get(key);
    return object ? Buffer.from(object.data) : null;
  }

  async exists(key: string): Promise<boolean> {
    assertBlobKey(key);
    return this.objects.has(key);
  }

  async copy(from: string, to: string): Promise<boolean> {
    assertBlobKey(to);
    const data = await this.get(from);
    if (!data) return false;
    await this.put(to, data);
    return true;
  }

  async delete(key: string, ifVersion?: string): Promise<void> {
    assertBlobKey(key);
    const object = this.objects.get(key);
    if (!object) return;
    if (ifVersion !== undefined && String(object.version) !== ifVersion) return;
    this.objects.delete(key);
  }

  async list(prefix: string): Promise<BlobInfo[]> {
    assertBlobPrefix(prefix);
    return [...this.objects.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, object]) => ({
        key,
        size: object.data.byteLength,
        version: String(object.version),
      }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  /** Every key, sorted: what the tests assert on. */
  keys(): string[] {
    return [...this.objects.keys()].sort();
  }
}
