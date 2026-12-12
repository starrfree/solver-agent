/**
 * The database and the file store, in memory, for the tests of attached
 * documents.
 *
 * `installMemoryDb()` replaces every MongoDB collection of the application
 * (`collections` in `db/mongo.ts`) by a `MemoryCollection`, and the file
 * store by a `MemoryBlobStore`, so that the real repositories run against
 * them and nothing reaches a database or the disk.
 *
 * A `MemoryCollection` implements the operations those repositories use and
 * nothing more. An operator or an option it does not know throws, so that a
 * test cannot pass on something this fake only pretends to do. Like MongoDB
 * it stores a copy of what it is given and returns copies of what it stores:
 * changing an object after inserting it, or after reading it, changes nothing
 * in the collection. And like the MongoDB driver it returns bytes as a BSON
 * `Binary`, not as the `Buffer` that was stored.
 */
import { Binary } from "mongodb";

import { collections } from "../../db/mongo";
import { setBlobStore } from "../../storage";
import { MemoryBlobStore } from "../../storage/memoryBlobStore";

type Doc = Record<string, unknown>;

/** A copy of a value as it comes back from MongoDB. */
function copy<T>(value: T): T {
  const clone = (v: unknown): unknown => {
    if (v === null || typeof v !== "object") return v;
    if (v instanceof Date) return new Date(v.getTime());
    if (v instanceof Binary) return new Binary(Buffer.from(v.buffer));
    if (v instanceof Uint8Array) return new Binary(Buffer.from(v));
    if (Array.isArray(v)) return v.map(clone);
    const out: Doc = {};
    for (const [key, item] of Object.entries(v)) {
      // As the driver does by default: a field set to `undefined` is stored as null.
      out[key] = item === undefined ? null : clone(item);
    }
    return out;
  };
  return clone(value) as T;
}

/** The error MongoDB raises when a record with the same `_id` exists. */
function duplicateKey(id: unknown): Error {
  return Object.assign(new Error(`E11000 duplicate key error: _id ${String(id)}`), {
    code: 11000,
  });
}

const OPERATORS: Record<string, (field: unknown, operand: unknown) => boolean> = {
  $gt: (field, operand) => field !== undefined && (field as number) > (operand as number),
  $gte: (field, operand) => field !== undefined && (field as number) >= (operand as number),
  $lt: (field, operand) => field !== undefined && (field as number) < (operand as number),
  $lte: (field, operand) => field !== undefined && (field as number) <= (operand as number),
  $in: (field, operand) => (operand as unknown[]).includes(field),
  $exists: (field, operand) => (field !== undefined) === operand,
};

function isOperatorObject(value: unknown): value is Doc {
  return (
    typeof value === "object" &&
    value !== null &&
    !(value instanceof Date) &&
    !Array.isArray(value) &&
    !ArrayBuffer.isView(value) &&
    !(value instanceof Binary)
  );
}

function matcher(filter: Doc): (doc: Doc) => boolean {
  const tests = Object.entries(filter).map(([key, value]) => {
    if (key.startsWith("$") || key.includes(".")) {
      throw new Error(`MemoryCollection does not support '${key}' in a filter`);
    }
    if (!isOperatorObject(value)) {
      return (doc: Doc) => doc[key] === value;
    }
    const conditions = Object.entries(value);
    for (const [operator] of conditions) {
      if (!(operator in OPERATORS)) {
        throw new Error(`MemoryCollection does not support ${operator} in a filter`);
      }
    }
    return (doc: Doc) =>
      conditions.every(([operator, operand]) => OPERATORS[operator](doc[key], operand));
  });
  return (doc) => tests.every((test) => test(doc));
}

/** Sets `path` ("a" or "a.b") in a document. */
function setPath(doc: Doc, path: string, value: unknown): void {
  const keys = path.split(".");
  let target = doc;
  for (const key of keys.slice(0, -1)) {
    if (typeof target[key] !== "object" || target[key] === null) target[key] = {};
    target = target[key] as Doc;
  }
  target[keys[keys.length - 1]] = copy(value);
}

function applyUpdate(doc: Doc, update: Doc): void {
  for (const [operator, fields] of Object.entries(update)) {
    if (operator === "$set") {
      for (const [path, value] of Object.entries(fields as Doc)) setPath(doc, path, value);
    } else if (operator === "$unset") {
      for (const key of Object.keys(fields as Doc)) delete doc[key];
    } else if (operator === "$inc") {
      for (const [path, by] of Object.entries(fields as Doc)) {
        const keys = path.split(".");
        let target = doc;
        for (const key of keys.slice(0, -1)) {
          if (typeof target[key] !== "object" || target[key] === null) target[key] = {};
          target = target[key] as Doc;
        }
        const last = keys[keys.length - 1];
        target[last] = ((target[last] as number | undefined) ?? 0) + (by as number);
      }
    } else {
      throw new Error(`MemoryCollection does not support ${operator} in an update`);
    }
  }
}

