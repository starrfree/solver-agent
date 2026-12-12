/**
 * The keys under which files are kept in the store (see `blobStore.ts`).
 *
 *   documents/<sha256>/original              the file as it was uploaded
 *   documents/<sha256>/text/<extractor>.json.gz   its text, page by page
 *   documents/<sha256>/pages/<page>          the picture of a page given to a model
 *   generated/<conversationId>/<fileId>      a file produced by a computation
 *
 * `<sha256>` is that of the uploaded file: what belongs to a document is
 * kept once per content, however many conversations have it, under one
 * prefix. The files of computations are filed under their conversation, and
 * go with it.
 */

/** A segment of a key made from a value that may hold other characters (`pymupdf-1.26.3/text-v1`). */
function segment(value: string): string {
  return value.replace(
    /[^A-Za-z0-9_-]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
}

export const blobKeys = {
  /** Everything kept for the documents, one prefix per content. */
  documents: "documents/",
  document: (sha256: string) => `documents/${segment(sha256)}/`,
  original: (sha256: string) => `documents/${segment(sha256)}/original`,
  text: (sha256: string, extractor: string) =>
    `documents/${segment(sha256)}/text/${segment(extractor)}.json.gz`,
  pageImages: (sha256: string) => `documents/${segment(sha256)}/pages/`,
  pageImage: (sha256: string, page: number) => `documents/${segment(sha256)}/pages/${page}`,

  generated: (conversationId: string) => `generated/${segment(conversationId)}/`,
  generatedFile: (conversationId: string, fileId: string) =>
    `generated/${segment(conversationId)}/${segment(fileId)}`,
};

/** The content hash a key under `documents/` belongs to, or `null` for another key. */
export function documentHashOfKey(key: string): string | null {
  const match = /^documents\/([^/]+)\//.exec(key);
  return match ? match[1] : null;
}
