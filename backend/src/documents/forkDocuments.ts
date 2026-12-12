import { StoredDocument } from "../db/types";

/**
 * What forking a conversation does to its documents. The fork gets its own
 * records, with new ids, for the documents attached up to the fork point;
 * the stored bytes and pages are shared, since they are kept once per
 * content. Every mention of an old id in what is copied is rewritten to the
 * new one.
 */

/**
 * The documents a fork keeps: those that came with the problem, and those
 * that came with a follow-up the fork also keeps.
 *
 * `keptEntryIds` holds the ids of the source entries copied to the fork.
 */
export function selectForkDocuments(
  documents: readonly StoredDocument[],
  keptEntryIds: ReadonlySet<string>,
  cutoff: number,
): StoredDocument[] {
  return documents.filter((doc) => {
    if (doc.attachedEntryId !== undefined) return keptEntryIds.has(doc.attachedEntryId);
    // Attached with the problem (or with a follow-up whose entry was not
    // recorded on the document): the time of attachment decides.
    return doc.attachedAt === undefined || doc.attachedAt.getTime() <= cutoff;
  });
}

export interface ForkDocumentTarget {
  conversationId: string;
  ledgerId: string;
  /** Source entry id to fork entry id. */
  entryIdMap: ReadonlyMap<string, string>;
  newId: () => string;
}

/**
 * The records of the fork's documents, and the map from each source id to
 * the id of its copy. `attachedAt` is kept, so that the documents stay in
 * the order they were attached in.
 */
export function copyDocumentsForFork(
  documents: readonly StoredDocument[],
  target: ForkDocumentTarget,
): { copies: StoredDocument[]; idMap: Map<string, string> } {
  const idMap = new Map<string, string>();
  const copies = documents.map((doc) => {
    const id = target.newId();
    idMap.set(doc._id, id);
    const { attachedEntryId, ...rest } = doc;
    const newEntryId =
      attachedEntryId !== undefined ? target.entryIdMap.get(attachedEntryId) : undefined;
    return {
      ...rest,
      _id: id,
      conversationId: target.conversationId,
      ledgerId: target.ledgerId,
      ...(newEntryId !== undefined ? { attachedEntryId: newEntryId } : {}),
    };
  });
  return { copies, idMap };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Returns a function that rewrites document ids in a value: in every
 * string, at any depth of arrays and plain objects. Ids are random tokens
 * (`doc_…`), so one found inside a longer text (a summary, a quoted finding)
 * is a mention of the document and is rewritten too. Dates, buffers and
 * other objects are returned as they are.
 */
export function documentIdRemapper(
  idMap: ReadonlyMap<string, string>,
): <T>(value: T) => T {
  if (idMap.size === 0) return (value) => value;
  const pattern = new RegExp(
    [...idMap.keys()].map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
    "g",
  );
  const remap = (value: unknown): unknown => {
    if (typeof value === "string") {
      return value.replace(pattern, (id) => idMap.get(id) ?? id);
    }
    if (Array.isArray(value)) return value.map(remap);
    if (isPlainObject(value)) {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) out[key] = remap(item);
      return out;
    }
    return value;
  };
  return <T>(value: T): T => remap(value) as T;
}