const compare = (a: unknown, b: unknown): number => {
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (a === undefined || b === undefined) return a === b ? 0 : a === undefined ? -1 : 1;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
};

export class MemoryCollection {
  docs: Doc[] = [];

  async findOne(filter: Doc = {}): Promise<Doc | null> {
    const found = this.docs.find(matcher(filter));
    return found ? copy(found) : null;
  }

  find(filter: Doc = {}) {
    let found = this.docs.filter(matcher(filter));
    const cursor = {
      sort: (spec: Record<string, 1 | -1>) => {
        const keys = Object.entries(spec);
        // Stable, like the order of insertion MongoDB gives for equal keys here.
        found = [...found].sort((a, b) => {
          for (const [key, direction] of keys) {
            const order = compare(a[key], b[key]);
            if (order !== 0) return direction * order;
          }
          return 0;
        });
        return cursor;
      },
      limit: (n: number) => {
        found = found.slice(0, n);
        return cursor;
      },
      toArray: async () => copy(found),
    };
    return cursor;
  }

  async countDocuments(filter: Doc = {}): Promise<number> {
    return this.docs.filter(matcher(filter)).length;
  }

  async distinct(key: string, filter: Doc = {}): Promise<unknown[]> {
    return [...new Set(this.docs.filter(matcher(filter)).map((doc) => doc[key]))];
  }

  async insertOne(doc: Doc): Promise<{ insertedId: unknown }> {
    if (this.docs.some((d) => d._id === doc._id)) throw duplicateKey(doc._id);
    this.docs.push(copy(doc));
    return { insertedId: doc._id };
  }

  /** As MongoDB does with `ordered: false`: inserts what it can, then reports the duplicates. */
  async insertMany(docs: Doc[], options: { ordered?: boolean } = {}): Promise<void> {
    const duplicates: unknown[] = [];
    for (const doc of docs) {
      if (this.docs.some((d) => d._id === doc._id)) {
        if (options.ordered !== false) throw duplicateKey(doc._id);
        duplicates.push(doc._id);
        continue;
      }
      this.docs.push(copy(doc));
    }
    if (duplicates.length > 0) {
      throw Object.assign(new Error("E11000 duplicate key error"), {
        writeErrors: duplicates.map(() => ({ code: 11000 })),
      });
    }
  }

  async deleteOne(filter: Doc): Promise<{ deletedCount: number }> {
    const index = this.docs.findIndex(matcher(filter));
    if (index === -1) return { deletedCount: 0 };
    this.docs.splice(index, 1);
    return { deletedCount: 1 };
  }

  async deleteMany(filter: Doc): Promise<{ deletedCount: number }> {
    const matches = matcher(filter);
    const before = this.docs.length;
    this.docs = this.docs.filter((doc) => !matches(doc));
    return { deletedCount: before - this.docs.length };
  }

  async updateOne(
    filter: Doc,
    update: Doc,
  ): Promise<{ matchedCount: number; modifiedCount: number }> {
    const doc = this.docs.find(matcher(filter));
    if (!doc) return { matchedCount: 0, modifiedCount: 0 };
    applyUpdate(doc, update);
    return { matchedCount: 1, modifiedCount: 1 };
  }

  async updateMany(
    filter: Doc,
    update: Doc,
  ): Promise<{ matchedCount: number; modifiedCount: number }> {
    const found = this.docs.filter(matcher(filter));
    for (const doc of found) applyUpdate(doc, update);
    return { matchedCount: found.length, modifiedCount: found.length };
  }

  /** Only with `returnDocument: "after"`, the one form the repositories use. */
  async findOneAndUpdate(
    filter: Doc,
    update: Doc,
    options: { returnDocument?: string } = {},
  ): Promise<Doc | null> {
    if (options.returnDocument !== "after") {
      throw new Error('MemoryCollection only supports findOneAndUpdate with returnDocument: "after"');
    }
    const doc = this.docs.find(matcher(filter));
    if (!doc) return null;
    applyUpdate(doc, update);
    return copy(doc);
  }

  /**
   * `$match`, `$sort` and `$group` stages. A group is made by nothing
   * (`null`), by a field (`"$name"`) or by several (`{ a: "$a", b: "$b.c" }`),
   * with the accumulators `$first` and `$sum` (of a field, or of a number to
   * count the rows).
   */
  aggregate(pipeline: Doc[]) {
    let rows: Doc[] = this.docs;
    /** The value a "$field" or "$field.sub" reference names in a row. */
    const valueOf = (row: Doc, ref: unknown): unknown => {
      if (typeof ref !== "string" || !ref.startsWith("$")) {
        throw new Error(`MemoryCollection does not support ${JSON.stringify(ref)} in $group`);
      }
      let value: unknown = row;
      for (const key of ref.slice(1).split(".")) {
        value = typeof value === "object" && value !== null ? (value as Doc)[key] : undefined;
      }
      return value;
    };
    for (const stage of pipeline) {
      const [[name, spec]] = Object.entries(stage);
      if (name === "$match") {
        rows = rows.filter(matcher(spec as Doc));
      } else if (name === "$sort") {
        const keys = Object.entries(spec as Record<string, 1 | -1>);
        rows = [...rows].sort((a, b) => {
          for (const [key, direction] of keys) {
            const order = compare(a[key], b[key]);
            if (order !== 0) return direction * order;
          }
          return 0;
        });
      } else if (name === "$group") {
        const { _id: by, ...accumulators } = spec as Doc;
        // Grouped by nothing (null), by one field, or by several ({ a: "$a", b: "$b" }).
        const idOf = (row: Doc): unknown =>
          by === null
            ? null
            : typeof by === "string"
              ? valueOf(row, by)
              : Object.fromEntries(
                  Object.entries(by as Doc).map(([key, ref]) => [key, valueOf(row, ref)]),
                );
        const groups = new Map<string, Doc>();
        for (const row of rows) {
          const id = idOf(row);
          const key = JSON.stringify(id);
          let group = groups.get(key);
          const first = group === undefined;
          if (!group) {
            group = { _id: id };
            groups.set(key, group);
          }
          for (const [out, accumulator] of Object.entries(accumulators)) {
            const [[operator, ref]] = Object.entries(accumulator as Doc);
            if (operator === "$first") {
              if (first) group[out] = valueOf(row, ref);
            } else if (operator === "$sum") {
              // `{ $sum: 1 }` counts the rows; `{ $sum: "$field" }` adds a field.
              const amount = typeof ref === "number" ? ref : ((valueOf(row, ref) as number) ?? 0);
              group[out] = ((group[out] as number | undefined) ?? 0) + amount;
            } else {
              throw new Error(`MemoryCollection does not support ${operator} in $group`);
            }
          }
        }
        rows = [...groups.values()];
      } else {
        throw new Error(`MemoryCollection does not support the ${name} stage`);
      }
    }
    return { toArray: async () => copy(rows) };
  }
}

export type MemoryDb = Record<keyof typeof collections, MemoryCollection> & {
  /** The file store. A new, empty one after each `reset()`. */
  readonly blobs: MemoryBlobStore;
  /** Empties every collection and the file store. */
  reset(): void;
};

/**
 * Replaces the collections and the file store of the application by
 * in-memory ones, and returns them.
 */
export function installMemoryDb(): MemoryDb {
  const names = Object.keys(collections) as (keyof typeof collections)[];
  const db = Object.fromEntries(names.map((name) => [name, new MemoryCollection()])) as Record<
    keyof typeof collections,
    MemoryCollection
  >;
  for (const name of names) {
    (collections as unknown as Record<string, () => unknown>)[name] = () => db[name];
  }
  let blobs = new MemoryBlobStore();
  setBlobStore(blobs);
  const installed = Object.assign(db, {
    reset() {
      for (const name of names) db[name].docs = [];
      blobs = new MemoryBlobStore();
      setBlobStore(blobs);
    },
  });
  // A property read each time: `reset()` replaces the store.
  return Object.defineProperty(installed, "blobs", { get: () => blobs }) as MemoryDb;
}

/**
 * A PDF of `pageTexts.length` pages, each with one line of text (letters,
 * digits and spaces), written by hand so that the tests need no library to
 * make one.
 */
export function makePdf(pageTexts: readonly string[]): Buffer {
  const objects: string[] = [];
  const pageCount = pageTexts.length;
  // 1: catalog, 2: page tree, 3: font, then a page and its content per page.
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  const kids: string[] = [];
  pageTexts.forEach((text, i) => {
    const page = 4 + 2 * i;
    const content = page + 1;
    kids.push(`${page} 0 R`);
    const stream = `BT /F1 14 Tf 72 720 Td (${text.replace(/[()\\]/g, "\\$&")}) Tj ET`;
    objects[page] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
      `/Resources << /Font << /F1 3 0 R >> >> /Contents ${content} 0 R >>`;
    objects[content] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });
  objects[2] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${pageCount} >>`;

  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let n = 1; n < objects.length; n += 1) {
    offsets[n] = body.length;
    body += `${n} 0 obj\n${objects[n]}\nendobj\n`;
  }
  const xref = body.length;
  body += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let n = 1; n < objects.length; n += 1) {
    body += `${String(offsets[n]).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}
